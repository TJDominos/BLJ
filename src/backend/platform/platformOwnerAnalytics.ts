import { PlatformDataError } from "@randseed/server-sdk";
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
import {
  getPendingCoinIssuanceDelta,
  hydrateCoinIssuanceFromPlatform,
  recordCoinIssuanceDelta,
  resetCoinIssuanceLedgerStateForTests,
} from "./platformCoinIssuanceLedger";

export interface OwnerAnalyticsDelta {
  users?: number;
  tokensIssued?: number;
  tokensClaimed?: number;
  tokensPurchased?: number;
  tokensPaidOut?: number;
  refills?: number;
  rounds?: number;
  visits?: number;
  tablesCreated?: number;
}

interface OwnerAnalyticsCoreDelta {
  users: number;
  tokensIssued: number;
  tokensPaidOut: number;
  refills: number;
  rounds: number;
  visits: number;
  tablesCreated: number;
}

const zeroCoreDelta = (): OwnerAnalyticsCoreDelta => ({
  users: 0,
  tokensIssued: 0,
  tokensPaidOut: 0,
  refills: 0,
  rounds: 0,
  visits: 0,
  tablesCreated: 0,
});

const addCoreDelta = (target: OwnerAnalyticsCoreDelta, src: OwnerAnalyticsCoreDelta): void => {
  target.users += src.users;
  target.tokensIssued += src.tokensIssued;
  target.tokensPaidOut += src.tokensPaidOut;
  target.refills += src.refills;
  target.rounds += src.rounds;
  target.visits += src.visits;
  target.tablesCreated += src.tablesCreated;
};

let cachedOwnerAnalyticsRevision = 0;
let pendingOwnerAnalyticsDelta: OwnerAnalyticsCoreDelta = zeroCoreDelta();
let ownerAnalyticsFlushInFlight: Promise<void> | null = null;
let ownerAnalyticsLastHydratedAtMs = 0;

function hasPendingOwnerAnalyticsDelta(): boolean {
  const p = pendingOwnerAnalyticsDelta;
  return (
    p.users > 0 ||
    p.tokensIssued > 0 ||
    p.tokensPaidOut > 0 ||
    p.refills > 0 ||
    p.rounds > 0 ||
    p.visits > 0 ||
    p.tablesCreated > 0
  );
}

export function resetOwnerAnalyticsStateForTests(): void {
  cachedOwnerAnalyticsRevision = 0;
  ownerAnalyticsFlushInFlight = null;
  ownerAnalyticsLastHydratedAtMs = 0;
  pendingOwnerAnalyticsDelta = zeroCoreDelta();
  resetCoinIssuanceLedgerStateForTests();
  setCachedOwnerAnalytics({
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
  });
}

function resolveBaseCount(
  remoteVal: number | undefined,
  cachedVal: number,
  batchVal: number,
  pendingVal: number
): number {
  return remoteVal !== undefined
    ? cleanPositiveInt(remoteVal)
    : Math.max(0, cachedVal - batchVal - pendingVal);
}

