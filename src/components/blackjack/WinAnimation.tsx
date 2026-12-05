import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { useUIStore, selectRecentWinAmount } from '@/store/uiStore';
import { useGameStore, type Table } from '@/store/gameStore';
import { CurrencyIcon } from '@/components/CurrencyIcon';

export interface SettledRoundWinOutcome {
  roundKey: string;
  participated: boolean;
  myWon: boolean;
  myPushed: boolean;
  displayAmount: number;
  winningSeats: number[];
  primarySeatIndex: number;
}

/**
 * Evaluates a just-settled round strictly from the current table's latest round summary
 * (or current seat hands if summary was compacted), ensuring:
 * 1. Push (`net === 0`, principal returned) and Lose (`net < 0`) NEVER trigger win animations.
 * 2. Only seats currently occupied by `currentUserId` with positive net profit (`net > 0`) receive coins.
 * 3. Stale `gameRecords[0]` entries or empty seats are never targeted.
 */
export function evaluateSettledRoundWin(
  table: Table,
  currentUserId?: string,
  alreadyHandledRoundId?: string | null
): SettledRoundWinOutcome {
  const summary =
    table.lastRoundSummary && table.lastRoundSummary.roundId !== alreadyHandledRoundId
      ? table.lastRoundSummary
      : table.roundHistory?.[0] && table.roundHistory[0].roundId !== alreadyHandledRoundId
      ? table.roundHistory[0]
      : null;

  const roundKey = summary?.roundId || `${table.id}:r${table.roundsPlayed || 0}`;

  if (!currentUserId) {
    return {
      roundKey,
      participated: false,
      myWon: false,
      myPushed: false,
      displayAmount: 0,
      winningSeats: [],
      primarySeatIndex: 0,
    };
  }

  const seats = table.seats || [];

  if (summary && Array.isArray(summary.seatResults) && summary.seatResults.length > 0) {
    const myResults = summary.seatResults.filter((sr) => sr.userId === currentUserId);
    if (myResults.length === 0) {
      return {
        roundKey,
        participated: false,
        myWon: false,
        myPushed: false,
        displayAmount: 0,
        winningSeats: [],
        primarySeatIndex: 0,
      };
    }

    const totalNet = myResults.reduce((sum, sr) => sum + (Number(sr.net) || 0), 0);
    const totalPayout = myResults.reduce((sum, sr) => sum + (Number(sr.win) || 0), 0);
    const myWon = totalNet > 0;
    const myPushed = totalNet === 0 && totalPayout > 0;

    const winningSeatSet = new Set<number>();
    if (myWon) {
      for (const sr of myResults) {
        if ((Number(sr.net) || 0) <= 0) continue;
        const directSeat = seats[sr.seatIndex];
        if (directSeat && directSeat.userId === currentUserId) {
          winningSeatSet.add(sr.seatIndex);
          continue;
        }
        if (
          typeof sr.originalSeatIndex === 'number' &&
          seats[sr.originalSeatIndex]?.userId === currentUserId
        ) {
          winningSeatSet.add(sr.originalSeatIndex);
        }
      }
    }

    const winningSeats = Array.from(winningSeatSet);
    const primarySeatIndex =
      winningSeats[0] ??
      myResults[0]?.originalSeatIndex ??
      myResults[0]?.seatIndex ??
      0;

    return {
      roundKey,
      participated: true,
      myWon,
      myPushed,
      displayAmount: myWon || myPushed ? totalPayout : 0,
      winningSeats,
      primarySeatIndex,
    };
  }

  // Fallback when summary was omitted by extreme 50-player snapshot compaction
  let participated = false;
  let totalNet = 0;
  let totalPayout = 0;
  const candidateWinSeats: number[] = [];
  let firstMySeat = -1;
  const dealerIsBlackjack =
    table.dealerHand?.cards?.length === 2 && (table.dealerHand?.score || 0) === 21;

  seats.forEach((s, idx) => {
    if (s.userId !== currentUserId || !s.hand) return;
    participated = true;
    if (firstMySeat < 0) firstMySeat = idx;

    const bet = Number(s.hand.bet) || 0;
    const pairBet = Number(s.hand.sideBets?.pair) || 0;
    const plus3Bet = Number(s.hand.sideBets?.twentyOnePlusThree) || 0;
    const insBet = Number(s.hand.insuranceBet) || 0;
    const wager = bet + pairBet + plus3Bet + insBet;

    const mainWin =
      s.hand.status === 'blackjack'
        ? bet * 2.5
        : s.hand.status === 'won'
        ? bet * 2
        : s.hand.status === 'push'
        ? bet
        : 0;
    const sideWin = (Number(s.hand.sideBetPairWon) || 0) + (Number(s.hand.sideBetPlus3Won) || 0);
    const insWin = insBet > 0 && dealerIsBlackjack ? insBet * 3 : 0;
    const payout = mainWin + sideWin + insWin;
    const net = payout - wager;

    totalPayout += payout;
    totalNet += net;
    if (net > 0) {
      candidateWinSeats.push(idx);
    }
  });

  const myWon = participated && totalNet > 0;
  const myPushed = participated && totalNet === 0 && totalPayout > 0;

  return {
    roundKey,
    participated,
    myWon,
    myPushed,
    displayAmount: myWon || myPushed ? totalPayout : 0,
    winningSeats: myWon ? candidateWinSeats : [],
    primarySeatIndex: candidateWinSeats[0] ?? (firstMySeat >= 0 ? firstMySeat : 0),
  };
}

