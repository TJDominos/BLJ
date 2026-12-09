import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import type {
  ArchivedRoundPayload,
  OwnerAnalyticsSnapshot,
  RoomRoundSummary,
} from "./types";

export interface DurableAccountSnapshot {
  walletCoins: number;
  liquidWalletCoins: number;
  lastDailyClaimDay?: string;
  activeMatchId?: string;
  netProfit: number;
  handsPlayed: number;
  handsWon: number;
  blackjacks: number;
  revision: number;
  updatedAtMs: number;
}

export interface LocalLedgerSnapshotPayload {
  accounts: Record<string, DurableAccountSnapshot>;
  primaryRoundHistory: RoomRoundSummary[];
  recentSettledRounds: ArchivedRoundPayload[];
  ownerAnalytics: OwnerAnalyticsSnapshot;
}

/**
 * Optional persistence adapter hook ONLY used in Local Preview mode.
 * In RandSeed production containers (`build/room-server.mjs`), no adapter is registered (`null`),
 * guaranteeing zero local filesystem reads or non-platform fallbacks.
 */
export interface LocalLedgerPersistenceAdapter {
  load(): Partial<LocalLedgerSnapshotPayload> | null;
  save(payload: LocalLedgerSnapshotPayload): void;
}

let registeredLocalAdapter: LocalLedgerPersistenceAdapter | null = null;
let localAdapterHydrated = false;

export const inMemoryPlayerAccountLedger = new Map<string, DurableAccountSnapshot>();
export let persistedPrimaryRoundHistory: RoomRoundSummary[] = [];
export let persistedRecentSettledRounds: ArchivedRoundPayload[] = [];

export let cachedOwnerAnalytics: OwnerAnalyticsSnapshot = {
  totalUsersCount: 0,
  totalTokensIssued: 0,
  totalTokensClaimed: 0,
  totalTokensPurchased: 0,
  totalTokensPaidOut: 0,
  totalRefillsCount: 0,
  totalRoundsPlayed: 0,
  totalVisits: 0,
  totalTablesCreated: 0,
  updatedAtMs: 0,
  syncedAtMs: 0,
  source: "durable_ledger",
};

export function setPersistedPrimaryRoundHistory(next: RoomRoundSummary[]): void {
  persistedPrimaryRoundHistory = next;
}

export function setPersistedRecentSettledRounds(next: ArchivedRoundPayload[]): void {
  persistedRecentSettledRounds = next;
}

export function setCachedOwnerAnalytics(next: OwnerAnalyticsSnapshot): void {
  cachedOwnerAnalytics = next;
}

export function cleanPositiveInt(val: unknown): number {
  const n = Math.max(0, Math.round(Number(val) || 0));
  return Object.is(n, -0) ? 0 : n;
}

export function cleanSignedInt(val: unknown): number {
  const n = Math.round(Number(val) || 0);
  return Object.is(n, -0) ? 0 : n;
}

export function hasPersistenceAdapterRegistered(): boolean {
  return registeredLocalAdapter !== null;
}

export function registerLocalLedgerPersistenceAdapter(
  adapter: LocalLedgerPersistenceAdapter | null
): void {
  registeredLocalAdapter = adapter;
  localAdapterHydrated = false;
  ensureLocalAdapterHydrated();
}

