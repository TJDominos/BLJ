import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { RoomSnapshot } from "@randseed/game-sdk";
import { validateGameManifest } from "@randseed/server-sdk";
import { royalBlackjackGameServer } from "../../backend/platform/gameServer";
import { buildTableActionGuards } from "../../backend/platform/actionGuards";
import { SERVER_TIME_UNAVAILABLE_CODE } from "../../backend/platform/roomClockDeadlines";
import {
  captureRoomClockAnchor,
  computeRemainingDeadlineSeconds,
  estimateRoomServerNowMs,
} from "../roomClock";
import { attachActionGuardFromSnapshot } from "./actionGuardSnapshot";
import {
  evaluateStaleTickRetryDisposition,
  indeterminateActionsByKey,
  recordObservedActionReceiptsFromSnapshot,
  settledActionReceiptsById,
} from "./actionConcurrency";

function makeSnap(tick: number, playerView: unknown, matchId: string, matchSeq = 1): RoomSnapshot {
  return {
    roomId: "room-v2-clock",
    matchId,
    matchSeq,
    tick,
    players: ["p1", "p2"],
    joinable: true,
    state: playerView as any,
    gameResult: { over: false },
  } as unknown as RoomSnapshot;
}

test("manifest opts into guardedHumanActionsVersion: 2 and passes official server-sdk validation", async () => {
  const manifest = await royalBlackjackGameServer.manifest();
  assert.equal(manifest.guardedHumanActionsVersion, 2);
  assert.ok(Array.isArray(manifest.guardedHumanActions) && manifest.guardedHumanActions.length > 0);
  assert.doesNotThrow(() => validateGameManifest(manifest));
});

test("package.json and package-lock.json pin @randseed/server-sdk to the same full Git SHA with no mixed bun.lock", () => {
  const root = process.cwd();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));

  const pkgSpec = String(pkg.dependencies["@randseed/server-sdk"] || "");
  const match = pkgSpec.match(/#([0-9a-f]{40})$/);
  assert.ok(match, `Expected 40-char SHA pin in package.json, got: ${pkgSpec}`);
  const sha = match[1];

  assert.equal(lock.packages[""].dependencies["@randseed/server-sdk"], pkgSpec);
  assert.ok(
    String(lock.packages["node_modules/@randseed/server-sdk"].resolved || "").includes(sha),
    "package-lock.json resolved SHA must match package.json"
  );
  assert.equal(
    lock.packages["node_modules/@randseed/server-sdk"].integrity,
    undefined,
    "Git-pinned @randseed/server-sdk must not carry a conflicting tarball integrity hash"
  );
  const gitignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
  assert.ok(/^\s*bun\.lock\s*$/m.test(gitignore), ".gitignore must exclude local bun.lock files");
});

