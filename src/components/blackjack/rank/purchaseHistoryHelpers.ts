import { COIN_PACK_CATALOG, getCoinPackByItemId } from '../../../backend/platform/coinPackCatalog';
import type { CoinPurchaseRecord, PurchaseFeedbackNotice } from '../../../store/game/storeTypes';

export interface DisplayCoinPurchaseRecord {
  requestId: string;
  itemId: string;
  packName: string;
  packTitle: string;
  usdAmount: number;
  gcoinAmount: number;
  coinsExpected: number;
  coinsAdded: number;
  status: string;
  code?: string;
  timestamp: number;
}

export interface CoinPurchaseSummary {
  totalPurchasedCoins: number;
  fulfilledOrdersCount: number;
  pendingOrdersCount: number;
  failedOrdersCount: number;
  totalOrdersCount: number;
  totalGcoinSpent: number;
  totalUsdSpent: number;
}

export interface PurchaseStatusBadgeMeta {
  label: string;
  tone: 'fulfilled' | 'pending' | 'failed';
}

function purchaseStatusPriority(status: string): number {
  const s = status.trim().toUpperCase();
  if (s === 'FULFILLED') return 4;
  if (s === 'POSTED') return 3;
  if (s === 'PROCESSING') return 2;
  if (s === 'TIMED_OUT' || s === 'PAYMENT_RESULT_UNRESOLVED') return 1;
  return 0;
}

function inferPackSpec(itemId?: string, usdAmount?: number) {
  if (itemId) {
    const byId = getCoinPackByItemId(itemId);
    if (byId) return byId;
  }
  if (typeof usdAmount === 'number' && usdAmount > 0 && COIN_PACK_CATALOG[usdAmount]) {
    return COIN_PACK_CATALOG[usdAmount];
  }
  return undefined;
}

function extractPackTitle(packName: string): string {
  const dashIdx = packName.indexOf(' - ');
  if (dashIdx > 0) {
    return packName.slice(0, dashIdx).trim();
  }
  return packName.trim() || 'Coin Pack';
}

function normalizeRecord(raw: {
  requestId: string;
  itemId?: string;
  packName?: string;
  usdAmount?: number;
  gcoinAmount?: number;
  coinsAdded?: number;
  status?: string;
  code?: string;
  timestamp?: number;
}): DisplayCoinPurchaseRecord | null {
  const requestId = typeof raw.requestId === 'string' ? raw.requestId.trim() : '';
  if (!requestId) return null;
  const pack = inferPackSpec(raw.itemId, raw.usdAmount);
  const packName = (typeof raw.packName === 'string' && raw.packName.trim()) || pack?.name || 'Coin Pack';
  const usdAmount = Math.max(0, Math.round(Number(raw.usdAmount || pack?.usd || 0)));
  const gcoinAmount = Math.max(0, Math.round(Number(raw.gcoinAmount || pack?.gcoin || 0)));
  const coinsAdded = Math.max(0, Math.round(Number(raw.coinsAdded || 0)));
  const coinsExpected = pack?.coins || (coinsAdded > 0 ? coinsAdded : usdAmount * 10_000);
  const status = (typeof raw.status === 'string' && raw.status.trim().toUpperCase()) || 'POSTED';
  const timestamp = Math.max(0, Math.round(Number(raw.timestamp || 0)));
  const code = typeof raw.code === 'string' && raw.code.trim() ? raw.code.trim() : undefined;

  return {
    requestId,
    itemId: raw.itemId || pack?.itemId || '',
    packName,
    packTitle: extractPackTitle(packName),
    usdAmount,
    gcoinAmount,
    coinsExpected,
    coinsAdded,
    status,
    ...(code ? { code } : {}),
    timestamp,
  };
}

function choosePreferred(
  a: DisplayCoinPurchaseRecord,
  b: DisplayCoinPurchaseRecord
): DisplayCoinPurchaseRecord {
  const pa = purchaseStatusPriority(a.status);
  const pb = purchaseStatusPriority(b.status);
  if (pa !== pb) return pa > pb ? a : b;
  if (a.coinsAdded !== b.coinsAdded) return a.coinsAdded > b.coinsAdded ? a : b;
  return a.timestamp >= b.timestamp ? a : b;
}

export function mergeCoinPurchaseRecords(
  durableHistory: readonly CoinPurchaseRecord[] | undefined,
  liveFeedback: readonly PurchaseFeedbackNotice[] | undefined
): DisplayCoinPurchaseRecord[] {
  const byRequestId = new Map<string, DisplayCoinPurchaseRecord>();

  const ingest = (entry: DisplayCoinPurchaseRecord | null) => {
    if (!entry) return;
    const prev = byRequestId.get(entry.requestId);
    byRequestId.set(entry.requestId, prev ? choosePreferred(prev, entry) : entry);
  };

  if (Array.isArray(durableHistory)) {
    for (const item of durableHistory) {
      ingest(normalizeRecord(item));
    }
  }
  if (Array.isArray(liveFeedback)) {
    for (const fb of liveFeedback) {
      ingest(normalizeRecord(fb));
    }
  }

  return Array.from(byRequestId.values()).sort(
    (a, b) => b.timestamp - a.timestamp || b.requestId.localeCompare(a.requestId)
  );
}

export function summarizeCoinPurchases(
  records: readonly DisplayCoinPurchaseRecord[]
): CoinPurchaseSummary {
  let totalPurchasedCoins = 0;
  let fulfilledOrdersCount = 0;
  let pendingOrdersCount = 0;
  let failedOrdersCount = 0;
  let totalGcoinSpent = 0;
  let totalUsdSpent = 0;

  for (const rec of records) {
    const badge = formatPurchaseStatusBadge(rec.status);
    if (badge.tone === 'fulfilled') {
      fulfilledOrdersCount += 1;
      totalPurchasedCoins += rec.coinsAdded > 0 ? rec.coinsAdded : rec.coinsExpected;
      totalGcoinSpent += rec.gcoinAmount;
      totalUsdSpent += rec.usdAmount;
    } else if (badge.tone === 'pending') {
      pendingOrdersCount += 1;
    } else {
      failedOrdersCount += 1;
    }
  }

  return {
    totalPurchasedCoins,
    fulfilledOrdersCount,
    pendingOrdersCount,
    failedOrdersCount,
    totalOrdersCount: records.length,
    totalGcoinSpent,
    totalUsdSpent,
  };
}

export function formatPurchaseStatusBadge(status: string): PurchaseStatusBadgeMeta {
  const normalized = (status || '').trim().toUpperCase();
  if (normalized === 'FULFILLED') {
    return { label: 'Fulfilled', tone: 'fulfilled' };
  }
  if (normalized === 'POSTED') {
    return { label: 'Delivering', tone: 'pending' };
  }
  if (normalized === 'PROCESSING') {
    return { label: 'Processing', tone: 'pending' };
  }
  if (normalized === 'TIMED_OUT' || normalized === 'PAYMENT_RESULT_UNRESOLVED') {
    return { label: 'Pending', tone: 'pending' };
  }
  if (normalized === 'DECLINED_NO_DEBIT') {
    return { label: 'Declined', tone: 'failed' };
  }
  return { label: 'Failed', tone: 'failed' };
}

export function formatShortOrderId(requestId: string): string {
  const clean = (requestId || '').replace(/[^a-zA-Z0-9]/g, '');
  if (!clean) return '#ORDER';
  return `#${clean.slice(0, 8).toUpperCase()}`;
}
