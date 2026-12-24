import {
  inMemoryPlayerAccountLedger,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  inMemoryPurchaseHistoryByPlayer,
  setPersistedPrimaryRoundHistory,
  setPersistedRecentSettledRounds,
} from "./platformLedgerStore";
import { resetCareerHistoryLedgerForTests } from "./platformCareerHistoryLedger";
import { resetCoinIssuanceLedgerStateForTests } from "./platformCoinIssuanceLedger";
import { resetDailyClaimLedgerStateForTests } from "./platformDailyClaimLedger";
import { resetOwnerAnalyticsStateForTests } from "./platformOwnerAnalytics";
import { resetPurchaseHistoryLedgerForTests } from "./platformPurchaseHistoryLedger";
import { resetRoundHistoryLedgerForTests } from "./platformRoundHistoryLedger";
import {
  PLAYER_DAILY_CLAIMS_COLLECTION,
  PLAYER_STANDINGS_COLLECTION,
} from "./platformSchemasAndProfiles";
import { resetStandingCloudSyncStateForTests } from "./platformStandingCloudSync";
import {
  countedStandingRoundIdsByPlayer,
  countedStandingTournamentKeysByPlayer,
  lastUnverifiedHydrationRetryMsByPlayer,
} from "./platformWalletLedger";
import { resetWalletReadCoordinatorForTests } from "./platformWalletReadCoordinator";

export interface CloudRecord {
  revision: number;
  deleted: boolean;
  value: Record<string, unknown>;
}

export function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function createControllableCloudMock(
  initialStandings: Record<string, { walletCoins: number; revision?: number }>
) {
  const records = new Map<string, CloudRecord>();
  let failAllGets = false;
  let failAllPuts = false;
  let putGate: ReturnType<typeof createDeferred> | null = null;
  let getGate: ReturnType<typeof createDeferred> | null = null;
  let onGetStarted: (() => void) | null = null;
  let onPutStarted: (() => void) | null = null;

  for (const [pid, cfg] of Object.entries(initialStandings)) {
    records.set(`${PLAYER_STANDINGS_COLLECTION}:${pid}`, {
      revision: cfg.revision ?? 5,
      deleted: false,
      value: {
        season: 1,
        walletCoins: cfg.walletCoins,
        handsPlayed: 4,
        handsWon: 2,
        blackjacks: 0,
        netProfit: 0,
        updatedAtMs: 1_750_000_000_000,
      },
    });
  }

  const interceptor = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const operation = new URL(urlStr).pathname.replace(/^\/+/, "");
    const envelope = init?.body ? (JSON.parse(String(init.body)) as { request?: Record<string, any> }) : {};
    const req = envelope.request || {};

    if (operation === "schema") {
      if (failAllGets && failAllPuts) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE", retryable: true } }, { status: 503 });
      }
      return Response.json({ success: true, data: { registered: true } });
    }
    if (operation === "get") {
      if (failAllGets) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE", retryable: true } }, { status: 503 });
      }
      const key = `${req.collection}:${req.id}`;
      // Capture snapshot BEFORE waiting on getGate to accurately simulate an in-flight stale read
      const captured = records.get(key) ? structuredClone(records.get(key)!) : null;
      if (getGate && (req.collection === PLAYER_STANDINGS_COLLECTION || req.collection === PLAYER_DAILY_CLAIMS_COLLECTION)) {
        const gate = getGate;
        onGetStarted?.();
        await gate.promise;
      }
      if (!captured) return Response.json({ success: true, data: null });
      return Response.json({
        success: true,
        data: {
          id: req.id,
          revision: captured.revision,
          deleted: captured.deleted,
          updatedAt: Date.now(),
          value: captured.value,
        },
      });
    }
    if (operation === "query") {
      return Response.json({ success: true, data: { items: [], nextCursor: null } });
    }
    if (operation === "mutate") {
      const muts = Array.isArray(req.mutations) ? req.mutations : [];
      if (putGate && muts.some((m: any) => m.collection === PLAYER_STANDINGS_COLLECTION)) {
        const gate = putGate;
        onPutStarted?.();
        await gate.promise;
      }
      if (failAllPuts) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE", retryable: false } }, { status: 503 });
      }
      const items = [];
      for (const m of muts) {
        const key = `${m.collection}:${m.id}`;
        const existing = records.get(key);
        const curRev = existing ? existing.revision : 0;
        const expectedRev = Number(m.expectedRevision ?? 0);
        if (expectedRev !== curRev) {
          return Response.json(
            { success: false, error: { code: "DATA_REVISION_CONFLICT", retryable: false } },
            { status: 409 }
          );
        }
        const nextRev = curRev + 1;
        records.set(key, {
          revision: nextRev,
          deleted: m.op === "delete",
          value: structuredClone(m.value || {}),
        });
        items.push({ collection: m.collection, id: m.id, revision: nextRev, deleted: m.op === "delete" });
      }
      return Response.json({ success: true, data: { idempotencyKey: req.idempotencyKey || "k", items } });
    }
    return Response.json({ success: true, data: null });
  }) as typeof fetch;

  return {
    records,
    interceptor,
    setFailAllGets: (v: boolean) => { failAllGets = v; },
    setFailAllPuts: (v: boolean) => { failAllPuts = v; },
    setPutGate: (g: ReturnType<typeof createDeferred> | null, onStart?: () => void) => {
      putGate = g;
      onPutStarted = onStart ?? null;
    },
    setGetGate: (g: ReturnType<typeof createDeferred> | null, onStart?: () => void) => {
      getGate = g;
      onGetStarted = onStart ?? null;
    },
  };
}

export function resetAllWalletTestProcessMemory(): void {
  inMemoryPlayerAccountLedger.clear();
  inMemoryPlayerCareerByPlayer.clear();
  inMemoryPlayerRoundHistoryByPlayer.clear();
  inMemoryPurchaseHistoryByPlayer.clear();
  countedStandingRoundIdsByPlayer.clear();
  countedStandingTournamentKeysByPlayer.clear();
  lastUnverifiedHydrationRetryMsByPlayer.clear();
  setPersistedPrimaryRoundHistory([]);
  setPersistedRecentSettledRounds([]);
  resetStandingCloudSyncStateForTests();
  resetWalletReadCoordinatorForTests();
  resetDailyClaimLedgerStateForTests();
  resetCareerHistoryLedgerForTests();
  resetRoundHistoryLedgerForTests();
  resetPurchaseHistoryLedgerForTests();
  resetOwnerAnalyticsStateForTests();
  resetCoinIssuanceLedgerStateForTests();
}
