import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { royalBlackjackGameServer } from "./gameServer";
import {
  inMemoryPlayerAccountLedger,
  registerLocalLedgerPersistenceAdapter,
} from "./platformLedgerStore";
import {
  flushCoinIssuanceDeltaToPlatformDataAsync,
  recordCoinIssuanceDelta,
} from "./platformCoinIssuanceLedger";
import {
  flushPlayerDailyClaimToPlatformDataAsync,
  getConfirmedClaimDayKey,
  queuePlayerDailyClaimFlush,
  readPlayerDailyClaimFromCloud,
} from "./platformDailyClaimLedger";
import {
  flushOwnerAnalyticsDeltaToPlatformDataAsync,
  recordOwnerAnalyticsDelta,
} from "./platformOwnerAnalytics";
import {
  COIN_ISSUANCE_COLLECTION,
  OWNER_ANALYTICS_COLLECTION,
  PLAYER_DAILY_CLAIMS_COLLECTION,
  PLAYER_STANDINGS_COLLECTION,
  registerLocalPlatformDataFetchInterceptor,
} from "./platformSchemasAndProfiles";
import {
  confirmedCloudStandingByPlayer,
  flushPlayerStandingToPlatformDataAsync,
  hasPendingStandingSync,
  mergePendingStandingDelta,
} from "./platformStandingCloudSync";
import {
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import {
  createControllableCloudMock,
  createDeferred,
  resetAllWalletTestProcessMemory,
} from "./walletTestCloudMock";

describe("Wallet concurrency, stale-read protection, and empty-delta deadlock fixes", () => {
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

  it("never falls back to old cloud balance while a wallet write is unfinished or re-queued", async () => {
    const pid = "player_unfinished_write";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 10_000, revision: 5 } });
    registerLocalPlatformDataFetchInterceptor(mock.interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_unfinished_1",
      matchSeq: 1,
      players: [pid],
    });
    assert.equal(initRes.state.walletCoins[pid], 10_000);

    // Block standing PUT so the write remains in-flight during a concurrent wallet load
    const putGate = createDeferred();
    let putStarted = false;
    mock.setPutGate(putGate, () => {
      putStarted = true;
    });

    const updatedState = structuredClone(initRes.state);
    updatedState.walletCoins[pid] = 15_000;
    updatedState.balances[pid] = 15_000;
    persistRoomWalletsToDurableStore(updatedState, [pid]);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(putStarted, true, "PUT should be actively in-flight");
    assert.equal(hasPendingStandingSync(pid), true);

    // Load durable wallet while PUT is still unfinished (budget expires before PUT resolves)
    // Must stay unverified (read_failed) and NEVER fall back to stale pre-write cloud balance (10,000)
    const loadedDuringWrite = await loadDurablePlayerWallet(pid, "m_unfinished_2", 220);
    assert.equal(loadedDuringWrite.status, "read_failed");
    assert.equal(loadedDuringWrite.found, false);
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 15_000);

    // Even if local ledger cache is cold while a write is pending, must stay unverified (never return 10,000)
    inMemoryPlayerAccountLedger.delete(pid);
    const loadedColdWithInFlight = await loadDurablePlayerWallet(pid, "m_unfinished_2", 220);
    assert.equal(loadedColdWithInFlight.status, "read_failed");
    assert.equal(loadedColdWithInFlight.found, false);

    // Release PUT, confirm cloud commits 15,000, then fresh authoritative read returns 15,000
    mock.setPutGate(null);
    putGate.resolve();
    await flushPlayerStandingToPlatformDataAsync(pid);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.value.walletCoins, 15_000);

    const loadedAfterAck = await loadDurablePlayerWallet(pid, "m_unfinished_2", 500);
    assert.equal(loadedAfterAck.status, "found");
    assert.equal(loadedAfterAck.walletCoins, 15_000);
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 15_000);
  });

  it("prevents a late out-of-order cloud read from overwriting a newer balance or claim day", async () => {
    const pid = "player_late_read";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 10_000, revision: 5 } });
    registerLocalPlatformDataFetchInterceptor(mock.interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "royal-blackjack",
      matchId: "m_late_1",
      matchSeq: 1,
      players: [pid],
    });
    assert.equal(initRes.state.walletCoins[pid], 10_000);

    // Gate the first read AFTER it captures the old cloud snapshot (10,000 @ rev 5)
    const slowReadGate = createDeferred();
    let getEntered = false;
    mock.setGetGate(slowReadGate, () => {
      getEntered = true;
    });

    const lateWalletReadPromise = loadDurablePlayerWallet(pid, "m_late_1", 1500);
    const lateClaimReadPromise = readPlayerDailyClaimFromCloud(pid, 1500);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(getEntered, true);

    // Disable gate for subsequent operations and commit a newer balance (13,000 @ rev 6) + daily claim
    mock.setGetGate(null);
    const mutatedState = structuredClone(initRes.state);
    mutatedState.walletCoins[pid] = 13_000;
    mutatedState.balances[pid] = 13_000;
    mutatedState.lastDailyClaimDayByPlayer![pid] = "2026-12-22";
    persistRoomWalletsToDurableStore(mutatedState, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    await flushPlayerDailyClaimToPlatformDataAsync(pid);

    assert.equal(mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.revision, 6);
    assert.equal(mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.value.walletCoins, 13_000);

    // Now release the stale, late read from rev 5 (10,000) and null daily claim
    slowReadGate.resolve();
    const lateResult = await lateWalletReadPromise;
    await lateClaimReadPromise;

    assert.equal(lateResult.status, "found");
    assert.equal(lateResult.walletCoins, 13_000, "Late read must return newest balance 13,000");
    assert.equal(inMemoryPlayerAccountLedger.get(pid)?.walletCoins, 13_000);
    assert.equal(confirmedCloudStandingByPlayer.get(pid)?.revision, 6);
    assert.equal(confirmedCloudStandingByPlayer.get(pid)?.value?.walletCoins, 13_000);
    assert.equal(getConfirmedClaimDayKey(pid), "2026-12-22", "Late null read must not wipe daily claim");
  });

  it("never deadlocks persistence flush tasks on empty deltas across standing, daily claim, and analytics", async () => {
    const pid = "player_empty_delta";
    const mock = createControllableCloudMock({ [pid]: { walletCoins: 10_000, revision: 5 } });
    registerLocalPlatformDataFetchInterceptor(mock.interceptor);

    // 1. Standing: net-zero merged delta (+500 then -500 => walletDelta === 0)
    mergePendingStandingDelta(pid, {
      walletDelta: 500,
      handsPlayedDelta: 0,
      handsWonDelta: 0,
      blackjacksDelta: 0,
      netProfitDelta: 0,
      isInitialCreate: false,
      baseCoinsIfCreate: 10_000,
      updatedAtMs: Date.now(),
    });
    mergePendingStandingDelta(pid, {
      walletDelta: -500,
      handsPlayedDelta: 0,
      handsWonDelta: 0,
      blackjacksDelta: 0,
      netProfitDelta: 0,
      isInitialCreate: false,
      baseCoinsIfCreate: 10_000,
      updatedAtMs: Date.now() + 1,
    });

    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(hasPendingStandingSync(pid), false, "Empty standing delta must not leave in-flight lock stuck");

    // Subsequent real standing delta must flush cleanly
    mergePendingStandingDelta(pid, {
      walletDelta: 250,
      handsPlayedDelta: 1,
      handsWonDelta: 1,
      blackjacksDelta: 0,
      netProfitDelta: 250,
      isInitialCreate: false,
      baseCoinsIfCreate: 10_000,
      updatedAtMs: Date.now() + 2,
    });
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(mock.records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.value.walletCoins, 10_250);

    // 2. Daily claim: empty flush followed by real daily claim flush
    await flushPlayerDailyClaimToPlatformDataAsync(pid);
    queuePlayerDailyClaimFlush(pid, "2026-12-22");
    await flushPlayerDailyClaimToPlatformDataAsync(pid);
    assert.equal(mock.records.get(`${PLAYER_DAILY_CLAIMS_COLLECTION}:${pid}`)?.value.claimDayNum, 20261222);

    // 3. Owner analytics + coin issuance: empty flush followed by real delta flush
    await flushOwnerAnalyticsDeltaToPlatformDataAsync();
    await flushCoinIssuanceDeltaToPlatformDataAsync();
    recordOwnerAnalyticsDelta(null, { visits: 1, refills: 1, tokensIssued: 1000, tokensClaimed: 1000 });
    recordCoinIssuanceDelta({ claimedCoins: 500, claimedEventsCount: 1 });
    await flushOwnerAnalyticsDeltaToPlatformDataAsync();
    await flushCoinIssuanceDeltaToPlatformDataAsync();
    assert.ok(mock.records.get(`${OWNER_ANALYTICS_COLLECTION}:global`), "Owner analytics must flush after empty call");
    assert.ok(mock.records.get(`${COIN_ISSUANCE_COLLECTION}:global`), "Coin issuance must flush after empty call");
  });
});
