import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  hasPendingAsyncHistoryResultsForRoom,
  resetAsyncHistoryRefreshManagerForTests,
} from "./asyncHistoryRefreshManager";
import {
  DAILY_FREE_CLAIM_COINS,
  DAILY_FREE_CLAIM_ITEM_ID,
  WELCOME_BONUS_COINS,
  WELCOME_BONUS_ITEM_ID,
  WELCOME_BONUS_PACK_NAME,
  buildDailyClaimRequestId,
  buildWelcomeBonusRequestId,
} from "./coinPackCatalog";
import { royalBlackjackGameServer } from "./gameServer";
import {
  inMemoryPlayerAccountLedger,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  inMemoryPurchaseHistoryByPlayer,
  registerLocalLedgerPersistenceAdapter,
} from "./platformLedgerStore";
import { resetCareerHistoryLedgerForTests } from "./platformCareerHistoryLedger";
import { PLAYER_COIN_PURCHASES_COLLECTION } from "./platformPurchaseHistoryHelpers";
import { resetPurchaseHistoryLedgerForTests } from "./platformPurchaseHistoryLedger";
import {
  PLAYER_ROUND_HISTORY_COLLECTION,
  resetRoundHistoryLedgerForTests,
} from "./platformRoundHistoryLedger";
import { registerLocalPlatformDataFetchInterceptor } from "./platformSchemasAndProfiles";
import { canFastPathIdleTick } from "./roomTickTimeoutHelpers";
import type { RoyalBlackjackRoomState } from "./types";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSlowPaginatedPlatformDataMock(params: {
  delayMs: number;
  rounds: Array<{ id: string; value: Record<string, unknown> }>;
  coins: Array<{ id: string; value: Record<string, unknown> }>;
}) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    await delay(params.delayMs);
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const operation = new URL(urlStr).pathname.replace(/^\/+/, "");
    const envelope = init?.body ? (JSON.parse(String(init.body)) as { request?: Record<string, any> }) : {};
    const req = envelope.request || {};

    if (operation === "schema") {
      return Response.json({ success: true, data: { registered: true } });
    }
    if (operation === "query") {
      const source =
        req.collection === PLAYER_ROUND_HISTORY_COLLECTION
          ? params.rounds
          : req.collection === PLAYER_COIN_PURCHASES_COLLECTION
          ? params.coins
          : [];
      const offset = req.cursor ? Math.max(0, Number.parseInt(String(req.cursor), 10) || 0) : 0;
      const limit = Math.max(1, Number(req.limit || 100));
      const slice = source.slice(offset, offset + limit).map((item, idx) => ({
        id: item.id,
        revision: 1,
        deleted: false,
        updatedAt: Date.now() - idx,
        value: item.value,
      }));
      const nextCursor = offset + limit < source.length ? String(offset + limit) : null;
      return Response.json({ success: true, data: { items: slice, nextCursor } });
    }
    if (operation === "get") {
      return Response.json({ success: true, data: null });
    }
    if (operation === "mutate") {
      const muts = Array.isArray(req.mutations) ? req.mutations : [];
      return Response.json({
        success: true,
        data: {
          idempotencyKey: req.idempotencyKey || "k",
          items: muts.map((m: Record<string, any>) => ({
            collection: m.collection,
            id: m.id,
            revision: (Number(m.expectedRevision) || 0) + 1,
            deleted: m.op === "delete",
          })),
        },
      });
    }
    return Response.json({ success: true, data: null });
  }) as typeof fetch;
}

async function initState(playerId: string): Promise<RoyalBlackjackRoomState> {
  const res = await royalBlackjackGameServer.init({
    matchId: "m_async_refresh_test",
    gameId: "local-game",
    players: [playerId],
    matchSeq: 1,
    options: {
      mode: "regular",
      minBet: 10,
      maxBet: 1000,
      actionTimeLimitSec: 20,
      initialWalletCoins: { [playerId]: 25_000 },
    },
  });
  res.state.viewRev = 1;
  res.state.walletSyncStateByPlayer = { [playerId]: "verified" };
  return res.state;
}

