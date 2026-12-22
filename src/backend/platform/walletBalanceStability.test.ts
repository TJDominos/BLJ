import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { royalBlackjackGameServer } from "./gameServer";
import {
  inMemoryPlayerAccountLedger,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  inMemoryPurchaseHistoryByPlayer,
  registerLocalLedgerPersistenceAdapter,
  setPersistedPrimaryRoundHistory,
  setPersistedRecentSettledRounds,
} from "./platformLedgerStore";
import { resetCareerHistoryLedgerForTests } from "./platformCareerHistoryLedger";
import { resetPurchaseHistoryLedgerForTests } from "./platformPurchaseHistoryLedger";
import { resetRoundHistoryLedgerForTests } from "./platformRoundHistoryLedger";
import {
  PLAYER_STANDINGS_COLLECTION,
  registerLocalPlatformDataFetchInterceptor,
} from "./platformSchemasAndProfiles";
import {
  confirmedCloudStandingByPlayer,
  flushPlayerStandingToPlatformDataAsync,
  pendingStandingDeltasByPlayer,
} from "./platformStandingCloudSync";
import {
  computePlayerTotalAccountCoinsInRoom,
  countedStandingRoundIdsByPlayer,
  countedStandingTournamentKeysByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import type { RoyalBlackjackRoomState } from "./types";

interface MockCloudRecord {
  revision: number;
  deleted: boolean;
  value: Record<string, unknown>;
}

function createStatefulCloudPlatformMock(initialStandings: Record<string, { walletCoins: number; revision?: number }>) {
  const records = new Map<string, MockCloudRecord>();
  let standingMutateCalls = 0;
  let putDelayMs = 0;

  for (const [pid, cfg] of Object.entries(initialStandings)) {
    records.set(`${PLAYER_STANDINGS_COLLECTION}:${pid}`, {
      revision: cfg.revision ?? 5,
      deleted: false,
      value: {
        season: 1,
        walletCoins: cfg.walletCoins,
        handsPlayed: 10,
        handsWon: 5,
        blackjacks: 1,
        netProfit: -60,
        updatedAtMs: 1_750_000_000_000,
      },
    });
  }

  const interceptor = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const operation = new URL(urlStr).pathname.replace(/^\/+/, "");
    const envelope = init?.body ? (JSON.parse(String(init.body)) as { request?: Record<string, any> }) : {};
    const req = envelope.request || {};

    if (operation === "schema") {
      return Response.json({ success: true, data: { registered: true } });
    }
    if (operation === "get") {
      const key = `${req.collection}:${req.id}`;
      const rec = records.get(key);
      if (!rec) return Response.json({ success: true, data: null });
      return Response.json({
        success: true,
        data: {
          id: req.id,
          revision: rec.revision,
          deleted: rec.deleted,
          updatedAt: Date.now(),
          value: structuredClone(rec.value),
        },
      });
    }
    if (operation === "query") {
      return Response.json({ success: true, data: { items: [], nextCursor: null } });
    }
    if (operation === "mutate") {
      if (putDelayMs > 0) {
        await new Promise((r) => setTimeout(r, putDelayMs));
      }
      const muts = Array.isArray(req.mutations) ? req.mutations : [];
      const items = [];
      for (const m of muts) {
        const key = `${m.collection}:${m.id}`;
        const existing = records.get(key);
        const curRev = existing ? existing.revision : 0;
        const expectedRev = Number(m.expectedRevision ?? 0);
        if (expectedRev !== curRev) {
          return Response.json(
            {
              success: false,
              error: {
                code: "DATA_REVISION_CONFLICT",
                message: `Expected revision ${expectedRev}, found ${curRev}`,
                retryable: false,
              },
            },
            { status: 409 }
          );
        }
        const nextRev = curRev + 1;
        records.set(key, {
          revision: nextRev,
          deleted: m.op === "delete",
          value: structuredClone(m.value || {}),
        });
        if (m.collection === PLAYER_STANDINGS_COLLECTION) {
          standingMutateCalls += 1;
        }
        items.push({
          collection: m.collection,
          id: m.id,
          revision: nextRev,
          deleted: m.op === "delete",
        });
      }
      return Response.json({
        success: true,
        data: { idempotencyKey: req.idempotencyKey || "k", items },
      });
    }
    return Response.json({ success: true, data: null });
  }) as typeof fetch;

  return {
    records,
    interceptor,
    getStandingWallet: (pid: string) =>
      Number(records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.value?.walletCoins ?? NaN),
    getStandingMutateCalls: () => standingMutateCalls,
    setPutDelayMs: (ms: number) => {
      putDelayMs = ms;
    },
  };
}

