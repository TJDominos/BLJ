import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COIN_ISSUANCE_COLLECTION,
  COIN_ISSUANCE_GLOBAL_ID,
  DAILY_FREE_COINS,
  DEFAULT_GAME_COINS,
  OWNER_ANALYTICS_COLLECTION,
  OWNER_ANALYTICS_GLOBAL_ID,
  hydrateOwnerAnalyticsFromPlatform,
  registerLocalPlatformDataFetchInterceptor,
  resetOwnerAnalyticsStateForTests,
  royalBlackjackGameServer,
} from '../../backend/royalBlackjackRoomServer';
import {
  computeRuntimeGameStatsFromState,
  setLatestOnlineRoomState,
} from '../../store/game/onlineRosterAndStats';

interface MockPlatformDataRecord {
  id: string;
  value: Record<string, unknown>;
  revision: number;
  deleted: boolean;
}

function createInMemoryPlatformDataServer() {
  const schemas = new Map<string, unknown>();
  const collections = new Map<string, Map<string, MockPlatformDataRecord>>();
  const callLog: Array<{ op: string; collection?: string; id?: string }> = [];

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
      callLog.push({ op, collection: req.collection });
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    }
    if (op === 'get') {
      callLog.push({ op, collection: req.collection, id: req.id });
      const rec = getCol(req.collection).get(req.id) ?? null;
      return new Response(JSON.stringify({ success: true, data: rec }), { status: 200 });
    }
    if (op === 'mutate') {
      const items: Array<{ collection: string; id: string; revision: number; deleted: boolean }> = [];
      for (const m of req.mutations || []) {
        callLog.push({ op: 'mutate', collection: m.collection, id: m.id });
        const col = getCol(m.collection);
        const cur = col.get(m.id);
        const curRev = cur ? cur.revision : 0;
        if (m.expectedRevision !== curRev) {
          return new Response(JSON.stringify({ success: false, code: 'REVISION_CONFLICT' }), {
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
    if (op === 'aggregate') {
      callLog.push({ op, collection: req.collection });
      const col = getCol(req.collection);
      const records = Array.from(col.values()).filter((r) => !r.deleted);
      if (req.metric?.op === 'count') {
        return new Response(
          JSON.stringify({ success: true, data: { value: records.length, scanned: records.length } }),
          { status: 200 }
        );
      }
      if (req.metric?.op === 'sum' && req.metric.field) {
        const sum = records.reduce((acc, r) => acc + (Number(r.value[req.metric.field]) || 0), 0);
        return new Response(
          JSON.stringify({ success: true, data: { value: sum, scanned: records.length } }),
          { status: 200 }
        );
      }
    }
    return new Response(JSON.stringify({ success: false, code: 'UNSUPPORTED' }), { status: 400 });
  };

  return { schemas, collections, callLog, fetchImpl };
}

test('Report tracks Claimed and Purchased coin issuance separately and reads via platform.data', async () => {
  const mockData = createInMemoryPlatformDataServer();
  resetOwnerAnalyticsStateForTests();
  registerLocalPlatformDataFetchInterceptor(mockData.fetchImpl);

  try {
    const init = await royalBlackjackGameServer.init({
      matchId: 'match_issuance_1',
      gameId: 'royal-blackjack',
      players: ['owner_1', 'guest_1'],
      matchSeq: 1,
      options: {
        randomSeed: '11'.repeat(32),
        ownerPlayerId: 'owner_1',
        initialWalletCoins: { owner_1: 5000, guest_1: 5000 },
      },
    });
    let state = init.state;

    // 1. Player claims daily refill (+DAILY_FREE_COINS = 1,000 -> Claimed only)
    const claimGuard = (init.playerViews?.owner_1 as any)?.self?.privateState?.actionGuards?.claimRefill;
    assert.ok(typeof claimGuard === 'string' && claimGuard.length > 0);
    const claimTick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        inputs: [
          {
            playerId: 'owner_1',
            actionId: 'act_claim_issuance',
            data: { action: 'claim_refill', actionGuard: claimGuard },
          },
        ],
      },
      state,
      ['owner_1', 'guest_1']
    );
    state = claimTick.state;
    assert.equal(claimTick.actionResults?.[0]?.status, 'applied');

    // 2. Confirmed in-game purchase fulfillment (+50,000 coins -> Purchased only)
    const fulfillRes = royalBlackjackGameServer.onCommand!(
      {
        type: 'purchase.fulfilled',
        data: {
          action: 'fulfill_purchase',
          eventId: 'evt_report_buy_1',
          requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          playerId: 'guest_1',
          itemId: 'coins_pack_5',
        },
      },
      state,
      ['owner_1', 'guest_1']
    );
    assert.ok(!(fulfillRes instanceof Promise));
    state = fulfillRes.state;

    // 3. Duplicate fulfillment must NOT double-count Purchased
    const dupRes = royalBlackjackGameServer.onCommand!(
      {
        type: 'purchase.fulfilled',
        data: {
          action: 'fulfill_purchase',
          eventId: 'evt_report_buy_1',
          requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          playerId: 'guest_1',
          itemId: 'coins_pack_5',
        },
      },
      state,
      ['owner_1', 'guest_1']
    );
    assert.ok(!(dupRes instanceof Promise));
    state = dupRes.state;

    // 4. Owner triggers refresh_owner_report -> reads from http://platform.data
    const refreshTick = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        inputs: [
          {
            playerId: 'owner_1',
            actionId: 'act_refresh_report',
            data: { action: 'refresh_owner_report' },
          },
        ],
      },
      state,
      ['owner_1', 'guest_1']
    );
    state = refreshTick.state;

    // Verify http://platform.data schema + get + mutate were invoked for coinIssuanceStats
    assert.ok(mockData.schemas.has(COIN_ISSUANCE_COLLECTION), 'coinIssuanceStats schema registered');
    assert.ok(
      mockData.callLog.some((c) => c.op === 'get' && c.collection === COIN_ISSUANCE_COLLECTION),
      'Report reads coinIssuanceStats via platform.data/get'
    );
    const storedIssuance = mockData.collections
      .get(COIN_ISSUANCE_COLLECTION)
      ?.get(COIN_ISSUANCE_GLOBAL_ID)?.value;
    assert.equal(storedIssuance?.claimedCoins, DAILY_FREE_COINS);
    assert.equal(storedIssuance?.purchasedCoins, 50_000);
    assert.equal(storedIssuance?.totalIssuedCoins, DAILY_FREE_COINS + 50_000);

    // Verify owner private view receives platform.data Claimed & Purchased totals; guest does NOT
    const ownerPriv = (refreshTick.playerViews?.owner_1 as any)?.self?.privateState;
    const guestPriv = (refreshTick.playerViews?.guest_1 as any)?.self?.privateState;
    assert.equal(ownerPriv?.ownerAnalytics?.source, 'platform_data');
    assert.equal(ownerPriv?.ownerAnalytics?.totalTokensClaimed, DAILY_FREE_COINS);
    assert.equal(ownerPriv?.ownerAnalytics?.totalTokensPurchased, 50_000);
    assert.equal(guestPriv?.ownerAnalytics, undefined);

    // Verify frontend runtime stats selector exposes tokensClaimed and tokensPurchased
    setLatestOnlineRoomState({
      ...(refreshTick.playerViews?.owner_1 as Record<string, unknown>),
      _privateState: ownerPriv,
    });
    const uiStats = computeRuntimeGameStatsFromState({
      tables: {},
      onlinePlayers: [],
      isGameOwner: true,
    });
    assert.equal(uiStats.tokensClaimed, DAILY_FREE_COINS);
    assert.equal(uiStats.tokensPurchased, 50_000);
    assert.equal(uiStats.tokensIssued, DAILY_FREE_COINS + 50_000);
    assert.equal(uiStats.analyticsSource, 'platform_data');
  } finally {
    setLatestOnlineRoomState(null);
    registerLocalPlatformDataFetchInterceptor(null);
    resetOwnerAnalyticsStateForTests();
  }
});

