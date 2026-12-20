import {
  COIN_PACK_CATALOG,
  DAILY_FREE_CLAIM_COINS,
  DAILY_FREE_CLAIM_ITEM_ID,
  DAILY_FREE_CLAIM_PACK_NAME,
  WELCOME_BONUS_COINS,
  WELCOME_BONUS_ITEM_ID,
  WELCOME_BONUS_PACK_NAME,
  buildDailyClaimRequestId,
  getCoinPackByItemId,
  isDailyClaimRecord,
  isWelcomeBonusRecord,
} from '../../../backend/platform/coinPackCatalog';
import type {
  CoinPurchaseRecord,
  PlayerCoinSummary,
  PurchaseFeedbackNotice,
} from '../../../store/game/storeTypes';

export type CoinRecordKind = 'purchase' | 'claim' | 'welcome';

export interface DisplayCoinPurchaseRecord {
  requestId: string;
  recordKind: CoinRecordKind;
  itemId: string;
  packName: string;
  packTitle: string;
  usdAmount: number;
  gcoinAmount: number;
  coinsExpected: number;
  coinsAdded: number;
  status: string;
  code?: string;
  claimDay?: string;
  timestamp: number;
}

export interface CoinPurchaseSummary {
  welcomeBonusCoins: number;
  dailyClaimedCoins: number;
  dailyClaimsCount: number;
  totalPurchasedCoins: number;
  totalClaimedCoins: number;
  totalAcquiredCoins: number;
  fulfilledOrdersCount: number;
  claimedCount: number;
  pendingOrdersCount: number;
  failedOrdersCount: number;
  totalOrdersCount: number;
  totalRecordsCount: number;
  totalGcoinSpent: number;
  totalUsdSpent: number;
}

export interface PurchaseStatusBadgeMeta {
  label: string;
  tone: 'fulfilled' | 'claimed' | 'welcome' | 'pending' | 'failed';
}

function purchaseStatusPriority(status: string): number {
  const s = status.trim().toUpperCase();
  if (s === 'FULFILLED' || s === 'CLAIMED') return 4;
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

  const isWelcome = isWelcomeBonusRecord({
    itemId: raw.itemId,
    requestId,
  });
  if (isWelcome) {
    const coinsAdded = Math.max(0, Math.round(Number(raw.coinsAdded || 0))) || WELCOME_BONUS_COINS;
    const packName =
      (typeof raw.packName === 'string' && raw.packName.trim()) || WELCOME_BONUS_PACK_NAME;
    const timestamp = Math.max(0, Math.round(Number(raw.timestamp || 0)));
    return {
      requestId,
      recordKind: 'welcome',
      itemId: WELCOME_BONUS_ITEM_ID,
      packName,
      packTitle: extractPackTitle(packName),
      usdAmount: 0,
      gcoinAmount: 0,
      coinsExpected: coinsAdded,
      coinsAdded,
      status: 'WELCOME',
      code: 'WELCOME',
      timestamp,
    };
  }

  const isClaim = isDailyClaimRecord({
    itemId: raw.itemId,
    status: raw.status,
    requestId,
  });

  if (isClaim) {
    const coinsAdded = Math.max(0, Math.round(Number(raw.coinsAdded || 0))) || DAILY_FREE_CLAIM_COINS;
    const rawCode = typeof raw.code === 'string' ? raw.code.trim() : '';
    const claimDay =
      /^\d{4}-\d{2}-\d{2}$/.test(rawCode)
        ? rawCode
        : requestId.match(/(\d{4}-\d{2}-\d{2})/)?.[1];
    const packName =
      (typeof raw.packName === 'string' && raw.packName.trim()) || DAILY_FREE_CLAIM_PACK_NAME;
    const rawTs = Math.max(0, Math.round(Number(raw.timestamp || 0)));
    const fallbackTs = claimDay ? Date.parse(`${claimDay}T12:00:00.000Z`) : 0;
    const timestamp = rawTs > 0 ? rawTs : Number.isFinite(fallbackTs) ? fallbackTs : 0;

    return {
      requestId,
      recordKind: 'claim',
      itemId: DAILY_FREE_CLAIM_ITEM_ID,
      packName,
      packTitle: extractPackTitle(packName),
      usdAmount: 0,
      gcoinAmount: 0,
      coinsExpected: coinsAdded,
      coinsAdded,
      status: 'CLAIMED',
      ...(claimDay ? { code: claimDay, claimDay } : rawCode ? { code: rawCode } : {}),
      timestamp,
    };
  }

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
    recordKind: 'purchase',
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
  liveFeedback: readonly PurchaseFeedbackNotice[] | undefined,
  fallbackClaimDay?: string | null,
  playerId?: string | null
): DisplayCoinPurchaseRecord[] {
  const byRequestId = new Map<string, DisplayCoinPurchaseRecord>();
  const claimedDays = new Set<string>();

  const ingest = (entry: DisplayCoinPurchaseRecord | null) => {
    if (!entry) return;
    if (entry.recordKind === 'claim' && entry.claimDay) {
      claimedDays.add(entry.claimDay);
    }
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

  const cleanFallbackDay =
    typeof fallbackClaimDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fallbackClaimDay.trim())
      ? fallbackClaimDay.trim()
      : '';
  if (cleanFallbackDay && !claimedDays.has(cleanFallbackDay)) {
    const fallbackTs = Date.parse(`${cleanFallbackDay}T12:00:00.000Z`);
    ingest(
      normalizeRecord({
        requestId: buildDailyClaimRequestId(playerId || 'self', cleanFallbackDay),
        itemId: DAILY_FREE_CLAIM_ITEM_ID,
        packName: DAILY_FREE_CLAIM_PACK_NAME,
        usdAmount: 0,
        gcoinAmount: 0,
        coinsAdded: DAILY_FREE_CLAIM_COINS,
        status: 'CLAIMED',
        code: cleanFallbackDay,
        timestamp: Number.isFinite(fallbackTs) ? fallbackTs : Date.now(),
      })
    );
  }

  return Array.from(byRequestId.values()).sort((a, b) => {
    const wa = a.recordKind === 'welcome' ? 1 : 0;
    const wb = b.recordKind === 'welcome' ? 1 : 0;
    if (wa !== wb) return wa - wb;
    return b.timestamp - a.timestamp || b.requestId.localeCompare(a.requestId);
  });
}

