import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYER_COIN_PURCHASES_COLLECTION,
  registerLocalPaymentsFetchInterceptor,
  registerLocalPlatformDataFetchInterceptor,
  resetPurchaseHistoryLedgerForTests,
  royalBlackjackGameServer,
} from '../../backend/royalBlackjackRoomServer';
import {
  hasPendingAsyncHistoryResultsForRoom,
  resetAsyncHistoryRefreshManagerForTests,
} from '../../backend/platform/asyncHistoryRefreshManager';
import {
  formatPurchaseStatusBadge,
  formatShortOrderId,
  mergeCoinPurchaseRecords,
  summarizeCoinPurchases,
} from '../../components/blackjack/rank/purchaseHistoryHelpers';

interface MockPlatformDataRecord {
  id: string;
  value: Record<string, unknown>;
  revision: number;
  deleted: boolean;
}

function createMockPlatformDataServerWithQuery() {
  const schemas = new Map<string, unknown>();
  const collections = new Map<string, Map<string, MockPlatformDataRecord>>();

  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const op = urlStr.replace(/^http:\/\/platform\.data\/+/, '');
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    const req = body.request || {};

    if (op === 'schema') {
      schemas.set(req.collection, req.schema);
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    }
    if (op === 'get') {
      const rec = getCol(req.collection).get(req.id) ?? null;
      return new Response(JSON.stringify({ success: true, data: rec }), { status: 200 });
    }
    if (op === 'mutate') {
      const items: Array<{ collection: string; id: string; revision: number; deleted: boolean }> = [];
      for (const m of req.mutations || []) {
        const col = getCol(m.collection);
        const cur = col.get(m.id);
        const curRev = cur ? cur.revision : 0;
        if (m.expectedRevision !== curRev) {
          return new Response(JSON.stringify({ success: false, code: 'DATA_REVISION_CONFLICT' }), {
            status: 409,
          });
        }
        const nextRev = curRev + 1;
        if (m.op === 'put') {
          col.set(m.id, { id: m.id, value: m.value, revision: nextRev, deleted: false });
          items.push({ collection: m.collection, id: m.id, revision: nextRev, deleted: false });
        }
      }
      return new Response(
        JSON.stringify({ success: true, data: { idempotencyKey: req.idempotencyKey, items } }),
        { status: 200 }
      );
    }
    if (op === 'query') {
      const col = getCol(req.collection);
      let records = Array.from(col.values()).filter((r) => !r.deleted);
      if (Array.isArray(req.where)) {
        for (const f of req.where) {
          if (f.op === 'eq') {
            records = records.filter((r) => r.value?.[f.field] === f.value);
          }
        }
      }
      if (req.orderBy?.field) {
        const dir = req.orderBy.direction === 'asc' ? 1 : -1;
        const field = req.orderBy.field;
        records.sort((a, b) => (Number(a.value?.[field] || 0) - Number(b.value?.[field] || 0)) * dir);
      }
      const limit = typeof req.limit === 'number' && req.limit > 0 ? req.limit : 50;
      return new Response(
        JSON.stringify({ success: true, data: { items: records.slice(0, limit), nextCursor: null } }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ success: false, code: 'UNSUPPORTED' }), { status: 400 });
  };

  return { fetchImpl, schemas, collections };
}

