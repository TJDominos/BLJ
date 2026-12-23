import {
  PlatformDataError,
  PlatformDataTransportError,
  type GameDataSchema,
} from "@randseed/server-sdk";
import {
  cleanPositiveInt,
  cleanSignedInt,
  ensureLocalAdapterHydrated,
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  notifyLocalAdapterSaved,
} from "./platformLedgerStore";
import {
  PLATFORM_READ_TIMEOUT,
  getPlatformDataInterceptorEpoch,
  isGameDataDisabled,
  markGameDataDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import {
  addCareerAggregates,
  buildSettledRoundCareerDelta,
  createEmptyPlayerCareerAggregates,
  resolveEarliestTimestamp,
} from "./platformCareerHelpers";
import { paginateMemoryList } from "./platformPurchaseHistoryHelpers";
import type { PlayerCareerAggregates, PlayerCareerRoundRecord } from "./playerCareerTypes";

export const PLAYER_ROUND_HISTORY_COLLECTION = "playerRoundHistory";
export const DEFAULT_ROUND_HISTORY_PAGE_SIZE = 20;
const MAX_ROUND_QUERY_PAGES = 20;
const ROUND_QUERY_BATCH_LIMIT = 100;
const MAX_IN_MEMORY_ROUNDS_PER_PLAYER = 2000;
const MAX_SEAT_RESULTS_JSON_BYTES = 8 * 1024;

export const PLAYER_ROUND_HISTORY_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    playerId: "string",
    roundId: "string",
    tableId: "string",
    tableName: "string",
    tableMode: "string",
    tableMinBet: "number",
    result: "string",
    amountWon: "number",
    dealerScore: "number",
    timestamp: "number",
    seatResultsJson: "string",
  },
  indexes: ["playerId", "timestamp"],
  compoundIndexes: [["playerId", "timestamp"]],
};

interface DurablePlayerRoundDoc {
  [key: string]: string | number;
  playerId: string;
  roundId: string;
  tableId: string;
  tableName: string;
  tableMode: string;
  tableMinBet: number;
  result: string;
  amountWon: number;
  dealerScore: number;
  timestamp: number;
  seatResultsJson: string;
}

let roundHistorySchemaRegistered = false;
let roundHistoryCollectionDisabled = false;
let roundHistorySchemaInFlight: Promise<boolean> | null = null;
let roundHistoryTransportBackoffUntilMs = 0;
let lastObservedInterceptorEpoch = -1;

const pendingWriteByDocId = new Map<string, { playerId: string; round: PlayerCareerRoundRecord }>();
const writeInFlightByDocId = new Map<string, Promise<void>>();

function syncInterceptorEpoch(): void {
  const curEpoch = getPlatformDataInterceptorEpoch();
  if (curEpoch !== lastObservedInterceptorEpoch) {
    lastObservedInterceptorEpoch = curEpoch;
    roundHistorySchemaRegistered = false;
    roundHistoryCollectionDisabled = false;
    roundHistorySchemaInFlight = null;
    roundHistoryTransportBackoffUntilMs = 0;
  }
}

export function isRoundHistoryCollectionDisabled(): boolean {
  syncInterceptorEpoch();
  return isGameDataDisabled() || roundHistoryCollectionDisabled;
}

export function resetRoundHistoryLedgerForTests(): void {
  inMemoryPlayerRoundHistoryByPlayer.clear();
  pendingWriteByDocId.clear();
  writeInFlightByDocId.clear();
  roundHistorySchemaRegistered = false;
  roundHistoryCollectionDisabled = false;
  roundHistorySchemaInFlight = null;
  roundHistoryTransportBackoffUntilMs = 0;
  lastObservedInterceptorEpoch = getPlatformDataInterceptorEpoch();
}

export function buildPlayerRoundDocId(playerId: string, roundId: string): string {
  const safePid = (playerId || "p").trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 44);
  const safeRid = (roundId || "r").trim().replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 76);
  return `rh_${safePid}_${safeRid}`.slice(0, 128);
}

