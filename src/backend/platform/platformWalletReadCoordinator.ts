import {
  cleanPositiveInt,
  cleanSignedInt,
  inMemoryPlayerAccountLedger,
  notifyLocalAdapterSaved,
  type DurableAccountSnapshot,
} from "./platformLedgerStore";
import {
  PLAYER_STANDINGS_COLLECTION,
  type BlackjackDurablePlayerStanding,
  ensureBlackjackGameDataSchema,
  getPlatformDataInterceptorEpoch,
  handlePlatformDataCollectionError,
  isStandingsCollectionDisabled,
  markStandingsCollectionDisabled,
  randseedPlatformClient,
} from "./platformSchemasAndProfiles";
import {
  getStandingMutationVersion,
  hasPendingStandingSync,
  updateConfirmedCloudStandingIfNotStale,
} from "./platformStandingCloudSync";

export interface CoordinatedStandingReadOutcome {
  kind: "found" | "confirmed_absent" | "cloud_disabled" | "failed" | "stale_discarded";
  value?: BlackjackDurablePlayerStanding;
  revision: number;
  deleted?: boolean;
  resolvedAtMs: number;
  startedEpoch: number;
  startedMutationVersion: number;
}

export interface InFlightStandingReadEntry {
  promise: Promise<CoordinatedStandingReadOutcome>;
  startedEpoch: number;
  startedMutationVersion: number;
  startedAtMs: number;
  timedOutByCaller: boolean;
}

const RECOVERED_WALLET_READ_TTL_MS = 15_000;

const inFlightStandingReadByPlayer = new Map<string, InFlightStandingReadEntry>();
const readyRecoveredStandingReadByPlayer = new Map<string, CoordinatedStandingReadOutcome>();

export function resetWalletReadCoordinatorForTests(): void {
  inFlightStandingReadByPlayer.clear();
  readyRecoveredStandingReadByPlayer.clear();
}

export function invalidateRecoveredStandingRead(playerId: string): void {
  const cleanId = (playerId || "").trim();
  if (!cleanId) return;
  readyRecoveredStandingReadByPlayer.delete(cleanId);
}

export function markStandingReadTimedOut(entry: InFlightStandingReadEntry): void {
  entry.timedOutByCaller = true;
}

export function hasReadyRecoveredStandingRead(playerId: string): boolean {
  const cleanId = (playerId || "").trim();
  if (!cleanId || hasPendingStandingSync(cleanId)) return false;
  const cached = readyRecoveredStandingReadByPlayer.get(cleanId);
  if (!cached) return false;
  const epoch = getPlatformDataInterceptorEpoch();
  const mutationVersion = getStandingMutationVersion(cleanId);
  const expired = Date.now() - cached.resolvedAtMs > RECOVERED_WALLET_READ_TTL_MS;
  if (
    expired ||
    cached.startedEpoch !== epoch ||
    cached.startedMutationVersion !== mutationVersion
  ) {
    readyRecoveredStandingReadByPlayer.delete(cleanId);
    return false;
  }
  return cached.kind === "found" || cached.kind === "confirmed_absent";
}

export function consumeReadyRecoveredStandingRead(
  playerId: string
): CoordinatedStandingReadOutcome | null {
  const cleanId = (playerId || "").trim();
  if (!cleanId) return null;
  if (!hasReadyRecoveredStandingRead(cleanId)) return null;
  const cached = readyRecoveredStandingReadByPlayer.get(cleanId) || null;
  readyRecoveredStandingReadByPlayer.delete(cleanId);
  return cached;
}

function applyVerifiedStandingToLocalLedger(
  cleanId: string,
  normalized: BlackjackDurablePlayerStanding,
  revision: number,
  currentMatchId?: string
): DurableAccountSnapshot {
  const prev = inMemoryPlayerAccountLedger.get(cleanId);
  const sameMatch = Boolean(currentMatchId && prev?.activeMatchId === currentMatchId);
  const sameMatchLiquid =
    sameMatch && typeof prev?.liquidWalletCoins === "number" && prev.liquidWalletCoins >= 0
      ? Math.min(normalized.walletCoins, prev.liquidWalletCoins)
      : normalized.walletCoins;
  const nextSnap: DurableAccountSnapshot = {
    walletCoins: normalized.walletCoins,
    liquidWalletCoins: sameMatchLiquid,
    lastDailyClaimDay: prev?.lastDailyClaimDay,
    activeMatchId: sameMatch ? prev?.activeMatchId : undefined,
    netProfit: normalized.netProfit,
    handsPlayed: normalized.handsPlayed,
    handsWon: normalized.handsWon,
    blackjacks: normalized.blackjacks,
    revision,
    updatedAtMs: normalized.updatedAtMs,
  };
  inMemoryPlayerAccountLedger.set(cleanId, nextSnap);
  notifyLocalAdapterSaved();
  return nextSnap;
}

/**
 * Deduplicates concurrent `playerStandings` cloud reads per player and attaches
 * epoch/mutation-version/revision-fenced late completion handling directly to the
 * shared promise so caller timeouts recover cleanly without duplicate requests or
 * stale overwrites.
 */
