import {
  PlatformDataError,
  PlatformDataTransportError,
  type GameDataSchema,
} from "@randseed/server-sdk";
import {
  DAILY_FREE_CLAIM_COINS,
  DAILY_FREE_CLAIM_ITEM_ID,
  DAILY_FREE_CLAIM_PACK_NAME,
  buildDailyClaimRequestId,
  getCoinPackByItemId,
  isDailyClaimRecord,
} from "./coinPackCatalog";
import { deterministicTimestampMs } from "./constantsAndTime";
import {
  cleanPositiveInt,
  ensureLocalAdapterHydrated,
  inMemoryPurchaseHistoryByPlayer,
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
import type { CoinPurchaseRecord, RoyalBlackjackRoomState } from "./types";

export const PLAYER_COIN_PURCHASES_COLLECTION = "playerCoinPurchases";
export const MAX_STORED_PLAYER_PURCHASE_RECORDS = 50;

export const PLAYER_COIN_PURCHASES_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    playerId: "string",
    requestId: "string",
    itemId: "string",
    packName: "string",
    usdAmount: "number",
    gcoinAmount: "number",
    coinsAdded: "number",
    status: "string",
    code: "string",
    timestamp: "number",
  },
  indexes: ["playerId", "timestamp"],
  compoundIndexes: [["playerId", "timestamp"]],
};

interface DurableCoinPurchaseDoc {
  [key: string]: string | number;
  playerId: string;
  requestId: string;
  itemId: string;
  packName: string;
  usdAmount: number;
  gcoinAmount: number;
  coinsAdded: number;
  status: string;
  code: string;
  timestamp: number;
}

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
        if (err.code === "GAME_DATA_DISABLED") {
          markGameDataDisabled();
        } else if (
          !err.retryable &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 408 &&
          err.status !== 429
        ) {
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

function statusPriority(status: string): number {
  const normalized = status.trim().toUpperCase();
  if (normalized === "FULFILLED" || normalized === "CLAIMED") return 4;
  if (normalized === "POSTED") return 3;
  if (normalized === "PROCESSING") return 2;
  if (normalized === "TIMED_OUT" || normalized === "PAYMENT_RESULT_UNRESOLVED") return 1;
  return 0;
}

export function pickPreferredPurchaseRecord(
  a: CoinPurchaseRecord,
  b: CoinPurchaseRecord
): CoinPurchaseRecord {
  const pa = statusPriority(a.status);
  const pb = statusPriority(b.status);
  if (pa !== pb) return pa > pb ? a : b;
  if (a.coinsAdded !== b.coinsAdded) return a.coinsAdded > b.coinsAdded ? a : b;
  return a.timestamp >= b.timestamp ? a : b;
}

function normalizeStoredCoinRecord(raw: {
  requestId?: unknown;
  itemId?: unknown;
  packName?: unknown;
  usdAmount?: unknown;
  gcoinAmount?: unknown;
  coinsAdded?: unknown;
  status?: unknown;
  code?: unknown;
  timestamp?: unknown;
}): CoinPurchaseRecord | null {
  if (!raw || typeof raw.requestId !== "string" || !raw.requestId.trim()) return null;
  const reqId = raw.requestId.trim();
  const itemIdRaw = typeof raw.itemId === "string" ? raw.itemId.trim() : "";
  const statusRaw = typeof raw.status === "string" ? raw.status.trim() : "";
  const codeRaw = typeof raw.code === "string" ? raw.code.trim() : "";
  if (isDailyClaimRecord({ itemId: itemIdRaw, status: statusRaw, requestId: reqId })) {
    const coinsAdded = cleanPositiveInt(raw.coinsAdded) || DAILY_FREE_CLAIM_COINS;
    const inferredDay =
      /^\d{4}-\d{2}-\d{2}$/.test(codeRaw)
        ? codeRaw
        : reqId.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "";
    return {
      requestId: reqId,
      itemId: DAILY_FREE_CLAIM_ITEM_ID,
      packName:
        typeof raw.packName === "string" && raw.packName.trim()
          ? raw.packName.trim()
          : DAILY_FREE_CLAIM_PACK_NAME,
      usdAmount: 0,
      gcoinAmount: 0,
      coinsAdded,
      status: "CLAIMED",
      ...(inferredDay ? { code: inferredDay } : codeRaw ? { code: codeRaw } : {}),
      timestamp: cleanPositiveInt(raw.timestamp),
    };
  }
  const pack = itemIdRaw ? getCoinPackByItemId(itemIdRaw) : undefined;
  return {
    requestId: reqId,
    itemId: itemIdRaw || pack?.itemId || "",
    packName:
      typeof raw.packName === "string" && raw.packName.trim()
        ? raw.packName.trim()
        : pack?.name || "Coin Pack",
    usdAmount: cleanPositiveInt(raw.usdAmount || pack?.usd || 0),
    gcoinAmount: cleanPositiveInt(raw.gcoinAmount || pack?.gcoin || 0),
    coinsAdded: cleanPositiveInt(raw.coinsAdded),
    status: statusRaw || "POSTED",
    ...(codeRaw ? { code: codeRaw } : {}),
    timestamp: cleanPositiveInt(raw.timestamp),
  };
}

export function mergeCoinPurchaseRecordLists(
  ...lists: Array<readonly CoinPurchaseRecord[] | undefined>
): CoinPurchaseRecord[] {
  const byRequestId = new Map<string, CoinPurchaseRecord>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const normalized = normalizeStoredCoinRecord(raw);
      if (!normalized) continue;
      const prev = byRequestId.get(normalized.requestId);
      byRequestId.set(
        normalized.requestId,
        prev ? pickPreferredPurchaseRecord(prev, normalized) : normalized
      );
    }
  }
  return Array.from(byRequestId.values())
    .sort((a, b) => b.timestamp - a.timestamp || b.requestId.localeCompare(a.requestId))
    .slice(0, MAX_STORED_PLAYER_PURCHASE_RECORDS);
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

