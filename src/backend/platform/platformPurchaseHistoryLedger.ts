import { PlatformDataError, PlatformDataTransportError } from "@randseed/server-sdk";
import {
  DAILY_FREE_CLAIM_COINS,
  DAILY_FREE_CLAIM_ITEM_ID,
  WELCOME_BONUS_COINS,
  WELCOME_BONUS_ITEM_ID,
  WELCOME_BONUS_PACK_NAME,
  buildDailyClaimRequestId,
  buildWelcomeBonusRequestId,
  isDailyClaimRecord,
  isWelcomeBonusRecord,
} from "./coinPackCatalog";
import { deterministicTimestampMs } from "./constantsAndTime";
import {
  cleanPositiveInt,
  ensureLocalAdapterHydrated,
  inMemoryPurchaseHistoryByPlayer,
  notifyLocalAdapterSaved,
} from "./platformLedgerStore";
import {
  type DurableCoinPurchaseDoc,
  DEFAULT_COIN_HISTORY_PAGE_SIZE,
  MAX_RETAINED_COIN_RECORDS,
  PLAYER_COIN_PURCHASES_COLLECTION,
  PLAYER_COIN_PURCHASES_SCHEMA,
  computeAuthoritativePlayerCoinSummary,
  mergeAllCoinPurchaseRecords,
  normalizeStoredCoinRecord,
  paginateMemoryList,
  pickPreferredPurchaseRecord,
} from "./platformPurchaseHistoryHelpers";
import {
  PLATFORM_READ_TIMEOUT,
  getPlatformDataInterceptorEpoch,
  isGameDataDisabled,
  markGameDataDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import type { CoinPurchaseRecord, PlayerCoinSummary, RoyalBlackjackRoomState } from "./types";

export {
  PLAYER_COIN_PURCHASES_COLLECTION,
  PLAYER_COIN_PURCHASES_SCHEMA,
  computeAuthoritativePlayerCoinSummary,
  pickPreferredPurchaseRecord,
} from "./platformPurchaseHistoryHelpers";

export const MAX_STORED_PLAYER_PURCHASE_RECORDS = MAX_RETAINED_COIN_RECORDS;
const COIN_QUERY_BATCH_LIMIT = 100;
const MAX_COIN_QUERY_PAGES = 20;
const ROOM_STATE_PREVIEW_COIN_LIMIT = 20;

let purchaseSchemaRegistered = false;
let purchaseCollectionDisabled = false;
let purchaseSchemaInFlight: Promise<boolean> | null = null;
let purchaseTransportBackoffUntilMs = 0;
let lastObservedInterceptorEpoch = -1;

const pendingWriteByRequestId = new Map<string, { playerId: string; record: CoinPurchaseRecord }>();
const writeInFlightByRequestId = new Map<string, Promise<void>>();

function syncInterceptorEpoch(): void {
  const curEpoch = getPlatformDataInterceptorEpoch();
  if (curEpoch !== lastObservedInterceptorEpoch) {
    lastObservedInterceptorEpoch = curEpoch;
    purchaseSchemaRegistered = false;
    purchaseCollectionDisabled = false;
    purchaseSchemaInFlight = null;
    purchaseTransportBackoffUntilMs = 0;
  }
}

export function isPurchaseHistoryCollectionDisabled(): boolean {
  syncInterceptorEpoch();
  return isGameDataDisabled() || purchaseCollectionDisabled;
}

export function resetPurchaseHistoryLedgerForTests(): void {
  inMemoryPurchaseHistoryByPlayer.clear();
  pendingWriteByRequestId.clear();
  writeInFlightByRequestId.clear();
  purchaseSchemaRegistered = false;
  purchaseCollectionDisabled = false;
  purchaseSchemaInFlight = null;
  purchaseTransportBackoffUntilMs = 0;
  lastObservedInterceptorEpoch = getPlatformDataInterceptorEpoch();
}

export async function ensurePlayerCoinPurchasesSchema(): Promise<boolean> {
  syncInterceptorEpoch();
  if (isPurchaseHistoryCollectionDisabled()) return false;
  if (purchaseSchemaRegistered) return true;
  if (Date.now() < purchaseTransportBackoffUntilMs) return false;
  if (purchaseSchemaInFlight) return purchaseSchemaInFlight;
  purchaseSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        PLAYER_COIN_PURCHASES_COLLECTION,
        PLAYER_COIN_PURCHASES_SCHEMA
      );
      purchaseSchemaRegistered = true;
      return true;
    } catch (err) {
      if (err instanceof PlatformDataError) {
        if (err.code === "GAME_DATA_DISABLED") markGameDataDisabled();
        else if (!err.retryable && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          purchaseCollectionDisabled = true;
        }
      } else if (err instanceof PlatformDataTransportError || err instanceof Error) {
        purchaseTransportBackoffUntilMs = Date.now() + 5000;
      }
      return false;
    } finally {
      purchaseSchemaInFlight = null;
    }
  })();
  return purchaseSchemaInFlight;
}