test('mergeCoinPurchaseRecords deduplicates by requestId, prefers FULFILLED, and summarizes accurately', () => {
  const merged = mergeCoinPurchaseRecords(
    [
      {
        requestId: '11111111-1111-4111-8111-111111111111',
        itemId: 'coins_pack_5',
        packName: 'Popular Pack - 50,000 Coins',
        usdAmount: 5,
        gcoinAmount: 50,
        coinsAdded: 50_000,
        status: 'FULFILLED',
        timestamp: 2000,
      },
      {
        requestId: '22222222-2222-4222-8222-222222222222',
        itemId: 'coins_pack_1',
        packName: 'Starter Pack - 10,000 Coins',
        usdAmount: 1,
        gcoinAmount: 10,
        coinsAdded: 0,
        status: 'POSTED',
        timestamp: 3000,
      },
    ],
    [
      {
        // Stale POSTED feedback must NOT downgrade FULFILLED record
        requestId: '11111111-1111-4111-8111-111111111111',
        status: 'POSTED',
        userMessage: 'Posted',
        usdAmount: 5,
        gcoinAmount: 50,
        coinsAdded: 0,
        retryable: false,
        timestamp: 2500,
      },
      {
        // Live FAILED feedback
        requestId: '33333333-3333-4333-8333-333333333333',
        itemId: 'coins_pack_10',
        status: 'DECLINED_NO_DEBIT',
        code: 'INSUFFICIENT_BALANCE',
        userMessage: 'Not enough GCoin',
        usdAmount: 10,
        gcoinAmount: 100,
        coinsAdded: 0,
        retryable: false,
        timestamp: 4000,
      },
    ]
  );

  assert.equal(merged.length, 3);
  // Sorted newest first
  assert.equal(merged[0].requestId, '33333333-3333-4333-8333-333333333333');
  assert.equal(merged[0].packTitle, 'Pro Pack');
  assert.equal(merged[1].requestId, '22222222-2222-4222-8222-222222222222');
  assert.equal(merged[2].requestId, '11111111-1111-4111-8111-111111111111');
  assert.equal(merged[2].status, 'FULFILLED');
  assert.equal(merged[2].packTitle, 'Popular Pack');

  const summary = summarizeCoinPurchases(merged);
  assert.equal(summary.totalPurchasedCoins, 50_000);
  assert.equal(summary.fulfilledOrdersCount, 1);
  assert.equal(summary.pendingOrdersCount, 1);
  assert.equal(summary.failedOrdersCount, 1);
  assert.equal(summary.totalOrdersCount, 3);
  assert.equal(summary.totalGcoinSpent, 50);
  assert.equal(summary.totalUsdSpent, 5);

  assert.deepEqual(formatPurchaseStatusBadge('FULFILLED'), { label: 'Fulfilled', tone: 'fulfilled' });
  assert.deepEqual(formatPurchaseStatusBadge('POSTED'), { label: 'Delivering', tone: 'pending' });
  assert.deepEqual(formatPurchaseStatusBadge('DECLINED_NO_DEBIT'), { label: 'Declined', tone: 'failed' });
  assert.equal(formatShortOrderId('a1b2c3d4-e5f6-4789-8012-3456789abcde'), '#A1B2C3D4');
});