test("serverTimeMs expires active turn deadline BEFORE checking original actionGuard and preserves replay determinism", async () => {
  const runSequence = async () => {
    const t0 = 1_760_000_000_000;
    const initRes = await royalBlackjackGameServer.init({
      matchId: "match-v2-turn-expire",
      matchSeq: 1,
      seed: 4242,
      players: ["p1"],
      options: { initialWalletCoins: { p1: 5000 }, actionTimeLimitSec: 20 },
    } as any);
    let state = (await royalBlackjackGameServer.onPlayerJoin("p1", initRes.state, ["p1"])).state;

    const g0 = buildTableActionGuards(state, "table_1", state);
    const sitTick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: t0,
        inputs: [
          {
            playerId: "p1",
            actionId: "sit-p1",
            data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: g0.joinSeat["0"] },
          },
        ],
        commands: [],
      },
      state,
      ["p1"]
    );
    state = sitTick.state;
    assert.equal(state.betDeadlineMs, t0 + 20_000);

    // Move directly to deterministic playing hand with explicit turnDeadlineMs = t0 + 25_000
    state = structuredClone(state);
    state.phase = "playing";
    state.currentTurnSeatIndex = 0;
    state.turnOrder = [0];
    state.turnDeadlineMs = t0 + 25_000;
    state.betDeadlineMs = null;
    state.dealerHand = {
      cards: [
        { value: "8", suit: "spades" },
        { value: "9", suit: "hearts", isHidden: true },
      ],
      score: 8,
      status: "playing",
    };
    state.seats[0].isReady = true;
    state.seats[0].hand = {
      cards: [
        { value: "5", suit: "clubs" },
        { value: "6", suit: "diamonds" },
      ],
      bet: 100,
      insuranceBet: 0,
      sideBets: { pair: 0, twentyOnePlusThree: 0 },
      sideBetPairWon: 0,
      sideBetPlus3Won: 0,
      score: 11,
      status: "playing",
    };
    state.viewRev = (state.viewRev || 0) + 1;

    const snapTick = await royalBlackjackGameServer.tick(
      { tick: 2, elapsedSeconds: 2, serverTimeMs: t0 + 5_000, inputs: [], commands: [] },
      state,
      ["p1"]
    );
    state = snapTick.state;
    const viewP1 = (snapTick.playerViews as Record<string, any>).p1;
    assert.equal(viewP1.serverTimeMs, t0 + 5_000);
    assert.equal(viewP1.turnDeadlineMs, t0 + 25_000);
    assert.equal(viewP1.self.privateState.activeDecisionDeadlineMs, t0 + 25_000);

    const hitPayload = attachActionGuardFromSnapshot(
      { action: "hit", tableId: "table_1", seatIndex: 0 },
      makeSnap(2, viewP1, state.matchId, state.matchSeq),
      "p1"
    );

    // Room wakes up AFTER turnDeadlineMs (t0 + 26_000 >= t0 + 25_000) with queued hit action
    const expiredCtx = {
      tick: 3,
      elapsedSeconds: 3,
      serverTimeMs: t0 + 26_000,
      inputs: [{ playerId: "p1", actionId: "late-hit", data: hitPayload as any }],
      commands: [],
    };
    const stateBeforeExpiry = structuredClone(state);
    const runA = await royalBlackjackGameServer.tick(expiredCtx, structuredClone(stateBeforeExpiry), ["p1"]);
    const runB = await royalBlackjackGameServer.tick(expiredCtx, structuredClone(stateBeforeExpiry), ["p1"]);
    return { runA, runB };
  };

  const { runA, runB } = await runSequence();

  // Expired turn MUST settle BEFORE validating the old hit guard, rejecting late-hit by ID
  assert.deepEqual(runA.actionResults, [
    { actionId: "late-hit", status: "rejected", code: "ACTION_PRECONDITION_FAILED" },
  ]);
  assert.equal(runA.state.phase, "settled");
  assert.equal(runA.state.seats[0].hand?.cards.length, 2); // hit was NOT applied!
  assert.equal(runA.state.turnDeadlineMs, null);
  assert.ok(typeof runA.state.betDeadlineMs === "number" && runA.state.betDeadlineMs > 1_760_000_026_000);

  // Replay determinism with original serverTimeMs (exclude process-global ownerAnalytics sync timestamps)
  assert.deepEqual(runA.actionResults, runB.actionResults);
  const { ownerAnalytics: _a, ...coreStateA } = runA.state;
  const { ownerAnalytics: _b, ...coreStateB } = runB.state;
  assert.deepEqual(coreStateA, coreStateB);
});

