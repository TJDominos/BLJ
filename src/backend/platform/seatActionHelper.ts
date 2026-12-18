import type { PlayingCard, SeatActionEvent, SeatActionKind } from "../../types/blackjack";
import type { RoomSeatState } from "./types";

export function recordSeatAction(
  seat: RoomSeatState,
  kind: SeatActionKind,
  amount?: number,
  sideBetTotal?: number
): void {
  const prevSeq = seat.lastAction?.seq ?? 0;
  const nextEvent: SeatActionEvent = {
    kind,
    seq: prevSeq + 1,
    ...(typeof amount === "number" && Number.isFinite(amount) && amount > 0
      ? { amount: Math.round(amount * 100) / 100 }
      : {}),
    ...(typeof sideBetTotal === "number" && Number.isFinite(sideBetTotal) && sideBetTotal > 0
      ? { sideBetTotal: Math.round(sideBetTotal * 100) / 100 }
      : {}),
  };
  seat.lastAction = nextEvent;
}

export function projectPublicSeatState(
  s: RoomSeatState,
  playerNames: Record<string, string>,
  playerAvatars: Record<string, string>,
  hideSecretBets: boolean
) {
  const projectedAction: SeatActionEvent | null = s.lastAction
    ? hideSecretBets && s.lastAction.kind === "bet"
      ? { kind: "bet", seq: s.lastAction.seq }
      : {
          kind: s.lastAction.kind,
          seq: s.lastAction.seq,
          ...(typeof s.lastAction.amount === "number" ? { amount: s.lastAction.amount } : {}),
          ...(typeof s.lastAction.sideBetTotal === "number"
            ? { sideBetTotal: s.lastAction.sideBetTotal }
            : {}),
        }
    : null;

  return {
    seatIndex: s.seatIndex,
    playerId: s.playerId,
    name: s.playerId ? playerNames[s.playerId] || s.playerId : undefined,
    avatar: s.playerId ? playerAvatars[s.playerId] : undefined,
    isReady: s.isReady,
    isAgentSeat: Boolean(s.isAgentSeat),
    isSplitHand: s.isSplitHand,
    originalSeatIndex: s.originalSeatIndex,
    lastAction: projectedAction,
    hand: s.hand
      ? {
          cards: s.hand.cards as PlayingCard[],
          bet: hideSecretBets ? 0 : s.hand.bet,
          insuranceBet: s.hand.insuranceBet,
          sideBets: hideSecretBets ? { pair: 0, twentyOnePlusThree: 0 } : s.hand.sideBets,
          sideBetPairWon: s.hand.sideBetPairWon,
          sideBetPlus3Won: s.hand.sideBetPlus3Won,
          isDoubled: Boolean(s.hand.isDoubled),
          status: s.hand.status,
          score: s.hand.score,
        }
      : null,
  };
}
