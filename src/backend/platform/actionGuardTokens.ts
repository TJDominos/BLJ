import type {
  OnlineSubTableState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";
import {
  ACTION_GUARD_FORMAT_REGEX,
  GUARDED_HUMAN_ACTIONS,
  codeToPhase,
  computeTurnHandTag,
  fnv1aHex,
  isValidActionGuardFormat,
  parseLeaveGuardToken,
  parseNonNegativeInt,
  parseTurnGuardToken,
  phaseToCode,
  type ParsedLeaveGuard,
  type ParsedTurnGuard,
  type TablePhase,
} from "./actionGuardTurnTokens";

import {
  buildPlayerPrivateActionGuards,
  type PlayerPrivateActionGuards,
} from "./actionGuardRoomTokens";

export {
  ACTION_GUARD_FORMAT_REGEX,
  GUARDED_HUMAN_ACTIONS,
  buildPlayerPrivateActionGuards,
  computeTurnHandTag,
  isValidActionGuardFormat,
  parseLeaveGuardToken,
  parseTurnGuardToken,
  type ParsedLeaveGuard,
  type ParsedTurnGuard,
  type PlayerPrivateActionGuards,
  type TablePhase,
};

export const TURN_GUARDED_ACTIONS = new Set([
  "hit",
  "stand",
  "double_down",
  "split",
  "buy_insurance",
]);

export const ACTION_PRECONDITION_FAILED_CODE = "ACTION_PRECONDITION_FAILED" as const;

export interface TableActionGuards {
  /** Precondition token per currently sittable seat index (key = String(seatIndex)). */
  joinSeat: Record<string, string>;
  /** Precondition token per currently leavable seat index (key = String(seatIndex)). */
  leaveSeat: Record<string, string>;
  /** Precondition token per playerId for leaving all seats on this table. */
  leaveSeatAll: Record<string, string>;
  /** Precondition token per currently occupied non-split seat index when betting is open. */
  placeBets: Record<string, string>;
  /** Precondition token for unseated regular-table Deal when betting is open. */
  placeBetsOpen: string | null;
  /** Precondition token for the single active turn seat during `playing` phase. */
  turn: Record<string, string>;
}

export interface ParsedSitGuard {
  kind: "sit";
  matchTag: string;
  tableTag: string;
  roundsPlayed: number;
  phase: TablePhase;
  seatIndex: number;
  collapsedSeatIndex: number;
  seatCount: number;
  collapsedSeatCount: number;
}

export type ParsedDealGuard =
  | {
      kind: "deal";
      mode: "seated";
      matchTag: string;
      tableTag: string;
      roundsPlayed: number;
      phase: TablePhase;
      seatIndex: number;
      collapsedSeatIndex: number;
      ownerTag: string;
      seatCount: number;
      collapsedSeatCount: number;
    }
  | {
      kind: "deal";
      mode: "open";
      matchTag: string;
      tableTag: string;
      roundsPlayed: number;
      phase: TablePhase;
      seatCount: number;
      collapsedSeatCount: number;
    };

function isSubTableTarget(target: TableExecutionTarget): target is OnlineSubTableState {
  return "houseId" in target;
}

export function isTableOpenForGuard(target: TableExecutionTarget): boolean {
  return !isSubTableTarget(target) || (target.status !== "closed" && target.status !== "paused");
}

export function canSitInPhaseForGuard(target: TableExecutionTarget): boolean {
  return (
    target.phase === "betting" ||
    target.phase === "settled" ||
    (target.mode === "regular" &&
      (target.phase === "playing" || target.phase === "dealer_turn"))
  );
}

export function computeMatchGuardTag(state: {
  matchId: string;
  matchSeq: number;
}): string {
  return fnv1aHex(`${state.matchId}:${state.matchSeq}`);
}

export function computeTableGuardTag(tableId: string): string {
  return fnv1aHex(tableId || "table_1");
}

export function computeSeatOwnerTag(playerId: string, isAgentSeat: boolean): string {
  return fnv1aHex(`${playerId}:${isAgentSeat ? "a" : "h"}`);
}

/**
 * Computes compact deterministic snapshot precondition tokens for a table.
 * All emitted tokens strictly conform to RandSeed platform actionGuard rules:
 * 1–128 bytes, ASCII `[A-Za-z0-9._:-]` only (fields separated by `:`, multi-seat joined by `.`).
 */
export function buildTableActionGuards(
  state: Pick<RoyalBlackjackRoomState, "matchId" | "matchSeq">,
  tableId: string,
  target: TableExecutionTarget
): TableActionGuards {
  const joinSeat: Record<string, string> = {};
  const leaveSeat: Record<string, string> = {};
  const leaveSeatAll: Record<string, string> = {};
  const placeBets: Record<string, string> = {};
  const turn: Record<string, string> = {};

  if (!isTableOpenForGuard(target)) {
    return { joinSeat, leaveSeat, leaveSeatAll, placeBets, placeBetsOpen: null, turn };
  }

  const matchTag = computeMatchGuardTag(state);
  const tableTag = computeTableGuardTag(tableId);
  const rounds = target.roundsPlayed || 0;
  const phaseCode = phaseToCode(target.phase);
  const safeSeats = Array.isArray(target.seats) ? target.seats : [];
  const seatCount = safeSeats.length;
  const collapsedSeatCount = safeSeats.filter((s) => !s?.isSplitHand).length;
  const canSit = canSitInPhaseForGuard(target);
  const canBetInPhase = target.phase === "betting" || target.phase === "settled";
  const isMidRoundRegular =
    target.mode === "regular" &&
    (target.phase === "playing" || target.phase === "dealer_turn");
  const canLeavePhase = target.mode !== "tournament" && (canBetInPhase || isMidRoundRegular);

  let collapsedIdx = 0;
  for (let idx = 0; idx < seatCount; idx++) {
    const seat = safeSeats[idx];
    if (!seat || seat.isSplitHand) continue;
    const curCollapsedIdx = collapsedIdx;
    collapsedIdx++;

    if (canSit && seat.playerId === null) {
      joinSeat[String(idx)] =
        `sit:${matchTag}:${tableTag}:${rounds}:${phaseCode}:${idx}:${curCollapsedIdx}:${seatCount}:${collapsedSeatCount}`;
    }
    if (canBetInPhase && seat.playerId !== null && !seat.isReady) {
      const ownerTag = computeSeatOwnerTag(seat.playerId, Boolean(seat.isAgentSeat));
      placeBets[String(idx)] =
        `deal:${matchTag}:${tableTag}:${rounds}:${phaseCode}:${idx}:${curCollapsedIdx}:${ownerTag}:${seatCount}:${collapsedSeatCount}`;
    }
    if (canLeavePhase && seat.playerId !== null && (!isMidRoundRegular || !seat.hand)) {
      const ownerTag = computeSeatOwnerTag(seat.playerId, Boolean(seat.isAgentSeat));
      leaveSeat[String(idx)] =
        `leave:${matchTag}:${tableTag}:${rounds}:${phaseCode}:${idx}:${curCollapsedIdx}:${ownerTag}:${seatCount}:${collapsedSeatCount}`;
      if (!leaveSeatAll[seat.playerId]) {
        const allOwnerTag = computeSeatOwnerTag(seat.playerId, false);
        leaveSeatAll[seat.playerId] =
          `leave:${matchTag}:${tableTag}:${rounds}:${phaseCode}:all:${allOwnerTag}:${seatCount}:${collapsedSeatCount}`;
      }
    }
  }

  const hasOpenBettingSeat =
    canBetInPhase &&
    target.mode === "regular" &&
    safeSeats.some((s) => s && !s.isSplitHand && s.playerId === null);
  const placeBetsOpen = hasOpenBettingSeat
    ? `deal:${matchTag}:${tableTag}:${rounds}:${phaseCode}:open:${seatCount}:${collapsedSeatCount}`
    : null;

  if (target.phase === "playing" && target.currentTurnSeatIndex >= 0) {
    const turnIdx = target.currentTurnSeatIndex;
    const activeSeat = safeSeats[turnIdx];
    if (activeSeat && activeSeat.playerId && activeSeat.hand?.status === "playing") {
      const ownerTag = computeSeatOwnerTag(activeSeat.playerId, Boolean(activeSeat.isAgentSeat));
      const handTag = computeTurnHandTag(target, activeSeat);
      turn[String(turnIdx)] =
        `turn:${matchTag}:${tableTag}:${rounds}:${turnIdx}:${seatCount}:${ownerTag}:${handTag}`;
    }
  }

  return { joinSeat, leaveSeat, leaveSeatAll, placeBets, placeBetsOpen, turn };
}

export function parseSitGuardToken(token: string): ParsedSitGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts[0] !== "sit" || parts.length !== 9) return null;
  const [
    ,
    matchTag,
    tableTag,
    roundsStr,
    phaseCode,
    seatStr,
    collapsedSeatStr,
    countStr,
    collapsedCountStr,
  ] = parts;
  const phase = codeToPhase(phaseCode);
  const roundsPlayed = parseNonNegativeInt(roundsStr);
  const seatIndex = parseNonNegativeInt(seatStr);
  const collapsedSeatIndex = parseNonNegativeInt(collapsedSeatStr);
  const seatCount = parseNonNegativeInt(countStr);
  const collapsedSeatCount = parseNonNegativeInt(collapsedCountStr);
  if (
    !matchTag ||
    !tableTag ||
    !phase ||
    roundsPlayed === null ||
    seatIndex === null ||
    collapsedSeatIndex === null ||
    seatCount === null ||
    collapsedSeatCount === null
  ) {
    return null;
  }
  return {
    kind: "sit",
    matchTag,
    tableTag,
    roundsPlayed,
    phase,
    seatIndex,
    collapsedSeatIndex,
    seatCount,
    collapsedSeatCount,
  };
}

