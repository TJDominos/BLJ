import type { RoyalBlackjackRoomState, TableExecutionTarget } from "./types";

/**
 * Pure, browser-safe projection helper that computes the recipient-scoped
 * authoritative wall deadline (ms) for a specific player across all active tables.
 */
export function computeActiveDecisionDeadlineMsForPlayer(
  state: RoyalBlackjackRoomState,
  playerId: string
): number | null {
  const checkTarget = (t: TableExecutionTarget | null | undefined): number | null => {
    if (!t) return null;
    const seats = Array.isArray(t.seats) ? t.seats : [];
    if (t.phase === "playing" && seats[t.currentTurnSeatIndex]?.playerId === playerId) {
      return typeof t.turnDeadlineMs === "number" ? t.turnDeadlineMs : null;
    }
    if (
      (t.phase === "betting" || t.phase === "settled") &&
      seats.some((s) => s?.playerId === playerId && (!s.isReady || t.phase === "settled"))
    ) {
      return typeof t.betDeadlineMs === "number" ? t.betDeadlineMs : null;
    }
    return null;
  };
  let best = checkTarget(state);
  for (const ct of Object.values(state.customTables || {})) {
    if (!ct || ct.status === "closed") continue;
    const d = checkTarget(ct);
    if (d !== null && (best === null || d < best)) {
      best = d;
    }
  }
  return best;
}
