import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateRankStats,
  mergeRankPlayerRecords,
} from "../../components/blackjack/rank/rankStatsAggregator";
import { createEmptyPersonalArchive } from "../../store/game/archiveParsers";
import {
  PLAYER_CAREER_HISTORY_COLLECTION,
  createEmptyPlayerCareerAggregates,
  flushPlayerCareerToPlatformDataAsync,
  recordSettledRoundToPlayerCareer,
  resetCareerHistoryLedgerForTests,
} from "../../backend/platform/platformCareerHistoryLedger";
import {
  PLAYER_STANDINGS_COLLECTION,
  registerLocalPlatformDataFetchInterceptor,
} from "../../backend/platform/platformSchemasAndProfiles";
import {
  inMemoryPlayerAccountLedger,
  inMemoryPlayerCareerByPlayer,
  setPersistedPrimaryRoundHistory,
  setPersistedRecentSettledRounds,
} from "../../backend/platform/platformLedgerStore";
import {
  countedStandingRoundIdsByPlayer,
  flushPlayerStandingToPlatformDataAsync,
  persistRoomWalletsToDurableStore,
} from "../../backend/platform/platformWalletLedger";
import { confirmedCloudStandingByPlayer } from "../../backend/platform/platformStandingCloudSync";
import { royalBlackjackGameServer } from "../../backend/platform/gameServer";
import type { ArchivedRoundPayload, PlayerCareerSnapshot } from "../../backend/platform/types";
import type { GameRecord } from "../../types/blackjack";

