import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import {
  getConfirmedClaimDayKey,
  queuePlayerDailyClaimFlush,
  readPlayerDailyClaimFromCloud,
} from "./platformDailyClaimLedger";
import {
  type DurableAccountSnapshot,
  cleanPositiveInt,
  cleanSignedInt,
  ensureLocalAdapterHydrated,
  inMemoryPlayerAccountLedger,
  notifyLocalAdapterSaved,
  persistedPrimaryRoundHistory,
  persistedRecentSettledRounds,
  setPersistedPrimaryRoundHistory,
  setPersistedRecentSettledRounds,
} from "./platformLedgerStore";
import {
  PLATFORM_DATA_READ_TIMEOUT_MS,
  PLATFORM_READ_TIMEOUT,
  isStandingsCollectionDisabled,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import {
  awaitPendingStandingFlush,
  bumpStandingMutationVersion,
  confirmedCloudStandingByPlayer,
  flushPlayerStandingToPlatformDataAsync,
  getStandingMutationVersion,
  hasPendingStandingSync,
  mergePendingStandingDelta,
  resolveSnapshotWithUncommittedDelta,
} from "./platformStandingCloudSync";
import {
  acquireStandingCloudRead,
  consumeReadyRecoveredStandingRead,
  markStandingReadTimedOut,
} from "./platformWalletReadCoordinator";
import {
  collectRoomWalletPersistenceCandidates,
  computePlayerTotalAccountCoinsInRoom,
  computeStandingStatDeltasForPlayer,
  hasActiveRoomFinancialStake,
  isPrivateBankrollRegularTable,
} from "./roomWalletAccountingHelpers";
import type { PlayerStandingSummary, RoyalBlackjackRoomState } from "./types";

export { flushPlayerStandingToPlatformDataAsync } from "./platformStandingCloudSync";
export {
  computePlayerTotalAccountCoinsInRoom,
  hasActiveRoomFinancialStake,
  isPrivateBankrollRegularTable,
} from "./roomWalletAccountingHelpers";

export type DurableWalletLoadStatus = "found" | "confirmed_new" | "read_failed";

export interface DurableWalletLoadResult {
  status: DurableWalletLoadStatus;
  walletCoins: number;
  found: boolean;
  lastDailyClaimDay: string | null;
  revision: number;
  standingStats?: PlayerStandingSummary;
}

export const lastUnverifiedHydrationRetryMsByPlayer = new Map<string, number>();
export const countedStandingRoundIdsByPlayer = new Map<string, Set<string>>();
export const countedStandingTournamentKeysByPlayer = new Map<string, Set<string>>();

const toStandingSummary = (snap: {
  handsPlayed: number;
  handsWon: number;
  blackjacks: number;
  netProfit: number;
}): PlayerStandingSummary => ({
  handsPlayed: cleanPositiveInt(snap.handsPlayed),
  handsWon: cleanPositiveInt(snap.handsWon),
  blackjacks: cleanPositiveInt(snap.blackjacks),
  netProfit: cleanSignedInt(snap.netProfit),
});

const confirmedNewResult = (
  lastDailyClaimDay: string | null = null,
  revision = 0
): DurableWalletLoadResult => ({
  status: "confirmed_new",
  walletCoins: DEFAULT_GAME_COINS,
  found: false,
  lastDailyClaimDay,
  revision,
});

function readFailedResult(lastDailyClaimDay: string | null = null): DurableWalletLoadResult {
  return {
    status: "read_failed",
    walletCoins: 0,
    found: false,
    lastDailyClaimDay,
    revision: 0,
  };
}

export function getSynchronousDurableWallet(
  playerId: string,
  currentMatchId?: string
): DurableWalletLoadResult {
  ensureLocalAdapterHydrated();
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) return confirmedNewResult();
  const local = inMemoryPlayerAccountLedger.get(cleanId);
  if (!local || typeof local.walletCoins !== "number" || !Number.isFinite(local.walletCoins) || local.walletCoins < 0) {
    return isStandingsCollectionDisabled() ? confirmedNewResult() : readFailedResult();
  }
  const resolvedCoins =
    currentMatchId &&
    local.activeMatchId === currentMatchId &&
    typeof local.liquidWalletCoins === "number" &&
    local.liquidWalletCoins >= 0
      ? local.liquidWalletCoins
      : local.walletCoins;
  return {
    status: "found",
    walletCoins: resolvedCoins,
    found: true,
    lastDailyClaimDay: local.lastDailyClaimDay || null,
    revision: local.revision || 0,
    standingStats: toStandingSummary(local),
  };
}

