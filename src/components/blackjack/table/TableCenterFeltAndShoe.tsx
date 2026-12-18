import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { cn } from '@/lib/utils';
import { DealerArea } from '@/components/blackjack/DealerAreaUI';
import { SHUFFLE_ANIMATION_MS } from '@/hooks/useBlackjackTableLifecycle';
import type { Hand, Table, User } from '@/store/gameStore';

interface RecentWinInfo {
  amount: number;
  won: boolean;
  seats?: number[];
}

interface TableCenterFeltAndShoeProps {
  table: Table;
  currentUser: User;
  isTournament: boolean;
  effectiveIsShuffling: boolean;
  shouldHoldDealtCards: boolean;
  isRoundSettlingRevealPending: boolean;
  isInitialDealSettlementReveal: boolean;
  isShowingSettledResult: boolean;
  dealerDealEpoch: number;
  displayDealerHand: Hand | null;
  isResolving: boolean;
  activeDealtCount: number;
  recentWinAmount: RecentWinInfo | null;
  dealCountdown: number | null;
  showDiscardStats: boolean;
  onToggleDiscardStats: () => void;
}

function calculateShoeStats(table: Table) {
  const defaultTotal = 312;
  const defaultA = 24;
  const defaultT = 96;
  const defaultS = 192;
  if (!table.discardedCards) return { a: '7.7', t: '30.8', s: '61.5' };

  let aRemoved = 0;
  let tRemoved = 0;
  let sRemoved = 0;
  const countCards = (cards: Array<{ value: string }>) => {
    cards?.forEach((c) => {
      if (c.value === 'A') aRemoved++;
      else if (['10', 'J', 'Q', 'K'].includes(c.value)) tRemoved++;
      else sRemoved++;
    });
  };
  countCards(table.discardedCards);
  table.seats.forEach((seat) => countCards(seat.hand?.cards || []));
  countCards(table.dealerHand?.cards || []);

  const remainingTotal = defaultTotal - aRemoved - tRemoved - sRemoved || 1;
  return {
    a: (((defaultA - aRemoved) / remainingTotal) * 100).toFixed(1),
    t: (((defaultT - tRemoved) / remainingTotal) * 100).toFixed(1),
    s: (((defaultS - sRemoved) / remainingTotal) * 100).toFixed(1),
  };
}

