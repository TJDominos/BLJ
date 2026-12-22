import {
  PLAYER_ROUND_HISTORY_COLLECTION,
  registerLocalPlatformDataFetchInterceptor,
  royalBlackjackGameServer,
} from "../../build/game-quality-exports.mjs";
import {
  clearTestInterceptors,
  createOfflinePlatformDouble,
  resetAllInMemoryLedgers,
} from "./cloudMock.mjs";

export default async function slowIo({ assert, capabilities, skip }) {
  if (!capabilities.includes("room") && !capabilities.includes("persistence")) return skip();

  clearTestInterceptors();
  resetAllInMemoryLedgers();
  const pidA = "seat_slow_a";
  const pidB = "seat_slow_b";
  const cloud = createOfflinePlatformDouble({
    [pidA]: { walletCoins: 25_000, revision: 3 },
    [pidB]: { walletCoins: 18_000, revision: 2 },
  });
  cloud.setQueryDelayMs(240);
  cloud.setPagedCollection(
    PLAYER_ROUND_HISTORY_COLLECTION,
    Array.from({ length: 30 }, (_, idx) => ({
      id: `${pidA}_r_${idx}`,
      revision: 1,
      deleted: false,
      value: {
        playerId: pidA,
        roundId: `slow_r_${idx}`,
        timestamp: 1_760_000_000_000 - idx * 1000,
        tableId: "table_1",
        tableName: "Royal Table",
        tableMode: "regular",
        bet: 100,
        net: idx % 2 === 0 ? 100 : -100,
        outcome: idx % 2 === 0 ? "won" : "lost",
        isBlackjack: false,
        isDoubled: false,
        sideBetPairWager: 0,
        sideBetPairWon: 0,
        sideBetPlus3Wager: 0,
        sideBetPlus3Won: 0,
      },
    }))
  );
  registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

  try {
    const initRes = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_slow_io",
      matchSeq: 1,
      players: [pidA, pidB],
      options: { randomSeed: "4".repeat(64) },
    });

    // 1. Slow multi-page history refresh must NEVER block room tick
    const tStart = Date.now();
    const tick1 = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_760_000_100_000,
        inputs: [{ playerId: pidA, data: { action: "refresh_purchase_history", force: true } }],
      },
      initRes.state,
      [pidA, pidB]
    );
    const tickDurationMs = Date.now() - tStart;
    assert.ok(tickDurationMs < 150, `Expected non-blocking tick (<150ms), got ${tickDurationMs}ms`);

    // 2. While read is pending, membership change scopes private views strictly to active roster
    const afterLeave = await royalBlackjackGameServer.onPlayerLeave(pidB, tick1.state, [pidA]);
    assert.deepEqual(Object.keys(afterLeave.playerViews || {}), [pidA]);
    assert.equal(Boolean(afterLeave.playerViews?.[pidB]), false);

    // Wait for background slow cloud scan to complete, then drain on next idle tick
    await new Promise((r) => setTimeout(r, 600));
    const tick2 = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        serverTimeMs: 1_760_000_101_000,
        inputs: [],
      },
      afterLeave.state,
      [pidA]
    );
    assert.deepEqual(Object.keys(tick2.playerViews || {}), [pidA]);
    assert.ok((tick2.state.viewRev || 0) > (afterLeave.state.viewRev || 0));
  } finally {
    clearTestInterceptors();
    resetAllInMemoryLedgers();
  }
}
