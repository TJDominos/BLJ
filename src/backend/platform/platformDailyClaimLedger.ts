import { PlatformDataError } from "@randseed/server-sdk";
import { dayKeyToNum, numToDayKey } from "./constantsAndTime";
import {
  PLATFORM_READ_TIMEOUT,
  PLAYER_DAILY_CLAIMS_COLLECTION,
  type PlayerDailyClaimRecord,
  ensureDailyClaimsGameDataSchema,
  isDailyClaimsCollectionDisabled,
  markGameDataDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import { cleanPositiveInt } from "./platformLedgerStore";

export interface ConfirmedCloudDailyClaim {
  claimDayNum: number;
  revision: number;
  deleted: boolean;
}

export const confirmedCloudDailyClaimByPlayer = new Map<string, ConfirmedCloudDailyClaim>();
const pendingDailyClaimDayByPlayer = new Map<string, number>();
const inFlightDailyClaimDayByPlayer = new Map<string, number>();
const dailyClaimSyncInFlightByPlayer = new Map<string, Promise<void>>();
const dailyClaimMutationVersionByPlayer = new Map<string, number>();

function bumpDailyClaimMutationVersion(playerId: string): number {
  const next = (dailyClaimMutationVersionByPlayer.get(playerId) || 0) + 1;
  dailyClaimMutationVersionByPlayer.set(playerId, next);
  return next;
}

function updateConfirmedDailyClaimIfNotStale(
  playerId: string,
  incoming: ConfirmedCloudDailyClaim
): boolean {
  const existing = confirmedCloudDailyClaimByPlayer.get(playerId);
  if (existing) {
    if (incoming.revision < existing.revision) return false;
    if (incoming.revision === existing.revision) {
      if (!existing.deleted && existing.claimDayNum > 0 && (incoming.deleted || incoming.claimDayNum < existing.claimDayNum)) {
        return false;
      }
    }
  }
  confirmedCloudDailyClaimByPlayer.set(playerId, incoming);
  return true;
}

export function resetDailyClaimLedgerStateForTests(): void {
  confirmedCloudDailyClaimByPlayer.clear();
  pendingDailyClaimDayByPlayer.clear();
  inFlightDailyClaimDayByPlayer.clear();
  dailyClaimSyncInFlightByPlayer.clear();
  dailyClaimMutationVersionByPlayer.clear();
}

export function getConfirmedClaimDayKey(playerId: string): string | undefined {
  const confirmedNum = confirmedCloudDailyClaimByPlayer.get(playerId)?.claimDayNum || 0;
  const inFlightNum = inFlightDailyClaimDayByPlayer.get(playerId) || 0;
  const pendingNum = pendingDailyClaimDayByPlayer.get(playerId) || 0;
  return numToDayKey(Math.max(confirmedNum, inFlightNum, pendingNum));
}

export async function readPlayerDailyClaimFromCloud(
  cleanId: string,
  budgetMs = 1200
): Promise<void> {
  if (isDailyClaimsCollectionDisabled()) return;
  const readStartVersion = dailyClaimMutationVersionByPlayer.get(cleanId) || 0;
  const deadlineMs = Date.now() + Math.max(150, budgetMs);
  try {
    const claimSchemaOk = await readWithTimeout(
      ensureDailyClaimsGameDataSchema(),
      Math.max(1, deadlineMs - Date.now())
    );
    const remainingMs = deadlineMs - Date.now();
    if (claimSchemaOk === true && remainingMs > 20) {
      const claimRec = await readWithTimeout(
        randseedPlatformClient.data.get<PlayerDailyClaimRecord>(
          PLAYER_DAILY_CLAIMS_COLLECTION,
          cleanId
        ),
        remainingMs
      );
      if (claimRec !== PLATFORM_READ_TIMEOUT) {
        const mutatedDuringRead =
          (dailyClaimMutationVersionByPlayer.get(cleanId) || 0) !== readStartVersion;
        if (claimRec && !claimRec.deleted && claimRec.value) {
          const claimDayNum = cleanPositiveInt(claimRec.value.claimDayNum);
          const claimRev = typeof claimRec.revision === "number" ? claimRec.revision : 0;
          updateConfirmedDailyClaimIfNotStale(cleanId, {
            claimDayNum,
            revision: claimRev,
            deleted: false,
          });
        } else if (!mutatedDuringRead && (claimRec === null || claimRec.deleted)) {
          updateConfirmedDailyClaimIfNotStale(cleanId, {
            claimDayNum: 0,
            revision: typeof claimRec?.revision === "number" ? claimRec.revision : 0,
            deleted: Boolean(claimRec?.deleted),
          });
        }
      }
    }
  } catch (err) {
    if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
      markGameDataDisabled();
    }
  }
}

export function queuePlayerDailyClaimFlush(playerId: string, claimDayKey: string): void {
  const claimDayNum = dayKeyToNum(claimDayKey);
  if (claimDayNum <= 0) return;
  bumpDailyClaimMutationVersion(playerId);
  const queued = pendingDailyClaimDayByPlayer.get(playerId) || 0;
  if (claimDayNum > queued) {
    pendingDailyClaimDayByPlayer.set(playerId, claimDayNum);
  }
  void flushPlayerDailyClaimToPlatformDataAsync(playerId);
}

