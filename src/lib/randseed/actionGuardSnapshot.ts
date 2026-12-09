import type { JsonValue, RoomSnapshot } from "@randseed/game-sdk";
import { GUARDED_HUMAN_ACTIONS } from "../../backend/platform/actionGuardTurnTokens";

const GUARDED_HUMAN_ACTION_SET = new Set<string>(GUARDED_HUMAN_ACTIONS);

const TURN_GUARDED_ACTION_SET = new Set([
  "hit",
  "stand",
  "double_down",
  "split",
  "buy_insurance",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isGuardedHumanAction(actionName: unknown): boolean {
  return typeof actionName === "string" && GUARDED_HUMAN_ACTION_SET.has(actionName);
}

export function getSnapshotStateRecord(
  snapshot?: RoomSnapshot
): Record<string, unknown> | null {
  const raw = asRecord(snapshot?.state);
  if (!raw) return null;
  const nestedPublic = asRecord(raw.publicState);
  return nestedPublic ?? raw;
}

export function getSnapshotPrivateStateRecord(
  snapshot?: RoomSnapshot,
  selfPlayerId?: string
): Record<string, unknown> | null {
  const raw = asRecord(snapshot?.state);
  if (!raw) return null;
  const fromSelf = asRecord(asRecord(raw.self)?.privateState);
  if (fromSelf) return fromSelf;
  const direct = asRecord(raw.privateState) ?? asRecord(raw._privateState);
  if (direct) return direct;
  if (selfPlayerId) {
    const byMap = asRecord(asRecord(raw.privateStates)?.[selfPlayerId]);
    if (byMap) return byMap;
  }
  return null;
}

export function getSnapshotTableObject(
  snapshot: RoomSnapshot | undefined,
  tableId: string
): Record<string, unknown> | null {
  const stateRec = getSnapshotStateRecord(snapshot);
  if (!stateRec) return null;
  if (!tableId || tableId === "table_1") return stateRec;
  const customTables = asRecord(stateRec.customTables);
  return customTables ? asRecord(customTables[tableId]) : null;
}

function getTableActionGuardsRecord(
  tableObj: Record<string, unknown> | null
): Record<string, unknown> | null {
  return tableObj ? asRecord(tableObj.actionGuards) : null;
}

export function snapshotHasTableActionGuards(
  snapshot: RoomSnapshot | undefined,
  tableId: string
): boolean {
  return getTableActionGuardsRecord(getSnapshotTableObject(snapshot, tableId)) !== null;
}

export const PLATFORM_ACTION_GUARD_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export function isValidPlatformActionGuard(value: unknown): value is string {
  return typeof value === "string" && PLATFORM_ACTION_GUARD_REGEX.test(value);
}

function pickValidGuardToken(raw: unknown): string | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return isValidPlatformActionGuard(trimmed) ? trimmed : undefined;
}

/**
 * Extracts the snapshot-provided `actionGuard` precondition token for the 10
 * guarded human actions (`join_seat`, `leave_seat`, `place_bets`, `hit`, `stand`,
 * `double_down`, `split`, `buy_insurance`, `buy_coins`, `claim_refill`).
 * All other actions remain strict (`expectedTick`-enforced) and receive `undefined`.
 */
export function extractActionGuardFromSnapshot(
  snapshot: RoomSnapshot | undefined,
  action: Record<string, JsonValue>,
  selfPlayerId?: string
): string | undefined {
  if (!snapshot) return undefined;
  const actionType = typeof action.action === "string" ? action.action : "";
  if (!isGuardedHumanAction(actionType)) {
    return undefined;
  }

  if (actionType === "buy_coins" || actionType === "claim_refill") {
    const privGuards = asRecord(
      getSnapshotPrivateStateRecord(snapshot, selfPlayerId)?.actionGuards
    );
    if (!privGuards) return undefined;
    if (actionType === "buy_coins") {
      const itemId = typeof action.itemId === "string" ? action.itemId.trim() : "";
      if (!itemId) return undefined;
      const buyMap = asRecord(privGuards.buyCoins);
      return pickValidGuardToken(buyMap?.[itemId]);
    }
    return pickValidGuardToken(privGuards.claimRefill);
  }

  const tableId =
    typeof action.tableId === "string" && action.tableId.trim()
      ? action.tableId.trim()
      : "table_1";
  const tableObj = getSnapshotTableObject(snapshot, tableId);
  const guards = getTableActionGuardsRecord(tableObj);
  if (!tableObj || !guards) return undefined;

  if (actionType === "join_seat") {
    const seatIdx =
      typeof action.seatIndex === "number" ? Math.trunc(action.seatIndex) : -1;
    if (!Number.isSafeInteger(seatIdx) || seatIdx < 0) return undefined;
    const joinMap = asRecord(guards.joinSeat);
    return pickValidGuardToken(joinMap?.[String(seatIdx)]);
  }

  if (actionType === "leave_seat") {
    const rawIndices: number[] | null =
      Array.isArray(action.seatIndices) && action.seatIndices.length > 0
        ? Array.from(
            new Set(
              action.seatIndices
                .map((v) => Math.trunc(Number(v)))
                .filter((idx) => Number.isSafeInteger(idx) && idx >= 0)
            )
          )
        : typeof action.seatIndex === "number" && Number.isSafeInteger(Math.trunc(action.seatIndex))
        ? [Math.trunc(action.seatIndex)]
        : null;

    if (!rawIndices) {
      if (!selfPlayerId) return undefined;
      const allMap = asRecord(guards.leaveSeatAll);
      return pickValidGuardToken(allMap?.[selfPlayerId]);
    }

    const leaveMap = asRecord(guards.leaveSeat);
    if (!leaveMap) return undefined;
    const tokens: string[] = [];
    for (const idx of rawIndices) {
      const token = pickValidGuardToken(leaveMap[String(idx)]);
      if (!token) return undefined;
      tokens.push(token);
    }
    const combined = tokens.length === 1 ? tokens[0] : tokens.join(".");
    return isValidPlatformActionGuard(combined) ? combined : undefined;
  }

  if (TURN_GUARDED_ACTION_SET.has(actionType)) {
    const seatIdx =
      typeof action.seatIndex === "number" ? Math.trunc(action.seatIndex) : -1;
    if (!Number.isSafeInteger(seatIdx) || seatIdx < 0) return undefined;
    const turnMap = asRecord(guards.turn);
    return pickValidGuardToken(turnMap?.[String(seatIdx)]);
  }

  const rawIndices: number[] = Array.isArray(action.seatIndices)
    ? action.seatIndices.map((v) => Math.trunc(Number(v)))
    : [];
  const seatIndices = Array.from(
    new Set(rawIndices.filter((idx) => Number.isSafeInteger(idx) && idx >= 0))
  );
  if (seatIndices.length === 0) return undefined;

  const placeMap = asRecord(guards.placeBets) ?? {};
  const openToken = pickValidGuardToken(guards.placeBetsOpen);
  const seats = Array.isArray(tableObj.seats)
    ? (tableObj.seats as Array<Record<string, unknown>>)
    : [];

  const tokens: string[] = [];
  for (const seatIdx of seatIndices) {
    const seat = seats[seatIdx];
    if (seat && (seat.isSplitHand === true || seat.isReady === true)) {
      return undefined;
    }
    const seatedToken = pickValidGuardToken(placeMap[String(seatIdx)]);
    if (seatedToken) {
      if (selfPlayerId && seat && seat.playerId && seat.playerId !== selfPlayerId) {
        return undefined;
      }
      tokens.push(seatedToken);
    } else if ((!seat || seat.playerId === null) && openToken) {
      tokens.push(openToken);
    } else {
      return undefined;
    }
  }

  const combined = tokens.length === 1 ? tokens[0] : tokens.join(".");
  return isValidPlatformActionGuard(combined) ? combined : undefined;
}

/**
 * Always attaches a fresh snapshot-derived `actionGuard` for guarded human actions
 * so `data.actionGuard` is synchronized to the exact same `RoomSnapshot` tick used
 * by `RoomClient.sendAction()`. Preserves existing payload fields such as `requestId`.
 */
export function attachActionGuardFromSnapshot(
  action: Record<string, JsonValue>,
  snapshot: RoomSnapshot | undefined,
  selfPlayerId?: string
): Record<string, JsonValue> {
  const actionType = typeof action.action === "string" ? action.action : "";
  if (!isGuardedHumanAction(actionType)) {
    return action;
  }
  const cleanBase: Record<string, JsonValue> = { ...action };
  delete cleanBase.actionGuard;
  const guard = extractActionGuardFromSnapshot(snapshot, cleanBase, selfPlayerId);
  return guard ? { ...cleanBase, actionGuard: guard } : cleanBase;
}