function buildMockDataset(pid: string) {
  const baseTs = 1_710_000_000_000;
  const rounds = Array.from({ length: 130 }, (_, idx) => {
    const net = idx === 115 ? 1450 : idx % 2 === 0 ? 100 : -50;
    return {
      id: `rh_${pid}_r_${idx}`,
      value: {
        playerId: pid,
        roundId: `r_${String(idx).padStart(4, "0")}`,
        tableId: "table_1",
        tableName: "Royal Table #1",
        tableMode: "regular",
        tableMinBet: 10,
        result: net > 0 ? "win" : "lose",
        amountWon: net,
        dealerScore: 18,
        timestamp: baseTs + (130 - idx) * 1000,
        seatResultsJson: JSON.stringify([
          {
            seatIndex: 0,
            userId: pid,
            bet: 50,
            net,
            score: net > 0 ? 20 : 16,
            action: net > 0 ? "Win" : "Lost",
            sideBet: 0,
            sideBetWin: 0,
          },
        ]),
      },
    };
  });

  const coins = [
    {
      id: buildDailyClaimRequestId(pid, "2026-12-19"),
      value: {
        playerId: pid,
        requestId: buildDailyClaimRequestId(pid, "2026-12-19"),
        itemId: DAILY_FREE_CLAIM_ITEM_ID,
        packName: "Daily Free Coins - 1,000 Coins",
        usdAmount: 0,
        gcoinAmount: 0,
        coinsAdded: DAILY_FREE_CLAIM_COINS,
        status: "CLAIMED",
        code: "2026-12-19",
        timestamp: baseTs + 5000,
      },
    },
    {
      id: buildWelcomeBonusRequestId(pid),
      value: {
        playerId: pid,
        requestId: buildWelcomeBonusRequestId(pid),
        itemId: WELCOME_BONUS_ITEM_ID,
        packName: WELCOME_BONUS_PACK_NAME,
        usdAmount: 0,
        gcoinAmount: 0,
        coinsAdded: WELCOME_BONUS_COINS,
        status: "CLAIMED",
        code: "WELCOME",
        timestamp: baseTs + 1000,
      },
    },
  ];
  return { rounds, coins };
}

