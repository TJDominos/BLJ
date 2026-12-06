import {
  RoomClientError,
  type JsonValue,
  type RoomSnapshot,
} from "@randseed/game-sdk";
import {
  extractActionGuardFromSnapshot,
  getSnapshotStateRecord,
  getSnapshotTableObject,
  snapshotHasTableActionGuards,
} from "./actionGuardSnapshot";

export {
  formatActionRejectionCode,
  formatRoomErrorMessage,
} from "./actionErrorMessages";

export interface IndeterminateActionRecord {
  actionId?: string;
  intentKey: string;
  matchId: string;
  dispatchedTick: number;
  createdAtMs: number;
}

export const INDETERMINATE_ACTION_GUARD_MS = 60_000;
export const INDETERMINATE_TICK_ADVANCE_CLEAR_MS = 2_500;
export const MAX_ROOM_CONFLICT_RETRIES = 1;

export interface SettledActionReceiptMeta {
  status: "applied" | "rejected";
  code?: string;
  userMessage?: string;
  purchaseStatus?: string;
  requestId?: string;
  retryable?: boolean;
  coinsAdded?: number;
  observedAtMs: number;
}

export const indeterminateActionsByKey = new Map<string, IndeterminateActionRecord>();
export const settledActionReceiptsById = new Map<string, SettledActionReceiptMeta>();

export function isSnapshotGameOver(snapshot?: RoomSnapshot): boolean {
  const res = snapshot?.gameResult;
  return Boolean(
    res &&
      typeof res === "object" &&
      !Array.isArray(res) &&
      (res as Record<string, JsonValue>).over === true
  );
}

export function isIndeterminateActionError(err: unknown): boolean {
  if (err instanceof RoomClientError) {
    return (
      err.code === "ACTION_RECEIPT_TIMEOUT" ||
      err.code === "ROOM_TIMEOUT" ||
      err.code === "ROOM_NETWORK_ERROR"
    );
  }
  return false;
}

/**
 * Explicit pre-queue rejection marker from RandSeed RoomClient:
 * HTTP 409 ROOM_CONFLICT with `error.inputConflict === "stale_tick"`.
 * Unmarked 409 errors MUST NOT be treated as "not executed" or retried.
 */
export function isStaleTickRoomConflictError(err: unknown): boolean {
  if (!(err instanceof RoomClientError)) return false;
  return (
    err.status === 409 &&
    err.code === "ROOM_CONFLICT" &&
    err.inputConflict === "stale_tick"
  );
}

export function isUnmarkedRoomConflictError(err: unknown): boolean {
  if (!(err instanceof RoomClientError)) return false;
  return (err.status === 409 || err.code === "ROOM_CONFLICT") && !isStaleTickRoomConflictError(err);
}

function getSeatHandSignature(seatObj: Record<string, unknown> | undefined): string {
  const handObj =
    seatObj?.hand && typeof seatObj.hand === "object" && !Array.isArray(seatObj.hand)
      ? (seatObj.hand as Record<string, unknown>)
      : undefined;
  if (!handObj) return "empty";
  const cards = Array.isArray(handObj.cards)
    ? (handObj.cards as Array<Record<string, unknown>>)
        .map((c) => `${String(c?.value ?? "")}${String(c?.suit ?? "")}`)
        .join(",")
    : "";
  const status = typeof handObj.status === "string" ? handObj.status : "";
  const insBet = typeof handObj.insuranceBet === "number" ? handObj.insuranceBet : 0;
  return `${cards}:${status}:${insBet}`;
}

function mapSettledSeatIndexIfCollapsed(
  beforeTable: Record<string, unknown> | null,
  afterTable: Record<string, unknown> | null,
  rawIndex: number
): number {
  if (
    !beforeTable ||
    !afterTable ||
    beforeTable.phase === "betting" ||
    afterTable.phase !== "betting" ||
    !Array.isArray(beforeTable.seats)
  ) {
    return rawIndex;
  }
  const beforeSeats = beforeTable.seats as Array<Record<string, unknown>>;
  if (!beforeSeats.some((s) => s?.isSplitHand === true)) {
    return rawIndex;
  }
  const clamped = Math.max(0, Math.min(rawIndex, beforeSeats.length - 1));
  let mapped = 0;
  for (let i = 0; i < clamped; i++) {
    if (!beforeSeats[i]?.isSplitHand) mapped++;
  }
  return mapped;
}

