import React, { useState, useEffect } from 'react';
import {
  CARD_DEAL_STEP_MS,
  CARD_DEAL_STEP_SEC,
  CARD_LAND_BUFFER_MS,
  DEALER_DRAW_STEP_MULTIPLIER,
  INITIAL_DEAL_ACTION_LEAD_MS,
} from '@/utils/actionDealPacing';

export {
  CARD_DEAL_STEP_SEC,
  CARD_DEAL_STEP_MS,
  CARD_LAND_BUFFER_MS,
  DEALER_DRAW_STEP_MULTIPLIER,
};

/**
 * Computes the exact sequential dealing order of occupied seats that have cards in this round,
 * matching a real casino table: Seat 1 (far right, seats.length - 1) -> Seat 7 (far left, 0),
 * skipping empty seats (or respecting server VRF turnOrder when table uses Random order).
 */
export function computeActiveDealtSeatOrder(
  seats: Array<{ userId: string | null; hand: any; isSplitHand?: boolean }> | undefined,
  turnOrder?: number[]
): number[] {
  if (!Array.isArray(seats) || seats.length === 0) return [];
  const baseOrder =
    Array.isArray(turnOrder) && turnOrder.length === seats.length
      ? turnOrder
      : Array.from({ length: seats.length }, (_, i) => seats.length - 1 - i);

  const ordered: number[] = [];
  const seen = new Set<number>();

  for (const idx of baseOrder) {
    if (seen.has(idx) || idx < 0 || idx >= seats.length) continue;
    seen.add(idx);
    const s = seats[idx];
    if (s && s.userId && s.hand && !s.isSplitHand) {
      ordered.push(idx);
    }
  }

  for (let idx = seats.length - 1; idx >= 0; idx--) {
    if (seen.has(idx)) continue;
    const s = seats[idx];
    if (s && s.userId && s.hand && !s.isSplitHand) {
      ordered.push(idx);
    }
  }

  return ordered;
}

/**
 * Total ms until the final card of the 2-pass casino deal (Dealer's 2nd hole card) lands.
 * Pass 1: N active seats (0..N-1) -> Dealer upcard (N)
 * Pass 2: N active seats (N+1..2N) -> Dealer hole card (2N+1)
 */
export function getInitialDealTotalMs(activeDealtCount: number): number {
  const n = Math.max(1, activeDealtCount);
  return INITIAL_DEAL_ACTION_LEAD_MS + (2 * n + 1) * CARD_DEAL_STEP_MS + CARD_LAND_BUFFER_MS;
}

export interface DelayedScoreProps {
  score: number;
  cardsLength: number;
  totalSeats: number;
  seatIdx?: number;
  dealRank?: number;
  activeDealtCount?: number;
  isDealer?: boolean;
  tableStatus?: string;
  isSplitHand?: boolean;
  forceInitialDealDelay?: boolean;
  explicitDelayMs?: number;
}

export const DelayedScore: React.FC<DelayedScoreProps> = ({
  score,
  cardsLength,
  totalSeats,
  seatIdx = 0,
  dealRank,
  activeDealtCount,
  isDealer = false,
  tableStatus = 'playing',
  isSplitHand = false,
  forceInitialDealDelay = false,
  explicitDelayMs,
}) => {
  const [displayedScore, setDisplayedScore] = useState<number | string>(score);

  useEffect(() => {
    let delay = 0;
    const n = Math.max(1, activeDealtCount ?? totalSeats);
    const rank =
      typeof dealRank === 'number' && dealRank >= 0
        ? dealRank
        : Math.max(0, Math.min(n - 1, totalSeats - 1 - seatIdx));

    if (typeof explicitDelayMs === 'number' && explicitDelayMs > 0) {
      delay = explicitDelayMs;
    } else if (isSplitHand) {
      delay = cardsLength <= 2 && tableStatus === 'playing' ? 280 : 0;
    } else if (cardsLength <= 2 && (tableStatus === 'playing' || forceInitialDealDelay)) {
      setDisplayedScore("");
      if (isDealer) {
        // Reveal dealer's visible score right after the dealer's 2nd card lands
        delay = INITIAL_DEAL_ACTION_LEAD_MS + (2 * n + 1) * CARD_DEAL_STEP_MS + CARD_LAND_BUFFER_MS;
      } else {
        // Reveal each seated player's score right after their 2nd card lands
        delay = INITIAL_DEAL_ACTION_LEAD_MS + ((n + 1) + rank) * CARD_DEAL_STEP_MS + CARD_LAND_BUFFER_MS;
      }
    } else {
      delay = 0;
    }

    const timeout = setTimeout(() => {
      setDisplayedScore(score);
    }, delay);

    return () => clearTimeout(timeout);
  }, [
    score,
    cardsLength,
    seatIdx,
    totalSeats,
    dealRank,
    activeDealtCount,
    isDealer,
    tableStatus,
    isSplitHand,
    forceInitialDealDelay,
    explicitDelayMs,
  ]);

  return (
    <>{displayedScore !== "" && displayedScore !== 0 ? displayedScore : ""}</>
  );
};

