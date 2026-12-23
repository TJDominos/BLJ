import {
  flushPlayerStandingToPlatformDataAsync,
  hasPendingStandingSync,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
  registerLocalPlatformDataFetchInterceptor,
  royalBlackjackGameServer,
} from "../../build/game-quality-exports.mjs";
import {
  clearTestInterceptors,
  createOfflinePlatformDouble,
  resetAllInMemoryLedgers,
} from "./cloudMock.mjs";
import { verifyWalletRecovery } from "./support/wallet-recovery.mjs";
import { createWalletRecoveryDriver } from "./bind-wallet-recovery-driver.mjs";

export default async function coldStart({ assert, capabilities, skip }) {
  if (!capabilities.includes("persistence")) return skip();

  // 0. Official RandSeed wallet-recovery & write-lane verification bound to real game code
  await verifyWalletRecovery({ assert }, createWalletRecoveryDriver());

  clearTestInterceptors();
  resetAllInMemoryLedgers();
  const pid = "seat_cold_58k";
  const cloud = createOfflinePlatformDouble({ [pid]: { walletCoins: 58_000, revision: 12 } });
  registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

  try {
    // 1. Unavailable storage read must be distinct from confirmed_new and never mint coins
    cloud.setReadAvailable(false);
    const failedLoad = await loadDurablePlayerWallet(pid, "room_cold_1", 500);
    assert.equal(failedLoad.status, "read_failed");
    assert.equal(failedLoad.walletCoins, 0);

    // 2. Restore authoritative baseline without duplicate credit across cold hydrates (including legacy checkpoint)
    cloud.setReadAvailable(true);
    const initRes = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_cold_1",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "1".repeat(64) },
    });
    assert.equal(initRes.state.walletCoins[pid], 58_000);
    assert.equal(cloud.getStandingMutateCalls(), 0);

    let checkpoint = structuredClone(initRes.state);
    for (let cycle = 0; cycle < 3; cycle++) {
      resetAllInMemoryLedgers();
      if (cycle === 0) delete checkpoint.lastPersistedWalletCoinsByPlayer;
      const joined = await royalBlackjackGameServer.onPlayerJoin(pid, checkpoint, [pid]);
      const ticked = await royalBlackjackGameServer.tick(
        {
          tick: cycle + 1,
          elapsedSeconds: cycle + 1,
          serverTimeMs: 1_760_000_000_000 + cycle * 1000,
          inputs: [{ playerId: pid, data: { action: "record_visit", tableId: "table_1" } }],
        },
        joined.state,
        [pid]
      );
      await flushPlayerStandingToPlatformDataAsync(pid);
      checkpoint = structuredClone(ticked.state);
      assert.equal(checkpoint.walletCoins[pid], 58_000);
      assert.equal(cloud.getStandingWallet(pid), 58_000);
    }
    assert.equal(cloud.getStandingMutateCalls(), 0);

    // 3. Empty flush must not write and must release lock so next real delta reconciles 409 conflict
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(hasPendingStandingSync(pid), false);

    // Simulate external update bumping revision +500 -> 58,500, then apply our +250 delta (409 reconcile -> 58,750)
    cloud.bumpExternalStanding(pid, 58_500);
    checkpoint.walletCoins[pid] = 58_250;
    checkpoint.balances[pid] = 58_250;
    persistRoomWalletsToDurableStore(checkpoint, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 58_750);

    // 4. Failed terminal settlement write retains pending delta and recovers directly without another tick
    cloud.setWriteAvailable(false);
    checkpoint.walletCoins[pid] = 58_450;
    checkpoint.balances[pid] = 58_450;
    persistRoomWalletsToDurableStore(checkpoint, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 58_750);
    assert.equal(hasPendingStandingSync(pid), true);

    cloud.setWriteAvailable(true);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 58_950);
    assert.equal(hasPendingStandingSync(pid), false);

    // Replaying empty flush is idempotent
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 58_950);
  } finally {
    clearTestInterceptors();
    resetAllInMemoryLedgers();
  }
}
