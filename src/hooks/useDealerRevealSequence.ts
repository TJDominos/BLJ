import { useEffect, useMemo, useRef, useState } from 'react';
import type { Hand, PlayingCard, Table } from '@/store/gameStore';
import { getInitialDealTotalMs } from '@/components/blackjack/DelayedScore';
import {
  DEALER_HOLE_FLIP_AFTER_PLAYER_CARD_MS,
  DEALER_HOLE_FLIP_DELAY_MS,
  didSettlementFollowPlayerCardAction,
} from '@/utils/actionDealPacing';

export { DEALER_HOLE_FLIP_DELAY_MS };
export const DEALER_EXTRA_CARD_STEP_MS = 900;
export const DEALER_CARD_SCORE_SETTLE_MS = 440;
export const DEALER_FINAL_RESULT_PAUSE_MS = 850;

export function calculateVisibleBlackjackScore(cards: PlayingCard[]): number {
  let total = 0;
  let aces = 0;
  for (const card of cards) {
    if (!card || card.isHidden) continue;
    if (card.value === 'A') {
      total += 11;
      aces += 1;
    } else if (card.value === 'K' || card.value === 'Q' || card.value === 'J' || card.value === '10') {
      total += 10;
    } else {
      const n = Number(card.value);
      if (Number.isFinite(n)) total += n;
    }
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  return total;
}

export function computeDealerRevealDurationMs(
  dealerCardsCount: number,
  wasInitialDealSettlement: boolean,
  activeDealtCount: number,
  followedPlayerCardAction: boolean = false
): number {
  const count = Math.max(2, dealerCardsCount);
  const flipAtMs = wasInitialDealSettlement
    ? getInitialDealTotalMs(activeDealtCount) + 320
    : followedPlayerCardAction
    ? DEALER_HOLE_FLIP_AFTER_PLAYER_CARD_MS
    : DEALER_HOLE_FLIP_DELAY_MS;
  if (count <= 2) {
    return flipAtMs + DEALER_FINAL_RESULT_PAUSE_MS;
  }
  const extraDraws = count - 2;
  const lastDrawStartMs = flipAtMs + extraDraws * DEALER_EXTRA_CARD_STEP_MS;
  return lastDrawStartMs + DEALER_CARD_SCORE_SETTLE_MS + DEALER_FINAL_RESULT_PAUSE_MS;
}

interface DealerRevealStage {
  roundKey: string;
  holeRevealed: boolean;
  visibleCardCount: number;
  scoredCardCount: number;
  done: boolean;
}

export interface DealerRevealSequenceOptions {
  table: Table | undefined;
  activeDealtCount: number;
  shouldHoldDealtCards: boolean;
  isRoundJustSettled: boolean;
  wasInitialDealOnJustSettled: boolean;
  isRoundSettlingRevealPending: boolean;
}

/**
 * Steps through the dealer's hole-card flip and each extra drawn card one-by-one
 * with consistent casino cadence so cards never burst/speed up on Stand, and the
 * dealer's running score updates smoothly as each drawn card lands.
 */
export function useDealerRevealSequence({
  table,
  activeDealtCount,
  shouldHoldDealtCards,
  isRoundJustSettled,
  wasInitialDealOnJustSettled,
  isRoundSettlingRevealPending,
}: DealerRevealSequenceOptions): Hand | null {
  const [stage, setStage] = useState<DealerRevealStage | null>(null);
  const timersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const clearTimers = () => {
    for (const timer of timersRef.current) {
      clearTimeout(timer);
    }
    timersRef.current = [];
  };

  const roundKey = table
    ? `${table.id}:${table.roundsPlayed || 0}:${table.lastRoundSummary?.roundId || ''}`
    : '';

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, []);

  useEffect(() => {
    if (!table || shouldHoldDealtCards || table.status === 'playing' || !table.dealerHand) {
      clearTimers();
      setStage(null);
      return;
    }

    if (!isRoundJustSettled) {
      return;
    }

    const totalCards = table.dealerHand.cards?.length || 0;
    if (totalCards < 2) {
      clearTimers();
      setStage(null);
      return;
    }

    clearTimers();
    const initialStage: DealerRevealStage = {
      roundKey,
      holeRevealed: false,
      visibleCardCount: 2,
      scoredCardCount: 1,
      done: false,
    };
    setStage(initialStage);

    const followedPlayerCardAction =
      !wasInitialDealOnJustSettled &&
      didSettlementFollowPlayerCardAction(table.seats, table.turnOrder);
    const flipAtMs = wasInitialDealOnJustSettled
      ? getInitialDealTotalMs(activeDealtCount) + 320
      : followedPlayerCardAction
      ? DEALER_HOLE_FLIP_AFTER_PLAYER_CARD_MS
      : DEALER_HOLE_FLIP_DELAY_MS;

    const flipTimer = setTimeout(() => {
      setStage((prev) =>
        prev && prev.roundKey === roundKey
          ? { ...prev, holeRevealed: true, visibleCardCount: 2, scoredCardCount: 2 }
          : prev
      );
    }, flipAtMs);
    timersRef.current.push(flipTimer);

    for (let cardIdx = 2; cardIdx < totalCards; cardIdx++) {
      const drawAtMs = flipAtMs + (cardIdx - 1) * DEALER_EXTRA_CARD_STEP_MS;
      const targetCount = cardIdx + 1;

      const dealTimer = setTimeout(() => {
        setStage((prev) =>
          prev && prev.roundKey === roundKey
            ? { ...prev, holeRevealed: true, visibleCardCount: targetCount }
            : prev
        );
      }, drawAtMs);
      timersRef.current.push(dealTimer);

      const scoreTimer = setTimeout(() => {
        setStage((prev) =>
          prev && prev.roundKey === roundKey
            ? { ...prev, scoredCardCount: targetCount }
            : prev
        );
      }, drawAtMs + DEALER_CARD_SCORE_SETTLE_MS);
      timersRef.current.push(scoreTimer);
    }

    const doneAtMs = computeDealerRevealDurationMs(
      totalCards,
      wasInitialDealOnJustSettled,
      activeDealtCount,
      followedPlayerCardAction
    );
    const doneTimer = setTimeout(() => {
      setStage((prev) =>
        prev && prev.roundKey === roundKey
          ? {
              ...prev,
              holeRevealed: true,
              visibleCardCount: totalCards,
              scoredCardCount: totalCards,
              done: true,
            }
          : prev
      );
    }, doneAtMs);
    timersRef.current.push(doneTimer);
  }, [
    table?.id,
    table?.status,
    table?.roundsPlayed,
    Boolean(table?.dealerHand),
    shouldHoldDealtCards,
    isRoundJustSettled,
    wasInitialDealOnJustSettled,
    activeDealtCount,
    roundKey,
  ]);

  return useMemo(() => {
    if (!table?.dealerHand || shouldHoldDealtCards || table.dealerHand.cards.length === 0) {
      return null;
    }
    if (table.status === 'playing') {
      return table.dealerHand;
    }

    const activeStage: DealerRevealStage | null =
      stage && stage.roundKey === roundKey
        ? stage
        : isRoundJustSettled || isRoundSettlingRevealPending
        ? {
            roundKey,
            holeRevealed: false,
            visibleCardCount: Math.min(2, table.dealerHand.cards.length),
            scoredCardCount: 1,
            done: false,
          }
        : null;

    if (!activeStage || activeStage.done) {
      return table.dealerHand;
    }

    const slicedCards = table.dealerHand.cards
      .slice(0, Math.max(1, activeStage.visibleCardCount))
      .map((card, idx) =>
        idx === 1 && !activeStage.holeRevealed ? { ...card, isHidden: true } : card
      );

    const scoredCards = slicedCards.slice(0, Math.max(1, activeStage.scoredCardCount));
    const displayScore =
      activeStage.holeRevealed && activeStage.scoredCardCount >= table.dealerHand.cards.length
        ? table.dealerHand.score
        : calculateVisibleBlackjackScore(scoredCards);

    return {
      ...table.dealerHand,
      cards: slicedCards,
      score: displayScore,
      status: activeStage.holeRevealed ? 'playing' : table.dealerHand.status,
    };
  }, [
    table?.dealerHand,
    table?.status,
    shouldHoldDealtCards,
    stage,
    roundKey,
    isRoundJustSettled,
    isRoundSettlingRevealPending,
  ]);
}