test("serverTimeMs expires betting deadline BEFORE checking place_bets actionGuard", async () => {
  const t0 = 1_760_000_100_000;
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match-v2-bet-expire",
    matchSeq: 1,
    seed: 1337,
    players: ["p1"],
    options: { initialWalletCoins: { p1: 5000 }, actionTimeLimitSec: 15 },
  } as any);
  let state = (await royalBlackjackGameServer.onPlayerJoin("p1", initRes.state, ["p1"])).state;

  const g0 = buildTableActionGuards(state, "table_1", state);
  const sitTick = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1,
      serverTimeMs: t0,
      inputs: [
        {
          playerId: "p1",
          actionId: "sit-0",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: g0.joinSeat["0"] },
        },
      ],
      commands: [],
    },
    state,
    ["p1"]
  );
  state = sitTick.state;
  assert.equal(state.betDeadlineMs, t0 + 15_000);

  const snap1 = makeSnap(1, (sitTick.playerViews as Record<string, any>).p1, state.matchId, state.matchSeq);
  const dealPayload = attachActionGuardFromSnapshot(
    { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 50 },
    snap1,
    "p1"
  );

  // Tick arrives at t0 + 16_000 (past betDeadlineMs) with late place_bets
  const expiredBetTick = await royalBlackjackGameServer.tick(
    {
      tick: 2,
      elapsedSeconds: 2,
      serverTimeMs: t0 + 16_000,
      inputs: [{ playerId: "p1", actionId: "late-bet", data: dealPayload as any }],
      commands: [],
    },
    state,
    ["p1"]
  );

  assert.deepEqual(expiredBetTick.actionResults, [
    { actionId: "late-bet", status: "rejected", code: "ACTION_PRECONDITION_FAILED" },
  ]);
  assert.equal(expiredBetTick.state.seats[0].playerId, null);
  assert.equal(expiredBetTick.state.walletCoins.p1, 5000);
  assert.equal(expiredBetTick.state.betDeadlineMs, null);
});

test("absent serverTimeMs rejects deadline-dependent actions by ID without using local wall clock", async () => {
  const t0 = 1_760_000_200_000;
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match-v2-no-time",
    matchSeq: 1,
    seed: 55,
    players: ["p1"],
    options: { initialWalletCoins: { p1: 5000 }, actionTimeLimitSec: 20 },
  } as any);
  let state = (await royalBlackjackGameServer.onPlayerJoin("p1", initRes.state, ["p1"])).state;

  const g0 = buildTableActionGuards(state, "table_1", state);
  const sitTick = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1,
      serverTimeMs: t0,
      inputs: [
        {
          playerId: "p1",
          actionId: "sit-0",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: g0.joinSeat["0"] },
        },
      ],
      commands: [],
    },
    state,
    ["p1"]
  );
  state = sitTick.state;
  const snap1 = makeSnap(1, (sitTick.playerViews as Record<string, any>).p1, state.matchId, state.matchSeq);
  const dealPayload = attachActionGuardFromSnapshot(
    { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 100 },
    snap1,
    "p1"
  );

  // Tick WITHOUT serverTimeMs must reject deadline-dependent place_bets by ID and preserve state
  const noTimeRes = await royalBlackjackGameServer.tick(
    {
      tick: 2,
      elapsedSeconds: 2,
      inputs: [{ playerId: "p1", actionId: "bet-no-time", data: dealPayload as any }],
      commands: [],
    },
    state,
    ["p1"]
  );

  assert.deepEqual(noTimeRes.actionResults, [
    { actionId: "bet-no-time", status: "rejected", code: SERVER_TIME_UNAVAILABLE_CODE },
  ]);
  assert.equal(noTimeRes.state.walletCoins.p1, 5000);
  assert.equal(noTimeRes.state.seats[0].isReady, false);
});