test('platform.data hydration bootstraps Claimed from legacy ownerAnalytics when coinIssuanceStats is empty', async () => {
  const mockData = createInMemoryPlatformDataServer();
  resetOwnerAnalyticsStateForTests();
  registerLocalPlatformDataFetchInterceptor(mockData.fetchImpl);

  try {
    // Seed existing legacy ownerAnalytics doc on platform.data without coinIssuanceStats
    mockData.collections.set(
      OWNER_ANALYTICS_COLLECTION,
      new Map([
        [
          OWNER_ANALYTICS_GLOBAL_ID,
          {
            id: OWNER_ANALYTICS_GLOBAL_ID,
            revision: 3,
            deleted: false,
            value: {
              totalUsersCount: 2,
              totalTokensIssued: 2 * DEFAULT_GAME_COINS + 3 * DAILY_FREE_COINS,
              totalTokensPaidOut: 4000,
              totalRefillsCount: 3,
              totalRoundsPlayed: 15,
              totalVisits: 9,
              totalTablesCreated: 1,
              updatedAtMs: Date.now() - 1000,
            },
          },
        ],
      ])
    );

    const snap = await hydrateOwnerAnalyticsFromPlatform(null, true);
    assert.equal(snap.source, 'platform_data');
    assert.equal(snap.totalTokensClaimed, 2 * DEFAULT_GAME_COINS + 3 * DAILY_FREE_COINS);
    assert.equal(snap.totalTokensPurchased, 0);
    assert.equal(snap.totalTokensIssued, 2 * DEFAULT_GAME_COINS + 3 * DAILY_FREE_COINS);
  } finally {
    registerLocalPlatformDataFetchInterceptor(null);
    resetOwnerAnalyticsStateForTests();
  }
});
