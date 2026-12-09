import type { RoomSeatState, TableExecutionTarget } from "./types";

export const ACTION_GUARD_FORMAT_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export const GUARDED_HUMAN_ACTIONS = [
  "join_seat",
  "leave_seat",
  "place_bets",
  "hit",
  "stand",
  "double_down",
  "split",
  "buy_insurance",
  "buy_coins",
  "claim_refill",
] as const;

export function isValidActionGuardFormat(value: unknown): value is string {
  return typeof value === "string" && ACTION_GUARD_FORMAT_REGEX.test(value);
}

export type TablePhase = TableExecutionTarget["phase"];

export function fnv1aHex(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function phaseToCode(phase: TablePhase): string {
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

export function codeToPhase(code: string): TablePhase | null {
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

export function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function computeTurnHandTag(
  target: Pick<TableExecutionTarget, "dealerHand">,
  seat: RoomSeatState
): string {
  const hand = seat.hand;
  const cardsSig = Array.isArray(hand?.cards)
    ? hand.cards
        .map((c) => `${String(c?.value ?? "")}:${String(c?.suit ?? "")}:${c?.isHidden ? "h" : "v"}`)
        .join(",")
    : "";
  const dealerUp = target.dealerHand?.cards?.[0];
  const dealerSig = dealerUp
    ? `${String(dealerUp.value ?? "")}:${String(dealerUp.suit ?? "")}`
    : "";
  return fnv1aHex(
    `${dealerSig}|${cardsSig}|${Number(hand?.bet ?? 0)}|${Number(hand?.insuranceBet ?? 0)}|${String(hand?.status ?? "")}|${seat.isSplitHand ? "1" : "0"}`
  );
}

export interface ParsedTurnGuard {
  kind: "turn";
  matchTag: string;
  tableTag: string;
  roundsPlayed: number;
  seatIndex: number;
  seatCount: number;
  ownerTag: string;
  handTag: string;
}

export type ParsedLeaveGuard =
  | {
      kind: "leave";
      mode: "seat";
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
      kind: "leave";
      mode: "all";
      matchTag: string;
      tableTag: string;
      roundsPlayed: number;
      phase: TablePhase;
      ownerTag: string;
      seatCount: number;
      collapsedSeatCount: number;
    };

export function parseTurnGuardToken(token: string): ParsedTurnGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts.length !== 8 || parts[0] !== "turn") return null;
  const [, matchTag, tableTag, roundsStr, seatStr, countStr, ownerTag, handTag] = parts;
  const roundsPlayed = parseNonNegativeInt(roundsStr);
  const seatIndex = parseNonNegativeInt(seatStr);
  const seatCount = parseNonNegativeInt(countStr);
  if (
    !matchTag ||
    !tableTag ||
    roundsPlayed === null ||
    seatIndex === null ||
    seatCount === null ||
    !ownerTag ||
    !handTag
  ) {
    return null;
  }
  return { kind: "turn", matchTag, tableTag, roundsPlayed, seatIndex, seatCount, ownerTag, handTag };
}

export function parseLeaveGuardToken(token: string): ParsedLeaveGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts[0] !== "leave") return null;
  if (parts.length === 9 && parts[5] === "all") {
    const [, matchTag, tableTag, roundsStr, phaseCode, , ownerTag, countStr, collapsedCountStr] =
      parts;
    const phase = codeToPhase(phaseCode);
    const roundsPlayed = parseNonNegativeInt(roundsStr);
    const seatCount = parseNonNegativeInt(countStr);
    const collapsedSeatCount = parseNonNegativeInt(collapsedCountStr);
    if (
      !matchTag ||
      !tableTag ||
      !phase ||
      roundsPlayed === null ||
      !ownerTag ||
      seatCount === null ||
      collapsedSeatCount === null
    ) {
      return null;
    }
    return {
      kind: "leave",
      mode: "all",
      matchTag,
      tableTag,
      roundsPlayed,
      phase,
      ownerTag,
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
      kind: "leave",
      mode: "seat",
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
