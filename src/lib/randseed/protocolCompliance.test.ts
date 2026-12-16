import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomSnapshot } from '@randseed/game-sdk';
import { royalBlackjackGameServer } from '../../backend/platform/gameServer';
import {
  GUARDED_HUMAN_ACTIONS,
  buildTableActionGuards,
} from '../../backend/platform/actionGuards';
import {
  attachActionGuardFromSnapshot,
  extractActionGuardFromSnapshot,
} from './actionGuardSnapshot';
import { evaluateStaleTickRetryDisposition } from './actionConcurrency';

function makeRoomSnapshot(
  tick: number,
  playerView: unknown,
  matchId = 'match-1',
  matchSeq = 1
): RoomSnapshot {
  return {
    roomId: 'room-1',
    matchId,
    matchSeq,
    tick,
    players: ['p1', 'p2'],
    joinable: true,
    state: playerView as any,
    gameResult: { over: false },
  } as unknown as RoomSnapshot;
}

test('manifest declares guardedHumanActionsVersion 2 and the exact 10 precondition-verifiable human actions', async () => {
  const manifest = (await royalBlackjackGameServer.manifest()) as {
    guardedHumanActionsVersion?: number;
    guardedHumanActions?: string[];
  };
  assert.equal(manifest.guardedHumanActionsVersion, 2);
  assert.deepEqual(manifest.guardedHumanActions, [
    'join_seat', 'leave_seat', 'place_bets',
    'hit', 'stand', 'double_down', 'split', 'buy_insurance',
    'buy_coins', 'claim_refill',
  ]);
  assert.deepEqual(manifest.guardedHumanActions, [...GUARDED_HUMAN_ACTIONS]);
});

test('attachActionGuardFromSnapshot attaches guard on first join_seat and place_bets only', async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: 'match-1',
    matchSeq: 1,
    seed: 42,
    players: ['p1'],
    options: { initialWalletCoins: { p1: 5000 } },
  } as any);
  const joinRes = await royalBlackjackGameServer.onPlayerJoin('p1', initRes.state, ['p1']);
  const p1View = (joinRes.playerViews as Record<string, unknown>).p1;
  const snap0 = makeRoomSnapshot(1, p1View);

  // First join_seat carries snapshot actionGuard matching strict platform format (1-128 bytes, [A-Za-z0-9._:-])
  const sitAction = attachActionGuardFromSnapshot(
    { action: 'join_seat', tableId: 'table_1', seatIndex: 0 },
    snap0,
    'p1'
  );
  assert.equal(typeof sitAction.actionGuard, 'string');
  assert.match(String(sitAction.actionGuard), /^[A-Za-z0-9._:-]{1,128}$/);
  assert.ok(String(sitAction.actionGuard).startsWith('sit:'));

  // Apply join_seat on server so p1 owns seat 0
  const tick1 = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1, serverTimeMs: 1_760_000_001_000,
      inputs: [
        {
          playerId: 'p1',
          actionId: 'act-sit-1',
          data: sitAction as any,
        },
      ],
      commands: [],
    },
    joinRes.state,
    ['p1']
  );
  assert.deepEqual(tick1.actionResults, [{ actionId: 'act-sit-1', status: 'applied' }]);

  const snap1 = makeRoomSnapshot(2, (tick1.playerViews as Record<string, unknown>).p1);

  // First place_bets carries snapshot actionGuard
  const dealAction = attachActionGuardFromSnapshot(
    {
      action: 'place_bets',
      tableId: 'table_1',
      seatIndices: [0],
      amount: 100,
    },
    snap1,
    'p1'
  );
  assert.equal(typeof dealAction.actionGuard, 'string');
  assert.match(String(dealAction.actionGuard), /^[A-Za-z0-9._:-]{1,128}$/);
  assert.ok(String(dealAction.actionGuard).startsWith('deal:'));

  // Purchase & daily refill actions attach private precondition guards (preserving requestId)
  const refillOut = attachActionGuardFromSnapshot({ action: 'claim_refill', claimDay: '2026-12-06', tableId: 'table_1' }, snap1, 'p1');
  assert.match(String(refillOut.actionGuard), /^cr:[A-Za-z0-9._:-]+:v$/);
  const buyOut = attachActionGuardFromSnapshot({ action: 'buy_coins', itemId: 'coins_pack_5', requestId: 'req-1' }, snap1, 'p1');
  assert.match(String(buyOut.actionGuard), /^bc:[A-Za-z0-9._:-]+:v$/);
  assert.equal(buyOut.requestId, 'req-1');

  // Strict actions (bankroll transfers, host/lifecycle/admin/profile ops) NEVER receive actionGuard
  for (const strictAction of [
    { action: 'table_buy_in', tableId: 'table_1', amount: 500 },
    { action: 'unlock_table_balance', tableId: 'table_1' },
    { action: 'sync_profile', name: 'Alice' },
    { action: 'create_table', tableId: 'custom_1', liquidity: 5000 },
    { action: 'pause_table', tableId: 'custom_1' },
    { action: 'withdraw_liquidity', tableId: 'custom_1', amount: 100 },
    { action: 'record_visit', tableId: 'table_1' },
  ]) {
    assert.equal(attachActionGuardFromSnapshot(strictAction, snap1, 'p1').actionGuard, undefined);
  }
});