export async function ensurePlayerRoundHistorySchema(): Promise<boolean> {
  syncInterceptorEpoch();
  if (isRoundHistoryCollectionDisabled()) return false;
  if (roundHistorySchemaRegistered) return true;
  if (Date.now() < roundHistoryTransportBackoffUntilMs) return false;
  if (roundHistorySchemaInFlight) return roundHistorySchemaInFlight;
  roundHistorySchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        PLAYER_ROUND_HISTORY_COLLECTION,
        PLAYER_ROUND_HISTORY_SCHEMA
      );
      roundHistorySchemaRegistered = true;
      return true;
    } catch (err) {
      if (err instanceof PlatformDataError) {
        if (err.code === "GAME_DATA_DISABLED") {
          markGameDataDisabled();
        } else if (
          !err.retryable &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 408 &&
          err.status !== 429
        ) {
          roundHistoryCollectionDisabled = true;
        }
      } else if (err instanceof PlatformDataTransportError || err instanceof Error) {
        roundHistoryTransportBackoffUntilMs = Date.now() + 5000;
      }
      return false;
    } finally {
      roundHistorySchemaInFlight = null;
    }
  })();
  return roundHistorySchemaInFlight;
}

function serializeSeatResultsBounded(
  seats: PlayerCareerRoundRecord["seatResults"]
): string {
  const safe = Array.isArray(seats) ? seats : [];
  for (let count = safe.length; count >= 0; count--) {
    const json = JSON.stringify(safe.slice(0, count));
    if (Buffer.byteLength(json, "utf8") <= MAX_SEAT_RESULTS_JSON_BYTES) {
      return json;
    }
  }
  return "[]";
}

function docToCareerRound(doc: DurablePlayerRoundDoc): PlayerCareerRoundRecord | null {
  if (!doc || typeof doc.roundId !== "string" || !doc.roundId.trim()) return null;
  let seatResults: PlayerCareerRoundRecord["seatResults"] = [];
  if (typeof doc.seatResultsJson === "string" && doc.seatResultsJson.trim()) {
    try {
      const parsed = JSON.parse(doc.seatResultsJson);
      if (Array.isArray(parsed)) seatResults = parsed;
    } catch {
      seatResults = [];
    }
  }
  const result =
    doc.result === "blackjack" ||
    doc.result === "win" ||
    doc.result === "lose" ||
    doc.result === "push"
      ? doc.result
      : "push";
  return {
    id: doc.roundId.trim(),
    tableId: typeof doc.tableId === "string" && doc.tableId ? doc.tableId : "table_1",
    ...(typeof doc.tableName === "string" && doc.tableName ? { tableName: doc.tableName } : {}),
    tableMode: doc.tableMode === "tournament" ? "tournament" : "regular",
    ...(typeof doc.tableMinBet === "number" && doc.tableMinBet > 0
      ? { tableMinBet: cleanPositiveInt(doc.tableMinBet) }
      : {}),
    result,
    amountWon: cleanSignedInt(doc.amountWon),
    timestamp: cleanPositiveInt(doc.timestamp),
    ...(typeof doc.dealerScore === "number" ? { dealerScore: cleanPositiveInt(doc.dealerScore) } : {}),
    seatResults,
    currency: "Gcoin",
  };
}

export function mergeUnboundedRoundLists(
  ...lists: Array<readonly PlayerCareerRoundRecord[] | undefined>
): PlayerCareerRoundRecord[] {
  const byId = new Map<string, PlayerCareerRoundRecord>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const rec of list) {
      if (!rec || typeof rec.id !== "string" || !rec.id.trim()) continue;
      const id = rec.id.trim();
      const prev = byId.get(id);
      if (!prev || (rec.timestamp || 0) >= (prev.timestamp || 0)) {
        byId.set(id, { ...rec, id });
      }
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
    .slice(0, MAX_IN_MEMORY_ROUNDS_PER_PLAYER);
}