export function TableCenterFeltAndShoe({
  table,
  currentUser,
  isTournament,
  effectiveIsShuffling,
  shouldHoldDealtCards,
  isRoundSettlingRevealPending,
  isInitialDealSettlementReveal,
  isShowingSettledResult,
  dealerDealEpoch,
  displayDealerHand,
  isResolving,
  activeDealtCount,
  recentWinAmount,
  dealCountdown,
  showDiscardStats,
  onToggleDiscardStats,
}: TableCenterFeltAndShoeProps) {
  const shoeStats = showDiscardStats ? calculateShoeStats(table) : null;
  const seatedCount = table.seats.filter((s) => s.userId !== null).length;
  const isSettledIdleDimmed =
    table.status === 'waiting' &&
    !isRoundSettlingRevealPending &&
    !isShowingSettledResult &&
    recentWinAmount === null &&
    !isResolving;

  return (
    <>
      <AnimatePresence>
        {effectiveIsShuffling && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-[90] flex flex-col items-center justify-center bg-[#191d24]/82 backdrop-blur-sm"
          >
            <div className="relative w-32 h-40 flex items-center justify-center">
              {Array.from({ length: 5 }).map((_, i) => (
                <motion.div
                  key={i}
                  className="absolute w-16 h-24 bg-cover bg-center border-[2px] border-black/50 rounded-md shadow-2xl"
                  style={{ backgroundImage: "url('/card-back.png')", backgroundColor: '#18452B' }}
                  animate={{
                    x: [0, -40, 40, 0],
                    y: [0, -10, 10, 0],
                    rotate: [0, -15, 15, 0],
                    zIndex: [i, 5 - i, i, 5 - i],
                  }}
                  transition={{
                    duration: 0.8,
                    repeat: Infinity,
                    repeatType: 'loop',
                    delay: i * 0.15,
                    ease: 'easeInOut',
                  }}
                />
              ))}
            </div>
            <motion.h2
              className="mt-6 text-xl font-bold tracking-widest text-[#32d5a4] uppercase drop-shadow-md"
              animate={{ opacity: [0.6, 1, 0.6] }}
              transition={{ duration: 1.4, repeat: Infinity }}
            >
              Shuffling...
            </motion.h2>
            <div className="mt-3 w-44 h-1.5 rounded-full bg-white/15 overflow-hidden border border-white/10">
              <motion.div
                initial={{ scaleX: 0 }}
                animate={{ scaleX: 1 }}
                transition={{ duration: SHUFFLE_ANIMATION_MS / 1000, ease: 'linear' }}
                style={{ transformOrigin: 'left center' }}
                className="h-full w-full bg-gradient-to-r from-[#32d5a4] via-[#f5d97e] to-[#32d5a4]"
              />
            </div>
            <span className="mt-2 text-xs font-semibold tracking-wider text-white/75 uppercase">
              Timer Paused · Resuming After Shuffle
            </span>
          </motion.div>
        )}
      </AnimatePresence>

      {!isTournament && (
        <AnimatePresence>
          {(table.status === 'closing' || table.status === 'closed') && (
            <motion.div
              initial={{ opacity: 0, y: -20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9 }}
              className="absolute top-1/4 left-1/2 -translate-x-1/2 z-50 pointer-events-none"
            >
              <div className="bg-red-500/90 backdrop-blur-sm border border-red-400 text-white font-bold uppercase tracking-widest px-6 py-2 rounded-full shadow-[0_0_20px_rgba(239,68,68,0.5)]">
                {table.status === 'closed' ? 'Table Closed' : 'Closing After This Round'}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      )}

      <DealerArea
        houseId={table.houseId}
        name={table.name}
        houseName={table.houseName || (table.houseId === currentUser.id ? currentUser.name : undefined)}
        houseAvatar={
          table.houseAvatar || (table.houseId === currentUser.id ? currentUser.avatar : undefined)
        }
        dealerHand={
          !shouldHoldDealtCards && displayDealerHand && displayDealerHand.cards.length > 0
            ? displayDealerHand
            : null
        }
        dealEpoch={dealerDealEpoch}
        isDimmed={isSettledIdleDimmed}
        totalSeats={table.seats.length}
        activeDealtCount={activeDealtCount}
        recentWinAmount={recentWinAmount}
        mode={table.settings.mode}
        liquidity={isTournament ? undefined : table.liquidity}
        isInitialDealRevealPending={isInitialDealSettlementReveal}
      />

      {/* Base curved lines decoration */}
      <div className="absolute top-[27%] sm:top-[29%] [@media(max-height:740px)]:top-[25%] [@media(max-height:520px)_and_(orientation:landscape)]:top-[24%] left-0 right-0 bottom-0 w-full overflow-hidden pointer-events-none flex justify-center items-start z-0 mt-[10px] sm:mt-[14px] md:mt-[18px] [@media(max-height:740px)]:mt-[8px] [@media(max-height:520px)_and_(orientation:landscape)]:mt-[4px]">
        <div className="w-[240%] sm:w-[140%] md:w-[110%] aspect-[2/1] border-t-[8px] sm:border-t-[10px] border-[#c6a364] opacity-70 rounded-[100%] absolute top-0 shadow-[0_-2px_4px_rgba(0,0,0,0.8),inset_0_2px_2px_rgba(255,255,255,0.3)]" />
        <div className="w-[230%] sm:w-[130%] md:w-[105%] aspect-[2/1] border-t-[2px] border-[#eac574] opacity-50 rounded-[100%] absolute top-[12px] sm:top-[16px] shadow-[0_-1px_2px_rgba(0,0,0,0.8)]" />
        <div
          className={cn(
            'w-[220%] sm:w-[120%] md:w-[100%] aspect-[2/1] border-t-[1px] opacity-20 rounded-[100%] absolute top-[30px] sm:top-[40px]',
            isTournament ? 'border-[#bdc3c7]' : 'border-[#ffc53d]'
          )}
        />
      </div>

      {/* Game Rules Center Area */}
      <div className="absolute top-[35%] sm:top-[37%] [@media(max-height:740px)]:top-[33%] [@media(max-height:520px)_and_(orientation:landscape)]:top-[31%] mt-2 [@media(max-height:520px)_and_(orientation:landscape)]:mt-0.5 left-1/2 -translate-x-1/2 -translate-y-1/2 z-10 px-2 sm:px-4 whitespace-nowrap scale-[0.6] sm:scale-[0.8] md:scale-95 [@media(max-height:740px)]:scale-[0.82] [@media(max-height:520px)_and_(orientation:landscape)]:scale-[0.55] flex flex-col items-center gap-1 sm:gap-1.5 pointer-events-none">
        <span
          className="text-[#c6a364] text-[11px] md:text-[16px] font-black tracking-[0.3em] uppercase opacity-90"
          style={{
            textShadow:
              '0px 1px 1px rgba(0,0,0,1), 0px -1px 1px rgba(0,0,0,0.8), 0px 0px 3px rgba(176,142,85,0.4)',
          }}
        >
          Blackjack Pays 3 to 2
        </span>
        <span
          className="text-[#c6a364] text-[8px] md:text-[10px] font-bold tracking-[0.2em] uppercase opacity-70"
          style={{ textShadow: '0px 1px 1px rgba(0,0,0,1)' }}
        >
          Dealer must draw to 16 and stand on all 17s
        </span>
        <span
          className="text-[#c6a364] text-[8px] md:text-[10px] font-bold tracking-[0.2em] uppercase opacity-70 flex items-center gap-2 sm:gap-3 mt-1 sm:mt-1.5"
          style={{ textShadow: '0px 1px 1px rgba(0,0,0,1)' }}
        >
          <span className="w-8 sm:w-16 h-[1.5px] bg-gradient-to-r from-transparent to-[#c6a364] shadow-[0_1px_1px_rgba(0,0,0,0.8)]" />
          Insurance pays 2 to 1
          <span className="w-8 sm:w-16 h-[1.5px] bg-gradient-to-l from-transparent to-[#c6a364] shadow-[0_1px_1px_rgba(0,0,0,0.8)]" />
        </span>

        <AnimatePresence>
          {dealCountdown !== null &&
            !effectiveIsShuffling &&
            !isRoundSettlingRevealPending &&
            !isResolving && (
            <motion.div
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.8 }}
              className="absolute top-[100%] mt-2 sm:mt-3 z-[200] flex items-center justify-center pointer-events-none"
            >
              <div className="p-[2px] rounded-[10px] bg-gradient-to-br from-[#f8fafc] via-[#cbd5e1] to-[#64748b] shadow-[0_8px_16px_rgba(0,0,0,0.8)] overflow-hidden">
                <div className="px-5 py-1.5 rounded-[8px] flex items-center justify-center border border-[#f8fafc]/30 relative shadow-[inset_0_0_20px_rgba(0,0,0,0.8)] bg-gradient-to-r from-[#1a1c20] via-[#2d3139] to-[#1a1c20]">
                  <div className="absolute inset-0 bg-gradient-to-b from-transparent to-black/60 rounded-[8px]" />
                  <span
                    className="text-[#f8fafc] text-xl sm:text-2xl font-mono font-black tracking-[0.2em] drop-shadow-[0_2px_2px_rgba(0,0,0,1)] z-10"
                    style={{ textShadow: '0 2px 4px #000, 0 0 10px rgba(248,250,252,0.4)' }}
                  >
                    {dealCountdown > 0 ? `DEAL IN ${dealCountdown}s` : 'DEALING...'}
                  </span>
                </div>
              </div>
            </motion.div>
          )}
          {isTournament &&
            table.status === 'waiting' &&
            seatedCount > 0 &&
            seatedCount < (table.settings.tournament?.minSeats || 3) &&
            dealCountdown === null && (
              <motion.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                className="absolute top-[100%] mt-3 sm:mt-5 z-50 flex flex-col items-center justify-center pointer-events-none"
              >
                <div className="px-4 py-1.5 rounded-full bg-black/60 border border-white/20 text-white/80 text-xs sm:text-sm font-semibold tracking-wide shadow-lg drop-shadow-[0_2px_4px_rgba(0,0,0,0.8)] backdrop-blur-sm">
                  Waiting for min {table.settings.tournament?.minSeats || 3} players to start...
                </div>
              </motion.div>
            )}
        </AnimatePresence>

        {isTournament && (
          <div className="pointer-events-auto grid grid-cols-3 sm:flex items-center justify-center gap-x-3 gap-y-1.5 sm:gap-2 mt-2 border border-yellow-500/40 bg-black/50 px-2.5 sm:px-3 py-1.5 rounded-lg backdrop-blur-md shadow-[0_2px_10px_rgba(0,0,0,0.5)]">
            <div className="flex flex-col items-center sm:items-end sm:border-r sm:border-white/10 sm:pr-2">
              <span className="text-[8px] uppercase tracking-widest font-bold text-white/50">
                Ticket
              </span>
              <span className="text-yellow-400 font-mono font-bold text-[11px] sm:text-xs flex items-center gap-1 mt-0.5">
                <div className="w-2 h-2 rounded-full bg-[#ffc53d] border-[1px] border-[#eaaa08] shrink-0" />
                {table.settings.tournament?.ticketPrice}{' '}
                <span className="hidden sm:inline">Game </span>Coins
              </span>
            </div>
            <div className="flex flex-col items-center sm:border-r sm:border-white/10 sm:px-2">
              <span className="text-[8px] uppercase tracking-widest font-bold text-white/50">
                Allowance
              </span>
              <span className="text-emerald-300 font-mono font-bold text-[11px] sm:text-xs flex items-center gap-1 mt-0.5">
                {(table.settings.tournament?.startingChips || 5000).toLocaleString()}
              </span>
            </div>
            <div className="flex flex-col items-center sm:border-r sm:border-white/10 sm:px-2">
              <span className="text-[8px] uppercase tracking-widest font-bold text-white/50">
                Round
              </span>
              <span className="text-emerald-400 font-mono font-bold text-[11px] sm:text-xs flex items-center gap-1 mt-0.5">
                {(table.roundsPlayed || 0) + 1}
                {table.settings.tournament?.isHardCapRounds
                  ? `/${table.settings.tournament?.maxRounds}`
                  : ''}
              </span>
            </div>
            <div className="flex flex-col items-center sm:border-r sm:border-white/10 sm:px-2">
              <span className="text-[8px] uppercase tracking-widest font-bold text-white/50">
                Win Rule
              </span>
              <span className="text-blue-300 font-mono font-bold text-[11px] sm:text-xs flex items-center gap-1 mt-0.5">
                {table.settings.tournament?.isSurvivorCap
                  ? `Top ${table.settings.tournament.targetSurvivors || 1}`
                  : 'Coin Split'}
              </span>
            </div>
            <div className="flex flex-col items-center sm:items-start sm:border-r sm:border-white/10 sm:pr-2 sm:pl-2">
              <span className="text-[8px] uppercase tracking-widest font-bold text-white/50">
                Min Bet
              </span>
              <span className="text-red-400 font-mono font-bold text-[11px] sm:text-xs flex items-center gap-1 mt-0.5">
                <div className="w-2 h-2 rounded-full bg-red-400 border-[1px] border-red-500 shrink-0" />
                {table.settings.tournament?.minBetChips || 50}
              </span>
            </div>
            <div className="flex flex-col items-center sm:items-start sm:pl-2">
              <span className="text-[8px] uppercase tracking-widest font-bold text-[#fbc531]">
                Prize Pool
              </span>
              <span className="text-yellow-400 font-mono font-bold text-[11px] sm:text-xs flex items-center gap-1 mt-0.5">
                <div className="w-2 h-2 rounded-full bg-[#ffc53d] border-[1px] border-[#eaaa08] shrink-0" />
                {table.liquidity > 0
                  ? Math.round(
                      table.liquidity *
                        (1 -
                          ((table.settings.tournament?.hostFeePct || 3) +
                            (table.settings.tournament?.platformFeePct || 2)) /
                            100)
                    )
                  : Math.round(
                      (table.settings.tournament?.ticketPrice || 0) *
                        (table.settings.maxSeats || 3) *
                        (1 -
                          ((table.settings.tournament?.hostFeePct || 3) +
                            (table.settings.tournament?.platformFeePct || 2)) /
                            100)
                    )}{' '}
                <span className="hidden sm:inline">Game </span>Coins
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Discard Pile (Left Top) */}
      <div
        className="absolute top-[42px] left-2 sm:top-[44px] sm:left-12 lg:top-8 lg:left-16 [@media(max-height:740px)]:top-4 [@media(max-height:740px)]:scale-[0.78] [@media(max-height:740px)]:origin-top [@media(max-height:520px)_and_(orientation:landscape)]:top-[28px] [@media(max-height:520px)_and_(orientation:landscape)]:scale-[0.65] [@media(max-height:520px)_and_(orientation:landscape)]:origin-top flex flex-col items-center pointer-events-auto cursor-pointer group"
        onClick={onToggleDiscardStats}
      >
        <div className="relative w-[40px] h-[60px] sm:w-[52px] sm:h-[76px] md:w-[64px] md:h-[92px] lg:w-[76px] lg:h-[110px] group-hover:scale-105 transition-transform duration-200 z-30">
          <div className="absolute inset-0 rounded-[6px] md:rounded-[8px] flex items-center justify-center overflow-hidden shadow-lg bg-[url('/discard.png')] bg-contain bg-center bg-no-repeat bg-[#2c2b2a]/80">
            {table.discardCount > 0 && (
              <span className="text-white/80 text-xl font-mono leading-none z-10">
                {table.discardCount}
              </span>
            )}
            <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 flex flex-col items-center justify-end pb-[20%] transition-opacity rounded-lg z-20">
              <span
                className={cn(
                  'w-4 h-4 sm:w-5 sm:h-5 rounded-full border flex items-center justify-center text-[10px] sm:text-[12px] font-bold shadow-xl',
                  table.discardCount > 0
                    ? 'text-white border-white/40 bg-black/40'
                    : 'text-[#c6a364] border-[#c6a364]/40 bg-black/80'
                )}
              >
                i
              </span>
            </div>
          </div>
        </div>

        <AnimatePresence>
          {showDiscardStats && shoeStats && (
            <motion.div
              initial={{ opacity: 0, y: -10, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -10, scale: 0.95 }}
              className="absolute top-full mt-2 left-0 bg-[#1e2025]/95 backdrop-blur-md border border-white/10 rounded-xl p-3 shadow-2xl z-[100] w-[240px] flex flex-col gap-2 origin-top-left"
            >
              <div className="flex flex-col gap-1 mb-1">
                <div className="flex justify-between items-center">
                  <span className="text-[10px] uppercase font-black tracking-widest text-[#c6a364]">
                    Shoe Composition
                  </span>
                  <span className="text-white/30 text-[8px] uppercase font-bold tracking-wider text-right">
                    Normal
                  </span>
                </div>
                <span className="text-white/40 text-[9px] leading-tight">
                  Green % is favorable for you. Red % is favorable for the dealer.
                </span>
              </div>

              <div className="flex justify-between items-center text-xs border-t border-white/5 pt-1.5">
                <span className="text-white/80">
                  A <span className="text-[9px] text-white/30 ml-1">(Good)</span>
                </span>
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'font-mono w-10 text-right',
                      Number(shoeStats.a) < 7.7
                        ? 'text-red-400'
                        : Number(shoeStats.a) > 7.7
                        ? 'text-emerald-400'
                        : 'text-white/80'
                    )}
                  >
                    {shoeStats.a}%
                  </span>
                  <span className="text-white/30 text-[9px] w-9 text-right">7.7%</span>
                </div>
              </div>
              <div className="flex justify-between items-center text-xs">
                <span className="text-white/80">
                  10, J, Q, K <span className="text-[9px] text-white/30 ml-1">(Good)</span>
                </span>
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'font-mono w-10 text-right',
                      Number(shoeStats.t) < 30.8
                        ? 'text-red-400'
                        : Number(shoeStats.t) > 30.8
                        ? 'text-emerald-400'
                        : 'text-white/80'
                    )}
                  >
                    {shoeStats.t}%
                  </span>
                  <span className="text-white/30 text-[9px] w-9 text-right">30.8%</span>
                </div>
              </div>
              <div className="flex justify-between items-center text-xs">
                <span className="text-white/80">
                  2 - 9 <span className="text-[9px] text-white/30 ml-1">(Bad)</span>
                </span>
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'font-mono w-10 text-right',
                      Number(shoeStats.s) < 61.5
                        ? 'text-emerald-400'
                        : Number(shoeStats.s) > 61.5
                        ? 'text-red-400'
                        : 'text-white/80'
                    )}
                  >
                    {shoeStats.s}%
                  </span>
                  <span className="text-white/30 text-[9px] w-9 text-right">61.5%</span>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Shoe / Deck (Right Top) */}
      <div className="absolute top-[42px] right-5 sm:top-[44px] sm:right-12 lg:top-8 lg:right-16 [@media(max-height:740px)]:top-4 [@media(max-height:740px)]:scale-[0.78] [@media(max-height:740px)]:origin-top [@media(max-height:520px)_and_(orientation:landscape)]:top-[28px] [@media(max-height:520px)_and_(orientation:landscape)]:scale-[0.65] [@media(max-height:520px)_and_(orientation:landscape)]:origin-top z-10 flex flex-col items-center gap-1.5 pointer-events-none">
        <div className="relative w-[40px] h-[60px] sm:w-[52px] sm:h-[76px] md:w-[64px] md:h-[92px] lg:w-[76px] lg:h-[110px]">
          {Array.from({ length: 12 }).map((_, i) => (
            <div
              key={i}
              className={cn(
                'absolute inset-0 rounded-lg shadow-sm border',
                i === 3 ? 'bg-red-600 border-red-700' : 'bg-white border-gray-300'
              )}
              style={{ transform: `translate(${-i * 1.5}px, ${-i * 1.5}px)` }}
            >
              {i === 11 && (
                <div
                  className="w-full h-full rounded-lg bg-cover bg-center border-2 border-white/20 opacity-90 shadow-[inset_0_0_10px_rgba(0,0,0,0.5)] flex items-center justify-center"
                  style={{ backgroundImage: "url('/card-back.png')", backgroundColor: '#18452B' }}
                />
              )}
              {i === 3 && (
                <div className="absolute top-[20%] left-[100%] bg-[#a58641] text-black text-[8px] sm:text-[10px] md:text-[11px] font-black pl-1 sm:pl-1.5 pr-0.5 py-0.5 rounded-r flex items-center justify-center shadow-lg border border-[#c6a364] border-l-0 whitespace-nowrap tracking-tighter">
                  75%
                </div>
              )}
            </div>
          ))}
        </div>
        <span className="bg-black/40 text-[#ffc53d] text-[10px] uppercase font-black tracking-widest px-2 py-0.5 rounded shadow-sm border border-[#ffc53d]/20 mt-1">
          6 Decks
        </span>
      </div>
    </>
  );
}