export function parseDealGuardToken(token: string): ParsedDealGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts[0] !== "deal") return null;
  if (parts.length === 8 && parts[5] === "open") {
    const [, matchTag, tableTag, roundsStr, phaseCode, , countStr, collapsedCountStr] = parts;
    const phase = codeToPhase(phaseCode);
    const roundsPlayed = parseNonNegativeInt(roundsStr);
    const seatCount = parseNonNegativeInt(countStr);
    const collapsedSeatCount = parseNonNegativeInt(collapsedCountStr);
    if (
      !matchTag ||
      !tableTag ||
      !phase ||
      roundsPlayed === null ||
      seatCount === null ||
      collapsedSeatCount === null
    ) {
      return null;
    }
    return {
      kind: "deal",
      mode: "open",
      matchTag,
      tableTag,
      roundsPlayed,
      phase,
      seatCount,
      collapsedSeatCount,
    };
  }
  if (parts.length === 10) {
    const [
      ,
      matchTag,
      tableTag,
      roundsStr,
      phaseCode,
      seatStr,
      collapsedSeatStr,
      ownerTag,
      countStr,
      collapsedCountStr,
    ] = parts;
    const phase = codeToPhase(phaseCode);
    const roundsPlayed = parseNonNegativeInt(roundsStr);
    const seatIndex = parseNonNegativeInt(seatStr);
    const collapsedSeatIndex = parseNonNegativeInt(collapsedSeatStr);
    const seatCount = parseNonNegativeInt(countStr);
    const collapsedSeatCount = parseNonNegativeInt(collapsedCountStr);
    if (
      !matchTag ||
      !tableTag ||
      !phase ||
      roundsPlayed === null ||
      seatIndex === null ||
      collapsedSeatIndex === null ||
      !ownerTag ||
      seatCount === null ||
      collapsedSeatCount === null
    ) {
      return null;
    }
    return {
      kind: "deal",
      mode: "seated",
      matchTag,
      tableTag,
      roundsPlayed,
      phase,
      seatIndex,
      collapsedSeatIndex,
      ownerTag,
      seatCount,
      collapsedSeatCount,
    };
  }
  return null;
}

