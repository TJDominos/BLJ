import type {
  OnlineSubTableState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export const GUARDED_HUMAN_ACTIONS = ["join_seat", "place_bets"] as const;
export const ACTION_PRECONDITION_FAILED_CODE = "ACTION_PRECONDITION_FAILED" as const;
export const ACTION_GUARD_FORMAT_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export function isValidActionGuardFormat(value: unknown): value is string {
  return typeof value === "string" && ACTION_GUARD_FORMAT_REGEX.test(value);
}

export interface TableActionGuards {
  /** Precondition token per currently sittable seat index (key = String(seatIndex)). */
  joinSeat: Record<string, string>;
  /** Precondition token per currently occupied non-split seat index when betting is open. */
  placeBets: Record<string, string>;
  /** Precondition token for unseated regular-table Deal when betting is open. */
  placeBetsOpen: string | null;
}

export type TablePhase = TableExecutionTarget["phase"];

export interface ParsedSitGuard {
  kind: "sit";
  matchTag: string;
  tableTag: string;
  roundsPlayed: number;
  phase: TablePhase;
  seatIndex: number;
  seatCount: number;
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

export function computeTableGuardTag(tableId: string): string {
  return fnv1aHex(tableId || "table_1");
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

function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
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
  const placeBets: Record<string, string> = {};

  if (!isTableOpenForGuard(target)) {
    return { joinSeat, placeBets, placeBetsOpen: null };
  }

  const matchTag = computeMatchGuardTag(state);
  const tableTag = computeTableGuardTag(tableId);
  const rounds = target.roundsPlayed || 0;
  const phaseCode = phaseToCode(target.phase);
  const seatCount = target.seats.length;
  const collapsedSeatCount = target.seats.filter((s) => !s?.isSplitHand).length;

  if (canSitInPhaseForGuard(target)) {
    for (let idx = 0; idx < seatCount; idx++) {
      const seat = target.seats[idx];
      if (!seat || seat.isSplitHand || seat.playerId !== null) continue;
      joinSeat[String(idx)] =
        `sit:${matchTag}:${tableTag}:${rounds}:${phaseCode}:${idx}:${seatCount}`;
    }
  }

  const canBetInPhase = target.phase === "betting" || target.phase === "settled";
  if (canBetInPhase) {
    let collapsedIdx = 0;
    for (let idx = 0; idx < seatCount; idx++) {
      const seat = target.seats[idx];
      if (!seat || seat.isSplitHand) continue;
      const curCollapsedIdx = collapsedIdx;
      collapsedIdx++;
      if (seat.playerId === null || seat.isReady) continue;
      const ownerTag = computeSeatOwnerTag(seat.playerId, Boolean(seat.isAgentSeat));
      placeBets[String(idx)] =
        `deal:${matchTag}:${tableTag}:${rounds}:${phaseCode}:${idx}:${curCollapsedIdx}:${ownerTag}:${seatCount}:${collapsedSeatCount}`;
    }
  }

  const hasOpenBettingSeat =
    canBetInPhase &&
    target.mode === "regular" &&
    target.seats.some((s) => s && !s.isSplitHand && s.playerId === null);
  const placeBetsOpen = hasOpenBettingSeat
    ? `deal:${matchTag}:${tableTag}:${rounds}:${phaseCode}:open:${seatCount}:${collapsedSeatCount}`
    : null;

  return { joinSeat, placeBets, placeBetsOpen };
}

export function parseSitGuardToken(token: string): ParsedSitGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts.length !== 7 || parts[0] !== "sit") return null;
  const [, matchTag, tableTag, roundsStr, phaseCode, seatStr, countStr] = parts;
  const phase = codeToPhase(phaseCode);
  const roundsPlayed = parseNonNegativeInt(roundsStr);
  const seatIndex = parseNonNegativeInt(seatStr);
  const seatCount = parseNonNegativeInt(countStr);
  if (
    !matchTag ||
    !tableTag ||
    !phase ||
    roundsPlayed === null ||
    seatIndex === null ||
    seatCount === null
  ) {
    return null;
  }
  return { kind: "sit", matchTag, tableTag, roundsPlayed, phase, seatIndex, seatCount };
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

/**
 * Resolves post-collapse seat indices when a guarded Deal (`place_bets`) was created
 * on the 1-frame-earlier `settled` snapshot of the same `roundsPlayed` and the table
 * has since transitioned from `settled` -> `betting`.
 */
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
