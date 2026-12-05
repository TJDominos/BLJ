import {
  RoomClientError,
  type JsonValue,
  type RoomSnapshot,
} from "@randseed/game-sdk";

export {
  formatActionRejectionCode,
  formatRoomErrorMessage,
} from "./actionErrorMessages";

export interface IndeterminateActionRecord {
  actionId: string;
  intentKey: string;
  matchId: string;
  dispatchedTick: number;
  createdAtMs: number;
}

export const INDETERMINATE_ACTION_GUARD_MS = 60_000;
export const INDETERMINATE_TICK_ADVANCE_CLEAR_MS = 2_500;
export const MAX_ROOM_CONFLICT_RETRIES = 6;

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

export function generateAuthoritativeActionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `act_${crypto.randomUUID().replace(/-/g, "")}`;
    }
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `act_${hex}`;
    }
  } catch {
    // Fallback below
  }
  return `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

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

export function isPreCommitRoomConflictError(err: unknown): boolean {
  return (
    err instanceof RoomClientError &&
    (err.code === "ROOM_CONFLICT" || err.status === 409)
  );
}

function getSnapshotStateRecord(snapshot?: RoomSnapshot): Record<string, unknown> | null {
  return snapshot?.state && typeof snapshot.state === "object" && !Array.isArray(snapshot.state)
    ? (snapshot.state as Record<string, unknown>)
    : null;
}

function getSnapshotTableObject(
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
      settledActionReceiptsById.has(pending.actionId) ||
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

export type PostConflictDisposition =
  | { kind: "already_satisfied" }
  | { kind: "retry"; nextAction: Record<string, JsonValue> }
  | { kind: "abort" };

export function evaluatePostConflictActionDisposition(
  action: Record<string, JsonValue>,
  beforeSnap: RoomSnapshot | undefined,
  afterSnap: RoomSnapshot | undefined,
  selfPlayerId: string
): PostConflictDisposition {
  if (!afterSnap || isSnapshotGameOver(afterSnap)) {
    return { kind: "abort" };
  }

  const actionType = typeof action.action === "string" ? action.action : "";
  const tableId = typeof action.tableId === "string" && action.tableId ? action.tableId : "table_1";

  if (
    actionType === "create_table" ||
    actionType === "verify_table_code" ||
    actionType === "update_table_settings" ||
    actionType === "deposit_liquidity" ||
    actionType === "withdraw_liquidity" ||
    actionType === "pause_table" ||
    actionType === "resume_table" ||
    actionType === "close_table" ||
    actionType === "claim_refill" ||
    actionType === "buy_coins" ||
    actionType === "sync_profile" ||
    actionType === "refresh_owner_report" ||
    actionType === "record_visit"
  ) {
    return { kind: "retry", nextAction: action };
  }

  const matchChanged = Boolean(beforeSnap && afterSnap.matchId !== beforeSnap.matchId);
  if (matchChanged && actionType !== "join_seat") {
    return { kind: "abort" };
  }

  const beforeTable = matchChanged ? null : getSnapshotTableObject(beforeSnap, tableId);
  const afterTable = getSnapshotTableObject(afterSnap, tableId);
  if (!afterTable) return { kind: "abort" };

  const afterTableStatus = typeof afterTable.status === "string" ? afterTable.status : "open";
  if (afterTableStatus === "closed" || afterTableStatus === "paused") {
    return { kind: "abort" };
  }

  const beforeRounds =
    typeof beforeTable?.roundsPlayed === "number" ? beforeTable.roundsPlayed : undefined;
  const afterRounds =
    typeof afterTable.roundsPlayed === "number" ? afterTable.roundsPlayed : undefined;
  const afterPhase = typeof afterTable.phase === "string" ? afterTable.phase : "";
  const afterSeats = Array.isArray(afterTable.seats)
    ? (afterTable.seats as Array<Record<string, unknown>>)
    : [];
  const afterMaxSeats =
    typeof afterTable.maxSeats === "number" && afterTable.maxSeats > 0
      ? afterTable.maxSeats
      : afterSeats.length || 7;

  if (
    actionType === "hit" ||
    actionType === "stand" ||
    actionType === "double_down" ||
    actionType === "split" ||
    actionType === "buy_insurance"
  ) {
    const seatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (seatIdx < 0 || afterPhase !== "playing") return { kind: "abort" };
    if (beforeRounds !== undefined && afterRounds !== beforeRounds) return { kind: "abort" };
    if (afterTable.currentTurnSeatIndex !== seatIdx) return { kind: "abort" };
    const beforeSeats = Array.isArray(beforeTable?.seats)
      ? (beforeTable!.seats as Array<Record<string, unknown>>)
      : null;
    if (beforeSeats && beforeSeats.length !== afterSeats.length) return { kind: "abort" };
    const afterSeat = afterSeats[seatIdx];
    if (!afterSeat) return { kind: "abort" };
    if (selfPlayerId && afterSeat.playerId !== selfPlayerId) return { kind: "abort" };
    const afterHand =
      afterSeat.hand && typeof afterSeat.hand === "object" && !Array.isArray(afterSeat.hand)
        ? (afterSeat.hand as Record<string, unknown>)
        : null;
    if (!afterHand || afterHand.status !== "playing") return { kind: "abort" };
    if (beforeSeats && getSeatHandSignature(beforeSeats[seatIdx]) !== getSeatHandSignature(afterSeat)) {
      return { kind: "abort" };
    }
    return { kind: "retry", nextAction: action };
  }

  if (actionType === "place_bet" || actionType === "place_bets") {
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

    if (
      afterPhase === "playing" &&
      (beforeRounds === undefined || afterRounds === beforeRounds) &&
      selfPlayerId &&
      afterSeats.some((s) => s?.playerId === selfPlayerId && Boolean(s?.hand))
    ) {
      return { kind: "already_satisfied" };
    }
    if (afterPhase !== "betting" && afterPhase !== "settled") return { kind: "abort" };
    if (beforeRounds !== undefined && afterRounds !== beforeRounds) return { kind: "abort" };

    let allAlreadyReadyWithSameBet = selfPlayerId.length > 0;
    const requestedAmt = Number(action.amount) || 0;
    for (const sIdx of mappedIndices) {
      if (afterSeats.length === 0) {
        if (sIdx < 0 || sIdx >= afterMaxSeats) return { kind: "abort" };
        allAlreadyReadyWithSameBet = false;
        continue;
      }
      const seat = afterSeats[sIdx];
      if (!seat) return { kind: "abort" };
      const ownerId = typeof seat.playerId === "string" ? seat.playerId : "";
      if (ownerId && selfPlayerId && ownerId !== selfPlayerId) return { kind: "abort" };
      const handObj =
        seat.hand && typeof seat.hand === "object" && !Array.isArray(seat.hand)
          ? (seat.hand as Record<string, unknown>)
          : null;
      const isReadySame =
        ownerId === selfPlayerId &&
        seat.isReady === true &&
        typeof handObj?.bet === "number" &&
        handObj.bet === requestedAmt;
      if (!isReadySame) allAlreadyReadyWithSameBet = false;
    }

    if (allAlreadyReadyWithSameBet) return { kind: "already_satisfied" };

    const indicesChanged =
      mappedIndices.length === rawIndices.length &&
      mappedIndices.some((v, idx) => v !== rawIndices[idx]);
    const nextAction: Record<string, JsonValue> = indicesChanged
      ? actionType === "place_bets"
        ? { ...action, seatIndices: mappedIndices }
        : {
            ...action,
            seatIndex: mappedIndices[0],
            ...(Array.isArray(action.seatIndices) ? { seatIndices: mappedIndices } : {}),
          }
      : action;
    return { kind: "retry", nextAction };
  }

  if (actionType === "start_game") {
    if (afterPhase === "playing") return { kind: "already_satisfied" };
    if (
      (afterPhase === "betting" || afterPhase === "settled") &&
      (beforeRounds === undefined || afterRounds === beforeRounds)
    ) {
      return { kind: "retry", nextAction: action };
    }
    return { kind: "abort" };
  }

  if (actionType === "ready_next") {
    if (afterPhase === "betting" || afterPhase === "playing") return { kind: "already_satisfied" };
    if (afterPhase === "settled") return { kind: "retry", nextAction: action };
    return { kind: "abort" };
  }

  if (actionType === "join_seat") {
    const rawSeatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (rawSeatIdx < 0) return { kind: "abort" };
    const mappedSeatIdx = mapSettledSeatIndexIfCollapsed(beforeTable, afterTable, rawSeatIdx);
    const afterMode = typeof afterTable.mode === "string" ? afterTable.mode : "regular";
    const canJoinInPhase =
      afterPhase === "betting" ||
      afterPhase === "settled" ||
      (afterMode !== "tournament" && (afterPhase === "playing" || afterPhase === "dealer_turn"));
    if (!canJoinInPhase) return { kind: "abort" };
    if (afterSeats.length === 0) {
      return mappedSeatIdx >= 0 && mappedSeatIdx < afterMaxSeats
        ? {
            kind: "retry",
            nextAction:
              mappedSeatIdx !== rawSeatIdx ? { ...action, seatIndex: mappedSeatIdx } : action,
          }
        : { kind: "abort" };
    }
    const seat = afterSeats[mappedSeatIdx];
    if (!seat || seat.isSplitHand === true) return { kind: "abort" };
    if (selfPlayerId && seat.playerId === selfPlayerId) return { kind: "already_satisfied" };
    if (!seat.playerId) {
      return {
        kind: "retry",
        nextAction:
          mappedSeatIdx !== rawSeatIdx ? { ...action, seatIndex: mappedSeatIdx } : action,
      };
    }
    return { kind: "abort" };
  }

  if (
    actionType === "leave_seat" ||
    actionType === "table_buy_in" ||
    actionType === "unlock_table_balance"
  ) {
    if (afterPhase === "betting" || afterPhase === "settled") {
      return { kind: "retry", nextAction: action };
    }
    return { kind: "abort" };
  }

  return { kind: "abort" };
}