export function computeAggregatesFromRoundRecords(
  playerId: string,
  rounds: readonly PlayerCareerRoundRecord[]
): { aggregates: PlayerCareerAggregates; firstRecordedRoundTs?: number } {
  let aggregates = createEmptyPlayerCareerAggregates();
  let firstTs: number | undefined;

  for (const round of rounds) {
    if (!round) continue;
    firstTs = resolveEarliestTimestamp(firstTs, round.timestamp);
    const mySeats = Array.isArray(round.seatResults)
      ? round.seatResults.filter((s) => !s.userId || s.userId === playerId)
      : [];
    if (mySeats.length === 0) continue;

    const { delta } = buildSettledRoundCareerDelta({
      playerId,
      roundId: round.id,
      tableId: round.tableId,
      tableName: round.tableName || "Table #1",
      tableMode: round.tableMode,
      tableMinBet: round.tableMinBet || 10,
      timestamp: round.timestamp,
      dealerScore: round.dealerScore || 0,
      winnings: { [playerId]: round.amountWon },
      mySeats,
    });
    aggregates = addCareerAggregates(aggregates, delta);
  }

  return { aggregates, firstRecordedRoundTs: firstTs };
}

async function flushRoundRecordToPlatformDataAsync(docId: string): Promise<void> {
  if (isRoundHistoryCollectionDisabled()) return;
  if (writeInFlightByDocId.has(docId)) {
    return writeInFlightByDocId.get(docId);
  }

  let finishedSync = false;
  let activeRun: Promise<void> | null = null;
  const run = (async () => {
    try {
      while (pendingWriteByDocId.has(docId)) {
        const job = pendingWriteByDocId.get(docId)!;
        pendingWriteByDocId.delete(docId);
        const schemaOk = await ensurePlayerRoundHistorySchema();
        if (!schemaOk) return;

        const doc: DurablePlayerRoundDoc = {
          playerId: job.playerId,
          roundId: job.round.id,
          tableId: job.round.tableId || "table_1",
          tableName: job.round.tableName || "Table #1",
          tableMode: job.round.tableMode === "tournament" ? "tournament" : "regular",
          tableMinBet: cleanPositiveInt(job.round.tableMinBet || 10),
          result: job.round.result,
          amountWon: cleanSignedInt(job.round.amountWon),
          dealerScore: cleanPositiveInt(job.round.dealerScore || 0),
          timestamp: cleanPositiveInt(job.round.timestamp),
          seatResultsJson: serializeSeatResultsBounded(job.round.seatResults),
        };
        const idemKey = `rhp_${docId.slice(0, 96)}`.replace(/[^A-Za-z0-9._:-]/g, "_");
        try {
          await randseedPlatformClient.data.put<DurablePlayerRoundDoc>({
            idempotencyKey: idemKey,
            collection: PLAYER_ROUND_HISTORY_COLLECTION,
            id: docId,
            expectedRevision: 0,
            value: doc,
          });
        } catch (putErr) {
          if (
            putErr instanceof PlatformDataError &&
            (putErr.status === 409 || putErr.code === "DATA_REVISION_CONFLICT")
          ) {
            // Already durably persisted for this immutable settled round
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
      // Best-effort durable sync; in-memory and career ledger retain the round
    } finally {
      finishedSync = true;
      if (activeRun && writeInFlightByDocId.get(docId) === activeRun) {
        writeInFlightByDocId.delete(docId);
      }
    }
  })();

  activeRun = run;
  if (!finishedSync) {
    writeInFlightByDocId.set(docId, run);
  }
  return run;
}

export function recordPlayerRoundHistoryEntry(
  playerId: string,
  careerRound: PlayerCareerRoundRecord
): void {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || cleanId.startsWith("bot_") || !careerRound?.id) return;

  const merged = mergeUnboundedRoundLists(
    [careerRound],
    inMemoryPlayerRoundHistoryByPlayer.get(cleanId)
  );
  inMemoryPlayerRoundHistoryByPlayer.set(cleanId, merged);
  notifyLocalAdapterSaved();

  const docId = buildPlayerRoundDocId(cleanId, careerRound.id);
  pendingWriteByDocId.set(docId, { playerId: cleanId, round: careerRound });
  void flushRoundRecordToPlatformDataAsync(docId);
}

export interface FullPlayerRoundHistoryScanResult {
  rounds: PlayerCareerRoundRecord[];
  aggregates: PlayerCareerAggregates;
  totalCount: number;
  firstRecordedRoundTs?: number;
  firstPageNextCursor: string | null;
}

export async function loadAllPlayerRoundHistoryAndAggregates(
  playerId: string,
  budgetMs = 1500
): Promise<FullPlayerRoundHistoryScanResult> {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  const empty: FullPlayerRoundHistoryScanResult = {
    rounds: [],
    aggregates: createEmptyPlayerCareerAggregates(),
    totalCount: 0,
    firstPageNextCursor: null,
  };
  if (!cleanId || cleanId.startsWith("bot_")) return empty;

  const cached = mergeUnboundedRoundLists(
    inMemoryPlayerRoundHistoryByPlayer.get(cleanId),
    inMemoryPlayerCareerByPlayer.get(cleanId)?.recentRounds
  );

  if (isRoundHistoryCollectionDisabled()) {
    const computed = computeAggregatesFromRoundRecords(cleanId, cached);
    const page1 = paginateMemoryList(cached, null, DEFAULT_ROUND_HISTORY_PAGE_SIZE);
    return {
      rounds: cached,
      aggregates: computed.aggregates,
      totalCount: cached.length,
      firstRecordedRoundTs: computed.firstRecordedRoundTs,
      firstPageNextCursor: page1.nextCursor,
    };
  }

  const deadlineMs = Date.now() + Math.max(250, budgetMs);
  const cloudRounds: PlayerCareerRoundRecord[] = [];
  try {
    const schemaOk = await readWithTimeout(
      ensurePlayerRoundHistorySchema(),
      Math.max(1, deadlineMs - Date.now())
    );
    if (schemaOk === true) {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_ROUND_QUERY_PAGES; page++) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 30) break;
        const queryRes = await readWithTimeout(
          randseedPlatformClient.data.query<DurablePlayerRoundDoc>({
            collection: PLAYER_ROUND_HISTORY_COLLECTION,
            where: [{ field: "playerId", op: "eq", value: cleanId }],
            orderBy: { field: "timestamp", direction: "desc" },
            limit: ROUND_QUERY_BATCH_LIMIT,
            ...(cursor ? { cursor } : {}),
          }),
          remainingMs
        );
        if (queryRes === PLATFORM_READ_TIMEOUT || !queryRes || !Array.isArray(queryRes.items)) {
          break;
        }
        for (const item of queryRes.items) {
          if (!item || item.deleted || !item.value) continue;
          const parsed = docToCareerRound(item.value);
          if (parsed) cloudRounds.push(parsed);
        }
        if (!queryRes.nextCursor || queryRes.items.length < ROUND_QUERY_BATCH_LIMIT) {
          break;
        }
        cursor = queryRes.nextCursor;
      }
    }
  } catch (err) {
    if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
      markGameDataDisabled();
    }
  }

  const merged = mergeUnboundedRoundLists(cloudRounds, cached);
  if (merged.length > 0) {
    inMemoryPlayerRoundHistoryByPlayer.set(cleanId, merged);
  }
  const computed = computeAggregatesFromRoundRecords(cleanId, merged);
  const page1 = paginateMemoryList(merged, null, DEFAULT_ROUND_HISTORY_PAGE_SIZE);
  return {
    rounds: merged,
    aggregates: computed.aggregates,
    totalCount: merged.length,
    firstRecordedRoundTs: computed.firstRecordedRoundTs,
    firstPageNextCursor: page1.nextCursor,
  };
}

export async function loadPlayerRoundHistoryPage(
  playerId: string,
  cursor?: string | null,
  pageSize = DEFAULT_ROUND_HISTORY_PAGE_SIZE,
  budgetMs = 1200
): Promise<{
  items: PlayerCareerRoundRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || cleanId.startsWith("bot_")) {
    return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
  }

  let cached = mergeUnboundedRoundLists(
    inMemoryPlayerRoundHistoryByPlayer.get(cleanId),
    inMemoryPlayerCareerByPlayer.get(cleanId)?.recentRounds
  );

  // If this room process doesn't have the full history cached yet and cloud is enabled, scan all pages once
  if (!isRoundHistoryCollectionDisabled() && (!cursor || !cursor.startsWith("offset:"))) {
    const scanned = await loadAllPlayerRoundHistoryAndAggregates(cleanId, budgetMs);
    if (scanned.rounds.length > cached.length) {
      cached = scanned.rounds;
    }
  } else if (!isRoundHistoryCollectionDisabled() && cached.length === 0) {
    const scanned = await loadAllPlayerRoundHistoryAndAggregates(cleanId, budgetMs);
    cached = scanned.rounds;
  }

  return paginateMemoryList(cached, cursor, pageSize);
}
