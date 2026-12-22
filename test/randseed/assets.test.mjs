import {
  PLAYER_ROUND_HISTORY_COLLECTION,
  aggregateRankStats,
  applyAuthoritativePurchaseFulfillment,
  computePlayerTotalAccountCoinsInRoom,
  loadAllPlayerRoundHistoryAndAggregates,
  mergeCoinPurchaseRecords,
  registerLocalPlatformDataFetchInterceptor,
  royalBlackjackGameServer,
} from "../../build/game-quality-exports.mjs";
import {
  clearTestInterceptors,
  createOfflinePlatformDouble,
  resetAllInMemoryLedgers,
} from "./cloudMock.mjs";

export default async function assets({ assert, capabilities, skip }) {
  if (!capabilities.includes("purchases") && !capabilities.includes("statistics")) return skip();

  clearTestInterceptors();
  resetAllInMemoryLedgers();
  const pid = "seat_assets_a";
  const cloud = createOfflinePlatformDouble({
    [pid]: { walletCoins: 50_000, revision: 4, handsPlayed: 120, handsWon: 65, blackjacks: 11, netProfit: 1400 },
  });

  // Seed 125 paginated round records across multiple cursor pages
  const roundDocs = Array.from({ length: 125 }, (_, idx) => {
    const net = idx === 7 ? 1500 : idx % 2 === 0 ? 200 : -150;
    const isBj = idx % 10 === 0 && idx !== 7;
    const result = isBj ? "blackjack" : net > 0 ? "win" : "lose";
    const seatResult = {
      seatIndex: 0,
      userId: pid,
      bet: 150,
      net,
      action: isBj ? "blackjack" : idx === 7 ? "double_won" : net > 0 ? "won" : "lost",
      score: isBj ? 21 : 19,
      sideBetPair: idx < 5 ? 50 : 0,
      sideBetPairWon: idx === 0 ? 300 : 0,
      sideBetPlus3: 0,
      sideBetPlus3Won: 0,
    };
    return {
      id: `${pid}_r_${idx}`,
      revision: 1,
      deleted: false,
      value: {
        playerId: pid,
        roundId: `round_${idx}`,
        timestamp: 1_760_000_000_000 - idx * 5000,
        tableId: "table_1",
        tableName: "Royal Table",
        tableMode: "regular",
        tableMinBet: 10,
        result,
        amountWon: net,
        dealerScore: 18,
        seatResultsJson: JSON.stringify([seatResult]),
      },
    };
  });
  cloud.setPagedCollection(PLAYER_ROUND_HISTORY_COLLECTION, roundDocs);
  registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

  try {
    // 1. Integer conservation across custom-table host bets (no double counting)
    const initRes = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_assets_1",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "6".repeat(64) },
    });
    const state = structuredClone(initRes.state);
    state.walletCoins[pid] = 44_800; // 50,000 - 5,000 liquidity - 200 bet
    state.balances[pid] = 44_800;
    state.customTables = {
      table_host: {
        id: "table_host",
        name: "VIP Host",
        houseId: pid,
        createdAt: 1000,
        visits: 1,
        liquidity: 5_200,
        initialLiquidity: 5_000,
        stakedFromWallet: 5_000,
        status: "playing",
        tableCode: "9999",
        hasTableCode: true,
        isPublic: false,
        rngState: state.rngState,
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
              score: 16,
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
    assert.equal(computePlayerTotalAccountCoinsInRoom(state, pid), 50_000);

    // 2. Authoritative purchase fulfillment credits idempotently once per requestId (duplicate delivery ignored)
    const beforeCoins = state.walletCoins[pid];
    const reqUuid = "11111111-1111-4111-8111-111111111111";
    const fulfill1 = applyAuthoritativePurchaseFulfillment(state, {
      playerId: pid,
      requestId: reqUuid,
      eventId: "evt_fulfill_1001",
      itemId: "coins_pack_1",
    });
    assert.equal(fulfill1, true);
    assert.equal(state.walletCoins[pid], beforeCoins + 10_000);

    const fulfillReplay = applyAuthoritativePurchaseFulfillment(state, {
      playerId: pid,
      requestId: reqUuid,
      eventId: "evt_fulfill_1001",
      itemId: "coins_pack_1",
    });
    assert.equal(fulfillReplay, false);
    assert.equal(state.walletCoins[pid], beforeCoins + 10_000);

    // Merge deduplicates retry/processing vs fulfilled record by stable requestId
    const mergedCoins = mergeCoinPurchaseRecords([
      {
        requestId: reqUuid,
        itemId: "coins_pack_1",
        packName: "Starter Pack - 10,000 Coins",
        usdAmount: 1,
        gcoinAmount: 10,
        coinsAmount: 10_000,
        status: "PROCESSING",
        createdAtMs: 1000,
      },
      {
        requestId: reqUuid,
        itemId: "coins_pack_1",
        packName: "Starter Pack - 10,000 Coins",
        usdAmount: 1,
        gcoinAmount: 10,
        coinsAmount: 10_000,
        status: "FULFILLED",
        createdAtMs: 1000,
        fulfilledAtMs: 1200,
      },
    ]);
    assert.equal(mergedCoins.length, 1);
    assert.equal(mergedCoins[0].status, "FULFILLED");

    // 3. Multi-page history scan (>100 records) computes full aggregates & preserves bestSingleWin + standing fields
    const scanned = await loadAllPlayerRoundHistoryAndAggregates(pid, 2000);
    assert.equal(scanned.rounds.length, 125);
    assert.equal(scanned.aggregates.regularRounds, 125);
    assert.equal(scanned.aggregates.bestSingleWin, 1500);

    const stats = aggregateRankStats(
      {},
      [],
      {
        records: [],
        legacyAggregates: {
          regularRounds: 0,
          regularWins: 0,
          regularNet: 0,
          regularBlackjacks: 0,
          regularDoubles: 0,
          regularSplits: 0,
          regularSideBetHands: 0,
          regularSideBetWins: 0,
          regularSideBetNet: 0,
          regularSideBetGrossWin: 0,
          regularPairWins: 0,
          regularPlus3Wins: 0,
          tournamentRounds: 0,
          tournamentWins: 0,
          tournamentNet: 0,
          tournamentBlackjacks: 0,
          tournamentSideBetHands: 0,
          tournamentSideBetWins: 0,
          tournamentSideBetNet: 0,
          tournamentSideBetGrossWin: 0,
          tournamentPairWins: 0,
          tournamentPlus3Wins: 0,
          bestSingleWin: 0,
        },
        tournamentsEntered: 0,
        tournamentsWon: 0,
        tournamentPrizeCoinsWon: 0,
        totalArchivedMatches: 0,
      },
      {
        aggregates: scanned.aggregates,
        recentRounds: scanned.rounds.slice(0, 5),
        updatedAtMs: Date.now(),
        standingFallback: { handsPlayed: 125, handsWon: 63, blackjacks: 13, netProfit: scanned.aggregates.regularNet },
      },
      pid
    );
    assert.equal(stats.totalRounds, 125);
    assert.equal(stats.bestSingleWin, 1500);
  } finally {
    clearTestInterceptors();
    resetAllInMemoryLedgers();
  }
}
