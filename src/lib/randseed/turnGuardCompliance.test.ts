import test from "node:test";
import assert from "node:assert/strict";
import type { RoomSnapshot } from "@randseed/game-sdk";
import { royalBlackjackGameServer } from "../../backend/platform/gameServer";
import { buildTableActionGuards } from "../../backend/platform/actionGuards";
import { attachActionGuardFromSnapshot } from "./actionGuardSnapshot";

function makeSnap(tick: number, playerView: unknown, matchId: string, matchSeq = 1): RoomSnapshot {
  return {
    roomId: "room-turn-1",
    matchId,
    matchSeq,
    tick,
    players: ["p1"],
    joinable: true,
    state: playerView as any,
    gameResult: { over: false },
  } as unknown as RoomSnapshot;
}

test("turn actionGuard accepts unchanged hand across later ticks and rejects mutated hand with zero state mutation", async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match-turn-1",
    matchSeq: 1,
    seed: 2026,
    players: ["p1"],
    options: { initialWalletCoins: { p1: 5000 } },
  } as any);
  let state = (await royalBlackjackGameServer.onPlayerJoin("p1", initRes.state, ["p1"])).state;

  const baseWallMs = 1_760_000_000_000;
  // Sit p1 at seat 0
  const g0 = buildTableActionGuards(state, "table_1", state);
  const sitTick = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1,
      serverTimeMs: baseWallMs + 1000,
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

  // Put table into deterministic playing hand
  state = structuredClone(state);
  state.phase = "playing";
  state.currentTurnSeatIndex = 0;
  state.turnOrder = [0];
  state.turnDeadlineMs = baseWallMs + 22_000;
  state.betDeadlineMs = null;
  state.dealerHand = {
    cards: [
      { value: "9", suit: "spades" },
      { value: "7", suit: "hearts", isHidden: true },
    ],
    score: 9,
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

  // Emit snapshot at tick 2
  const tick2 = await royalBlackjackGameServer.tick(
    { tick: 2, elapsedSeconds: 2, serverTimeMs: baseWallMs + 2000, inputs: [], commands: [] },
    state,
    ["p1"]
  );
  state = tick2.state;
  const snap2 = makeSnap(2, (tick2.playerViews as Record<string, unknown>).p1, state.matchId, state.matchSeq);

  // Advance 2 idle ticks without changing hand
  const tick3 = await royalBlackjackGameServer.tick({ tick: 3, elapsedSeconds: 3, serverTimeMs: baseWallMs + 3000, inputs: [], commands: [] }, state, ["p1"]);
  const tick4 = await royalBlackjackGameServer.tick({ tick: 4, elapsedSeconds: 4, serverTimeMs: baseWallMs + 4000, inputs: [], commands: [] }, tick3.state, ["p1"]);
  state = tick4.state;

  // Hit using tick-2 snapshot guard succeeds cleanly at tick 5 because hand/turn are unchanged
  const hitPayload = attachActionGuardFromSnapshot(
    { action: "hit", tableId: "table_1", seatIndex: 0 },
    snap2,
    "p1"
  );
  assert.match(String(hitPayload.actionGuard), /^[A-Za-z0-9._:-]{1,128}$/);
  assert.ok(String(hitPayload.actionGuard).startsWith("turn:"));

  const tick5 = await royalBlackjackGameServer.tick(
    {
      tick: 5,
      elapsedSeconds: 5,
      serverTimeMs: baseWallMs + 5000,
      inputs: [{ playerId: "p1", actionId: "hit-1", data: hitPayload as any }],
      commands: [],
    },
    state,
    ["p1"]
  );
  assert.deepEqual(tick5.actionResults, [{ actionId: "hit-1", status: "applied" }]);
  assert.equal(tick5.state.seats[0].hand?.cards.length, 3);

  // Replaying the old tick-2 turn guard after hand already gained a card -> ACTION_PRECONDITION_FAILED & ZERO mutation
  const beforeReplay = JSON.stringify({
    viewRev: tick5.state.viewRev,
    phase: tick5.state.phase,
    seats: tick5.state.seats,
    walletCoins: tick5.state.walletCoins,
  });
  const staleRes = await royalBlackjackGameServer.tick(
    {
      tick: 6,
      elapsedSeconds: 6,
      serverTimeMs: baseWallMs + 6000,
      inputs: [{ playerId: "p1", actionId: "hit-stale", data: hitPayload as any }],
      commands: [],
    },
    tick5.state,
    ["p1"]
  );
  assert.deepEqual(staleRes.actionResults, [
    { actionId: "hit-stale", status: "rejected", code: "ACTION_PRECONDITION_FAILED" },
  ]);
  assert.equal(
    JSON.stringify({
      viewRev: staleRes.state.viewRev,
      phase: staleRes.state.phase,
      seats: staleRes.state.seats,
      walletCoins: staleRes.state.walletCoins,
    }),
    beforeReplay
  );
});

test("leave_seat actionGuard succeeds on valid seated player and rejects with zero mutation after seat already vacated", async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match-leave-1",
    matchSeq: 1,
    seed: 99,
    players: ["p1"],
    options: { initialWalletCoins: { p1: 5000 } },
  } as any);
  let state = (await royalBlackjackGameServer.onPlayerJoin("p1", initRes.state, ["p1"])).state;
  const g0 = buildTableActionGuards(state, "table_1", state);
  const baseWallMs = 1_760_000_000_000;
  const sitTick = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1,
      serverTimeMs: baseWallMs + 1000,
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
  const snapSeated = makeSnap(
    2,
    (sitTick.playerViews as Record<string, unknown>).p1,
    sitTick.state.matchId,
    sitTick.state.matchSeq
  );
  const leavePayload = attachActionGuardFromSnapshot(
    { action: "leave_seat", tableId: "table_1", seatIndex: 0 },
    snapSeated,
    "p1"
  );
  assert.match(String(leavePayload.actionGuard), /^[A-Za-z0-9._:-]{1,128}$/);
  assert.ok(String(leavePayload.actionGuard).startsWith("leave:"));

  const leaveTick = await royalBlackjackGameServer.tick(
    {
      tick: 3,
      elapsedSeconds: 3,
      serverTimeMs: baseWallMs + 3000,
      inputs: [{ playerId: "p1", actionId: "leave-1", data: leavePayload as any }],
      commands: [],
    },
    sitTick.state,
    ["p1"]
  );
  assert.deepEqual(leaveTick.actionResults, [{ actionId: "leave-1", status: "applied" }]);
  assert.equal(leaveTick.state.seats[0].playerId, null);

  // Stale leave replay rejected without mutation
  const staleLeave = await royalBlackjackGameServer.tick(
    {
      tick: 4,
      elapsedSeconds: 4,
      serverTimeMs: baseWallMs + 4000,
      inputs: [{ playerId: "p1", actionId: "leave-stale", data: leavePayload as any }],
      commands: [],
    },
    leaveTick.state,
    ["p1"]
  );
  assert.deepEqual(staleLeave.actionResults, [
    { actionId: "leave-stale", status: "rejected", code: "ACTION_PRECONDITION_FAILED" },
  ]);
});