test('authoritative purchase persists privately per player and hydrates across rooms via PlatformClient.data', async () => {
  const mockData = createMockPlatformDataServerWithQuery();
  registerLocalPlatformDataFetchInterceptor(mockData.fetchImpl);
  resetPurchaseHistoryLedgerForTests();

  registerLocalPaymentsFetchInterceptor(async () => {
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          status: 'POSTED',
          gameId: 'royal-blackjack',
          transactionId: 'tx_test_1',
          currency: 'gcoin',
          grossAtomic: '50000000',
          feeAtomic: '2500000',
          netAtomic: '47500000',
          createdAtMs: 1_700_000_005_000,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });

  try {
    const initRes = await royalBlackjackGameServer.init({
      gameId: 'royal-blackjack',
      matchId: 'match_purchase_history_1',
      matchSeq: 1,
      players: ['player_a', 'player_b'],
      options: {
        randomSeed: '1'.repeat(64),
        initialWalletCoins: { player_a: 5000, player_b: 5000 },
      },
      carryover: null,
    });

    const guardA = (
      initRes.playerViews?.player_a as {
        self?: { privateState?: { actionGuards?: { buyCoins?: Record<string, string> } } };
      }
    )?.self?.privateState?.actionGuards?.buyCoins?.coins_pack_5;
    assert.ok(guardA, 'expected buyCoins[coins_pack_5] action guard for player_a');

    const buyTick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        inputs: [
          {
            playerId: 'player_a',
            actionId: 'act_buy_1',
            data: {
              action: 'buy_coins',
              itemId: 'coins_pack_5',
              requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              actionGuard: guardA,
            },
          },
        ],
        commands: [],
      },
      initRes.state,
      ['player_a', 'player_b']
    );

    const viewAfterBuyA = buyTick.playerViews?.player_a as Record<string, any>;
    const viewAfterBuyB = buyTick.playerViews?.player_b as Record<string, any>;
    assert.equal(viewAfterBuyA.self.privateState.purchaseHistory.length, 2);
    assert.equal(viewAfterBuyA.self.privateState.purchaseHistory[0].status, 'POSTED');
    assert.equal(viewAfterBuyA.self.privateState.purchaseHistory[1].itemId, 'welcome_bonus');
    assert.equal(viewAfterBuyB.self.privateState.purchaseHistory.length, 1);
    assert.equal(viewAfterBuyB.self.privateState.purchaseHistory[0].itemId, 'welcome_bonus');
    assert.equal('purchaseHistoryByPlayer' in viewAfterBuyB, false);

    // Fulfill order via authoritative command
    const fulfillRes = await royalBlackjackGameServer.onCommand!(
      {
        type: 'purchase.fulfilled',
        data: {
          action: 'fulfill_purchase',
          eventId: 'evt_test_1',
          requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          playerId: 'player_a',
          itemId: 'coins_pack_5',
        },
      },
      buyTick.state,
      ['player_a', 'player_b']
    );

    const viewAfterFulfillA = fulfillRes.playerViews?.player_a as Record<string, any>;
    assert.equal(viewAfterFulfillA.self.privateState.purchaseHistory.length, 2);
    assert.equal(viewAfterFulfillA.self.privateState.purchaseHistory[0].status, 'FULFILLED');
    assert.equal(viewAfterFulfillA.self.privateState.purchaseHistory[0].coinsAdded, 50_000);

    // Wait briefly for fire-and-forget PlatformClient.data put to settle
    await new Promise((r) => setTimeout(r, 60));
    const storedCol = mockData.collections.get(PLAYER_COIN_PURCHASES_COLLECTION);
    assert.ok(storedCol, 'expected playerCoinPurchases collection in PlatformClient.data');
    const storedDoc = storedCol?.get('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    assert.equal(storedDoc?.value.status, 'FULFILLED');
    assert.equal(storedDoc?.value.coinsAdded, 50_000);

    // Simulate brand-new room container (wipe in-memory cache) and verify non-blocking join + on-demand async refresh
    resetPurchaseHistoryLedgerForTests();
    resetAsyncHistoryRefreshManagerForTests();
    const freshRoom = await royalBlackjackGameServer.init({
      gameId: 'royal-blackjack',
      matchId: 'match_purchase_history_2',
      matchSeq: 1,
      players: ['player_b'],
      options: { randomSeed: '2'.repeat(64), initialWalletCoins: { player_b: 5000 } },
      carryover: null,
    });
    const joinRes = await royalBlackjackGameServer.onPlayerJoin!('player_a', freshRoom.state, ['player_b', 'player_a']);
    const joinedViewA = joinRes.playerViews?.player_a as Record<string, any>;
    const joinedViewB = joinRes.playerViews?.player_b as Record<string, any>;
    assert.equal(joinedViewA.self.privateState.purchaseHistory.length, 1);
    assert.equal(joinedViewB.self.privateState.purchaseHistory.length, 1);
    assert.equal(joinedViewB.self.privateState.purchaseHistory[0].itemId, 'welcome_bonus');

    // Explicit refresh_purchase_history action schedules background cloud scan without blocking tick
    const refreshTick = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        inputs: [{ playerId: 'player_a', actionId: 'act_refresh_purchases_1', data: { action: 'refresh_purchase_history' } }],
        commands: [],
      },
      joinRes.state,
      ['player_b', 'player_a']
    );
    assert.equal(refreshTick.actionResults?.[0]?.status, 'applied');

    // Wait briefly for non-blocking background refresh to complete, then drain on next idle tick
    const waitDeadline = Date.now() + 1000;
    while (!hasPendingAsyncHistoryResultsForRoom(refreshTick.state, ['player_b', 'player_a']) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const drainTick = await royalBlackjackGameServer.tick(
      { tick: 3, elapsedSeconds: 3, inputs: [], commands: [] },
      refreshTick.state,
      ['player_b', 'player_a']
    );
    const refreshedViewA = drainTick.playerViews?.player_a as Record<string, any>;
    const refreshedViewB = drainTick.playerViews?.player_b as Record<string, any>;
    assert.equal(refreshedViewA.self.privateState.purchaseHistory.length, 2);
    assert.equal(refreshedViewA.self.privateState.purchaseHistory[0].status, 'FULFILLED');
    assert.equal(refreshedViewA.self.privateState.purchaseHistory[0].coinsAdded, 50_000);
    assert.equal(refreshedViewA.self.privateState.purchaseHistory[0].requestId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    assert.equal(refreshedViewB.self.privateState.purchaseHistory.length, 1);
  } finally {
    registerLocalPaymentsFetchInterceptor(null);
    registerLocalPlatformDataFetchInterceptor(null);
    resetPurchaseHistoryLedgerForTests();
    resetAsyncHistoryRefreshManagerForTests();
  }
});

