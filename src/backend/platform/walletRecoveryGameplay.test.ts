import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { royalBlackjackGameServer } from "./gameServer";
import { DAILY_FREE_COINS } from "./constantsAndTime";
import { registerLocalLedgerPersistenceAdapter } from "./platformLedgerStore";
import { flushPlayerDailyClaimToPlatformDataAsync } from "./platformDailyClaimLedger";
import { registerLocalPlatformDataFetchInterceptor } from "./platformSchemasAndProfiles";
import { flushPlayerStandingToPlatformDataAsync } from "./platformStandingCloudSync";
import { lastUnverifiedHydrationRetryMsByPlayer } from "./platformWalletLedger";
import {
  createControllableCloudMock,
  resetAllWalletTestProcessMemory,
} from "./walletTestCloudMock";

describe("Wallet recovery re-seating, daily coin claim, and duplicate-claim protection", () => {
  beforeEach(() => {
    registerLocalLedgerPersistenceAdapter(null);
    registerLocalPlatformDataFetchInterceptor(null);
    resetAllWalletTestProcessMemory();
  });

  afterEach(() => {
    registerLocalPlatformDataFetchInterceptor(null);
    registerLocalLedgerPersistenceAdapter(null);
    resetAllWalletTestProcessMemory();
  });

  it("verifies re-seating, claiming daily coins, and duplicate-claim protection after wallet recovery", async () => {
    const pid = "player_recovery_e2e";
    const claimDay = new Date().toISOString().slice(0, 10);
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 12_345, revision: 3 } });
    registerLocalPlatformDataFetchInterceptor(mock.interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_recovery_1",
      matchSeq: 1,
      players: [],
    });

    mock.setFailAllGets(true);
    const joinRes = await royalBlackjackGameServer.onPlayerJoin(pid, initRes.state, [pid]);
    assert.equal(joinRes.state.walletSyncStateByPlayer?.[pid], "unverified");
    assert.equal(joinRes.state.walletCoins[pid], 0);

    // While unverified, join_seat and claim_refill must be rejected
    const unverifiedView = joinRes.playerViews?.[pid] as any;
    const unverifiedJoinGuard = unverifiedView?.actionGuards?.joinSeat?.["0"];
    const tickWhileDown = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_766_400_000_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_join_unverified",
            data: { action: "join_seat", seatIndex: 0, actionGuard: unverifiedJoinGuard },
          },
          {
            playerId: pid,
            actionId: "act_claim_unverified",
            actionSchemaId: "royal-blackjack.action.v1",
            data: { action: "claim_refill", claimDay },
          },
        ],
      },
      joinRes.state,
      [pid]
    );
    assert.equal(
      tickWhileDown.actionResults?.find((r) => r.actionId === "act_join_unverified")?.code,
      "WALLET_SYNC_PENDING"
    );
    assert.equal(
      tickWhileDown.actionResults?.find((r) => r.actionId === "act_claim_unverified")?.code,
      "WALLET_SYNC_PENDING"
    );
    assert.equal(tickWhileDown.state.seats[0].playerId, null);

    // Recover cloud and run hydration tick
    mock.setFailAllGets(false);
    lastUnverifiedHydrationRetryMsByPlayer.delete(pid);
    const recoveredTick = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 3,
        serverTimeMs: 1_766_400_002_000,
        inputs: [],
      },
      tickWhileDown.state,
      [pid]
    );
    assert.equal(recoveredTick.state.walletSyncStateByPlayer?.[pid], "verified");
    assert.equal(recoveredTick.state.walletCoins[pid], 12_345);
    assert.equal(recoveredTick.state.balances[pid], 12_345);

    // 1) Re-seat & claim daily coins using fresh guards after wallet recovery
    const recoveredView = recoveredTick.playerViews?.[pid] as any;
    const joinGuard = recoveredView?.actionGuards?.joinSeat?.["0"];
    const claimGuard = recoveredView?.self?.privateState?.actionGuards?.claimRefill;
    assert.ok(joinGuard, "Recovered snapshot must provide joinSeat guard");
    assert.ok(claimGuard, "Recovered snapshot must provide claimRefill guard");

    const seatAndClaimTick = await royalBlackjackGameServer.tick(
      {
        tick: 3,
        elapsedSeconds: 4,
        serverTimeMs: 1_766_400_003_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_join_recovered",
            data: { action: "join_seat", seatIndex: 0, actionGuard: joinGuard },
          },
          {
            playerId: pid,
            actionId: "act_claim_recovered",
            data: { action: "claim_refill", claimDay, actionGuard: claimGuard },
          },
        ],
      },
      recoveredTick.state,
      [pid]
    );
    assert.equal(
      seatAndClaimTick.actionResults?.find((r) => r.actionId === "act_join_recovered")?.status,
      "applied"
    );
    assert.equal(
      seatAndClaimTick.actionResults?.find((r) => r.actionId === "act_claim_recovered")?.status,
      "applied"
    );
    assert.equal(seatAndClaimTick.state.seats[0].playerId, pid);
    assert.equal(seatAndClaimTick.state.walletCoins[pid], 12_345 + DAILY_FREE_COINS);
    assert.equal(seatAndClaimTick.state.lastDailyClaimDayByPlayer?.[pid], claimDay);

    // 2) Duplicate claim on same day in same room must be rejected (stale guard & direct action)
    const dupClaimTick = await royalBlackjackGameServer.tick(
      {
        tick: 4,
        elapsedSeconds: 5,
        serverTimeMs: 1_766_400_004_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_claim_dup_guard",
            data: { action: "claim_refill", claimDay, actionGuard: claimGuard },
          },
          {
            playerId: pid,
            actionId: "act_claim_dup_direct",
            actionSchemaId: "royal-blackjack.action.v1",
            data: { action: "claim_refill", claimDay },
          },
        ],
      },
      seatAndClaimTick.state,
      [pid]
    );
    assert.equal(
      dupClaimTick.actionResults?.find((r) => r.actionId === "act_claim_dup_guard")?.code,
      "ACTION_PRECONDITION_FAILED"
    );
    assert.equal(
      dupClaimTick.actionResults?.find((r) => r.actionId === "act_claim_dup_direct")?.code,
      "DAILY_CLAIM_ALREADY_USED"
    );
    assert.equal(dupClaimTick.state.walletCoins[pid], 12_345 + DAILY_FREE_COINS);

    // 3) Flush to cloud, simulate container restart + older yesterday claim, recover, verify duplicate claim blocked
    await flushPlayerStandingToPlatformDataAsync(pid);
    await flushPlayerDailyClaimToPlatformDataAsync(pid);
    resetAllWalletTestProcessMemory();

    const freshInit = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_recovery_2",
      matchSeq: 2,
      players: [],
    });
    freshInit.state.lastDailyClaimDayByPlayer = { [pid]: "2026-12-21" };
    mock.setFailAllGets(true);
    const rejoinUnverified = await royalBlackjackGameServer.onPlayerJoin(pid, freshInit.state, [pid]);
    assert.equal(rejoinUnverified.state.walletSyncStateByPlayer?.[pid], "unverified");

    mock.setFailAllGets(false);
    lastUnverifiedHydrationRetryMsByPlayer.delete(pid);
    const rejoinRecovered = await royalBlackjackGameServer.tick(
      { tick: 1, elapsedSeconds: 2, serverTimeMs: 1_766_400_010_000, inputs: [] },
      rejoinUnverified.state,
      [pid]
    );
    assert.equal(rejoinRecovered.state.walletSyncStateByPlayer?.[pid], "verified");
    assert.equal(rejoinRecovered.state.walletCoins[pid], 12_345 + DAILY_FREE_COINS);
    assert.equal(
      rejoinRecovered.state.lastDailyClaimDayByPlayer?.[pid],
      claimDay,
      "Cloud claim day must monotonically overwrite older yesterday claim day on recovery"
    );

    const postRestartDup = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 3,
        serverTimeMs: 1_766_400_011_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_claim_dup_after_restart",
            actionSchemaId: "royal-blackjack.action.v1",
            data: { action: "claim_refill", claimDay },
          },
        ],
      },
      rejoinRecovered.state,
      [pid]
    );
    assert.equal(
      postRestartDup.actionResults?.find((r) => r.actionId === "act_claim_dup_after_restart")?.code,
      "DAILY_CLAIM_ALREADY_USED"
    );
    assert.equal(postRestartDup.state.walletCoins[pid], 12_345 + DAILY_FREE_COINS);
  });
});