export function summarizeCoinPurchases(
  records: readonly DisplayCoinPurchaseRecord[],
  serverCoinSummary?: PlayerCoinSummary | null
): CoinPurchaseSummary {
  let welcomeBonusCoins = 0;
  let dailyClaimedCoins = 0;
  let dailyClaimsCount = 0;
  let totalPurchasedCoins = 0;
  let fulfilledOrdersCount = 0;
  let claimedCount = 0;
  let pendingOrdersCount = 0;
  let failedOrdersCount = 0;
  let totalOrdersCount = 0;
  let totalGcoinSpent = 0;
  let totalUsdSpent = 0;

  for (const rec of records) {
    if (rec.recordKind === 'welcome') {
      claimedCount += 1;
      welcomeBonusCoins += rec.coinsAdded > 0 ? rec.coinsAdded : rec.coinsExpected;
      continue;
    }
    if (rec.recordKind === 'claim') {
      claimedCount += 1;
      dailyClaimsCount += 1;
      dailyClaimedCoins += rec.coinsAdded > 0 ? rec.coinsAdded : rec.coinsExpected;
      continue;
    }
    totalOrdersCount += 1;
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

  let totalClaimedCoins = welcomeBonusCoins + dailyClaimedCoins;
  let totalRecordsCount = records.length;

  if (serverCoinSummary && typeof serverCoinSummary.totalAcquiredCoins === 'number') {
    welcomeBonusCoins = Math.max(welcomeBonusCoins, serverCoinSummary.welcomeBonusCoins || 0);
    dailyClaimedCoins = Math.max(dailyClaimedCoins, serverCoinSummary.dailyClaimedCoins || 0);
    dailyClaimsCount = Math.max(dailyClaimsCount, serverCoinSummary.dailyClaimsCount || 0);
    totalClaimedCoins = Math.max(
      welcomeBonusCoins + dailyClaimedCoins,
      serverCoinSummary.totalClaimedCoins || 0
    );
    totalPurchasedCoins = Math.max(
      totalPurchasedCoins,
      serverCoinSummary.totalPurchasedCoins || 0
    );
    fulfilledOrdersCount = Math.max(
      fulfilledOrdersCount,
      serverCoinSummary.fulfilledOrdersCount || 0
    );
    pendingOrdersCount = Math.max(pendingOrdersCount, serverCoinSummary.pendingOrdersCount || 0);
    failedOrdersCount = Math.max(failedOrdersCount, serverCoinSummary.failedOrdersCount || 0);
    totalOrdersCount = Math.max(totalOrdersCount, serverCoinSummary.totalOrdersCount || 0);
    totalGcoinSpent = Math.max(totalGcoinSpent, serverCoinSummary.totalGcoinSpent || 0);
    totalUsdSpent = Math.max(totalUsdSpent, serverCoinSummary.totalUsdSpent || 0);
    const serverClaimRecordsCount =
      (serverCoinSummary.welcomeBonusCoins > 0 ? 1 : 0) +
      (serverCoinSummary.dailyClaimsCount || 0);
    claimedCount = Math.max(claimedCount, serverClaimRecordsCount);
    totalRecordsCount = Math.max(totalRecordsCount, serverCoinSummary.totalRecordsCount || 0);
  }

  return {
    welcomeBonusCoins,
    dailyClaimedCoins,
    dailyClaimsCount,
    totalPurchasedCoins,
    totalClaimedCoins,
    totalAcquiredCoins: totalPurchasedCoins + totalClaimedCoins,
    fulfilledOrdersCount,
    claimedCount,
    pendingOrdersCount,
    failedOrdersCount,
    totalOrdersCount,
    totalRecordsCount,
    totalGcoinSpent,
    totalUsdSpent,
  };
}

export function formatPurchaseStatusBadge(status: string): PurchaseStatusBadgeMeta {
  const normalized = (status || '').trim().toUpperCase();
  if (normalized === 'WELCOME') {
    return { label: 'Welcome', tone: 'welcome' };
  }
  if (normalized === 'CLAIMED') {
    return { label: 'Claimed', tone: 'claimed' };
  }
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