export async function loadDurablePlayerPurchaseHistory(
  playerId: string,
  budgetMs = 900
): Promise<CoinPurchaseRecord[]> {
  ensureLocalAdapterHydrated();
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId) return [];
  const cached = inMemoryPurchaseHistoryByPlayer.get(cleanId) || [];
  if (isPurchaseHistoryCollectionDisabled()) {
    return [...cached];
  }

  const deadlineMs = Date.now() + Math.max(150, budgetMs);
  try {
    const schemaOk = await readWithTimeout(
      ensurePlayerCoinPurchasesSchema(),
      Math.max(1, deadlineMs - Date.now())
    );
    const remainingMs = deadlineMs - Date.now();
    if (schemaOk !== true || remainingMs <= 20) {
      return [...cached];
    }
    const queryRes = await readWithTimeout(
      randseedPlatformClient.data.query<DurableCoinPurchaseDoc>({
        collection: PLAYER_COIN_PURCHASES_COLLECTION,
        where: [{ field: "playerId", op: "eq", value: cleanId }],
        orderBy: { field: "timestamp", direction: "desc" },
        limit: MAX_STORED_PLAYER_PURCHASE_RECORDS,
      }),
      remainingMs
    );
    if (queryRes === PLATFORM_READ_TIMEOUT || !queryRes || !Array.isArray(queryRes.items)) {
      return [...cached];
    }
    const cloudRecords: CoinPurchaseRecord[] = [];
    for (const item of queryRes.items) {
      if (!item || item.deleted || !item.value) continue;
      const rec = docToPurchaseRecord(item.value);
      if (rec) cloudRecords.push(rec);
    }
    const merged = mergeCoinPurchaseRecordLists(cloudRecords, cached);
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

  const run = (async () => {
    try {
      while (pendingWriteByRequestId.has(requestId)) {
        const job = pendingWriteByRequestId.get(requestId)!;
        pendingWriteByRequestId.delete(requestId);
        const schemaOk = await ensurePlayerCoinPurchasesSchema();
        if (!schemaOk) return;

        for (let attempt = 0; attempt < 3; attempt++) {
          const existing = await readWithTimeout(
            randseedPlatformClient.data.get<DurableCoinPurchaseDoc>(
              PLAYER_COIN_PURCHASES_COLLECTION,
              requestId
            ),
            1500
          );
          if (existing === PLATFORM_READ_TIMEOUT) return;

          const existingRec =
            existing && !existing.deleted && existing.value
              ? docToPurchaseRecord(existing.value)
              : null;
          const preferred = existingRec
            ? pickPreferredPurchaseRecord(existingRec, job.record)
            : job.record;
          if (
            existingRec &&
            preferred.status === existingRec.status &&
            preferred.coinsAdded === existingRec.coinsAdded &&
            preferred.timestamp === existingRec.timestamp
          ) {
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
      writeInFlightByRequestId.delete(requestId);
    }
  })();

  writeInFlightByRequestId.set(requestId, run);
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

  if (!state.purchaseHistoryByPlayer) state.purchaseHistoryByPlayer = {};
  const merged = mergeCoinPurchaseRecordLists(
    [record],
    state.purchaseHistoryByPlayer[cleanId],
    inMemoryPurchaseHistoryByPlayer.get(cleanId)
  );
  state.purchaseHistoryByPlayer[cleanId] = merged;
  inMemoryPurchaseHistoryByPlayer.set(cleanId, merged);
  notifyLocalAdapterSaved();

  const existingQueued = pendingWriteByRequestId.get(record.requestId);
  const nextToWrite = existingQueued
    ? pickPreferredPurchaseRecord(existingQueued.record, record)
    : record;
  pendingWriteByRequestId.set(record.requestId, { playerId: cleanId, record: nextToWrite });
  void flushPurchaseRecordToPlatformDataAsync(record.requestId);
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
  const elapsedOffsetMs = Math.max(0, Math.round((Number(state.elapsedSeconds) || 0) * 1000)) % 43_200_000;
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

  const existing = state.purchaseHistoryByPlayer?.[cleanId] || [];
  const expectedId = buildDailyClaimRequestId(cleanId, cleanDay);
  const alreadyRecorded = existing.some(
    (rec) =>
      rec.requestId === expectedId ||
      (isDailyClaimRecord(rec) && rec.code === cleanDay)
  );
  if (alreadyRecorded) return;

  const dayNoonMs = Date.parse(`${cleanDay}T12:00:00.000Z`);
  recordPlayerDailyCoinClaim(
    state,
    cleanId,
    cleanDay,
    amount,
    Number.isFinite(dayNoonMs) ? dayNoonMs : undefined
  );
}

export async function hydratePlayerPurchaseHistoryIntoState(
  state: RoyalBlackjackRoomState,
  playerId: string,
  budgetMs = 900
): Promise<CoinPurchaseRecord[]> {
  const cleanId = typeof playerId === "string" ? playerId.trim() : "";
  if (!cleanId) return [];
  const loaded = await loadDurablePlayerPurchaseHistory(cleanId, budgetMs);
  if (!state.purchaseHistoryByPlayer) state.purchaseHistoryByPlayer = {};
  const merged = mergeCoinPurchaseRecordLists(loaded, state.purchaseHistoryByPlayer[cleanId]);
  if (merged.length > 0 || state.purchaseHistoryByPlayer[cleanId]) {
    state.purchaseHistoryByPlayer[cleanId] = merged;
  }
  if (state.lastDailyClaimDayByPlayer?.[cleanId]) {
    ensureDailyClaimBackfilledInHistory(state, cleanId, state.lastDailyClaimDayByPlayer[cleanId]);
  }
  return state.purchaseHistoryByPlayer[cleanId] || merged;
}
