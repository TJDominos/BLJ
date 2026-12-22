import { PlatformDataError, PlatformDataTransportError } from "@randseed/server-sdk";
import { deterministicTimestampMs } from "./constantsAndTime";
import {
  cleanPositiveInt,
  ensureLocalAdapterHydrated,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  notifyLocalAdapterSaved,
} from "./platformLedgerStore";
import {
  DEFAULT_ROUND_HISTORY_PAGE_SIZE,
  loadAllPlayerRoundHistoryAndAggregates,
  recordPlayerRoundHistoryEntry,
} from "./platformRoundHistoryLedger";
import {
  PLATFORM_READ_TIMEOUT,
  getPlatformDataInterceptorEpoch,
  isGameDataDisabled,
  markGameDataDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import {
  type DurablePlayerCareerDoc,
  PLAYER_CAREER_HISTORY_COLLECTION,
  PLAYER_CAREER_HISTORY_SCHEMA,
  addCareerAggregates,
  buildSettledRoundCareerDelta,
  careerSnapshotToDoc,
  createEmptyPlayerCareerAggregates,
  docToCareerSnapshot,
  mergeCareerRoundLists,
  mergeCareerSnapshots,
  resolveEarliestTimestamp,
} from "./platformCareerHelpers";
import type {
  ArchivedRoundPayload,
  ArchivedTournamentPayload,
  PlayerCareerAggregates,
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerStandingSummary,
  RoyalBlackjackRoomState,
} from "./types";

export {
  PLAYER_CAREER_HISTORY_COLLECTION,
  PLAYER_CAREER_HISTORY_SCHEMA,
  addCareerAggregates,
  createEmptyPlayerCareerAggregates,
  mergeCareerRoundLists,
  mergeCareerSnapshots,
};

interface PendingCareerDelta {
  aggregatesDelta: PlayerCareerAggregates;
  newRounds: PlayerCareerRoundRecord[];
  updatedAtMs: number;
}

let careerSchemaRegistered = false;
let careerCollectionDisabled = false;
let careerSchemaInFlight: Promise<boolean> | null = null;
let careerTransportBackoffUntilMs = 0;
let lastObservedInterceptorEpoch = -1;

const pendingDeltaByPlayer = new Map<string, PendingCareerDelta>();
const flushInFlightByPlayer = new Map<string, Promise<void>>();
const recordedRoundKeysByPlayer = new Map<string, Set<string>>();
const recordedTournamentKeysByPlayer = new Map<string, Set<string>>();

function syncInterceptorEpoch(): void {
  const curEpoch = getPlatformDataInterceptorEpoch();
  if (curEpoch !== lastObservedInterceptorEpoch) {
    lastObservedInterceptorEpoch = curEpoch;
    careerSchemaRegistered = false;
    careerCollectionDisabled = false;
    careerSchemaInFlight = null;
    careerTransportBackoffUntilMs = 0;
  }
}

export function isCareerHistoryCollectionDisabled(): boolean {
  syncInterceptorEpoch();
  return isGameDataDisabled() || careerCollectionDisabled;
}

export function resetCareerHistoryLedgerForTests(): void {
  inMemoryPlayerCareerByPlayer.clear();
  pendingDeltaByPlayer.clear();
  flushInFlightByPlayer.clear();
  recordedRoundKeysByPlayer.clear();
  recordedTournamentKeysByPlayer.clear();
  careerSchemaRegistered = false;
  careerCollectionDisabled = false;
  careerSchemaInFlight = null;
  careerTransportBackoffUntilMs = 0;
  lastObservedInterceptorEpoch = getPlatformDataInterceptorEpoch();
}

export async function ensurePlayerCareerHistorySchema(): Promise<boolean> {
  syncInterceptorEpoch();
  if (isCareerHistoryCollectionDisabled()) return false;
  if (careerSchemaRegistered) return true;
  if (Date.now() < careerTransportBackoffUntilMs) return false;
  if (careerSchemaInFlight) return careerSchemaInFlight;
  careerSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        PLAYER_CAREER_HISTORY_COLLECTION,
        PLAYER_CAREER_HISTORY_SCHEMA
      );
      careerSchemaRegistered = true;
      return true;
    } catch (err) {
      if (err instanceof PlatformDataError) {
        if (err.code === "GAME_DATA_DISABLED") markGameDataDisabled();
        else if (!err.retryable && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          careerCollectionDisabled = true;
        }
      } else if (err instanceof PlatformDataTransportError || err instanceof Error) {
        careerTransportBackoffUntilMs = Date.now() + 5000;
      }
      return false;
    } finally {
      careerSchemaInFlight = null;
    }
  })();
  return careerSchemaInFlight;
}

