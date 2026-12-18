import React, { useEffect, useRef } from 'react';
import { useGameStore, type Table, type User } from '@/store/gameStore';
import {
  useUIStore,
  selectActionCountdown,
  selectConfirmAction,
  selectDealCountdown,
  selectIsMuted,
} from '@/store/uiStore';
import { isRandseedRoomConnected } from '@/lib/randseedRuntime';
import {
  computeDisplayedCountdownSeconds,
  getGlobalRoomClockAnchor,
  isValidServerTimeMs,
} from '@/lib/roomClock';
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

/**
 * Drives both betting (`dealCountdown`) and active-turn (`actionCountdown`)
 * displays strictly from the room server's authoritative wall deadlines
 * (`table.betDeadlineMs` and `table.turnDeadlineMs`) anchored to the room's
 * trusted `serverTimeMs` + monotonic `performance.now()`.
 *
 * When a browser tab sleeps in the background and returns, `performance.now()`
 * and `visibilitychange` immediately snap every user's countdown to the exact
 * shared room standard clock with zero drift between Player A and Player B.
 */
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

  const seatsContainerRef = useRef<HTMLDivElement>(null);
  const prevActionSnapshot = useRef('');
  const lastDealTickSoundRef = useRef<string>('');
  const lastTurnTickSoundRef = useRef<string>('');
  const legacyCountdownZeroFiredRef = useRef(false);
  const onDealCountdownZeroRef = useRef(onDealCountdownZero);
  onDealCountdownZeroRef.current = onDealCountdownZero;

  const hasAuthoritativeBetDeadline = isValidServerTimeMs(table?.betDeadlineMs);
  const hasAuthoritativeTurnDeadline = isValidServerTimeMs(table?.turnDeadlineMs);

  useEffect(() => {
    soundManager.setMuted(isMuted);
  }, [isMuted]);

  // 1. Authoritative room-clock betting countdown (`table.betDeadlineMs`)
  useEffect(() => {
    if (
      !table ||
      table.status !== 'waiting' ||
      isRoundSettlingRevealPending ||
      effectiveIsShuffling ||
      !hasAuthoritativeBetDeadline
    ) {
      if (hasAuthoritativeBetDeadline || table?.status !== 'waiting') {
        if (useUIStore.getState().dealCountdown !== null) {
          uiStore.setDealCountdown(null);
        }
      }
      lastDealTickSoundRef.current = '';
      return;
    }

    const syncBetCountdownFromRoomClock = () => {
      const anchor = getGlobalRoomClockAnchor();
      const remaining = computeDisplayedCountdownSeconds(
        table.betDeadlineMs,
        anchor,
        table.settings.actionTimeLimit
      );
      if (remaining === null) {
        if (useUIStore.getState().dealCountdown !== null) {
          uiStore.setDealCountdown(null);
        }
        return;
      }
      if (useUIStore.getState().dealCountdown !== remaining) {
        uiStore.setDealCountdown(remaining);
      }

      const isSeatedNotReady = table.seats.some(
        (s) => s?.userId === currentUser?.id && !s.isReady
      );
      if (isSeatedNotReady && remaining > 0 && remaining <= 6) {
        const soundKey = `${table.id}:${table.betDeadlineMs}:${remaining}`;
        if (lastDealTickSoundRef.current !== soundKey) {
          lastDealTickSoundRef.current = soundKey;
          const myFirstSeatIdx = table.seats.findIndex((s) => s?.userId === currentUser?.id);
          const pan =
            myFirstSeatIdx >= 0 && table.seats.length > 1
              ? (myFirstSeatIdx / (table.seats.length - 1)) * 2 - 1
              : 0;
          soundManager.playTick(pan);
        }
      }
    };

    syncBetCountdownFromRoomClock();
    const interval = setInterval(syncBetCountdownFromRoomClock, 250);
    const onResume = () => syncBetCountdownFromRoomClock();
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('focus', onResume);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('focus', onResume);
    };
  }, [
    table?.id,
    table?.status,
    table?.betDeadlineMs,
    table?.serverTimeMs,
    table?.settings.actionTimeLimit,
    hasAuthoritativeBetDeadline,
    isRoundSettlingRevealPending,
    effectiveIsShuffling,
    seatsSignature,
    currentUser?.id,
  ]);

  // 2. Fallback betting countdown ONLY when a legacy host omits `betDeadlineMs`
  useEffect(() => {
    if (hasAuthoritativeBetDeadline) {
      legacyCountdownZeroFiredRef.current = false;
      return;
    }
    if (!table || table.status !== 'waiting') {
      legacyCountdownZeroFiredRef.current = false;
      if (dealCountdown !== null) uiStore.setDealCountdown(null);
      return;
    }
    if (isRoundSettlingRevealPending || effectiveIsShuffling) {
      if (dealCountdown !== null) uiStore.setDealCountdown(null);
      return;
    }
    const seatedPlayers = table.seats.filter((s) => s.userId !== null);
    const allReady = seatedPlayers.length > 0 && seatedPlayers.every((s) => s.isReady);
    const minSeatsRequired = isTournament ? table.settings.tournament?.minSeats || 3 : 1;
    const meetsMinSeats = seatedPlayers.length >= minSeatsRequired;
    if (!meetsMinSeats || allReady) {
      legacyCountdownZeroFiredRef.current = false;
      if (dealCountdown !== null) uiStore.setDealCountdown(null);
    }
  }, [
    hasAuthoritativeBetDeadline,
    table?.status,
    table?.settings.tournament?.minSeats,
    seatsSignature,
    isTournament,
    isRoundSettlingRevealPending,
    effectiveIsShuffling,
    dealCountdown,
  ]);

  useEffect(() => {
    if (hasAuthoritativeBetDeadline) return;
    if (confirmAction !== null || effectiveIsShuffling || isRoundSettlingRevealPending) return;
    if (dealCountdown === 0 && table?.status === 'waiting') {
      if (legacyCountdownZeroFiredRef.current) return;
      const seatedPlayers = table.seats.filter((s) => s.userId !== null);
      if (seatedPlayers.length === 0) {
        uiStore.setDealCountdown(null);
        return;
      }
      if (
        isPlacingBetRef.current ||
        isDealing ||
        seatActionInFlightRef.current ||
        !isRandseedRoomConnected() ||
        seatedPlayers.some((s) => s.userId && disconnectedPlayerIds.includes(s.userId))
      ) {
        return;
      }
      legacyCountdownZeroFiredRef.current = true;
      void onDealCountdownZeroRef.current(mySeats);
    }
  }, [
    hasAuthoritativeBetDeadline,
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
  ]);

  // 3. Mobile auto-scroll to active turn or seated position
  useEffect(() => {
    if (window.innerWidth >= 768) return;
    let targetSeatIdx = -1;
    if (table?.status === 'playing' && table.currentTurnIndex >= 0) {
      targetSeatIdx = table.currentTurnIndex;
    } else if (table?.status === 'waiting' && mySeats.length > 0) {
      targetSeatIdx = mySeats[0];
    }
    if (targetSeatIdx >= 0) {
      const timer = setTimeout(() => {
        const seatEl = document.getElementById(`seat-${targetSeatIdx}`);
        if (seatEl && seatsContainerRef.current) {
          const container = seatsContainerRef.current;
          const scrollLeft =
            seatEl.offsetLeft - container.offsetWidth / 2 + seatEl.offsetWidth / 2;
          container.scrollTo({ left: scrollLeft, behavior: 'smooth' });
        }
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [table?.status, table?.currentTurnIndex, table?.seats.length, mySeats]);

  // 4. Authoritative room-clock turn countdown (`table.turnDeadlineMs`)
  // Paused/hidden while the shuffle animation plays or initial deal cards are flying in,
  // then starts cleanly at `actionTimeLimit` once the animation completes.
  useEffect(() => {
    if (
      !table ||
      table.status !== 'playing' ||
      table.currentTurnIndex < 0 ||
      effectiveIsShuffling ||
      !isActiveTurnDealRevealed ||
      !hasAuthoritativeTurnDeadline
    ) {
      if (useUIStore.getState().actionCountdown !== null) {
        uiStore.setActionCountdown(null);
      }
      lastTurnTickSoundRef.current = '';
      return;
    }

    const syncTurnCountdownFromRoomClock = () => {
      const anchor = getGlobalRoomClockAnchor();
      const remaining = computeDisplayedCountdownSeconds(
        table.turnDeadlineMs,
        anchor,
        table.settings.actionTimeLimit
      );
      if (remaining === null) {
        if (useUIStore.getState().actionCountdown !== null) {
          uiStore.setActionCountdown(null);
        }
        return;
      }
      if (useUIStore.getState().actionCountdown !== remaining) {
        uiStore.setActionCountdown(remaining);
      }

      const isMyTurn =
        isActiveTurnDealRevealed &&
        table.seats[table.currentTurnIndex]?.userId === currentUser?.id;
      if (isMyTurn && remaining > 0 && remaining <= 6) {
        const soundKey = `${table.id}:${table.currentTurnIndex}:${table.turnDeadlineMs}:${remaining}`;
        if (lastTurnTickSoundRef.current !== soundKey) {
          lastTurnTickSoundRef.current = soundKey;
          const pan =
            table.seats.length > 1 && table.currentTurnIndex >= 0
              ? (table.currentTurnIndex / (table.seats.length - 1)) * 2 - 1
              : 0;
          soundManager.playTick(pan);
        }
      }
    };

    syncTurnCountdownFromRoomClock();
    const interval = setInterval(syncTurnCountdownFromRoomClock, 250);
    const onResume = () => syncTurnCountdownFromRoomClock();
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('focus', onResume);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('focus', onResume);
    };
  }, [
    table?.id,
    table?.status,
    table?.currentTurnIndex,
    table?.turnDeadlineMs,
    table?.serverTimeMs,
    table?.settings.actionTimeLimit,
    hasAuthoritativeTurnDeadline,
    effectiveIsShuffling,
    isActiveTurnDealRevealed,
    currentUser?.id,
    seatsSignature,
  ]);

  // 5. Turn-start chime (only fires after shuffle & deal animations finish)
  useEffect(() => {
    if (!table || !currentUser) return;
    const isTurn =
      table.status === 'playing' &&
      table.currentTurnIndex >= 0 &&
      table.seats[table.currentTurnIndex]?.userId === currentUser.id;
    if (isTurn && !effectiveIsShuffling && isActiveTurnDealRevealed) {
      const snapshot = `${table.currentTurnIndex}:${table.turnDeadlineMs ?? ''}`;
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
    table?.turnDeadlineMs,
    effectiveIsShuffling,
    isActiveTurnDealRevealed,
    seatsSignature,
    currentUser?.id,
  ]);

  // Keep `actionCountdown` referenced cleanly for subscribers if needed
  void actionCountdown;

  const scrollSeats = (dir: 'left' | 'right') => {
    seatsContainerRef.current?.scrollBy({
      left: dir === 'left' ? -150 : 150,
      behavior: 'smooth',
    });
  };

  return { seatsContainerRef, scrollSeats };
}
