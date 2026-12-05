import { PlatformDataError } from "../serverSdk/index";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import type {
  OwnerAnalyticsLedger,
  OwnerAnalyticsSnapshot,
  RoyalBlackjackRoomState,
} from "./types";
import {
  OWNER_ANALYTICS_COLLECTION,
  OWNER_ANALYTICS_GLOBAL_ID,
  PLATFORM_READ_TIMEOUT,
  PLAYER_STANDINGS_COLLECTION,
  ensureBlackjackGameDataSchema,
  ensureOwnerAnalyticsSchema,
  isGameDataDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import {
  cachedOwnerAnalytics,
  cleanPositiveInt,
  ensureLocalAdapterHydrated,
  inMemoryPlayerAccountLedger,
  notifyLocalAdapterSaved,
  setCachedOwnerAnalytics,
} from "./platformLedgerStore";

export interface OwnerAnalyticsDelta {
  users?: number;
  tokensIssued?: number;
  tokensPaidOut?: number;
  refills?: number;
  rounds?: number;
  visits?: number;
  tablesCreated?: number;
}

let cachedOwnerAnalyticsRevision = 0;
let pendingOwnerAnalyticsDelta: Required<OwnerAnalyticsDelta> = {
  users: 0,
  tokensIssued: 0,
  tokensPaidOut: 0,
  refills: 0,
  rounds: 0,
  visits: 0,
  tablesCreated: 0,
};
let ownerAnalyticsFlushInFlight: Promise<void> | null = null;
let ownerAnalyticsLastHydratedAtMs = 0;

function hasPendingOwnerAnalyticsDelta(): boolean {
  return (
    pendingOwnerAnalyticsDelta.users > 0 ||
    pendingOwnerAnalyticsDelta.tokensIssued > 0 ||
    pendingOwnerAnalyticsDelta.tokensPaidOut > 0 ||
    pendingOwnerAnalyticsDelta.refills > 0 ||
    pendingOwnerAnalyticsDelta.rounds > 0 ||
    pendingOwnerAnalyticsDelta.visits > 0 ||
    pendingOwnerAnalyticsDelta.tablesCreated > 0
  );
}

export async function flushOwnerAnalyticsDeltaToPlatformDataAsync(): Promise<void> {
  if (isGameDataDisabled() || !hasPendingOwnerAnalyticsDelta()) return;
  if (ownerAnalyticsFlushInFlight) return ownerAnalyticsFlushInFlight;

  ownerAnalyticsFlushInFlight = (async () => {
    let flushedOk = false;
    const batch: Required<OwnerAnalyticsDelta> = { ...pendingOwnerAnalyticsDelta };
    pendingOwnerAnalyticsDelta = {
      users: 0,
      tokensIssued: 0,
      tokensPaidOut: 0,
      refills: 0,
      rounds: 0,
      visits: 0,
      tablesCreated: 0,
    };

    try {
      const schemaOk = await Promise.race<boolean>([
        ensureOwnerAnalyticsSchema(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 900)),
      ]);
      if (!schemaOk) {
        pendingOwnerAnalyticsDelta.users += batch.users;
        pendingOwnerAnalyticsDelta.tokensIssued += batch.tokensIssued;
        pendingOwnerAnalyticsDelta.tokensPaidOut += batch.tokensPaidOut;
        pendingOwnerAnalyticsDelta.refills += batch.refills;
        pendingOwnerAnalyticsDelta.rounds += batch.rounds;
        pendingOwnerAnalyticsDelta.visits += batch.visits;
        pendingOwnerAnalyticsDelta.tablesCreated += batch.tablesCreated;
        return;
      }

      const now = Date.now();
      const baseIdem = `oa_${now}_${Math.random().toString(36).slice(2, 7)}`.replace(
        /[^A-Za-z0-9._:-]/g,
        "_"
      );

      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await readWithTimeout(
          randseedPlatformClient.data.get<OwnerAnalyticsLedger>(
            OWNER_ANALYTICS_COLLECTION,
            OWNER_ANALYTICS_GLOBAL_ID
          ),
          1500
        );
        if (remote === PLATFORM_READ_TIMEOUT) {
          throw new Error("OWNER_ANALYTICS_READ_TIMEOUT");
        }

        const remoteVal = remote && !remote.deleted && remote.value ? remote.value : null;
        const expectedRevision = typeof remote?.revision === "number" ? remote.revision : 0;

        const baseUsers = remoteVal
          ? cleanPositiveInt(remoteVal.totalUsersCount)
          : Math.max(0, cachedOwnerAnalytics.totalUsersCount - batch.users);
        const baseIssued = remoteVal
          ? cleanPositiveInt(remoteVal.totalTokensIssued)
          : Math.max(0, cachedOwnerAnalytics.totalTokensIssued - batch.tokensIssued);
        const basePaidOut = remoteVal
          ? cleanPositiveInt(remoteVal.totalTokensPaidOut)
          : Math.max(0, cachedOwnerAnalytics.totalTokensPaidOut - batch.tokensPaidOut);
        const baseRefills = remoteVal
          ? cleanPositiveInt(remoteVal.totalRefillsCount)
          : Math.max(0, cachedOwnerAnalytics.totalRefillsCount - batch.refills);
        const baseRounds = remoteVal
          ? cleanPositiveInt(remoteVal.totalRoundsPlayed)
          : Math.max(0, cachedOwnerAnalytics.totalRoundsPlayed - batch.rounds);
        const baseVisits = remoteVal
          ? cleanPositiveInt(remoteVal.totalVisits)
          : Math.max(0, cachedOwnerAnalytics.totalVisits - batch.visits);
        const baseTablesCreated = remoteVal
          ? cleanPositiveInt(remoteVal.totalTablesCreated)
          : Math.max(0, cachedOwnerAnalytics.totalTablesCreated - batch.tablesCreated);

        const nextLedger: OwnerAnalyticsLedger = {
          totalUsersCount: baseUsers + batch.users,
          totalTokensIssued: baseIssued + batch.tokensIssued,
          totalTokensPaidOut: basePaidOut + batch.tokensPaidOut,
          totalRefillsCount: baseRefills + batch.refills,
          totalRoundsPlayed: baseRounds + batch.rounds,
          totalVisits: baseVisits + batch.visits,
          totalTablesCreated: baseTablesCreated + batch.tablesCreated,
          updatedAtMs: Date.now(),
        };

        try {
          const receipt = await randseedPlatformClient.data.put<OwnerAnalyticsLedger>({
            idempotencyKey: attempt === 0 ? baseIdem : `${baseIdem}_r${attempt}`,
            collection: OWNER_ANALYTICS_COLLECTION,
            id: OWNER_ANALYTICS_GLOBAL_ID,
            expectedRevision,
            value: nextLedger,
          });
          const newRev = receipt?.items?.[0]?.revision;
          if (typeof newRev === "number") {
            cachedOwnerAnalyticsRevision = newRev;
          }
          setCachedOwnerAnalytics({
            totalUsersCount: nextLedger.totalUsersCount + pendingOwnerAnalyticsDelta.users,
            totalTokensIssued: nextLedger.totalTokensIssued + pendingOwnerAnalyticsDelta.tokensIssued,
            totalTokensPaidOut: nextLedger.totalTokensPaidOut + pendingOwnerAnalyticsDelta.tokensPaidOut,
            totalRefillsCount: nextLedger.totalRefillsCount + pendingOwnerAnalyticsDelta.refills,
            totalRoundsPlayed: nextLedger.totalRoundsPlayed + pendingOwnerAnalyticsDelta.rounds,
            totalVisits: nextLedger.totalVisits + pendingOwnerAnalyticsDelta.visits,
            totalTablesCreated: nextLedger.totalTablesCreated + pendingOwnerAnalyticsDelta.tablesCreated,
            updatedAtMs: nextLedger.updatedAtMs,
            syncedAtMs: Date.now(),
            source: "platform_data",
          });
          notifyLocalAdapterSaved();
          flushedOk = true;
          return;
        } catch (putErr) {
          if (putErr instanceof PlatformDataError && putErr.status === 409) {
            continue;
          }
          throw putErr;
        }
      }
    } catch {
      pendingOwnerAnalyticsDelta.users += batch.users;
      pendingOwnerAnalyticsDelta.tokensIssued += batch.tokensIssued;
      pendingOwnerAnalyticsDelta.tokensPaidOut += batch.tokensPaidOut;
      pendingOwnerAnalyticsDelta.refills += batch.refills;
      pendingOwnerAnalyticsDelta.rounds += batch.rounds;
      pendingOwnerAnalyticsDelta.visits += batch.visits;
      pendingOwnerAnalyticsDelta.tablesCreated += batch.tablesCreated;
    } finally {
      ownerAnalyticsFlushInFlight = null;
      if (flushedOk && !isGameDataDisabled() && hasPendingOwnerAnalyticsDelta()) {
        const timer = setTimeout(() => {
          void flushOwnerAnalyticsDeltaToPlatformDataAsync();
        }, 400);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  return ownerAnalyticsFlushInFlight;
}

export function recordOwnerAnalyticsDelta(
  state: RoyalBlackjackRoomState | null,
  delta: OwnerAnalyticsDelta
): void {
  ensureLocalAdapterHydrated();
  const dUsers = cleanPositiveInt(delta.users);
  const dIssued = cleanPositiveInt(delta.tokensIssued);
  const dPaidOut = cleanPositiveInt(delta.tokensPaidOut);
  const dRefills = cleanPositiveInt(delta.refills);
  const dRounds = cleanPositiveInt(delta.rounds);
  const dVisits = cleanPositiveInt(delta.visits);
  const dTables = cleanPositiveInt(delta.tablesCreated);

  if (!dUsers && !dIssued && !dPaidOut && !dRefills && !dRounds && !dVisits && !dTables) {
    return;
  }

  pendingOwnerAnalyticsDelta.users += dUsers;
  pendingOwnerAnalyticsDelta.tokensIssued += dIssued;
  pendingOwnerAnalyticsDelta.tokensPaidOut += dPaidOut;
  pendingOwnerAnalyticsDelta.refills += dRefills;
  pendingOwnerAnalyticsDelta.rounds += dRounds;
  pendingOwnerAnalyticsDelta.visits += dVisits;
  pendingOwnerAnalyticsDelta.tablesCreated += dTables;

  const now = Date.now();
  setCachedOwnerAnalytics({
    totalUsersCount: Math.max(
      cachedOwnerAnalytics.totalUsersCount + dUsers,
      inMemoryPlayerAccountLedger.size
    ),
    totalTokensIssued: cachedOwnerAnalytics.totalTokensIssued + dIssued,
    totalTokensPaidOut: cachedOwnerAnalytics.totalTokensPaidOut + dPaidOut,
    totalRefillsCount: cachedOwnerAnalytics.totalRefillsCount + dRefills,
    totalRoundsPlayed: cachedOwnerAnalytics.totalRoundsPlayed + dRounds,
    totalVisits: cachedOwnerAnalytics.totalVisits + dVisits,
    totalTablesCreated: cachedOwnerAnalytics.totalTablesCreated + dTables,
    updatedAtMs: now,
    syncedAtMs: cachedOwnerAnalytics.syncedAtMs || now,
    source: cachedOwnerAnalytics.source,
  });

  if (state) {
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
  }
  notifyLocalAdapterSaved();
  void flushOwnerAnalyticsDeltaToPlatformDataAsync();
}

export async function hydrateOwnerAnalyticsFromPlatform(
  state?: RoyalBlackjackRoomState | null,
  forceRefresh = false
): Promise<OwnerAnalyticsSnapshot> {
  ensureLocalAdapterHydrated();
  const now = Date.now();
  if (
    !forceRefresh &&
    now - ownerAnalyticsLastHydratedAtMs < 10_000 &&
    cachedOwnerAnalytics.syncedAtMs > 0
  ) {
    if (state) {
      state.ownerAnalytics = { ...cachedOwnerAnalytics };
    }
    return { ...cachedOwnerAnalytics };
  }
  ownerAnalyticsLastHydratedAtMs = now;

  if (hasPendingOwnerAnalyticsDelta()) {
    await Promise.race([
      flushOwnerAnalyticsDeltaToPlatformDataAsync(),
      new Promise<void>((resolve) => setTimeout(resolve, 600)),
    ]);
  }

  if (!isGameDataDisabled()) {
    try {
      const [ownerSchemaOk, standingsSchemaOk] = await Promise.race<[boolean, boolean]>([
        Promise.all([ensureOwnerAnalyticsSchema(), ensureBlackjackGameDataSchema()]),
        new Promise<[boolean, boolean]>((resolve) => setTimeout(() => resolve([false, false]), 800)),
      ]);

      const [remoteLedgerRec, standingsCountAgg, standingsHandsAgg] = await Promise.race([
        Promise.all([
          ownerSchemaOk
            ? randseedPlatformClient.data
                .get<OwnerAnalyticsLedger>(OWNER_ANALYTICS_COLLECTION, OWNER_ANALYTICS_GLOBAL_ID)
                .catch(() => null)
            : Promise.resolve(null),
          standingsSchemaOk
            ? randseedPlatformClient.data
                .aggregate({
                  collection: PLAYER_STANDINGS_COLLECTION,
                  metric: { op: "count" },
                  scanLimit: 1000,
                })
                .catch(() => null)
            : Promise.resolve(null),
          standingsSchemaOk
            ? randseedPlatformClient.data
                .aggregate({
                  collection: PLAYER_STANDINGS_COLLECTION,
                  metric: { op: "sum", field: "handsPlayed" },
                  scanLimit: 1000,
                })
                .catch(() => null)
            : Promise.resolve(null),
        ]),
        new Promise<[null, null, null]>((resolve) => setTimeout(() => resolve([null, null, null]), 900)),
      ]);

      if (ownerSchemaOk || standingsSchemaOk) {
        const remoteVal =
          remoteLedgerRec && !remoteLedgerRec.deleted && remoteLedgerRec.value
            ? remoteLedgerRec.value
            : null;
        if (typeof remoteLedgerRec?.revision === "number") {
          cachedOwnerAnalyticsRevision = remoteLedgerRec.revision;
        }
        const standingsCount = cleanPositiveInt(standingsCountAgg?.value);
        const standingsHands = cleanPositiveInt(standingsHandsAgg?.value);

        const mergedUsers = Math.max(
          cleanPositiveInt(remoteVal?.totalUsersCount),
          standingsCount,
          inMemoryPlayerAccountLedger.size,
          cachedOwnerAnalytics.totalUsersCount
        );
        const mergedIssued = Math.max(
          cleanPositiveInt(remoteVal?.totalTokensIssued),
          mergedUsers * DEFAULT_GAME_COINS,
          cachedOwnerAnalytics.totalTokensIssued
        );
        const mergedPaidOut = Math.max(
          cleanPositiveInt(remoteVal?.totalTokensPaidOut),
          cachedOwnerAnalytics.totalTokensPaidOut
        );
        const mergedRefills = Math.max(
          cleanPositiveInt(remoteVal?.totalRefillsCount),
          cachedOwnerAnalytics.totalRefillsCount
        );
        const mergedRounds = Math.max(
          cleanPositiveInt(remoteVal?.totalRoundsPlayed),
          standingsHands,
          cachedOwnerAnalytics.totalRoundsPlayed
        );
        const mergedVisits = Math.max(
          cleanPositiveInt(remoteVal?.totalVisits),
          cachedOwnerAnalytics.totalVisits
        );
        const mergedTables = Math.max(
          cleanPositiveInt(remoteVal?.totalTablesCreated),
          cachedOwnerAnalytics.totalTablesCreated
        );

        if (ownerSchemaOk && !remoteVal && (mergedUsers > 0 || mergedRounds > 0)) {
          const seedDoc: OwnerAnalyticsLedger = {
            totalUsersCount: mergedUsers,
            totalTokensIssued: mergedIssued,
            totalTokensPaidOut: mergedPaidOut,
            totalRefillsCount: mergedRefills,
            totalRoundsPlayed: mergedRounds,
            totalVisits: mergedVisits,
            totalTablesCreated: mergedTables,
            updatedAtMs: Date.now(),
          };
          void randseedPlatformClient.data
            .put<OwnerAnalyticsLedger>({
              idempotencyKey: `oa_seed_${Date.now()}`,
              collection: OWNER_ANALYTICS_COLLECTION,
              id: OWNER_ANALYTICS_GLOBAL_ID,
              expectedRevision: cachedOwnerAnalyticsRevision || 0,
              value: seedDoc,
            })
            .catch(() => {});
        }

        setCachedOwnerAnalytics({
          totalUsersCount: mergedUsers + pendingOwnerAnalyticsDelta.users,
          totalTokensIssued: mergedIssued + pendingOwnerAnalyticsDelta.tokensIssued,
          totalTokensPaidOut: mergedPaidOut + pendingOwnerAnalyticsDelta.tokensPaidOut,
          totalRefillsCount: mergedRefills + pendingOwnerAnalyticsDelta.refills,
          totalRoundsPlayed: mergedRounds + pendingOwnerAnalyticsDelta.rounds,
          totalVisits: mergedVisits + pendingOwnerAnalyticsDelta.visits,
          totalTablesCreated: mergedTables + pendingOwnerAnalyticsDelta.tablesCreated,
          updatedAtMs: Math.max(
            cleanPositiveInt(remoteVal?.updatedAtMs),
            cachedOwnerAnalytics.updatedAtMs,
            now
          ),
          syncedAtMs: Date.now(),
          source: "platform_data",
        });
        notifyLocalAdapterSaved();
      }
    } catch {
      // Keep durable ledger snapshot on transient errors
    }
  }

  if (state) {
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
  }
  return { ...cachedOwnerAnalytics };
}

export async function getDurableOwnerAnalyticsSnapshot(): Promise<OwnerAnalyticsSnapshot> {
  return hydrateOwnerAnalyticsFromPlatform(null, true);
}