test('claim_refill records durable daily claim history across rooms and combines cleanly with purchases', async () => {
  const mockData = createMockPlatformDataServerWithQuery();
  registerLocalPlatformDataFetchInterceptor(mockData.fetchImpl);
  resetPurchaseHistoryLedgerForTests();

  try {
    const initRes = await royalBlackjackGameServer.init({
      gameId: 'royal-blackjack',
      matchId: 'match_claim_history_1',
      matchSeq: 1,
      players: ['player_claim'],
      options: {
        randomSeed: '3'.repeat(64),
        initialWalletCoins: { player_claim: 1000 },
      },
      carryover: null,
    });

    const todayKey = new Date().toISOString().slice(0, 10);
    const claimGuard = (
      initRes.playerViews?.player_claim as {
        self?: { privateState?: { actionGuards?: { claimRefill?: string } } };
      }
    )?.self?.privateState?.actionGuards?.claimRefill;
    assert.ok(claimGuard, 'expected claimRefill guard');

    const claimTick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 5,
        inputs: [
          {
            playerId: 'player_claim',
            actionId: 'act_claim_1',
            data: {
              action: 'claim_refill',
              claimDay: todayKey,
              actionGuard: claimGuard,
            },
          },
        ],
        commands: [],
      },
      initRes.state,
      ['player_claim']
    );

    assert.equal(claimTick.actionResults?.[0]?.status, 'applied');
    const viewAfterClaim = claimTick.playerViews?.player_claim as Record<string, any>;
    const claimList = viewAfterClaim.self.privateState.purchaseHistory;
    assert.equal(claimList.length, 2);
    assert.equal(claimList[0].status, 'CLAIMED');
    assert.equal(claimList[0].itemId, 'daily_free_claim');
    assert.equal(claimList[0].coinsAdded, 1000);
    assert.equal(claimList[0].code, todayKey);
    assert.equal(claimList[1].itemId, 'welcome_bonus');

    // Wait briefly for PlatformClient.data put to settle
    await new Promise((r) => setTimeout(r, 60));
    const storedCol = mockData.collections.get(PLAYER_COIN_PURCHASES_COLLECTION);
    assert.ok(storedCol && storedCol.size >= 1, 'expected claim record persisted to PlatformClient.data');

    // Verify mergeCoinPurchaseRecords + summarizeCoinPurchases handle both claim and welcome records
    const merged = mergeCoinPurchaseRecords(claimList, [], todayKey, 'player_claim');
    assert.equal(merged.length, 2);
    assert.equal(merged[0].recordKind, 'claim');
    assert.equal(merged[0].claimDay, todayKey);
    assert.equal(merged[1].recordKind, 'welcome');
    const summary = summarizeCoinPurchases(merged);
    assert.equal(summary.welcomeBonusCoins, 1000);
    assert.equal(summary.dailyClaimedCoins, 1000);
    assert.equal(summary.totalClaimedCoins, 2000);
    assert.equal(summary.claimedCount, 2);
    assert.equal(summary.totalPurchasedCoins, 0);
    assert.equal(summary.totalOrdersCount, 0);
    assert.deepEqual(formatPurchaseStatusBadge('CLAIMED'), { label: 'Claimed', tone: 'claimed' });

    // Simulate fresh room container restart and verify claim record hydrates from PlatformClient.data
    resetPurchaseHistoryLedgerForTests();
    const freshRoom = await royalBlackjackGameServer.init({
      gameId: 'royal-blackjack',
      matchId: 'match_claim_history_2',
      matchSeq: 1,
      players: ['other_player'],
      options: {
        randomSeed: '4'.repeat(64),
        initialWalletCoins: { other_player: 1000 },
      },
      carryover: null,
    });
    const joinRes = await royalBlackjackGameServer.onPlayerJoin!(
      'player_claim',
      freshRoom.state,
      ['other_player', 'player_claim']
    );
    const joinedView = joinRes.playerViews?.player_claim as Record<string, any>;
    assert.equal(joinedView.self.privateState.purchaseHistory.length, 2);
    assert.equal(joinedView.self.privateState.purchaseHistory[0].status, 'CLAIMED');
    assert.equal(joinedView.self.privateState.purchaseHistory[0].itemId, 'daily_free_claim');
    assert.equal(joinedView.self.privateState.purchaseHistory[0].coinsAdded, 1000);
    assert.equal(joinedView.self.privateState.purchaseHistory[1].itemId, 'welcome_bonus');
  } finally {
    registerLocalPlatformDataFetchInterceptor(null);
    resetPurchaseHistoryLedgerForTests();
  }
});

