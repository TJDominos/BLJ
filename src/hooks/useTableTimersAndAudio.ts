import React, { useEffect, useRef } from 'react';
import { useGameStore, type Table, type User } from '@/store/gameStore';
import {
  useUIStore,
  selectActionCountdown,
  selectConfirmAction,
  selectDealCountdown,
  selectIsMuted,
  selectRecentWinAmount,
} from '@/store/uiStore';
import { isRandseedRoomConnected } from '@/lib/randseedRuntime';
import { soundManager } from '@/lib/sounds';

export interface TableTimersAndAudioOptions {
  table: Table | undefined;
  currentUser: User | null;
  isTournament: boolean;
  effectiveIsShuffling: boolean;
  isRoundSettlingRevealPending: boolean;
  isActiveTurnDealRevealed: boolean;
  seatsSignature: string;
  mySeats: number[];
  mySeatsKey: string;
  isDealing: boolean;
  isPlacingBetRef: React.MutableRefObject<boolean>;
  seatActionInFlightRef: React.MutableRefObject<boolean>;
  onDealCountdownZero: (mySeats: number[]) => Promise<void>;
}

export function useTableTimersAndAudio({
  table,
  currentUser,
  isTournament,
  effectiveIsShuffling,
  isRoundSettlingRevealPending,
  isActiveTurnDealRevealed,
  seatsSignature,
  mySeats,
  mySeatsKey,
  isDealing,
  isPlacingBetRef,
  seatActionInFlightRef,
  onDealCountdownZero,
}: TableTimersAndAudioOptions) {
  const disconnectedPlayerIds = useGameStore((s) => s.disconnectedPlayerIds);
  const uiStore = useUIStore();
  const isMuted = useUIStore(selectIsMuted);
  const confirmAction = useUIStore(selectConfirmAction);
  const actionCountdown = useUIStore(selectActionCountdown);
  const dealCountdown = useUIStore(selectDealCountdown);
  const recentWinAmount = useUIStore(selectRecentWinAmount);

  const seatsContainerRef = useRef<HTMLDivElement>(null);
  const prevMySeatsKeyRef = useRef<string>(mySeatsKey);
  const prevActionSnapshot = useRef('');
  const countdownZeroFiredRef = useRef(false);
  const onDealCountdownZeroRef = useRef(onDealCountdownZero);
  onDealCountdownZeroRef.current = onDealCountdownZero;

  useEffect(() => {
    soundManager.setMuted(isMuted);
  }, [isMuted]);

  useEffect(() => {
    if (dealCountdown === null || dealCountdown > 0 || table?.status !== 'waiting') {
      countdownZeroFiredRef.current = false;
    }
  }, [dealCountdown, table?.status]);

  useEffect(() => {
    const justSatDown = prevMySeatsKeyRef.current === '' && mySeatsKey !== '';
    prevMySeatsKeyRef.current = mySeatsKey;

    if (table?.status === 'waiting') {
      if (isRoundSettlingRevealPending || effectiveIsShuffling) {
        countdownZeroFiredRef.current = false;
        if (dealCountdown !== null) {
          uiStore.setDealCountdown(null);
        }
        return;
      }

      const seatedPlayers = table.seats.filter((s) => s.userId !== null) || [];
      const allReady = seatedPlayers.length > 0 && seatedPlayers.every((s) => s.isReady);
      const minSeatsRequired = isTournament ? table.settings.tournament?.minSeats || 3 : 1;
      const meetsMinSeats = seatedPlayers.length >= minSeatsRequired;

      if (justSatDown && meetsMinSeats) {
        countdownZeroFiredRef.current = false;
        uiStore.setDealCountdown(table.settings.actionTimeLimit || 15);
      } else if (allReady && meetsMinSeats) {
        if (dealCountdown !== null) {
          countdownZeroFiredRef.current = false;
          uiStore.setDealCountdown(null);
        }
      } else if (dealCountdown === null && meetsMinSeats) {
        countdownZeroFiredRef.current = false;
        const targetSeconds =
          recentWinAmount?.won && recentWinAmount.seats && recentWinAmount.seats.length > 0
            ? (table.settings.actionTimeLimit || 15) + 3
            : table.settings.actionTimeLimit || 15;
        if (table.dealerHand) {
          const timer = setTimeout(() => {
            uiStore.setDealCountdown(targetSeconds);
          }, 900);
          return () => clearTimeout(timer);
        }
        uiStore.setDealCountdown(targetSeconds);
      } else if ((!meetsMinSeats || seatedPlayers.length === 0) && dealCountdown !== null) {
        countdownZeroFiredRef.current = false;
        uiStore.setDealCountdown(null);
      } else if (
        !isTournament &&
        dealCountdown === 0 &&
        countdownZeroFiredRef.current &&
        mySeats.length === 0 &&
        !isDealing &&
        !isPlacingBetRef.current
      ) {
        countdownZeroFiredRef.current = false;
        uiStore.setDealCountdown(null);
      }
    } else {
      countdownZeroFiredRef.current = false;
      uiStore.setDealCountdown(null);
    }
  }, [
    table?.status,
    Boolean(table?.dealerHand),
    dealCountdown,
    table?.settings.actionTimeLimit,
    table?.settings.tournament?.minSeats,
    recentWinAmount,
    seatsSignature,
    mySeats.length,
    mySeatsKey,
    isTournament,
    isDealing,
    isRoundSettlingRevealPending,
    effectiveIsShuffling,
  ]);

  useEffect(() => {
    if (confirmAction !== null || effectiveIsShuffling || isRoundSettlingRevealPending) return;

    if (dealCountdown !== null && dealCountdown > 0) {
      const isSeatedNotReady = table?.seats.some(
        (s) => s?.userId === currentUser?.id && !s.isReady
      );
      if (isSeatedNotReady && dealCountdown <= 6) {
        const myFirstSeatIdx = table?.seats.findIndex((s) => s?.userId === currentUser?.id);
        const pan =
          myFirstSeatIdx !== undefined && myFirstSeatIdx >= 0 && table && table.seats.length > 1
            ? (myFirstSeatIdx / (table.seats.length - 1)) * 2 - 1
            : 0;
        soundManager.playTick(pan);
      }
      const timer = setTimeout(
        () => uiStore.setDealCountdown(Math.max(0, dealCountdown - 1)),
        1000
      );
      return () => clearTimeout(timer);
    } else if (dealCountdown === 0 && table?.status === 'waiting') {
      if (countdownZeroFiredRef.current) return;
      const seatedPlayers = table.seats.filter((s) => s.userId !== null);
      if (seatedPlayers.length === 0) {
        uiStore.setDealCountdown(null);
        return;
      }
      if (isPlacingBetRef.current || isDealing || seatActionInFlightRef.current) {
        const timer = setTimeout(() => uiStore.setDealCountdown(1), 1000);
        return () => clearTimeout(timer);
      }
      const hasSeatedGraceWait =
        !isRandseedRoomConnected() ||
        seatedPlayers.some((s) => s.userId && disconnectedPlayerIds.includes(s.userId));
      if (hasSeatedGraceWait) {
        const timer = setTimeout(() => uiStore.setDealCountdown(1), 1000);
        return () => clearTimeout(timer);
      }

      countdownZeroFiredRef.current = true;
      void onDealCountdownZeroRef.current(mySeats).finally(() => {
        if (!table) return;
        const latest = useGameStore.getState().tables[table.id];
        const currentCd = useUIStore.getState().dealCountdown;
        if (latest && latest.status === 'waiting' && currentCd === 0) {
          const stillSeated = latest.seats.some((s) => s.userId !== null);
          if (!stillSeated) {
            countdownZeroFiredRef.current = false;
            uiStore.setDealCountdown(null);
          }
        }
      });
    }
  }, [
    dealCountdown,
    table?.id,
    table?.status,
    seatsSignature,
    mySeatsKey,
    confirmAction,
    disconnectedPlayerIds,
    effectiveIsShuffling,
    isRoundSettlingRevealPending,
    isDealing,
    currentUser?.id,
  ]);

  useEffect(() => {
    if (window.innerWidth >= 768) return;
    let targetSeatIdx = -1;
    if (table?.status === 'playing' && table.currentTurnIndex >= 0) {
      targetSeatIdx = table.currentTurnIndex;
    } else if (table?.status === 'waiting' && mySeats.length > 0) {
      targetSeatIdx = mySeats[0];
    }
    if (targetSeatIdx >= 0) {
      setTimeout(() => {
        const seatEl = document.getElementById(`seat-${targetSeatIdx}`);
        if (seatEl && seatsContainerRef.current) {
          const container = seatsContainerRef.current;
          const scrollLeft =
            seatEl.offsetLeft - container.offsetWidth / 2 + seatEl.offsetWidth / 2;
          container.scrollTo({ left: scrollLeft, behavior: 'smooth' });
        }
      }, 100);
    }
  }, [table?.status, table?.currentTurnIndex, table?.seats.length, mySeats]);

  useEffect(() => {
    if (table?.status === 'playing' && table.currentTurnIndex >= 0) {
      uiStore.setActionCountdown(table.settings.actionTimeLimit || 15);
    } else {
      uiStore.setActionCountdown(null);
    }
  }, [
    table?.status,
    table?.currentTurnIndex,
    table?.settings.actionTimeLimit,
    currentUser?.id,
    seatsSignature,
  ]);

  useEffect(() => {
    if (!isActiveTurnDealRevealed) return;
    if (actionCountdown !== null && actionCountdown > 0) {
      const isTurn =
        table?.status === 'playing' &&
        table.currentTurnIndex >= 0 &&
        table.seats[table.currentTurnIndex]?.userId === currentUser?.id;
      if (isTurn && actionCountdown <= 6) {
        const pan =
          table && table.seats.length > 1 && table.currentTurnIndex >= 0
            ? (table.currentTurnIndex / (table.seats.length - 1)) * 2 - 1
            : 0;
        soundManager.playTick(pan);
      }
      const timer = setTimeout(() => uiStore.setActionCountdown(actionCountdown - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [
    actionCountdown,
    isActiveTurnDealRevealed,
    table?.status,
    table?.id,
    table?.currentTurnIndex,
    currentUser?.id,
    seatsSignature,
  ]);

  useEffect(() => {
    if (!table || !currentUser) return;
    const isTurn =
      table.status === 'playing' &&
      table.currentTurnIndex >= 0 &&
      table.seats[table.currentTurnIndex]?.userId === currentUser.id;
    if (isTurn && isActiveTurnDealRevealed) {
      const snapshot = `${table.currentTurnIndex}`;
      if (prevActionSnapshot.current !== snapshot) {
        const pan =
          table.seats.length > 1 && table.currentTurnIndex >= 0
            ? (table.currentTurnIndex / (table.seats.length - 1)) * 2 - 1
            : 0;
        soundManager.playBell(pan);
        prevActionSnapshot.current = snapshot;
      }
    } else if (!isTurn) {
      prevActionSnapshot.current = '';
    }
  }, [
    table?.status,
    table?.currentTurnIndex,
    isActiveTurnDealRevealed,
    seatsSignature,
    currentUser?.id,
  ]);

  const scrollSeats = (dir: 'left' | 'right') => {
    seatsContainerRef.current?.scrollBy({
      left: dir === 'left' ? -150 : 150,
      behavior: 'smooth',
    });
  };

  return { seatsContainerRef, scrollSeats };
}
