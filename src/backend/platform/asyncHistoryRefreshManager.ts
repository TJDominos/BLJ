import { deterministicTimestampMs } from "./constantsAndTime";
import {
  inMemoryPlayerCareerByPlayer,
  inMemoryPlayerRoundHistoryByPlayer,
  inMemoryPurchaseHistoryByPlayer,
} from "./platformLedgerStore";
import {
  loadDurablePlayerCareerHistory,
  mergeCareerSnapshots,
} from "./platformCareerHistoryLedger";
import {
  ensureDailyClaimBackfilledInHistory,
  ensureWelcomeBonusRecordedInHistory,
  isPurchaseHistoryCollectionDisabled,
  loadDurablePlayerPurchaseHistory,
  loadPlayerCoinHistoryPage,
  refreshPlayerCoinSummaryInState,
} from "./platformPurchaseHistoryLedger";
import {
  mergeAllCoinPurchaseRecords,
  paginateMemoryList,
} from "./platformPurchaseHistoryHelpers";
import {
  DEFAULT_ROUND_HISTORY_PAGE_SIZE,
  type FullPlayerRoundHistoryScanResult,
  computeAggregatesFromRoundRecords,
  isRoundHistoryCollectionDisabled,
  loadAllPlayerRoundHistoryAndAggregates,
  loadPlayerRoundHistoryPage,
  mergeUnboundedRoundLists,
} from "./platformRoundHistoryLedger";
import { loadDurablePlayerWallet } from "./platformWalletLedger";
import type {
  CoinPurchaseRecord,
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerStandingSummary,
  RoyalBlackjackRoomState,
} from "./types";

interface CompletedFullHistoryRefresh {
  standingStats?: PlayerStandingSummary | null;
  lastDailyClaimDay?: string;
  purchaseRecords: CoinPurchaseRecord[];
  careerDoc: PlayerCareerSnapshot | null;
  roundScan: FullPlayerRoundHistoryScanResult;
}

interface CompletedHistoryPageLoad {
  historyType: "rounds" | "coins";
  requestedCursor: string | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
  roundItems?: PlayerCareerRoundRecord[];
  coinItems?: CoinPurchaseRecord[];
}

const DEFAULT_BACKGROUND_REFRESH_BUDGET_MS = 6000;
const DEFAULT_BACKGROUND_PAGE_BUDGET_MS = 5000;

const inFlightFullRefreshByPlayer = new Map<string, Promise<void>>();
const completedFullRefreshByPlayer = new Map<string, CompletedFullHistoryRefresh>();
const lastFullRefreshCompletedMsByPlayer = new Map<string, number>();

const inFlightPageLoadByKey = new Map<string, Promise<void>>();
const inFlightPageCountByPlayer = new Map<string, number>();
const completedPageLoadByPlayer = new Map<string, CompletedHistoryPageLoad[]>();

export function resetAsyncHistoryRefreshManagerForTests(): void {
  inFlightFullRefreshByPlayer.clear();
  completedFullRefreshByPlayer.clear();
  lastFullRefreshCompletedMsByPlayer.clear();
  inFlightPageLoadByKey.clear();
  inFlightPageCountByPlayer.clear();
  completedPageLoadByPlayer.clear();
}

export function isAsyncHistoryRefreshInFlight(playerId: string): boolean {
  const cleanId = (playerId || "").trim();
  if (!cleanId) return false;
  return (
    inFlightFullRefreshByPlayer.has(cleanId) ||
    (inFlightPageCountByPlayer.get(cleanId) || 0) > 0
  );
}