export async function flushOwnerAnalyticsDeltaToPlatformDataAsync(): Promise<void> {
  if (isGameDataDisabled() || !hasPendingOwnerAnalyticsDelta()) return;
  if (ownerAnalyticsFlushInFlight) return ownerAnalyticsFlushInFlight;

  let finishedSync = false;
  let activeRun: Promise<void> | null = null;
  const run = (async () => {
    let flushedOk = false;
    let batch: OwnerAnalyticsCoreDelta | null = null;
    try {
      if (!hasPendingOwnerAnalyticsDelta()) {
        flushedOk = true;
        return;
      }
      batch = { ...pendingOwnerAnalyticsDelta };
      pendingOwnerAnalyticsDelta = zeroCoreDelta();

      const schemaOk = await Promise.race<boolean>([
        ensureOwnerAnalyticsSchema(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 900)),
      ]);
      if (!schemaOk) {
        addCoreDelta(pendingOwnerAnalyticsDelta, batch);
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

        const rv = remote && !remote.deleted && remote.value ? remote.value : null;
        const expectedRevision = typeof remote?.revision === "number" ? remote.revision : 0;
        const c = cachedOwnerAnalytics;
        const p = pendingOwnerAnalyticsDelta;

        const nextLedger: OwnerAnalyticsLedger = {
          totalUsersCount: resolveBaseCount(rv?.totalUsersCount, c.totalUsersCount, batch.users, p.users) + batch.users,
          totalTokensIssued: resolveBaseCount(rv?.totalTokensIssued, c.totalTokensIssued, batch.tokensIssued, p.tokensIssued) + batch.tokensIssued,
          totalTokensPaidOut: resolveBaseCount(rv?.totalTokensPaidOut, c.totalTokensPaidOut, batch.tokensPaidOut, p.tokensPaidOut) + batch.tokensPaidOut,
          totalRefillsCount: resolveBaseCount(rv?.totalRefillsCount, c.totalRefillsCount, batch.refills, p.refills) + batch.refills,
          totalRoundsPlayed: resolveBaseCount(rv?.totalRoundsPlayed, c.totalRoundsPlayed, batch.rounds, p.rounds) + batch.rounds,
          totalVisits: resolveBaseCount(rv?.totalVisits, c.totalVisits, batch.visits, p.visits) + batch.visits,
          totalTablesCreated: resolveBaseCount(rv?.totalTablesCreated, c.totalTablesCreated, batch.tablesCreated, p.tablesCreated) + batch.tablesCreated,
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
          if (typeof newRev === "number") cachedOwnerAnalyticsRevision = newRev;

          const syncedClaimed = cachedOwnerAnalytics.totalTokensClaimed;
          const syncedPurchased = cachedOwnerAnalytics.totalTokensPurchased;
          setCachedOwnerAnalytics({
            totalUsersCount: nextLedger.totalUsersCount + pendingOwnerAnalyticsDelta.users,
            totalTokensIssued: Math.max(
              nextLedger.totalTokensIssued + pendingOwnerAnalyticsDelta.tokensIssued,
              syncedClaimed + syncedPurchased
            ),
            totalTokensClaimed: syncedClaimed,
            totalTokensPurchased: syncedPurchased,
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
          if (putErr instanceof PlatformDataError && putErr.status === 409) continue;
          throw putErr;
        }
      }
      addCoreDelta(pendingOwnerAnalyticsDelta, batch);
    } catch {
      if (batch) addCoreDelta(pendingOwnerAnalyticsDelta, batch);
    } finally {
      finishedSync = true;
      if (activeRun && ownerAnalyticsFlushInFlight === activeRun) {
        ownerAnalyticsFlushInFlight = null;
      }
      if (flushedOk && !isGameDataDisabled() && hasPendingOwnerAnalyticsDelta()) {
        const timer = setTimeout(() => {
          void flushOwnerAnalyticsDeltaToPlatformDataAsync();
        }, 400);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  activeRun = run;
  if (!finishedSync) {
    ownerAnalyticsFlushInFlight = run;
  }
  return run;
}

export function recordOwnerAnalyticsDelta(
  state: RoyalBlackjackRoomState | null,
  delta: OwnerAnalyticsDelta
): void {
  ensureLocalAdapterHydrated();
  const dUsers = cleanPositiveInt(delta.users);
  const dClaimed = cleanPositiveInt(delta.tokensClaimed);
  const dPurchased = cleanPositiveInt(delta.tokensPurchased);
  const dIssued = Math.max(cleanPositiveInt(delta.tokensIssued), dClaimed + dPurchased);
  const dPaidOut = cleanPositiveInt(delta.tokensPaidOut);
  const dRefills = cleanPositiveInt(delta.refills);
  const dRounds = cleanPositiveInt(delta.rounds);
  const dVisits = cleanPositiveInt(delta.visits);
  const dTables = cleanPositiveInt(delta.tablesCreated);

  if (!dUsers && !dIssued && !dClaimed && !dPurchased && !dPaidOut && !dRefills && !dRounds && !dVisits && !dTables) {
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
  const nextClaimed = cachedOwnerAnalytics.totalTokensClaimed + dClaimed;
  const nextPurchased = cachedOwnerAnalytics.totalTokensPurchased + dPurchased;
  setCachedOwnerAnalytics({
    totalUsersCount: Math.max(cachedOwnerAnalytics.totalUsersCount + dUsers, inMemoryPlayerAccountLedger.size),
    totalTokensIssued: Math.max(cachedOwnerAnalytics.totalTokensIssued + dIssued, nextClaimed + nextPurchased),
    totalTokensClaimed: nextClaimed,
    totalTokensPurchased: nextPurchased,
    totalTokensPaidOut: cachedOwnerAnalytics.totalTokensPaidOut + dPaidOut,
    totalRefillsCount: cachedOwnerAnalytics.totalRefillsCount + dRefills,
    totalRoundsPlayed: cachedOwnerAnalytics.totalRoundsPlayed + dRounds,
    totalVisits: cachedOwnerAnalytics.totalVisits + dVisits,
    totalTablesCreated: cachedOwnerAnalytics.totalTablesCreated + dTables,
    updatedAtMs: now,
    syncedAtMs: cachedOwnerAnalytics.syncedAtMs || now,
    source: cachedOwnerAnalytics.source,
  });

  if (state) state.ownerAnalytics = { ...cachedOwnerAnalytics };
  notifyLocalAdapterSaved();
  if (dClaimed > 0 || dPurchased > 0) {
    recordCoinIssuanceDelta({
      claimedCoins: dClaimed,
      purchasedCoins: dPurchased,
      claimedEventsCount: dClaimed > 0 ? 1 : 0,
      purchasedEventsCount: dPurchased > 0 ? 1 : 0,
    });
  }
  void flushOwnerAnalyticsDeltaToPlatformDataAsync();
}

export async function hydrateOwnerAnalyticsFromPlatform(
  state?: RoyalBlackjackRoomState | null,
  forceRefresh = false
): Promise<OwnerAnalyticsSnapshot> {
  ensureLocalAdapterHydrated();
  const now = Date.now();
  if (!forceRefresh && now - ownerAnalyticsLastHydratedAtMs < 10_000 && cachedOwnerAnalytics.syncedAtMs > 0) {
    if (state) state.ownerAnalytics = { ...cachedOwnerAnalytics };
    return { ...cachedOwnerAnalytics };
  }
  ownerAnalyticsLastHydratedAtMs = now;

  for (let pass = 0; pass < 2; pass++) {
    const waitPromise = ownerAnalyticsFlushInFlight ?? (hasPendingOwnerAnalyticsDelta() ? flushOwnerAnalyticsDeltaToPlatformDataAsync() : null);
    if (!waitPromise) break;
    await Promise.race([waitPromise, new Promise<void>((resolve) => setTimeout(resolve, 600))]);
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
                .aggregate({ collection: PLAYER_STANDINGS_COLLECTION, metric: { op: "count" }, scanLimit: 1000 })
                .catch(() => null)
            : Promise.resolve(null),
          standingsSchemaOk
            ? randseedPlatformClient.data
                .aggregate({ collection: PLAYER_STANDINGS_COLLECTION, metric: { op: "sum", field: "handsPlayed" }, scanLimit: 1000 })
                .catch(() => null)
            : Promise.resolve(null),
        ]),
        new Promise<[null, null, null]>((resolve) => setTimeout(() => resolve([null, null, null]), 900)),
      ]);

      if (ownerSchemaOk || standingsSchemaOk) {
        const remoteVal = remoteLedgerRec && !remoteLedgerRec.deleted && remoteLedgerRec.value ? remoteLedgerRec.value : null;
        if (typeof remoteLedgerRec?.revision === "number") cachedOwnerAnalyticsRevision = remoteLedgerRec.revision;

        const standingsCount = cleanPositiveInt(standingsCountAgg?.value);
        const standingsHands = cleanPositiveInt(standingsHandsAgg?.value);
        const p = pendingOwnerAnalyticsDelta;
        const c = cachedOwnerAnalytics;

        const mergedUsers = Math.max(
          cleanPositiveInt(remoteVal?.totalUsersCount),
          standingsCount,
          inMemoryPlayerAccountLedger.size,
          Math.max(0, c.totalUsersCount - p.users)
        );
        const mergedIssued = Math.max(
          cleanPositiveInt(remoteVal?.totalTokensIssued),
          mergedUsers * DEFAULT_GAME_COINS,
          Math.max(0, c.totalTokensIssued - p.tokensIssued)
        );
        const mergedPaidOut = Math.max(cleanPositiveInt(remoteVal?.totalTokensPaidOut), Math.max(0, c.totalTokensPaidOut - p.tokensPaidOut));
        const mergedRefills = Math.max(cleanPositiveInt(remoteVal?.totalRefillsCount), Math.max(0, c.totalRefillsCount - p.refills));
        const mergedRounds = Math.max(cleanPositiveInt(remoteVal?.totalRoundsPlayed), standingsHands, Math.max(0, c.totalRoundsPlayed - p.rounds));
        const mergedVisits = Math.max(cleanPositiveInt(remoteVal?.totalVisits), Math.max(0, c.totalVisits - p.visits));
        const mergedTables = Math.max(cleanPositiveInt(remoteVal?.totalTablesCreated), Math.max(0, c.totalTablesCreated - p.tablesCreated));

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

        const issuance = await hydrateCoinIssuanceFromPlatform({ mergedUsers, mergedRefills, mergedIssued });
        const pendingIssuance = getPendingCoinIssuanceDelta();
        const finalClaimed = Math.max(
          issuance.claimedCoins,
          Math.max(0, cachedOwnerAnalytics.totalTokensClaimed - pendingIssuance.claimedCoins) + pendingIssuance.claimedCoins
        );
        const finalPurchased = Math.max(
          issuance.purchasedCoins,
          Math.max(0, cachedOwnerAnalytics.totalTokensPurchased - pendingIssuance.purchasedCoins) + pendingIssuance.purchasedCoins
        );

        setCachedOwnerAnalytics({
          totalUsersCount: mergedUsers + p.users,
          totalTokensIssued: Math.max(mergedIssued + p.tokensIssued, issuance.totalIssuedCoins, finalClaimed + finalPurchased),
          totalTokensClaimed: finalClaimed,
          totalTokensPurchased: finalPurchased,
          totalTokensPaidOut: mergedPaidOut + p.tokensPaidOut,
          totalRefillsCount: mergedRefills + p.refills,
          totalRoundsPlayed: mergedRounds + p.rounds,
          totalVisits: mergedVisits + p.visits,
          totalTablesCreated: mergedTables + p.tablesCreated,
          updatedAtMs: Math.max(cleanPositiveInt(remoteVal?.updatedAtMs), c.updatedAtMs, now),
          syncedAtMs: Date.now(),
          source: "platform_data",
        });
        notifyLocalAdapterSaved();
      } else {
        const issuance = await hydrateCoinIssuanceFromPlatform({
          mergedUsers: cachedOwnerAnalytics.totalUsersCount,
          mergedRefills: cachedOwnerAnalytics.totalRefillsCount,
          mergedIssued: cachedOwnerAnalytics.totalTokensIssued,
        });
        if (issuance.fromPlatformData) {
          setCachedOwnerAnalytics({
            ...cachedOwnerAnalytics,
            totalTokensClaimed: issuance.claimedCoins,
            totalTokensPurchased: issuance.purchasedCoins,
            totalTokensIssued: Math.max(cachedOwnerAnalytics.totalTokensIssued, issuance.totalIssuedCoins),
            syncedAtMs: Date.now(),
            source: "platform_data",
          });
          notifyLocalAdapterSaved();
        }
      }
    } catch {
      // Keep durable ledger snapshot on transient errors
    }
  }

  if (state) state.ownerAnalytics = { ...cachedOwnerAnalytics };
  return { ...cachedOwnerAnalytics };
}

export async function getDurableOwnerAnalyticsSnapshot(): Promise<OwnerAnalyticsSnapshot> {
  return hydrateOwnerAnalyticsFromPlatform(null, true);
}