test('server Deal actionGuard validates atomically without state mutation on failure and supports 1-frame settled->betting', async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: 'match-deal-1',
    matchSeq: 1,
    seed: 777,
    players: ['p1', 'p2'],
    options: { initialWalletCoins: { p1: 5000, p2: 5000 } },
  } as any);
  let state = initRes.state;
  state = (await royalBlackjackGameServer.onPlayerJoin('p1', state, ['p1', 'p2'])).state;
  state = (await royalBlackjackGameServer.onPlayerJoin('p2', state, ['p1', 'p2'])).state;

  // Seat p1 at seat 1 and p2 at seat 2
  const guards0 = buildTableActionGuards(state, 'table_1', state);
  const sitTick = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1, serverTimeMs: 1_760_000_011_000,
      inputs: [
        {
          playerId: 'p1',
          actionId: 'sit-p1',
          data: {
            action: 'join_seat',
            tableId: 'table_1',
            seatIndex: 1,
            actionGuard: guards0.joinSeat['1'],
          },
        },
        {
          playerId: 'p2',
          actionId: 'sit-p2',
          data: {
            action: 'join_seat',
            tableId: 'table_1',
            seatIndex: 2,
            actionGuard: guards0.joinSeat['2'],
          },
        },
      ],
      commands: [],
    },
    state,
    ['p1', 'p2']
  );
  state = sitTick.state;
  const snapSeated = makeRoomSnapshot(
    2,
    (sitTick.playerViews as Record<string, unknown>).p1,
    state.matchId,
    state.matchSeq
  );
  const validDealGuard = extractActionGuardFromSnapshot(
    snapSeated,
    { action: 'place_bets', tableId: 'table_1', seatIndices: [1], amount: 100 },
    'p1'
  );
  assert.ok(validDealGuard);

  // 1) Wrong player / stolen seat guard -> ACTION_PRECONDITION_FAILED & ZERO state mutation
  const stateStolenSeat = structuredClone(state);
  stateStolenSeat.seats[1].playerId = 'p2';
  const beforeJson = JSON.stringify({
    viewRev: stateStolenSeat.viewRev,
    walletCoins: stateStolenSeat.walletCoins,
    seats: stateStolenSeat.seats,
    recentClientActionOutcomes: stateStolenSeat.recentClientActionOutcomes,
  });

  const stolenRes = await royalBlackjackGameServer.tick(
    {
      tick: 3,
      elapsedSeconds: 2, serverTimeMs: 1_760_000_012_000,
      inputs: [
        {
          playerId: 'p1',
          actionId: 'deal-stolen',
          data: {
            action: 'place_bets',
            tableId: 'table_1',
            seatIndices: [1],
            amount: 100,
            actionGuard: validDealGuard,
          },
        },
      ],
      commands: [],
    },
    stateStolenSeat,
    ['p1', 'p2']
  );
  assert.deepEqual(stolenRes.actionResults, [
    { actionId: 'deal-stolen', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
  ]);
  assert.equal(
    JSON.stringify({
      viewRev: stolenRes.state.viewRev,
      walletCoins: stolenRes.state.walletCoins,
      seats: stolenRes.state.seats,
      recentClientActionOutcomes: stolenRes.state.recentClientActionOutcomes,
    }),
    beforeJson
  );

  // 2) Already locked seat (isReady === true) -> ACTION_PRECONDITION_FAILED & ZERO state mutation
  const stateAlreadyReady = structuredClone(state);
  stateAlreadyReady.seats[1].isReady = true;
  const readyRes = await royalBlackjackGameServer.tick(
    {
      tick: 3,
      elapsedSeconds: 2, serverTimeMs: 1_760_000_012_000,
      inputs: [
        {
          playerId: 'p1',
          actionId: 'deal-ready',
          data: {
            action: 'place_bets',
            tableId: 'table_1',
            seatIndices: [1],
            amount: 100,
            actionGuard: validDealGuard,
          },
        },
      ],
      commands: [],
    },
    stateAlreadyReady,
    ['p1', 'p2']
  );
  assert.deepEqual(readyRes.actionResults, [
    { actionId: 'deal-ready', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
  ]);
  assert.equal(readyRes.state.walletCoins.p1, 5000);
  assert.equal(readyRes.state.viewRev, stateAlreadyReady.viewRev);

  // 3) 1-frame-late settled -> betting on SAME roundsPlayed (with split-hand collapse!) succeeds
  const settledState = structuredClone(state);
  settledState.phase = 'settled';
  settledState.roundsPlayed = 4;
  // Insert a split hand at index 1 so p1's real seat is temporarily at index 2 during 'settled',
  // and collapses back to index 1 when 'settled' -> 'betting' runs!
  settledState.seats.splice(1, 0, {
    ...structuredClone(settledState.seats[0]),
    playerId: 'p2',
    isSplitHand: true,
    originalSeatIndex: 0,
  });
  assert.equal(settledState.seats[2].playerId, 'p1');
  const settledGuards = buildTableActionGuards(settledState, 'table_1', settledState);
  const p1SettledGuard = settledGuards.placeBets['2'];
  assert.ok(p1SettledGuard);

  // Advance table 1 frame into 'betting' of the SAME roundsPlayed (4) with split seat collapsed
  const collapsedBettingState = structuredClone(state);
  collapsedBettingState.phase = 'betting';
  collapsedBettingState.roundsPlayed = 4;
  assert.equal(collapsedBettingState.seats[1].playerId, 'p1');

  const lateFrameDeal = await royalBlackjackGameServer.tick(
    {
      tick: 5,
      elapsedSeconds: 5, serverTimeMs: 1_760_000_015_000,
      inputs: [
        {
          playerId: 'p1',
          actionId: 'deal-1frame-late',
          data: {
            action: 'place_bets',
            tableId: 'table_1',
            seatIndices: [2],
            amount: 150,
            actionGuard: p1SettledGuard,
          },
        },
      ],
      commands: [],
    },
    collapsedBettingState,
    ['p1', 'p2']
  );
  assert.deepEqual(lateFrameDeal.actionResults, [
    { actionId: 'deal-1frame-late', status: 'applied' },
  ]);
  assert.equal(lateFrameDeal.state.walletCoins.p1, 4850);
  assert.equal(lateFrameDeal.state.seats[1].isReady, true);
});