export async function loadDurablePlayerCareerHistory(
  playerId: string,
  budgetMs = 900
): Promise<PlayerCareerSnapshot | null> {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || cleanId.startsWith("bot_")) return null;
  const cached = inMemoryPlayerCareerByPlayer.get(cleanId) || null;
  if (isCareerHistoryCollectionDisabled()) {
    return cached ? structuredClone(cached) : null;
  }

  const deadlineMs = Date.now() + Math.max(150, budgetMs);
  try {
    const schemaOk = await readWithTimeout(ensurePlayerCareerHistorySchema(), Math.max(1, deadlineMs - Date.now()));
    const remainingMs = deadlineMs - Date.now();
    if (schemaOk !== true || remainingMs <= 20) return cached ? structuredClone(cached) : null;
    const rec = await readWithTimeout(
      randseedPlatformClient.data.get<DurablePlayerCareerDoc>(PLAYER_CAREER_HISTORY_COLLECTION, cleanId),
      remainingMs
    );
    if (rec === PLATFORM_READ_TIMEOUT) return cached ? structuredClone(cached) : null;
    if (rec && !rec.deleted && rec.value) {
      const cloudSnap = docToCareerSnapshot(rec.value);
      const merged = mergeCareerSnapshots(cloudSnap, cached);
      inMemoryPlayerCareerByPlayer.set(cleanId, merged);
      return structuredClone(merged);
    }
    return cached ? structuredClone(cached) : null;
  } catch (err) {
    if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
      markGameDataDisabled();
    }
    return cached ? structuredClone(cached) : null;
  }
}

export async function hydratePlayerCareerHistoryIntoState(
  state: RoyalBlackjackRoomState,
  playerId: string,
  standingFallback?: PlayerStandingSummary | null,
  budgetMs = 1200
): Promise<PlayerCareerSnapshot | null> {
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || cleanId.startsWith("bot_")) return null;
  const [loadedCareerDoc, fullRoundsScan] = await Promise.all([
    loadDurablePlayerCareerHistory(cleanId, budgetMs),
    loadAllPlayerRoundHistoryAndAggregates(cleanId, budgetMs),
  ]);
  const existing = state.playerCareerByPlayer?.[cleanId] || null;
  const fullScanSnap: PlayerCareerSnapshot | null =
    fullRoundsScan.totalCount > 0
      ? {
          aggregates: fullRoundsScan.aggregates,
          recentRounds: fullRoundsScan.rounds.slice(0, DEFAULT_ROUND_HISTORY_PAGE_SIZE),
          ...(fullRoundsScan.firstRecordedRoundTs
            ? { firstRecordedRoundTs: fullRoundsScan.firstRecordedRoundTs }
            : {}),
          totalRecordedRoundsCount: fullRoundsScan.totalCount,
          roundsNextCursor: fullRoundsScan.firstPageNextCursor,
          updatedAtMs: deterministicTimestampMs(state),
        }
      : null;

  if (!loadedCareerDoc && !fullScanSnap && !existing && !standingFallback) return null;

  const docAndScanMerged = mergeCareerSnapshots(fullScanSnap, loadedCareerDoc, standingFallback);
  const merged = mergeCareerSnapshots(docAndScanMerged, existing, standingFallback);
  if (!state.playerCareerByPlayer) state.playerCareerByPlayer = {};
  state.playerCareerByPlayer[cleanId] = merged;
  inMemoryPlayerCareerByPlayer.set(cleanId, merged);
  return merged;
}