export async function loadDurablePlayerWallet(
  playerId: string,
  currentMatchId?: string,
  budgetMs = PLATFORM_DATA_READ_TIMEOUT_MS
): Promise<DurableWalletLoadResult> {
  ensureLocalAdapterHydrated();
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) return confirmedNewResult();

  const effectiveBudgetMs = Math.max(200, budgetMs);
  const deadlineMs = Date.now() + effectiveBudgetMs;

  // Ensure any in-flight or queued standing delta for this player flushes before reading cloud
  const standingFlushSettled = await awaitPendingStandingFlush(
    cleanId,
    Math.min(600, Math.floor(effectiveBudgetMs / 2))
  );

  if (!isStandingsCollectionDisabled() && (!standingFlushSettled || hasPendingStandingSync(cleanId))) {
    return readFailedResult(
      getConfirmedClaimDayKey(cleanId) ||
        inMemoryPlayerAccountLedger.get(cleanId)?.lastDailyClaimDay ||
        null
    );
  }

  const readStartVersion = getStandingMutationVersion(cleanId);
  let bestSnap = inMemoryPlayerAccountLedger.get(cleanId) || null;
  let cloudReadSucceeded = false;
  let cloudConfirmedAbsent = false;
  let cloudAbsentRevision = 0;

  const standingsReadTask = (async () => {
    if (isStandingsCollectionDisabled()) return;

    // 0ms timeout recovery: adopt verified late completion from a prior timed-out read
    const recovered = consumeReadyRecoveredStandingRead(cleanId);
    if (recovered) {
      if (recovered.kind === "found") {
        cloudReadSucceeded = true;
        bestSnap = inMemoryPlayerAccountLedger.get(cleanId) || bestSnap;
        return;
      }
      if (recovered.kind === "confirmed_absent") {
        cloudReadSucceeded = true;
        cloudConfirmedAbsent = true;
        cloudAbsentRevision = recovered.revision;
        bestSnap = null;
        return;
      }
    }

    const remainingMs = Math.max(25, deadlineMs - Date.now());
    const readEntry = acquireStandingCloudRead(cleanId, currentMatchId);
    const outcome = await readWithTimeout(readEntry.promise, remainingMs);
    if (outcome === PLATFORM_READ_TIMEOUT) {
      markStandingReadTimedOut(readEntry);
      return;
    }

    if (outcome.kind === "cloud_disabled") {
      return;
    }
    if (outcome.kind === "found") {
      cloudReadSucceeded = true;
      bestSnap = inMemoryPlayerAccountLedger.get(cleanId) || bestSnap;
      return;
    }
    if (outcome.kind === "confirmed_absent") {
      cloudReadSucceeded = true;
      cloudConfirmedAbsent = true;
      cloudAbsentRevision = outcome.revision;
      bestSnap = null;
      return;
    }
    if (outcome.kind === "stale_discarded") {
      // A newer local mutation or confirmed cloud revision superseded this late read;
      // preserve the newest authoritative state if no write is still pending.
      if (!hasPendingStandingSync(cleanId) && getStandingMutationVersion(cleanId) !== readStartVersion) {
        cloudReadSucceeded = true;
        bestSnap = resolveSnapshotWithUncommittedDelta(cleanId, null, 0) ?? bestSnap;
      }
    }
  })();

  await Promise.all([
    standingsReadTask,
    readPlayerDailyClaimFromCloud(cleanId, Math.min(effectiveBudgetMs, 1500)),
  ]);

  const syncedClaimDayKey = getConfirmedClaimDayKey(cleanId);
  const resolvedClaimDay =
    syncedClaimDayKey && (!bestSnap?.lastDailyClaimDay || syncedClaimDayKey > bestSnap.lastDailyClaimDay)
      ? syncedClaimDayKey
      : bestSnap?.lastDailyClaimDay || syncedClaimDayKey || null;

  // Re-check dynamically AFTER schema/get so GAME_DATA_DISABLED / 501 / 4xx takes effect on the first call
  const cloudStillEnabled = !isStandingsCollectionDisabled();

  if (cloudStillEnabled && hasPendingStandingSync(cleanId)) {
    return readFailedResult(resolvedClaimDay);
  }

  const mutatedDuringRead = getStandingMutationVersion(cleanId) !== readStartVersion;
  if (mutatedDuringRead) {
    bestSnap = resolveSnapshotWithUncommittedDelta(cleanId, null, 0) ?? bestSnap;
  }

  if (
    syncedClaimDayKey &&
    bestSnap &&
    (!bestSnap.lastDailyClaimDay || syncedClaimDayKey > bestSnap.lastDailyClaimDay)
  ) {
    bestSnap = { ...bestSnap, lastDailyClaimDay: syncedClaimDayKey };
    const liveLocal = inMemoryPlayerAccountLedger.get(cleanId);
    if (liveLocal && (!liveLocal.lastDailyClaimDay || syncedClaimDayKey > liveLocal.lastDailyClaimDay)) {
      inMemoryPlayerAccountLedger.set(cleanId, { ...liveLocal, lastDailyClaimDay: syncedClaimDayKey });
      notifyLocalAdapterSaved();
    } else if (!liveLocal && !mutatedDuringRead) {
      inMemoryPlayerAccountLedger.set(cleanId, bestSnap);
      notifyLocalAdapterSaved();
    }
  }

  if (cloudStillEnabled && !cloudReadSucceeded) {
    return readFailedResult(resolvedClaimDay);
  }

  if (
    bestSnap &&
    typeof bestSnap.walletCoins === "number" &&
    Number.isFinite(bestSnap.walletCoins) &&
    bestSnap.walletCoins >= 0
  ) {
    const resolvedCoins =
      currentMatchId &&
      bestSnap.activeMatchId === currentMatchId &&
      typeof bestSnap.liquidWalletCoins === "number" &&
      bestSnap.liquidWalletCoins >= 0
        ? bestSnap.liquidWalletCoins
        : bestSnap.walletCoins;
    return {
      status: "found",
      walletCoins: resolvedCoins,
      found: true,
      lastDailyClaimDay: resolvedClaimDay,
      revision: bestSnap.revision || 0,
      standingStats: toStandingSummary(bestSnap),
    };
  }

  if (!cloudStillEnabled || (cloudReadSucceeded && cloudConfirmedAbsent)) {
    return confirmedNewResult(resolvedClaimDay, cloudAbsentRevision);
  }
  return readFailedResult(resolvedClaimDay);
}