export function mergeCoinPurchaseRecordLists(
  ...lists: Array<readonly CoinPurchaseRecord[] | undefined>
): CoinPurchaseRecord[] {
  return mergeAllCoinPurchaseRecords(...lists);
}

function docToPurchaseRecord(doc: DurableCoinPurchaseDoc): CoinPurchaseRecord | null {
  return normalizeStoredCoinRecord(doc);
}

export function getCachedPlayerPurchaseHistory(playerId: string): CoinPurchaseRecord[] {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId) return [];
  return [...(inMemoryPurchaseHistoryByPlayer.get(cleanId) || [])];
}

export function refreshPlayerCoinSummaryInState(
  state: RoyalBlackjackRoomState,
  playerId: string
): PlayerCoinSummary {
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  const fullRecords = mergeAllCoinPurchaseRecords(
    inMemoryPurchaseHistoryByPlayer.get(cleanId),
    state.purchaseHistoryByPlayer?.[cleanId]
  );
  if (fullRecords.length > 0) {
    inMemoryPurchaseHistoryByPlayer.set(cleanId, fullRecords);
  }
  const page1 = paginateMemoryList(fullRecords, null, ROOM_STATE_PREVIEW_COIN_LIMIT);
  if (!state.purchaseHistoryByPlayer) state.purchaseHistoryByPlayer = {};
  state.purchaseHistoryByPlayer[cleanId] = page1.items;
  const summary = computeAuthoritativePlayerCoinSummary(
    fullRecords,
    page1.nextCursor,
    deterministicTimestampMs(state)
  );
  if (!state.coinSummaryByPlayer) state.coinSummaryByPlayer = {};
  state.coinSummaryByPlayer[cleanId] = summary;
  return summary;
}

export async function loadDurablePlayerPurchaseHistory(
  playerId: string,
  budgetMs = 1500
): Promise<CoinPurchaseRecord[]> {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId) return [];
  const cached = inMemoryPurchaseHistoryByPlayer.get(cleanId) || [];
  if (isPurchaseHistoryCollectionDisabled()) {
    return [...cached];
  }

  const deadlineMs = Date.now() + Math.max(200, budgetMs);
  const cloudRecords: CoinPurchaseRecord[] = [];
  try {
    const schemaOk = await readWithTimeout(ensurePlayerCoinPurchasesSchema(), Math.max(1, deadlineMs - Date.now()));
    if (schemaOk !== true) return [...cached];

    let cursor: string | undefined;
    for (let page = 0; page < MAX_COIN_QUERY_PAGES; page++) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 30) break;
      const queryRes = await readWithTimeout(
        randseedPlatformClient.data.query<DurableCoinPurchaseDoc>({
          collection: PLAYER_COIN_PURCHASES_COLLECTION,
          where: [{ field: "playerId", op: "eq", value: cleanId }],
          orderBy: { field: "timestamp", direction: "desc" },
          limit: COIN_QUERY_BATCH_LIMIT,
          ...(cursor ? { cursor } : {}),
        }),
        remainingMs
      );
      if (queryRes === PLATFORM_READ_TIMEOUT || !queryRes || !Array.isArray(queryRes.items)) {
        break;
      }
      for (const item of queryRes.items) {
        if (!item || item.deleted || !item.value) continue;
        const rec = docToPurchaseRecord(item.value);
        if (rec) cloudRecords.push(rec);
      }
      if (!queryRes.nextCursor || queryRes.items.length < COIN_QUERY_BATCH_LIMIT) {
        break;
      }
      cursor = queryRes.nextCursor;
    }

    const merged = mergeAllCoinPurchaseRecords(cloudRecords, cached);
    if (merged.length > 0) {
      inMemoryPurchaseHistoryByPlayer.set(cleanId, merged);
    }
    return merged;
  } catch (err) {
    if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
      markGameDataDisabled();
    }
    return [...cached];
  }
}

