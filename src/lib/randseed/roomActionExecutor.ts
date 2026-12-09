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
  evaluateStaleTickRetryDisposition,
  formatActionRejectionCode,
  formatRoomErrorMessage,
  indeterminateActionsByKey,
  isActionAlreadySatisfiedInSnapshot,
  isIndeterminateActionError,
  isSnapshotGameOver,
  isStaleTickRoomConflictError,
  isUnmarkedRoomConflictError,
  recordObservedActionReceiptsFromSnapshot,
  settledActionReceiptsById,
  type SettledActionReceiptMeta,
} from "./actionConcurrency";
import {
  attachActionGuardFromSnapshot,
  isGuardedHumanAction,
  isValidPlatformActionGuard,
} from "./actionGuardSnapshot";
import {
  getRandseedRoomAllocation,
  getRandseedRoomError,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  getRoomClientInstanceInternal,
  syncLatestClientSnapshotToListeners,
} from "./roomSessionClient";

// No silent 15s reconnect or 3s rollover blocking waits: UI disables action controls
// while disconnected/transitioning, and any race rejects immediately rather than
// queueing stale intents across reconnects or match boundaries.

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

function findFulfilledPurchaseFeedbackInSnapshot(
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
  const readyClient = getRoomClientInstanceInternal();
  if (!readyClient || readyClient.status !== "connected" || !readyClient.snapshot) {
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

  let baselineSnap = readyClient.snapshot;
  if (isSnapshotGameOver(baselineSnap)) {
    void readyClient.readyForNextMatch().catch(() => {});
    if (initialAction.action === "ready_next") {
      return { ok: true };
    }
    return decorateBuyCoinsFailure(initialAction, {
      ok: false,
      code: "MATCH_TRANSITIONING",
      error: "The room is transitioning between rounds. Please wait a moment.",
    });
  }

  let activeAction: Record<string, JsonValue> = initialAction;
  recordObservedActionReceiptsFromSnapshot(baselineSnap);

  const selfPlayerId =
    readyClient.allocation?.playerId || getRandseedRoomAllocation()?.playerId || "";

  // Authoritative pre-check: if the latest room snapshot already shows the player
  // in the target seat (or already left it), update UI and do not submit.
  if (isActionAlreadySatisfiedInSnapshot(activeAction, baselineSnap, selfPlayerId)) {
    syncLatestClientSnapshotToListeners();
    return { ok: true };
  }

  activeAction = attachActionGuardFromSnapshot(activeAction, baselineSnap, selfPlayerId);
  if (
    isGuardedHumanAction(activeAction.action) &&
    !isValidPlatformActionGuard(activeAction.actionGuard)
  ) {
    syncLatestClientSnapshotToListeners();
    return decorateBuyCoinsFailure(activeAction, {
      ok: false,
      code: "ACTION_PRECONDITION_FAILED",
      error: formatActionRejectionCode("ACTION_PRECONDITION_FAILED"),
      retryable: false,
    });
  }

  if (
    activeAction.action === "buy_coins" &&
    typeof activeAction.requestId === "string" &&
    activeAction.requestId.trim()
  ) {
    const fulfilledInSnap = findFulfilledPurchaseFeedbackInSnapshot(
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
    const settled = existingIndeterminate.actionId
      ? settledActionReceiptsById.get(existingIndeterminate.actionId)
      : undefined;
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

  let staleTickRetries = 0;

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
    const dispatchedRoomId = client.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
    const dispatchedPlayerId =
      client.allocation?.playerId || getRandseedRoomAllocation()?.playerId || "";
    const dispatchedMatchId = currentSnap?.matchId ?? "";
    const dispatchedMatchSeq = currentSnap?.matchSeq ?? 0;
    const dispatchedTick = currentSnap?.tick ?? 0;

    if (isActionAlreadySatisfiedInSnapshot(activeAction, currentSnap, dispatchedPlayerId)) {
      syncLatestClientSnapshotToListeners();
      return { ok: true };
    }

    if (isGuardedHumanAction(activeAction.action)) {
      activeAction = attachActionGuardFromSnapshot(activeAction, currentSnap, dispatchedPlayerId);
      if (!isValidPlatformActionGuard(activeAction.actionGuard)) {
        syncLatestClientSnapshotToListeners();
        return decorateBuyCoinsFailure(activeAction, {
          ok: false,
          code: "ACTION_PRECONDITION_FAILED",
          error: formatActionRejectionCode("ACTION_PRECONDITION_FAILED"),
          retryable: false,
        });
      }
    }

    try {
      // Pass only the business intent (+ snapshot actionGuard); let the SDK attach
      // its latest expectedTick and generate a fresh actionId on every attempt.
      const receipt: RoomActionReceipt = await client.sendAction(activeAction);
      const latestSnap = syncLatestClientSnapshotToListeners() ?? client.snapshot;
      recordObservedActionReceiptsFromSnapshot(latestSnap);
      const observed = settledActionReceiptsById.get(receipt.actionId);

      if (receipt.status === "applied") {
        const merged: SettledActionReceiptMeta = {
          ...observed,
          status: "applied",
          observedAtMs: Date.now(),
        };
        settledActionReceiptsById.set(receipt.actionId, merged);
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
        settledActionReceiptsById.set(receipt.actionId, merged);
        indeterminateActionsByKey.delete(intentKey);
        return decorateBuyCoinsFailure(activeAction, toSettledActionResult(merged, receipt.code));
      }

      // `unresolved` MUST NOT be treated as "not executed" or automatically retried.
      indeterminateActionsByKey.set(intentKey, {
        actionId: receipt.actionId,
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
      // SDK refreshes `client.snapshot` before throwing on 409; sync it directly to UI
      // without issuing any extra HTTP `/state` request.
      const refreshedSnap = syncLatestClientSnapshotToListeners() ?? client.snapshot;
      const liveClient = getRoomClientInstanceInternal();
      const currentRoomId =
        liveClient?.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
      const currentPlayerId =
        liveClient?.allocation?.playerId || getRandseedRoomAllocation()?.playerId || "";

      if (isStaleTickRoomConflictError(err)) {
        const disposition = evaluateStaleTickRetryDisposition(
          activeAction,
          currentSnap,
          refreshedSnap,
          {
            dispatchedRoomId,
            currentRoomId,
            dispatchedMatchId,
            dispatchedMatchSeq,
            dispatchedTick,
            dispatchedPlayerId,
            currentPlayerId,
          }
        );
        if (disposition.kind === "already_satisfied") {
          indeterminateActionsByKey.delete(intentKey);
          return { ok: true };
        }
        if (
          disposition.kind === "retry" &&
          staleTickRetries < MAX_ROOM_CONFLICT_RETRIES &&
          liveClient?.status === "connected"
        ) {
          staleTickRetries++;
          try {
            console.warn("[room-action-stale-tick-retry]", {
              action: activeAction.action,
              attempt: staleTickRetries,
              dispatchedTick,
              refreshedTick: refreshedSnap?.tick ?? null,
            });
          } catch {
            // Ignore console errors
          }
          activeAction = disposition.nextAction;
          baselineSnap = refreshedSnap ?? baselineSnap;
          continue;
        }
        return decorateBuyCoinsFailure(activeAction, {
          ok: false,
          code: err instanceof RoomClientError ? err.code : "ROOM_CONFLICT",
          error: formatRoomErrorMessage(err, "Failed to send action to the room server."),
        });
      }

      // Unmarked 409 conflicts, network errors, and receipt timeouts MUST NOT be
      // treated as "not executed" or automatically resent.
      if (isUnmarkedRoomConflictError(err)) {
        if (isActionAlreadySatisfiedInSnapshot(activeAction, refreshedSnap, currentPlayerId)) {
          indeterminateActionsByKey.delete(intentKey);
          return { ok: true };
        }
        indeterminateActionsByKey.set(intentKey, {
          intentKey,
          matchId: dispatchedMatchId,
          dispatchedTick,
          createdAtMs: Date.now(),
        });
        return decorateBuyCoinsFailure(activeAction, {
          ok: false,
          indeterminate: true,
          code: err instanceof RoomClientError ? err.code : "ROOM_CONFLICT",
          error: formatRoomErrorMessage(err, "Room state changed. Please verify and try again."),
        });
      }

      if (isIndeterminateActionError(err)) {
        indeterminateActionsByKey.set(intentKey, {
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
  if (isSnapshotGameOver(client.snapshot ?? getRandseedRoomSnapshot())) return false;
  const res = await sendRandseedRoomActionConfirmed(action);
  return res.ok;
}

export async function readyRandseedRoom(): Promise<void> {
  const client = getRoomClientInstanceInternal();
  if (!client || client.status !== "connected") return;
  if (!isSnapshotGameOver(client.snapshot ?? getRandseedRoomSnapshot())) return;
  try {
    await client.readyForNextMatch();
  } catch {
    // Ignore when match is not complete
  }
}