test('Owner Report and diagnostics SDK version strings stay aligned with package.json @randseed/game-sdk', async () => {
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  const expectedSdkVersion = String(pkg.dependencies['@randseed/game-sdk']).replace(/^[^\d]*/, '');

  const envSrc = readFileSync(new URL('./environment.ts', import.meta.url), 'utf8');
  assert.ok(
    envSrc.includes(`RANDSEED_GAME_SDK_VERSION = "${expectedSdkVersion}"`),
    `expected environment.ts to declare RANDSEED_GAME_SDK_VERSION = "${expectedSdkVersion}"`
  );

  const modalSrc = readFileSync(
    new URL('../../views/home/LobbyOwnerReportModal.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    modalSrc.includes('RANDSEED_GAME_SDK_VERSION'),
    'expected LobbyOwnerReportModal.tsx to render RANDSEED_GAME_SDK_VERSION dynamically'
  );
  assert.equal(
    modalSrc.includes('0.14.0'),
    false,
    'LobbyOwnerReportModal.tsx must not contain stale hardcoded 0.14.0 version'
  );

  const diagSrc = readFileSync(
    new URL('../../backend/localMock/localDiagnosticsAndHistoryRoutes.ts', import.meta.url),
    'utf8'
  );
  assert.equal(
    diagSrc.includes('sdkVersion: "0.14.0"'),
    false,
    'localDiagnosticsAndHistoryRoutes.ts must not contain stale 0.14.0 sdkVersion'
  );
  assert.ok(
    diagSrc.includes(`sdkVersion: "${expectedSdkVersion}"`),
    `expected localDiagnosticsAndHistoryRoutes.ts to report sdkVersion "${expectedSdkVersion}"`
  );
});
