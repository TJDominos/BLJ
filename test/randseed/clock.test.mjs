import { validateGameManifest } from "@randseed/server-sdk";
import {
  attachActionGuardFromSnapshot,
  evaluateStaleTickRetryDisposition,
  registerLocalPlatformDataFetchInterceptor,
  royalBlackjackGameServer,
} from "../../build/game-quality-exports.mjs";
import {
  clearTestInterceptors,
  createOfflinePlatformDouble,
  resetAllInMemoryLedgers,
} from "./cloudMock.mjs";

function wrapSnapshot(state, tick, playerView) {
  return {
    tick,
    elapsedSeconds: tick,
    joinable: true,
    state: playerView,
    gameResult: { over: false },
  };
}

export default async function clock({ assert, capabilities, skip }) {
  if (!capabilities.includes("guardV2") && !capabilities.includes("room")) return skip();

  clearTestInterceptors();
  resetAllInMemoryLedgers();
  const pid = "seat_clock_a";
  const cloud = createOfflinePlatformDouble({ [pid]: { walletCoins: 10_000, revision: 2 } });
  registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

  try {
    // 1. Manifest declares guardedHumanActionsVersion: 2 and passes SDK validation
    const manifest = await royalBlackjackGameServer.manifest();
    assert.equal(manifest.guardedHumanActionsVersion, 2);
    assert.ok(Array.isArray(manifest.guardedHumanActions) && manifest.guardedHumanActions.length > 0);
    validateGameManifest(manifest);
    assert.ok(true);

    // 2. Initialize match, join seat, place bet, and enter active playing turn with serverTimeMs
    const t0 = 1_760_000_000_000;
    const initRes = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_clock_v2",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "5".repeat(64) },
    });

    const initSnap = wrapSnapshot(initRes.state, 0, initRes.playerViews?.[pid]);
    const guardedJoin = attachActionGuardFromSnapshot(
      { action: "join_seat", seatIndex: 0 },
      initSnap,
      pid
    );
    assert.ok(typeof guardedJoin.actionGuard === "string" && guardedJoin.actionGuard.length > 0);
    const joinRes = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: t0 + 1000,
        inputs: [{ actionId: "act_clock_join", playerId: pid, data: guardedJoin }],
      },
      initRes.state,
      [pid]
    );
    assert.equal(
      (joinRes.actionResults || []).find((r) => r.actionId === "act_clock_join")?.status,
      "applied"
    );

    const joinSnap = wrapSnapshot(joinRes.state, 1, joinRes.playerViews?.[pid]);
    const guardedBet = attachActionGuardFromSnapshot(
      { action: "place_bets", seatIndices: [0], amount: 100 },
      joinSnap,
      pid
    );
    assert.ok(typeof guardedBet.actionGuard === "string" && guardedBet.actionGuard.length > 0);
    const betRes = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        serverTimeMs: t0 + 2000,
        inputs: [{ actionId: "act_clock_bet", playerId: pid, data: guardedBet }],
      },
      joinRes.state,
      [pid]
    );
    assert.equal(
      (betRes.actionResults || []).find((r) => r.actionId === "act_clock_bet")?.status,
      "applied"
    );

    const dealRes = await royalBlackjackGameServer.tick(
      {
        tick: 3,
        elapsedSeconds: 3,
        serverTimeMs: t0 + 3000,
        inputs: [{ actionId: "act_clock_deal", playerId: pid, data: { action: "deal" } }],
      },
      betRes.state,
      [pid]
    );

    // 3. Ordinary tick refreshes projection clock; verify tampered actionGuard rejected even at current tick
    const ordinaryTick = await royalBlackjackGameServer.tick(
      {
        tick: 4,
        elapsedSeconds: 4,
        serverTimeMs: t0 + 4000,
        inputs: [],
      },
      dealRes.state,
      [pid]
    );
    assert.equal(ordinaryTick.state.elapsedSeconds, 4);
    assert.equal(ordinaryTick.state.lastServerTimeMs, t0 + 4000);
    assert.equal(ordinaryTick.playerViews?.[pid]?.serverTimeMs, t0 + 4000);

    if (ordinaryTick.state.phase === "playing") {
      const guardedHit = attachActionGuardFromSnapshot(
        { action: "hit", seatIndex: 0 },
        wrapSnapshot(ordinaryTick.state, 4, ordinaryTick.playerViews?.[pid]),
        pid
      );
      assert.ok(typeof guardedHit.actionGuard === "string" && guardedHit.actionGuard.length > 0);
      const cardsBefore = ordinaryTick.state.seats[0]?.hand?.cards?.length || 0;

      // 3b. Tampered actionGuard rejected even at current tick with zero state mutation
      const badGuardTick = await royalBlackjackGameServer.tick(
        {
          tick: 4,
          elapsedSeconds: 4,
          serverTimeMs: t0 + 4500,
          inputs: [
            {
              actionId: "act_bad_guard_cur_tick",
              playerId: pid,
              data: { ...guardedHit, actionGuard: "turn:stale:0:0:0:0:bad:00000000" },
            },
          ],
        },
        ordinaryTick.state,
        [pid]
      );
      assert.equal(
        (badGuardTick.actionResults || []).find((r) => r.actionId === "act_bad_guard_cur_tick")?.code,
        "ACTION_PRECONDITION_FAILED"
      );
      assert.equal(badGuardTick.state.seats[0]?.hand?.cards?.length || 0, cardsBefore);

      // 3c. Absent serverTimeMs rejects deadline-dependent action without local wall clock
      const missingClockTick = await royalBlackjackGameServer.tick(
        {
          tick: 5,
          elapsedSeconds: 5,
          inputs: [{ actionId: "act_no_clock", playerId: pid, data: guardedHit }],
        },
        ordinaryTick.state,
        [pid]
      );
      const rejectedNoClock = (missingClockTick.actionResults || []).find((r) => r.actionId === "act_no_clock");
      assert.equal(rejectedNoClock?.status, "rejected");

      // 4. Recovered serverTimeMs past deadline expires phase BEFORE validating actionGuard (zero illegal hit)
      const expiredTime = (ordinaryTick.state.turnDeadlineMs || t0 + 30_000) + 5000;
      const expiredTick = await royalBlackjackGameServer.tick(
        {
          tick: 6,
          elapsedSeconds: 30,
          serverTimeMs: expiredTime,
          inputs: [{ actionId: "act_expired", playerId: pid, data: guardedHit }],
        },
        ordinaryTick.state,
        [pid]
      );
      const expiredReceipt = (expiredTick.actionResults || []).find((r) => r.actionId === "act_expired");
      assert.equal(expiredReceipt?.status, "rejected");
      assert.equal(expiredTick.state.seats[0]?.hand?.cards?.length || 0, cardsBefore);
    }

    // 5. Stale tick retry policy refuses financial/wager retries and returns kind: "abort"
    const beforeSnap = wrapSnapshot(joinRes.state, 1, joinRes.playerViews?.[pid]);
    const afterSnap = wrapSnapshot(betRes.state, 2, betRes.playerViews?.[pid]);
    const betRetry = evaluateStaleTickRetryDisposition({
      action: { action: "place_bets", seatIndex: 0, amount: 100 },
      dispatchedRoomId: "room_clock_v2",
      currentRoomId: "room_clock_v2",
      currentPlayerId: pid,
      dispatchedTick: 1,
      beforeSnapshot: beforeSnap,
      afterSnapshot: afterSnap,
    });
    assert.equal(betRetry.kind, "abort");

    const claimRetry = evaluateStaleTickRetryDisposition({
      action: { action: "claim_refill" },
      dispatchedRoomId: "room_clock_v2",
      currentRoomId: "room_clock_v2",
      currentPlayerId: pid,
      dispatchedTick: 1,
      beforeSnapshot: beforeSnap,
      afterSnapshot: afterSnap,
    });
    assert.equal(claimRetry.kind, "abort");
  } finally {
    clearTestInterceptors();
    resetAllInMemoryLedgers();
  }
}
