import {
  RoomClientError,
  type JsonValue,
  type RoomActionReceipt,
  type RoomConnectionStatus,
  type RoomSnapshot,
} from "@randseed/game-sdk";
import {
  defaultPurchaseErrorMessage,
  defaultPurchaseResultMessage,
} from "../../backend/serverSdk/platform-purchase-messages";
import {
  INDETERMINATE_ACTION_GUARD_MS,
  MAX_ROOM_CONFLICT_RETRIES,
  buildActionIntentKey,
  evaluatePostConflictActionDisposition,
  formatActionRejectionCode,
  formatRoomErrorMessage,
  generateAuthoritativeActionId,
  indeterminateActionsByKey,
  isIndeterminateActionError,
  isPreCommitRoomConflictError,
  isSnapshotGameOver,
  recordObservedActionReceiptsFromSnapshot,
  settledActionReceiptsById,
  type SettledActionReceiptMeta,
} from "./actionConcurrency";
import {
  getRandseedRoomAllocation,
  getRandseedRoomError,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  getRoomClientInstanceInternal,
  syncLatestClientSnapshotToListeners,
} from "./roomSessionClient";

async function waitForRandseedRoomConnected(maxWaitMs = 15000): Promise<boolean> {
  const getStatus = (): RoomConnectionStatus | undefined =>
    getRoomClientInstanceInternal()?.status;
  if (getStatus() === "connected") return true;
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const status = getStatus();
    if (status === "connected") return true;
    if (status === "error" || status === "closed") return false;
    await new Promise((r) => setTimeout(r, 60));
  }
  return getStatus() === "connected";
}

