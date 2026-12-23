import { PlatformDataError } from "@randseed/server-sdk";
import { DAILY_FREE_COINS, DEFAULT_GAME_COINS } from "./constantsAndTime";
import type { CoinIssuanceLedger } from "./types";
import {
  COIN_ISSUANCE_COLLECTION,
  COIN_ISSUANCE_GLOBAL_ID,
  PLATFORM_READ_TIMEOUT,
  ensureCoinIssuanceSchema,
  isCoinIssuanceCollectionDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import {
  cachedOwnerAnalytics,
  cleanPositiveInt,
  notifyLocalAdapterSaved,
  setCachedOwnerAnalytics,
} from "./platformLedgerStore";

export interface CoinIssuanceDelta {
  claimedCoins?: number;
  purchasedCoins?: number;
  claimedEventsCount?: number;
  purchasedEventsCount?: number;
}

export interface HydratedCoinIssuanceResult {
  claimedCoins: number;
  purchasedCoins: number;
  totalIssuedCoins: number;
  fromPlatformData: boolean;
}

let pendingIssuanceDelta: Required<CoinIssuanceDelta> = {
  claimedCoins: 0,
  purchasedCoins: 0,
  claimedEventsCount: 0,
  purchasedEventsCount: 0,
};
let issuanceFlushInFlight: Promise<void> | null = null;
let cachedIssuanceRevision = 0;

function hasPendingIssuanceDelta(): boolean {
  return (
    pendingIssuanceDelta.claimedCoins > 0 ||
    pendingIssuanceDelta.purchasedCoins > 0 ||
    pendingIssuanceDelta.claimedEventsCount > 0 ||
    pendingIssuanceDelta.purchasedEventsCount > 0
  );
}

export function getPendingCoinIssuanceDelta(): Readonly<Required<CoinIssuanceDelta>> {
  return pendingIssuanceDelta;
}

export function resetCoinIssuanceLedgerStateForTests(): void {
  pendingIssuanceDelta = {
    claimedCoins: 0,
    purchasedCoins: 0,
    claimedEventsCount: 0,
    purchasedEventsCount: 0,
  };
  issuanceFlushInFlight = null;
  cachedIssuanceRevision = 0;
}

export async function flushCoinIssuanceDeltaToPlatformDataAsync(): Promise<void> {
  if (isCoinIssuanceCollectionDisabled() || !hasPendingIssuanceDelta()) return;
  if (issuanceFlushInFlight) return issuanceFlushInFlight;

  let finishedSync = false;
  let activeRun: Promise<void> | null = null;
  const run = (async () => {
    let flushedOk = false;
    let batch: Required<CoinIssuanceDelta> | null = null;
    try {
      if (!hasPendingIssuanceDelta()) {
        flushedOk = true;
        return;
      }
      batch = { ...pendingIssuanceDelta };
      pendingIssuanceDelta = {
        claimedCoins: 0,
        purchasedCoins: 0,
        claimedEventsCount: 0,
        purchasedEventsCount: 0,
      };

      const schemaOk = await Promise.race<boolean>([
        ensureCoinIssuanceSchema(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 900)),
      ]);
      if (!schemaOk) {
        pendingIssuanceDelta.claimedCoins += batch.claimedCoins;
        pendingIssuanceDelta.purchasedCoins += batch.purchasedCoins;
        pendingIssuanceDelta.claimedEventsCount += batch.claimedEventsCount;
        pendingIssuanceDelta.purchasedEventsCount += batch.purchasedEventsCount;
        return;
      }

      const now = Date.now();
      const baseIdem = `ci_${now}_${Math.random().toString(36).slice(2, 7)}`.replace(
        /[^A-Za-z0-9._:-]/g,
        "_"
      );

      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await readWithTimeout(
          randseedPlatformClient.data.get<CoinIssuanceLedger>(
            COIN_ISSUANCE_COLLECTION,
            COIN_ISSUANCE_GLOBAL_ID
          ),
          1500
        );
        if (remote === PLATFORM_READ_TIMEOUT) {
          throw new Error("COIN_ISSUANCE_READ_TIMEOUT");
        }

        const remoteVal = remote && !remote.deleted && remote.value ? remote.value : null;
        const expectedRevision = typeof remote?.revision === "number" ? remote.revision : 0;

        const baseClaimed = remoteVal
          ? cleanPositiveInt(remoteVal.claimedCoins)
          : Math.max(
              0,
              cachedOwnerAnalytics.totalTokensClaimed -
                batch.claimedCoins -
                pendingIssuanceDelta.claimedCoins
            );
        const basePurchased = remoteVal
          ? cleanPositiveInt(remoteVal.purchasedCoins)
          : Math.max(
              0,
              cachedOwnerAnalytics.totalTokensPurchased -
                batch.purchasedCoins -
                pendingIssuanceDelta.purchasedCoins
            );
        const baseClaimedEvents = remoteVal ? cleanPositiveInt(remoteVal.claimedEventsCount) : 0;
        const basePurchasedEvents = remoteVal ? cleanPositiveInt(remoteVal.purchasedEventsCount) : 0;

        const nextClaimed = baseClaimed + batch.claimedCoins;
        const nextPurchased = basePurchased + batch.purchasedCoins;
        const nextLedger: CoinIssuanceLedger = {
          claimedCoins: nextClaimed,
          purchasedCoins: nextPurchased,
          totalIssuedCoins: nextClaimed + nextPurchased,
          claimedEventsCount: baseClaimedEvents + batch.claimedEventsCount,
          purchasedEventsCount: basePurchasedEvents + batch.purchasedEventsCount,
          updatedAtMs: Date.now(),
        };

        try {
          const receipt = await randseedPlatformClient.data.put<CoinIssuanceLedger>({
            idempotencyKey: attempt === 0 ? baseIdem : `${baseIdem}_r${attempt}`,
            collection: COIN_ISSUANCE_COLLECTION,
            id: COIN_ISSUANCE_GLOBAL_ID,
            expectedRevision,
            value: nextLedger,
          });
          const newRev = receipt?.items?.[0]?.revision;
          if (typeof newRev === "number") {
            cachedIssuanceRevision = newRev;
          }
          const syncedClaimed = nextLedger.claimedCoins + pendingIssuanceDelta.claimedCoins;
          const syncedPurchased = nextLedger.purchasedCoins + pendingIssuanceDelta.purchasedCoins;
          setCachedOwnerAnalytics({
            ...cachedOwnerAnalytics,
            totalTokensClaimed: syncedClaimed,
            totalTokensPurchased: syncedPurchased,
            totalTokensIssued: Math.max(
              cachedOwnerAnalytics.totalTokensIssued,
              syncedClaimed + syncedPurchased
            ),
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
      pendingIssuanceDelta.claimedCoins += batch.claimedCoins;
      pendingIssuanceDelta.purchasedCoins += batch.purchasedCoins;
      pendingIssuanceDelta.claimedEventsCount += batch.claimedEventsCount;
      pendingIssuanceDelta.purchasedEventsCount += batch.purchasedEventsCount;
    } catch {
      if (batch) {
        pendingIssuanceDelta.claimedCoins += batch.claimedCoins;
        pendingIssuanceDelta.purchasedCoins += batch.purchasedCoins;
        pendingIssuanceDelta.claimedEventsCount += batch.claimedEventsCount;
        pendingIssuanceDelta.purchasedEventsCount += batch.purchasedEventsCount;
      }
    } finally {
      finishedSync = true;
      if (activeRun && issuanceFlushInFlight === activeRun) {
        issuanceFlushInFlight = null;
      }
      if (flushedOk && !isCoinIssuanceCollectionDisabled() && hasPendingIssuanceDelta()) {
        const timer = setTimeout(() => {
          void flushCoinIssuanceDeltaToPlatformDataAsync();
        }, 400);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  activeRun = run;
  if (!finishedSync) {
    issuanceFlushInFlight = run;
  }
  return run;
}

export function recordCoinIssuanceDelta(delta: CoinIssuanceDelta): void {
  const dClaimed = cleanPositiveInt(delta.claimedCoins);
  const dPurchased = cleanPositiveInt(delta.purchasedCoins);
  const dClaimedEv = cleanPositiveInt(delta.claimedEventsCount);
  const dPurchasedEv = cleanPositiveInt(delta.purchasedEventsCount);
  if (!dClaimed && !dPurchased && !dClaimedEv && !dPurchasedEv) return;

  pendingIssuanceDelta.claimedCoins += dClaimed;
  pendingIssuanceDelta.purchasedCoins += dPurchased;
  pendingIssuanceDelta.claimedEventsCount += dClaimedEv;
  pendingIssuanceDelta.purchasedEventsCount += dPurchasedEv;
  void flushCoinIssuanceDeltaToPlatformDataAsync();
}

export async function hydrateCoinIssuanceFromPlatform(legacyContext: {
  mergedUsers: number;
  mergedRefills: number;
  mergedIssued: number;
}): Promise<HydratedCoinIssuanceResult> {
  for (let pass = 0; pass < 2; pass++) {
    const waitPromise =
      issuanceFlushInFlight ??
      (hasPendingIssuanceDelta() ? flushCoinIssuanceDeltaToPlatformDataAsync() : null);
    if (!waitPromise) break;
    await Promise.race([
      waitPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 600)),
    ]);
  }

  const fallbackPurchased = cleanPositiveInt(cachedOwnerAnalytics.totalTokensPurchased);
  const fallbackClaimed = Math.max(
    cleanPositiveInt(cachedOwnerAnalytics.totalTokensClaimed),
    Math.max(0, legacyContext.mergedIssued - fallbackPurchased)
  );

  if (isCoinIssuanceCollectionDisabled()) {
    return {
      claimedCoins: fallbackClaimed,
      purchasedCoins: fallbackPurchased,
      totalIssuedCoins: Math.max(legacyContext.mergedIssued, fallbackClaimed + fallbackPurchased),
      fromPlatformData: false,
    };
  }

  try {
    const schemaOk = await Promise.race<boolean>([
      ensureCoinIssuanceSchema(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 800)),
    ]);
    if (!schemaOk) {
      return {
        claimedCoins: fallbackClaimed,
        purchasedCoins: fallbackPurchased,
        totalIssuedCoins: Math.max(legacyContext.mergedIssued, fallbackClaimed + fallbackPurchased),
        fromPlatformData: false,
      };
    }

    const remoteRec = await readWithTimeout(
      randseedPlatformClient.data
        .get<CoinIssuanceLedger>(COIN_ISSUANCE_COLLECTION, COIN_ISSUANCE_GLOBAL_ID)
        .catch(() => null),
      900
    );
    if (remoteRec === PLATFORM_READ_TIMEOUT) {
      return {
        claimedCoins: fallbackClaimed,
        purchasedCoins: fallbackPurchased,
        totalIssuedCoins: Math.max(legacyContext.mergedIssued, fallbackClaimed + fallbackPurchased),
        fromPlatformData: false,
      };
    }

    const remoteVal =
      remoteRec && !remoteRec.deleted && remoteRec.value ? remoteRec.value : null;
    if (typeof remoteRec?.revision === "number") {
      cachedIssuanceRevision = remoteRec.revision;
    }

    const remoteClaimed = cleanPositiveInt(remoteVal?.claimedCoins);
    const remotePurchased = cleanPositiveInt(remoteVal?.purchasedCoins);

    let mergedClaimed: number;
    let mergedPurchased: number;

    if (remoteVal) {
      mergedClaimed = Math.max(remoteClaimed, cleanPositiveInt(cachedOwnerAnalytics.totalTokensClaimed));
      mergedPurchased = Math.max(
        remotePurchased,
        cleanPositiveInt(cachedOwnerAnalytics.totalTokensPurchased)
      );
    } else {
      const legacyMinClaimed =
        legacyContext.mergedUsers * DEFAULT_GAME_COINS +
        legacyContext.mergedRefills * DAILY_FREE_COINS;
      mergedPurchased = fallbackPurchased;
      mergedClaimed = Math.max(
        cleanPositiveInt(cachedOwnerAnalytics.totalTokensClaimed),
        legacyMinClaimed,
        Math.max(0, legacyContext.mergedIssued - mergedPurchased)
      );

      if (mergedClaimed > 0 || mergedPurchased > 0) {
        const seedDoc: CoinIssuanceLedger = {
          claimedCoins: mergedClaimed,
          purchasedCoins: mergedPurchased,
          totalIssuedCoins: mergedClaimed + mergedPurchased,
          claimedEventsCount: legacyContext.mergedUsers + legacyContext.mergedRefills,
          purchasedEventsCount: mergedPurchased > 0 ? 1 : 0,
          updatedAtMs: Date.now(),
        };
        void randseedPlatformClient.data
          .put<CoinIssuanceLedger>({
            idempotencyKey: `ci_seed_${Date.now()}`,
            collection: COIN_ISSUANCE_COLLECTION,
            id: COIN_ISSUANCE_GLOBAL_ID,
            expectedRevision: cachedIssuanceRevision || 0,
            value: seedDoc,
          })
          .catch(() => {});
      }
    }

    const totalClaimed = mergedClaimed + pendingIssuanceDelta.claimedCoins;
    const totalPurchased = mergedPurchased + pendingIssuanceDelta.purchasedCoins;
    return {
      claimedCoins: totalClaimed,
      purchasedCoins: totalPurchased,
      totalIssuedCoins: Math.max(legacyContext.mergedIssued, totalClaimed + totalPurchased),
      fromPlatformData: true,
    };
  } catch {
    return {
      claimedCoins: fallbackClaimed,
      purchasedCoins: fallbackPurchased,
      totalIssuedCoins: Math.max(legacyContext.mergedIssued, fallbackClaimed + fallbackPurchased),
      fromPlatformData: false,
    };
  }
}
