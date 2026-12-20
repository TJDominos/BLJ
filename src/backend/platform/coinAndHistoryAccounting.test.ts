import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  buildDailyClaimRequestId,
  buildWelcomeBonusRequestId,
  DAILY_FREE_CLAIM_COINS,
  DAILY_FREE_CLAIM_ITEM_ID,
  WELCOME_BONUS_COINS,
  WELCOME_BONUS_ITEM_ID,
  WELCOME_BONUS_PACK_NAME,
} from "./coinPackCatalog";
import { royalBlackjackGameServer } from "./gameServer";
import {
  inMemoryPlayerAccountLedger,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  inMemoryPurchaseHistoryByPlayer,
  registerLocalLedgerPersistenceAdapter,
} from "./platformLedgerStore";
import {
  hydratePlayerCareerHistoryIntoState,
  resetCareerHistoryLedgerForTests,
} from "./platformCareerHistoryLedger";
import {
  hydratePlayerPurchaseHistoryIntoState,
  loadPlayerCoinHistoryPage,
  resetPurchaseHistoryLedgerForTests,
} from "./platformPurchaseHistoryLedger";
import {
  loadAllPlayerRoundHistoryAndAggregates,
  loadPlayerRoundHistoryPage,
  PLAYER_ROUND_HISTORY_COLLECTION,
  resetRoundHistoryLedgerForTests,
} from "./platformRoundHistoryLedger";
import { PLAYER_COIN_PURCHASES_COLLECTION } from "./platformPurchaseHistoryHelpers";
import { registerLocalPlatformDataFetchInterceptor } from "./platformSchemasAndProfiles";
import {
  computePlayerTotalAccountCoinsInRoom,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import { buildCachedRoomPlayerViews } from "./viewProjection";
import {
  aggregateRankStats,
  mergeRankPlayerRecords,
} from "../../components/blackjack/rank/rankStatsAggregator";
import {
  mergeCoinPurchaseRecords,
  summarizeCoinPurchases,
} from "../../components/blackjack/rank/purchaseHistoryHelpers";
import {
  computeHistoryPaginationPatch,
  createEmptyHistoryPaginationSlice,
} from "../../store/game/historyPaginationHelpers";
import { createEmptyPersonalArchive } from "../../store/game/archiveParsers";
import type {
  CoinPurchaseRecord,
  PlayerCareerRoundRecord,
  RoyalBlackjackRoomState,
} from "./types";

async function initRoomStateForTest(
  playerId: string,
  walletCoins: number
): Promise<RoyalBlackjackRoomState> {
  const initRes = await royalBlackjackGameServer.init({
    matchId: "m_coin_accounting_test",
    gameId: "local-game",
    players: [playerId],
    matchSeq: 1,
    options: {
      mode: "regular",
      minBet: 10,
      maxBet: 1000,
      actionTimeLimitSec: 20,
      initialWalletCoins: { [playerId]: walletCoins },
    },
  });
  const state = initRes.state;
  state.walletCoins[playerId] = walletCoins;
  state.walletSyncStateByPlayer = { ...(state.walletSyncStateByPlayer || {}), [playerId]: "verified" };
  return state;
}

function createPaginatedPlatformDataMock(params: {
  rounds: Array<{ id: string; value: Record<string, unknown> }>;
  coins: Array<{ id: string; value: Record<string, unknown> }>;
}) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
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

describe("Coin accounting, full career history scan, and pagination", () => {
  beforeEach(() => {
    registerLocalLedgerPersistenceAdapter({ load: () => null, save: () => {} });
    registerLocalPlatformDataFetchInterceptor(null);
    inMemoryPlayerAccountLedger.clear();
    inMemoryPlayerCareerByPlayer.clear();
    inMemoryPlayerRoundHistoryByPlayer.clear();
    inMemoryPurchaseHistoryByPlayer.clear();
    resetCareerHistoryLedgerForTests();
    resetRoundHistoryLedgerForTests();
    resetPurchaseHistoryLedgerForTests();
  });

  afterEach(() => {
    registerLocalPlatformDataFetchInterceptor(null);
    registerLocalLedgerPersistenceAdapter(null);
  });

  it("keeps total coins invariant across betting/playing/dealer_turn and keeps netProfit purely gameplay-based", async () => {
    const pid = "player_acct_1";
    const state = await initRoomStateForTest(pid, 10_000);
    inMemoryPlayerAccountLedger.clear();

    // Seat the player on primary table
    state.seats[0].playerId = pid;
    state.seats[0].hand = null;

    // Initial persist at 10,000 coins
    persistRoomWalletsToDurableStore(state);
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 10_000);
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.netProfit ?? 0, 0);

    // Player wagers 200 main + 50 pair + 50 21+3 + 100 insurance = 400 locked (liquid wallet drops to 9,600)
    state.walletCoins[pid] = 9_600;
    state.seats[0].hand = {
      cards: [],
      bet: 200,
      sideBets: { pair: 50, twentyOnePlusThree: 50 },
      sideBetPairWon: 0,
      sideBetPlus3Won: 0,
      insuranceBet: 100,
      status: "playing",
      score: 0,
      isDoubled: false,
    };

    for (const activePhase of ["betting", "playing", "dealer_turn"] as const) {
      state.phase = activePhase;
      assert.equal(
        computePlayerTotalAccountCoinsInRoom(state, pid),
        10_000,
        `Active wager must remain locked in total coins during ${activePhase}`
      );
      persistRoomWalletsToDurableStore(state);
      assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 10_000);
      assert.equal(
        inMemoryPlayerAccountLedger.get(pid)?.netProfit ?? 0,
        0,
        `Mid-hand ${activePhase} persist must never mutate netProfit`
      );
    }

    // Daily claim (+1,000) and Coin Pack purchase (+50,000) increase wallet but NEVER gameplay netProfit
    state.phase = "settled";
    state.seats[0].hand = null;
    state.walletCoins[pid] = 61_000;
    persistRoomWalletsToDurableStore(state);
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 61_000);
    assert.equal(
      inMemoryPlayerAccountLedger.get(pid)?.netProfit ?? 0,
      0,
      "Claims & purchases must never pollute gameplay netProfit"
    );
  });

  it("scans ALL pages (>120 rounds & >120 coin records) for exact career stats, bestSingleWin, sideBets, and pagination", async () => {
    const pid = "player_full_scan";
    const baseTs = 1_710_000_000_000;

    // Create 135 durable round records across 2 platform.data query pages
    const mockRounds = Array.from({ length: 135 }, (_, idx) => {
      const roundNum = 135 - idx;
      const isBigWin = roundNum === 12; // lives on page 2!
      const isSideHit = roundNum === 5; // lives on page 2!
      const net = isBigWin ? 1_750 : roundNum % 2 === 0 ? 100 : -50;
      const pairBet = isSideHit ? 50 : 0;
      const pairWin = isSideHit ? 1_300 : 0;
      const seatResults = [
        {
          seatIndex: 0, userId: pid, userName: "Tester",
          bet: isBigWin ? 1000 : 100, net,
          score: isBigWin ? 21 : net > 0 ? 20 : 16,
          action: isBigWin ? "Blackjack 3:2" : net > 0 ? "Won" : "Lost",
          sideBet: pairBet, sideBetWin: pairWin, pairBet, pairWin, plus3Bet: 0, plus3Win: 0,
        },
      ];
      return {
        id: `${pid}__round_${roundNum}`,
        value: {
          playerId: pid, roundId: `round_${roundNum}`, tableId: "table_1", tableName: "Royal Table #1",
          tableMode: "regular", tableMinBet: 50,
          result: isBigWin ? "blackjack" : net > 0 ? "win" : "lose",
          amountWon: net, dealerScore: 18, timestamp: baseTs + roundNum * 1000,
          seatResultsJson: JSON.stringify(seatResults),
        },
      };
    });

    // Create 125 durable coin records: 1 welcome bonus + 120 daily claims + 4 fulfilled Starter Packs
    const mockCoins: Array<{ id: string; value: Record<string, unknown> }> = [
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `req_pack_${i + 1}`,
        value: {
          playerId: pid, requestId: `req_pack_${i + 1}`, itemId: "coins_pack_1",
          packName: "Starter Pack - 10,000 Coins", usdAmount: 1, gcoinAmount: 10,
          coinsAdded: 10_000, status: "FULFILLED", code: "OK", timestamp: baseTs + 200_000 + i * 1000,
        },
      })),
      ...Array.from({ length: 120 }, (_, idx) => {
        const d = idx + 1;
        const dayStr = `2026-01-${String((d % 28) + 1).padStart(2, "0")}`;
        const reqId = `${buildDailyClaimRequestId(pid, dayStr)}_${d}`;
        return {
          id: reqId,
          value: {
            playerId: pid, requestId: reqId, itemId: DAILY_FREE_CLAIM_ITEM_ID,
            packName: "Daily Free Coins - 1,000 Coins", usdAmount: 0, gcoinAmount: 0,
            coinsAdded: DAILY_FREE_CLAIM_COINS, status: "CLAIMED", code: dayStr, timestamp: baseTs + d * 1000,
          },
        };
      }),
      {
        id: buildWelcomeBonusRequestId(pid),
        value: {
          playerId: pid, requestId: buildWelcomeBonusRequestId(pid), itemId: WELCOME_BONUS_ITEM_ID,
          packName: WELCOME_BONUS_PACK_NAME, usdAmount: 0, gcoinAmount: 0,
          coinsAdded: WELCOME_BONUS_COINS, status: "CLAIMED", code: "WELCOME", timestamp: baseTs - 5000,
        },
      },
    ];
    mockCoins.sort((a, b) => Number(b.value.timestamp) - Number(a.value.timestamp));

    registerLocalPlatformDataFetchInterceptor(
      createPaginatedPlatformDataMock({ rounds: mockRounds, coins: mockCoins })
    );

    const state = await initRoomStateForTest(pid, 161_000);
    const hydratedCareer = await hydratePlayerCareerHistoryIntoState(state, pid, null, 2000);
    assert.ok(hydratedCareer);
    assert.equal(hydratedCareer.aggregates.regularRounds, 135);
    assert.equal(hydratedCareer.aggregates.bestSingleWin, 1_750, "Must detect page-2 bestSingleWin");
    assert.equal(hydratedCareer.aggregates.regularSideBetHands, 1, "Must detect page-2 side bet");
    assert.equal(hydratedCareer.aggregates.regularPairWins, 1);
    assert.equal(hydratedCareer.aggregates.regularSideBetNet, 1_250);
    assert.equal(hydratedCareer.totalRecordedRoundsCount, 135);
    assert.equal(hydratedCareer.recentRounds.length, 20);
    assert.ok(hydratedCareer.roundsNextCursor, "Should expose cursor for page 2+");

    // Paginate rounds page 2 & verify distinct items
    const roundPage2 = await loadPlayerRoundHistoryPage(pid, hydratedCareer.roundsNextCursor, 20, 2000);
    assert.equal(roundPage2.items.length, 20);
    assert.equal(roundPage2.hasMore, true);
    assert.equal(roundPage2.totalCount, 135);
    assert.notEqual(roundPage2.items[0].id, hydratedCareer.recentRounds[0].id);

    // Hydrate coin history & verify all-history totals
    await hydratePlayerPurchaseHistoryIntoState(state, pid, 2000);
    const coinSummary = state.coinSummaryByPlayer?.[pid];
    assert.ok(coinSummary);
    assert.equal(coinSummary.welcomeBonusCoins, 1_000);
    assert.equal(coinSummary.dailyClaimsCount, 120);
    assert.equal(coinSummary.dailyClaimedCoins, 120_000);
    assert.equal(coinSummary.totalClaimedCoins, 121_000);
    assert.equal(coinSummary.totalPurchasedCoins, 40_000);
    assert.equal(coinSummary.totalAcquiredCoins, 161_000);
    assert.equal(coinSummary.totalRecordsCount, 125);
    assert.equal(state.purchaseHistoryByPlayer?.[pid]?.length, 20);
    assert.ok(coinSummary.coinsNextCursor);

    // Paginate coin records page 2
    const coinPage2 = await loadPlayerCoinHistoryPage(pid, coinSummary.coinsNextCursor, 20, 2000);
    assert.equal(coinPage2.items.length, 20);
    assert.equal(coinPage2.hasMore, true);
    assert.equal(coinPage2.totalCount, 125);

    // Verify full round scan directly matches
    const directScan = await loadAllPlayerRoundHistoryAndAggregates(pid, 2000);
    assert.equal(directScan.totalCount, 135);
    assert.equal(directScan.aggregates.bestSingleWin, 1_750);
  });

  it("invalidates viewProjection cache on career, coinSummary, and historyPageResponse changes", async () => {
    const pid = "player_view_cache";
    const state = await initRoomStateForTest(pid, 5_000);
    state.coinSummaryByPlayer = {};
    state.historyPageResponseByPlayer = {};

    const view1 = buildCachedRoomPlayerViews(state, [pid])[pid] as Record<string, any>;
    assert.equal(view1.self.privateState.coinSummary, null);

    // Mutate coinSummary without bumping viewRev -> cache must still invalidate!
    state.coinSummaryByPlayer[pid] = {
      welcomeBonusCoins: 1000,
      dailyClaimedCoins: 2000,
      dailyClaimsCount: 2,
      totalClaimedCoins: 3000,
      totalPurchasedCoins: 10000,
      fulfilledOrdersCount: 1,
      pendingOrdersCount: 0,
      failedOrdersCount: 0,
      totalOrdersCount: 1,
      totalAcquiredCoins: 13000,
      totalGcoinSpent: 10,
      totalUsdSpent: 1,
      totalRecordsCount: 4,
      coinsNextCursor: null,
      updatedAtMs: Date.now(),
    };
    const view2 = buildCachedRoomPlayerViews(state, [pid])[pid] as Record<string, any>;
    assert.equal(view2.self.privateState.coinSummary.totalAcquiredCoins, 13000);

    // Mutate historyPageResponse without bumping viewRev -> cache must still invalidate!
    state.historyPageResponseByPlayer[pid] = {
      historyType: "rounds",
      pageSeq: 1,
      requestedCursor: "offset:20",
      nextCursor: "offset:40",
      hasMore: true,
      totalCount: 55,
      roundItems: [],
    };
    const view3 = buildCachedRoomPlayerViews(state, [pid])[pid] as Record<string, any>;
    assert.equal(view3.self.privateState.historyPageResponse.pageSeq, 1);
  });

  it("reconciles frontend rankStatsAggregator, purchaseHistoryHelpers, and pagination state cleanly", () => {
    const pid = "player_ui_1";
    const roundA: PlayerCareerRoundRecord = {
      id: "r_101",
      tableId: "table_1",
      tableName: "Royal Table #1",
      tableMode: "regular",
      tableMinBet: 100,
      result: "blackjack",
      amountWon: 850,
      timestamp: 1_710_000_001_000,
      dealerScore: 17,
      seatResults: [
        {
          seatIndex: 0,
          userId: pid,
          bet: 200,
          net: 850,
          score: 21,
          action: "Blackjack 3:2",
          sideBet: 50,
          sideBetWin: 600,
          pairBet: 50,
          pairWin: 600,
          plus3Bet: 0,
          plus3Win: 0,
        },
      ],
      currency: "Gcoin",
    };

    const legacyCareer = {
      aggregates: {
        regularRounds: 10, regularWins: 5, regularNet: 400, regularBlackjacks: 1,
        regularDoubles: 0, regularSplits: 0, regularSideBetHands: 0, regularSideBetWins: 0,
        regularSideBetNet: 0, regularSideBetGrossWin: 0, regularPairWins: 0, regularPlus3Wins: 0,
        bestSingleWin: 0, tournamentRounds: 0, tournamentWins: 0, tournamentNet: 0,
        tournamentBlackjacks: 0, tournamentSideBetHands: 0, tournamentSideBetWins: 0,
        tournamentSideBetNet: 0, tournamentSideBetGrossWin: 0, tournamentPairWins: 0,
        tournamentPlus3Wins: 0, tournamentsEntered: 0, tournamentsWon: 0, tournamentPrizeCoinsWon: 0,
      },
      recentRounds: [roundA],
      totalRecordedRoundsCount: 25,
      roundsNextCursor: "offset:20",
      updatedAtMs: 1_710_000_002_000,
    };

    const mergedRecords = mergeRankPlayerRecords(
      {},
      [],
      createEmptyPersonalArchive(),
      legacyCareer,
      pid,
      [roundA]
    );
    assert.equal(mergedRecords.length, 1);

    const stats = aggregateRankStats({}, mergedRecords, createEmptyPersonalArchive(), legacyCareer, pid);
    assert.equal(stats.bestSingleWin, 850, "Must repair bestSingleWin from detailed records");
    assert.equal(stats.sideBets.hands, 1, "Must repair side bets from detailed records");
    assert.equal(stats.sideBets.pairWins, 1);
    assert.equal(stats.sideBets.net, 550);

    // Coin summary reconciliation with welcome + daily + purchase + server totals
    const page1Coins: CoinPurchaseRecord[] = [
      {
        requestId: buildWelcomeBonusRequestId(pid),
        itemId: WELCOME_BONUS_ITEM_ID,
        packName: WELCOME_BONUS_PACK_NAME,
        usdAmount: 0,
        gcoinAmount: 0,
        coinsAdded: WELCOME_BONUS_COINS,
        status: "CLAIMED",
        code: "WELCOME",
        timestamp: 1_710_000_000_000,
      },
    ];
    const displayCoins = mergeCoinPurchaseRecords(page1Coins, [], null, pid);
    assert.equal(displayCoins[0].recordKind, "welcome");

    const reconciled = summarizeCoinPurchases(displayCoins, {
      welcomeBonusCoins: 1_000, dailyClaimedCoins: 5_000, dailyClaimsCount: 5,
      totalClaimedCoins: 6_000, totalPurchasedCoins: 50_000, fulfilledOrdersCount: 1,
      pendingOrdersCount: 0, failedOrdersCount: 0, totalOrdersCount: 1,
      totalAcquiredCoins: 56_000, totalGcoinSpent: 50, totalUsdSpent: 5,
      totalRecordsCount: 7, coinsNextCursor: null, updatedAtMs: Date.now(),
    });
    assert.equal(reconciled.totalClaimedCoins, 6_000);
    assert.equal(reconciled.totalPurchasedCoins, 50_000);
    assert.equal(reconciled.totalAcquiredCoins, 56_000);

    // Pagination slice accumulates pages without resetting on subsequent ticks
    const slice1 = computeHistoryPaginationPatch({
      prev: createEmptyHistoryPaginationSlice(),
      privateState: {
        playerCareer: legacyCareer,
        purchaseHistory: page1Coins,
        historyPageResponse: {
          historyType: "rounds",
          pageSeq: 1,
          requestedCursor: "offset:20",
          nextCursor: null,
          hasMore: false,
          totalCount: 25,
          roundItems: [{ ...roundA, id: "r_050", timestamp: 1_709_999_999_000 }],
        },
      },
      isSameIdentity: true,
    });
    assert.equal(slice1.loadedCareerRounds.length, 2);
    assert.equal(slice1.roundsHistoryHasMore, false);

    // Next tick with no new historyPageResponse preserves loadedCareerRounds
    const slice2 = computeHistoryPaginationPatch({
      prev: slice1,
      privateState: { playerCareer: legacyCareer, purchaseHistory: page1Coins },
      isSameIdentity: true,
    });
    assert.equal(slice2.loadedCareerRounds.length, 2);
  });
});
