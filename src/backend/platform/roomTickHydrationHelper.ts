import type { TickContext } from "@randseed/server-sdk";
import { validateGuardedHumanAction } from "./actionGuards";
import {
  applyReadyAsyncHistoryResultsToState,
  hydrateCachedHistorySynchronouslyIntoState,
  scheduleAsyncFullHistoryRefresh,
  scheduleAsyncHistoryPageLoad,
  serveCachedHistoryPageSynchronously,
} from "./asyncHistoryRefreshManager";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import { recordOwnerAnalyticsDelta } from "./platformOwnerAnalytics";
import {
  ensureWelcomeBonusRecordedInHistory,
  isPurchaseHistoryCollectionDisabled,
} from "./platformPurchaseHistoryLedger";
import { isRoundHistoryCollectionDisabled } from "./platformRoundHistoryLedger";
import {
  lastUnverifiedHydrationRetryMsByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import { hasReadyRecoveredStandingRead } from "./platformWalletReadCoordinator";
import { syncPlayerRegularBalanceAcrossTables } from "./tableAndBankrollHelpers";
import type {
  BlackjackHostCommand,
  BlackjackPlayerInput,
  RoyalBlackjackRoomState,
} from "./types";

/**
 * Synchronous, 0ms tick hook for history refresh & pagination:
 * 1) Drains any completed background scans/page fetches into room state.
 * 2) Serves cached pages immediately or schedules non-blocking background queries.
 */
export function processHistoryRefreshAndPaginationInputsNonBlocking(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  players?: readonly string[]
): void {
  applyReadyAsyncHistoryResultsToState(state, players);

  const refreshPids = Array.from(
    new Set(
      ctx.inputs
        .filter((inp) => (inp.data as { action?: string } | undefined)?.action === "refresh_purchase_history")
        .map((inp) => (inp.playerId || "").trim())
        .filter((pid) => Boolean(pid) && !pid.startsWith("bot_"))
    )
  );
  if (refreshPids.length > 0) {
    const cloudDisabled =
      isRoundHistoryCollectionDisabled() && isPurchaseHistoryCollectionDisabled();
    for (const pid of refreshPids) {
      hydrateCachedHistorySynchronouslyIntoState(
        state,
        pid,
        state.playerCareerByPlayer?.[pid]?.standingFallback
      );
      if (!cloudDisabled) {
        const scheduled = scheduleAsyncFullHistoryRefresh({
          playerId: pid,
          matchId: state.matchId,
          standingFallback: state.playerCareerByPlayer?.[pid]?.standingFallback,
        });
        if (scheduled) {
          if (!state.historyRefreshPendingByPlayer) state.historyRefreshPendingByPlayer = {};
          state.historyRefreshPendingByPlayer[pid] = true;
        }
      }
    }
  }

  // Coalesce duplicate load_history_page inputs per (playerId, historyType) within the same tick
  const latestPageByKey = new Map<
    string,
    { playerId: string; historyType: "rounds" | "coins"; cursor: string | null; pageSize: number }
  >();
  for (const inp of ctx.inputs) {
    if ((inp.data as { action?: string } | undefined)?.action !== "load_history_page") continue;
    const pid = (inp.playerId || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    const payload = inp.data as {
      historyType?: string;
      cursor?: string | null;
      pageSize?: number;
    };
    const historyType = payload.historyType === "coins" ? "coins" : "rounds";
    const cursor =
      typeof payload.cursor === "string" && payload.cursor.trim()
        ? payload.cursor.trim()
        : null;
    const pageSize =
      typeof payload.pageSize === "number" && Number.isFinite(payload.pageSize)
        ? Math.min(50, Math.max(5, Math.round(payload.pageSize)))
        : 20;
    latestPageByKey.set(`${pid}:${historyType}`, {
      playerId: pid,
      historyType,
      cursor,
      pageSize,
    });
  }

  for (const req of latestPageByKey.values()) {
    const servedNow = serveCachedHistoryPageSynchronously(
      state,
      req.playerId,
      req.historyType,
      req.cursor,
      req.pageSize
    );
    if (!servedNow) {
      const scheduled = scheduleAsyncHistoryPageLoad({
        playerId: req.playerId,
        historyType: req.historyType,
        cursor: req.cursor,
        pageSize: req.pageSize,
      });
      if (scheduled) {
        if (!state.historyRefreshPendingByPlayer) state.historyRefreshPendingByPlayer = {};
        state.historyRefreshPendingByPlayer[req.playerId] = true;
      }
    }
  }
}

async function hydrateSinglePlayerWalletInTick(
  state: RoyalBlackjackRoomState,
  pid: string,
  nowHydrateMs: number
): Promise<void> {
  lastUnverifiedHydrationRetryMsByPlayer.set(pid, nowHydrateMs);
  const loaded = await loadDurablePlayerWallet(pid, state.matchId, 1800);
  if (loaded.status === "read_failed") {
    if (typeof state.walletCoins[pid] !== "number") {
      state.walletCoins[pid] = 0;
    }
    state.durableWalletLoadedByPlayer![pid] = false;
    state.walletSyncStateByPlayer![pid] = "unverified";
    return;
  }
  if (!state.lastPersistedWalletCoinsByPlayer) state.lastPersistedWalletCoinsByPlayer = {};
  state.walletCoins[pid] = loaded.walletCoins;
  state.durableWalletLoadedByPlayer![pid] = true;
  state.walletSyncStateByPlayer![pid] = "verified";
  state.lastPersistedWalletCoinsByPlayer[pid] = loaded.walletCoins;
  if (
    loaded.lastDailyClaimDay &&
    (!state.lastDailyClaimDayByPlayer![pid] ||
      loaded.lastDailyClaimDay > state.lastDailyClaimDayByPlayer![pid])
  ) {
    state.lastDailyClaimDayByPlayer![pid] = loaded.lastDailyClaimDay;
  }
  hydrateCachedHistorySynchronouslyIntoState(state, pid, loaded.standingStats);
  syncPlayerRegularBalanceAcrossTables(state, pid, loaded.walletCoins);
  if (loaded.status === "confirmed_new") {
    if (!state.walletNewlyCreatedByPlayer) state.walletNewlyCreatedByPlayer = {};
    state.walletNewlyCreatedByPlayer[pid] = true;
    ensureWelcomeBonusRecordedInHistory(state, pid);
    state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
    state.totalTokensClaimed = (state.totalTokensClaimed || 0) + DEFAULT_GAME_COINS;
    recordOwnerAnalyticsDelta(state, {
      users: 1,
      tokensIssued: DEFAULT_GAME_COINS,
      tokensClaimed: DEFAULT_GAME_COINS,
    });
    persistRoomWalletsToDurableStore(state, [pid]);
  }
}

export async function hydrateUnverifiedWalletsInTick(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  players?: readonly string[]
): Promise<void> {
  if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
  if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
  if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};

  const guardRejectedPids = new Set<string>();
  const unverifiedCandidates = new Set<string>();
  for (const inp of ctx.inputs) {
    const pid = (inp.playerId || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    if (
      validateGuardedHumanAction(state, pid, inp.data, inp.actionSchemaId) !== null
    ) {
      guardRejectedPids.add(pid);
      continue;
    }
    if (
      state.walletSyncStateByPlayer[pid] === "unverified" ||
      typeof state.walletCoins[pid] !== "number"
    ) {
      unverifiedCandidates.add(pid);
    }
  }

  const nowHydrateMs = Date.now();
  const rosterSet = new Set<string>(state.players);
  if (Array.isArray(players)) {
    for (const pid of players) {
      if (pid) rosterSet.add(pid);
    }
  }
  for (const pid of rosterSet) {
    if (!pid || pid.startsWith("bot_") || guardRejectedPids.has(pid)) continue;
    const isMissingWallet = typeof state.walletCoins[pid] !== "number";
    const isUnverified = state.walletSyncStateByPlayer[pid] === "unverified";
    if (!isMissingWallet && !isUnverified) continue;
    const lastTry = lastUnverifiedHydrationRetryMsByPlayer.get(pid) || 0;
    if (
      isMissingWallet ||
      hasReadyRecoveredStandingRead(pid) ||
      nowHydrateMs - lastTry >= 1500
    ) {
      unverifiedCandidates.add(pid);
    }
  }

  for (const pid of unverifiedCandidates) {
    await hydrateSinglePlayerWalletInTick(state, pid, nowHydrateMs);
  }
}

/**
 * Post-input recovery for players whose guarded action was rejected while their wallet was
 * unverified: validates the rejection strictly against pre-input state first, then hydrates
 * so the returned tick snapshot carries verified balance and fresh action guards.
 */
export async function hydrateRejectedGuardedUnverifiedPlayersAfterInputs(
  state: RoyalBlackjackRoomState,
  candidatePlayerIds: ReadonlySet<string>
): Promise<void> {
  if (candidatePlayerIds.size === 0) return;
  if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
  if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
  if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};

  const nowHydrateMs = Date.now();
  for (const rawPid of candidatePlayerIds) {
    const pid = (rawPid || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    if (
      state.walletSyncStateByPlayer[pid] !== "unverified" &&
      typeof state.walletCoins[pid] === "number"
    ) {
      continue;
    }
    const lastTry = lastUnverifiedHydrationRetryMsByPlayer.get(pid) || 0;
    if (hasReadyRecoveredStandingRead(pid) || nowHydrateMs - lastTry >= 500) {
      await hydrateSinglePlayerWalletInTick(state, pid, nowHydrateMs);
    }
  }
}