async function waitForMatchRolloverIfOver(maxWaitMs = 3000): Promise<boolean> {
  const client = getRoomClientInstanceInternal();
  if (!client) return false;
  const curSnap = getRandseedRoomSnapshot();
  if (!isSnapshotGameOver(curSnap)) return client.status === "connected";

  await client.readyForNextMatch().catch(() => {});
  const waitStart = Date.now();
  while (Date.now() - waitStart < maxWaitMs) {
    const activeClient = getRoomClientInstanceInternal();
    if (!activeClient || activeClient.status !== "connected") return false;
    if (!isSnapshotGameOver(getRandseedRoomSnapshot())) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isSnapshotGameOver(getRandseedRoomSnapshot());
}

async function waitForConflictRetryBackoff(
  dispatchedMatchId: string,
  dispatchedTick: number,
  wasSameTickDispatch: boolean,
  attempt: number
): Promise<void> {
  if (!wasSameTickDispatch) {
    const quickJitterMs = Math.min(80, 15 * attempt);
    await new Promise((r) => setTimeout(r, quickJitterMs));
    return;
  }
  const maxWaitMs = Math.min(900, 120 * attempt);
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const liveClient = getRoomClientInstanceInternal();
    if (!liveClient || liveClient.status !== "connected") return;
    const liveSnap = liveClient.snapshot;
    if (
      liveSnap &&
      (liveSnap.matchId !== dispatchedMatchId || liveSnap.tick > dispatchedTick)
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
}

let confirmedActionChain: Promise<unknown> = Promise.resolve();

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

function toSettledActionResult(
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

function findPostedPurchaseFeedbackInSnapshot(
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
    if (item.requestId === requestId && item.status === "POSTED") {
      return {
        ok: true,
        purchaseStatus: "POSTED",
        requestId,
        retryable: false,
        ...(typeof item.coinsAdded === "number" ? { coinsAdded: item.coinsAdded } : {}),
        userMessage:
          typeof item.userMessage === "string" && item.userMessage.trim()
            ? item.userMessage
            : defaultPurchaseResultMessage("POSTED"),
      };
    }
  }
  return null;
}

function decorateBuyCoinsFailure(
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

async function executeConfirmedRoomAction(
  initialAction: Record<string, JsonValue>
): Promise<ConfirmedRoomActionResult> {
  const connected = await waitForRandseedRoomConnected(15000);
  const initialClient = getRoomClientInstanceInternal();
  if (!connected || !initialClient) {
    const status = getRandseedRoomStatus();
    return decorateBuyCoinsFailure(initialAction, {
      ok: false,
      code: status === "reconnecting" ? "RECONNECTING" : "NOT_CONNECTED",
      error:
        status === "reconnecting"
          ? "Reconnecting to the online room. Please wait a moment."
          : getRandseedRoomError() || "Online room is still starting up. Please wait a moment.",
    });
  }

  const ready = await waitForMatchRolloverIfOver(3000);
  const readyClient = getRoomClientInstanceInternal();
  if (!ready || !readyClient) {
    return decorateBuyCoinsFailure(initialAction, {
      ok: false,
      code: "MATCH_TRANSITIONING",
      error: "The room is transitioning between rounds. Please wait a moment.",
    });
  }

  let activeAction: Record<string, JsonValue> = initialAction;
  let baselineSnap = getRandseedRoomSnapshot();
  recordObservedActionReceiptsFromSnapshot(baselineSnap);

  if (
    activeAction.action === "buy_coins" &&
    typeof activeAction.requestId === "string" &&
    activeAction.requestId.trim()
  ) {
    const fulfilledInSnap = findPostedPurchaseFeedbackInSnapshot(
      baselineSnap,
      activeAction.requestId.trim()
    );
    if (fulfilledInSnap) {
      return fulfilledInSnap;
    }
  }

  const intentKey = buildActionIntentKey(activeAction, baselineSnap);
  const existingIndeterminate = indeterminateActionsByKey.get(intentKey);
  if (existingIndeterminate) {
    const settled = settledActionReceiptsById.get(existingIndeterminate.actionId);
    if (settled) {
      indeterminateActionsByKey.delete(intentKey);
      return toSettledActionResult(settled);
    }
    const isIdempotentBuyCoinsRetry =
      activeAction.action === "buy_coins" &&
      typeof activeAction.requestId === "string" &&
      activeAction.requestId.trim().length > 0;
    if (
      !isIdempotentBuyCoinsRetry &&
      baselineSnap &&
      existingIndeterminate.matchId === baselineSnap.matchId &&
      Date.now() - existingIndeterminate.createdAtMs <= INDETERMINATE_ACTION_GUARD_MS
    ) {
      return {
        ok: false,
        indeterminate: true,
        code: "ACTION_OUTCOME_PENDING",
        error: formatActionRejectionCode("ACTION_OUTCOME_PENDING"),
      };
    }
    indeterminateActionsByKey.delete(intentKey);
  }

  const selfPlayerId =
    getRandseedRoomAllocation()?.playerId || readyClient.allocation?.playerId || "";
  let conflictRetries = 0;
  let inputPendingRetries = 0;

  while (true) {
    const client = getRoomClientInstanceInternal();
    if (!client || client.status !== "connected") {
      const status = getRandseedRoomStatus();
      return decorateBuyCoinsFailure(activeAction, {
        ok: false,
        code: status === "reconnecting" ? "RECONNECTING" : "NOT_CONNECTED",
        error:
          status === "reconnecting"
            ? "Reconnecting to the online room. Please wait a moment."
            : getRandseedRoomError() || "Online room connection was interrupted.",
      });
    }

    const currentSnap = client.snapshot ?? getRandseedRoomSnapshot();
    const actionId = generateAuthoritativeActionId();
    const dispatchedMatchId = currentSnap?.matchId ?? "";
    const dispatchedTick = currentSnap?.tick ?? 0;

    try {
      const receipt: RoomActionReceipt = await client.sendAction(activeAction, actionId);
      recordObservedActionReceiptsFromSnapshot(client.snapshot ?? getRandseedRoomSnapshot());
      const observed = settledActionReceiptsById.get(actionId);
      if (receipt.status === "applied") {
        const merged: SettledActionReceiptMeta = {
          ...observed,
          status: "applied",
          observedAtMs: Date.now(),
        };
        settledActionReceiptsById.set(actionId, merged);
        indeterminateActionsByKey.delete(intentKey);
        return toSettledActionResult(merged);
      }
      if (receipt.status === "rejected") {
        const merged: SettledActionReceiptMeta = {
          ...observed,
          status: "rejected",
          ...(receipt.code ? { code: receipt.code } : {}),
          observedAtMs: Date.now(),
        };
        settledActionReceiptsById.set(actionId, merged);
        indeterminateActionsByKey.delete(intentKey);
        return toSettledActionResult(merged, receipt.code);
      }
      indeterminateActionsByKey.set(intentKey, {
        actionId,
        intentKey,
        matchId: dispatchedMatchId,
        dispatchedTick,
        createdAtMs: Date.now(),
      });
      return decorateBuyCoinsFailure(
        activeAction,
        {
          ok: false,
          indeterminate: true,
          code: receipt.code || "ACTION_UNRESOLVED",
          error: formatActionRejectionCode("ACTION_UNRESOLVED"),
        },
        true
      );
    } catch (err: unknown) {
      if (isIndeterminateActionError(err)) {
        indeterminateActionsByKey.set(intentKey, {
          actionId,
          intentKey,
          matchId: dispatchedMatchId,
          dispatchedTick,
          createdAtMs: Date.now(),
        });
        return decorateBuyCoinsFailure(
          activeAction,
          {
            ok: false,
            indeterminate: true,
            code: err instanceof RoomClientError ? err.code : "ACTION_RECEIPT_TIMEOUT",
            error: formatRoomErrorMessage(
              err,
              "Action confirmation timed out — outcome is still pending on the server. Please wait for table sync rather than resubmitting."
            ),
          },
          true
        );
      }
      if (
        err instanceof RoomClientError &&
        err.code === "INPUT_PENDING" &&
        inputPendingRetries < 3
      ) {
        inputPendingRetries++;
        await new Promise((r) => setTimeout(r, 30 * inputPendingRetries));
        continue;
      }
      if (isPreCommitRoomConflictError(err)) {
        let refreshedSnap = syncLatestClientSnapshotToListeners();
        if (isSnapshotGameOver(refreshedSnap)) {
          await waitForMatchRolloverIfOver(2000);
          refreshedSnap = syncLatestClientSnapshotToListeners();
        }
        const conflictSettled = settledActionReceiptsById.get(actionId);
        if (conflictSettled) {
          indeterminateActionsByKey.delete(intentKey);
          return toSettledActionResult(conflictSettled);
        }
        const disposition = evaluatePostConflictActionDisposition(
          activeAction,
          baselineSnap,
          refreshedSnap,
          selfPlayerId
        );
        if (disposition.kind === "already_satisfied") {
          indeterminateActionsByKey.delete(intentKey);
          return { ok: true };
        }
        if (disposition.kind === "retry" && conflictRetries < MAX_ROOM_CONFLICT_RETRIES) {
          conflictRetries++;
          const wasSameTickDispatch = Boolean(
            currentSnap &&
              refreshedSnap &&
              refreshedSnap.matchId === currentSnap.matchId &&
              refreshedSnap.tick === currentSnap.tick
          );
          await waitForConflictRetryBackoff(
            dispatchedMatchId,
            dispatchedTick,
            wasSameTickDispatch,
            conflictRetries
          );
          const postWaitClient = getRoomClientInstanceInternal();
          if (postWaitClient?.status === "connected") {
            refreshedSnap = syncLatestClientSnapshotToListeners() ?? refreshedSnap;
            const postWaitDisposition = evaluatePostConflictActionDisposition(
              activeAction,
              baselineSnap,
              refreshedSnap,
              selfPlayerId
            );
            if (postWaitDisposition.kind === "already_satisfied") {
              indeterminateActionsByKey.delete(intentKey);
              return { ok: true };
            }
            if (postWaitDisposition.kind === "abort") {
              return decorateBuyCoinsFailure(activeAction, {
                ok: false,
                code: err instanceof RoomClientError ? err.code : "ROOM_CONFLICT",
                error: formatRoomErrorMessage(err, "Failed to send action to the room server."),
              });
            }
            activeAction = postWaitDisposition.nextAction;
          } else {
            activeAction = disposition.nextAction;
          }
          baselineSnap = refreshedSnap ?? baselineSnap;
          continue;
        }
      }
      return decorateBuyCoinsFailure(activeAction, {
        ok: false,
        code: err instanceof RoomClientError ? err.code : undefined,
        error: formatRoomErrorMessage(err, "Failed to send action to the room server."),
      });
    }
  }
}

export async function sendRandseedRoomActionConfirmed(
  action: Record<string, JsonValue>
): Promise<ConfirmedRoomActionResult> {
  const run = confirmedActionChain.then(
    () => executeConfirmedRoomAction(action),
    () => executeConfirmedRoomAction(action)
  );
  confirmedActionChain = run.catch(() => {});
  return run;
}

export async function sendRandseedRoomAction(
  action: Record<string, JsonValue>
): Promise<boolean> {
  const client = getRoomClientInstanceInternal();
  if (!client || client.status !== "connected") return false;
  if (isSnapshotGameOver(getRandseedRoomSnapshot())) return false;
  const res = await sendRandseedRoomActionConfirmed(action);
  return res.ok;
}

export async function readyRandseedRoom(): Promise<void> {
  const client = getRoomClientInstanceInternal();
  if (!client || client.status !== "connected") return;
  if (!isSnapshotGameOver(getRandseedRoomSnapshot())) return;
  try {
    await client.readyForNextMatch();
  } catch {
    // Ignore when match is not complete
  }
}
