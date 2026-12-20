import type {
  CommandResult,
  GameCommand,
  GameResult,
  PlayerEventResult,
} from "@randseed/server-sdk";
import {
  DEFAULT_GAME_COINS,
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  computeRoomJoinable,
  formatDefaultOpaquePlayerName,
  resolveConfiguredOwnerPlayerIds,
  sanitizeJson,
} from "./constantsAndTime";
import { dealInitialCards, reconcileOnlineRoomTables } from "./dealAndTurnFlow";
import { isSubTable, resolveTableTarget } from "./deckAndScoring";
import { cachedOwnerAnalytics } from "./platformLedgerStore";
import {
  hydrateOwnerAnalyticsFromPlatform,
  recordOwnerAnalyticsDelta,
} from "./platformOwnerAnalytics";
import { syncPlatformPlayerProfilesIntoState } from "./platformSchemasAndProfiles";
import {
  lastUnverifiedHydrationRetryMsByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import {
  extendActiveTurnGraceForPlayer,
  prepareNextBettingPhaseIfSettled,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import {
  applyAuthoritativePurchaseFulfillment,
  isPurchaseFulfillmentCommand,
} from "./platformPurchaseService";
import {
  ensureDailyClaimBackfilledInHistory,
  ensureWelcomeBonusRecordedInHistory,
  hydratePlayerPurchaseHistoryIntoState,
  refreshPlayerCoinSummaryInState,
} from "./platformPurchaseHistoryLedger";
import { hydratePlayerCareerHistoryIntoState } from "./platformCareerHistoryLedger";
import type { BlackjackHostCommand, RoyalBlackjackRoomState } from "./types";
import { buildCachedRoomPlayerViews } from "./viewProjection";

export async function handleRoyalBlackjackPlayerJoin(
  playerId: string,
  prevState: RoyalBlackjackRoomState,
  players?: readonly string[]
): Promise<PlayerEventResult<RoyalBlackjackRoomState>> {
  const state: RoyalBlackjackRoomState = structuredClone(prevState);
  if (state.disconnectedAtElapsedSec?.[playerId] !== undefined) {
    delete state.disconnectedAtElapsedSec[playerId];
    if (state.disconnectedAtServerTimeMs) {
      delete state.disconnectedAtServerTimeMs[playerId];
    }
    if (state.disconnectedSeatEvictedByPlayer) {
      delete state.disconnectedSeatEvictedByPlayer[playerId];
    }
  }
  extendActiveTurnGraceForPlayer(state, playerId);
  if (players !== undefined) {
    state.players = [...players];
    if (!state.players.includes(playerId)) state.players.push(playerId);
  } else if (!state.players.includes(playerId)) {
    state.players.push(playerId);
  }
  if (!state.playerNames) state.playerNames = {};
  if (!state.playerAvatars) state.playerAvatars = {};
  if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
  if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
  if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};
  if (!Array.isArray(state.ownerPlayerIds)) {
    state.ownerPlayerIds = resolveConfiguredOwnerPlayerIds();
  }
  if (!state.playerNames[playerId] || state.playerNames[playerId] === playerId) {
    state.playerNames[playerId] = formatDefaultOpaquePlayerName(playerId);
  }

  const needsWalletLoad =
    typeof state.walletCoins[playerId] !== "number" ||
    state.walletSyncStateByPlayer[playerId] === "unverified";
  const needsClaimLoad = !needsWalletLoad && !state.lastDailyClaimDayByPlayer[playerId];

  const needsCareerLoad = !state.playerCareerByPlayer?.[playerId];
  const [, loadedWallet] = await Promise.all([
    syncPlatformPlayerProfilesIntoState(state, 750),
    needsWalletLoad || needsClaimLoad || needsCareerLoad
      ? loadDurablePlayerWallet(playerId, state.matchId, 900)
      : Promise.resolve(null),
    hydratePlayerPurchaseHistoryIntoState(state, playerId, 750),
    hydratePlayerCareerHistoryIntoState(state, playerId, undefined, 750),
  ]);
  if (loadedWallet?.standingStats) {
    await hydratePlayerCareerHistoryIntoState(state, playerId, loadedWallet.standingStats, 200);
  }

  if (needsWalletLoad && loadedWallet) {
    if (loadedWallet.status === "read_failed") {
      state.walletCoins[playerId] = 0;
      state.durableWalletLoadedByPlayer[playerId] = false;
      state.walletSyncStateByPlayer[playerId] = "unverified";
      lastUnverifiedHydrationRetryMsByPlayer.set(playerId, Date.now());
    } else {
      state.walletCoins[playerId] = loadedWallet.walletCoins;
      state.durableWalletLoadedByPlayer[playerId] = true;
      state.walletSyncStateByPlayer[playerId] = "verified";
      if (loadedWallet.lastDailyClaimDay && !state.lastDailyClaimDayByPlayer[playerId]) {
        state.lastDailyClaimDayByPlayer[playerId] = loadedWallet.lastDailyClaimDay;
      }
      if (loadedWallet.status === "confirmed_new") {
        state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
        state.totalTokensClaimed = (state.totalTokensClaimed || 0) + DEFAULT_GAME_COINS;
        recordOwnerAnalyticsDelta(state, {
          users: 1,
          tokensIssued: DEFAULT_GAME_COINS,
          tokensClaimed: DEFAULT_GAME_COINS,
        });
      }
      syncPlayerRegularBalanceAcrossTables(state, playerId, state.walletCoins[playerId]);
    }
  } else {
    state.durableWalletLoadedByPlayer[playerId] = true;
    state.walletSyncStateByPlayer[playerId] = "verified";
    if (needsClaimLoad && loadedWallet?.lastDailyClaimDay) {
      state.lastDailyClaimDayByPlayer[playerId] = loadedWallet.lastDailyClaimDay;
    }
    if (state.mode === "regular" && typeof state.balances[playerId] !== "number") {
      state.balances[playerId] = state.walletCoins[playerId];
    }
  }

  ensureWelcomeBonusRecordedInHistory(state, playerId);
  if (state.lastDailyClaimDayByPlayer?.[playerId]) {
    ensureDailyClaimBackfilledInHistory(state, playerId, state.lastDailyClaimDayByPlayer[playerId]);
  }
  refreshPlayerCoinSummaryInState(state, playerId);

  state.ownerAnalytics = { ...cachedOwnerAnalytics };
  void hydrateOwnerAnalyticsFromPlatform(null, false).catch(() => {});
  if (state.walletSyncStateByPlayer[playerId] !== "unverified") {
    persistRoomWalletsToDurableStore(state, [playerId]);
  }
  state.viewRev = (state.viewRev || 0) + 1;
  const sanitizedState = sanitizeJson(state);
  const targetRoster = Array.from(
    new Set([...(sanitizedState.players || []), playerId])
  );
  return {
    state: sanitizedState,
    joinable: computeRoomJoinable(sanitizedState, targetRoster),
    playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
    broadcasts: [{ type: "player:joined", playerId }],
  };
}

export function handleRoyalBlackjackPlayerLeave(
  playerId: string,
  prevState: RoyalBlackjackRoomState,
  players?: readonly string[]
): PlayerEventResult<RoyalBlackjackRoomState> {
  const state: RoyalBlackjackRoomState = structuredClone(prevState);
  if (!state.disconnectedAtElapsedSec) state.disconnectedAtElapsedSec = {};
  if (!state.disconnectedSeatEvictedByPlayer) state.disconnectedSeatEvictedByPlayer = {};
  if (players !== undefined) {
    state.players = [...players];
  } else if (Array.isArray(state.players)) {
    state.players = state.players.filter((id) => id !== playerId);
  }
  if (state.disconnectedAtElapsedSec[playerId] === undefined) {
    state.disconnectedAtElapsedSec[playerId] = state.elapsedSeconds;
  }
  if (!state.disconnectedAtServerTimeMs) state.disconnectedAtServerTimeMs = {};
  if (
    state.disconnectedAtServerTimeMs[playerId] === undefined &&
    typeof state.lastServerTimeMs === "number"
  ) {
    state.disconnectedAtServerTimeMs[playerId] = state.lastServerTimeMs;
  }
  delete state.disconnectedSeatEvictedByPlayer[playerId];
  reconcileOnlineRoomTables(state);
  persistRoomWalletsToDurableStore(state, [playerId]);
  state.viewRev = (state.viewRev || 0) + 1;
  const sanitizedState = sanitizeJson(state);
  const targetRoster = players !== undefined ? players : sanitizedState.players;
  return {
    state: sanitizedState,
    joinable: computeRoomJoinable(sanitizedState, targetRoster),
    playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
    broadcasts: [
      {
        type: "player:disconnected_wait",
        playerId,
        waitSeconds:
          typeof sanitizedState.disconnectGraceSec === "number"
            ? sanitizedState.disconnectGraceSec
            : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
      },
    ],
  };
}

export function evaluateRoyalBlackjackGameOver(state: RoyalBlackjackRoomState): GameResult {
  if (!state.forceClose) {
    return { over: false };
  }
  const settledRounds = Array.isArray(state.matchSettledRounds) ? state.matchSettledRounds : [];
  const tournamentResults = Array.isArray(state.matchTournamentResults)
    ? state.matchTournamentResults
    : [];

  const matchNetByPlayer: Record<string, number> = {};
  for (const r of settledRounds) {
    for (const sr of r.seatResults || []) {
      if (!sr.userId) continue;
      matchNetByPlayer[sr.userId] = (matchNetByPlayer[sr.userId] || 0) + (sr.net || 0);
    }
  }
  let winnerPlayerId: string | undefined;
  let bestMatchNet = 0;
  for (const [pid, net] of Object.entries(matchNetByPlayer)) {
    if (net > bestMatchNet) {
      bestMatchNet = net;
      winnerPlayerId = pid;
    }
  }

  return sanitizeJson({
    over: true,
    summary: {
      ...(winnerPlayerId ? { winnerPlayerId } : {}),
      scores: state.balances,
      durationSeconds: state.elapsedSeconds,
      customMetrics: {
        roundsPlayed: state.roundsPlayed,
        ...(typeof state.randomSeedIndex === "number"
          ? { randomSeedIndex: state.randomSeedIndex }
          : {}),
        settlementUnit: state.lastSettlementUnit,
        settledRounds,
        tournamentResults,
      },
    },
    nextMatchPolicy: {
      mode: "close_room",
      timeoutMs: 0,
    },
  });
}

export function handleRoyalBlackjackCommand(
  cmd: GameCommand<BlackjackHostCommand>,
  prevState: RoyalBlackjackRoomState,
  players?: readonly string[]
): CommandResult<RoyalBlackjackRoomState> {
  const state: RoyalBlackjackRoomState = structuredClone(prevState);
  if (players !== undefined) {
    state.players = [...players];
  }
  const broadcasts: unknown[] = [];
  const targetTableId =
    cmd.data && "tableId" in cmd.data ? cmd.data.tableId : undefined;
  const target = resolveTableTarget(state, targetTableId);

  if (isPurchaseFulfillmentCommand(cmd.type, cmd.data)) {
    applyAuthoritativePurchaseFulfillment(state, cmd.data ?? cmd);
  } else if (cmd.type === "close_table" || cmd.data?.action === "close_table") {
    if (target && isSubTable(target)) {
      target.status = "closed";
    } else {
      state.forceClose = true;
    }
  } else if ((cmd.type === "force_deal" || cmd.data?.action === "force_deal") && target) {
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase === "betting") {
      dealInitialCards(state, target, broadcasts);
    }
  } else if (cmd.type === "update_stakes" && cmd.data?.action === "update_stakes" && target) {
    target.minBet = Math.max(1, Number(cmd.data.minBet) || target.minBet);
    target.maxBet = Math.max(target.minBet, Number(cmd.data.maxBet) || target.maxBet);
  }

  state.viewRev = (state.viewRev || 0) + 1;
  const sanitizedState = sanitizeJson(state);
  const targetRoster = players !== undefined ? players : sanitizedState.players;
  return {
    state: sanitizedState,
    joinable: computeRoomJoinable(sanitizedState, targetRoster),
    playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
    broadcasts: sanitizeJson(broadcasts),
  };
}