export async function flushPlayerDailyClaimToPlatformDataAsync(playerId: string): Promise<void> {
  if (isDailyClaimsCollectionDisabled()) return;
  if (dailyClaimSyncInFlightByPlayer.has(playerId)) {
    return dailyClaimSyncInFlightByPlayer.get(playerId);
  }
  if (!pendingDailyClaimDayByPlayer.has(playerId)) return;

  let finishedSync = false;
  let activeRun: Promise<void> | null = null;
  const run = (async () => {
    let flushedOk = false;
    let targetClaimDayNum = 0;
    try {
      targetClaimDayNum = pendingDailyClaimDayByPlayer.get(playerId) || 0;
      if (!targetClaimDayNum) {
        flushedOk = true;
        return;
      }
      pendingDailyClaimDayByPlayer.delete(playerId);
      inFlightDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);

      const schemaOk = await ensureDailyClaimsGameDataSchema();
      if (!schemaOk) {
        inFlightDailyClaimDayByPlayer.delete(playerId);
        if (!isDailyClaimsCollectionDisabled()) {
          const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
          if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
        }
        return;
      }

      const baseIdem = `dc_${playerId.slice(0, 32)}_${targetClaimDayNum}`.replace(
        /[^A-Za-z0-9._:-]/g,
        "_"
      );

      for (let attempt = 0; attempt < 3; attempt++) {
        let confirmed = confirmedCloudDailyClaimByPlayer.get(playerId);
        if (!confirmed) {
          const fetched = await readWithTimeout(
            randseedPlatformClient.data.get<PlayerDailyClaimRecord>(
              PLAYER_DAILY_CLAIMS_COLLECTION,
              playerId
            ),
            1500
          );
          if (fetched === PLATFORM_READ_TIMEOUT) {
            inFlightDailyClaimDayByPlayer.delete(playerId);
            const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
            if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
            return;
          }
          confirmed = {
            claimDayNum:
              fetched && !fetched.deleted && fetched.value
                ? cleanPositiveInt(fetched.value.claimDayNum)
                : 0,
            revision: typeof fetched?.revision === "number" ? fetched.revision : 0,
            deleted: Boolean(fetched?.deleted),
          };
          updateConfirmedDailyClaimIfNotStale(playerId, confirmed);
          confirmed = confirmedCloudDailyClaimByPlayer.get(playerId) || confirmed;
        }

        if (!confirmed.deleted && confirmed.claimDayNum >= targetClaimDayNum) {
          flushedOk = true;
          return;
        }

        const value: PlayerDailyClaimRecord = {
          claimDayNum: targetClaimDayNum,
          updatedAtMs: Date.now(),
        };
        const idemKey = attempt === 0 ? baseIdem : `${baseIdem}_c${attempt}`;
        try {
          const receipt = await randseedPlatformClient.data.put<PlayerDailyClaimRecord>({
            idempotencyKey: idemKey,
            collection: PLAYER_DAILY_CLAIMS_COLLECTION,
            id: playerId,
            expectedRevision: confirmed.revision,
            value,
          });
          const newRev = receipt?.items?.[0]?.revision;
          inFlightDailyClaimDayByPlayer.delete(playerId);
          updateConfirmedDailyClaimIfNotStale(playerId, {
            claimDayNum: targetClaimDayNum,
            revision: typeof newRev === "number" ? newRev : confirmed.revision + 1,
            deleted: false,
          });
          bumpDailyClaimMutationVersion(playerId);
          flushedOk = true;
          return;
        } catch (putErr) {
          if (
            putErr instanceof PlatformDataError &&
            (putErr.status === 409 || putErr.code === "DATA_REVISION_CONFLICT")
          ) {
            const latest = await readWithTimeout(
              randseedPlatformClient.data.get<PlayerDailyClaimRecord>(
                PLAYER_DAILY_CLAIMS_COLLECTION,
                playerId
              ),
              1500
            );
            if (latest === PLATFORM_READ_TIMEOUT) {
              inFlightDailyClaimDayByPlayer.delete(playerId);
              const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
              if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
              return;
            }
            const latestDay =
              latest && !latest.deleted && latest.value
                ? cleanPositiveInt(latest.value.claimDayNum)
                : 0;
            const latestRev = typeof latest?.revision === "number" ? latest.revision : 0;
            updateConfirmedDailyClaimIfNotStale(playerId, {
              claimDayNum: latestDay,
              revision: latestRev,
              deleted: Boolean(latest?.deleted),
            });
            if (!latest?.deleted && latestDay >= targetClaimDayNum) {
              flushedOk = true;
              return;
            }
            continue;
          }
          if (putErr instanceof PlatformDataError && putErr.code === "GAME_DATA_DISABLED") {
            markGameDataDisabled();
            return;
          }
          throw putErr;
        }
      }
    } catch {
      inFlightDailyClaimDayByPlayer.delete(playerId);
      if (targetClaimDayNum > 0 && !isDailyClaimsCollectionDisabled()) {
        const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
        if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
      }
    } finally {
      finishedSync = true;
      inFlightDailyClaimDayByPlayer.delete(playerId);
      if (activeRun && dailyClaimSyncInFlightByPlayer.get(playerId) === activeRun) {
        dailyClaimSyncInFlightByPlayer.delete(playerId);
      }
      if (
        flushedOk &&
        !isDailyClaimsCollectionDisabled() &&
        pendingDailyClaimDayByPlayer.has(playerId)
      ) {
        const timer = setTimeout(() => {
          void flushPlayerDailyClaimToPlatformDataAsync(playerId);
        }, 350);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  activeRun = run;
  if (!finishedSync) {
    dailyClaimSyncInFlightByPlayer.set(playerId, run);
  }
  return run;
}
