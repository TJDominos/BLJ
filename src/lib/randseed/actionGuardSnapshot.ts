import type { JsonValue, RoomSnapshot } from "@randseed/game-sdk";

export function getSnapshotStateRecord(
  snapshot?: RoomSnapshot
): Record<string, unknown> | null {
  return snapshot?.state &&
    typeof snapshot.state === "object" &&
    !Array.isArray(snapshot.state)
    ? (snapshot.state as Record<string, unknown>)
    : null;
}

export function getSnapshotTableObject(
  snapshot: RoomSnapshot | undefined,
  tableId: string
): Record<string, unknown> | null {
  const stateRec = getSnapshotStateRecord(snapshot);
  if (!stateRec) return null;
  if (!tableId || tableId === "table_1") return stateRec;
  const customTables = stateRec.customTables;
  if (customTables && typeof customTables === "object" && !Array.isArray(customTables)) {
    const sub = (customTables as Record<string, unknown>)[tableId];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      return sub as Record<string, unknown>;
    }
  }
  return null;
}

function getTableActionGuardsRecord(
  tableObj: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!tableObj) return null;
  const raw = tableObj.actionGuards;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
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

/**
 * Extracts the snapshot-provided `actionGuard` precondition token for a guarded
 * human action (`join_seat` or `place_bets`) from `room.snapshot`.
 */
export function extractActionGuardFromSnapshot(
  snapshot: RoomSnapshot | undefined,
  action: Record<string, JsonValue>,
  selfPlayerId?: string
): string | undefined {
  if (!snapshot) return undefined;
  const actionType = typeof action.action === "string" ? action.action : "";
  if (actionType !== "join_seat" && actionType !== "place_bets") {
    return undefined;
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
    const joinMap = guards.joinSeat;
    if (!joinMap || typeof joinMap !== "object" || Array.isArray(joinMap)) {
      return undefined;
    }
    const token = (joinMap as Record<string, unknown>)[String(seatIdx)];
    const trimmed = typeof token === "string" ? token.trim() : "";
    return isValidPlatformActionGuard(trimmed) ? trimmed : undefined;
  }

  const rawIndices: number[] = Array.isArray(action.seatIndices)
    ? action.seatIndices.map((v) => Math.trunc(Number(v)))
    : [];
  const seatIndices = Array.from(
    new Set(rawIndices.filter((idx) => Number.isSafeInteger(idx) && idx >= 0))
  );
  if (seatIndices.length === 0) return undefined;

  const placeMap =
    guards.placeBets &&
    typeof guards.placeBets === "object" &&
    !Array.isArray(guards.placeBets)
      ? (guards.placeBets as Record<string, unknown>)
      : {};
  const openTokenRaw =
    typeof guards.placeBetsOpen === "string" ? guards.placeBetsOpen.trim() : "";
  const openToken = isValidPlatformActionGuard(openTokenRaw) ? openTokenRaw : undefined;
  const seats = Array.isArray(tableObj.seats)
    ? (tableObj.seats as Array<Record<string, unknown>>)
    : [];

  const tokens: string[] = [];
  for (const seatIdx of seatIndices) {
    const seat = seats[seatIdx];
    if (seat && (seat.isSplitHand === true || seat.isReady === true)) {
      return undefined;
    }
    const seatedToken = placeMap[String(seatIdx)];
    const trimmedSeated = typeof seatedToken === "string" ? seatedToken.trim() : "";
    if (isValidPlatformActionGuard(trimmedSeated)) {
      if (selfPlayerId && seat && seat.playerId && seat.playerId !== selfPlayerId) {
        return undefined;
      }
      tokens.push(trimmedSeated);
    } else if ((!seat || seat.playerId === null) && openToken) {
      tokens.push(openToken);
    } else {
      return undefined;
    }
  }

  const combined = tokens.length === 1 ? tokens[0] : tokens.join(".");
  return isValidPlatformActionGuard(combined) ? combined : undefined;
}

export function attachActionGuardFromSnapshot(
  action: Record<string, JsonValue>,
  snapshot: RoomSnapshot | undefined,
  selfPlayerId?: string
): Record<string, JsonValue> {
  const actionType = typeof action.action === "string" ? action.action : "";
  if (actionType !== "join_seat" && actionType !== "place_bets") {
    return action;
  }
  if (isValidPlatformActionGuard(action.actionGuard)) {
    return action;
  }
  const guard = extractActionGuardFromSnapshot(snapshot, action, selfPlayerId);
  return guard ? { ...action, actionGuard: guard } : action;
}

