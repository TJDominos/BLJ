import type { TickContext } from "@randseed/server-sdk";
import { hasPendingAsyncHistoryResultsForRoom } from "./asyncHistoryRefreshManager";
import { DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC } from "./constantsAndTime";
import { advanceTurnOrSettle, dealInitialCards } from "./dealAndTurnFlow";
import { getTargetTableId, isSubTable } from "./deckAndScoring";
import { shouldRetryPlatformProfileSync } from "./platformSchemasAndProfiles";
import { hasReadyRecoveredStandingRead } from "./platformWalletReadCoordinator";
import {
  hasPendingWallDeadlineWork,
  normalizeTrustedServerTimeMs,
} from "./roomClockDeadlines";
import { recordSeatAction } from "./seatActionHelper";
import {
  isPrivateBankrollRegularTable,
  settleAndCashOutPrivatePlayer,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import type {
  BlackjackHostCommand,
  BlackjackPlayerInput,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export function canFastPathIdleTick(
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  prevState: RoyalBlackjackRoomState,
  players?: readonly string[]
): boolean {
  const disconnectGraceSecPrev =
    typeof prevState.disconnectGraceSec === "number"
      ? prevState.disconnectGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
  const lagGraceSecPrev =
    typeof prevState.lagGraceSec === "number"
      ? prevState.lagGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;

  if (ctx.inputs.length > 0 || (ctx.commands?.length ?? 0) > 0) return false;
  const serverTimeMs = normalizeTrustedServerTimeMs(ctx.serverTimeMs);
  if (hasPendingWallDeadlineWork(prevState, serverTimeMs)) return false;
  if (
    prevState.walletSyncStateByPlayer &&
    Object.values(prevState.walletSyncStateByPlayer).includes("unverified")
  ) {
    return false;
  }
  const activeRoster = players !== undefined ? players : prevState.players;
  for (const pid of activeRoster) {
    if (!pid || pid.startsWith("bot_")) continue;
    if (typeof prevState.walletCoins?.[pid] !== "number" || hasReadyRecoveredStandingRead(pid)) {
      return false;
    }
  }
  if (typeof prevState.viewRev !== "number" || prevState.viewRev <= 0) return false;
  if (hasPendingAsyncHistoryResultsForRoom(prevState, players)) return false;
  if (shouldRetryPlatformProfileSync(prevState)) return false;
  if (players !== undefined) {
    if (prevState.players.length !== players.length) return false;
    for (let i = 0; i < players.length; i++) {
      if (prevState.players[i] !== players[i]) return false;
    }
  }
  const prevDisconnected = prevState.disconnectedAtElapsedSec || {};
  const prevEvicted = prevState.disconnectedSeatEvictedByPlayer || {};
  for (const [pid, disconnectedAt] of Object.entries(prevDisconnected)) {
    if (!prevEvicted[pid] && ctx.elapsedSeconds - disconnectedAt > disconnectGraceSecPrev) {
      return false;
    }
  }

  const checkActiveTurnTimedOut = (target: TableExecutionTarget): boolean => {
    if (target.phase !== "playing") return false;
    const activeSeat = target.seats[target.currentTurnSeatIndex];
    if (!activeSeat || !activeSeat.hand || activeSeat.hand.status !== "playing") return false;
    const activePid = activeSeat.playerId;
    if (!activePid || activePid.startsWith("bot_")) return false;
    const disconnectedAt = prevDisconnected[activePid];
    const alreadyEvicted =
      !prevState.players.includes(activePid) && disconnectedAt === undefined;
    if (alreadyEvicted) return true;
    if (disconnectedAt !== undefined) {
      return ctx.elapsedSeconds - disconnectedAt > disconnectGraceSecPrev;
    }
    return ctx.elapsedSeconds - target.phaseStartElapsedSec > target.actionTimeLimitSec + lagGraceSecPrev;
  };

  const checkBettingSeatTimedOut = (target: TableExecutionTarget): boolean => {
    if (target.phase !== "betting" || target.mode === "tournament") return false;
    for (const seat of target.seats) {
      if (!seat.playerId || seat.playerId.startsWith("bot_") || seat.isReady) continue;
      if (typeof seat.seatedAtElapsedSec !== "number") return true;
      const disconnectedAt = prevDisconnected[seat.playerId];
      if (disconnectedAt !== undefined) {
        if (ctx.elapsedSeconds - disconnectedAt > disconnectGraceSecPrev) return true;
        continue;
      }
      if (ctx.elapsedSeconds - seat.seatedAtElapsedSec > target.actionTimeLimitSec + 2) {
        return true;
      }
    }
    return false;
  };

  if (checkActiveTurnTimedOut(prevState) || checkBettingSeatTimedOut(prevState)) return false;

  const nowMs = Math.max(1000, Math.round(ctx.elapsedSeconds * 1000));
  let extraHasOpenSeat = false;
  for (const ct of Object.values(prevState.customTables || {})) {
    if (!ct || ct.status === "closed") continue;
    if (checkActiveTurnTimedOut(ct) || checkBettingSeatTimedOut(ct)) return false;
    if (ct.houseId === "system") {
      if (ct.seats.some((s) => !s.playerId)) extraHasOpenSeat = true;
      continue;
    }
    const hasSeated = ct.seats.some((s) => s.playerId !== null);
    if (!hasSeated && ct.phase !== "playing" && ct.phase !== "dealer_turn") {
      if (ct.emptySince === null || ct.emptySince === undefined) return false;
      if (typeof ct.expiresAt === "number" && nowMs >= ct.expiresAt) return false;
    } else if (ct.emptySince !== null && ct.emptySince !== undefined) {
      return false;
    }
  }

  return prevState.seats.some((s) => !s.playerId) || extraHasOpenSeat;
}

export function processTimeoutAndDisconnectEvictions(
  state: RoyalBlackjackRoomState,
  elapsedSeconds: number,
  broadcasts: unknown[]
): void {
  const disconnectGraceSec =
    typeof state.disconnectGraceSec === "number"
      ? state.disconnectGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
  const lagGraceSec =
    typeof state.lagGraceSec === "number"
      ? state.lagGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;

  const expiredDisconnectedPlayers: string[] = [];
  for (const [pid, disconnectedAt] of Object.entries(state.disconnectedAtElapsedSec || {})) {
    if (
      !state.disconnectedSeatEvictedByPlayer?.[pid] &&
      elapsedSeconds - disconnectedAt > disconnectGraceSec
    ) {
      expiredDisconnectedPlayers.push(pid);
    }
  }

  const allTargets: TableExecutionTarget[] = [
    state,
    ...Object.values(state.customTables || {}).filter((ct) => ct.status !== "closed"),
  ];
  for (const target of allTargets) {
    let safetyGuard = 0;
    while (target.phase === "playing" && safetyGuard < target.seats.length + 2) {
      safetyGuard++;
      const activeSeat = target.seats[target.currentTurnSeatIndex];
      if (!activeSeat || !activeSeat.hand || activeSeat.hand.status !== "playing") break;
      const activePid = activeSeat.playerId;
      if (!activePid || activePid.startsWith("bot_")) break;

      const disconnectedAt = state.disconnectedAtElapsedSec?.[activePid];
      const turnElapsed = elapsedSeconds - target.phaseStartElapsedSec;
      const alreadyEvicted =
        !state.players.includes(activePid) && disconnectedAt === undefined;

      const shouldProcessTimeout =
        alreadyEvicted ||
        (disconnectedAt !== undefined
          ? elapsedSeconds - disconnectedAt > disconnectGraceSec
          : turnElapsed > target.actionTimeLimitSec + lagGraceSec);

      if (!shouldProcessTimeout) break;
      activeSeat.hand.status = "stood";
      recordSeatAction(activeSeat, "timeout_stand");
      advanceTurnOrSettle(state, target, broadcasts);
    }

    if (target.phase === "betting" && target.mode !== "tournament") {
      let removedUnreadySeat = false;
      for (const seat of target.seats) {
        if (!seat.playerId || seat.playerId.startsWith("bot_") || seat.isReady) continue;
        if (typeof seat.seatedAtElapsedSec !== "number") {
          seat.seatedAtElapsedSec = elapsedSeconds;
          continue;
        }
        const disconnectedAt = state.disconnectedAtElapsedSec?.[seat.playerId];
        if (
          disconnectedAt !== undefined &&
          elapsedSeconds - disconnectedAt <= disconnectGraceSec
        ) {
          continue;
        }
        if (elapsedSeconds - seat.seatedAtElapsedSec > target.actionTimeLimitSec + 2) {
          const evictedPid = seat.playerId;
          if (seat.hand && seat.hand.bet > 0) {
            const refund =
              seat.hand.bet +
              (seat.hand.sideBets?.pair || 0) +
              (seat.hand.sideBets?.twentyOnePlusThree || 0);
            target.balances[evictedPid] = (target.balances[evictedPid] || 0) + refund;
            if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
              target.liquidity = Math.max(0, target.liquidity - refund);
            }
            if (!isPrivateBankrollRegularTable(target)) {
              syncPlayerRegularBalanceAcrossTables(state, evictedPid, target.balances[evictedPid]);
            }
          }
          seat.playerId = null;
          seat.isReady = false;
          seat.hand = null;
          delete seat.isAgentSeat;
          delete seat.seatedAtElapsedSec;
          delete seat.lastAction;
          if (isSubTable(target) && isPrivateBankrollRegularTable(target)) {
            settleAndCashOutPrivatePlayer(state, target, evictedPid, broadcasts, "timeout");
          }
          removedUnreadySeat = true;
          broadcasts.push({
            type: "seat:bet_timeout",
            tableId: getTargetTableId(target),
            seatIndex: seat.seatIndex,
            playerId: evictedPid,
          });
        }
      }
      if (removedUnreadySeat) {
        const seatedAfter = target.seats.filter((s) => s.playerId !== null);
        if (seatedAfter.length > 0 && seatedAfter.every((s) => s.isReady)) {
          dealInitialCards(state, target, broadcasts);
        }
      }
    }
  }

  for (const pid of expiredDisconnectedPlayers) {
    let stillSeatedInActiveHand = false;
    if (state.mode !== "tournament" && (state.phase === "betting" || state.phase === "settled")) {
      for (const seat of state.seats) {
        if (seat.playerId === pid) {
          if (seat.hand && seat.hand.bet > 0 && state.phase === "betting") {
            const refund =
              seat.hand.bet +
              (seat.hand.sideBets?.pair || 0) +
              (seat.hand.sideBets?.twentyOnePlusThree || 0);
            state.balances[pid] = (state.balances[pid] || 0) + refund;
            syncPlayerRegularBalanceAcrossTables(state, pid, state.balances[pid]);
          }
          seat.playerId = null;
          seat.isReady = false;
          seat.hand = null;
          delete seat.isAgentSeat;
          delete seat.seatedAtElapsedSec;
          delete seat.lastAction;
        }
      }
    } else if (state.seats.some((seat) => seat.playerId === pid)) {
      stillSeatedInActiveHand = true;
    }

    for (const ct of Object.values(state.customTables || {})) {
      if (ct.mode !== "tournament" && (ct.phase === "betting" || ct.phase === "settled")) {
        const isPriv = isPrivateBankrollRegularTable(ct);
        for (const seat of ct.seats) {
          if (seat.playerId === pid) {
            if (seat.hand && seat.hand.bet > 0 && ct.phase === "betting") {
              const refund =
                seat.hand.bet +
                (seat.hand.sideBets?.pair || 0) +
                (seat.hand.sideBets?.twentyOnePlusThree || 0);
              ct.balances[pid] = (ct.balances[pid] || 0) + refund;
              if (ct.houseId !== "system") ct.liquidity = Math.max(0, ct.liquidity - refund);
              if (!isPriv) syncPlayerRegularBalanceAcrossTables(state, pid, ct.balances[pid]);
            }
            seat.playerId = null;
            seat.isReady = false;
            seat.hand = null;
            delete seat.isAgentSeat;
            delete seat.seatedAtElapsedSec;
            delete seat.lastAction;
          }
        }
        if (isPriv) {
          settleAndCashOutPrivatePlayer(state, ct, pid, broadcasts, "disconnect_timeout");
        }
      } else if (ct.seats.some((seat) => seat.playerId === pid)) {
        stillSeatedInActiveHand = true;
      }
    }

    if (!stillSeatedInActiveHand) {
      state.disconnectedSeatEvictedByPlayer![pid] = true;
      broadcasts.push({ type: "player:left", playerId: pid, reason: "disconnect_timeout" });
    }
  }
}
