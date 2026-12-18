import type { SeatActionKind, Table } from '@/types/blackjack';

export const CARD_DEAL_STEP_SEC = 0.36;
export const CARD_DEAL_STEP_MS = 360;
export const CARD_LAND_BUFFER_MS = 380;
export const DEALER_DRAW_STEP_MULTIPLIER = 1.85;

/** Lead-in beat so the player's BET callout registers visibly before pass-1 card 1 leaves the shoe. */
export const INITIAL_DEAL_ACTION_LEAD_MS = 420;

/** Lead-in beat so HIT / DOUBLE / SPLIT callouts appear clearly BEFORE the new card launches from the shoe. */
export const ACTION_CARD_DEAL_LEAD_MS = 480;

/** Flight duration from card launch to landing/score reveal for single action-dealt cards. */
export const ACTION_CARD_LAND_MS = 340;

/** Stagger between Split Hand 1's new card and Split Hand 2's new card. */
export const SPLIT_SECOND_HAND_STAGGER_MS = 340;

/** Pause after STAND / AUTO STAND before the dealer flips the hole card. */
export const DEALER_HOLE_FLIP_DELAY_MS = 640;

/** Pause after a settling HIT / DOUBLE / SPLIT so the player's card lands before the dealer flips. */
export const DEALER_HOLE_FLIP_AFTER_PLAYER_CARD_MS =
  ACTION_CARD_DEAL_LEAD_MS + ACTION_CARD_LAND_MS + 280;

export interface PlayerCardDealDelayParams {
  cardIndex: number;
  cardsLength: number;
  seatDealRank: number;
  activeDealtCount: number;
  isSplitHandSeat: boolean;
  isSecondarySplitSlot: boolean;
  lastActionKind?: SeatActionKind | null;
}

export function isCardDealingActionKind(kind?: SeatActionKind | null): boolean {
  return kind === 'hit' || kind === 'double' || kind === 'split';
}

export function computePlayerCardDealDelayMs({
  cardIndex,
  cardsLength,
  seatDealRank,
  activeDealtCount,
  isSplitHandSeat,
  isSecondarySplitSlot,
  lastActionKind,
}: PlayerCardDealDelayParams): number {
  if (cardIndex >= 2) {
    if (
      (lastActionKind === 'hit' || lastActionKind === 'double') &&
      cardIndex === cardsLength - 1
    ) {
      return ACTION_CARD_DEAL_LEAD_MS;
    }
    return 0;
  }

  if (isSplitHandSeat) {
    if (cardIndex === 0) return 0;
    return isSecondarySplitSlot
      ? ACTION_CARD_DEAL_LEAD_MS + SPLIT_SECOND_HAND_STAGGER_MS
      : ACTION_CARD_DEAL_LEAD_MS;
  }

  return (
    INITIAL_DEAL_ACTION_LEAD_MS +
    (cardIndex * (activeDealtCount + 1) + seatDealRank) * CARD_DEAL_STEP_MS
  );
}

export function computeDealerCardDealDelayMs(
  cardIndex: number,
  activeDealtCount: number
): number {
  if (cardIndex < 2) {
    return (
      INITIAL_DEAL_ACTION_LEAD_MS +
      (cardIndex * (activeDealtCount + 1) + activeDealtCount) * CARD_DEAL_STEP_MS
    );
  }
  return 0;
}

export interface PlayerScoreRevealDelayParams {
  cardsLength: number;
  isSplitHandSeat: boolean;
  isSecondarySplitSlot: boolean;
  lastActionKind?: SeatActionKind | null;
}

export function computePlayerScoreRevealDelayMs({
  cardsLength,
  isSplitHandSeat,
  isSecondarySplitSlot,
  lastActionKind,
}: PlayerScoreRevealDelayParams): number | undefined {
  if (cardsLength > 2 && (lastActionKind === 'hit' || lastActionKind === 'double')) {
    return ACTION_CARD_DEAL_LEAD_MS + ACTION_CARD_LAND_MS;
  }
  if (isSplitHandSeat && cardsLength === 2 && lastActionKind === 'split') {
    const dealStart = isSecondarySplitSlot
      ? ACTION_CARD_DEAL_LEAD_MS + SPLIT_SECOND_HAND_STAGGER_MS
      : ACTION_CARD_DEAL_LEAD_MS;
    return dealStart + ACTION_CARD_LAND_MS;
  }
  return undefined;
}

/**
 * Determines whether the final human action before round settlement dealt a card
 * (HIT bust/21, DOUBLE, or SPLIT auto-stand) so the dealer waits for that card
 * to launch and land before flipping the hole card.
 */
export function didSettlementFollowPlayerCardAction(
  seats: Table['seats'] | undefined,
  turnOrder?: number[]
): boolean {
  if (!Array.isArray(seats) || seats.length === 0) return false;
  const order =
    Array.isArray(turnOrder) && turnOrder.length > 0
      ? turnOrder
      : Array.from({ length: seats.length }, (_, i) => seats.length - 1 - i);

  for (let i = order.length - 1; i >= 0; i--) {
    const idx = order[i];
    const seat = seats[idx];
    if (!seat || !seat.userId || !seat.hand) continue;
    const kind = seat.lastAction?.kind;
    if (!kind) continue;
    return isCardDealingActionKind(kind);
  }
  return false;
}