export function acquireStandingCloudRead(
  cleanId: string,
  currentMatchId?: string
): InFlightStandingReadEntry {
  const startedEpoch = getPlatformDataInterceptorEpoch();
  const startedMutationVersion = getStandingMutationVersion(cleanId);
  const existing = inFlightStandingReadByPlayer.get(cleanId);

  if (
    existing &&
    existing.startedEpoch === startedEpoch &&
    existing.startedMutationVersion === startedMutationVersion &&
    !hasPendingStandingSync(cleanId)
  ) {
    return existing;
  }

  const entry: InFlightStandingReadEntry = {
    promise: Promise.resolve({
      kind: "failed",
      revision: 0,
      resolvedAtMs: Date.now(),
      startedEpoch,
      startedMutationVersion,
    }),
    startedEpoch,
    startedMutationVersion,
    startedAtMs: Date.now(),
    timedOutByCaller: false,
  };

  const run = (async (): Promise<CoordinatedStandingReadOutcome> => {
    try {
      if (isStandingsCollectionDisabled()) {
        return {
          kind: "cloud_disabled",
          revision: 0,
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
      }

      const schemaOk = await ensureBlackjackGameDataSchema();
      if (isStandingsCollectionDisabled()) {
        return {
          kind: "cloud_disabled",
          revision: 0,
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
      }
      if (!schemaOk) {
        return {
          kind: "failed",
          revision: 0,
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
      }

      const remoteRec = await randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
        PLAYER_STANDINGS_COLLECTION,
        cleanId
      );

      // Fence #1: discard cross-epoch (test/interceptor reset) late arrivals
      if (getPlatformDataInterceptorEpoch() !== startedEpoch) {
        return {
          kind: "stale_discarded",
          revision: 0,
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
      }

      const mutatedDuringRead = getStandingMutationVersion(cleanId) !== startedMutationVersion;
      const hasUnfinishedWrite = hasPendingStandingSync(cleanId);

      // Fence #2: never let a late read overwrite a pending write or newer local mutation
      if (mutatedDuringRead || hasUnfinishedWrite) {
        return {
          kind: "stale_discarded",
          revision: typeof remoteRec?.revision === "number" ? remoteRec.revision : 0,
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
      }

      if (
        remoteRec &&
        !remoteRec.deleted &&
        remoteRec.value &&
        typeof remoteRec.value.walletCoins === "number" &&
        Number.isFinite(remoteRec.value.walletCoins) &&
        remoteRec.value.walletCoins >= 0
      ) {
        const remoteCoins = Math.max(0, Math.round(remoteRec.value.walletCoins));
        const remoteRev = typeof remoteRec.revision === "number" ? remoteRec.revision : 0;
        const normalized: BlackjackDurablePlayerStanding = {
          season: cleanSignedInt(remoteRec.value.season) || 1,
          netProfit: cleanSignedInt(remoteRec.value.netProfit),
          handsPlayed: cleanPositiveInt(remoteRec.value.handsPlayed),
          handsWon: cleanPositiveInt(remoteRec.value.handsWon),
          blackjacks: cleanPositiveInt(remoteRec.value.blackjacks),
          walletCoins: remoteCoins,
          updatedAtMs: Number(remoteRec.value.updatedAtMs) || Date.now(),
        };

        // Fence #3: monotonic cloud revision check
        const accepted = updateConfirmedCloudStandingIfNotStale(cleanId, {
          value: normalized,
          revision: remoteRev,
          deleted: false,
        });
        if (!accepted) {
          return {
            kind: "stale_discarded",
            revision: remoteRev,
            resolvedAtMs: Date.now(),
            startedEpoch,
            startedMutationVersion,
          };
        }

        applyVerifiedStandingToLocalLedger(cleanId, normalized, remoteRev, currentMatchId);
        const outcome: CoordinatedStandingReadOutcome = {
          kind: "found",
          value: normalized,
          revision: remoteRev,
          deleted: false,
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
        if (entry.timedOutByCaller) {
          readyRecoveredStandingReadByPlayer.set(cleanId, outcome);
        }
        return outcome;
      }

      if (remoteRec === null || remoteRec.deleted) {
        const absentRev = typeof remoteRec?.revision === "number" ? remoteRec.revision : 0;
        const acceptedAbsent = updateConfirmedCloudStandingIfNotStale(cleanId, {
          value: null,
          revision: absentRev,
          deleted: Boolean(remoteRec?.deleted),
        });
        if (!acceptedAbsent) {
          return {
            kind: "stale_discarded",
            revision: absentRev,
            resolvedAtMs: Date.now(),
            startedEpoch,
            startedMutationVersion,
          };
        }
        const outcome: CoordinatedStandingReadOutcome = {
          kind: "confirmed_absent",
          revision: absentRev,
          deleted: Boolean(remoteRec?.deleted),
          resolvedAtMs: Date.now(),
          startedEpoch,
          startedMutationVersion,
        };
        if (entry.timedOutByCaller) {
          readyRecoveredStandingReadByPlayer.set(cleanId, outcome);
        }
        return outcome;
      }

      return {
        kind: "failed",
        revision: 0,
        resolvedAtMs: Date.now(),
        startedEpoch,
        startedMutationVersion,
      };
    } catch (err) {
      handlePlatformDataCollectionError(err, markStandingsCollectionDisabled);
      return {
        kind: isStandingsCollectionDisabled() ? "cloud_disabled" : "failed",
        revision: 0,
        resolvedAtMs: Date.now(),
        startedEpoch,
        startedMutationVersion,
      };
    } finally {
      if (inFlightStandingReadByPlayer.get(cleanId) === entry) {
        inFlightStandingReadByPlayer.delete(cleanId);
      }
    }
  })();

  entry.promise = run;
  inFlightStandingReadByPlayer.set(cleanId, entry);
  return entry;
}