export function buildActionIntentKey(
  action: Record<string, JsonValue>,
  snapshot?: RoomSnapshot
): string {
  const matchId = snapshot?.matchId ?? "";
  const actionType = typeof action.action === "string" ? action.action : "unknown";
  const tableId = typeof action.tableId === "string" && action.tableId ? action.tableId : "table_1";

  let roundsPlayed = 0;
  let phase = "";
  let seatCardCount = 0;
  let seatHandSig = "empty";
  const tableObj = getSnapshotTableObject(snapshot, tableId);
  if (tableObj) {
    if (typeof tableObj.roundsPlayed === "number") roundsPlayed = tableObj.roundsPlayed;
    if (typeof tableObj.phase === "string") phase = tableObj.phase;
    const seatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (seatIdx >= 0 && Array.isArray(tableObj.seats)) {
      const seatObj = tableObj.seats[seatIdx] as Record<string, unknown> | undefined;
      seatHandSig = getSeatHandSignature(seatObj);
      const handObj = seatObj?.hand as Record<string, unknown> | undefined;
      if (Array.isArray(handObj?.cards)) seatCardCount = handObj.cards.length;
    }
  }

  switch (actionType) {
    case "place_bet":
    case "place_bets": {
      const seatsPart = Array.isArray(action.seatIndices)
        ? action.seatIndices.join(",")
        : String(action.seatIndex ?? "");
      return `${matchId}:${tableId}:r${roundsPlayed}:${phase}:${actionType}:${seatsPart}:${action.amount ?? ""}`;
    }
    case "hit":
    case "stand":
    case "double_down":
    case "split":
    case "buy_insurance":
      return `${matchId}:${tableId}:r${roundsPlayed}:${actionType}:s${action.seatIndex ?? ""}:c${seatCardCount}:${seatHandSig}`;
    case "buy_coins":
      return `${matchId}:buy_coins:${action.requestId ?? action.usdAmount ?? ""}`;
    case "claim_refill":
      return `${matchId}:claim_refill:${action.claimDay ?? ""}`;
    case "create_table":
      return `${matchId}:create_table:${action.tableId ?? ""}`;
    default:
      return `${matchId}:${tableId}:r${roundsPlayed}:${actionType}:${JSON.stringify(action)}`;
  }
}