function createMockPlatformDataInterceptor() {
  const schemas = new Map<string, unknown>();
  const records = new Map<string, { value: Record<string, unknown>; revision: number; deleted: boolean }>();

  const makeKey = (collection: string, id: string) => `${collection}:${id}`;

  const interceptor: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const op = urlStr.replace(/^http:\/\/platform\.data\/+/, "");
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    const req = body.request || {};

    if (op === "schema") {
      schemas.set(req.collection, req.schema);
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (op === "get") {
      const key = makeKey(req.collection, req.id);
      const rec = records.get(key);
      return new Response(
        JSON.stringify({
          success: true,
          data: rec ? { id: req.id, value: rec.value, revision: rec.revision, deleted: rec.deleted } : null,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (op === "mutate") {
      const results: Array<{ collection: string; id: string; revision: number; deleted: boolean }> = [];
      for (const mut of req.mutations || []) {
        const key = makeKey(mut.collection, mut.id);
        const existing = records.get(key);
        const curRev = existing ? existing.revision : 0;
        if (mut.expectedRevision !== curRev) {
          return new Response(
            JSON.stringify({ success: false, code: "DATA_REVISION_CONFLICT", error: "conflict" }),
            { status: 409, headers: { "content-type": "application/json" } }
          );
        }
        const nextRev = curRev + 1;
        records.set(key, { value: structuredClone(mut.value), revision: nextRev, deleted: false });
        results.push({ collection: mut.collection, id: mut.id, revision: nextRev, deleted: false });
      }
      return new Response(
        JSON.stringify({ success: true, data: { idempotencyKey: req.idempotencyKey, items: results } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (op === "query") {
      return new Response(JSON.stringify({ success: true, data: { items: [], nextCursor: null } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ success: false, code: "NOT_FOUND" }), { status: 404 });
  };

  return { interceptor, records, schemas };
}

test("aggregateRankStats preserves personalArchive.legacyAggregates even when live detailed records exist", () => {
  const archive = createEmptyPersonalArchive();
  archive.legacyAggregates.regularRounds = 10;
  archive.legacyAggregates.regularWins = 6;
  archive.legacyAggregates.regularNet = 300;
  archive.legacyAggregates.regularBlackjacks = 2;

  const liveRecord: GameRecord = {
    id: "round_live_1",
    tableId: "table_1",
    tableName: "Table #1",
    tableMode: "regular",
    tableMinBet: 10,
    result: "win",
    amountWon: 100,
    timestamp: 1_750_000_000_000,
    dealerScore: 18,
    currency: "Gcoin",
    seatResults: [
      {
        seatIndex: 0,
        userId: "player_1",
        bet: 50,
        win: 100,
        net: 50,
        action: "won",
        score: 20,
      },
    ],
  };

  const merged = mergeRankPlayerRecords({}, [liveRecord], archive, null, "player_1");
  const stats = aggregateRankStats({}, merged, archive, null, "player_1");

  assert.equal(stats.totalRounds, 11);
  assert.equal(stats.totalWins, 7);
  assert.equal(stats.totalNet, 350);
  assert.equal(stats.regular.blackjacks, 2);
});

test("aggregateRankStats deduplicates career recentRounds vs live records and uplifts legacy playerStandings", () => {
  const archive = createEmptyPersonalArchive();
  const career: PlayerCareerSnapshot = {
    aggregates: {
      ...createEmptyPlayerCareerAggregates(),
      regularRounds: 1,
      regularWins: 1,
      regularNet: 50,
      bestSingleWin: 50,
    },
    recentRounds: [
      {
        id: "r_new_1",
        tableId: "table_1",
        tableName: "Table #1",
        tableMode: "regular",
        tableMinBet: 10,
        result: "win",
        amountWon: 100,
        timestamp: 1_750_000_001_000,
        dealerScore: 17,
        currency: "Gcoin",
        seatResults: [
          {
            seatIndex: 0,
            userId: "player_legacy",
            bet: 50,
            win: 100,
            net: 50,
            action: "won",
            score: 20,
          },
        ],
      },
    ],
    standingFallback: {
      handsPlayed: 26,
      handsWon: 13,
      blackjacks: 2,
      netProfit: 500,
    },
    firstRecordedRoundTs: 1_750_000_001_000,
    updatedAtMs: 1_750_000_001_000,
  };

  // Pass the exact same round in gameRecords to ensure ZERO double counting
  const duplicateLive: GameRecord[] = [career.recentRounds[0]];
  const merged = mergeRankPlayerRecords({}, duplicateLive, archive, career, "player_legacy");
  assert.equal(merged.length, 1);

  const stats = aggregateRankStats({}, merged, archive, career, "player_legacy");
  assert.equal(stats.totalRounds, 26);
  assert.equal(stats.totalWins, 13);
  assert.equal(stats.overallWinRate, 50);
  assert.equal(stats.regular.blackjacks, 2);
  assert.equal(stats.totalNet, 500);
});

test("durable playerCareerHistory + playerStandings persist across full server restart / release rollover", async () => {
  const mock = createMockPlatformDataInterceptor();
  registerLocalPlatformDataFetchInterceptor(mock.interceptor);
  resetCareerHistoryLedgerForTests();
  inMemoryPlayerAccountLedger.clear();
  inMemoryPlayerCareerByPlayer.clear();
  countedStandingRoundIdsByPlayer.clear();
  confirmedCloudStandingByPlayer.clear();
  setPersistedPrimaryRoundHistory([]);
  setPersistedRecentSettledRounds([]);

  try {
    const pid = "usr_cross_release_1";
    const initA = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "match_release_v1",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "a".repeat(64) },
    });
    const stateA = initA.state;

    const round1: ArchivedRoundPayload = {
      roundId: "match_release_v1_table_1_seq_1_r_1",
      tableId: "table_1",
      tableName: "Table #1",
      tableMode: "regular",
      tableMinBet: 10,
      timestamp: 1_750_100_001_000,
      dealerScore: 18,
      winnings: { [pid]: 200 },
      seatResults: [
        {
          seatIndex: 0,
          userId: pid,
          bet: 100,
          win: 200,
          net: 100,
          action: "won",
          score: 20,
        },
      ],
    };
    const round2: ArchivedRoundPayload = {
      roundId: "match_release_v1_table_1_seq_1_r_2",
      tableId: "table_1",
      tableName: "Table #1",
      tableMode: "regular",
      tableMinBet: 10,
      timestamp: 1_750_100_002_000,
      dealerScore: 19,
      winnings: { [pid]: 250 },
      seatResults: [
        {
          seatIndex: 0,
          userId: pid,
          bet: 100,
          win: 250,
          net: 150,
          action: "blackjack",
          score: 21,
        },
      ],
    };

    stateA.walletCoins[pid] = 5250;
    stateA.balances[pid] = 5250;
    stateA.matchSettledRounds = [round1, round2];
    recordSettledRoundToPlayerCareer(stateA, round1);
    recordSettledRoundToPlayerCareer(stateA, round2);
    persistRoomWalletsToDurableStore(stateA, [pid]);

    await flushPlayerCareerToPlatformDataAsync(pid);
    await flushPlayerStandingToPlatformDataAsync(pid);

    const savedCareer = mock.records.get(`${PLAYER_CAREER_HISTORY_COLLECTION}:${pid}`);
    const savedStanding = mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`);
    assert.ok(savedCareer, "playerCareerHistory doc should be written to platform.data");
    assert.ok(savedStanding, "playerStandings doc should be written to platform.data");
    assert.equal(savedCareer.value.regularRounds, 2);
    assert.equal(savedCareer.value.regularWins, 2);
    assert.equal(savedCareer.value.regularBlackjacks, 1);
    assert.equal(savedCareer.value.regularNet, 250);
    assert.equal(savedStanding.value.handsPlayed, 2);

    // Simulate a brand-new container / release v2 by wiping ALL in-memory server state
    resetCareerHistoryLedgerForTests();
    inMemoryPlayerAccountLedger.clear();
    inMemoryPlayerCareerByPlayer.clear();
    countedStandingRoundIdsByPlayer.clear();
    confirmedCloudStandingByPlayer.clear();
    setPersistedPrimaryRoundHistory([]);
    setPersistedRecentSettledRounds([]);

    const initB = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "match_release_v2",
      matchSeq: 1,
      players: [],
      options: { randomSeed: "b".repeat(64) },
    });
    const joinRes = await royalBlackjackGameServer.onPlayerJoin!(pid, initB.state, [pid]);
    const priv = (joinRes.playerViews as Record<string, any>)?.[pid]?.self?.privateState;
    assert.ok(priv?.playerCareer, "playerCareer should be hydrated into privateState on join in new release");
    assert.equal(priv.playerCareer.aggregates.regularRounds, 2);
    assert.equal(priv.playerCareer.aggregates.regularWins, 2);
    assert.equal(priv.playerCareer.aggregates.regularBlackjacks, 1);
    assert.equal(priv.playerCareer.aggregates.regularNet, 250);
    assert.equal(priv.playerCareer.recentRounds.length, 2);
    assert.equal(priv.playerCareer.standingFallback?.handsPlayed, 2);

    // Play 1 more hand in v2 and verify standings handsPlayed increments to 3 (not stuck at 2!)
    const stateB = joinRes.state;
    const round3: ArchivedRoundPayload = {
      roundId: "match_release_v2_table_1_seq_1_r_1",
      tableId: "table_1",
      tableName: "Table #1",
      tableMode: "regular",
      tableMinBet: 10,
      timestamp: 1_750_200_001_000,
      dealerScore: 20,
      winnings: { [pid]: 0 },
      seatResults: [
        {
          seatIndex: 0,
          userId: pid,
          bet: 50,
          win: 0,
          net: -50,
          action: "lost",
          score: 18,
        },
      ],
    };
    stateB.walletCoins[pid] = 5200;
    stateB.balances[pid] = 5200;
    stateB.matchSettledRounds = [round3];
    recordSettledRoundToPlayerCareer(stateB, round3);
    persistRoomWalletsToDurableStore(stateB, [pid]);

    await flushPlayerCareerToPlatformDataAsync(pid);
    await flushPlayerStandingToPlatformDataAsync(pid);

    const savedCareerV2 = mock.records.get(`${PLAYER_CAREER_HISTORY_COLLECTION}:${pid}`);
    const savedStandingV2 = mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`);
    assert.equal(savedCareerV2?.value.regularRounds, 3);
    assert.equal(savedCareerV2?.value.regularWins, 2);
    assert.equal(savedCareerV2?.value.regularNet, 200);
    assert.equal(savedStandingV2?.value.handsPlayed, 3);
    assert.equal(savedStandingV2?.value.handsWon, 2);
  } finally {
    registerLocalPlatformDataFetchInterceptor(null);
    resetCareerHistoryLedgerForTests();
  }
});