export function resolveGuardedSitSeatIndex(
  target: TableExecutionTarget,
  rawSeatIndex: number,
  actionGuard?: string
): number {
  const parsed = actionGuard ? parseSitGuardToken(actionGuard) : null;
  if (
    parsed &&
    parsed.phase === "settled" &&
    target.phase === "betting" &&
    parsed.roundsPlayed === (target.roundsPlayed || 0) &&
    parsed.seatIndex === rawSeatIndex &&
    target.seats.length === parsed.collapsedSeatCount
  ) {
    return parsed.collapsedSeatIndex;
  }
  return rawSeatIndex;
}

export function resolveGuardedDealSeatIndices(
  target: TableExecutionTarget,
  rawSeatIndices: number[],
  actionGuard?: string
): number[] | null {
  if (!isValidActionGuardFormat(actionGuard)) return null;
  const tokens = actionGuard
    .split(".")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0 || (tokens.length !== 1 && tokens.length !== rawSeatIndices.length)) {
    return null;
  }
  const resolved: number[] = [];
  for (let i = 0; i < rawSeatIndices.length; i++) {
    const rawIdx = Math.trunc(Number(rawSeatIndices[i]));
    const parsed = parseDealGuardToken(tokens.length === 1 ? tokens[0] : tokens[i]);
    if (!parsed) return null;
    if (
      parsed.mode === "seated" &&
      parsed.phase === "settled" &&
      target.phase === "betting" &&
      parsed.roundsPlayed === (target.roundsPlayed || 0) &&
      parsed.seatIndex === rawIdx &&
      target.seats.length === parsed.collapsedSeatCount
    ) {
      resolved.push(parsed.collapsedSeatIndex);
    } else {
      resolved.push(rawIdx);
    }
  }
  return resolved;
}