export function recordObservedActionReceiptsFromSnapshot(snapshot?: RoomSnapshot): void {
  if (!snapshot) return;
  const now = Date.now();
  const receipts = snapshot.actionReceipts;
  if (Array.isArray(receipts)) {
    for (const receipt of receipts) {
      if (!receipt || typeof receipt.actionId !== "string") continue;
      if (receipt.status === "applied" || receipt.status === "rejected") {
        const prev = settledActionReceiptsById.get(receipt.actionId);
        settledActionReceiptsById.set(receipt.actionId, {
          ...prev,
          status: receipt.status,
          ...(receipt.code ? { code: receipt.code } : {}),
          observedAtMs: now,
        });
      }
    }
  }

  const stateRec = getSnapshotStateRecord(snapshot);
  const selfRec =
    stateRec?.self && typeof stateRec.self === "object" && !Array.isArray(stateRec.self)
      ? (stateRec.self as Record<string, unknown>)
      : null;
  const privRec =
    selfRec?.privateState &&
    typeof selfRec.privateState === "object" &&
    !Array.isArray(selfRec.privateState)
      ? (selfRec.privateState as Record<string, unknown>)
      : null;
  if (Array.isArray(privRec?.recentActionOutcomes)) {
    for (const item of privRec.recentActionOutcomes) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as any).reqId === "string" &&
        ((item as any).status === "applied" || (item as any).status === "rejected")
      ) {
        const rec = item as Record<string, unknown>;
        settledActionReceiptsById.set(String(rec.reqId), {
          status: rec.status as "applied" | "rejected",
          ...(rec.code ? { code: String(rec.code) } : {}),
          ...(typeof rec.userMessage === "string" ? { userMessage: rec.userMessage } : {}),
          ...(typeof rec.purchaseStatus === "string" ? { purchaseStatus: rec.purchaseStatus } : {}),
          ...(typeof rec.requestId === "string" ? { requestId: rec.requestId } : {}),
          ...(typeof rec.retryable === "boolean" ? { retryable: rec.retryable } : {}),
          ...(typeof rec.coinsAdded === "number" ? { coinsAdded: rec.coinsAdded } : {}),
          observedAtMs: now,
        });
      }
    }
  }

  for (const [key, pending] of Array.from(indeterminateActionsByKey.entries())) {
    const tickConfirmedPastDispatch =
      typeof snapshot.tick === "number" &&
      snapshot.tick >= pending.dispatchedTick + 2 &&
      now - pending.createdAtMs >= INDETERMINATE_TICK_ADVANCE_CLEAR_MS;
    if (
      pending.matchId !== snapshot.matchId ||
      (pending.actionId && settledActionReceiptsById.has(pending.actionId)) ||
      tickConfirmedPastDispatch ||
      now - pending.createdAtMs > INDETERMINATE_ACTION_GUARD_MS
    ) {
      indeterminateActionsByKey.delete(key);
    }
  }

  if (settledActionReceiptsById.size > 64) {
    const entries = Array.from(settledActionReceiptsById.entries()).sort(
      (a, b) => a[1].observedAtMs - b[1].observedAtMs
    );
    for (let i = 0; i < entries.length - 48; i++) {
      settledActionReceiptsById.delete(entries[i][0]);
    }
  }
}

/**
 * Checks whether the authoritative snapshot ALREADY satisfies a seat intent
 * (e.g. player is already seated at the target seat), so the client avoids
 * submitting a redundant action.
 */
export function isActionAlreadySatisfiedInSnapshot(
  action: Record<string, JsonValue>,
  snapshot: RoomSnapshot | undefined,
  selfPlayerId: string
): boolean {
  if (!snapshot || !selfPlayerId) return false;
  const actionType = typeof action.action === "string" ? action.action : "";
  const tableId = typeof action.tableId === "string" && action.tableId ? action.tableId : "table_1";
  const tableObj = getSnapshotTableObject(snapshot, tableId);
  if (!tableObj) return false;
  const seats = Array.isArray(tableObj.seats)
    ? (tableObj.seats as Array<Record<string, unknown>>)
    : [];

  if (actionType === "join_seat") {
    const seatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (seatIdx < 0 || seatIdx >= seats.length) return false;
    const seat = seats[seatIdx];
    return Boolean(seat && seat.isSplitHand !== true && seat.playerId === selfPlayerId);
  }

  if (actionType === "leave_seat") {
    if (Array.isArray(action.seatIndices) && action.seatIndices.length > 0) {
      return action.seatIndices.every((rawIdx) => {
        const idx = Number(rawIdx);
        return !Number.isSafeInteger(idx) || idx < 0 || seats[idx]?.playerId !== selfPlayerId;
      });
    }
    if (typeof action.seatIndex === "number" && Number.isSafeInteger(action.seatIndex)) {
      return seats[action.seatIndex]?.playerId !== selfPlayerId;
    }
    return !seats.some((s) => s?.playerId === selfPlayerId);
  }

  return false;
}

export type PostConflictDisposition =
  | { kind: "already_satisfied" }
  | { kind: "retry"; nextAction: Record<string, JsonValue> }
  | { kind: "abort" };

export interface StaleTickRetryContext {
  dispatchedRoomId: string;
  currentRoomId: string;
  dispatchedMatchId: string;
  dispatchedMatchSeq: number;
  dispatchedTick: number;
  dispatchedPlayerId: string;
  currentPlayerId: string;
}