async function flushPurchaseRecordToPlatformDataAsync(requestId: string): Promise<void> {
  if (isPurchaseHistoryCollectionDisabled()) return;
  if (writeInFlightByRequestId.has(requestId)) {
    return writeInFlightByRequestId.get(requestId);
  }

  let finishedSync = false;
  let activeRun: Promise<void> | null = null;
  const run = (async () => {
    try {
      while (pendingWriteByRequestId.has(requestId)) {
        const job = pendingWriteByRequestId.get(requestId)!;
        pendingWriteByRequestId.delete(requestId);
        const schemaOk = await ensurePlayerCoinPurchasesSchema();
        if (!schemaOk) return;

        for (let attempt = 0; attempt < 3; attempt++) {
          const existing = await readWithTimeout(
            randseedPlatformClient.data.get<DurableCoinPurchaseDoc>(PLAYER_COIN_PURCHASES_COLLECTION, requestId),
            1500
          );
          if (existing === PLATFORM_READ_TIMEOUT) return;
          const existingRec = existing && !existing.deleted && existing.value ? docToPurchaseRecord(existing.value) : null;
          const preferred = existingRec ? pickPreferredPurchaseRecord(existingRec, job.record) : job.record;
          if (existingRec && preferred.status === existingRec.status && preferred.coinsAdded === existingRec.coinsAdded && preferred.timestamp === existingRec.timestamp) {
            break;
          }

          const doc: DurableCoinPurchaseDoc = {
            playerId: job.playerId,
            requestId: preferred.requestId,
            itemId: preferred.itemId,
            packName: preferred.packName,
            usdAmount: preferred.usdAmount,
            gcoinAmount: preferred.gcoinAmount,
            coinsAdded: preferred.coinsAdded,
            status: preferred.status,
            code: preferred.code || "",
            timestamp: preferred.timestamp,
          };
          const idemKey = `cp_${requestId.slice(0, 36)}_${preferred.status}_${attempt}`.replace(
            /[^A-Za-z0-9._:-]/g,
            "_"
          );
          try {
            await randseedPlatformClient.data.put<DurableCoinPurchaseDoc>({
              idempotencyKey: idemKey,
              collection: PLAYER_COIN_PURCHASES_COLLECTION,
              id: requestId,
              expectedRevision: typeof existing?.revision === "number" ? existing.revision : 0,
              value: doc,
            });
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
      }
    } catch {
      // Best-effort durable sync; in-memory & room state retain the record
    } finally {
      finishedSync = true;
      if (activeRun && writeInFlightByRequestId.get(requestId) === activeRun) {
        writeInFlightByRequestId.delete(requestId);
      }
    }
  })();

  activeRun = run;
  if (!finishedSync) {
    writeInFlightByRequestId.set(requestId, run);
  }
  return run;
}

export function recordPlayerCoinPurchase(
  state: RoyalBlackjackRoomState,
  playerId: string,
  record: CoinPurchaseRecord
): void {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || !record.requestId) return;

  const fullMerged = mergeAllCoinPurchaseRecords(
    [record],
    state.purchaseHistoryByPlayer?.[cleanId],
    inMemoryPurchaseHistoryByPlayer.get(cleanId)
  );
  inMemoryPurchaseHistoryByPlayer.set(cleanId, fullMerged);
  refreshPlayerCoinSummaryInState(state, cleanId);
  notifyLocalAdapterSaved();

  const existingQueued = pendingWriteByRequestId.get(record.requestId);
  const nextToWrite = existingQueued
    ? pickPreferredPurchaseRecord(existingQueued.record, record)
    : record;
  pendingWriteByRequestId.set(record.requestId, { playerId: cleanId, record: nextToWrite });
  void flushPurchaseRecordToPlatformDataAsync(record.requestId);
}

export function ensureWelcomeBonusRecordedInHistory(
  state: RoyalBlackjackRoomState,
  playerId: string,
  timestampMs?: number
): void {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || cleanId.startsWith("bot_")) return;

  const existing = mergeAllCoinPurchaseRecords(
    inMemoryPurchaseHistoryByPlayer.get(cleanId),
    state.purchaseHistoryByPlayer?.[cleanId]
  );
  const expectedId = buildWelcomeBonusRequestId(cleanId);
  if (existing.some((rec) => rec.requestId === expectedId || isWelcomeBonusRecord(rec))) {
    refreshPlayerCoinSummaryInState(state, cleanId);
    return;
  }

  // Place backfilled welcome bonus chronologically before the earliest known event so history stays tidy
  const earliestExistingTs = existing.reduce(
    (min, rec) => (rec.timestamp > 0 && (min === 0 || rec.timestamp < min) ? rec.timestamp : min),
    0
  );
  const earliestCareerTs = state.playerCareerByPlayer?.[cleanId]?.firstRecordedRoundTs || 0;
  const earliestKnownTs =
    earliestExistingTs > 0 && earliestCareerTs > 0
      ? Math.min(earliestExistingTs, earliestCareerTs)
      : earliestExistingTs || earliestCareerTs;

  const resolvedTs =
    typeof timestampMs === "number" && Number.isFinite(timestampMs) && timestampMs > 0
      ? Math.round(timestampMs)
      : earliestKnownTs > 1000
      ? earliestKnownTs - 1000
      : Math.max(1, deterministicTimestampMs(state) - 1000);

  recordPlayerCoinPurchase(state, cleanId, {
    requestId: expectedId,
    itemId: WELCOME_BONUS_ITEM_ID,
    packName: WELCOME_BONUS_PACK_NAME,
    usdAmount: 0,
    gcoinAmount: 0,
    coinsAdded: WELCOME_BONUS_COINS,
    status: "CLAIMED",
    code: "WELCOME",
    timestamp: resolvedTs,
  });
}

