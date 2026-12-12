import type { JsonValue, RoomSnapshot } from "@randseed/game-sdk";
import {
  defaultPurchaseErrorMessage,
  defaultPurchaseResultMessage,
} from "../../backend/serverSdk/platform-purchase-messages";
import {
  formatActionRejectionCode,
  type SettledActionReceiptMeta,
} from "./actionConcurrency";

export interface ConfirmedRoomActionResult {
  ok: boolean;
  code?: string;
  error?: string;
  userMessage?: string;
  purchaseStatus?: string;
  requestId?: string;
  retryable?: boolean;
  coinsAdded?: number;
  indeterminate?: boolean;
}

export function toSettledActionResult(
  settled: SettledActionReceiptMeta,
  fallbackCode?: string
): ConfirmedRoomActionResult {
  const resolvedCode = settled.code || fallbackCode;
  if (settled.status === "applied") {
    return {
      ok: true,
      ...(resolvedCode ? { code: resolvedCode } : {}),
      ...(settled.userMessage ? { userMessage: settled.userMessage } : {}),
      ...(settled.purchaseStatus ? { purchaseStatus: settled.purchaseStatus } : {}),
      ...(settled.requestId ? { requestId: settled.requestId } : {}),
      ...(typeof settled.retryable === "boolean" ? { retryable: settled.retryable } : {}),
      ...(typeof settled.coinsAdded === "number" ? { coinsAdded: settled.coinsAdded } : {}),
    };
  }
  return {
    ok: false,
    code: resolvedCode,
    error: settled.userMessage || formatActionRejectionCode(resolvedCode),
    ...(settled.userMessage ? { userMessage: settled.userMessage } : {}),
    ...(settled.purchaseStatus ? { purchaseStatus: settled.purchaseStatus } : {}),
    ...(settled.requestId ? { requestId: settled.requestId } : {}),
    ...(typeof settled.retryable === "boolean" ? { retryable: settled.retryable } : {}),
  };
}

export function findFulfilledPurchaseFeedbackInSnapshot(
  snapshot: RoomSnapshot | undefined,
  requestId: string
): ConfirmedRoomActionResult | null {
  if (!snapshot || !requestId) return null;
  const stateRec =
    snapshot.state && typeof snapshot.state === "object" && !Array.isArray(snapshot.state)
      ? (snapshot.state as Record<string, unknown>)
      : null;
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
  if (!Array.isArray(privRec?.recentPurchaseFeedback)) return null;
  for (const raw of privRec.recentPurchaseFeedback) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.requestId === requestId && item.status === "FULFILLED") {
      return {
        ok: true,
        purchaseStatus: "FULFILLED",
        requestId,
        retryable: false,
        ...(typeof item.coinsAdded === "number" ? { coinsAdded: item.coinsAdded } : {}),
        userMessage:
          typeof item.userMessage === "string" && item.userMessage.trim()
            ? item.userMessage
            : "Payment confirmed and Game Coins delivered to your wallet.",
      };
    }
  }
  return null;
}

export function decorateBuyCoinsFailure(
  action: Record<string, JsonValue>,
  base: ConfirmedRoomActionResult,
  isTimeout = false
): ConfirmedRoomActionResult {
  if (action.action !== "buy_coins") return base;
  const reqId =
    typeof action.requestId === "string" && action.requestId.trim()
      ? action.requestId.trim()
      : undefined;
  const mappedCode =
    base.code === "NOT_CONNECTED" ||
    base.code === "RECONNECTING" ||
    base.code === "ROOM_REPLACED" ||
    base.code === "MATCH_TRANSITIONING"
      ? "ROOM_PLAYER_ATTACHMENT_UNAVAILABLE"
      : base.code;
  const userMessage =
    base.userMessage ||
    (isTimeout
      ? defaultPurchaseResultMessage("TIMED_OUT")
      : defaultPurchaseErrorMessage(mappedCode, 503));
  return {
    ...base,
    error: userMessage,
    userMessage,
    purchaseStatus: base.purchaseStatus || (isTimeout ? "TIMED_OUT" : "ERROR"),
    retryable: base.retryable ?? true,
    ...(reqId ? { requestId: reqId } : {}),
  };
}