interface AnimatingCoin {
  id: string;
  delay: number;
  seatIdx: number;
  originalSeatIdx?: number;
  rotate: number;
  offsetX: number;
  offsetY: number;
  currency: 'Gcoin' | 'Bonus' | 'Chip';
}

export function WinAnimation() {
  const recentWinAmount = useUIStore(selectRecentWinAmount);
  const [animatingCoins, setAnimatingCoins] = useState<AnimatingCoin[]>([]);

  useEffect(() => {
    if (
      !recentWinAmount ||
      !recentWinAmount.won ||
      !Array.isArray(recentWinAmount.seats) ||
      recentWinAmount.seats.length === 0
    ) {
      setAnimatingCoins([]);
      return;
    }

    const gameState = useGameStore.getState();
    const table = gameState.activeTableId ? gameState.tables[gameState.activeTableId] : null;
    const currentUserId = gameState.currentUser?.id;
    const playMode = useUIStore.getState().playMode;

    if (!table || !currentUserId) {
      setAnimatingCoins([]);
      return;
    }

    let activeCurrency: 'Gcoin' | 'Bonus' | 'Chip' = 'Gcoin';
    if (table.settings.mode === 'tournament') {
      activeCurrency = 'Chip';
    } else {
      activeCurrency = table.houseId !== 'system' ? 'Gcoin' : playMode;
    }

    // Double-guard: only emit coins for seats currently owned by the active player
    const verifiedSeats = Array.from(new Set(recentWinAmount.seats)).filter((seatIdx) => {
      const seat = table.seats?.[seatIdx];
      return Boolean(seat && seat.userId === currentUserId);
    });

    if (verifiedSeats.length === 0) {
      setAnimatingCoins([]);
      return;
    }

    const batchId = Date.now();
    const coins: AnimatingCoin[] = [];
    verifiedSeats.forEach((seatIdx) => {
      const origIdx = table.seats?.[seatIdx]?.originalSeatIndex;
      for (let i = 0; i < 12; i++) {
        coins.push({
          id: `coin-${batchId}-${seatIdx}-${i}`,
          delay: i * 0.045 + Math.random() * 0.06,
          seatIdx,
          originalSeatIdx: origIdx,
          offsetX: (Math.random() - 0.5) * 34,
          offsetY: (Math.random() - 0.5) * 24,
          rotate: 360 + Math.random() * 360,
          currency: activeCurrency,
        });
      }
    });

    setAnimatingCoins(coins);

    const clearTimer = setTimeout(() => {
      setAnimatingCoins([]);
    }, 3200);

    return () => {
      clearTimeout(clearTimer);
    };
  }, [recentWinAmount]);

  if (typeof document === 'undefined' || animatingCoins.length === 0) return null;

  return createPortal(
    <AnimatePresence>
      {animatingCoins.map((coin) => (
        <CoinAnimation key={coin.id} coin={coin} />
      ))}
    </AnimatePresence>,
    document.body
  );
}

