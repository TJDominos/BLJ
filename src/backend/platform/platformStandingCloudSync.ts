import { PlatformDataError, PlatformDataTransportError } from "@randseed/server-sdk";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import {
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
  isStandingsCollectionDisabled,
  markGameDataDisabled,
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
const standingSyncInFlightByPlayer = new Map<string, Promise<void>>();

export function hasPendingStandingSync(playerId: string): boolean {
  return (
    pendingStandingDeltasByPlayer.has(playerId) ||
    standingSyncInFlightByPlayer.has(playerId)
  );
}

export async function awaitPendingStandingFlush(
  playerId: string,
  timeoutMs = 450
): Promise<void> {
  if (!hasPendingStandingSync(playerId)) return;
  const flushPromise = standingSyncInFlightByPlayer.get(playerId) ?? flushPlayerStandingToPlatformDataAsync(playerId);
  await readWithTimeout(flushPromise, Math.max(50, timeoutMs));
}

export function mergePendingStandingDelta(playerId: string, delta: PendingStandingDelta): void {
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
  const run = (async () => {
    let standingFlushedOk = false;
    const batch = pendingStandingDeltasByPlayer.get(playerId);
    if (!batch) return;
    pendingStandingDeltasByPlayer.delete(playerId);

    const hasBusinessDelta =
      batch.walletDelta !== 0 ||
      batch.handsPlayedDelta !== 0 ||
      batch.handsWonDelta !== 0 ||
      batch.blackjacksDelta !== 0 ||
      batch.netProfitDelta !== 0;

    if (!hasBusinessDelta && !batch.isInitialCreate) return;

    try {
      const schemaOk = await ensureBlackjackGameDataSchema();
      if (!schemaOk) {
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
            standingFlushedOk = true;
            return;
          }
          expectedRevision = confirmed.revision;
          standingValue = {
            season: confirmed.value.season || 1,
            walletCoins: Math.max(0, cleanSignedInt(confirmed.value.walletCoins + batch.walletDelta)),
            handsPlayed: Math.max(
              0,
              cleanPositiveInt(confirmed.value.handsPlayed + batch.handsPlayedDelta)
            ),
            handsWon: Math.max(0, cleanPositiveInt(confirmed.value.handsWon + batch.handsWonDelta)),
            blackjacks: Math.max(
              0,
              cleanPositiveInt(confirmed.value.blackjacks + batch.blackjacksDelta)
            ),
            netProfit: cleanSignedInt(confirmed.value.netProfit + batch.netProfitDelta),
            updatedAtMs: Math.max(Date.now(), cleanPositiveInt(confirmed.value.updatedAtMs) + 1),
          };
        } else if (batch.isInitialCreate || (confirmed && confirmed.deleted)) {
          expectedRevision = confirmed ? confirmed.revision : 0;
          const initialBase = batch.isInitialCreate ? batch.baseCoinsIfCreate : DEFAULT_GAME_COINS;
          standingValue = {
            season: 1,
            walletCoins: Math.max(0, cleanSignedInt(initialBase + batch.walletDelta)),
            handsPlayed: Math.max(0, cleanPositiveInt(batch.handsPlayedDelta)),
            handsWon: Math.max(0, cleanPositiveInt(batch.handsWonDelta)),
            blackjacks: Math.max(0, cleanPositiveInt(batch.blackjacksDelta)),
            netProfit: cleanSignedInt(batch.netProfitDelta),
            updatedAtMs: Math.max(Date.now(), cleanPositiveInt(batch.updatedAtMs)),
          };
        } else {
          const fetched = await readWithTimeout(
            randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
              PLAYER_STANDINGS_COLLECTION,
              playerId
            ),
            PLATFORM_DATA_READ_TIMEOUT_MS
          );
          if (fetched === PLATFORM_READ_TIMEOUT) {
            mergePendingStandingDelta(playerId, batch);
            return;
          }
          if (fetched && !fetched.deleted && fetched.value) {
            confirmedCloudStandingByPlayer.set(playerId, {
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
            confirmedCloudStandingByPlayer.set(playerId, {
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
          confirmedCloudStandingByPlayer.set(playerId, {
            value: standingValue,
            revision: resolvedRev,
            deleted: false,
          });
          const cur = inMemoryPlayerAccountLedger.get(playerId);
          if (cur) cur.revision = resolvedRev;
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
              confirmedCloudStandingByPlayer.set(playerId, {
                value: latestVal,
                revision: latestRev,
                deleted: false,
              });
              if (!hasBusinessDelta) {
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
                standingFlushedOk = true;
                return;
              }
              continue;
            }
            if (latest && latest.deleted) {
              confirmedCloudStandingByPlayer.set(playerId, {
                value: null,
                revision: typeof latest.revision === "number" ? latest.revision : 0,
                deleted: true,
              });
              continue;
            }
            mergePendingStandingDelta(playerId, batch);
            return;
          }
          if (putErr instanceof PlatformDataError && putErr.code === "GAME_DATA_DISABLED") {
            markGameDataDisabled();
            return;
          }
          throw putErr;
        }
      }
      mergePendingStandingDelta(playerId, batch);
    } catch {
      if (!isStandingsCollectionDisabled()) {
        mergePendingStandingDelta(playerId, batch);
      }
    } finally {
      finishedSync = true;
      if (standingSyncInFlightByPlayer.get(playerId) === run) {
        standingSyncInFlightByPlayer.delete(playerId);
      }
      if (
        standingFlushedOk &&
        !isStandingsCollectionDisabled() &&
        pendingStandingDeltasByPlayer.has(playerId)
      ) {
        const timer = setTimeout(() => {
          void flushPlayerStandingToPlatformDataAsync(playerId);
        }, 350);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  if (!finishedSync) {
    standingSyncInFlightByPlayer.set(playerId, run);
  }
  return run;
}
