import type { InputApplyOutcome } from "./inputHostTableHandlers";
import type {
  BlackjackPlayerInput,
  OnlineSubTableState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

function isSubTableTarget(target: TableExecutionTarget): target is OnlineSubTableState {
  return "houseId" in target;
}

function resolveTableTargetForGuard(
  state: RoyalBlackjackRoomState,
  tableId?: string
): TableExecutionTarget | null {
  if (!tableId || tableId === "table_1") return state;
  return state.customTables?.[tableId] ?? null;
}

export const GUARDED_HUMAN_ACTIONS = ["join_seat", "place_bets"] as const;
export const ACTION_PRECONDITION_FAILED_CODE = "ACTION_PRECONDITION_FAILED" as const;

export interface TableActionGuards {
  /** Precondition token per currently sittable seat index (key = String(seatIndex)). */
  joinSeat: Record<string, string>;
  /** Precondition token per currently occupied non-split seat index when betting is open. */
  placeBets: Record<string, string>;
  /** Precondition token for unseated regular-table Deal when betting is open. */
  placeBetsOpen: string | null;
}

type TablePhase = TableExecutionTarget["phase"];

function fnv1aHex(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function computeMatchGuardTag(state: {
  matchId: string;
  matchSeq: number;
}): string {
  return fnv1aHex(`${state.matchId}:${state.matchSeq}`);
}

export function computeSeatOwnerTag(playerId: string, isAgentSeat: boolean): string {
  return fnv1aHex(`${playerId}:${isAgentSeat ? "a" : "h"}`);
}

function phaseToCode(phase: TablePhase): string {
  switch (phase) {
    case "betting":
      return "b";
    case "settled":
      return "s";
    case "playing":
      return "p";
    case "dealer_turn":
      return "d";
  }
}

function codeToPhase(code: string): TablePhase | null {
  switch (code) {
    case "b":
      return "betting";
    case "s":
      return "settled";
    case "p":
      return "playing";
    case "d":
      return "dealer_turn";
    default:
      return null;
  }
}

function isTableOpen(target: TableExecutionTarget): boolean {
  return !isSubTableTarget(target) || (target.status !== "closed" && target.status !== "paused");
}

function canSitInPhase(target: TableExecutionTarget): boolean {
  return (
    target.phase === "betting" ||
    target.phase === "settled" ||
    (target.mode === "regular" &&
      (target.phase === "playing" || target.phase === "dealer_turn"))
  );
}

/**
 * Computes compact deterministic snapshot precondition tokens for a table.
 * Emitted in projected room snapshots so clients attach `data.actionGuard`
 * on guarded human actions (`join_seat`, `place_bets`).
 */
export function buildTableActionGuards(
  state: Pick<RoyalBlackjackRoomState, "matchId" | "matchSeq">,
  tableId: string,
  target: TableExecutionTarget
): TableActionGuards {
  const joinSeat: Record<string, string> = {};
  const placeBets: Record<string, string> = {};

  if (!isTableOpen(target)) {
    return { joinSeat, placeBets, placeBetsOpen: null };
  }

  const matchTag = computeMatchGuardTag(state);
  const rounds = target.roundsPlayed || 0;
  const phaseCode = phaseToCode(target.phase);
  const seatCount = target.seats.length;

  if (canSitInPhase(target)) {
    for (let idx = 0; idx < seatCount; idx++) {
      const seat = target.seats[idx];
      if (!seat || seat.isSplitHand || seat.playerId !== null) continue;
      joinSeat[String(idx)] = `sit|${matchTag}|${tableId}|${rounds}|${phaseCode}|${idx}|${seatCount}`;
    }
  }

  const canBetInPhase = target.phase === "betting" || target.phase === "settled";
  if (canBetInPhase) {
    for (let idx = 0; idx < seatCount; idx++) {
      const seat = target.seats[idx];
      if (!seat || seat.isSplitHand || seat.playerId === null) continue;
      const ownerTag = computeSeatOwnerTag(seat.playerId, Boolean(seat.isAgentSeat));
      placeBets[String(idx)] =
        `deal|${matchTag}|${tableId}|${rounds}|${phaseCode}|${idx}|${ownerTag}|${seatCount}`;
    }
  }

  const placeBetsOpen =
    canBetInPhase && target.mode === "regular"
      ? `deal|${matchTag}|${tableId}|${rounds}|${phaseCode}|open|${seatCount}`
      : null;

  return { joinSeat, placeBets, placeBetsOpen };
}

interface ParsedSitGuard {
  kind: "sit";
  matchTag: string;
  tableId: string;
  roundsPlayed: number;
  phase: TablePhase;
  seatIndex: number;
  seatCount: number;
}

type ParsedDealGuard =
  | {
      kind: "deal";
      mode: "seated";
      matchTag: string;
      tableId: string;
      roundsPlayed: number;
      phase: TablePhase;
      seatIndex: number;
      ownerTag: string;
      seatCount: number;
    }
  | {
      kind: "deal";
      mode: "open";
      matchTag: string;
      tableId: string;
      roundsPlayed: number;
      phase: TablePhase;
      seatCount: number;
    };

function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseSitGuardToken(token: string): ParsedSitGuard | null {
  const parts = token.trim().split("|");
  if (parts.length !== 7 || parts[0] !== "sit") return null;
  const [, matchTag, tableId, roundsStr, phaseCode, seatStr, countStr] = parts;
  const phase = codeToPhase(phaseCode);
  const roundsPlayed = parseNonNegativeInt(roundsStr);
  const seatIndex = parseNonNegativeInt(seatStr);
  const seatCount = parseNonNegativeInt(countStr);
  if (
    !matchTag ||
    !tableId ||
    !phase ||
    roundsPlayed === null ||
    seatIndex === null ||
    seatCount === null
  ) {
    return null;
  }
  return { kind: "sit", matchTag, tableId, roundsPlayed, phase, seatIndex, seatCount };
}

function parseDealGuardToken(token: string): ParsedDealGuard | null {
  const parts = token.trim().split("|");
  if (parts[0] !== "deal") return null;
  if (parts.length === 7 && parts[5] === "open") {
    const [, matchTag, tableId, roundsStr, phaseCode, , countStr] = parts;
    const phase = codeToPhase(phaseCode);
    const roundsPlayed = parseNonNegativeInt(roundsStr);
    const seatCount = parseNonNegativeInt(countStr);
    if (!matchTag || !tableId || !phase || roundsPlayed === null || seatCount === null) {
      return null;
    }
    return { kind: "deal", mode: "open", matchTag, tableId, roundsPlayed, phase, seatCount };
  }
  if (parts.length === 8) {
    const [, matchTag, tableId, roundsStr, phaseCode, seatStr, ownerTag, countStr] = parts;
    const phase = codeToPhase(phaseCode);
    const roundsPlayed = parseNonNegativeInt(roundsStr);
    const seatIndex = parseNonNegativeInt(seatStr);
    const seatCount = parseNonNegativeInt(countStr);
    if (
      !matchTag ||
      !tableId ||
      !phase ||
      roundsPlayed === null ||
      seatIndex === null ||
      !ownerTag ||
      seatCount === null
    ) {
      return null;
    }
    return {
      kind: "deal",
      mode: "seated",
      matchTag,
      tableId,
      roundsPlayed,
      phase,
      seatIndex,
      ownerTag,
      seatCount,
    };
  }
  return null;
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
 *   the table is still in the original betting round, original betting phase, and
 *   original target seat(s).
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
    if (typeof data.actionGuard !== "string" || !data.actionGuard.trim()) {
      return rejectPrecondition();
    }
    const parsed = parseSitGuardToken(data.actionGuard);
    if (!parsed) return rejectPrecondition();

    const expectedMatchTag = computeMatchGuardTag(state);
    if (parsed.matchTag !== expectedMatchTag) return rejectPrecondition();

    const tableId =
      typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
    if (parsed.tableId !== tableId) return rejectPrecondition();

    const target = resolveTableTargetForGuard(state, tableId);
    if (!target || !isTableOpen(target) || !canSitInPhase(target)) {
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
    if (typeof data.actionGuard !== "string" || !data.actionGuard.trim()) {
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
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0 || (tokens.length !== 1 && tokens.length !== seatIndices.length)) {
      return rejectPrecondition();
    }

    const expectedMatchTag = computeMatchGuardTag(state);
    const tableId =
      typeof data.tableId === "string" && data.tableId.trim() ? data.tableId.trim() : "table_1";
    const target = resolveTableTargetForGuard(state, tableId);
    if (!target || !isTableOpen(target)) {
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
        parsed.tableId !== tableId ||
        parsed.roundsPlayed !== (target.roundsPlayed || 0) ||
        parsed.phase !== target.phase ||
        parsed.seatCount !== target.seats.length
      ) {
        return rejectPrecondition();
      }

      const seat = target.seats[seatIdx];
      if (!seat || seat.isSplitHand) return rejectPrecondition();

      if (parsed.mode === "seated") {
        if (parsed.seatIndex !== seatIdx) return rejectPrecondition();
        if (seat.playerId !== playerId) return rejectPrecondition();
        const actualOwnerTag = computeSeatOwnerTag(playerId, Boolean(seat.isAgentSeat));
        if (parsed.ownerTag !== actualOwnerTag) return rejectPrecondition();
      } else {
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