function mergePendingCareerDelta(playerId: string, delta: PendingCareerDelta, prependNew: boolean): void {
  const existing = pendingDeltaByPlayer.get(playerId);
  if (!existing) {
    pendingDeltaByPlayer.set(playerId, {
      aggregatesDelta: { ...delta.aggregatesDelta },
      newRounds: [...delta.newRounds],
      updatedAtMs: delta.updatedAtMs,
    });
    return;
  }
  existing.aggregatesDelta = prependNew
    ? addCareerAggregates(existing.aggregatesDelta, delta.aggregatesDelta)
    : addCareerAggregates(delta.aggregatesDelta, existing.aggregatesDelta);
  existing.newRounds = prependNew
    ? mergeCareerRoundLists(delta.newRounds, existing.newRounds)
    : mergeCareerRoundLists(existing.newRounds, delta.newRounds);
  existing.updatedAtMs = Math.max(existing.updatedAtMs, delta.updatedAtMs);
}

function queueReenqueue(playerId: string, batch: PendingCareerDelta): void {
  mergePendingCareerDelta(playerId, batch, false);
}

function queuePlayerCareerDelta(playerId: string, delta: PendingCareerDelta): void {
  mergePendingCareerDelta(playerId, delta, true);
  void flushPlayerCareerToPlatformDataAsync(playerId);
}