test("roomClock keeps Player A and Player B synchronized across background tab sleep", () => {
  const serverSampleMs = 1_760_000_500_000;
  const sharedDeadlineMs = serverSampleMs + 20_000;

  // Player A and Player B have completely different monotonic performance.now() origins
  const anchorA = captureRoomClockAnchor(serverSampleMs, 10_000);
  const anchorB = captureRoomClockAnchor(serverSampleMs, 98_400);

  assert.equal(computeRemainingDeadlineSeconds(sharedDeadlineMs, anchorA, 10_000), 20);
  assert.equal(computeRemainingDeadlineSeconds(sharedDeadlineMs, anchorB, 98_400), 20);

  // Both tabs sleep in background for 12.2 seconds -> upon resume both snap to exact same room second (8s)
  assert.equal(estimateRoomServerNowMs(anchorA, 22_200), serverSampleMs + 12_200);
  assert.equal(estimateRoomServerNowMs(anchorB, 110_600), serverSampleMs + 12_200);
  assert.equal(computeRemainingDeadlineSeconds(sharedDeadlineMs, anchorA, 22_200), 8);
  assert.equal(computeRemainingDeadlineSeconds(sharedDeadlineMs, anchorB, 110_600), 8);

  // Past deadline snaps immediately to 0
  assert.equal(computeRemainingDeadlineSeconds(sharedDeadlineMs, anchorA, 31_000), 0);
  assert.equal(computeRemainingDeadlineSeconds(sharedDeadlineMs, anchorB, 119_400), 0);
});

test("receipt reconciliation does not clear actionId-tracked indeterminate actions on tick advance alone and aborts expired stale_tick retries", () => {
  indeterminateActionsByKey.clear();
  settledActionReceiptsById.clear();

  indeterminateActionsByKey.set("k1", {
    actionId: "act-ambig-1",
    intentKey: "k1",
    matchId: "m1",
    dispatchedTick: 5,
    createdAtMs: Date.now() - 5000,
  });

  // Newer tick without receipt for act-ambig-1 MUST keep indeterminate guard active
  recordObservedActionReceiptsFromSnapshot({
    roomId: "r1",
    matchId: "m1",
    matchSeq: 1,
    tick: 9,
    players: ["p1"],
    joinable: true,
    state: {},
    actionReceipts: [],
  } as unknown as RoomSnapshot);
  assert.equal(indeterminateActionsByKey.has("k1"), true);

  // Once authoritative receipt arrives for act-ambig-1, indeterminate entry reconciles and clears
  recordObservedActionReceiptsFromSnapshot({
    roomId: "r1",
    matchId: "m1",
    matchSeq: 1,
    tick: 10,
    players: ["p1"],
    joinable: true,
    state: {},
    actionReceipts: [{ actionId: "act-ambig-1", status: "applied" }],
  } as unknown as RoomSnapshot);
  assert.equal(indeterminateActionsByKey.has("k1"), false);
  assert.equal(settledActionReceiptsById.get("act-ambig-1")?.status, "applied");

  // Stale-tick retry MUST abort if refreshed snapshot shows deadline already expired
  const expiredBetSnap = {
    roomId: "r1",
    matchId: "m1",
    matchSeq: 1,
    tick: 12,
    players: ["p1"],
    joinable: true,
    state: {
      phase: "betting",
      roundsPlayed: 0,
      serverTimeMs: 1_760_000_025_000,
      betDeadlineMs: 1_760_000_020_000,
      seats: [{ seatIndex: 0, playerId: "p1", isReady: false, hand: null }],
      actionGuards: { dealSeat: { "0": "deal:s:valid" } },
    },
  } as unknown as RoomSnapshot;
  const beforeBetSnap = {
    ...expiredBetSnap,
    tick: 10,
    state: {
      ...(expiredBetSnap.state as Record<string, unknown>),
      serverTimeMs: 1_760_000_010_000,
    },
  } as unknown as RoomSnapshot;

  const disp = evaluateStaleTickRetryDisposition(
    { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 100 },
    beforeBetSnap,
    expiredBetSnap,
    {
      dispatchedRoomId: "r1",
      currentRoomId: "r1",
      dispatchedMatchId: "m1",
      dispatchedMatchSeq: 1,
      dispatchedTick: 10,
      dispatchedPlayerId: "p1",
      currentPlayerId: "p1",
    }
  );
  assert.deepEqual(disp, { kind: "abort" });
});
