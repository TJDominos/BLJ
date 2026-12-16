import type { JsonValue, RoomSnapshot } from "@randseed/game-sdk";
import {
  extractActionGuardFromSnapshot,
  getSnapshotPrivateStateRecord,
  getSnapshotTableObject,
  snapshotHasTableActionGuards,
} from "./actionGuardSnapshot";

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

export function isSnapshotGameOver(snapshot?: RoomSnapshot): boolean {
  const res = snapshot?.gameResult;
  return Boolean(
    res &&
      typeof res === "object" &&
      !Array.isArray(res) &&
      (res as Record<string, JsonValue>).over === true
  );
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

/**
 * Evaluates whether an explicit `409 ROOM_CONFLICT` (`error.inputConflict === "stale_tick"`)
 * may be retried once using the refreshed `room.snapshot`.
 *
 * Preconditions enforced here:
 * - Only invoked for explicit pre-queue `stale_tick` rejections (never enqueued);
 *   ordinary 409 conflicts, network timeouts, and `unresolved` receipts never call this.
 * - Same room, same match (`matchId` + `matchSeq`), same player
 * - Snapshot tick has strictly advanced (`afterSnap.tick > dispatchedTick`)
 * - Match is not over and target table still exists
 * - Seat intents (`join_seat`, `leave_seat`), verified same-round/same-seat `place_bets`
 *   (with a fresh `actionGuard`), verified identical-hand turn decisions (`hit`, `stand`,
 *   `double_down`, `split`, `buy_insurance`), and verified unfulfilled `claim_refill`
 *   may retry at most once.
 * - External purchases (`buy_coins`) and bankroll/table transfers never auto-retry.
 */
function buildHandCardSignature(hand: Record<string, unknown> | null): string {
  if (!hand || !Array.isArray(hand.cards)) return "";
  return (hand.cards as Array<Record<string, unknown>>)
    .map((c) => `${String(c?.value ?? "")}:${String(c?.suit ?? "")}:${c?.isHidden ? "h" : "v"}`)
    .join(",");
}

function readSelfLastDailyClaimDay(
  snapshot: RoomSnapshot | undefined,
  selfPlayerId?: string
): string | null {
  const priv = getSnapshotPrivateStateRecord(snapshot, selfPlayerId);
  return typeof priv?.lastDailyClaimDay === "string" && priv.lastDailyClaimDay.trim()
    ? priv.lastDailyClaimDay.trim()
    : null;
}

function isDeadlineExpiredInSnapshot(
  snapshot: RoomSnapshot | undefined,
  tableObj: Record<string, unknown> | null,
  deadlineField: "betDeadlineMs" | "turnDeadlineMs"
): boolean {
  if (!snapshot || !tableObj) return false;
  const deadline = tableObj[deadlineField];
  if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline <= 0) {
    return false;
  }
  const rawState =
    snapshot.state && typeof snapshot.state === "object" && !Array.isArray(snapshot.state)
      ? (snapshot.state as Record<string, unknown>)
      : null;
  const serverTimeMs =
    typeof rawState?.serverTimeMs === "number"
      ? rawState.serverTimeMs
      : typeof tableObj.serverTimeMs === "number"
      ? tableObj.serverTimeMs
      : null;
  return typeof serverTimeMs === "number" && serverTimeMs >= deadline;
}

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
    const candidateBase: Record<string, JsonValue> =
      mappedSeatIdx !== rawSeatIdx ? { ...action, seatIndex: mappedSeatIdx } : { ...action };
    delete candidateBase.actionGuard;
    if (!snapshotHasTableActionGuards(afterSnap, tableId)) return { kind: "abort" };
    const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateBase, selfPlayerId);
    if (!freshGuard) return { kind: "abort" };
    return { kind: "retry", nextAction: { ...candidateBase, actionGuard: freshGuard } };
  }

  if (actionType === "leave_seat") {
    if (isActionAlreadySatisfiedInSnapshot(action, afterSnap, selfPlayerId)) {
      return { kind: "already_satisfied" };
    }
    if (afterSnap.tick <= ctx.dispatchedTick || !afterTable) {
      return { kind: "abort" };
    }
    const candidateBase: Record<string, JsonValue> = { ...action };
    delete candidateBase.actionGuard;
    if (!snapshotHasTableActionGuards(afterSnap, tableId)) return { kind: "abort" };
    const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateBase, selfPlayerId);
    if (!freshGuard) return { kind: "abort" };
    return { kind: "retry", nextAction: { ...candidateBase, actionGuard: freshGuard } };
  }

  if (afterSnap.tick <= ctx.dispatchedTick) {
    return { kind: "abort" };
  }

  if (actionType === "place_bets") {
    if (!beforeTable || !afterTable) return { kind: "abort" };
    const rawIndices: number[] = Array.isArray(action.seatIndices)
      ? action.seatIndices
          .map((v) => Number(v))
          .filter((v) => Number.isSafeInteger(v) && v >= 0)
      : [];
    if (rawIndices.length === 0) return { kind: "abort" };

    const beforeRounds =
      typeof beforeTable.roundsPlayed === "number" ? beforeTable.roundsPlayed : 0;
    const afterRounds =
      typeof afterTable.roundsPlayed === "number" ? afterTable.roundsPlayed : 0;
    if (beforeRounds !== afterRounds) {
      return { kind: "abort" };
    }

    const beforePhase = typeof beforeTable.phase === "string" ? beforeTable.phase : "";
    const afterPhase = typeof afterTable.phase === "string" ? afterTable.phase : "";
    const isOpenBettingPhase = afterPhase === "betting" || afterPhase === "settled";
    const isValidPhaseProgression =
      beforePhase === afterPhase || (beforePhase === "settled" && afterPhase === "betting");
    if (!isOpenBettingPhase || !isValidPhaseProgression) {
      return { kind: "abort" };
    }
    if (isDeadlineExpiredInSnapshot(afterSnap, afterTable, "betDeadlineMs")) {
      return { kind: "abort" };
    }

    const mappedIndices = rawIndices.map((idx) =>
      mapSettledSeatIndexIfCollapsed(beforeTable, afterTable, idx)
    );
    const beforeSeats = Array.isArray(beforeTable.seats)
      ? (beforeTable.seats as Array<Record<string, unknown>>)
      : [];
    const afterSeats = Array.isArray(afterTable.seats)
      ? (afterTable.seats as Array<Record<string, unknown>>)
      : [];
    if (afterSeats.length === 0) return { kind: "abort" };

    const requestedAmt = Number(action.amount) || 0;
    const allAlreadyReadySame =
      afterPhase === "betting" &&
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

    for (let i = 0; i < mappedIndices.length; i++) {
      const beforeSeat = beforeSeats[rawIndices[i]];
      const afterSeat = afterSeats[mappedIndices[i]];
      if (!afterSeat || afterSeat.isSplitHand === true || afterSeat.isReady === true) {
        return { kind: "abort" };
      }
      const wasOwnedBySelf = beforeSeat?.playerId === selfPlayerId;
      const wasOpenSeat = !beforeSeat || beforeSeat.playerId === null;
      if (wasOwnedBySelf) {
        if (afterSeat.playerId !== selfPlayerId) return { kind: "abort" };
      } else if (wasOpenSeat) {
        if (afterSeat.playerId !== null || afterTable.mode !== "regular") {
          return { kind: "abort" };
        }
      } else {
        return { kind: "abort" };
      }
    }

    const indicesChanged =
      mappedIndices.length === rawIndices.length &&
      mappedIndices.some((v, idx) => v !== rawIndices[idx]);
    const candidateBase: Record<string, JsonValue> = indicesChanged
      ? { ...action, seatIndices: mappedIndices }
      : { ...action };
    delete candidateBase.actionGuard;

    if (!snapshotHasTableActionGuards(afterSnap, tableId)) return { kind: "abort" };
    const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateBase, selfPlayerId);
    if (!freshGuard) return { kind: "abort" };
    return { kind: "retry", nextAction: { ...candidateBase, actionGuard: freshGuard } };
  }

  if (
    actionType === "hit" ||
    actionType === "stand" ||
    actionType === "double_down" ||
    actionType === "split" ||
    actionType === "buy_insurance"
  ) {
    if (!beforeTable || !afterTable) return { kind: "abort" };
    const seatIdx =
      typeof action.seatIndex === "number" ? Math.trunc(action.seatIndex) : -1;
    if (!Number.isSafeInteger(seatIdx) || seatIdx < 0) return { kind: "abort" };

    const beforeRounds =
      typeof beforeTable.roundsPlayed === "number" ? beforeTable.roundsPlayed : 0;
    const afterRounds =
      typeof afterTable.roundsPlayed === "number" ? afterTable.roundsPlayed : 0;
    if (beforeRounds !== afterRounds) return { kind: "abort" };
    if (beforeTable.phase !== "playing" || afterTable.phase !== "playing") {
      return { kind: "abort" };
    }
    if (isDeadlineExpiredInSnapshot(afterSnap, afterTable, "turnDeadlineMs")) {
      return { kind: "abort" };
    }
    const beforeTurnIdx =
      typeof beforeTable.currentTurnSeatIndex === "number"
        ? beforeTable.currentTurnSeatIndex
        : beforeTable.currentTurnIndex;
    const afterTurnIdx =
      typeof afterTable.currentTurnSeatIndex === "number"
        ? afterTable.currentTurnSeatIndex
        : afterTable.currentTurnIndex;
    if (beforeTurnIdx !== seatIdx || afterTurnIdx !== seatIdx) {
      return { kind: "abort" };
    }

    const beforeSeats = Array.isArray(beforeTable.seats)
      ? (beforeTable.seats as Array<Record<string, unknown>>)
      : [];
    const afterSeats = Array.isArray(afterTable.seats)
      ? (afterTable.seats as Array<Record<string, unknown>>)
      : [];
    if (beforeSeats.length !== afterSeats.length) return { kind: "abort" };

    const beforeSeat = beforeSeats[seatIdx];
    const afterSeat = afterSeats[seatIdx];
    if (
      !beforeSeat ||
      !afterSeat ||
      beforeSeat.playerId !== selfPlayerId ||
      afterSeat.playerId !== selfPlayerId
    ) {
      return { kind: "abort" };
    }

    const beforeHand =
      beforeSeat.hand && typeof beforeSeat.hand === "object" && !Array.isArray(beforeSeat.hand)
        ? (beforeSeat.hand as Record<string, unknown>)
        : null;
    const afterHand =
      afterSeat.hand && typeof afterSeat.hand === "object" && !Array.isArray(afterSeat.hand)
        ? (afterSeat.hand as Record<string, unknown>)
        : null;
    if (!beforeHand || !afterHand) return { kind: "abort" };
    if (beforeHand.status !== "playing" || afterHand.status !== "playing") {
      return { kind: "abort" };
    }

    const beforeCardsSig = buildHandCardSignature(beforeHand);
    const afterCardsSig = buildHandCardSignature(afterHand);
    if (!beforeCardsSig || beforeCardsSig !== afterCardsSig) {
      return { kind: "abort" };
    }
    if (Number(beforeHand.bet ?? 0) !== Number(afterHand.bet ?? 0)) {
      return { kind: "abort" };
    }
    const beforeIns = Number(beforeHand.insuranceBet ?? 0);
    const afterIns = Number(afterHand.insuranceBet ?? 0);
    if (beforeIns !== afterIns) {
      return { kind: "abort" };
    }
    if (actionType === "buy_insurance" && afterIns > 0) {
      return { kind: "already_satisfied" };
    }
    const candidateBase: Record<string, JsonValue> = { ...action };
    delete candidateBase.actionGuard;
    if (!snapshotHasTableActionGuards(afterSnap, tableId)) return { kind: "abort" };
    const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateBase, selfPlayerId);
    if (!freshGuard) return { kind: "abort" };
    return { kind: "retry", nextAction: { ...candidateBase, actionGuard: freshGuard } };
  }

  if (actionType === "claim_refill") {
    const claimDay =
      typeof action.claimDay === "string" && action.claimDay.trim()
        ? action.claimDay.trim()
        : "";
    if (!claimDay) return { kind: "abort" };
    const afterClaimDay = readSelfLastDailyClaimDay(afterSnap, selfPlayerId);
    if (afterClaimDay === claimDay) {
      return { kind: "already_satisfied" };
    }
    const beforeClaimDay = readSelfLastDailyClaimDay(beforeSnap, selfPlayerId);
    if (beforeClaimDay === claimDay) {
      return { kind: "abort" };
    }
    const candidateBase: Record<string, JsonValue> = { ...action };
    delete candidateBase.actionGuard;
    const freshGuard = extractActionGuardFromSnapshot(afterSnap, candidateBase, selfPlayerId);
    if (!freshGuard) return { kind: "abort" };
    return { kind: "retry", nextAction: { ...candidateBase, actionGuard: freshGuard } };
  }

  if (actionType === "start_game" && afterTable?.phase === "playing") {
    return { kind: "already_satisfied" };
  }
  if (
    actionType === "ready_next" &&
    (afterTable?.phase === "betting" || afterTable?.phase === "playing")
  ) {
    return { kind: "already_satisfied" };
  }

  return { kind: "abort" };
}
