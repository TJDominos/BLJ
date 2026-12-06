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
  buildTableActionGuards,
  canSitInPhaseForGuard,
  computeMatchGuardTag,
  computeSeatOwnerTag,
  computeTableGuardTag,
  isTableOpenForGuard,
  isValidActionGuardFormat,
  parseDealGuardToken,
  parseSitGuardToken,
  resolveGuardedDealSeatIndices,
  type TableActionGuards,
} from "./actionGuardTokens";

export {
  ACTION_GUARD_FORMAT_REGEX,
  ACTION_PRECONDITION_FAILED_CODE,
  GUARDED_HUMAN_ACTIONS,
  buildTableActionGuards,
  computeMatchGuardTag,
  computeSeatOwnerTag,
  computeTableGuardTag,
  isValidActionGuardFormat,
  resolveGuardedDealSeatIndices,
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
 * Validates guarded human actions (`join_seat`, `place_bets`, and guarded `place_bet`)
 * strictly BEFORE any mutation to room or table state.
 *
 * - `join_seat` (Sit): verifies snapshot guard matches current match/table/seat and
 *   that the target seat is still open and sittable for this player.
 * - `place_bets` (Deal): verifies snapshot guard matches current match/table and that
 *   the table is still in the original open betting round (`roundsPlayed` + open betting
 *   phase), and target seat(s) still belong to the player and are not yet locked (`!isReady`).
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
    if (isServerAgentInput && data.actionGuard === undefined) {
      return null;
    }
    if (!isValidActionGuardFormat(data.actionGuard)) {
      return rejectPrecondition();
    }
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
    if (
      !Number.isSafeInteger(rawSeatIdx) ||
      rawSeatIdx < 0 ||
      rawSeatIdx !== parsed.seatIndex ||
      target.seats.length !== parsed.seatCount
    ) {
      return rejectPrecondition();
    }

    const seat = target.seats[rawSeatIdx];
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

  if (data.action === "place_bets" || data.action === "place_bet") {
    const isRequiredGuard = data.action === "place_bets" && !isServerAgentInput;
    if (!isRequiredGuard && data.actionGuard === undefined) {
      return null;
    }
    if (!isValidActionGuardFormat(data.actionGuard)) {
      return rejectPrecondition();
    }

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
    if (!target || !isTableOpenForGuard(target)) {
      return rejectPrecondition();
    }
    if (target.phase !== "betting" && target.phase !== "settled") {
      return rejectPrecondition();
    }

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
        if (target.mode !== "regular" || seat.playerId !== null) {
          return rejectPrecondition();
        }
        emptyTargetCount++;
      }
    }

    if (emptyTargetCount > 0) {
      if (isAgentBet && existingAgentSeats + emptyTargetCount > 1) {
        return rejectPrecondition();
      }
      if (!isAgentBet && existingHumanSeats + emptyTargetCount > 1) {
        return rejectPrecondition();
      }
    }

    return null;
  }

  return null;
}
