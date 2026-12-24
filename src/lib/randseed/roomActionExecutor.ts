import {
  RoomClientError,
  type JsonValue,
  type RoomActionReceipt,
} from "@randseed/game-sdk";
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
  getSnapshotPrivateStateRecord,
  isGuardedHumanAction,
  isValidPlatformActionGuard,
} from "./actionGuardSnapshot";
import {
  decorateBuyCoinsFailure,
  findFulfilledPurchaseFeedbackInSnapshot,
  toSettledActionResult,
  type ConfirmedRoomActionResult,
} from "./roomActionFormatting";
import {
  getActiveRoomId,
  getCurrentRoomEpoch,
  getRandseedRoomAllocation,
  getRandseedRoomError,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  getRoomClientInstanceInternal,
  hasAuthoritativeSnapshotForConnection,
  isActionEpochCurrent,
  syncLatestClientSnapshotToListeners,
} from "./roomSessionClient";

export type { ConfirmedRoomActionResult } from "./roomActionFormatting";

// No silent 15s reconnect or 3s rollover blocking waits: UI disables action controls
// while disconnected/transitioning, and any race rejects immediately rather than
// queueing stale intents across reconnects, room replacements, or match boundaries.

let confirmedActionChain: Promise<unknown> = Promise.resolve();

function buildUnavailableResult(action: Record<string, JsonValue>): ConfirmedRoomActionResult {
  const status = getRandseedRoomStatus();
  return decorateBuyCoinsFailure(action, {
    ok: false,
    code: status === "reconnecting" ? "RECONNECTING" : "NOT_CONNECTED",
    error:
      status === "reconnecting"
        ? "Reconnecting to the online room. Please wait a moment."
        : getRandseedRoomError() || "Online room is still starting up. Please wait a moment.",
  });
}

function buildRoomReplacedResult(action: Record<string, JsonValue>): ConfirmedRoomActionResult {
  return decorateBuyCoinsFailure(action, {
    ok: false,
    code: "ROOM_REPLACED",
    error: "The room was replaced. Your previous action was cancelled.",
    retryable: false,
  });
}

async function executeConfirmedRoomAction(
  initialAction: Record<string, JsonValue>,
  capturedEpoch: number,
  capturedRoomId: string
): Promise<ConfirmedRoomActionResult> {
  const readyClient = getRoomClientInstanceInternal();
  const initialLiveRoomId =
    readyClient?.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
  if (!isActionEpochCurrent(capturedEpoch, capturedRoomId, initialLiveRoomId)) {
    return buildRoomReplacedResult(initialAction);
  }
  if (
    !readyClient ||
    getRandseedRoomStatus() !== "connected" ||
    !hasAuthoritativeSnapshotForConnection() ||
    !readyClient.snapshot
  ) {
    return buildUnavailableResult(initialAction);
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
    const privateState = getSnapshotPrivateStateRecord(baselineSnap, selfPlayerId);
    const isWalletGuardedAction =
      activeAction.action === "claim_refill" ||
      activeAction.action === "buy_coins" ||
      activeAction.action === "place_bets" ||
      activeAction.action === "place_bet" ||
      activeAction.action === "double_down" ||
      activeAction.action === "split" ||
      activeAction.action === "buy_insurance";
    if (isWalletGuardedAction && privateState?.walletSyncState === "unverified") {
      return decorateBuyCoinsFailure(activeAction, {
        ok: false,
        code: "WALLET_SYNC_PENDING",
        error: formatActionRejectionCode("WALLET_SYNC_PENDING"),
        retryable: true,
      });
    }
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
    const dispatchedRoomId = client?.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
    if (!isActionEpochCurrent(capturedEpoch, capturedRoomId, dispatchedRoomId)) {
      return buildRoomReplacedResult(activeAction);
    }
    if (
      !client ||
      getRandseedRoomStatus() !== "connected" ||
      !hasAuthoritativeSnapshotForConnection()
    ) {
      return buildUnavailableResult(activeAction);
    }

    const currentSnap = client.snapshot ?? getRandseedRoomSnapshot();
    recordObservedActionReceiptsFromSnapshot(currentSnap);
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
      const postSendClient = getRoomClientInstanceInternal();
      const postSendRoomId =
        postSendClient?.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
      if (!isActionEpochCurrent(capturedEpoch, capturedRoomId, postSendRoomId)) {
        return buildRoomReplacedResult(activeAction);
      }

      const latestSnap = syncLatestClientSnapshotToListeners() ?? client.snapshot;
      recordObservedActionReceiptsFromSnapshot(latestSnap);
      if (!receipt || typeof receipt.actionId !== "string" || !receipt.actionId.trim()) {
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
            code: "ACTION_UNRESOLVED",
            error: formatActionRejectionCode("ACTION_UNRESOLVED"),
          },
          true
        );
      }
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
      const liveClient = getRoomClientInstanceInternal();
      const currentRoomId =
        liveClient?.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
      if (!isActionEpochCurrent(capturedEpoch, capturedRoomId, currentRoomId)) {
        return buildRoomReplacedResult(activeAction);
      }

      // SDK refreshes `client.snapshot` before throwing on 409; sync it directly to UI
      // without issuing any extra HTTP `/state` request.
      const refreshedSnap = syncLatestClientSnapshotToListeners() ?? client.snapshot;
      recordObservedActionReceiptsFromSnapshot(refreshedSnap);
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
          liveClient &&
          getRandseedRoomStatus() === "connected" &&
          hasAuthoritativeSnapshotForConnection() &&
          isActionEpochCurrent(capturedEpoch, capturedRoomId, currentRoomId)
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
  const readyClient = getRoomClientInstanceInternal();
  if (
    !readyClient ||
    getRandseedRoomStatus() !== "connected" ||
    !hasAuthoritativeSnapshotForConnection() ||
    !readyClient.snapshot
  ) {
    return buildUnavailableResult(action);
  }
  const capturedEpoch = getCurrentRoomEpoch();
  const capturedRoomId =
    getActiveRoomId() || readyClient.allocation?.roomId || getRandseedRoomAllocation()?.roomId || "";
  const run = confirmedActionChain.then(
    () => executeConfirmedRoomAction(action, capturedEpoch, capturedRoomId),
    () => executeConfirmedRoomAction(action, capturedEpoch, capturedRoomId)
  );
  confirmedActionChain = run.catch(() => {});
  return run;
}

export async function sendRandseedRoomAction(
  action: Record<string, JsonValue>
): Promise<boolean> {
  const client = getRoomClientInstanceInternal();
  if (
    !client ||
    getRandseedRoomStatus() !== "connected" ||
    !hasAuthoritativeSnapshotForConnection()
  ) {
    return false;
  }
  if (isSnapshotGameOver(client.snapshot ?? getRandseedRoomSnapshot())) return false;
  const res = await sendRandseedRoomActionConfirmed(action);
  return res.ok;
}

export async function readyRandseedRoom(): Promise<void> {
  const client = getRoomClientInstanceInternal();
  if (
    !client ||
    getRandseedRoomStatus() !== "connected" ||
    !hasAuthoritativeSnapshotForConnection()
  ) {
    return;
  }
  if (!isSnapshotGameOver(client.snapshot ?? getRandseedRoomSnapshot())) return;
  try {
    await client.readyForNextMatch();
  } catch {
    // Ignore when match is not complete
  }
}
