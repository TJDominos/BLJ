import { PlatformDataError, PlatformDataTransportError } from "@randseed/server-sdk";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import {
  type DurableAccountSnapshot,
  cleanPositiveInt,
  cleanSignedInt,
  inMemoryPlayerAccountLedger,
  notifyLocalAdapterSaved,
} from "./platformLedgerStore";
import {
  type BlackjackDurablePlayerStanding,
  PLATFORM_DATA_READ_TIMEOUT_MS,
  PLATFORM_READ_TIMEOUT,
  PLAYER_STANDINGS_COLLECTION,
  ensureBlackjackGameDataSchema,
  handlePlatformDataCollectionError,
  isStandingsCollectionDisabled,
  markStandingsCollectionDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";

export interface ConfirmedCloudStanding {
  value: BlackjackDurablePlayerStanding | null;
  revision: number;
  deleted: boolean;
}

export interface PendingStandingDelta {
  walletDelta: number;
  handsPlayedDelta: number;
  handsWonDelta: number;
  blackjacksDelta: number;
  netProfitDelta: number;
  isInitialCreate: boolean;
  baseCoinsIfCreate: number;
  updatedAtMs: number;
}

export const confirmedCloudStandingByPlayer = new Map<string, ConfirmedCloudStanding>();
export const pendingStandingDeltasByPlayer = new Map<string, PendingStandingDelta>();
export const inFlightStandingDeltaByPlayer = new Map<string, PendingStandingDelta>();
const standingSyncInFlightByPlayer = new Map<string, Promise<void>>();
const standingMutationVersionByPlayer = new Map<string, number>();
const standingWriteFailuresByPlayer = new Map<string, number>();

export function getStandingMutationVersion(playerId: string): number {
  return standingMutationVersionByPlayer.get(playerId) || 0;
}

export function bumpStandingMutationVersion(playerId: string): number {
  const next = (standingMutationVersionByPlayer.get(playerId) || 0) + 1;
  standingMutationVersionByPlayer.set(playerId, next);
  return next;
}

export function resetStandingCloudSyncStateForTests(): void {
  confirmedCloudStandingByPlayer.clear();
  pendingStandingDeltasByPlayer.clear();
  inFlightStandingDeltaByPlayer.clear();
  standingSyncInFlightByPlayer.clear();
  standingMutationVersionByPlayer.clear();
  standingWriteFailuresByPlayer.clear();
}

export function hasPendingStandingSync(playerId: string): boolean {
  return (
    pendingStandingDeltasByPlayer.has(playerId) ||
    inFlightStandingDeltaByPlayer.has(playerId) ||
    standingSyncInFlightByPlayer.has(playerId)
  );
}

export function getUncommittedStandingDelta(playerId: string): PendingStandingDelta | null {
  const inFlight = inFlightStandingDeltaByPlayer.get(playerId);
  const pending = pendingStandingDeltasByPlayer.get(playerId);
  if (!inFlight && !pending) return null;
  if (inFlight && !pending) return { ...inFlight };
  if (!inFlight && pending) return { ...pending };
  return {
    walletDelta: inFlight!.walletDelta + pending!.walletDelta,
    handsPlayedDelta: inFlight!.handsPlayedDelta + pending!.handsPlayedDelta,
    handsWonDelta: inFlight!.handsWonDelta + pending!.handsWonDelta,
    blackjacksDelta: inFlight!.blackjacksDelta + pending!.blackjacksDelta,
    netProfitDelta: inFlight!.netProfitDelta + pending!.netProfitDelta,
    isInitialCreate: inFlight!.isInitialCreate || pending!.isInitialCreate,
    baseCoinsIfCreate: pending!.isInitialCreate
      ? pending!.baseCoinsIfCreate
      : inFlight!.baseCoinsIfCreate,
    updatedAtMs: Math.max(inFlight!.updatedAtMs, pending!.updatedAtMs),
  };
}

export function applyStandingDeltaToBase(
  base: BlackjackDurablePlayerStanding | null,
  delta: PendingStandingDelta
): BlackjackDurablePlayerStanding {
  if (base) {
    return {
      season: base.season || 1,
      walletCoins: Math.max(0, cleanSignedInt(base.walletCoins + delta.walletDelta)),
      handsPlayed: Math.max(0, cleanPositiveInt(base.handsPlayed + delta.handsPlayedDelta)),
      handsWon: Math.max(0, cleanPositiveInt(base.handsWon + delta.handsWonDelta)),
      blackjacks: Math.max(0, cleanPositiveInt(base.blackjacks + delta.blackjacksDelta)),
      netProfit: cleanSignedInt(base.netProfit + delta.netProfitDelta),
      updatedAtMs: Math.max(Date.now(), cleanPositiveInt(base.updatedAtMs) + 1, delta.updatedAtMs),
    };
  }
  const initialBase = delta.isInitialCreate ? delta.baseCoinsIfCreate : DEFAULT_GAME_COINS;
  return {
    season: 1,
    walletCoins: Math.max(0, cleanSignedInt(initialBase + delta.walletDelta)),
    handsPlayed: Math.max(0, cleanPositiveInt(delta.handsPlayedDelta)),
    handsWon: Math.max(0, cleanPositiveInt(delta.handsWonDelta)),
    blackjacks: Math.max(0, cleanPositiveInt(delta.blackjacksDelta)),
    netProfit: cleanSignedInt(delta.netProfitDelta),
    updatedAtMs: Math.max(Date.now(), cleanPositiveInt(delta.updatedAtMs)),
  };
}

export function resolveSnapshotWithUncommittedDelta(
  playerId: string,
  fallbackBase: BlackjackDurablePlayerStanding | null,
  fallbackRevision: number
): DurableAccountSnapshot | null {
  const latestLocal = inMemoryPlayerAccountLedger.get(playerId);
  if (latestLocal) return latestLocal;
  const uncommitted = getUncommittedStandingDelta(playerId);
  const confirmed = confirmedCloudStandingByPlayer.get(playerId);
  const baseVal =
    confirmed && !confirmed.deleted && confirmed.value ? confirmed.value : fallbackBase;
  if (!baseVal && !uncommitted) return null;
  const effectiveVal = uncommitted ? applyStandingDeltaToBase(baseVal, uncommitted) : baseVal!;
  return {
    walletCoins: effectiveVal.walletCoins,
    liquidWalletCoins: effectiveVal.walletCoins,
    netProfit: effectiveVal.netProfit,
    handsPlayed: effectiveVal.handsPlayed,
    handsWon: effectiveVal.handsWon,
    blackjacks: effectiveVal.blackjacks,
    revision: confirmed?.revision ?? fallbackRevision,
    updatedAtMs: effectiveVal.updatedAtMs,
  };
}

export function updateConfirmedCloudStandingIfNotStale(
  playerId: string,
  incoming: ConfirmedCloudStanding
): boolean {
  const existing = confirmedCloudStandingByPlayer.get(playerId);
  if (existing) {
    if (incoming.revision < existing.revision) return false;
    if (incoming.revision === existing.revision) {
      if (!existing.deleted && existing.value && (incoming.deleted || !incoming.value)) {
        return false;
      }
      if (
        !existing.deleted &&
        existing.value &&
        !incoming.deleted &&
        incoming.value &&
        incoming.value.updatedAtMs < existing.value.updatedAtMs
      ) {
        return false;
      }
    }
  }
  confirmedCloudStandingByPlayer.set(playerId, incoming);
  return true;
}

export async function awaitPendingStandingFlush(
  playerId: string,
  timeoutMs = 450
): Promise<boolean> {
  if (!hasPendingStandingSync(playerId)) return true;
  const flushPromise =
    standingSyncInFlightByPlayer.get(playerId) ?? flushPlayerStandingToPlatformDataAsync(playerId);
  const waitResult = await readWithTimeout(flushPromise, Math.max(50, timeoutMs));
  return waitResult !== PLATFORM_READ_TIMEOUT && !hasPendingStandingSync(playerId);
}

export function mergePendingStandingDelta(playerId: string, delta: PendingStandingDelta): void {
  bumpStandingMutationVersion(playerId);
  const existing = pendingStandingDeltasByPlayer.get(playerId);
  if (!existing) {
    pendingStandingDeltasByPlayer.set(playerId, { ...delta });
    return;
  }
  existing.walletDelta += delta.walletDelta;
  existing.handsPlayedDelta += delta.handsPlayedDelta;
  existing.handsWonDelta += delta.handsWonDelta;
  existing.blackjacksDelta += delta.blackjacksDelta;
  existing.netProfitDelta += delta.netProfitDelta;
  if (delta.isInitialCreate) {
    existing.isInitialCreate = true;
    existing.baseCoinsIfCreate = delta.baseCoinsIfCreate;
  }
  existing.updatedAtMs = Math.max(existing.updatedAtMs, delta.updatedAtMs);
}

export async function flushPlayerStandingToPlatformDataAsync(playerId: string): Promise<void> {
  if (isStandingsCollectionDisabled()) return;
  if (standingSyncInFlightByPlayer.has(playerId)) {
    return standingSyncInFlightByPlayer.get(playerId);
  }
  if (!pendingStandingDeltasByPlayer.has(playerId)) return;

  let finishedSync = false;
  let activeRun: Promise<void> | null = null;
  const run = (async () => {
    let standingFlushedOk = false;
    let batch: PendingStandingDelta | undefined;
    try {
      batch = pendingStandingDeltasByPlayer.get(playerId);
      if (!batch) {
        standingFlushedOk = true;
        return;
      }
      pendingStandingDeltasByPlayer.delete(playerId);

      const hasBusinessDelta =
        batch.walletDelta !== 0 ||
        batch.handsPlayedDelta !== 0 ||
        batch.handsWonDelta !== 0 ||
        batch.blackjacksDelta !== 0 ||
        batch.netProfitDelta !== 0;

      if (!hasBusinessDelta && !batch.isInitialCreate) {
        standingFlushedOk = true;
        return;
      }

      inFlightStandingDeltaByPlayer.set(playerId, { ...batch });

      const schemaOk = await ensureBlackjackGameDataSchema();
      if (!schemaOk) {
        inFlightStandingDeltaByPlayer.delete(playerId);
        if (!isStandingsCollectionDisabled()) {
          mergePendingStandingDelta(playerId, batch);
        }
        return;
      }

      const baseIdem = `wb_${playerId.slice(0, 32)}_${batch.updatedAtMs}_${Math.random()
        .toString(36)
        .slice(2, 7)}`.replace(/[^A-Za-z0-9._:-]/g, "_");

      for (let conflictAttempt = 0; conflictAttempt < 4; conflictAttempt++) {
        const confirmed = confirmedCloudStandingByPlayer.get(playerId);
        let expectedRevision: number;
        let standingValue: BlackjackDurablePlayerStanding;

        if (confirmed && !confirmed.deleted && confirmed.value) {
          if (!hasBusinessDelta) {
            inFlightStandingDeltaByPlayer.delete(playerId);
            standingFlushedOk = true;
            return;
          }
          expectedRevision = confirmed.revision;
          standingValue = applyStandingDeltaToBase(confirmed.value, batch);
        } else if (batch.isInitialCreate || (confirmed && confirmed.deleted)) {
          expectedRevision = confirmed ? confirmed.revision : 0;
          standingValue = applyStandingDeltaToBase(null, batch);
        } else {
          const fetched = await readWithTimeout(
            randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
              PLAYER_STANDINGS_COLLECTION,
              playerId
            ),
            PLATFORM_DATA_READ_TIMEOUT_MS
          );
          if (fetched === PLATFORM_READ_TIMEOUT) {
            inFlightStandingDeltaByPlayer.delete(playerId);
            mergePendingStandingDelta(playerId, batch);
            return;
          }
          if (fetched && !fetched.deleted && fetched.value) {
            updateConfirmedCloudStandingIfNotStale(playerId, {
              value: {
                season: cleanSignedInt(fetched.value.season) || 1,
                walletCoins: Math.max(0, cleanSignedInt(fetched.value.walletCoins)),
                handsPlayed: cleanPositiveInt(fetched.value.handsPlayed),
                handsWon: cleanPositiveInt(fetched.value.handsWon),
                blackjacks: cleanPositiveInt(fetched.value.blackjacks),
                netProfit: cleanSignedInt(fetched.value.netProfit),
                updatedAtMs: cleanPositiveInt(fetched.value.updatedAtMs),
              },
              revision: typeof fetched.revision === "number" ? fetched.revision : 0,
              deleted: false,
            });
          } else {
            updateConfirmedCloudStandingIfNotStale(playerId, {
              value: null,
              revision: typeof fetched?.revision === "number" ? fetched.revision : 0,
              deleted: Boolean(fetched?.deleted),
            });
            batch.isInitialCreate = true;
            if (
              typeof batch.baseCoinsIfCreate !== "number" ||
              !Number.isFinite(batch.baseCoinsIfCreate) ||
              batch.baseCoinsIfCreate < 0
            ) {
              batch.baseCoinsIfCreate = DEFAULT_GAME_COINS;
            }
          }
          continue;
        }

        const attemptIdemKey =
          conflictAttempt === 0 ? baseIdem : `${baseIdem}_c${conflictAttempt}`;
        const executePut = async () =>
          randseedPlatformClient.data.put<BlackjackDurablePlayerStanding>({
            idempotencyKey: attemptIdemKey,
            collection: PLAYER_STANDINGS_COLLECTION,
            id: playerId,
            expectedRevision,
            value: standingValue,
          });

        try {
          let receipt;
          try {
            receipt = await executePut();
          } catch (firstErr) {
            if (
              firstErr instanceof PlatformDataTransportError ||
              (firstErr instanceof PlatformDataError && firstErr.retryable)
            ) {
              receipt = await executePut();
            } else {
              throw firstErr;
            }
          }

          const newRev = receipt?.items?.[0]?.revision;
          const resolvedRev = typeof newRev === "number" ? newRev : expectedRevision + 1;
          inFlightStandingDeltaByPlayer.delete(playerId);
          updateConfirmedCloudStandingIfNotStale(playerId, {
            value: standingValue,
            revision: resolvedRev,
            deleted: false,
          });
          bumpStandingMutationVersion(playerId);
          const cur = inMemoryPlayerAccountLedger.get(playerId);
          if (cur) cur.revision = Math.max(cur.revision || 0, resolvedRev);
          standingFlushedOk = true;
          return;
        } catch (putErr) {
          if (
            putErr instanceof PlatformDataError &&
            (putErr.status === 409 || putErr.code === "DATA_REVISION_CONFLICT")
          ) {
            const latest = await readWithTimeout(
              randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
                PLAYER_STANDINGS_COLLECTION,
                playerId
              ),
              PLATFORM_DATA_READ_TIMEOUT_MS
            );
            if (latest === PLATFORM_READ_TIMEOUT) {
              inFlightStandingDeltaByPlayer.delete(playerId);
              mergePendingStandingDelta(playerId, batch);
              return;
            }
            if (latest && !latest.deleted && latest.value) {
              const latestVal: BlackjackDurablePlayerStanding = {
                season: cleanSignedInt(latest.value.season) || 1,
                walletCoins: Math.max(0, cleanSignedInt(latest.value.walletCoins)),
                handsPlayed: cleanPositiveInt(latest.value.handsPlayed),
                handsWon: cleanPositiveInt(latest.value.handsWon),
                blackjacks: cleanPositiveInt(latest.value.blackjacks),
                netProfit: cleanSignedInt(latest.value.netProfit),
                updatedAtMs: cleanPositiveInt(latest.value.updatedAtMs),
              };
              const latestRev = typeof latest.revision === "number" ? latest.revision : 0;
              updateConfirmedCloudStandingIfNotStale(playerId, {
                value: latestVal,
                revision: latestRev,
                deleted: false,
              });
              if (!hasBusinessDelta) {
                inFlightStandingDeltaByPlayer.delete(playerId);
                if (!pendingStandingDeltasByPlayer.has(playerId)) {
                  const existingLocal = inMemoryPlayerAccountLedger.get(playerId);
                  inMemoryPlayerAccountLedger.set(playerId, {
                    walletCoins: latestVal.walletCoins,
                    liquidWalletCoins: latestVal.walletCoins,
                    ...(existingLocal?.lastDailyClaimDay
                      ? { lastDailyClaimDay: existingLocal.lastDailyClaimDay }
                      : {}),
                    ...(existingLocal?.activeMatchId
                      ? { activeMatchId: existingLocal.activeMatchId }
                      : {}),
                    netProfit: latestVal.netProfit,
                    handsPlayed: latestVal.handsPlayed,
                    handsWon: latestVal.handsWon,
                    blackjacks: latestVal.blackjacks,
                    revision: latestRev,
                    updatedAtMs: latestVal.updatedAtMs || Date.now(),
                  });
                  notifyLocalAdapterSaved();
                }
                standingFlushedOk = true;
                return;
              }
              continue;
            }
            if (latest && latest.deleted) {
              updateConfirmedCloudStandingIfNotStale(playerId, {
                value: null,
                revision: typeof latest.revision === "number" ? latest.revision : 0,
                deleted: true,
              });
              continue;
            }
            inFlightStandingDeltaByPlayer.delete(playerId);
            mergePendingStandingDelta(playerId, batch);
            return;
          }
          handlePlatformDataCollectionError(putErr, markStandingsCollectionDisabled);
          if (isStandingsCollectionDisabled()) {
            inFlightStandingDeltaByPlayer.delete(playerId);
            pendingStandingDeltasByPlayer.delete(playerId);
            return;
          }
          throw putErr;
        }
      }
      inFlightStandingDeltaByPlayer.delete(playerId);
      mergePendingStandingDelta(playerId, batch);
    } catch {
      inFlightStandingDeltaByPlayer.delete(playerId);
      if (batch && !isStandingsCollectionDisabled()) {
        mergePendingStandingDelta(playerId, batch);
      }
    } finally {
      finishedSync = true;
      inFlightStandingDeltaByPlayer.delete(playerId);
      if (activeRun && standingSyncInFlightByPlayer.get(playerId) === activeRun) {
        standingSyncInFlightByPlayer.delete(playerId);
      }
      if (standingFlushedOk) {
        standingWriteFailuresByPlayer.delete(playerId);
      }
      if (!isStandingsCollectionDisabled() && pendingStandingDeltasByPlayer.has(playerId)) {
        const retryDelayMs = standingFlushedOk
          ? 350
          : (() => {
              const failures = (standingWriteFailuresByPlayer.get(playerId) || 0) + 1;
              standingWriteFailuresByPlayer.set(playerId, failures);
              return Math.min(5000, 600 * Math.pow(2, Math.min(3, failures - 1)));
            })();
        const timer = setTimeout(() => {
          void flushPlayerStandingToPlatformDataAsync(playerId);
        }, retryDelayMs);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  activeRun = run;
  if (!finishedSync) {
    standingSyncInFlightByPlayer.set(playerId, run);
  }
  return run;
}