export function ensureLocalAdapterHydrated(): void {
  if (localAdapterHydrated || !registeredLocalAdapter) return;
  localAdapterHydrated = true;
  try {
    const parsed = registeredLocalAdapter.load();
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.accounts && typeof parsed.accounts === "object") {
      for (const [pid, entry] of Object.entries(parsed.accounts)) {
        if (
          pid &&
          entry &&
          typeof entry === "object" &&
          typeof entry.walletCoins === "number"
        ) {
          inMemoryPlayerAccountLedger.set(pid, entry);
        }
      }
    }
    if (Array.isArray(parsed.primaryRoundHistory)) {
      persistedPrimaryRoundHistory = parsed.primaryRoundHistory.slice(0, 50);
    }
    if (Array.isArray(parsed.recentSettledRounds)) {
      persistedRecentSettledRounds = parsed.recentSettledRounds.slice(-100);
    }
    if (parsed.ownerAnalytics && typeof parsed.ownerAnalytics === "object") {
      const oa = parsed.ownerAnalytics;
      const hydratedIssued = Math.max(
        cleanPositiveInt(oa.totalTokensIssued),
        inMemoryPlayerAccountLedger.size * DEFAULT_GAME_COINS
      );
      const hydratedPurchased = cleanPositiveInt(oa.totalTokensPurchased);
      const hasExplicitClaimed =
        typeof oa.totalTokensClaimed === "number" && Number.isFinite(oa.totalTokensClaimed);
      const hydratedClaimed = hasExplicitClaimed
        ? cleanPositiveInt(oa.totalTokensClaimed)
        : Math.max(0, hydratedIssued - hydratedPurchased);
      cachedOwnerAnalytics = {
        totalUsersCount: Math.max(
          cleanPositiveInt(oa.totalUsersCount),
          inMemoryPlayerAccountLedger.size
        ),
        totalTokensIssued: Math.max(hydratedIssued, hydratedClaimed + hydratedPurchased),
        totalTokensClaimed: hydratedClaimed,
        totalTokensPurchased: hydratedPurchased,
        totalTokensPaidOut: cleanPositiveInt(oa.totalTokensPaidOut),
        totalRefillsCount: cleanPositiveInt(oa.totalRefillsCount),
        totalRoundsPlayed: cleanPositiveInt(oa.totalRoundsPlayed),
        totalVisits: cleanPositiveInt(oa.totalVisits),
        totalTablesCreated: cleanPositiveInt(oa.totalTablesCreated),
        updatedAtMs: cleanPositiveInt(oa.updatedAtMs),
        syncedAtMs: cleanPositiveInt(oa.syncedAtMs),
        source: oa.source === "platform_data" ? "platform_data" : "durable_ledger",
      };
    } else if (inMemoryPlayerAccountLedger.size > 0) {
      let sumHands = 0;
      for (const acc of inMemoryPlayerAccountLedger.values()) {
        sumHands += cleanPositiveInt(acc.handsPlayed);
      }
      const seededIssued = Math.max(
        cachedOwnerAnalytics.totalTokensIssued,
        inMemoryPlayerAccountLedger.size * DEFAULT_GAME_COINS
      );
      cachedOwnerAnalytics = {
        ...cachedOwnerAnalytics,
        totalUsersCount: Math.max(
          cachedOwnerAnalytics.totalUsersCount,
          inMemoryPlayerAccountLedger.size
        ),
        totalTokensIssued: seededIssued,
        totalTokensClaimed: Math.max(
          cachedOwnerAnalytics.totalTokensClaimed,
          Math.max(0, seededIssued - cachedOwnerAnalytics.totalTokensPurchased)
        ),
        totalRoundsPlayed: Math.max(cachedOwnerAnalytics.totalRoundsPlayed, sumHands),
        updatedAtMs: Date.now(),
      };
    }
  } catch {
    // Ignore optional local adapter read error
  }
}

export function notifyLocalAdapterSaved(): void {
  if (!registeredLocalAdapter) return;
  try {
    const accounts: Record<string, DurableAccountSnapshot> = {};
    for (const [pid, snap] of inMemoryPlayerAccountLedger.entries()) {
      accounts[pid] = snap;
    }
    registeredLocalAdapter.save({
      accounts,
      primaryRoundHistory: persistedPrimaryRoundHistory.slice(0, 50),
      recentSettledRounds: persistedRecentSettledRounds.slice(-100),
      ownerAnalytics: cachedOwnerAnalytics,
    });
  } catch {
    // Ignore optional local adapter write error
  }
}