/**
 * Tracks when the full authentic 2-pass casino deal finishes so player turn HUDs,
 * side-bet outcomes, and action countdowns only activate after all initial cards
 * (Seat 1 -> Seat N -> Dealer, twice) have landed.
 */
export function useDealRevealedSeats(
  tableStatus: string | undefined,
  activeDealtOrder: number[],
  holdReveal: boolean = false
): (seatIdx: number, originalSeatIndex?: number) => boolean {
  const [revealedSeats, setRevealedSeats] = useState<Record<number, boolean>>({});
  // Start revealed when mounting mid-hand (unless holding for a shoe shuffle) so turn HUD is never stuck hidden
  const [allInitialDealt, setAllInitialDealt] = useState<boolean>(!holdReveal);
  const prevStatusRef = React.useRef<string | undefined>(tableStatus);
  const revealDeadlineRef = React.useRef<number | null>(null);
  const seatDeadlinesRef = React.useRef<Record<number, number>>({});

  const isTransitioningIntoPlay =
    tableStatus === 'playing' && prevStatusRef.current !== 'playing';
  const isJustStartingPlay = holdReveal || isTransitioningIntoPlay;

  const orderKey = activeDealtOrder.join(',');

  useEffect(() => {
    if (holdReveal) {
      if (tableStatus === 'playing') {
        revealDeadlineRef.current = null;
        seatDeadlinesRef.current = {};
        setRevealedSeats({});
        setAllInitialDealt(false);
      }
      return;
    }

    if (tableStatus !== 'playing') {
      prevStatusRef.current = tableStatus;
      revealDeadlineRef.current = null;
      seatDeadlinesRef.current = {};
      setAllInitialDealt(true);
      return;
    }

    const now = Date.now();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const order = activeDealtOrder.length > 0 ? activeDealtOrder : [0];
    const n = order.length;

    if (prevStatusRef.current !== 'playing') {
      prevStatusRef.current = 'playing';
      const seatDeadlines: Record<number, number> = {};
      order.forEach((sIdx, rank) => {
        seatDeadlines[sIdx] =
          now + INITIAL_DEAL_ACTION_LEAD_MS + ((n + 1) + rank) * CARD_DEAL_STEP_MS + CARD_LAND_BUFFER_MS;
      });
      seatDeadlinesRef.current = seatDeadlines;
      revealDeadlineRef.current = now + getInitialDealTotalMs(n);
      setRevealedSeats({});
      setAllInitialDealt(false);
    }

    if (revealDeadlineRef.current !== null) {
      for (const [rawIdx, deadline] of Object.entries(seatDeadlinesRef.current)) {
        const sIdx = Number(rawIdx);
        const remainingSeatMs = Math.max(0, Number(deadline) - now);
        const seatTimer = setTimeout(() => {
          setRevealedSeats((prev) => (prev[sIdx] ? prev : { ...prev, [sIdx]: true }));
        }, remainingSeatMs);
        timers.push(seatTimer);
      }

      const remainingTotalMs = Math.max(0, revealDeadlineRef.current - now);
      const fullDealTimer = setTimeout(() => {
        revealDeadlineRef.current = null;
        setAllInitialDealt(true);
      }, remainingTotalMs);
      timers.push(fullDealTimer);
    } else if (!allInitialDealt) {
      setAllInitialDealt(true);
    }

    return () => {
      timers.forEach(clearTimeout);
    };
  }, [tableStatus, orderKey, holdReveal, allInitialDealt]);

  return (seatIdx: number, originalSeatIndex?: number) => {
    if (holdReveal) return false;
    if (tableStatus !== 'playing') return true;
    if (isJustStartingPlay) return false;
    const lookupIdx = originalSeatIndex !== undefined ? originalSeatIndex : seatIdx;
    return allInitialDealt && Boolean(revealedSeats[lookupIdx] || allInitialDealt);
  };
}
