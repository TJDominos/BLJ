import type { InputApplyOutcome } from "./inputHostTableHandlers";
import type {
  BlackjackPlayerInput,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";
import {
  ACTION_GUARD_FORMAT_REGEX,
  ACTION_PRECONDITION_FAILED_CODE,
  GUARDED_HUMAN_ACTIONS,
  buildPlayerPrivateActionGuards,
  buildTableActionGuards,
  canSitInPhaseForGuard,
  computeMatchGuardTag,
  computeSeatOwnerTag,
  computeTableGuardTag,
  computeTurnHandTag,
  isTableOpenForGuard,
  isValidActionGuardFormat,
  parseDealGuardToken,
  parseLeaveGuardToken,
  parseSitGuardToken,
  parseTurnGuardToken,
  resolveGuardedDealSeatIndices,
  resolveGuardedSitSeatIndex,
  type PlayerPrivateActionGuards,
  type TableActionGuards,
} from "./actionGuardTokens";
import { validatePrivateWalletGuardedAction } from "./actionGuardRoomValidators";

export {
  ACTION_GUARD_FORMAT_REGEX,
  ACTION_PRECONDITION_FAILED_CODE,
  GUARDED_HUMAN_ACTIONS,
  buildPlayerPrivateActionGuards,
  buildTableActionGuards,
  computeMatchGuardTag,
  computeSeatOwnerTag,
  computeTableGuardTag,
  isValidActionGuardFormat,
  resolveGuardedDealSeatIndices,
  resolveGuardedSitSeatIndex,
  type PlayerPrivateActionGuards,
  type TableActionGuards,
};

function resolveTableTargetForGuard(
  state: RoyalBlackjackRoomState,
  tableId?: string
): TableExecutionTarget | null {
  if (!tableId || tableId === "table_1") return state;
  return state.customTables?.[tableId] ?? null;
}

function rejectPrecondition(): InputApplyOutcome {
  return { status: "rejected", code: ACTION_PRECONDITION_FAILED_CODE };
}

/**
 * Validates guarded human actions (`join_seat`, `leave_seat`, `place_bets`,
 * `hit`, `stand`, `double_down`, `split`, `buy_insurance`) strictly BEFORE any
 * mutation to room or table state.
 *
 * Returns `{ status: "rejected", code: "ACTION_PRECONDITION_FAILED" }` on mismatch,
 * or `null` when preconditions pass (or when the action is not guarded).
 */
export function validateGuardedHumanAction(
  state: RoyalBlackjackRoomState,
  playerId: string,
  data: BlackjackPlayerInput,
  actionSchemaId?: string
): InputApplyOutcome | null {
  if (!data || typeof data !== "object") return null;

  const isServerAgentInput =
    typeof actionSchemaId === "string" && actionSchemaId.trim().length > 0;

  if (data.action === "join_seat") {
    if (isServerAgentInput && data.actionGuard === undefined) return null;
    if (!isValidActionGuardFormat(data.actionGuard)) return rejectPrecondition();
    const parsed = parseSitGuardToken(data.actionGuard);
    if (!parsed) return rejectPrecondition();

    const expectedMatchTag = computeMatchGuardTag(state);
    if (parsed.matchTag !== expectedMatchTag) return rejectPrecondition();

    const tableId =
      typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
    if (parsed.tableTag !== computeTableGuardTag(tableId)) return rejectPrecondition();

    const target = resolveTableTargetForGuard(state, tableId);
    if (!target || !isTableOpenForGuard(target) || !canSitInPhaseForGuard(target)) {
      return rejectPrecondition();
    }

    const rawSeatIdx = Math.trunc(Number(data.seatIndex));
    if (!Number.isSafeInteger(rawSeatIdx) || rawSeatIdx < 0 || rawSeatIdx !== parsed.seatIndex) {
      return rejectPrecondition();
    }

    const isSamePhase =
      parsed.phase === target.phase &&
      parsed.seatCount === target.seats.length &&
      parsed.roundsPlayed === (target.roundsPlayed || 0);
    const isSettledToBettingSameRound =
      parsed.phase === "settled" &&
      target.phase === "betting" &&
      parsed.roundsPlayed === (target.roundsPlayed || 0) &&
      parsed.collapsedSeatCount === target.seats.length;
    if (!isSamePhase && !isSettledToBettingSameRound) {
      return rejectPrecondition();
    }

    const effectiveSeatIdx = isSettledToBettingSameRound ? parsed.collapsedSeatIndex : rawSeatIdx;
    const seat = target.seats[effectiveSeatIdx];
    if (!seat || seat.isSplitHand || seat.playerId !== null) {
      return rejectPrecondition();
    }

    const isAgentJoin = data.seatRole === "agent";
    const existingHumanSeat = target.seats.some(
      (s) => s.playerId === playerId && !s.isSplitHand && !s.isAgentSeat
    );
    const existingAgentSeat = target.seats.some(
      (s) => s.playerId === playerId && !s.isSplitHand && s.isAgentSeat === true
    );
    if (target.mode === "tournament" && (existingHumanSeat || existingAgentSeat)) {
      return rejectPrecondition();
    }
    if (target.mode === "regular" && (isAgentJoin ? existingAgentSeat : existingHumanSeat)) {
      return rejectPrecondition();
    }
    return null;
  }

  if (data.action === "leave_seat") {
    if (isServerAgentInput && data.actionGuard === undefined) return null;
    if (!isValidActionGuardFormat(data.actionGuard)) return rejectPrecondition();

    const expectedMatchTag = computeMatchGuardTag(state);
    const tableId =
      typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
    const expectedTableTag = computeTableGuardTag(tableId);
    const target = resolveTableTargetForGuard(state, tableId);
    if (!target || !isTableOpenForGuard(target) || target.mode === "tournament") {
      return rejectPrecondition();
    }

    const isMidRoundRegular =
      target.mode === "regular" &&
      (target.phase === "playing" || target.phase === "dealer_turn");
    if (target.phase !== "betting" && target.phase !== "settled" && !isMidRoundRegular) {
      return rejectPrecondition();
    }

    const rawLeaveIndices: number[] | null =
      Array.isArray(data.seatIndices) && data.seatIndices.length > 0
        ? Array.from(
            new Set(
              data.seatIndices
                .map((v) => Math.trunc(Number(v)))
                .filter((v) => Number.isSafeInteger(v) && v >= 0)
            )
          )
        : typeof data.seatIndex === "number" && Number.isSafeInteger(Math.trunc(data.seatIndex))
        ? [Math.trunc(data.seatIndex)]
        : null;

    const tokens = data.actionGuard
      .split(".")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return rejectPrecondition();

    if (!rawLeaveIndices) {
      if (tokens.length !== 1) return rejectPrecondition();
      const parsed = parseLeaveGuardToken(tokens[0]);
      if (!parsed || parsed.mode !== "all") return rejectPrecondition();
      if (
        parsed.matchTag !== expectedMatchTag ||
        parsed.tableTag !== expectedTableTag ||
        parsed.roundsPlayed !== (target.roundsPlayed || 0) ||
        parsed.ownerTag !== computeSeatOwnerTag(playerId, false)
      ) {
        return rejectPrecondition();
      }
      const isSamePhase = parsed.phase === target.phase && parsed.seatCount === target.seats.length;
      const isSettledCollapse =
        parsed.phase === "settled" &&
        target.phase === "betting" &&
        parsed.collapsedSeatCount === target.seats.length;
      if (!isSamePhase && !isSettledCollapse) return rejectPrecondition();
      const hasLeavableSeat = target.seats.some(
        (s) => s && !s.isSplitHand && s.playerId === playerId && (!isMidRoundRegular || !s.hand)
      );
      return hasLeavableSeat ? null : rejectPrecondition();
    }

    if (tokens.length !== 1 && tokens.length !== rawLeaveIndices.length) {
      return rejectPrecondition();
    }
    for (let i = 0; i < rawLeaveIndices.length; i++) {
      const seatIdx = rawLeaveIndices[i];
      const parsed = parseLeaveGuardToken(tokens.length === 1 ? tokens[0] : tokens[i]);
      if (!parsed || parsed.mode !== "seat") return rejectPrecondition();
      if (
        parsed.matchTag !== expectedMatchTag ||
        parsed.tableTag !== expectedTableTag ||
        parsed.roundsPlayed !== (target.roundsPlayed || 0) ||
        parsed.seatIndex !== seatIdx
      ) {
        return rejectPrecondition();
      }
      const isSamePhase = parsed.phase === target.phase && parsed.seatCount === target.seats.length;
      const isSettledCollapse =
        parsed.phase === "settled" &&
        target.phase === "betting" &&
        parsed.collapsedSeatCount === target.seats.length;
      if (!isSamePhase && !isSettledCollapse) return rejectPrecondition();
      const effectiveIdx = isSettledCollapse ? parsed.collapsedSeatIndex : seatIdx;
      const seat = target.seats[effectiveIdx];
      if (!seat || seat.isSplitHand || seat.playerId !== playerId) return rejectPrecondition();
      if (isMidRoundRegular && seat.hand) return rejectPrecondition();
      if (parsed.ownerTag !== computeSeatOwnerTag(playerId, Boolean(seat.isAgentSeat))) {
        return rejectPrecondition();
      }
    }
    return null;
  }

  if (
    data.action === "hit" ||
    data.action === "stand" ||
    data.action === "double_down" ||
    data.action === "split" ||
    data.action === "buy_insurance"
  ) {
    if (isServerAgentInput && data.actionGuard === undefined) return null;
    if (!isValidActionGuardFormat(data.actionGuard)) return rejectPrecondition();
    const parsed = parseTurnGuardToken(data.actionGuard);
    if (!parsed) return rejectPrecondition();

    const tableId =
      typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
    const target = resolveTableTargetForGuard(state, tableId);
    if (!target || !isTableOpenForGuard(target) || target.phase !== "playing") {
      return rejectPrecondition();
    }
    const rawSeatIdx = Math.trunc(Number(data.seatIndex));
    if (
      !Number.isSafeInteger(rawSeatIdx) ||
      rawSeatIdx < 0 ||
      rawSeatIdx !== parsed.seatIndex ||
      target.currentTurnSeatIndex !== rawSeatIdx ||
      target.seats.length !== parsed.seatCount ||
      parsed.matchTag !== computeMatchGuardTag(state) ||
      parsed.tableTag !== computeTableGuardTag(tableId) ||
      parsed.roundsPlayed !== (target.roundsPlayed || 0)
    ) {
      return rejectPrecondition();
    }
    const seat = target.seats[rawSeatIdx];
    if (!seat || seat.playerId !== playerId || !seat.hand || seat.hand.status !== "playing") {
      return rejectPrecondition();
    }
    if (parsed.ownerTag !== computeSeatOwnerTag(playerId, Boolean(seat.isAgentSeat))) {
      return rejectPrecondition();
    }
    if (parsed.handTag !== computeTurnHandTag(target, seat)) {
      return rejectPrecondition();
    }
    return null;
  }

  if (data.action === "place_bets" || data.action === "place_bet") {
    const isRequiredGuard = data.action === "place_bets" && !isServerAgentInput;
    if (!isRequiredGuard && data.actionGuard === undefined) return null;
    if (!isValidActionGuardFormat(data.actionGuard)) return rejectPrecondition();

    const rawSeatIndices: number[] =
      data.action === "place_bets"
        ? Array.isArray(data.seatIndices)
          ? data.seatIndices
          : []
        : Array.isArray(data.seatIndices) && data.seatIndices.length > 0
        ? data.seatIndices
        : typeof data.seatIndex === "number"
        ? [data.seatIndex]
        : [];
    const seatIndices = Array.from(
      new Set(
        rawSeatIndices
          .map((idx) => Math.trunc(Number(idx)))
          .filter((idx) => Number.isSafeInteger(idx) && idx >= 0)
      )
    );
    if (seatIndices.length === 0) return rejectPrecondition();

    const tokens = data.actionGuard
      .split(".")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0 || (tokens.length !== 1 && tokens.length !== seatIndices.length)) {
      return rejectPrecondition();
    }

    const expectedMatchTag = computeMatchGuardTag(state);
    const tableId =
      typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
    const expectedTableTag = computeTableGuardTag(tableId);
    const target = resolveTableTargetForGuard(state, tableId);
    if (!target || !isTableOpenForGuard(target)) return rejectPrecondition();
    if (target.phase !== "betting" && target.phase !== "settled") return rejectPrecondition();

    const isAgentBet = data.seatRole === "agent";
    const existingHumanSeats = target.seats.filter(
      (s) => s.playerId === playerId && !s.isSplitHand && !s.isAgentSeat
    ).length;
    const existingAgentSeats = target.seats.filter(
      (s) => s.playerId === playerId && !s.isSplitHand && s.isAgentSeat === true
    ).length;
    let emptyTargetCount = 0;

    for (let i = 0; i < seatIndices.length; i++) {
      const seatIdx = seatIndices[i];
      const token = tokens.length === 1 ? tokens[0] : tokens[i];
      const parsed = parseDealGuardToken(token);
      if (!parsed) return rejectPrecondition();

      if (
        parsed.matchTag !== expectedMatchTag ||
        parsed.tableTag !== expectedTableTag ||
        parsed.roundsPlayed !== (target.roundsPlayed || 0)
      ) {
        return rejectPrecondition();
      }

      const isSamePhase =
        parsed.phase === target.phase && parsed.seatCount === target.seats.length;
      const isSettledToBettingSameRound =
        parsed.phase === "settled" &&
        target.phase === "betting" &&
        parsed.collapsedSeatCount === target.seats.length;
      if (!isSamePhase && !isSettledToBettingSameRound) {
        return rejectPrecondition();
      }

      if (parsed.mode === "seated") {
        if (parsed.seatIndex !== seatIdx) return rejectPrecondition();
        const effectiveSeatIdx = isSettledToBettingSameRound
          ? parsed.collapsedSeatIndex
          : seatIdx;
        const seat = target.seats[effectiveSeatIdx];
        if (!seat || seat.isSplitHand || seat.isReady) return rejectPrecondition();
        if (seat.playerId !== playerId) return rejectPrecondition();
        const actualOwnerTag = computeSeatOwnerTag(playerId, Boolean(seat.isAgentSeat));
        if (parsed.ownerTag !== actualOwnerTag) return rejectPrecondition();
      } else {
        const seat = target.seats[seatIdx];
        if (!seat || seat.isSplitHand || seat.isReady) return rejectPrecondition();
        if (target.mode !== "regular" || seat.playerId !== null) return rejectPrecondition();
        emptyTargetCount++;
      }
    }

    if (emptyTargetCount > 0) {
      if (isAgentBet && existingAgentSeats + emptyTargetCount > 1) return rejectPrecondition();
      if (!isAgentBet && existingHumanSeats + emptyTargetCount > 1) return rejectPrecondition();
    }

    return null;
  }

  return validatePrivateWalletGuardedAction(state, playerId, data, isServerAgentInput);
}
