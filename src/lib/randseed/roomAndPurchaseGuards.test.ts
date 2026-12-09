import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomSnapshot } from '@randseed/game-sdk';
import { royalBlackjackGameServer } from '../../backend/platform/gameServer';
import {
  COIN_PACK_CATALOG,
  registerLocalPaymentsFetchInterceptor,
} from '../../backend/platform/platformPurchaseService';
import { attachActionGuardFromSnapshot } from './actionGuardSnapshot';

function makeSnapshot(tick: number, playerView: unknown, matchId = 'match-buy-1'): RoomSnapshot {
  return {
    roomId: 'room-buy-1',
    matchId,
    matchSeq: 1,
    tick,
    players: ['p1', 'p2'],
    joinable: true,
    state: playerView as any,
    gameResult: { over: false },
  } as unknown as RoomSnapshot;
}

test('buy_coins validates itemId/quote/wallet, ignores client price, does not credit on PROCESSING/POSTED, and credits idempotently ONLY on confirmed fulfillment event', async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: 'match-buy-1',
    matchSeq: 1,
    seed: 101,
    players: ['p1', 'p2'],
    options: { initialWalletCoins: { p1: 5000, p2: 5000 } },
  } as any);
  let state = (await royalBlackjackGameServer.onPlayerJoin('p1', initRes.state, ['p1', 'p2'])).state;
  const joinP2 = await royalBlackjackGameServer.onPlayerJoin('p2', state, ['p1', 'p2']);
  state = joinP2.state;

  const snapBetting = makeSnapshot(1, (joinP2.playerViews as Record<string, unknown>).p1);
  const reqId1 = '11111111-1111-4111-8111-111111111111';
  const reqIdProc = '22222222-2222-4222-8222-222222222222';
  const buyPack5 = attachActionGuardFromSnapshot(
    { action: 'buy_coins', itemId: 'coins_pack_5', requestId: reqId1 },
    snapBetting,
    'p1'
  );
  assert.match(String(buyPack5.actionGuard), /^bc:[A-Za-z0-9._:-]+:v$/);
  assert.equal(buyPack5.requestId, reqId1);

  const recordedBodies: Array<Record<string, unknown>> = [];
  let nextMockStatus: 'POSTED' | 'PROCESSING' = 'POSTED';
  registerLocalPaymentsFetchInterceptor(async (_input, init) => {
    const parsed = init?.body ? JSON.parse(String(init.body)) : {};
    recordedBodies.push(parsed);
    return new Response(
      JSON.stringify({
        success: true,
        data: { status: nextMockStatus, requestId: parsed.requestId },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  });

  try {
    // 1) Missing actionGuard -> rejected BEFORE PlatformClient.purchase() is ever called
    const missingGuardTick = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        inputs: [
          {
            playerId: 'p1',
            actionId: 'buy-missing-guard',
            data: { action: 'buy_coins', itemId: 'coins_pack_5', requestId: reqId1 },
          },
        ],
        commands: [],
      },
      state,
      ['p1', 'p2']
    );
    assert.deepEqual(missingGuardTick.actionResults, [
      { actionId: 'buy-missing-guard', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
    ]);
    assert.equal(recordedBodies.length, 0);

    // 2) Mismatched catalog item (pack_5 guard submitted with pack_10) -> ZERO payment requests
    const wrongPackTick = await royalBlackjackGameServer.tick(
      {
        tick: 3,
        elapsedSeconds: 3,
        inputs: [
          {
            playerId: 'p1',
            actionId: 'buy-wrong-pack',
            data: {
              action: 'buy_coins',
              itemId: 'coins_pack_10',
              requestId: reqId1,
              actionGuard: String(buyPack5.actionGuard),
            },
          },
        ],
        commands: [],
      },
      state,
      ['p1', 'p2']
    );
    assert.deepEqual(wrongPackTick.actionResults, [
      { actionId: 'buy-wrong-pack', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
    ]);
    assert.equal(recordedBodies.length, 0);

    // 3) Unverified wallet -> snapshot omits buyCoins guard AND replayed guard fails with ZERO payment calls
    const unverifiedState = structuredClone(state);
    unverifiedState.walletSyncStateByPlayer = { ...(unverifiedState.walletSyncStateByPlayer || {}), p1: 'unverified' };
    const unverifiedViewTick = await royalBlackjackGameServer.tick(
      { tick: 4, elapsedSeconds: 4, inputs: [], commands: [] },
      unverifiedState,
      ['p1', 'p2']
    );
    const snapUnverified = makeSnapshot(4, (unverifiedViewTick.playerViews as Record<string, unknown>).p1);
    assert.equal(
      attachActionGuardFromSnapshot(
        { action: 'buy_coins', itemId: 'coins_pack_5', requestId: reqId1 },
        snapUnverified,
        'p1'
      ).actionGuard,
      undefined
    );
    const staleWalletTick = await royalBlackjackGameServer.tick(
      {
        tick: 5,
        elapsedSeconds: 5,
        inputs: [{ playerId: 'p1', actionId: 'buy-unverified-wallet', data: buyPack5 as any }],
        commands: [],
      },
      unverifiedState,
      ['p1', 'p2']
    );
    assert.deepEqual(staleWalletTick.actionResults, [
      { actionId: 'buy-unverified-wallet', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
    ]);
    assert.equal(recordedBodies.length, 0);

    // 4) PROCESSING does NOT mean charged and MUST NOT credit coins
    nextMockStatus = 'PROCESSING';
    const buyProc = attachActionGuardFromSnapshot(
      { action: 'buy_coins', itemId: 'coins_pack_5', requestId: reqIdProc },
      snapBetting,
      'p1'
    );
    const procTick = await royalBlackjackGameServer.tick(
      {
        tick: 6,
        elapsedSeconds: 6,
        inputs: [{ playerId: 'p1', actionId: 'buy-processing', data: buyProc as any }],
        commands: [],
      },
      state,
      ['p1', 'p2']
    );
    assert.deepEqual(procTick.actionResults, [{ actionId: 'buy-processing', status: 'applied' }]);
    assert.equal(procTick.state.walletCoins.p1, 5000);
    assert.equal(procTick.state.recentPurchaseFeedback?.p1?.[0]?.status, 'PROCESSING');
    assert.equal(procTick.state.recentPurchaseFeedback?.p1?.[0]?.coinsAdded, 0);

    // 5) POSTED during `playing` phase ignores any tampered browser price fields, uses server catalog amountAtomic,
    //    confirms payment ONLY, and MUST NOT credit game coins yet!
    nextMockStatus = 'POSTED';
    const playingState = structuredClone(state);
    playingState.phase = 'playing';
    playingState.roundsPlayed = 9;
    const playingBuyTick = await royalBlackjackGameServer.tick(
      {
        tick: 7,
        elapsedSeconds: 7,
        inputs: [
          {
            playerId: 'p1',
            actionId: 'buy-during-playing',
            data: { ...buyPack5, usdAmount: 0.01, amountAtomic: '1', coins: 9999999 } as any,
          },
        ],
        commands: [],
      },
      playingState,
      ['p1', 'p2']
    );
    assert.deepEqual(playingBuyTick.actionResults, [
      { actionId: 'buy-during-playing', status: 'applied' },
    ]);
    const postedBody = recordedBodies[recordedBodies.length - 1];
    assert.equal(postedBody.requestId, reqId1);
    assert.equal(postedBody.playerId, 'p1');
    assert.equal(postedBody.itemId, COIN_PACK_CATALOG[5].itemId);
    assert.equal(postedBody.currency, 'gcoin');
    assert.equal(postedBody.amountAtomic, COIN_PACK_CATALOG[5].amountAtomic);
    // POSTED != Game Coins credited!
    assert.equal(playingBuyTick.state.walletCoins.p1, 5000);
    assert.equal(playingBuyTick.state.pendingPurchases?.[reqId1]?.status, 'POSTED');
    assert.equal(playingBuyTick.state.recentPurchaseFeedback?.p1?.[0]?.status, 'POSTED');
    assert.equal(playingBuyTick.state.recentPurchaseFeedback?.p1?.[0]?.coinsAdded, 0);

    // 6) Confirmed fulfillment event via onCommand credits exact catalog coins and emits FULFILLED
    const fulfillRes = royalBlackjackGameServer.onCommand!(
      {
        type: 'purchase.fulfilled',
        data: {
          action: 'fulfill_purchase',
          eventId: 'evt-fulfill-1',
          requestId: reqId1,
          playerId: 'p1',
          itemId: COIN_PACK_CATALOG[5].itemId,
        },
      },
      playingBuyTick.state,
      ['p1', 'p2']
    ) as any;
    const expectedAfterFulfill = 5000 + COIN_PACK_CATALOG[5].coins;
    assert.equal(fulfillRes.state.walletCoins.p1, expectedAfterFulfill);
    assert.equal(fulfillRes.state.pendingPurchases?.[reqId1], undefined);
    assert.equal(fulfillRes.state.recentPurchaseFeedback?.p1?.[0]?.status, 'FULFILLED');
    assert.equal(fulfillRes.state.recentPurchaseFeedback?.p1?.[0]?.coinsAdded, COIN_PACK_CATALOG[5].coins);

    // 7) Duplicate fulfillment event + replayed buy_coins with same requestId are strictly idempotent
    const dupFulfill = royalBlackjackGameServer.onCommand!(
      {
        type: 'purchase.fulfilled',
        data: {
          action: 'fulfill_purchase',
          eventId: 'evt-fulfill-1',
          requestId: reqId1,
          playerId: 'p1',
          itemId: COIN_PACK_CATALOG[5].itemId,
        },
      },
      fulfillRes.state,
      ['p1', 'p2']
    ) as any;
    assert.equal(dupFulfill.state.walletCoins.p1, expectedAfterFulfill);

    const callsBeforeReplay = recordedBodies.length;
    const replayTick = await royalBlackjackGameServer.tick(
      {
        tick: 8,
        elapsedSeconds: 8,
        inputs: [{ playerId: 'p1', actionId: 'buy-idempotent-replay', data: buyPack5 as any }],
        commands: [],
      },
      dupFulfill.state,
      ['p1', 'p2']
    );
    assert.deepEqual(replayTick.actionResults, [
      { actionId: 'buy-idempotent-replay', status: 'applied' },
    ]);
    assert.equal(recordedBodies.length, callsBeforeReplay);
    assert.equal(replayTick.state.walletCoins.p1, expectedAfterFulfill);
  } finally {
    registerLocalPaymentsFetchInterceptor(null);
  }
});

test('claim_refill guard enforces daily claim + verified wallet while host/profile/bankroll actions remain strict', async () => {
  const initRes = await royalBlackjackGameServer.init({
    matchId: 'match-host-1',
    matchSeq: 1,
    seed: 202,
    players: ['p1'],
    options: { initialWalletCoins: { p1: 50000 } },
  } as any);
  const joinRes = await royalBlackjackGameServer.onPlayerJoin('p1', initRes.state, ['p1']);
  let state = joinRes.state;
  const snap0 = makeSnapshot(1, (joinRes.playerViews as Record<string, unknown>).p1, 'match-host-1');

  // 1) claim_refill requires valid guard; unguarded fails atomically
  const refillNoGuard = await royalBlackjackGameServer.tick(
    {
      tick: 2,
      elapsedSeconds: 2,
      inputs: [{ playerId: 'p1', actionId: 'refill-no-guard', data: { action: 'claim_refill', claimDay: '2026-12-08' } }],
      commands: [],
    },
    state,
    ['p1']
  );
  assert.deepEqual(refillNoGuard.actionResults, [
    { actionId: 'refill-no-guard', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
  ]);

  const refillAction = attachActionGuardFromSnapshot(
    { action: 'claim_refill', claimDay: '2026-12-08' },
    snap0,
    'p1'
  );
  assert.match(String(refillAction.actionGuard), /^cr:[A-Za-z0-9._:-]+:v$/);

  const refillOk = await royalBlackjackGameServer.tick(
    {
      tick: 3,
      elapsedSeconds: 3,
      inputs: [{ playerId: 'p1', actionId: 'refill-ok', data: refillAction as any }],
      commands: [],
    },
    state,
    ['p1']
  );
  assert.deepEqual(refillOk.actionResults, [{ actionId: 'refill-ok', status: 'applied' }]);
  state = refillOk.state;

  // Replaying stale claim_refill guard after daily claim date updated -> ACTION_PRECONDITION_FAILED
  const refillStale = await royalBlackjackGameServer.tick(
    {
      tick: 4,
      elapsedSeconds: 4,
      inputs: [{ playerId: 'p1', actionId: 'refill-stale', data: refillAction as any }],
      commands: [],
    },
    state,
    ['p1']
  );
  assert.deepEqual(refillStale.actionResults, [
    { actionId: 'refill-stale', status: 'rejected', code: 'ACTION_PRECONDITION_FAILED' },
  ]);

  // 2) Strict actions (sync_profile, create_table, pause_table, resume_table) attach NO actionGuard and run directly
  const syncAction = attachActionGuardFromSnapshot({ action: 'sync_profile', name: 'Alice' }, snap0, 'p1');
  assert.equal(syncAction.actionGuard, undefined);
  const createAction = attachActionGuardFromSnapshot(
    {
      action: 'create_table',
      tableId: 'custom_1',
      liquidity: 5000,
      settings: {
        name: 'VIP Room',
        mode: 'regular',
        minBet: 50,
        maxBet: 500,
        maxSeats: 5,
        actionTimeLimitSec: 15,
        winningRule: 'standard',
        order: 'sequential',
        isPublic: true,
      } as any,
    },
    snap0,
    'p1'
  );
  assert.equal(createAction.actionGuard, undefined);

  const strictTick = await royalBlackjackGameServer.tick(
    {
      tick: 5,
      elapsedSeconds: 5,
      inputs: [
        { playerId: 'p1', actionId: 'sync-strict', data: syncAction as any },
        { playerId: 'p1', actionId: 'create-strict', data: createAction as any },
      ],
      commands: [],
    },
    state,
    ['p1']
  );
  assert.deepEqual(strictTick.actionResults, [
    { actionId: 'sync-strict', status: 'applied' },
    { actionId: 'create-strict', status: 'applied' },
  ]);

  const pauseTick = await royalBlackjackGameServer.tick(
    {
      tick: 6,
      elapsedSeconds: 6,
      inputs: [{ playerId: 'p1', actionId: 'pause-strict', data: { action: 'pause_table', tableId: 'custom_1' } }],
      commands: [],
    },
    strictTick.state,
    ['p1']
  );
  assert.deepEqual(pauseTick.actionResults, [{ actionId: 'pause-strict', status: 'applied' }]);
  assert.equal(pauseTick.state.customTables?.custom_1?.status, 'paused');
});