function simulateFreshContainerMemoryWipe(): void {
  inMemoryPlayerAccountLedger.clear();
  inMemoryPlayerCareerByPlayer.clear();
  inMemoryPlayerRoundHistoryByPlayer.clear();
  inMemoryPurchaseHistoryByPlayer.clear();
  confirmedCloudStandingByPlayer.clear();
  pendingStandingDeltasByPlayer.clear();
  countedStandingRoundIdsByPlayer.clear();
  countedStandingTournamentKeysByPlayer.clear();
  setPersistedPrimaryRoundHistory([]);
  setPersistedRecentSettledRounds([]);
  resetCareerHistoryLedgerForTests();
  resetRoundHistoryLedgerForTests();
  resetPurchaseHistoryLedgerForTests();
}

describe("Wallet balance stability across re-entry, checkpoint hydrate, and multi-room ticks", () => {
  beforeEach(() => {
    registerLocalLedgerPersistenceAdapter(null);
    registerLocalPlatformDataFetchInterceptor(null);
    simulateFreshContainerMemoryWipe();
  });

  afterEach(() => {
    registerLocalPlatformDataFetchInterceptor(null);
    registerLocalLedgerPersistenceAdapter(null);
  });

  it("never inflates coins on repeated cold container checkpoint hydrates & re-entries (both new & legacy checkpoints)", async () => {
    const pid = "usr_stable_58k";
    const cloud = createStatefulCloudPlatformMock({ [pid]: { walletCoins: 58_000, revision: 12 } });
    registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

    // Initial room startup loads 58,000 from cloud
    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "room_persist_1",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "1".repeat(64) },
    });
    assert.equal(initRes.state.walletCoins[pid], 58_000);
    assert.equal(cloud.getStandingWallet(pid), 58_000);
    assert.equal(cloud.getStandingMutateCalls(), 0, "Loading existing wallet must not write cloud");

    let checkpointState: RoyalBlackjackRoomState = structuredClone(initRes.state);

    // Simulate 5 consecutive cold container restarts + checkpoint hydrate + player rejoin + tick
    for (let cycle = 0; cycle < 5; cycle++) {
      simulateFreshContainerMemoryWipe();
      // On cycle 0, also simulate a LEGACY checkpoint that predates lastPersistedWalletCoinsByPlayer
      if (cycle === 0) {
        delete checkpointState.lastPersistedWalletCoinsByPlayer;
      }

      const joinRes = await royalBlackjackGameServer.onPlayerJoin!(pid, checkpointState, [pid]);
      const tickRes = await royalBlackjackGameServer.tick(
        {
          tick: cycle + 1,
          elapsedSeconds: cycle + 1,
          serverTimeMs: 1_760_000_000_000 + cycle * 1000,
          inputs: [{ playerId: pid, data: { action: "record_visit", tableId: "table_1" } }],
        },
        joinRes.state,
        [pid]
      );
      await flushPlayerStandingToPlatformDataAsync(pid);
      checkpointState = structuredClone(tickRes.state);

      assert.equal(
        checkpointState.walletCoins[pid],
        58_000,
        `Cycle ${cycle}: room wallet must remain exactly 58,000`
      );
      assert.equal(
        cloud.getStandingWallet(pid),
        58_000,
        `Cycle ${cycle}: cloud wallet must NEVER inflate on hydrate/rejoin`
      );
    }
    assert.equal(cloud.getStandingMutateCalls(), 0, "Zero spurious standing mutations across 5 cold hydrates");

    // Now simulate a real +250 coin change after cold hydrate and verify exact delta persists
    simulateFreshContainerMemoryWipe();
    checkpointState.walletCoins[pid] = 58_250;
    checkpointState.balances[pid] = 58_250;
    persistRoomWalletsToDurableStore(checkpointState, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 58_250, "Real +250 win must persist accurately to 58,250");
  });

  it("refreshes returning player wallet from cloud on rejoin and prevents stale rooms from clobbering offline players", async () => {
    const pid = "usr_multi_room";
    const otherPid = "usr_other_player";
    const cloud = createStatefulCloudPlatformMock({
      [pid]: { walletCoins: 58_000, revision: 8 },
      [otherPid]: { walletCoins: 10_000, revision: 3 },
    });
    registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

    // Room 1 starts with both players
    const room1Init = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "room_1",
      matchSeq: 1,
      players: [pid, otherPid],
      options: { randomSeed: "2".repeat(64) },
    });
    // pid leaves Room 1 (state.walletCoins[pid] still holds 58,000)
    const room1AfterLeave = await royalBlackjackGameServer.onPlayerLeave!(pid, room1Init.state, [otherPid]);
    assert.equal(room1AfterLeave.state.walletCoins[pid], 58_000);

    // Player enters Room 2 and wins +1,500 -> cloud becomes 59,500
    const room2Init = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "room_2",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "3".repeat(64) },
    });
    room2Init.state.walletCoins[pid] = 59_500;
    room2Init.state.balances[pid] = 59_500;
    persistRoomWalletsToDurableStore(room2Init.state, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 59_500);

    // Other player ticks in Room 1 (even after cold container restart!) -> MUST NOT overwrite pid's 59,500!
    simulateFreshContainerMemoryWipe();
    const room1Tick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_760_000_100_000,
        inputs: [{ playerId: otherPid, data: { action: "record_visit", tableId: "table_1" } }],
      },
      room1AfterLeave.state,
      [otherPid]
    );
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(
      cloud.getStandingWallet(pid),
      59_500,
      "Offline player in Room 1 must never have their cloud wallet overwritten or inflated"
    );

    // When pid later rejoins Room 1, Room 1 refreshes pid's wallet from cloud (59,500)
    const room1Rejoin = await royalBlackjackGameServer.onPlayerJoin!(
      pid,
      room1Tick.state,
      [otherPid, pid]
    );
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(room1Rejoin.state.walletCoins[pid], 59_500);
    assert.equal(cloud.getStandingWallet(pid), 59_500);
  });

  it("preserves locked mid-hand wagers on reconnect and avoids double-counting host custom-table bets", async () => {
    const pid = "usr_midhand_host";
    const cloud = createStatefulCloudPlatformMock({ [pid]: { walletCoins: 58_000, revision: 6 } });
    registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "room_midhand",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "4".repeat(64) },
    });
    const state = structuredClone(initRes.state);
    // Player sits and places a 300 bet (liquid 57,700 + locked 300 = 58,000)
    state.phase = "playing";
    state.walletCoins[pid] = 57_700;
    state.balances[pid] = 57_700;
    state.seats[0] = {
      seatIndex: 0,
      playerId: pid,
      isReady: true,
      hand: {
        cards: [],
        bet: 300,
        insuranceBet: 0,
        sideBets: { pair: 0, twentyOnePlusThree: 0 },
        sideBetPairWon: 0,
        sideBetPlus3Won: 0,
        status: "playing",
        score: 12,
      },
    };

    // Player disconnects & reconnects mid-hand -> liquid must stay 57,700 (not overwritten to 58,000!)
    const rejoined = await royalBlackjackGameServer.onPlayerJoin!(pid, state, [pid]);
    assert.equal(rejoined.state.walletCoins[pid], 57_700);
    assert.equal(computePlayerTotalAccountCoinsInRoom(rejoined.state, pid), 58_000);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 58_000);

    // Host betting on their own private custom table must not double-count wager into host liquidity
    const hostState = structuredClone(initRes.state);
    hostState.walletCoins[pid] = 52_800; // started 58,000 -> staked 5,000 liquidity -> bet 200
    hostState.balances[pid] = 52_800;
    hostState.customTables = {
      table_priv: {
        id: "table_priv",
        name: "Host VIP",
        houseId: pid,
        createdAt: 1000,
        visits: 1,
        liquidity: 5_200, // 5,000 staked + 200 unsettled wager added in place_bet
        initialLiquidity: 5_000,
        stakedFromWallet: 5_000,
        status: "playing",
        tableCode: "1234",
        hasTableCode: true,
        isPublic: false,
        rngState: hostState.rngState,
        mode: "regular",
        winningRule: "standard",
        order: "sequential",
        minBet: 10,
        maxBet: 500,
        actionTimeLimitSec: 20,
        phase: "playing",
        balances: {},
        prizePoolCoins: 0,
        tournamentHistory: [],
        seats: [
          {
            seatIndex: 0,
            playerId: pid,
            isReady: true,
            hand: {
              cards: [],
              bet: 200,
              insuranceBet: 0,
              sideBets: { pair: 0, twentyOnePlusThree: 0 },
              sideBetPairWon: 0,
              sideBetPlus3Won: 0,
              status: "playing",
              score: 15,
            },
          },
        ],
        dealerHand: null,
        deck: [],
        discardCount: 0,
        turnOrder: [0],
        currentTurnSeatIndex: 0,
        phaseStartElapsedSec: 0,
        roundsPlayed: 0,
        lastSettlementUnit: null,
      },
    };
    assert.equal(
      computePlayerTotalAccountCoinsInRoom(hostState, pid),
      58_000,
      "Unsettled custom-table wager must not be double-counted into both seat wager and host liquidity"
    );
  });

  it("awaits in-flight standing flush on loadDurablePlayerWallet so fast room switches read latest balance", async () => {
    const pid = "usr_fast_reload";
    const cloud = createStatefulCloudPlatformMock({ [pid]: { walletCoins: 20_000, revision: 2 } });
    cloud.setPutDelayMs(60);
    registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "room_fast_1",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "5".repeat(64) },
    });
    initRes.state.walletCoins[pid] = 20_400;
    initRes.state.balances[pid] = 20_400;
    // Start async flush (takes 60ms) without awaiting it
    persistRoomWalletsToDurableStore(initRes.state, [pid]);

    // Immediately reload in a new room -> loadDurablePlayerWallet must await flush and read 20,400!
    const reloaded = await loadDurablePlayerWallet(pid, "room_fast_2", 900);
    assert.equal(reloaded.status, "found");
    assert.equal(reloaded.walletCoins, 20_400);
    assert.equal(cloud.getStandingWallet(pid), 20_400);
  });
});
