import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useGameStore, type Table, type User } from '@/store/gameStore';
import {
  useUIStore,
  selectIsShuffling,
  selectRecentWinAmount,
} from '@/store/uiStore';
import {
  computeActiveDealtSeatOrder,
  useDealRevealedSeats,
} from '@/components/blackjack/DelayedScore';
import { evaluateSettledRoundWin } from '@/components/blackjack/WinAnimation';
import { soundManager } from '@/lib/sounds';
import {
  computeDealerRevealDurationMs,
  useDealerRevealSequence,
} from './useDealerRevealSequence';
import { didSettlementFollowPlayerCardAction } from '@/utils/actionDealPacing';
import { useTableBetControls } from './useTableBetControls';
import { useTableTimersAndAudio } from './useTableTimersAndAudio';

export const SHUFFLE_ANIMATION_MS = 3200;

export interface BlackjackTableLifecycleOptions {
  table: Table | undefined;
  currentUser: User | null;
  isTournament: boolean;
  isPrivateSession?: boolean;
  myUserBal: number;
  isDealing: boolean;
  isPlacingBetRef: React.MutableRefObject<boolean>;
  seatActionInFlightRef: React.MutableRefObject<boolean>;
  onDealCountdownZero: (mySeats: number[]) => Promise<void>;
}