export async function flushPlayerCareerToPlatformDataAsync(playerId: string): Promise<void> {
  if (isCareerHistoryCollectionDisabled()) return;
  if (flushInFlightByPlayer.has(playerId)) {
    return flushInFlightByPlayer.get(playerId);
  }
  if (!pendingDeltaByPlayer.has(playerId)) return;

  let finishedSync = false;
  const run = (async () => {
    let flushedOk = false;
    try {
      let drainLoops = 0;
      while (pendingDeltaByPlayer.has(playerId) && drainLoops < 4) {
        drainLoops += 1;
        const batch = pendingDeltaByPlayer.get(playerId);
        if (!batch) break;
        pendingDeltaByPlayer.delete(playerId);

        const schemaOk = await ensurePlayerCareerHistorySchema();
        if (!schemaOk) {
          if (!isCareerHistoryCollectionDisabled()) queueReenqueue(playerId, batch);
          return;
        }
        const baseIdem = `ch_${playerId.slice(0, 30)}_${batch.updatedAtMs}_${Math.random().toString(36).slice(2, 7)}`.replace(/[^A-Za-z0-9._:-]/g, "_");
        let batchCommitted = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          const existing = await readWithTimeout(
            randseedPlatformClient.data.get<DurablePlayerCareerDoc>(PLAYER_CAREER_HISTORY_COLLECTION, playerId),
            1500
          );
          if (existing === PLATFORM_READ_TIMEOUT) {
            queueReenqueue(playerId, batch);
            return;
          }
          const expectedRevision = typeof existing?.revision === "number" ? existing.revision : 0;
          const remoteSnap =
            existing && !existing.deleted && existing.value
              ? docToCareerSnapshot(existing.value)
              : { aggregates: createEmptyPlayerCareerAggregates(), recentRounds: [], updatedAtMs: 0 };

          const remoteRoundIds = new Set(remoteSnap.recentRounds.map((r) => r.id));
          const unappliedNewRounds = batch.newRounds.filter((r) => !remoteRoundIds.has(r.id));
          const hasTournamentDelta =
            batch.aggregatesDelta.tournamentsEntered > 0 ||
            batch.aggregatesDelta.tournamentsWon > 0 ||
            batch.aggregatesDelta.tournamentPrizeCoinsWon !== 0;

          if (batch.newRounds.length > 0 && unappliedNewRounds.length === 0 && !hasTournamentDelta) {
            batchCommitted = true;
            flushedOk = true;
            break;
          }

          const mergedRounds = mergeCareerRoundLists(batch.newRounds, remoteSnap.recentRounds);
          const minBatchRoundTs = batch.newRounds.reduce(
            (min, r) => (r.timestamp > 0 && (min === 0 || r.timestamp < min) ? r.timestamp : min),
            0
          );
          const nextSnap: PlayerCareerSnapshot = {
            aggregates: addCareerAggregates(remoteSnap.aggregates, batch.aggregatesDelta),
            recentRounds: mergedRounds,
            firstRecordedRoundTs: resolveEarliestTimestamp(
              remoteSnap.firstRecordedRoundTs,
              minBatchRoundTs || batch.updatedAtMs
            ),
            updatedAtMs: Math.max(Date.now(), remoteSnap.updatedAtMs + 1, batch.updatedAtMs),
          };

          try {
            await randseedPlatformClient.data.put<DurablePlayerCareerDoc>({
              idempotencyKey: attempt === 0 ? baseIdem : `${baseIdem}_c${attempt}`,
              collection: PLAYER_CAREER_HISTORY_COLLECTION,
              id: playerId,
              expectedRevision,
              value: careerSnapshotToDoc(nextSnap),
            });
            const curLocal = inMemoryPlayerCareerByPlayer.get(playerId);
            inMemoryPlayerCareerByPlayer.set(
              playerId,
              mergeCareerSnapshots(nextSnap, curLocal, curLocal?.standingFallback)
            );
            batchCommitted = true;
            flushedOk = true;
            break;
          } catch (putErr) {
            if (
              putErr instanceof PlatformDataError &&
              (putErr.status === 409 || putErr.code === "DATA_REVISION_CONFLICT")
            ) {
              continue;
            }
            if (putErr instanceof PlatformDataError && putErr.code === "GAME_DATA_DISABLED") {
              markGameDataDisabled();
              return;
            }
            throw putErr;
          }
        }
        if (!batchCommitted) {
          queueReenqueue(playerId, batch);
          return;
        }
      }
    } catch {
      // Pending delta remains in memory / local ledger for retry
    } finally {
      finishedSync = true;
      if (flushInFlightByPlayer.get(playerId) === run) {
        flushInFlightByPlayer.delete(playerId);
      }
      if (flushedOk && !isCareerHistoryCollectionDisabled() && pendingDeltaByPlayer.has(playerId)) {
        const timer = setTimeout(() => {
          void flushPlayerCareerToPlatformDataAsync(playerId);
        }, 350);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  if (!finishedSync) {
    flushInFlightByPlayer.set(playerId, run);
  }
  return run;
}

export function recordSettledRoundToPlayerCareer(
  state: RoyalBlackjackRoomState,
  round: ArchivedRoundPayload
): void {
  ensureLocalAdapterHydrated();
  if (!round || !round.roundId || !Array.isArray(round.seatResults)) return;

  const seatsByPlayer = new Map<string, ArchivedRoundPayload["seatResults"]>();
  for (const sr of round.seatResults) {
    const pid = typeof sr?.userId === "string" ? sr.userId.trim() : "";
    if (!pid || pid.startsWith("bot_")) continue;
    const list = seatsByPlayer.get(pid) || [];
    list.push(sr);
    seatsByPlayer.set(pid, list);
  }
  if (seatsByPlayer.size === 0) return;

  if (!state.playerCareerByPlayer) state.playerCareerByPlayer = {};
  const srvMs = typeof state.lastServerTimeMs === "number" && Number.isFinite(state.lastServerTimeMs) ? Math.trunc(state.lastServerTimeMs) : 0;
  const nowMs = Math.max(srvMs, cleanPositiveInt(round.timestamp));
  let changedAny = false;

  for (const [pid, mySeats] of seatsByPlayer.entries()) {
    let seen = recordedRoundKeysByPlayer.get(pid);
    if (!seen) {
      seen = new Set<string>();
      recordedRoundKeysByPlayer.set(pid, seen);
    }
    const alreadySynced = seen.has(round.roundId);
    const existingStateSnap = state.playerCareerByPlayer[pid];
    if (existingStateSnap?.recentRounds.some((r) => r.id === round.roundId)) continue;

    const { delta, careerRound } = buildSettledRoundCareerDelta({
      playerId: pid,
      roundId: round.roundId,
      tableId: round.tableId,
      tableName: round.tableName,
      tableMode: round.tableMode,
      tableMinBet: round.tableMinBet,
      timestamp: cleanPositiveInt(round.timestamp) || nowMs,
      dealerScore: round.dealerScore,
      winnings: round.winnings,
      mySeats,
    });

    const baseSnap =
      existingStateSnap ||
      (!alreadySynced ? inMemoryPlayerCareerByPlayer.get(pid) : undefined) || {
        aggregates: createEmptyPlayerCareerAggregates(),
        recentRounds: [],
        updatedAtMs: 0,
      };
    const memRounds = inMemoryPlayerRoundHistoryByPlayer.get(pid);
    const memHasRound = Boolean(memRounds?.some((r) => r.id === round.roundId));
    const allKnownRoundsCount = Math.max(
      (baseSnap.totalRecordedRoundsCount || 0) + 1,
      alreadySynced || memHasRound ? memRounds?.length || 0 : (memRounds?.length || 0) + 1,
      baseSnap.recentRounds.length + 1
    );
    const nextSnap: PlayerCareerSnapshot = {
      aggregates: addCareerAggregates(baseSnap.aggregates, delta),
      recentRounds: mergeCareerRoundLists([careerRound], baseSnap.recentRounds),
      ...(baseSnap.standingFallback ? { standingFallback: { ...baseSnap.standingFallback } } : {}),
      firstRecordedRoundTs: resolveEarliestTimestamp(baseSnap.firstRecordedRoundTs, careerRound.timestamp),
      totalRecordedRoundsCount: allKnownRoundsCount,
      roundsNextCursor: allKnownRoundsCount > DEFAULT_ROUND_HISTORY_PAGE_SIZE ? `offset:${DEFAULT_ROUND_HISTORY_PAGE_SIZE}` : null,
      updatedAtMs: nowMs,
    };

    state.playerCareerByPlayer[pid] = nextSnap;
    if (!alreadySynced) {
      seen.add(round.roundId);
      inMemoryPlayerCareerByPlayer.set(pid, nextSnap);
      recordPlayerRoundHistoryEntry(pid, careerRound);
      changedAny = true;
      queuePlayerCareerDelta(pid, { aggregatesDelta: delta, newRounds: [careerRound], updatedAtMs: nowMs });
    }
  }
  if (changedAny) notifyLocalAdapterSaved();
}

export function recordTournamentFinishToPlayerCareer(
  state: RoyalBlackjackRoomState,
  payload: ArchivedTournamentPayload
): void {
  ensureLocalAdapterHydrated();
  const rec = payload?.record;
  if (!rec) return;
  const tKey = `${payload.tableId}:${rec.id}:${rec.timestamp}`;
  const participants = new Set<string>(payload.participantIds || []);
  const winners = Array.isArray(rec.winners) ? rec.winners : [];
  for (const w of winners) if (w?.userId) participants.add(w.userId);
  if (!state.playerCareerByPlayer) state.playerCareerByPlayer = {};
  const srvMs = typeof state.lastServerTimeMs === "number" && Number.isFinite(state.lastServerTimeMs) ? Math.trunc(state.lastServerTimeMs) : 0;
  const nowMs = Math.max(srvMs, cleanPositiveInt(rec.timestamp));
  const ticketPrice = cleanPositiveInt(rec.ticketPrice);
  let changedAny = false;

  for (const rawPid of participants) {
    const pid = (rawPid || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    let seen = recordedTournamentKeysByPlayer.get(pid);
    if (!seen) {
      seen = new Set<string>();
      recordedTournamentKeysByPlayer.set(pid, seen);
    }
    if (seen.has(tKey)) continue;
    seen.add(tKey);

    const winnerIdx = winners.findIndex((w) => w.userId === pid);
    const prizeCoins = winnerIdx >= 0 ? cleanPositiveInt(winners[winnerIdx]?.prizeCoins) : 0;
    const delta = createEmptyPlayerCareerAggregates();
    delta.tournamentsEntered = 1;
    delta.tournamentsWon = winnerIdx === 0 || prizeCoins > 0 ? 1 : 0;
    delta.tournamentPrizeCoinsWon = prizeCoins - ticketPrice;

    const baseSnap = state.playerCareerByPlayer[pid] || inMemoryPlayerCareerByPlayer.get(pid) || {
      aggregates: createEmptyPlayerCareerAggregates(),
      recentRounds: [],
      updatedAtMs: 0,
    };
    const nextSnap: PlayerCareerSnapshot = {
      ...baseSnap,
      aggregates: addCareerAggregates(baseSnap.aggregates, delta),
      recentRounds: [...baseSnap.recentRounds],
      updatedAtMs: nowMs,
    };
    state.playerCareerByPlayer[pid] = nextSnap;
    inMemoryPlayerCareerByPlayer.set(pid, nextSnap);
    changedAny = true;
    queuePlayerCareerDelta(pid, { aggregatesDelta: delta, newRounds: [], updatedAtMs: nowMs });
  }
  if (changedAny) notifyLocalAdapterSaved();
}
