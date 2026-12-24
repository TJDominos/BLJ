import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { royalBlackjackGameServer } from "./gameServer";
import {
  inMemoryPlayerAccountLedger,
  registerLocalLedgerPersistenceAdapter,
} from "./platformLedgerStore";
import {
  OWNER_ANALYTICS_COLLECTION,
  PLAYER_DAILY_CLAIMS_COLLECTION,
  PLAYER_STANDINGS_COLLECTION,
  ensureOwnerAnalyticsSchema,
  registerLocalPlatformDataFetchInterceptor,
} from "./platformSchemasAndProfiles";
import { flushPlayerStandingToPlatformDataAsync } from "./platformStandingCloudSync";
import {
  lastUnverifiedHydrationRetryMsByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import { hasReadyRecoveredStandingRead } from "./platformWalletReadCoordinator";
import {
  createControllableCloudMock,
  createDeferred,
  resetAllWalletTestProcessMemory,
} from "./walletTestCloudMock";
import { buildAppliedRoomSnapshotSignature } from "../../store/game/snapshotSignature";
import { attachActionGuardFromSnapshot } from "../../lib/randseed/actionGuardSnapshot";

describe("Wallet timeout recovery, late-result fencing, request deduplication, and init resilience", () => {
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

  it("deduplicates concurrent wallet reads for the same player into a single cloud GET", async () => {
    const pid = "player_dedup_1";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 42_000, revision: 7 } });
    let standingGets = 0;
    const gate = createDeferred();

    registerLocalPlatformDataFetchInterceptor(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const op = new URL(urlStr).pathname.replace(/^\/+/, "");
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (op === "get" && body.request?.collection === PLAYER_STANDINGS_COLLECTION) {
        standingGets += 1;
        await gate.promise;
      }
      return mock.interceptor(input, init);
    });

    const p1 = loadDurablePlayerWallet(pid, "m_dedup", 1500);
    const p2 = loadDurablePlayerWallet(pid, "m_dedup", 1500);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(standingGets, 1, "Concurrent reads for same player must share one GET");

    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "found");
    assert.equal(r2.status, "found");
    assert.equal(r1.walletCoins, 42_000);
    assert.equal(r2.walletCoins, 42_000);
    assert.equal(standingGets, 1);
  });

  it("recovers timed-out wallet reads in 0ms on the next tick without duplicate GETs, enabling sit and claim", async () => {
    const pid = "player_timeout_recover";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 18_500, revision: 9 } });
    let standingGets = 0;
    const gate = createDeferred();

    registerLocalPlatformDataFetchInterceptor(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const op = new URL(urlStr).pathname.replace(/^\/+/, "");
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (op === "get" && body.request?.collection === PLAYER_STANDINGS_COLLECTION) {
        standingGets += 1;
        await gate.promise;
      }
      return mock.interceptor(input, init);
    });

    // Call #1 times out after 200ms while GET is still pending
    const timedOutLoad = await loadDurablePlayerWallet(pid, "m_timeout", 200);
    assert.equal(timedOutLoad.status, "read_failed");
    assert.equal(standingGets, 1);

    // Simulate room state where player is unverified with a recent retry timestamp (within 1500ms cooldown)
    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_timeout",
      matchSeq: 1,
      players: [],
    });
    const unverifiedState = structuredClone(initRes.state);
    unverifiedState.players = [pid];
    unverifiedState.walletCoins[pid] = 0;
    unverifiedState.walletSyncStateByPlayer = { [pid]: "unverified" };
    unverifiedState.durableWalletLoadedByPlayer = { [pid]: false };
    lastUnverifiedHydrationRetryMsByPlayer.set(pid, Date.now());

    // Now the late GET finishes in the background
    gate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      hasReadyRecoveredStandingRead(pid),
      true,
      "Timed-out read completion must be cached for immediate 0ms recovery"
    );

    // Next tick recovers immediately even inside 1500ms cooldown, without issuing a 2nd GET!
    const recoveredTick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_760_000_001_000,
        inputs: [],
      },
      unverifiedState,
      [pid]
    );

    assert.equal(standingGets, 1, "Recovery must adopt the completed timed-out GET without a duplicate request");
    assert.equal(recoveredTick.state.walletSyncStateByPlayer?.[pid], "verified");
    assert.equal(recoveredTick.state.walletCoins[pid], 18_500);

    const view = (recoveredTick.playerViews as Record<string, any>)?.[pid];
    const snap = {
      roomId: "room_timeout",
      matchId: "m_timeout",
      matchSeq: 1,
      tick: 1,
      players: [pid],
      joinable: true,
      state: view,
    } as any;
    const guardedJoin = attachActionGuardFromSnapshot(
      { action: "join_seat", tableId: "table_1", seatIndex: 0 },
      snap,
      pid
    );
    const guardedClaim = attachActionGuardFromSnapshot(
      { action: "claim_refill", tableId: "table_1", claimDay: "2026-12-23" },
      snap,
      pid
    );
    assert.ok(guardedJoin.actionGuard, "Recovered tick view must emit fresh table deal guard");
    assert.ok(guardedClaim.actionGuard, "Recovered tick view must emit fresh claimRefill guard");

    const sitAndClaimTick = await royalBlackjackGameServer.tick(
      {
        tick: 2,
        elapsedSeconds: 2,
        serverTimeMs: 1_760_000_002_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_sit_after_timeout",
            data: guardedJoin as any,
          },
          {
            playerId: pid,
            actionId: "act_claim_after_timeout",
            data: guardedClaim as any,
          },
        ],
      },
      recoveredTick.state,
      [pid]
    );

    assert.equal(
      sitAndClaimTick.actionResults?.find((r) => r.actionId === "act_sit_after_timeout")?.status,
      "applied"
    );
    assert.equal(
      sitAndClaimTick.actionResults?.find((r) => r.actionId === "act_claim_after_timeout")?.status,
      "applied"
    );
    assert.equal(sitAndClaimTick.state.seats[0].playerId, pid);
    assert.equal(sitAndClaimTick.state.walletCoins[pid], 19_500);
  });

  it("fences late timed-out read completion so it never overwrites a newer local mutation", async () => {
    const pid = "player_late_fence";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 10_000, revision: 5 } });
    const gate = createDeferred();
    let gatedFirst = false;

    registerLocalPlatformDataFetchInterceptor(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const op = new URL(urlStr).pathname.replace(/^\/+/, "");
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (op === "get" && body.request?.collection === PLAYER_STANDINGS_COLLECTION && !gatedFirst) {
        gatedFirst = true;
        const captured = mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`);
        await gate.promise;
        return Response.json({
          success: true,
          data: captured
            ? { id: pid, revision: captured.revision, deleted: false, value: structuredClone(captured.value) }
            : null,
        });
      }
      return mock.interceptor(input, init);
    });

    // Timed-out read started at rev 5 (10,000)
    const first = await loadDurablePlayerWallet(pid, "m_fence", 200);
    assert.equal(first.status, "read_failed");

    // Newer write commits 14,000 @ rev 6
    const initStub = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_fence",
      matchSeq: 1,
      players: [],
    });
    const st = structuredClone(initStub.state);
    st.players = [pid];
    st.walletCoins[pid] = 14_000;
    st.balances[pid] = 14_000;
    st.walletSyncStateByPlayer = { [pid]: "verified" };
    st.lastPersistedWalletCoinsByPlayer = { [pid]: 10_000 };
    persistRoomWalletsToDurableStore(st, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 14_000);

    // Late rev-5 (10,000) response arrives now -> MUST be fenced and discarded
    gate.resolve();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(hasReadyRecoveredStandingRead(pid), false, "Stale late read must not be cached as recovered");
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 14_000, "Late read must never overwrite 14,000");
  });

  it("initializes wallet immediately as verified (1,000 coins) on first call when host returns GAME_DATA_DISABLED", async () => {
    const pid = "player_disabled_host";
    registerLocalPlatformDataFetchInterceptor(async () => {
      return Response.json(
        { success: false, code: "GAME_DATA_DISABLED", error: { code: "GAME_DATA_DISABLED" } },
        { status: 503 }
      );
    });

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_disabled_1",
      matchSeq: 1,
      players: [pid],
    });

    assert.equal(initRes.state.walletSyncStateByPlayer?.[pid], "verified");
    assert.equal(initRes.state.walletCoins[pid], 1000);

    const view = (initRes.playerViews as Record<string, any>)?.[pid];
    const snap = {
      roomId: "room_disabled",
      matchId: "m_disabled_1",
      matchSeq: 1,
      tick: 0,
      players: [pid],
      joinable: true,
      state: view,
    } as any;
    const guardedJoin = attachActionGuardFromSnapshot(
      { action: "join_seat", tableId: "table_1", seatIndex: 0 },
      snap,
      pid
    );
    const guardedClaim = attachActionGuardFromSnapshot(
      { action: "claim_refill", tableId: "table_1", claimDay: "2026-12-23" },
      snap,
      pid
    );
    assert.ok(guardedJoin.actionGuard, "GAME_DATA_DISABLED init must emit valid table deal guard immediately");
    assert.ok(guardedClaim.actionGuard, "GAME_DATA_DISABLED init must emit valid claimRefill guard immediately");

    const tickRes = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_760_000_002_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_join_disabled",
            data: guardedJoin as any,
          },
          {
            playerId: pid,
            actionId: "act_claim_disabled",
            data: guardedClaim as any,
          },
        ],
      },
      initRes.state,
      [pid]
    );

    assert.equal(
      tickRes.actionResults?.find((r) => r.actionId === "act_join_disabled")?.status,
      "applied"
    );
    assert.equal(
      tickRes.actionResults?.find((r) => r.actionId === "act_claim_disabled")?.status,
      "applied"
    );
    assert.equal(tickRes.state.walletCoins[pid], 2000);
  });

  it("isolates ownerAnalytics transport errors from blocking playerStandings wallet loads", async () => {
    const pid = "player_isolated_backoff";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 7777, revision: 3 } });

    registerLocalPlatformDataFetchInterceptor(async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const col = body.request?.collection;
      if (col === OWNER_ANALYTICS_COLLECTION || col === PLAYER_DAILY_CLAIMS_COLLECTION) {
        throw new TypeError("Simulated transport failure on non-wallet collection");
      }
      return mock.interceptor(input, init);
    });

    const analyticsOk = await ensureOwnerAnalyticsSchema();
    assert.equal(analyticsOk, false);

    const loaded = await loadDurablePlayerWallet(pid, "m_iso", 1200);
    assert.equal(loaded.status, "found");
    assert.equal(loaded.walletCoins, 7777);
  });

  it("recovers unverified wallet after rejecting a stale/null-guard claim_refill and updates snapshot signature", async () => {
    const pid = "player_post_guard_recover";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 9_500, revision: 4 } });
    mock.setFailAllGets(true);
    registerLocalPlatformDataFetchInterceptor(mock.interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_guard_recover",
      matchSeq: 1,
      players: [pid],
    });
    assert.equal(initRes.state.walletSyncStateByPlayer?.[pid], "unverified");

    // Cloud recovers; player submits claim_refill with missing guard while unverified
    mock.setFailAllGets(false);
    lastUnverifiedHydrationRetryMsByPlayer.delete(pid);

    const tickRes = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_760_000_005_000,
        inputs: [
          {
            playerId: pid,
            actionId: "act_claim_no_guard",
            data: { action: "claim_refill", tableId: "table_1", claimDay: "2026-12-23" } as any,
          },
        ],
      },
      initRes.state,
      [pid]
    );

    assert.equal(
      tickRes.actionResults?.find((r) => r.actionId === "act_claim_no_guard")?.code,
      "ACTION_PRECONDITION_FAILED"
    );
    assert.equal(
      tickRes.state.walletSyncStateByPlayer?.[pid],
      "verified",
      "Post-input recovery must hydrate wallet so next snapshot provides fresh guards"
    );
    assert.equal(tickRes.state.walletCoins[pid], 9_500);

    const recoveredView = (tickRes.playerViews as Record<string, any>)?.[pid];
    const freshClaimGuard = recoveredView?.self?.privateState?.actionGuards?.claimRefill;
    assert.ok(freshClaimGuard);

    const sigBefore = buildAppliedRoomSnapshotSignature({
      roomState: {
        matchId: "m_guard_recover",
        matchSeq: 1,
        _privateState: { walletSyncState: "unverified", walletBalance: 0, actionGuards: { claimRefill: null } },
      },
      viewRev: 1,
      rolloverPending: false,
      resolvedId: pid,
      confirmedOwner: false,
    });
    const sigAfter = buildAppliedRoomSnapshotSignature({
      roomState: {
        matchId: "m_guard_recover",
        matchSeq: 1,
        _privateState: {
          walletSyncState: "verified",
          walletBalance: 9_500,
          actionGuards: { claimRefill: freshClaimGuard },
        },
      },
      viewRev: 1,
      rolloverPending: false,
      resolvedId: pid,
      confirmedOwner: false,
    });
    assert.notEqual(sigBefore, sigAfter, "Snapshot signature must detect walletSyncState and claimRefill guard recovery");
  });
});
