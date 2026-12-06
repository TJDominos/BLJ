import { useEffect, useRef } from 'react';

export interface AutoDealEffectOptions {
  autoDeal: boolean;
  isRoomReady: boolean;
  effectiveIsShuffling: boolean;
  isRoundSettlingRevealPending: boolean;
  isResolvingRef: { current: boolean };
  tableId?: string;
  tableStatus?: string;
  roundsPlayed?: number;
  mySeatsKey: string;
  myUnreadySeatsKey: string;
  recentWinAmount: unknown;
  isDealing: boolean;
  hasConfirmModal: boolean;
  isPlacingBetRef: { current: boolean };
  seatActionInFlightRef: { current: boolean };
  myUserBal: number;
  betAmountStr: string;
  sideBetsEnabled: boolean;
  pairBetStr: string;
  plus3BetStr: string;
  onTriggerAutoDeal: () => void | Promise<void>;
}

/**
 * Automatically submits Deal on Regular tables whenever Auto Deal is enabled,
 * the player holds at least one unready seat in `waiting` status, and no reveal,
 * shuffle, modal, or in-flight action is blocking.
 */
export function useAutoDealEffect(opts: AutoDealEffectOptions): void {
  const triggerRef = useRef(opts.onTriggerAutoDeal);
  triggerRef.current = opts.onTriggerAutoDeal;

  useEffect(() => {
    if (
      !opts.autoDeal ||
      !opts.isRoomReady ||
      opts.effectiveIsShuffling ||
      opts.isRoundSettlingRevealPending ||
      opts.isResolvingRef.current ||
      opts.tableStatus !== 'waiting' ||
      !opts.myUnreadySeatsKey ||
      opts.isDealing ||
      opts.hasConfirmModal ||
      opts.isPlacingBetRef.current ||
      opts.seatActionInFlightRef.current
    ) {
      return;
    }
    const delayMs = opts.recentWinAmount !== null ? 3600 : 2600;
    const timer = setTimeout(() => {
      void triggerRef.current();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    opts.autoDeal,
    opts.isRoomReady,
    opts.effectiveIsShuffling,
    opts.isRoundSettlingRevealPending,
    opts.tableId,
    opts.tableStatus,
    opts.roundsPlayed,
    opts.mySeatsKey,
    opts.myUnreadySeatsKey,
    opts.recentWinAmount,
    opts.isDealing,
    opts.hasConfirmModal,
    opts.myUserBal,
    opts.betAmountStr,
    opts.sideBetsEnabled,
    opts.pairBetStr,
    opts.plus3BetStr,
  ]);
}
