import {
  RoomClientError,
  type JsonValue,
  type RoomSnapshot,
} from "@randseed/game-sdk";
import {
  getSnapshotStateRecord,
  getSnapshotTableObject,
} from "./actionGuardSnapshot";

export {
  formatActionRejectionCode,
  formatRoomErrorMessage,
} from "./actionErrorMessages";

export {
  evaluateStaleTickRetryDisposition,
  isActionAlreadySatisfiedInSnapshot,
  isSnapshotGameOver,
  type PostConflictDisposition,
  type StaleTickRetryContext,
} from "./staleTickRetryPolicy";

export interface IndeterminateActionRecord {
  actionId?: string;
  intentKey: string;
  matchId: string;
  dispatchedTick: number;
  createdAtMs: number;
}

export const INDETERMINATE_ACTION_GUARD_MS = 60_000;
export const INDETERMINATE_TICK_ADVANCE_CLEAR_MS = 2_500;
export const MAX_ROOM_CONFLICT_RETRIES = 2;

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
      return `${matchId}:buy_coins:${action.requestId ?? action.itemId ?? ""}`;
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
    const hasSettledReceipt = Boolean(
      pending.actionId && settledActionReceiptsById.has(pending.actionId)
    );
    // A newer tick alone does not confirm or reject an action with an actionId;
    // only clear without an actionId after tick advance + grace window, or when
    // an authoritative receipt / match change / guard TTL resolves the ambiguity.
    const anonymousTickCleared =
      !pending.actionId &&
      typeof snapshot.tick === "number" &&
      snapshot.tick >= pending.dispatchedTick + 2 &&
      now - pending.createdAtMs >= INDETERMINATE_TICK_ADVANCE_CLEAR_MS;
    if (
      pending.matchId !== snapshot.matchId ||
      hasSettledReceipt ||
      anonymousTickCleared ||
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