export function hasPendingAsyncHistoryResultsForRoom(
  state: RoyalBlackjackRoomState,
  players?: readonly string[]
): boolean {
  const roster = players !== undefined ? players : state.players || [];
  for (const pid of roster) {
    if (!pid || pid.startsWith("bot_")) continue;
    if (
      completedFullRefreshByPlayer.has(pid) ||
      (completedPageLoadByPlayer.get(pid)?.length || 0) > 0
    ) {
      return true;
    }
    if (state.historyRefreshPendingByPlayer?.[pid] && !isAsyncHistoryRefreshInFlight(pid)) {
      return true;
    }
  }
  if (state.historyRefreshPendingByPlayer) {
    for (const [pid, pending] of Object.entries(state.historyRefreshPendingByPlayer)) {
      if (!pending) continue;
      if (
        completedFullRefreshByPlayer.has(pid) ||
        (completedPageLoadByPlayer.get(pid)?.length || 0) > 0 ||
        !isAsyncHistoryRefreshInFlight(pid)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function scheduleAsyncFullHistoryRefresh(params: {
  playerId: string;
  matchId: string;
  standingFallback?: PlayerStandingSummary | null;
  budgetMs?: number;
}): boolean {
  const cleanId = (params.playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) return false;
  if (inFlightFullRefreshByPlayer.has(cleanId)) return true;

  const budgetMs = Math.max(500, params.budgetMs ?? DEFAULT_BACKGROUND_REFRESH_BUDGET_MS);
  const run = (async () => {
    try {
      const [walletRes, purchaseRecords, careerDoc, roundScan] = await Promise.all([
        loadDurablePlayerWallet(cleanId, params.matchId, Math.min(2500, budgetMs)),
        loadDurablePlayerPurchaseHistory(cleanId, budgetMs),
        loadDurablePlayerCareerHistory(cleanId, Math.min(2500, budgetMs)),
        loadAllPlayerRoundHistoryAndAggregates(cleanId, budgetMs),
      ]);
      lastFullRefreshCompletedMsByPlayer.set(cleanId, Date.now());
      completedFullRefreshByPlayer.set(cleanId, {
        standingStats: walletRes?.standingStats ?? params.standingFallback ?? null,
        lastDailyClaimDay: walletRes?.lastDailyClaimDay,
        purchaseRecords,
        careerDoc,
        roundScan,
      });
    } catch {
      // Best-effort background refresh; next tick will clear pending flag safely
    } finally {
      inFlightFullRefreshByPlayer.delete(cleanId);
    }
  })();

  inFlightFullRefreshByPlayer.set(cleanId, run);
  return true;
}

export function scheduleAsyncHistoryPageLoad(params: {
  playerId: string;
  historyType: "rounds" | "coins";
  cursor: string | null;
  pageSize: number;
  budgetMs?: number;
}): boolean {
  const cleanId = (params.playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) return false;

  const key = `${cleanId}:${params.historyType}:${params.cursor ?? "first"}:${params.pageSize}`;
  if (inFlightPageLoadByKey.has(key)) return true;

  const budgetMs = Math.max(500, params.budgetMs ?? DEFAULT_BACKGROUND_PAGE_BUDGET_MS);
  inFlightPageCountByPlayer.set(cleanId, (inFlightPageCountByPlayer.get(cleanId) || 0) + 1);

  const run = (async () => {
    try {
      if (params.historyType === "coins") {
        const page = await loadPlayerCoinHistoryPage(
          cleanId,
          params.cursor,
          params.pageSize,
          budgetMs
        );
        lastFullRefreshCompletedMsByPlayer.set(cleanId, Date.now());
        const queue = completedPageLoadByPlayer.get(cleanId) || [];
        queue.push({
          historyType: "coins",
          requestedCursor: params.cursor,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          totalCount: page.totalCount,
          coinItems: page.items,
        });
        completedPageLoadByPlayer.set(cleanId, queue);
      } else {
        const page = await loadPlayerRoundHistoryPage(
          cleanId,
          params.cursor,
          params.pageSize,
          budgetMs
        );
        lastFullRefreshCompletedMsByPlayer.set(cleanId, Date.now());
        const queue = completedPageLoadByPlayer.get(cleanId) || [];
        queue.push({
          historyType: "rounds",
          requestedCursor: params.cursor,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          totalCount: page.totalCount,
          roundItems: page.items,
        });
        completedPageLoadByPlayer.set(cleanId, queue);
      }
    } catch {
      // Best-effort background page load; next tick clears pending flag
    } finally {
      inFlightPageLoadByKey.delete(key);
      const nextCount = Math.max(0, (inFlightPageCountByPlayer.get(cleanId) || 1) - 1);
      if (nextCount === 0) {
        inFlightPageCountByPlayer.delete(cleanId);
      } else {
        inFlightPageCountByPlayer.set(cleanId, nextCount);
      }
    }
  })();

  inFlightPageLoadByKey.set(key, run);
  return true;
}

export function hydrateCachedHistorySynchronouslyIntoState(
  state: RoyalBlackjackRoomState,
  playerId: string,
  standingFallback?: PlayerStandingSummary | null
): void {
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) return;

  const cachedCoins = mergeAllCoinPurchaseRecords(
    inMemoryPurchaseHistoryByPlayer.get(cleanId),
    state.purchaseHistoryByPlayer?.[cleanId]
  );
  if (cachedCoins.length > 0) {
    inMemoryPurchaseHistoryByPlayer.set(cleanId, cachedCoins);
  }
  ensureWelcomeBonusRecordedInHistory(state, cleanId);
  if (state.lastDailyClaimDayByPlayer?.[cleanId]) {
    ensureDailyClaimBackfilledInHistory(state, cleanId, state.lastDailyClaimDayByPlayer[cleanId]);
  }
  refreshPlayerCoinSummaryInState(state, cleanId);

  const cachedCareer = inMemoryPlayerCareerByPlayer.get(cleanId) || null;
  const cachedRounds = mergeUnboundedRoundLists(
    inMemoryPlayerRoundHistoryByPlayer.get(cleanId),
    cachedCareer?.recentRounds,
    state.playerCareerByPlayer?.[cleanId]?.recentRounds
  );
  let scanSnap: PlayerCareerSnapshot | null = null;
  if (cachedRounds.length > 0) {
    const computed = computeAggregatesFromRoundRecords(cleanId, cachedRounds);
    const page1 = paginateMemoryList(cachedRounds, null, DEFAULT_ROUND_HISTORY_PAGE_SIZE);
    scanSnap = {
      aggregates: computed.aggregates,
      recentRounds: page1.items,
      ...(computed.firstRecordedRoundTs ? { firstRecordedRoundTs: computed.firstRecordedRoundTs } : {}),
      totalRecordedRoundsCount: cachedRounds.length,
      roundsNextCursor: page1.nextCursor,
      updatedAtMs: deterministicTimestampMs(state),
    };
  }
  const existing = state.playerCareerByPlayer?.[cleanId] || null;
  if (scanSnap || cachedCareer || existing || standingFallback) {
    const mergedFirst = mergeCareerSnapshots(scanSnap, cachedCareer, standingFallback);
    const merged = mergeCareerSnapshots(mergedFirst, existing, standingFallback);
    if (!state.playerCareerByPlayer) state.playerCareerByPlayer = {};
    state.playerCareerByPlayer[cleanId] = merged;
    inMemoryPlayerCareerByPlayer.set(cleanId, merged);
  }
}

export function serveCachedHistoryPageSynchronously(
  state: RoyalBlackjackRoomState,
  playerId: string,
  historyType: "rounds" | "coins",
  cursor: string | null,
  pageSize: number
): boolean {
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) return false;

  const isWarm = lastFullRefreshCompletedMsByPlayer.has(cleanId);
  if (historyType === "coins") {
    const cached = mergeAllCoinPurchaseRecords(
      inMemoryPurchaseHistoryByPlayer.get(cleanId),
      state.purchaseHistoryByPlayer?.[cleanId]
    );
    const canServeFromCache =
      isPurchaseHistoryCollectionDisabled() ||
      isWarm ||
      (Boolean(cursor?.startsWith("offset:")) && cached.length > 0);
    if (!canServeFromCache) return false;

    const page = paginateMemoryList(cached, cursor, pageSize);
    if (!state.historyPageResponseByPlayer) state.historyPageResponseByPlayer = {};
    const prevSeq = state.historyPageResponseByPlayer[cleanId]?.pageSeq || 0;
    state.historyPageResponseByPlayer[cleanId] = {
      historyType: "coins",
      pageSeq: prevSeq + 1,
      requestedCursor: cursor,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      totalCount: page.totalCount,
      coinItems: page.items,
    };
    return true;
  }

  const cachedRounds = mergeUnboundedRoundLists(
    inMemoryPlayerRoundHistoryByPlayer.get(cleanId),
    inMemoryPlayerCareerByPlayer.get(cleanId)?.recentRounds,
    state.playerCareerByPlayer?.[cleanId]?.recentRounds
  );
  const canServeFromCache =
    isRoundHistoryCollectionDisabled() ||
    isWarm ||
    (Boolean(cursor?.startsWith("offset:")) && cachedRounds.length > 0);
  if (!canServeFromCache) return false;

  const page = paginateMemoryList(cachedRounds, cursor, pageSize);
  if (!state.historyPageResponseByPlayer) state.historyPageResponseByPlayer = {};
  const prevSeq = state.historyPageResponseByPlayer[cleanId]?.pageSeq || 0;
  state.historyPageResponseByPlayer[cleanId] = {
    historyType: "rounds",
    pageSeq: prevSeq + 1,
    requestedCursor: cursor,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
    roundItems: page.items,
  };
  return true;
}

export function applyReadyAsyncHistoryResultsToState(
  state: RoyalBlackjackRoomState,
  players?: readonly string[]
): boolean {
  const candidateIds = new Set<string>();
  const roster = players !== undefined ? players : state.players || [];
  for (const pid of roster) {
    if (pid && !pid.startsWith("bot_")) candidateIds.add(pid);
  }
  if (state.historyRefreshPendingByPlayer) {
    for (const pid of Object.keys(state.historyRefreshPendingByPlayer)) {
      if (pid && !pid.startsWith("bot_")) candidateIds.add(pid);
    }
  }

  let mutated = false;
  const detNowMs = deterministicTimestampMs(state);

  for (const pid of candidateIds) {
    const fullResult = completedFullRefreshByPlayer.get(pid);
    if (fullResult) {
      completedFullRefreshByPlayer.delete(pid);
      if (fullResult.lastDailyClaimDay) {
        if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};
        if (!state.lastDailyClaimDayByPlayer[pid]) {
          state.lastDailyClaimDayByPlayer[pid] = fullResult.lastDailyClaimDay;
        }
      }
      const fullCoins = mergeAllCoinPurchaseRecords(
        fullResult.purchaseRecords,
        inMemoryPurchaseHistoryByPlayer.get(pid),
        state.purchaseHistoryByPlayer?.[pid]
      );
      if (fullCoins.length > 0) {
        inMemoryPurchaseHistoryByPlayer.set(pid, fullCoins);
      }
      ensureWelcomeBonusRecordedInHistory(state, pid);
      if (state.lastDailyClaimDayByPlayer?.[pid]) {
        ensureDailyClaimBackfilledInHistory(state, pid, state.lastDailyClaimDayByPlayer[pid]);
      }
      refreshPlayerCoinSummaryInState(state, pid);

      const scan = fullResult.roundScan;
      const fullScanSnap: PlayerCareerSnapshot | null =
        scan.totalCount > 0
          ? {
              aggregates: scan.aggregates,
              recentRounds: scan.rounds.slice(0, DEFAULT_ROUND_HISTORY_PAGE_SIZE),
              ...(scan.firstRecordedRoundTs ? { firstRecordedRoundTs: scan.firstRecordedRoundTs } : {}),
              totalRecordedRoundsCount: scan.totalCount,
              roundsNextCursor: scan.firstPageNextCursor,
              updatedAtMs: detNowMs,
            }
          : null;
      const existingCareer = state.playerCareerByPlayer?.[pid] || null;
      const standingFallback =
        fullResult.standingStats ?? existingCareer?.standingFallback ?? null;
      if (fullScanSnap || fullResult.careerDoc || existingCareer || standingFallback) {
        const mergedFirst = mergeCareerSnapshots(fullScanSnap, fullResult.careerDoc, standingFallback);
        const merged = mergeCareerSnapshots(mergedFirst, existingCareer, standingFallback);
        if (!state.playerCareerByPlayer) state.playerCareerByPlayer = {};
        state.playerCareerByPlayer[pid] = merged;
        inMemoryPlayerCareerByPlayer.set(pid, merged);
      }
      mutated = true;
    }

    const pageQueue = completedPageLoadByPlayer.get(pid);
    if (pageQueue && pageQueue.length > 0) {
      completedPageLoadByPlayer.delete(pid);
      if (!state.historyPageResponseByPlayer) state.historyPageResponseByPlayer = {};
      for (const page of pageQueue) {
        const prevSeq = state.historyPageResponseByPlayer[pid]?.pageSeq || 0;
        state.historyPageResponseByPlayer[pid] = {
          historyType: page.historyType,
          pageSeq: prevSeq + 1,
          requestedCursor: page.requestedCursor,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          totalCount: page.totalCount,
          ...(page.roundItems ? { roundItems: page.roundItems } : {}),
          ...(page.coinItems ? { coinItems: page.coinItems } : {}),
        };
      }
      hydrateCachedHistorySynchronouslyIntoState(
        state,
        pid,
        state.playerCareerByPlayer?.[pid]?.standingFallback
      );
      mutated = true;
    }

    if (state.historyRefreshPendingByPlayer?.[pid] && !isAsyncHistoryRefreshInFlight(pid)) {
      delete state.historyRefreshPendingByPlayer[pid];
      mutated = true;
    }
  }

  return mutated;
}
