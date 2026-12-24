import {
  PLAYER_STANDINGS_COLLECTION,
  confirmedCloudStandingByPlayer,
  countedStandingRoundIdsByPlayer,
  countedStandingTournamentKeysByPlayer,
  inMemoryPlayerAccountLedger,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  inMemoryPurchaseHistoryByPlayer,
  lastUnverifiedHydrationRetryMsByPlayer,
  pendingStandingDeltasByPlayer,
  registerLocalLedgerPersistenceAdapter,
  registerLocalPaymentsFetchInterceptor,
  registerLocalPlatformDataFetchInterceptor,
  resetAsyncHistoryRefreshManagerForTests,
  resetCareerHistoryLedgerForTests,
  resetDailyClaimLedgerStateForTests,
  resetPurchaseHistoryLedgerForTests,
  resetRoundHistoryLedgerForTests,
  resetStandingCloudSyncStateForTests,
  resetWalletReadCoordinatorForTests,
  setPersistedPrimaryRoundHistory,
  setPersistedRecentSettledRounds,
} from "../../build/game-quality-exports.mjs";

export function resetAllInMemoryLedgers() {
  inMemoryPlayerAccountLedger.clear();
  inMemoryPlayerCareerByPlayer.clear();
  inMemoryPlayerRoundHistoryByPlayer.clear();
  inMemoryPurchaseHistoryByPlayer.clear();
  confirmedCloudStandingByPlayer.clear();
  pendingStandingDeltasByPlayer.clear();
  countedStandingRoundIdsByPlayer.clear();
  countedStandingTournamentKeysByPlayer.clear();
  lastUnverifiedHydrationRetryMsByPlayer.clear();
  setPersistedPrimaryRoundHistory([]);
  setPersistedRecentSettledRounds([]);
  resetStandingCloudSyncStateForTests();
  resetDailyClaimLedgerStateForTests();
  resetCareerHistoryLedgerForTests();
  resetRoundHistoryLedgerForTests();
  resetPurchaseHistoryLedgerForTests();
  resetAsyncHistoryRefreshManagerForTests();
  resetWalletReadCoordinatorForTests();
}

export function clearTestInterceptors() {
  registerLocalPlatformDataFetchInterceptor(null);
  registerLocalPaymentsFetchInterceptor(null);
  registerLocalLedgerPersistenceAdapter(null);
}

/**
 * Offline stateful Platform Data double supporting revision conflicts (409),
 * simulated read/write failures, latency injection, and cursor pagination.
 */
export function createOfflinePlatformDouble(initialStandings = {}) {
  const records = new Map();
  let standingMutateCalls = 0;
  let readAvailable = true;
  let writeAvailable = true;
  let queryDelayMs = 0;
  let putDelayMs = 0;
  const pagedCollections = new Map();

  for (const [pid, cfg] of Object.entries(initialStandings)) {
    records.set(`${PLAYER_STANDINGS_COLLECTION}:${pid}`, {
      revision: cfg.revision ?? 5,
      deleted: false,
      value: {
        season: 1,
        walletCoins: cfg.walletCoins,
        handsPlayed: cfg.handsPlayed ?? 10,
        handsWon: cfg.handsWon ?? 5,
        blackjacks: cfg.blackjacks ?? 1,
        netProfit: cfg.netProfit ?? -60,
        updatedAtMs: 1_750_000_000_000,
      },
    });
  }

  const interceptor = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const operation = new URL(urlStr).pathname.replace(/^\/+/, "");
    const envelope = init?.body ? JSON.parse(String(init.body)) : {};
    const req = envelope.request || {};

    if (operation === "schema") {
      return Response.json({ success: true, data: { registered: true } });
    }
    if (operation === "get") {
      if (!readAvailable) {
        return Response.json(
          { success: false, error: { code: "STORAGE_UNAVAILABLE", message: "Offline read failure", retryable: true } },
          { status: 503 }
        );
      }
      const rec = records.get(`${req.collection}:${req.id}`);
      if (!rec) return Response.json({ success: true, data: null });
      return Response.json({
        success: true,
        data: {
          id: req.id,
          revision: rec.revision,
          deleted: rec.deleted,
          updatedAt: Date.now(),
          value: structuredClone(rec.value),
        },
      });
    }
    if (operation === "query") {
      if (queryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, queryDelayMs));
      }
      const allItems = pagedCollections.get(req.collection) || [];
      const limit = Math.max(1, Math.min(100, Number(req.limit) || 25));
      const offset = req.cursor ? Number(String(req.cursor).replace(/^off:/, "")) || 0 : 0;
      const slice = allItems.slice(offset, offset + limit);
      const nextCursor = offset + limit < allItems.length ? `off:${offset + limit}` : null;
      return Response.json({ success: true, data: { items: structuredClone(slice), nextCursor } });
    }
    if (operation === "mutate") {
      if (putDelayMs > 0) {
        await new Promise((r) => setTimeout(r, putDelayMs));
      }
      if (!writeAvailable) {
        return Response.json(
          { success: false, error: { code: "STORAGE_UNAVAILABLE", message: "Offline write failure", retryable: true } },
          { status: 503 }
        );
      }
      const muts = Array.isArray(req.mutations) ? req.mutations : [];
      const items = [];
      for (const m of muts) {
        const key = `${m.collection}:${m.id}`;
        const existing = records.get(key);
        const curRev = existing ? existing.revision : 0;
        const expectedRev = Number(m.expectedRevision ?? 0);
        if (expectedRev !== curRev) {
          return Response.json(
            {
              success: false,
              error: {
                code: "DATA_REVISION_CONFLICT",
                message: `Expected revision ${expectedRev}, found ${curRev}`,
                retryable: false,
              },
            },
            { status: 409 }
          );
        }
        const nextRev = curRev + 1;
        records.set(key, { revision: nextRev, deleted: m.op === "delete", value: structuredClone(m.value || {}) });
        if (m.collection === PLAYER_STANDINGS_COLLECTION) standingMutateCalls += 1;
        items.push({ collection: m.collection, id: m.id, revision: nextRev, deleted: m.op === "delete" });
      }
      return Response.json({ success: true, data: { idempotencyKey: req.idempotencyKey || "k", items } });
    }
    return Response.json({ success: true, data: null });
  };

  return {
    records,
    interceptor,
    setReadAvailable: (v) => { readAvailable = v; },
    setWriteAvailable: (v) => { writeAvailable = v; },
    setQueryDelayMs: (ms) => { queryDelayMs = ms; },
    setPutDelayMs: (ms) => { putDelayMs = ms; },
    setPagedCollection: (collection, items) => { pagedCollections.set(collection, items); },
    getStandingWallet: (pid) => Number(records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.value?.walletCoins ?? NaN),
    getStandingRevision: (pid) => Number(records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.revision ?? 0),
    bumpExternalStanding: (pid, walletCoins) => {
      const key = `${PLAYER_STANDINGS_COLLECTION}:${pid}`;
      const existing = records.get(key);
      if (!existing) return;
      existing.revision += 1;
      existing.value.walletCoins = walletCoins;
    },
    getStandingMutateCalls: () => standingMutateCalls,
  };
}