describe("Non-blocking on-demand async full stats refresh and pagination", () => {
  beforeEach(() => {
    registerLocalLedgerPersistenceAdapter(null);
    registerLocalPlatformDataFetchInterceptor(null);
    inMemoryPlayerAccountLedger.clear();
    inMemoryPlayerCareerByPlayer.clear();
    inMemoryPlayerRoundHistoryByPlayer.clear();
    inMemoryPurchaseHistoryByPlayer.clear();
    resetCareerHistoryLedgerForTests();
    resetRoundHistoryLedgerForTests();
    resetPurchaseHistoryLedgerForTests();
    resetAsyncHistoryRefreshManagerForTests();
  });

  afterEach(() => {
    registerLocalPlatformDataFetchInterceptor(null);
    resetAsyncHistoryRefreshManagerForTests();
  });

  it("never blocks tick during slow multi-page refresh_purchase_history and drains results on next idle tick", async () => {
    const pid = "player_async_1";
    const { rounds, coins } = buildMockDataset(pid);
    registerLocalPlatformDataFetchInterceptor(
      createSlowPaginatedPlatformDataMock({ delayMs: 120, rounds, coins })
    );

    let state = await initState(pid);
    const t0 = Date.now();
    const res1 = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_710_000_200_000,
        inputs: [{ playerId: pid, actionId: "act_refresh_1", data: { action: "refresh_purchase_history" } }],
        commands: [],
      },
      state,
      [pid]
    );
    const tickDurationMs = Date.now() - t0;
    assert.ok(
      tickDurationMs < 80,
      `Expected non-blocking tick < 80ms despite 120ms/page cloud latency, got ${tickDurationMs}ms`
    );
    state = res1.state;
    const view1 = (res1.playerViews as Record<string, any>)[pid];
    assert.equal(view1.self.privateState.historyRefreshInFlight, true);

    // Wait until background multi-page scan completes
    const waitDeadline = Date.now() + 2500;
    while (!hasPendingAsyncHistoryResultsForRoom(state, [pid]) && Date.now() < waitDeadline) {
      await delay(25);
    }
    assert.equal(hasPendingAsyncHistoryResultsForRoom(state, [pid]), true);

    // Idle fast-path must wake up to drain the ready background results
    const idleCtx = {
      tick: 2,
      elapsedSeconds: 2,
      serverTimeMs: 1_710_000_201_000,
      inputs: [] as any[],
      commands: [] as any[],
    };
    assert.equal(canFastPathIdleTick(idleCtx, state, [pid]), false);

    const tDrain0 = Date.now();
    const res2 = await royalBlackjackGameServer.tick(idleCtx, state, [pid]);
    assert.ok(Date.now() - tDrain0 < 50, "Draining completed background results must be instant");
    state = res2.state;
    const view2 = (res2.playerViews as Record<string, any>)[pid];
    assert.equal(view2.self.privateState.historyRefreshInFlight, false);
    assert.equal(view2.self.privateState.playerCareer.totalRecordedRoundsCount, 130);
    assert.equal(view2.self.privateState.playerCareer.aggregates.regularRounds, 130);
    assert.equal(view2.self.privateState.playerCareer.aggregates.bestSingleWin, 1450);
    assert.equal(view2.self.privateState.coinSummary.totalAcquiredCoins, 2000);

    // Subsequent load_history_page serves synchronously in 0ms from warm cache
    const tPage0 = Date.now();
    const res3 = await royalBlackjackGameServer.tick(
      {
        tick: 3,
        elapsedSeconds: 3,
        serverTimeMs: 1_710_000_202_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_page_2",
            data: { action: "load_history_page", historyType: "rounds", cursor: "offset:20", pageSize: 20 },
          },
        ],
        commands: [],
      },
      state,
      [pid]
    );
    assert.ok(Date.now() - tPage0 < 50, "Warm cache pagination must be synchronous and instant");
    const view3 = (res3.playerViews as Record<string, any>)[pid];
    assert.equal(view3.self.privateState.historyPageResponse.pageSeq, 1);
    assert.equal(view3.self.privateState.historyPageResponse.roundItems.length, 20);
    assert.equal(view3.self.privateState.historyPageResponse.nextCursor, "offset:40");
  });

  it("handles cold load_history_page asynchronously without blocking tick and delivers page on next idle tick", async () => {
    const pid = "player_async_cold";
    const { rounds, coins } = buildMockDataset(pid);
    registerLocalPlatformDataFetchInterceptor(
      createSlowPaginatedPlatformDataMock({ delayMs: 120, rounds, coins })
    );

    let state = await initState(pid);
    const t0 = Date.now();
    const res1 = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_710_000_210_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_cold_page",
            data: { action: "load_history_page", historyType: "rounds", cursor: null, pageSize: 20 },
          },
        ],
        commands: [],
      },
      state,
      [pid]
    );
    assert.ok(Date.now() - t0 < 80, "Cold load_history_page must not block tick");
    state = res1.state;
    assert.equal((res1.playerViews as Record<string, any>)[pid].self.privateState.historyRefreshInFlight, true);

    const waitDeadline = Date.now() + 2500;
    while (!hasPendingAsyncHistoryResultsForRoom(state, [pid]) && Date.now() < waitDeadline) {
      await delay(25);
    }
    assert.equal(hasPendingAsyncHistoryResultsForRoom(state, [pid]), true);

    const res2 = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        serverTimeMs: 1_710_000_211_000,
        inputs: [],
        commands: [],
      },
      state,
      [pid]
    );
    const view2 = (res2.playerViews as Record<string, any>)[pid];
    assert.equal(view2.self.privateState.historyRefreshInFlight, false);
    assert.equal(view2.self.privateState.historyPageResponse.pageSeq, 1);
    assert.equal(view2.self.privateState.historyPageResponse.roundItems.length, 20);
    assert.equal(view2.self.privateState.historyPageResponse.totalCount, 130);
    assert.equal(view2.self.privateState.historyPageResponse.nextCursor, "offset:20");
  });
});