function CoinAnimation({ coin }: { coin: AnimatingCoin; key?: React.Key }) {
  const [positions, setPositions] = useState<{
    start: { x: number; y: number };
    arc: { x: number; y: number };
    mid: { x: number; y: number };
    end: { x: number; y: number };
  } | null>(null);

  useEffect(() => {
    const primarySeatEl = document.getElementById(`seat-${coin.seatIdx}`);
    const fallbackSeatEl =
      coin.originalSeatIdx !== undefined
        ? document.getElementById(`seat-${coin.originalSeatIdx}`)
        : null;

    const resolveVisibleRect = (el: HTMLElement | null): DOMRect | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      if (r.right <= 0 || r.left >= window.innerWidth) return null;
      return r;
    };

    const seatRect =
      resolveVisibleRect(primarySeatEl) || resolveVisibleRect(fallbackSeatEl);
    // Never fall back to document.body or an invisible/offscreen coordinate
    if (!seatRect) {
      setPositions(null);
      return;
    }

    const trayEl = document.getElementById('dealer-avatar');
    const trayRect = resolveVisibleRect(trayEl);
    const start = trayRect
      ? { x: trayRect.left + trayRect.width / 2, y: trayRect.bottom + 10 }
      : { x: window.innerWidth / 2, y: 76 };

    // Land directly onto the winning player's seat avatar / bet stack area
    const seatTargetX = seatRect.left + seatRect.width / 2;
    const seatTargetY = Math.max(seatRect.top + 28, seatRect.bottom - 44);

    const mid = {
      x: seatTargetX + coin.offsetX,
      y: seatTargetY + coin.offsetY,
    };

    const arc = {
      x: start.x + (mid.x - start.x) * 0.42 + coin.offsetX * 0.4,
      y: start.y + Math.max(24, (mid.y - start.y) * 0.34),
    };

    const balanceEl = document.getElementById('balance-container');
    const balanceRect = resolveVisibleRect(balanceEl);
    const end = balanceRect
      ? {
          x: balanceRect.left + balanceRect.width / 2,
          y: balanceRect.top + balanceRect.height / 2,
        }
      : {
          x: seatTargetX,
          y: Math.max(seatRect.top + 20, seatRect.bottom - 30),
        };

    setPositions({ start, arc, mid, end });
  }, [coin]);

  if (!positions) return null;

  return (
    <motion.div
      initial={{
        x: positions.start.x,
        y: positions.start.y,
        scale: 0.35,
        opacity: 0,
        rotateY: 0,
        rotateZ: 0,
      }}
      animate={{
        x: [positions.start.x, positions.arc.x, positions.mid.x, positions.end.x],
        y: [positions.start.y, positions.arc.y, positions.mid.y, positions.end.y],
        scale: [0.35, 1.35, 1.15, 0.25],
        opacity: [0, 1, 1, 0],
        rotateY: [0, 540, 1080, 1620],
        rotateZ: [0, coin.rotate * 0.5, coin.rotate, coin.rotate],
      }}
      transition={{
        duration: 2.1,
        times: [0, 0.28, 0.68, 1],
        ease: 'easeInOut',
        delay: coin.delay,
      }}
      className="fixed z-[100] w-5 h-5 sm:w-6 sm:h-6 pointer-events-none flex items-center justify-center transform-gpu"
      style={{ left: 0, top: 0, marginLeft: -11, marginTop: -11 }}
    >
      <CurrencyIcon
        currency={coin.currency}
        className="w-full h-full shadow-[0_4px_12px_rgba(0,0,0,0.45)]"
      />
    </motion.div>
  );
}
