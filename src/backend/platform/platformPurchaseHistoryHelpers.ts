import type { GameDataSchema } from "@randseed/server-sdk";
import {
  DAILY_FREE_CLAIM_COINS,
  DAILY_FREE_CLAIM_ITEM_ID,
  DAILY_FREE_CLAIM_PACK_NAME,
  WELCOME_BONUS_COINS,
  WELCOME_BONUS_ITEM_ID,
  WELCOME_BONUS_PACK_NAME,
  getCoinPackByItemId,
  isDailyClaimRecord,
  isWelcomeBonusRecord,
} from "./coinPackCatalog";
import { cleanPositiveInt } from "./platformLedgerStore";
import type { CoinPurchaseRecord, PlayerCoinSummary } from "./types";

export const PLAYER_COIN_PURCHASES_COLLECTION = "playerCoinPurchases";
export const MAX_RETAINED_COIN_RECORDS = 2000;
export const DEFAULT_COIN_HISTORY_PAGE_SIZE = 20;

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

export interface DurableCoinPurchaseDoc {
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

export function normalizeStoredCoinRecord(raw: {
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

  if (isWelcomeBonusRecord({ itemId: itemIdRaw, requestId: reqId })) {
    const coinsAdded = cleanPositiveInt(raw.coinsAdded) || WELCOME_BONUS_COINS;
    return {
      requestId: reqId,
      itemId: WELCOME_BONUS_ITEM_ID,
      packName:
        typeof raw.packName === "string" && raw.packName.trim()
          ? raw.packName.trim()
          : WELCOME_BONUS_PACK_NAME,
      usdAmount: 0,
      gcoinAmount: 0,
      coinsAdded,
      status: "CLAIMED",
      code: codeRaw || "WELCOME",
      timestamp: cleanPositiveInt(raw.timestamp),
    };
  }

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

export function mergeAllCoinPurchaseRecords(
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
    .sort((a, b) => {
      const wa = isWelcomeBonusRecord(a) ? 1 : 0;
      const wb = isWelcomeBonusRecord(b) ? 1 : 0;
      if (wa !== wb) return wa - wb;
      return b.timestamp - a.timestamp || b.requestId.localeCompare(a.requestId);
    })
    .slice(0, MAX_RETAINED_COIN_RECORDS);
}

function classifyPurchaseOrderStatus(
  status: string
): "fulfilled" | "pending" | "failed" {
  const s = (status || "").trim().toUpperCase();
  if (s === "FULFILLED" || s === "COMPLETED" || s === "PAID" || s === "SUCCEEDED") {
    return "fulfilled";
  }
  if (
    s === "POSTED" ||
    s === "PROCESSING" ||
    s === "PENDING" ||
    s === "TIMED_OUT" ||
    s === "PAYMENT_RESULT_UNRESOLVED"
  ) {
    return "pending";
  }
  return "failed";
}

export function computeAuthoritativePlayerCoinSummary(
  records: readonly CoinPurchaseRecord[],
  coinsNextCursor: string | null = null,
  updatedAtMs?: number
): PlayerCoinSummary {
  let welcomeBonusCoins = 0;
  let dailyClaimedCoins = 0;
  let dailyClaimsCount = 0;
  let totalPurchasedCoins = 0;
  let fulfilledOrdersCount = 0;
  let pendingOrdersCount = 0;
  let failedOrdersCount = 0;
  let totalOrdersCount = 0;
  let totalGcoinSpent = 0;
  let totalUsdSpent = 0;
  let maxRecordTs = 0;

  for (const rec of records) {
    if (!rec) continue;
    if (typeof rec.timestamp === "number" && rec.timestamp > maxRecordTs) {
      maxRecordTs = rec.timestamp;
    }
    if (isWelcomeBonusRecord(rec)) {
      welcomeBonusCoins += cleanPositiveInt(rec.coinsAdded) || WELCOME_BONUS_COINS;
      continue;
    }
    if (isDailyClaimRecord(rec)) {
      dailyClaimedCoins += cleanPositiveInt(rec.coinsAdded) || DAILY_FREE_CLAIM_COINS;
      dailyClaimsCount += 1;
      continue;
    }
    totalOrdersCount += 1;
    const statusKind = classifyPurchaseOrderStatus(rec.status);
    if (statusKind === "fulfilled") {
      fulfilledOrdersCount += 1;
      totalPurchasedCoins += cleanPositiveInt(rec.coinsAdded);
      totalGcoinSpent += cleanPositiveInt(rec.gcoinAmount);
      totalUsdSpent += cleanPositiveInt(rec.usdAmount);
    } else if (statusKind === "pending") {
      pendingOrdersCount += 1;
    } else {
      failedOrdersCount += 1;
    }
  }

  const totalClaimedCoins = welcomeBonusCoins + dailyClaimedCoins;
  const totalAcquiredCoins = totalClaimedCoins + totalPurchasedCoins;

  return {
    welcomeBonusCoins,
    dailyClaimedCoins,
    dailyClaimsCount,
    totalClaimedCoins,
    totalPurchasedCoins,
    fulfilledOrdersCount,
    pendingOrdersCount,
    failedOrdersCount,
    totalOrdersCount,
    totalAcquiredCoins,
    totalGcoinSpent,
    totalUsdSpent,
    totalRecordsCount: records.length,
    coinsNextCursor,
    updatedAtMs:
      typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs) && updatedAtMs > 0
        ? Math.round(updatedAtMs)
        : maxRecordTs,
  };
}

export function parseOffsetCursor(cursor: string | null | undefined): number {
  if (typeof cursor !== "string") return 0;
  const match = cursor.trim().match(/^offset:(\d+)$/);
  if (!match) return 0;
  return Math.max(0, Number.parseInt(match[1], 10) || 0);
}

export function paginateMemoryList<T>(
  list: readonly T[],
  cursor: string | null | undefined,
  pageSize = DEFAULT_COIN_HISTORY_PAGE_SIZE
): { items: T[]; nextCursor: string | null; hasMore: boolean; totalCount: number } {
  const safeSize = Math.min(50, Math.max(5, Math.round(pageSize) || DEFAULT_COIN_HISTORY_PAGE_SIZE));
  const offset = parseOffsetCursor(cursor);
  const items = list.slice(offset, offset + safeSize);
  const nextOffset = offset + items.length;
  const hasMore = nextOffset < list.length;
  return {
    items,
    nextCursor: hasMore ? `offset:${nextOffset}` : null,
    hasMore,
    totalCount: list.length,
  };
}