export function recordPlayerDailyCoinClaim(
  state: RoyalBlackjackRoomState,
  playerId: string,
  claimDay: string,
  amount = DAILY_FREE_CLAIM_COINS,
  timestampMs?: number
): void {
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  const cleanDay = typeof claimDay === "string" ? claimDay.trim() : "";
  if (!cleanId || !/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) return;

  const coinsAdded = cleanPositiveInt(amount) || DAILY_FREE_CLAIM_COINS;
  const requestId = buildDailyClaimRequestId(cleanId, cleanDay);
  const dayNoonMs = Date.parse(`${cleanDay}T12:00:00.000Z`);
  const elapsedOffsetMs =
    Math.max(0, Math.round((Number(state.elapsedSeconds) || 0) * 1000)) % 43_200_000;
  const resolvedTs =
    typeof timestampMs === "number" && Number.isFinite(timestampMs) && timestampMs > 0
      ? Math.round(timestampMs)
      : Number.isFinite(dayNoonMs)
      ? dayNoonMs + elapsedOffsetMs
      : deterministicTimestampMs(state);

  recordPlayerCoinPurchase(state, cleanId, {
    requestId,
    itemId: DAILY_FREE_CLAIM_ITEM_ID,
    packName: `Daily Free Coins - ${coinsAdded.toLocaleString("en-US")} Coins`,
    usdAmount: 0,
    gcoinAmount: 0,
    coinsAdded,
    status: "CLAIMED",
    code: cleanDay,
    timestamp: resolvedTs,
  });
}

export function ensureDailyClaimBackfilledInHistory(
  state: RoyalBlackjackRoomState,
  playerId: string,
  claimDay?: string | null,
  amount = DAILY_FREE_CLAIM_COINS
): void {
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  const cleanDay = typeof claimDay === "string" ? claimDay.trim() : "";
  if (!cleanId || !/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) return;

  const existing = mergeAllCoinPurchaseRecords(
    inMemoryPurchaseHistoryByPlayer.get(cleanId),
    state.purchaseHistoryByPlayer?.[cleanId]
  );
  const expectedId = buildDailyClaimRequestId(cleanId, cleanDay);
  const alreadyRecorded = existing.some((rec) => rec.requestId === expectedId || (isDailyClaimRecord(rec) && rec.code === cleanDay));
  if (alreadyRecorded) return;
  const dayNoonMs = Date.parse(`${cleanDay}T12:00:00.000Z`);
  recordPlayerDailyCoinClaim(state, cleanId, cleanDay, amount, Number.isFinite(dayNoonMs) ? dayNoonMs : undefined);
}

export async function hydratePlayerPurchaseHistoryIntoState(
  state: RoyalBlackjackRoomState,
  playerId: string,
  budgetMs = 1500
): Promise<CoinPurchaseRecord[]> {
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId) return [];
  const loaded = await loadDurablePlayerPurchaseHistory(cleanId, budgetMs);
  const fullMerged = mergeAllCoinPurchaseRecords(loaded, state.purchaseHistoryByPlayer?.[cleanId]);
  if (fullMerged.length > 0) {
    inMemoryPurchaseHistoryByPlayer.set(cleanId, fullMerged);
  }
  ensureWelcomeBonusRecordedInHistory(state, cleanId);
  if (state.lastDailyClaimDayByPlayer?.[cleanId]) {
    ensureDailyClaimBackfilledInHistory(state, cleanId, state.lastDailyClaimDayByPlayer[cleanId]);
  }
  refreshPlayerCoinSummaryInState(state, cleanId);
  return state.purchaseHistoryByPlayer?.[cleanId] || [];
}

export async function loadPlayerCoinHistoryPage(
  playerId: string,
  cursor?: string | null,
  pageSize = DEFAULT_COIN_HISTORY_PAGE_SIZE,
  budgetMs = 1200
): Promise<{
  items: CoinPurchaseRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId || cleanId.startsWith("bot_")) {
    return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
  }

  let fullRecords = mergeAllCoinPurchaseRecords(inMemoryPurchaseHistoryByPlayer.get(cleanId));
  if (!isPurchaseHistoryCollectionDisabled() && (!cursor || fullRecords.length === 0)) {
    const loaded = await loadDurablePlayerPurchaseHistory(cleanId, budgetMs);
    if (loaded.length > fullRecords.length) {
      fullRecords = loaded;
    }
  }
  return paginateMemoryList(fullRecords, cursor, pageSize);
}
