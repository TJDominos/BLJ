import { DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC } from "./constantsAndTime";
import { advanceTurnOrSettle, dealInitialCards } from "./dealAndTurnFlow";
import { getTargetTableId, isSubTable } from "./deckAndScoring";
import { recordSeatAction } from "./seatActionHelper";
import {
  isPrivateBankrollRegularTable,
  prepareNextBettingPhaseIfSettled,
  settleAndCashOutPrivatePlayer,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import type {
  BlackjackPlayerInput,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export const SERVER_TIME_UNAVAILABLE_CODE = "SERVER_TIME_UNAVAILABLE";
export const POST_SETTLEMENT_BET_BUFFER_MS = 3000;
export const RESHUFFLE_TURN_OFFSET_MS = 3500;

export function normalizeTrustedServerTimeMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

export function computeTurnDeadlineMs(
  serverTimeMs: number,
  target: TableExecutionTarget,
  reshuffleOffsetMs = 0
): number {
  const limitSec = Math.max(5, Math.round(Number(target.actionTimeLimitSec) || 20));
  return serverTimeMs + limitSec * 1000 + Math.max(0, Math.round(reshuffleOffsetMs));
}

export function computeBetDeadlineMs(
  serverTimeMs: number,
  target: TableExecutionTarget,
  postSettlementBufferMs = 0
): number {
  const limitSec = Math.max(5, Math.round(Number(target.actionTimeLimitSec) || 20));
  return serverTimeMs + limitSec * 1000 + Math.max(0, Math.round(postSettlementBufferMs));
}

export function clearTableWallDeadlines(target: TableExecutionTarget): void {
  target.turnDeadlineMs = null;
  target.betDeadlineMs = null;
  for (const seat of target.seats || []) {
    if (seat) delete seat.betDeadlineMs;
  }
}

export function armTurnDeadline(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  reshuffleOffsetMs = 0
): void {
  const nowMs = normalizeTrustedServerTimeMs(rootState.lastServerTimeMs);
  target.betDeadlineMs = null;
  for (const seat of target.seats || []) {
    if (seat) delete seat.betDeadlineMs;
  }
  target.turnDeadlineMs =
    nowMs !== undefined ? computeTurnDeadlineMs(nowMs, target, reshuffleOffsetMs) : null;
}

function tableNeedsBetDeadline(target: TableExecutionTarget): boolean {
  if (target.phase !== "betting" && target.phase !== "settled") return false;
  if (isSubTable(target) && (target.status === "closed" || target.status === "paused")) {
    return false;
  }
  const seated = (target.seats || []).filter((s) => s && s.playerId !== null);
  if (seated.length === 0) return false;
  if (target.mode === "tournament") {
    const minSeats = Math.max(2, target.tournament?.minSeats || 2);
    if (seated.length < minSeats) return false;
    return target.phase === "settled" || seated.some((s) => !s.isReady);
  }
  const hasUnreadyHuman = seated.some(
    (s) => s.playerId && !s.playerId.startsWith("bot_") && (target.phase === "settled" || !s.isReady)
  );
  return hasUnreadyHuman;
}

export function armBetDeadlineIfNeeded(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  options?: { forceReset?: boolean; postSettlementBufferMs?: number }
): boolean {
  const nowMs = normalizeTrustedServerTimeMs(rootState.lastServerTimeMs);
  if (target.phase === "playing" || target.phase === "dealer_turn") {
    return false;
  }
  target.turnDeadlineMs = null;

  if (!tableNeedsBetDeadline(target)) {
    const hadDeadline = target.betDeadlineMs !== null && target.betDeadlineMs !== undefined;
    target.betDeadlineMs = null;
    for (const seat of target.seats || []) {
      if (seat && seat.betDeadlineMs !== undefined) delete seat.betDeadlineMs;
    }
    return hadDeadline;
  }

  if (nowMs === undefined) {
    return false;
  }

  const shouldSetNew =
    Boolean(options?.forceReset) ||
    typeof target.betDeadlineMs !== "number" ||
    !Number.isSafeInteger(target.betDeadlineMs) ||
    target.betDeadlineMs <= 0;

  if (shouldSetNew) {
    target.betDeadlineMs = computeBetDeadlineMs(
      nowMs,
      target,
      options?.postSettlementBufferMs ?? 0
    );
  }

  const sharedDeadline = target.betDeadlineMs!;
  for (const seat of target.seats || []) {
    if (!seat) continue;
    if (seat.playerId && !seat.playerId.startsWith("bot_") && (target.phase === "settled" || !seat.isReady)) {
      seat.betDeadlineMs = sharedDeadline;
    } else if (seat.betDeadlineMs !== undefined) {
      delete seat.betDeadlineMs;
    }
  }
  return shouldSetNew;
}

export function ensureMissingWallDeadlinesArmed(
  state: RoyalBlackjackRoomState,
  serverTimeMs: number
): boolean {
  let changed = false;
  if (!state.disconnectedAtServerTimeMs) {
    state.disconnectedAtServerTimeMs = {};
  }
  for (const pid of Object.keys(state.disconnectedAtElapsedSec || {})) {
    if (typeof state.disconnectedAtServerTimeMs[pid] !== "number") {
      state.disconnectedAtServerTimeMs[pid] = serverTimeMs;
      changed = true;
    }
  }
  for (const pid of Object.keys(state.disconnectedAtServerTimeMs)) {
    if (state.disconnectedAtElapsedSec?.[pid] === undefined) {
      delete state.disconnectedAtServerTimeMs[pid];
      changed = true;
    }
  }

  const targets: TableExecutionTarget[] = [
    state,
    ...Object.values(state.customTables || {}).filter((ct) => ct && ct.status !== "closed"),
  ];

  for (const target of targets) {
    if (target.phase === "playing") {
      const activeSeat = target.seats[target.currentTurnSeatIndex];
      if (
        activeSeat?.playerId &&
        !activeSeat.playerId.startsWith("bot_") &&
        activeSeat.hand?.status === "playing" &&
        typeof target.turnDeadlineMs !== "number"
      ) {
        target.turnDeadlineMs = computeTurnDeadlineMs(serverTimeMs, target);
        changed = true;
      }
      if (target.betDeadlineMs !== null && target.betDeadlineMs !== undefined) {
        target.betDeadlineMs = null;
        changed = true;
      }
    } else if (target.phase === "betting" || target.phase === "settled") {
      if (target.turnDeadlineMs !== null && target.turnDeadlineMs !== undefined) {
        target.turnDeadlineMs = null;
        changed = true;
      }
      if (
        armBetDeadlineIfNeeded(state, target, {
          postSettlementBufferMs:
            target.phase === "settled" ? POST_SETTLEMENT_BET_BUFFER_MS : 0,
        })
      ) {
        changed = true;
      }
    }
  }
  return changed;
}

export function isDeadlineDependentAction(
  state: RoyalBlackjackRoomState,
  data: BlackjackPlayerInput | undefined
): boolean {
  if (!data || typeof data !== "object" || typeof data.action !== "string") {
    return false;
  }
  switch (data.action) {
    case "hit":
    case "stand":
    case "double_down":
    case "split":
    case "buy_insurance":
    case "place_bets":
    case "place_bet":
      return true;
    case "leave_seat": {
      const tableId =
        typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
      const target: TableExecutionTarget | null =
        tableId === "table_1" ? state : state.customTables?.[tableId] ?? null;
      return Boolean(target && typeof target.betDeadlineMs === "number");
    }
    default:
      return false;
  }
}

export function hasPendingWallDeadlineWork(
  prevState: RoyalBlackjackRoomState,
  serverTimeMs: number | undefined
): boolean {
  if (serverTimeMs === undefined) {
    return false;
  }
  if (typeof prevState.lastServerTimeMs !== "number") {
    return true;
  }
  const disconnectGraceMs =
    Math.max(
      0,
      typeof prevState.disconnectGraceSec === "number"
        ? prevState.disconnectGraceSec
        : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC
    ) * 1000;
  const prevDiscElapsed = prevState.disconnectedAtElapsedSec || {};
  const prevDiscWall = prevState.disconnectedAtServerTimeMs || {};
  const prevEvicted = prevState.disconnectedSeatEvictedByPlayer || {};

  for (const pid of Object.keys(prevDiscElapsed)) {
    const discMs = prevDiscWall[pid];
    if (typeof discMs !== "number") return true;
    if (!prevEvicted[pid] && serverTimeMs - discMs >= disconnectGraceMs) {
      return true;
    }
  }

  const targets: TableExecutionTarget[] = [
    prevState,
    ...Object.values(prevState.customTables || {}).filter((ct) => ct && ct.status !== "closed"),
  ];

  for (const target of targets) {
    if (target.phase === "playing") {
      const activeSeat = target.seats[target.currentTurnSeatIndex];
      if (!activeSeat || !activeSeat.hand || activeSeat.hand.status !== "playing") continue;
      const activePid = activeSeat.playerId;
      if (!activePid || activePid.startsWith("bot_")) continue;
      if (typeof target.turnDeadlineMs !== "number") return true;
      if (serverTimeMs >= target.turnDeadlineMs) return true;
      const discMs = prevDiscWall[activePid];
      const alreadyEvicted =
        !prevState.players.includes(activePid) && prevDiscElapsed[activePid] === undefined;
      if (alreadyEvicted) return true;
      if (typeof discMs === "number" && serverTimeMs - discMs >= disconnectGraceMs) return true;
    } else if (target.phase === "betting" || target.phase === "settled") {
      const needsBet = tableNeedsBetDeadline(target);
      if (needsBet && typeof target.betDeadlineMs !== "number") return true;
      if (!needsBet && typeof target.betDeadlineMs === "number") return true;
      if (typeof target.betDeadlineMs === "number" && serverTimeMs >= target.betDeadlineMs) {
        return true;
      }
    }
  }

  return false;
}

export function expireWallDeadlinesBeforeInputs(
  state: RoyalBlackjackRoomState,
  serverTimeMs: number,
  broadcasts: unknown[]
): boolean {
  let mutated = false;
  const disconnectGraceMs =
    Math.max(
      0,
      typeof state.disconnectGraceSec === "number"
        ? state.disconnectGraceSec
        : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC
    ) * 1000;

  if (!state.disconnectedAtServerTimeMs) state.disconnectedAtServerTimeMs = {};
  if (!state.disconnectedSeatEvictedByPlayer) state.disconnectedSeatEvictedByPlayer = {};

  const expiredDisconnectedPlayers: string[] = [];
  for (const pid of Object.keys(state.disconnectedAtElapsedSec || {})) {
    const discMs = state.disconnectedAtServerTimeMs[pid];
    if (typeof discMs === "number" && !state.disconnectedSeatEvictedByPlayer[pid]) {
      if (serverTimeMs - discMs >= disconnectGraceMs) {
        expiredDisconnectedPlayers.push(pid);
      }
    }
  }

  const allTargets: TableExecutionTarget[] = [
    state,
    ...Object.values(state.customTables || {}).filter((ct) => ct && ct.status !== "closed"),
  ];

  for (const target of allTargets) {
    let safetyGuard = 0;
    while (target.phase === "playing" && safetyGuard < target.seats.length + 2) {
      safetyGuard++;
      const activeSeat = target.seats[target.currentTurnSeatIndex];
      if (!activeSeat || !activeSeat.hand || activeSeat.hand.status !== "playing") break;
      const activePid = activeSeat.playerId;
      if (!activePid || activePid.startsWith("bot_")) break;

      const discMs = state.disconnectedAtServerTimeMs[activePid];
      const alreadyEvicted =
        !state.players.includes(activePid) &&
        state.disconnectedAtElapsedSec?.[activePid] === undefined;
      const turnExpired =
        typeof target.turnDeadlineMs === "number" && serverTimeMs >= target.turnDeadlineMs;
      const disconnectExpired =
        typeof discMs === "number" && serverTimeMs - discMs >= disconnectGraceMs;

      if (!alreadyEvicted && !turnExpired && !disconnectExpired) break;
      activeSeat.hand.status = "stood";
      recordSeatAction(activeSeat, "timeout_stand");
      mutated = true;
      advanceTurnOrSettle(state, target, broadcasts);
    }

    if (
      (target.phase === "betting" || target.phase === "settled") &&
      typeof target.betDeadlineMs === "number" &&
      serverTimeMs >= target.betDeadlineMs
    ) {
      if (target.phase === "settled") {
        prepareNextBettingPhaseIfSettled(state, target);
      }
      if (target.mode === "tournament") {
        const seatedCount = target.seats.filter((s) => s.playerId !== null).length;
        const minSeats = Math.max(2, target.tournament?.minSeats || 2);
        target.betDeadlineMs = null;
        if (seatedCount >= minSeats) {
          mutated = true;
          dealInitialCards(state, target, broadcasts);
        }
      } else {
        let removedUnreadySeat = false;
        let keptDisconnectedSeat = false;
        for (const seat of target.seats) {
          if (!seat.playerId || seat.playerId.startsWith("bot_") || seat.isReady) continue;
          const discMs = state.disconnectedAtServerTimeMs[seat.playerId];
          if (typeof discMs === "number" && serverTimeMs - discMs < disconnectGraceMs) {
            keptDisconnectedSeat = true;
            continue;
          }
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
          delete seat.betDeadlineMs;
          if (isSubTable(target) && isPrivateBankrollRegularTable(target)) {
            settleAndCashOutPrivatePlayer(state, target, evictedPid, broadcasts, "timeout");
          }
          removedUnreadySeat = true;
          mutated = true;
          broadcasts.push({
            type: "seat:bet_timeout",
            tableId: getTargetTableId(target),
            seatIndex: seat.seatIndex,
            playerId: evictedPid,
          });
        }
        target.betDeadlineMs = null;
        if (removedUnreadySeat) {
          const seatedAfter = target.seats.filter((s) => s.playerId !== null);
          if (seatedAfter.length > 0 && seatedAfter.every((s) => s.isReady)) {
            dealInitialCards(state, target, broadcasts);
          } else if (keptDisconnectedSeat) {
            armBetDeadlineIfNeeded(state, target, { forceReset: true });
          }
        } else if (keptDisconnectedSeat) {
          armBetDeadlineIfNeeded(state, target, { forceReset: true });
        }
      }
    }
  }

  for (const pid of expiredDisconnectedPlayers) {
    let stillSeatedInActiveHand = false;
    for (const target of allTargets) {
      if (
        target.mode !== "tournament" &&
        (target.phase === "betting" || target.phase === "settled")
      ) {
        const isPriv = isSubTable(target) && isPrivateBankrollRegularTable(target);
        for (const seat of target.seats) {
          if (seat.playerId === pid) {
            if (seat.hand && seat.hand.bet > 0 && target.phase === "betting") {
              const refund =
                seat.hand.bet +
                (seat.hand.sideBets?.pair || 0) +
                (seat.hand.sideBets?.twentyOnePlusThree || 0);
              target.balances[pid] = (target.balances[pid] || 0) + refund;
              if (isSubTable(target) && target.houseId !== "system") {
                target.liquidity = Math.max(0, target.liquidity - refund);
              }
              if (!isPriv) {
                syncPlayerRegularBalanceAcrossTables(state, pid, target.balances[pid]);
              }
            }
            seat.playerId = null;
            seat.isReady = false;
            seat.hand = null;
            delete seat.isAgentSeat;
            delete seat.seatedAtElapsedSec;
            delete seat.betDeadlineMs;
            mutated = true;
          }
        }
        if (isPriv && isSubTable(target)) {
          settleAndCashOutPrivatePlayer(state, target, pid, broadcasts, "disconnect_timeout");
        }
        armBetDeadlineIfNeeded(state, target);
      } else if (target.seats.some((seat) => seat.playerId === pid)) {
        stillSeatedInActiveHand = true;
      }
    }
    if (!stillSeatedInActiveHand) {
      state.disconnectedSeatEvictedByPlayer[pid] = true;
      mutated = true;
      broadcasts.push({ type: "player:left", playerId: pid, reason: "disconnect_timeout" });
    }
  }

  return mutated;
}

export { computeActiveDecisionDeadlineMsForPlayer } from "./clockDeadlineProjection";