/**
 * Evaluates whether an explicit `409 ROOM_CONFLICT` (`error.inputConflict === "stale_tick"`)
 * may be retried once using the refreshed `room.snapshot`.
 *
 * Preconditions enforced here:
 * - Same room, same match (`matchId` + `matchSeq`), same player
 * - Snapshot tick has strictly advanced (`afterSnap.tick > dispatchedTick`)
 * - Match is not over and target table still exists
 * - For `join_seat`: already seated at target -> `already_satisfied`; target seat still open -> `retry`
 * - Phase/game-rule legality is left to the authoritative game server rather than duplicated here.
 */
export function evaluateStaleTickRetryDisposition(
  action: Record<string, JsonValue>,
  beforeSnap: RoomSnapshot | undefined,
  afterSnap: RoomSnapshot | undefined,
  ctx: StaleTickRetryContext
): PostConflictDisposition {
  if (!afterSnap || isSnapshotGameOver(afterSnap)) {
    return { kind: "abort" };
  }
  if (
    !ctx.dispatchedRoomId ||
    ctx.currentRoomId !== ctx.dispatchedRoomId ||
    !ctx.dispatchedPlayerId ||
    ctx.currentPlayerId !== ctx.dispatchedPlayerId ||
    afterSnap.matchId !== ctx.dispatchedMatchId ||
    afterSnap.matchSeq !== ctx.dispatchedMatchSeq
  ) {
    return { kind: "abort" };
  }

  const selfPlayerId = ctx.currentPlayerId;
  const actionType = typeof action.action === "string" ? action.action : "";
  const tableId = typeof action.tableId === "string" && action.tableId ? action.tableId : "table_1";

  const beforeTable = getSnapshotTableObject(beforeSnap, tableId);
  const afterTable = getSnapshotTableObject(afterSnap, tableId);

  if (actionType === "join_seat") {
    const rawSeatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (rawSeatIdx < 0 || !afterTable) return { kind: "abort" };
    const mappedSeatIdx = mapSettledSeatIndexIfCollapsed(beforeTable, afterTable, rawSeatIdx);
    const afterSeats = Array.isArray(afterTable.seats)
      ? (afterTable.seats as Array<Record<string, unknown>>)
      : [];
    const afterMaxSeats =
      typeof afterTable.maxSeats === "number" && afterTable.maxSeats > 0
        ? afterTable.maxSeats
        : afterSeats.length || 7;
    if (afterSeats.length > 0) {
      const seat = afterSeats[mappedSeatIdx];
      if (!seat || seat.isSplitHand === true) return { kind: "abort" };
      if (seat.playerId === selfPlayerId) return { kind: "already_satisfied" };
      if (seat.playerId) return { kind: "abort" };
    } else if (mappedSeatIdx < 0 || mappedSeatIdx >= afterMaxSeats) {
      return { kind: "abort" };
    }
    if (afterSnap.tick <= ctx.dispatchedTick) {
      return { kind: "abort" };
    }
    const candidateAction: Record<string, JsonValue> =
      mappedSeatIdx !== rawSeatIdx ? { ...action, seatIndex: mappedSeatIdx } : action;
    if (snapshotHasTableActionGuards(afterSnap, tableId)) {
      const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateAction, selfPlayerId);
      if (!freshGuard) return { kind: "abort" };
      return { kind: "retry", nextAction: { ...candidateAction, actionGuard: freshGuard } };
    }
    return { kind: "retry", nextAction: candidateAction };
  }

  if (actionType === "leave_seat") {
    if (isActionAlreadySatisfiedInSnapshot(action, afterSnap, selfPlayerId)) {
      return { kind: "already_satisfied" };
    }
    if (afterSnap.tick <= ctx.dispatchedTick || !afterTable) {
      return { kind: "abort" };
    }
    return { kind: "retry", nextAction: action };
  }

  // All remaining actions also require tick advancement before retrying once.
  if (afterSnap.tick <= ctx.dispatchedTick) {
    return { kind: "abort" };
  }

  if (
    actionType === "hit" ||
    actionType === "stand" ||
    actionType === "double_down" ||
    actionType === "split" ||
    actionType === "buy_insurance"
  ) {
    if (!afterTable) return { kind: "abort" };
    const seatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    const beforeSeats = Array.isArray(beforeTable?.seats)
      ? (beforeTable!.seats as Array<Record<string, unknown>>)
      : null;
    const afterSeats = Array.isArray(afterTable.seats)
      ? (afterTable.seats as Array<Record<string, unknown>>)
      : [];
    if (seatIdx < 0 || seatIdx >= afterSeats.length) return { kind: "abort" };
    if (beforeSeats && beforeSeats.length !== afterSeats.length) return { kind: "abort" };
    const afterSeat = afterSeats[seatIdx];
    if (!afterSeat || afterSeat.playerId !== selfPlayerId) return { kind: "abort" };
    if (beforeSeats && getSeatHandSignature(beforeSeats[seatIdx]) !== getSeatHandSignature(afterSeat)) {
      return { kind: "abort" };
    }
    return { kind: "retry", nextAction: action };
  }

  if (actionType === "place_bet" || actionType === "place_bets") {
    if (!afterTable) return { kind: "abort" };
    const rawIndices: number[] = Array.isArray(action.seatIndices)
      ? action.seatIndices
          .map((v) => Number(v))
          .filter((v) => Number.isSafeInteger(v) && v >= 0)
      : typeof action.seatIndex === "number" && Number.isSafeInteger(action.seatIndex)
      ? [action.seatIndex]
      : [];
    if (rawIndices.length === 0) return { kind: "abort" };
    const mappedIndices = rawIndices.map((idx) =>
      mapSettledSeatIndexIfCollapsed(beforeTable, afterTable, idx)
    );
    const afterSeats = Array.isArray(afterTable.seats)
      ? (afterTable.seats as Array<Record<string, unknown>>)
      : [];
    if (
      beforeTable &&
      ((typeof beforeTable.roundsPlayed === "number" &&
        beforeTable.roundsPlayed !== afterTable.roundsPlayed) ||
        (typeof beforeTable.phase === "string" && beforeTable.phase !== afterTable.phase) ||
        (Array.isArray(beforeTable.seats) && beforeTable.seats.length !== afterSeats.length))
    ) {
      return { kind: "abort" };
    }

    const requestedAmt = Number(action.amount) || 0;
    const allAlreadyReadySame =
      afterTable.phase === "betting" &&
      afterSeats.length > 0 &&
      mappedIndices.every((sIdx) => {
        const s = afterSeats[sIdx];
        const handObj =
          s?.hand && typeof s.hand === "object" && !Array.isArray(s.hand)
            ? (s.hand as Record<string, unknown>)
            : null;
        return (
          s?.playerId === selfPlayerId &&
          s?.isReady === true &&
          typeof handObj?.bet === "number" &&
          handObj.bet === requestedAmt
        );
      });
    if (allAlreadyReadySame) return { kind: "already_satisfied" };

    const indicesChanged =
      mappedIndices.length === rawIndices.length &&
      mappedIndices.some((v, idx) => v !== rawIndices[idx]);
    const candidateAction: Record<string, JsonValue> = indicesChanged
      ? actionType === "place_bets"
        ? { ...action, seatIndices: mappedIndices }
        : {
            ...action,
            seatIndex: mappedIndices[0],
            ...(Array.isArray(action.seatIndices) ? { seatIndices: mappedIndices } : {}),
          }
      : action;
    if (snapshotHasTableActionGuards(afterSnap, tableId)) {
      const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateAction, selfPlayerId);
      if (!freshGuard) return { kind: "abort" };
      return { kind: "retry", nextAction: { ...candidateAction, actionGuard: freshGuard } };
    }
    return { kind: "retry", nextAction: candidateAction };
  }

  if (actionType === "start_game" && afterTable?.phase === "playing") {
    return { kind: "already_satisfied" };
  }
  if (actionType === "ready_next" && (afterTable?.phase === "betting" || afterTable?.phase === "playing")) {
    return { kind: "already_satisfied" };
  }

  return { kind: "retry", nextAction: action };
}