export function useBlackjackTableLifecycle({
  table,
  currentUser,
  isTournament,
  isPrivateSession = false,
  myUserBal,
  isDealing,
  isPlacingBetRef,
  seatActionInFlightRef,
  onDealCountdownZero,
}: BlackjackTableLifecycleOptions) {
  const uiStore = useUIStore();
  const isShuffling = useUIStore(selectIsShuffling);
  const recentWinAmount = useUIStore(selectRecentWinAmount);

  const [holdCardsForShuffle, setHoldCardsForShuffle] = useState(false);
  const [isRoundSettlingRevealPending, setIsRoundSettlingRevealPending] = useState(false);
  const [isInitialDealSettlementReveal, setIsInitialDealSettlementReveal] = useState(false);
  const [isShowingSettledResult, setIsShowingSettledResult] = useState(false);
  const [dealerDealEpoch, setDealerDealEpoch] = useState(0);

  const settleRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settledResultTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const winClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shuffleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousTableId = useRef<string | undefined>(table?.id);
  const previousShuffleSeq = useRef<number | undefined>(table?.shuffleSeq);
  const previousDeckLength = useRef(table?.deck?.length || 0);
  const previousStatus = useRef(table?.status);
  const previousRoundsPlayed = useRef<number | undefined>(table?.roundsPlayed);
  const isResolvingRef = useRef(false);
  const lastHandledRoundIdRef = useRef<string | null>(table?.lastRoundSummary?.roundId ?? null);

  const isPendingShuffleFrame = Boolean(
    table &&
      previousTableId.current === table.id &&
      ((typeof table.shuffleSeq === 'number' &&
        previousShuffleSeq.current !== undefined &&
        table.shuffleSeq > previousShuffleSeq.current) ||
        (table.shuffleSeq === undefined &&
          previousDeckLength.current > 0 &&
          (table.deck?.length || 0) > previousDeckLength.current))
  );
  const isPendingNewDealShuffle =
    isPendingShuffleFrame &&
    (previousStatus.current !== 'playing' ||
      (previousRoundsPlayed.current !== undefined &&
        (table?.roundsPlayed || 0) > previousRoundsPlayed.current));
  const effectiveIsShuffling = isShuffling || isPendingShuffleFrame;
  const shouldHoldDealtCards = (isShuffling && holdCardsForShuffle) || isPendingNewDealShuffle;

  const activeDealtSeatOrder = useMemo(
    () => computeActiveDealtSeatOrder(table?.seats, table?.turnOrder),
    [table?.seats, table?.turnOrder]
  );
  const activeDealtCount = Math.max(1, activeDealtSeatOrder.length);

  const isSeatDealRevealed = useDealRevealedSeats(
    table?.status,
    activeDealtSeatOrder,
    shouldHoldDealtCards
  );

  const seatsSignature = useMemo(
    () =>
      table?.seats
        .map(
          (s, idx) =>
            `${idx}:${s.userId || ''}:${s.isReady ? 1 : 0}:${s.isSplitHand ? 1 : 0}:${s.isAgentSeat ? 1 : 0}:${s.hand?.status || ''}:${s.hand?.cards?.length || 0}:${s.hand?.bet || 0}`
        )
        .join('|') || '',
    [table?.seats]
  );

  const mySeats = useMemo(
    () =>
      table?.seats
        .map((s, i) =>
          s.userId === currentUser?.id && !s.isSplitHand && (isTournament || !s.isAgentSeat)
            ? i
            : -1
        )
        .filter((i) => i >= 0) || [],
    [seatsSignature, currentUser?.id, isTournament]
  );
  const mySeatsKey = mySeats.join(',');

  const isRoundJustSettled = Boolean(
    table &&
      table.status === 'waiting' &&
      (previousStatus.current === 'playing' ||
        (previousRoundsPlayed.current !== undefined &&
          (table.roundsPlayed || 0) > previousRoundsPlayed.current))
  );
  const wasInitialDealOnJustSettled = Boolean(
    isRoundJustSettled && previousStatus.current !== 'playing'
  );

  if (table?.status === 'playing') {
    isResolvingRef.current = false;
  } else if (isRoundJustSettled && recentWinAmount === null) {
    isResolvingRef.current = true;
  } else if (recentWinAmount !== null || !isRoundSettlingRevealPending) {
    isResolvingRef.current = false;
  }

  const effectiveSettlingRevealPending =
    isRoundSettlingRevealPending || isRoundJustSettled || isResolvingRef.current;
  const effectiveInitialDealSettlementReveal =
    isInitialDealSettlementReveal || wasInitialDealOnJustSettled;

  const displayDealerHand = useDealerRevealSequence({
    table,
    activeDealtCount,
    shouldHoldDealtCards,
    isRoundJustSettled,
    wasInitialDealOnJustSettled,
    isRoundSettlingRevealPending: effectiveSettlingRevealPending,
  });

  useEffect(() => {
    return () => {
      if (shuffleTimerRef.current) clearTimeout(shuffleTimerRef.current);
      if (settleRevealTimerRef.current) clearTimeout(settleRevealTimerRef.current);
      if (settledResultTimerRef.current) clearTimeout(settledResultTimerRef.current);
      if (winClearTimerRef.current) clearTimeout(winClearTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!table) return;
    if (previousTableId.current !== table.id) {
      previousTableId.current = table.id;
      previousShuffleSeq.current = table.shuffleSeq;
      previousDeckLength.current = table.deck?.length || 0;
      if (shuffleTimerRef.current) {
        clearTimeout(shuffleTimerRef.current);
        shuffleTimerRef.current = null;
      }
      if (settledResultTimerRef.current) {
        clearTimeout(settledResultTimerRef.current);
        settledResultTimerRef.current = null;
      }
      uiStore.setIsShuffling(false);
      setHoldCardsForShuffle(false);
      setIsShowingSettledResult(false);
      setIsInitialDealSettlementReveal(false);
      return;
    }

    const seqIncreased =
      typeof table.shuffleSeq === 'number' &&
      previousShuffleSeq.current !== undefined &&
      table.shuffleSeq > previousShuffleSeq.current;
    const legacyDeckRefilled =
      table.shuffleSeq === undefined &&
      previousDeckLength.current > 0 &&
      (table.deck?.length || 0) > previousDeckLength.current;

    if (seqIncreased || legacyDeckRefilled) {
      const isNewDealShuffle =
        previousStatus.current !== 'playing' ||
        (previousRoundsPlayed.current !== undefined &&
          (table.roundsPlayed || 0) > previousRoundsPlayed.current);
      soundManager.playShuffle();
      uiStore.setIsShuffling(true);
      setHoldCardsForShuffle(isNewDealShuffle);
      if (shuffleTimerRef.current) clearTimeout(shuffleTimerRef.current);
      shuffleTimerRef.current = setTimeout(() => {
        shuffleTimerRef.current = null;
        uiStore.setIsShuffling(false);
        setHoldCardsForShuffle(false);
      }, SHUFFLE_ANIMATION_MS);
    }

    previousShuffleSeq.current = table.shuffleSeq;
    previousDeckLength.current = table.deck?.length || 0;
  }, [table?.id, table?.shuffleSeq, table?.deck?.length]);

  useEffect(() => {
    if (shouldHoldDealtCards) return;
    if (table?.status === 'playing') {
      if (previousStatus.current !== 'playing') {
        setDealerDealEpoch((epoch) => epoch + 1);
      }
      if (settleRevealTimerRef.current) {
        clearTimeout(settleRevealTimerRef.current);
        settleRevealTimerRef.current = null;
      }
      if (settledResultTimerRef.current) {
        clearTimeout(settledResultTimerRef.current);
        settledResultTimerRef.current = null;
      }
      isResolvingRef.current = false;
      setIsRoundSettlingRevealPending(false);
      setIsInitialDealSettlementReveal(false);
      setIsShowingSettledResult(false);
    } else if (!table?.dealerHand) {
      if (settledResultTimerRef.current) {
        clearTimeout(settledResultTimerRef.current);
        settledResultTimerRef.current = null;
      }
      setIsShowingSettledResult(false);
    }
    const settledNow =
      table &&
      table.status === 'waiting' &&
      (previousStatus.current === 'playing' ||
        (previousRoundsPlayed.current !== undefined &&
          (table.roundsPlayed || 0) > previousRoundsPlayed.current));
    if (settledNow) {
      const wasInitialDealSettlement = previousStatus.current !== 'playing';
      if (wasInitialDealSettlement) {
        setDealerDealEpoch((epoch) => epoch + 1);
      }
      const dealerCardsCount = table.dealerHand?.cards?.length || 2;
      const followedPlayerCardAction =
        !wasInitialDealSettlement &&
        didSettlementFollowPlayerCardAction(table.seats, table.turnOrder);
      const revealDelayMs = computeDealerRevealDurationMs(
        dealerCardsCount,
        wasInitialDealSettlement,
        activeDealtCount,
        followedPlayerCardAction
      );

      isResolvingRef.current = true;
      setIsRoundSettlingRevealPending(true);
      setIsInitialDealSettlementReveal(wasInitialDealSettlement);
      setIsShowingSettledResult(true);
      if (settleRevealTimerRef.current) clearTimeout(settleRevealTimerRef.current);
      if (settledResultTimerRef.current) clearTimeout(settledResultTimerRef.current);
      const tableSnapshot = table;
      const prevHandledRoundId = lastHandledRoundIdRef.current;
      settleRevealTimerRef.current = setTimeout(() => {
        settleRevealTimerRef.current = null;
        isResolvingRef.current = false;
        setIsRoundSettlingRevealPending(false);
        setIsInitialDealSettlementReveal(false);
        const latestTable = useGameStore.getState().tables[tableSnapshot.id] || tableSnapshot;
        const outcome = evaluateSettledRoundWin(latestTable, currentUser?.id, prevHandledRoundId);
        lastHandledRoundIdRef.current = outcome.roundKey;

        const resultHoldMs = latestTable.seats.length * 150 + 5500;
        if (settledResultTimerRef.current) clearTimeout(settledResultTimerRef.current);
        settledResultTimerRef.current = setTimeout(() => {
          settledResultTimerRef.current = null;
          setIsShowingSettledResult(false);
        }, resultHoldMs);

        if (!outcome.participated) {
          uiStore.setRecentWinAmount(null);
          return;
        }

        if (outcome.myWon || outcome.myPushed) {
          uiStore.setRecentWinAmount({
            amount: outcome.displayAmount,
            won: outcome.myWon,
            seats: outcome.winningSeats,
          });
          if (winClearTimerRef.current) clearTimeout(winClearTimerRef.current);
          winClearTimerRef.current = setTimeout(() => {
            winClearTimerRef.current = null;
            uiStore.setRecentWinAmount(null);
          }, resultHoldMs);
        } else {
          uiStore.setRecentWinAmount(null);
        }

        const pan =
          latestTable.seats.length > 1
            ? (outcome.primarySeatIndex / (latestTable.seats.length - 1)) * 2 - 1
            : 0;
        if (outcome.myWon) {
          soundManager.playWin(pan);
        } else if (!outcome.myPushed) {
          soundManager.playLose(pan);
        }
      }, revealDelayMs);
    }
    previousStatus.current = table?.status;
    previousRoundsPlayed.current = table?.roundsPlayed;
  }, [
    table?.status,
    table?.id,
    table?.roundsPlayed,
    Boolean(table?.dealerHand),
    seatsSignature,
    shouldHoldDealtCards,
    currentUser?.id,
  ]);

  const activeTurnSeatForEffects =
    table?.status === 'playing' && table.currentTurnIndex >= 0
      ? table.seats[table.currentTurnIndex]
      : undefined;
  const isActiveTurnDealRevealed =
    table?.status === 'playing' && table.currentTurnIndex >= 0
      ? isSeatDealRevealed(table.currentTurnIndex, activeTurnSeatForEffects?.originalSeatIndex)
      : true;

  const { seatsContainerRef, scrollSeats } = useTableTimersAndAudio({
    table,
    currentUser,
    isTournament,
    effectiveIsShuffling,
    isRoundSettlingRevealPending: effectiveSettlingRevealPending,
    isActiveTurnDealRevealed,
    seatsSignature,
    mySeats,
    mySeatsKey,
    isDealing,
    isPlacingBetRef,
    seatActionInFlightRef,
    onDealCountdownZero,
  });

  const betControls = useTableBetControls({
    table,
    currentUser,
    isTournament,
    isPrivateSession,
    myUserBal,
    mySeats,
  });

  return {
    seatsContainerRef,
    isResolvingRef,
    effectiveIsShuffling,
    shouldHoldDealtCards,
    isRoundSettlingRevealPending: effectiveSettlingRevealPending,
    isInitialDealSettlementReveal: effectiveInitialDealSettlementReveal,
    isShowingSettledResult,
    dealerDealEpoch,
    displayDealerHand,
    activeDealtSeatOrder,
    activeDealtCount,
    isSeatDealRevealed,
    isActiveTurnDealRevealed,
    seatsSignature,
    mySeats,
    mySeatsKey,
    scrollSeats,
    ...betControls,
  };
}

export type BlackjackTableLifecycleResult = ReturnType<typeof useBlackjackTableLifecycle>;