function dedupeByRoundId<T extends { roundId?: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of items) {
    if (!r?.roundId || seen.has(r.roundId)) continue;
    seen.add(r.roundId);
    out.push(r);
  }
  return out;
}

export function persistRoomWalletsToDurableStore(
  state: RoyalBlackjackRoomState,
  onlyPlayerIds?: string[]
): void {
  ensureLocalAdapterHydrated();
  if (Array.isArray(state.roundHistory) && state.roundHistory.length > 0) {
    setPersistedPrimaryRoundHistory(
      dedupeByRoundId([...state.roundHistory, ...persistedPrimaryRoundHistory]).slice(0, 50)
    );
  }
  if (Array.isArray(state.matchSettledRounds) && state.matchSettledRounds.length > 0) {
    setPersistedRecentSettledRounds(
      dedupeByRoundId([...persistedRecentSettledRounds, ...state.matchSettledRounds]).slice(-100)
    );
  }

  if (!state.lastPersistedWalletCoinsByPlayer) {
    state.lastPersistedWalletCoinsByPlayer = {};
  }

  const candidateIds = collectRoomWalletPersistenceCandidates(state, onlyPlayerIds);

  let changedAny = false;
  const nowMs = Date.now();

  for (const rawPid of candidateIds) {
    const pid = (rawPid || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    if (state.walletSyncStateByPlayer?.[pid] === "unverified") continue;
    if (typeof state.walletCoins?.[pid] !== "number") continue;

    const totalAccountCoins = computePlayerTotalAccountCoinsInRoom(state, pid);
    const liquidCoins = Math.max(0, Math.round(state.walletCoins[pid]));
    if (totalAccountCoins < 0) continue;

    const prev = inMemoryPlayerAccountLedger.get(pid);
    const stateClaimDay = state.lastDailyClaimDayByPlayer?.[pid];
    const nextClaimDay =
      stateClaimDay && (!prev?.lastDailyClaimDay || stateClaimDay > prev.lastDailyClaimDay)
        ? stateClaimDay
        : prev?.lastDailyClaimDay;

    let countedRounds = countedStandingRoundIdsByPlayer.get(pid);
    if (!countedRounds) {
      countedRounds = new Set<string>();
      countedStandingRoundIdsByPlayer.set(pid, countedRounds);
    }
    const { deltaHandsPlayed, deltaHandsWon, deltaBlackjacks, deltaNetProfit } =
      computeStandingStatDeltasForPlayer(
        state,
        pid,
        persistedRecentSettledRounds,
        countedRounds,
        countedStandingTournamentKeysByPlayer
      );

    // Compute wallet delta ONLY from this room's authoritative checkpointed baseline
    // (or explicit confirmed_new flag), NEVER fabricating (walletCoins - DEFAULT_GAME_COINS)
    // when process-local memory is empty after checkpoint hydrate / container restart / carryover.
    const rawStateBaseline = state.lastPersistedWalletCoinsByPlayer[pid];
    const hasStateBaseline =
      typeof rawStateBaseline === "number" && Number.isFinite(rawStateBaseline) && rawStateBaseline >= 0;
    const isConfirmedNewInRoom = Boolean(state.walletNewlyCreatedByPlayer?.[pid]);
    const prevSameMatch = prev && prev.activeMatchId === state.matchId ? prev : undefined;

    let walletDelta = 0;
    let isInitialCreate = false;
    let baseCoinsIfCreate = DEFAULT_GAME_COINS;

    if (isConfirmedNewInRoom) {
      isInitialCreate = true;
      baseCoinsIfCreate = DEFAULT_GAME_COINS;
      walletDelta = totalAccountCoins - DEFAULT_GAME_COINS;
      delete state.walletNewlyCreatedByPlayer![pid];
    } else if (hasStateBaseline) {
      walletDelta = totalAccountCoins - rawStateBaseline;
      baseCoinsIfCreate = rawStateBaseline;
    } else if (prevSameMatch) {
      walletDelta = totalAccountCoins - prevSameMatch.walletCoins;
      baseCoinsIfCreate = prevSameMatch.walletCoins;
    } else {
      walletDelta = 0;
      baseCoinsIfCreate = totalAccountCoins;
    }
    state.lastPersistedWalletCoinsByPlayer[pid] = totalAccountCoins;

    const nextHandsPlayed = (prev?.handsPlayed || 0) + deltaHandsPlayed;
    const nextHandsWon = (prev?.handsWon || 0) + deltaHandsWon;
    const nextBlackjacks = (prev?.blackjacks || 0) + deltaBlackjacks;
    const nextNetProfit = (prev?.netProfit || 0) + deltaNetProfit;

    const isSameMatchOrNoPrev = !prev || prev.activeMatchId === state.matchId;
    const nextInMemoryWallet = isSameMatchOrNoPrev
      ? totalAccountCoins
      : Math.max(0, prev.walletCoins + walletDelta);
    const nextInMemoryLiquid = isSameMatchOrNoPrev
      ? liquidCoins
      : Math.max(0, Math.min(nextInMemoryWallet, prev.liquidWalletCoins + walletDelta));

    const hasBusinessStandingChange =
      isInitialCreate ||
      walletDelta !== 0 ||
      deltaHandsPlayed > 0 ||
      deltaHandsWon > 0 ||
      deltaBlackjacks > 0 ||
      deltaNetProfit !== 0;

    const localLedgerChanged =
      !prev ||
      prev.walletCoins !== nextInMemoryWallet ||
      prev.liquidWalletCoins !== nextInMemoryLiquid ||
      prev.lastDailyClaimDay !== nextClaimDay ||
      (isSameMatchOrNoPrev && prev.activeMatchId !== state.matchId) ||
      prev.handsPlayed !== nextHandsPlayed ||
      prev.netProfit !== nextNetProfit;

    if (localLedgerChanged) {
      const confirmedCloud = confirmedCloudStandingByPlayer.get(pid);
      const nextSnap: DurableAccountSnapshot = {
        walletCoins: nextInMemoryWallet,
        liquidWalletCoins: nextInMemoryLiquid,
        ...(nextClaimDay ? { lastDailyClaimDay: nextClaimDay } : {}),
        activeMatchId: isSameMatchOrNoPrev ? state.matchId : prev.activeMatchId,
        netProfit: nextNetProfit,
        handsPlayed: nextHandsPlayed,
        handsWon: nextHandsWon,
        blackjacks: nextBlackjacks,
        revision: confirmedCloud?.revision ?? prev?.revision ?? 0,
        updatedAtMs: nowMs,
      };
      inMemoryPlayerAccountLedger.set(pid, nextSnap);
      bumpStandingMutationVersion(pid);
      changedAny = true;
    }

    if (hasBusinessStandingChange) {
      mergePendingStandingDelta(pid, {
        walletDelta,
        handsPlayedDelta: deltaHandsPlayed,
        handsWonDelta: deltaHandsWon,
        blackjacksDelta: deltaBlackjacks,
        netProfitDelta: deltaNetProfit,
        isInitialCreate,
        baseCoinsIfCreate,
        updatedAtMs: nowMs,
      });
      void flushPlayerStandingToPlatformDataAsync(pid);
    }

    if (nextClaimDay && nextClaimDay !== prev?.lastDailyClaimDay) {
      queuePlayerDailyClaimFlush(pid, nextClaimDay);
    }
  }

  if (changedAny) {
    notifyLocalAdapterSaved();
  }
}