test('evaluateStaleTickRetryDisposition only retries verified stale_tick seat/deal intents and never retries wallet/wager actions', async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: 'match-retry-1',
    matchSeq: 1,
    seed: 123,
    players: ['p1'],
    options: { initialWalletCoins: { p1: 5000 } },
  } as any);
  let state = (await royalBlackjackGameServer.onPlayerJoin('p1', initRes.state, ['p1'])).state;
  const g0 = buildTableActionGuards(state, 'table_1', state);
  const sitTick = await royalBlackjackGameServer.tick(
    {
      tick: 1,
      elapsedSeconds: 1, serverTimeMs: 1_760_000_021_000,
      inputs: [
        {
          playerId: 'p1',
          actionId: 'sit-0',
          data: {
            action: 'join_seat',
            tableId: 'table_1',
            seatIndex: 0,
            actionGuard: g0.joinSeat['0'],
          },
        },
      ],
      commands: [],
    },
    state,
    ['p1']
  );
  state = sitTick.state;
  const beforeSnap = makeRoomSnapshot(
    2,
    (sitTick.playerViews as Record<string, unknown>).p1,
    state.matchId,
    state.matchSeq
  );
  const afterSnapSameRound = makeRoomSnapshot(
    3,
    (sitTick.playerViews as Record<string, unknown>).p1,
    state.matchId,
    state.matchSeq
  );

  const ctx = {
    dispatchedRoomId: 'room-1',
    currentRoomId: 'room-1',
    dispatchedMatchId: state.matchId,
    dispatchedMatchSeq: state.matchSeq,
    dispatchedTick: 2,
    dispatchedPlayerId: 'p1',
    currentPlayerId: 'p1',
  };

  // Same betting round & seat still owned and unready -> retries once with refreshed actionGuard
  const retryDeal = evaluateStaleTickRetryDisposition(
    {
      action: 'place_bets',
      tableId: 'table_1',
      seatIndices: [0],
      amount: 100,
      actionGuard: 'stale-guard',
    },
    beforeSnap,
    afterSnapSameRound,
    ctx
  );
  assert.equal(retryDeal.kind, 'retry');
  if (retryDeal.kind === 'retry') {
    assert.match(String(retryDeal.nextAction.actionGuard), /^[A-Za-z0-9._:-]{1,128}$/);
    assert.ok(String(retryDeal.nextAction.actionGuard).startsWith('deal:'));
  }

  // Round advanced -> MUST abort
  const nextRoundState = structuredClone(state);
  nextRoundState.roundsPlayed = (state.roundsPlayed || 0) + 1;
  const nextRoundTick = await royalBlackjackGameServer.tick(
    { tick: 4, elapsedSeconds: 4, serverTimeMs: 1_760_000_024_000, inputs: [], commands: [] },
    nextRoundState,
    ['p1']
  );
  const afterSnapNextRound = makeRoomSnapshot(
    4,
    (nextRoundTick.playerViews as Record<string, unknown>).p1,
    state.matchId,
    state.matchSeq
  );
  const abortNextRound = evaluateStaleTickRetryDisposition(
    { action: 'place_bets', tableId: 'table_1', seatIndices: [0], amount: 100 },
    beforeSnap,
    afterSnapNextRound,
    ctx
  );
  assert.equal(abortNextRound.kind, 'abort');

  // Unfulfilled claim_refill retries once on explicit stale_tick; already-claimed returns already_satisfied
  assert.equal(
    evaluateStaleTickRetryDisposition(
      { action: 'claim_refill', claimDay: '2026-12-06', tableId: 'table_1' },
      beforeSnap,
      afterSnapSameRound,
      ctx
    ).kind,
    'retry'
  );
  const claimedState = structuredClone(state);
  claimedState.lastDailyClaimDayByPlayer.p1 = '2026-12-06';
  const claimedTick = await royalBlackjackGameServer.tick(
    { tick: 4, elapsedSeconds: 4, serverTimeMs: 1_760_000_024_000, inputs: [], commands: [] },
    claimedState,
    ['p1']
  );
  assert.equal(
    evaluateStaleTickRetryDisposition(
      { action: 'claim_refill', claimDay: '2026-12-06', tableId: 'table_1' },
      beforeSnap,
      makeRoomSnapshot(4, (claimedTick.playerViews as Record<string, unknown>).p1, state.matchId, state.matchSeq),
      ctx
    ).kind,
    'already_satisfied'
  );

  // Playing-phase turn action retries once on explicit stale_tick ONLY when turn & exact cards match
  const playingState = structuredClone(state);
  playingState.phase = 'playing';
  playingState.currentTurnSeatIndex = 0;
  playingState.dealerHand = { cards: [{ value: '9', suit: 'spades' }, { value: '7', suit: 'hearts', isHidden: true }], score: 9, status: 'playing' };
  playingState.seats[0].isReady = true;
  playingState.seats[0].hand = {
    cards: [{ value: '5', suit: 'clubs' }, { value: '10', suit: 'diamonds' }],
    bet: 10,
    insuranceBet: 0,
    sideBets: { pair: 0, twentyOnePlusThree: 0 },
    sideBetPairWon: 0,
    sideBetPlus3Won: 0,
    score: 15,
    status: 'playing',
  };
  const playTickA = await royalBlackjackGameServer.tick({ tick: 5, elapsedSeconds: 5, serverTimeMs: 1_760_000_025_000, inputs: [], commands: [] }, playingState, ['p1']);
  const playTickB = await royalBlackjackGameServer.tick({ tick: 6, elapsedSeconds: 6, serverTimeMs: 1_760_000_026_000, inputs: [], commands: [] }, playTickA.state, ['p1']);
  const playSnapBefore = makeRoomSnapshot(5, (playTickA.playerViews as Record<string, unknown>).p1, state.matchId, state.matchSeq);
  const playSnapAfter = makeRoomSnapshot(6, (playTickB.playerViews as Record<string, unknown>).p1, state.matchId, state.matchSeq);
  const playCtx = { ...ctx, dispatchedTick: 5 };
  for (const actName of ['hit', 'stand', 'double_down', 'split', 'buy_insurance'] as const) {
    const res = evaluateStaleTickRetryDisposition(
      { action: actName, tableId: 'table_1', seatIndex: 0 },
      playSnapBefore,
      playSnapAfter,
      playCtx
    );
    assert.equal(res.kind, 'retry', `expected retry for identical-hand ${actName}`);
    if (res.kind === 'retry') {
      assert.match(String(res.nextAction.actionGuard), /^[A-Za-z0-9._:-]{1,128}$/);
      assert.ok(String(res.nextAction.actionGuard).startsWith('turn:'));
    }
  }
  const changedHandState = structuredClone(playTickA.state);
  changedHandState.seats[0].hand?.cards.push({ value: '2', suit: 'hearts' });
  const changedTick = await royalBlackjackGameServer.tick({ tick: 6, elapsedSeconds: 6, serverTimeMs: 1_760_000_026_000, inputs: [], commands: [] }, changedHandState, ['p1']);
  assert.equal(
    evaluateStaleTickRetryDisposition(
      { action: 'hit', tableId: 'table_1', seatIndex: 0 },
      playSnapBefore,
      makeRoomSnapshot(6, (changedTick.playerViews as Record<string, unknown>).p1, state.matchId, state.matchSeq),
      playCtx
    ).kind,
    'abort'
  );

  // External purchases, buy-ins, bankroll transfers, and table creation NEVER auto-retry
  for (const nonRetriable of [
    { action: 'buy_coins', itemId: 'coins_pack_5', requestId: 'req-99' },
    { action: 'table_buy_in', tableId: 'table_1', amount: 500 },
    { action: 'deposit_liquidity', tableId: 'table_1', amount: 1000 },
    { action: 'create_table', tableId: 'custom_1' },
    { action: 'hit', tableId: 'table_1', seatIndex: 0 },
  ]) {
    assert.equal(
      evaluateStaleTickRetryDisposition(nonRetriable as any, beforeSnap, afterSnapSameRound, ctx).kind,
      'abort',
      `expected abort for ${nonRetriable.action}`
    );
  }
});
