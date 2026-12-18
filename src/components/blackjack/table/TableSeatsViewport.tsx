import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PlayingCard } from '@/components/blackjack/PlayingCardUI';
import { CARD_DEAL_STEP_SEC, DelayedScore } from '@/components/blackjack/DelayedScore';
import { GoldenWreath } from '@/components/blackjack/GoldenWreath';
import { TableSeatButton } from '@/components/blackjack/TableSeatButton';
import { CasinoChipStack } from '@/components/blackjack/CasinoChipStack';
import { SeatActionCallout } from '@/components/blackjack/SeatActionCallout';
import { useTableSeatActionAnnouncer } from '@/hooks/useTableSeatActionAnnouncer';
import type { PlayingCard as PlayingCardType, Table, User } from '@/store/gameStore';

interface RecentWinInfo {
  amount: number;
  won: boolean;
  seats?: number[];
}

interface TableSeatsViewportProps {
  table: Table;
  currentUser: User;
  isTournament: boolean;
  mySeats: number[];
  sideBetsEnabled: boolean;
  shouldHoldDealtCards: boolean;
  isRoundSettlingRevealPending: boolean;
  isInitialDealSettlementReveal: boolean;
  isShowingSettledResult: boolean;
  isResolving: boolean;
  recentWinAmount: RecentWinInfo | null;
  activeDealtSeatOrder: number[];
  activeDealtCount: number;
  isSeatDealRevealed: (seatIdx: number, originalSeatIndex?: number) => boolean;
  dealCountdown: number | null;
  actionCountdown: number | null;
  shakeSeats: boolean;
  pendingSeatIndex: number | null;
  isDealing: boolean;
  disconnectedPlayerIds: string[];
  previewBetAmount?: number;
  seatsContainerRef: React.RefObject<HTMLDivElement | null>;
  onScrollSeats: (dir: 'left' | 'right') => void;
  onSeatClick: (seatIndex: number) => void;
}

export function TableSeatsViewport({
  table,
  currentUser,
  isTournament,
  mySeats,
  sideBetsEnabled,
  shouldHoldDealtCards,
  isRoundSettlingRevealPending,
  isInitialDealSettlementReveal,
  isShowingSettledResult,
  isResolving,
  recentWinAmount,
  activeDealtSeatOrder,
  activeDealtCount,
  isSeatDealRevealed,
  dealCountdown,
  actionCountdown,
  shakeSeats,
  pendingSeatIndex,
  isDealing,
  disconnectedPlayerIds,
  previewBetAmount = 0,
  seatsContainerRef,
  onScrollSeats,
  onSeatClick,
}: TableSeatsViewportProps) {
  const activeCallouts = useTableSeatActionAnnouncer(table);

  const renderCard = (
    c: PlayingCardType,
    index: number,
    globalDelayIndex = 0,
    pan = 0
  ) => (
    <PlayingCard
      key={`${c.value}-${c.suit}-${index}`}
      card={c}
      index={index}
      globalDelayIndex={globalDelayIndex}
      size={table.seats.length > 5 ? 'sm' : 'md'}
      pan={pan}
    />
  );

  return (
    <div className="w-full flex-[7] min-h-0 flex flex-col items-center justify-end relative z-20 mt-0 mb-0 select-none">
      <div className="relative w-full z-10 flex items-end justify-center group/seats h-full max-h-full min-h-0">
        <div
          ref={seatsContainerRef}
          className={cn(
            'flex w-full md:w-[94%] max-w-[1040px] mx-auto h-full max-h-[420px] min-h-0 pt-[18px] sm:pt-[22px] md:pt-[24px] mt-auto mb-0',
            sideBetsEnabled
              ? 'pb-[136px] sm:pb-[130px] md:pb-[136px] [@media(max-height:740px)]:pb-[122px]'
              : 'pb-[84px] sm:pb-[74px] md:pb-[78px] [@media(max-height:740px)]:pb-[72px]',
            '[@media(max-height:520px)_and_(orientation:landscape)]:!h-auto [@media(max-height:520px)_and_(orientation:landscape)]:!pt-[14px] [@media(max-height:520px)_and_(orientation:landscape)]:!pb-[54px] [@media(max-height:520px)_and_(orientation:landscape)]:!mb-0 justify-start gap-[2%] sm:gap-[1%] items-end px-[4%] md:px-0 z-10 transition-all duration-300 overflow-x-auto md:overflow-visible snap-x snap-mandatory md:snap-none hide-scrollbar-custom'
          )}
        >
          <style>{`.hide-scrollbar-custom::-webkit-scrollbar { display: none; }`}</style>
          {table.seats.map((seat, seatIdx) => {
            const isThisSeatTurn =
              table.status === 'playing' && table.currentTurnIndex === seatIdx;
            const isSelected = mySeats.includes(seatIdx);
            let isPairWon: boolean | null = null;
            let isPlus3Won: boolean | null = null;
            const seatDealRevealed = isSeatDealRevealed(seatIdx, seat.originalSeatIndex);

            if (seatDealRevealed && seat.hand && seat.hand.cards && seat.hand.cards.length >= 2) {
              if (seat.hand.sideBetPairWon !== undefined) {
                isPairWon = seat.hand.sideBetPairWon > 0;
              } else {
                isPairWon = seat.hand.cards[0].value === seat.hand.cards[1].value;
              }
              if (seat.hand.sideBetPlus3Won !== undefined) {
                isPlus3Won = seat.hand.sideBetPlus3Won > 0;
              } else if (table.dealerHand?.cards && table.dealerHand.cards.length >= 1) {
                const c1 = seat.hand.cards[0];
                const c2 = seat.hand.cards[1];
                const d1 = table.dealerHand.cards[0];
                const suits = [c1.suit, c2.suit, d1.suit];
                const values = [c1.value, c2.value, d1.value];
                const isFlush = suits[0] === suits[1] && suits[1] === suits[2];
                const valueMap: Record<string, number> = {
                  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8,
                  '9': 9, '10': 10, J: 11, Q: 12, K: 13, A: 14,
                };
                const sortedVals = values.map((v) => valueMap[v]).sort((a, b) => a - b);
                const isStraight =
                  (sortedVals[0] + 1 === sortedVals[1] && sortedVals[1] + 1 === sortedVals[2]) ||
                  (sortedVals[0] === 2 && sortedVals[1] === 3 && sortedVals[2] === 14);
                const isThreeOfAKind = values[0] === values[1] && values[1] === values[2];
                isPlus3Won = isFlush || isStraight || isThreeOfAKind;
              }
            }

            const isSplitHandSeat = Boolean(
              seat.isSplitHand || seat.originalSeatIndex !== undefined
            );
            const hasExtraSplitSeats = table.seats.length > (table.settings.maxSeats || 7);
            const isMyActiveHandPlaying =
              table.status === 'playing' &&
              mySeats.some((idx) => Boolean(table.seats[idx]?.hand));
            const isEmptyMidRoundClickable =
              !isTournament &&
              !seat.userId &&
              !isSplitHandSeat &&
              !hasExtraSplitSeats &&
              table.status === 'playing' &&
              !isMyActiveHandPlaying;
            const isWaitingNextRound = Boolean(
              !isTournament && table.status === 'playing' && seat.userId !== null && !seat.hand
            );
            const foundDealRank = activeDealtSeatOrder.indexOf(seatIdx);
            const seatDealRank = foundDealRank >= 0 ? foundDealRank : 0;

            const activeSeatCallout = activeCallouts[seatIdx] ?? null;

            return (
              <div
                key={seatIdx}
                id={`seat-${seatIdx}`}
                className={cn(
                  'relative flex flex-col items-center pt-[10px] sm:pt-[14px] md:pt-[16px] pb-[106px] sm:pb-[118px] md:pb-[132px] [@media(max-height:740px)]:!pb-[98px] px-0 justify-end sm:px-2 md:px-[6px] transition-all h-[236px] sm:h-[268px] md:h-[296px] [@media(max-height:740px)]:!h-[224px] [@media(max-height:520px)_and_(orientation:landscape)]:!h-[166px] [@media(max-height:520px)_and_(orientation:landscape)]:!pt-[4px] [@media(max-height:520px)_and_(orientation:landscape)]:!pb-[68px] rounded-[16px] sm:rounded-[22px] min-w-[31%] max-w-[31%] md:min-w-[13.5%] md:max-w-[13.5%] shrink-0 snap-center mx-auto',
                  isThisSeatTurn
                    ? 'scale-105 z-30 shadow-[0_0_45px_rgba(16,185,129,0.22)] border border-emerald-400/55 bg-emerald-950/20'
                    : !seat.userId && hasExtraSplitSeats
                    ? 'hidden'
                    : seat.userId !== null
                    ? 'border border-[#d4af37]/30 bg-black/15 shadow-[inset_0_1px_0_rgba(245,217,126,0.12)]'
                    : isEmptyMidRoundClickable
                    ? 'opacity-85 hover:opacity-100 border border-white/10 border-dashed'
                    : !seat.userId && table.status !== 'waiting'
                    ? 'opacity-0 pointer-events-none scale-95'
                    : 'border border-white/10 border-dashed bg-black/5'
                )}
              >
                {seat.userId !== null && (
                  <SeatActionCallout
                    callout={activeSeatCallout?.callout ?? null}
                    actionKey={activeSeatCallout?.key}
                    className="absolute -top-3.5 sm:-top-4 left-1/2 -translate-x-1/2"
                  />
                )}
                {seat.hand && !shouldHoldDealtCards && (
                  <div
                    className={cn(
                      'flex flex-col items-center justify-end transition-opacity relative z-20 w-full mb-0 [@media(max-height:520px)_and_(orientation:landscape)]:scale-[0.72] [@media(max-height:520px)_and_(orientation:landscape)]:origin-bottom',
                      table.status === 'waiting' && 'pointer-events-none',
                      table.status === 'waiting' &&
                        !isRoundSettlingRevealPending &&
                        !isShowingSettledResult &&
                        !recentWinAmount &&
                        !isResolving &&
                        'opacity-55'
                    )}
                  >
                    <div className="flex flex-row items-center gap-1.5 z-30 w-full justify-center mb-1.5 sm:mb-2 pointer-events-none relative">
                      <motion.span
                        key="score"
                        initial={{ scale: 0.5, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        transition={{
                          delay: isSplitHandSeat
                            ? 0.12
                            : seat.hand.cards.length <= 2
                            ? (activeDealtCount + 1 + seatDealRank) * CARD_DEAL_STEP_SEC + 0.18
                            : 0,
                        }}
                        className="bg-[#1e2129] border border-emerald-500/40 text-emerald-400 font-mono text-sm font-bold px-3 py-0.5 rounded shadow-lg relative inline-flex items-center justify-center"
                      >
                        <DelayedScore
                          score={seat.hand.score}
                          cardsLength={seat.hand.cards.length}
                          seatIdx={seatIdx}
                          totalSeats={table.seats.length}
                          dealRank={seatDealRank}
                          activeDealtCount={activeDealtCount}
                          tableStatus={table.status}
                          isSplitHand={isSplitHandSeat}
                          forceInitialDealDelay={isInitialDealSettlementReveal}
                        />
                      </motion.span>
                      {seat.hand.status !== 'playing' &&
                        seat.hand.status !== 'stood' &&
                        (!isRoundSettlingRevealPending ||
                          (seat.hand.status as string) === 'busted' ||
                          (seat.hand.status as string) === 'busted_lost') && (
                          <motion.span
                            initial={{ scale: 0, opacity: 0, x: -10 }}
                            animate={{ scale: 1, opacity: 1, x: 0 }}
                            transition={{ delay: 0.15 }}
                            className={cn(
                              'text-[10px] font-bold uppercase py-1 px-2 rounded-full tracking-wider shadow-lg',
                              ['won', 'blackjack'].includes(seat.hand.status)
                                ? 'bg-emerald-500 text-black shadow-[0_0_15px_rgba(16,185,129,0.5)]'
                                : seat.hand.status === 'push'
                                ? 'bg-slate-500 text-white'
                                : 'bg-red-500 text-white'
                            )}
                          >
                            {(seat.hand.status as string) === 'busted_lost'
                              ? 'busted'
                              : seat.hand.status}
                          </motion.span>
                        )}
                    </div>

                    <div
                      className={cn(
                        'flex shrink-0 relative items-center justify-center',
                        table.seats.length > 5
                          ? 'pl-[10px] sm:pl-[14px] md:pl-[20px]'
                          : 'pl-[14px] sm:pl-[20px] md:pl-[26px]'
                      )}
                    >
                      {seat.hand.status === 'blackjack' && !isRoundSettlingRevealPending && (
                        <GoldenWreath delay={0.15} />
                      )}
                      <AnimatePresence>
                        {seat.hand.cards.map((c, idx) => {
                          const pan =
                            table.seats.length > 1
                              ? (seatIdx / (table.seats.length - 1)) * 2 - 1
                              : 0;
                          const cardDelayIndex = isSplitHandSeat
                            ? idx === 0
                              ? 0
                              : 1
                            : idx < 2
                            ? idx * (activeDealtCount + 1) + seatDealRank
                            : 0;
                          return renderCard(c, idx, cardDelayIndex, pan);
                        })}
                      </AnimatePresence>
                    </div>

                    {Boolean(
                      (seat.hand.sideBets &&
                        (seat.hand.sideBets.pair > 0 ||
                          seat.hand.sideBets.twentyOnePlusThree > 0)) ||
                        (seat.hand.insuranceBet && seat.hand.insuranceBet > 0)
                    ) && (
                      <div className="relative mt-1.5 sm:mt-2 flex gap-1 sm:gap-1.5 z-20 justify-center items-center shrink-0">
                        {seat.hand.sideBets && seat.hand.sideBets.pair > 0 && (
                          <div
                            className={cn(
                              'w-[34px] h-[34px] sm:w-[38px] sm:h-[38px] md:w-[42px] md:h-[42px] rounded-full flex flex-col items-center justify-center border text-[7px] sm:text-[9px] font-bold tracking-tighter uppercase transition-all duration-500 relative shrink-0',
                              isPairWon === true
                                ? 'bg-green-500/90 border-green-300 text-white shadow-[0_0_15px_rgba(34,197,94,0.75)] scale-110'
                                : isPairWon === false
                                ? 'bg-red-500/30 border-red-500/30 text-white/50'
                                : 'bg-blue-500/80 border-blue-400 text-white shadow-[0_0_10px_rgba(59,130,246,0.5)]'
                            )}
                          >
                            <span>Pair</span>
                            <span className="font-mono text-[7px] sm:text-[8px] md:text-[9px] leading-none">
                              {isPairWon === true && (seat.hand.sideBetPairWon || 0) > 0
                                ? `+$${seat.hand.sideBetPairWon}`
                                : `$${seat.hand.sideBets.pair}`}
                            </span>
                            {isPairWon === true && (
                              <div className="absolute -top-1 -right-1 text-[9px] sm:text-[10px]">
                                ✅
                              </div>
                            )}
                            {isPairWon === false && (
                              <div className="absolute -top-1 -right-1 text-[9px] sm:text-[10px] opacity-50">
                                ❌
                              </div>
                            )}
                          </div>
                        )}
                        {seat.hand.sideBets && seat.hand.sideBets.twentyOnePlusThree > 0 && (
                          <div
                            className={cn(
                              'w-[34px] h-[34px] sm:w-[38px] sm:h-[38px] md:w-[42px] md:h-[42px] rounded-full flex flex-col items-center justify-center border text-[7px] sm:text-[9px] font-bold tracking-tighter uppercase transition-all duration-500 relative shrink-0',
                              isPlus3Won === true
                                ? 'bg-green-500/90 border-green-300 text-white shadow-[0_0_15px_rgba(34,197,94,0.75)] scale-110'
                                : isPlus3Won === false
                                ? 'bg-red-500/30 border-red-500/30 text-white/50'
                                : 'bg-[#ffc53d] border-[#eaaa08] text-black shadow-[0_0_10px_rgba(255,197,61,0.5)]'
                            )}
                          >
                            <span>21+3</span>
                            <span className="font-mono text-[7px] sm:text-[8px] md:text-[9px] leading-none">
                              {isPlus3Won === true && (seat.hand.sideBetPlus3Won || 0) > 0
                                ? `+$${seat.hand.sideBetPlus3Won}`
                                : `$${seat.hand.sideBets.twentyOnePlusThree}`}
                            </span>
                            {isPlus3Won === true && (
                              <div className="absolute -top-1 -right-1 text-[9px] sm:text-[10px]">
                                ✅
                              </div>
                            )}
                            {isPlus3Won === false && (
                              <div className="absolute -top-1 -right-1 text-[9px] sm:text-[10px] opacity-50">
                                ❌
                              </div>
                            )}
                          </div>
                        )}
                        {seat.hand.insuranceBet && seat.hand.insuranceBet > 0 && (
                          <div className="w-[34px] h-[34px] sm:w-[38px] sm:h-[38px] md:w-[42px] md:h-[42px] rounded-full flex flex-col items-center justify-center border text-[6px] sm:text-[8px] font-bold tracking-tighter uppercase transition-all duration-500 relative shrink-0 bg-purple-600/80 border-purple-400 text-white shadow-[0_0_10px_rgba(147,51,234,0.5)]">
                            <span>Insure</span>
                            <span className="font-mono text-[7px] sm:text-[8px] md:text-[10px]">
                              ${seat.hand.insuranceBet}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {seat.userId !== null && (
                  <div className="absolute bottom-[60px] sm:bottom-[68px] md:bottom-[78px] [@media(max-height:740px)]:!bottom-[58px] [@media(max-height:520px)_and_(orientation:landscape)]:!bottom-[44px] [@media(max-height:520px)_and_(orientation:landscape)]:scale-[0.74] left-1/2 -translate-x-1/2 flex flex-col items-center pointer-events-none z-[100] w-full justify-end">
                    {(() => {
                      const isWaitSettled =
                        table.status === 'waiting' &&
                        !isRoundSettlingRevealPending &&
                        recentWinAmount !== null;
                      const sr = isWaitSettled
                        ? table.lastRoundSummary?.seatResults?.find(
                            (s) => s.seatIndex === seatIdx && s.userId === seat.userId
                          )
                        : null;
                      const isSecretOpponentBet = Boolean(
                        isTournament &&
                          table.status === 'waiting' &&
                          seat.isReady &&
                          seat.userId !== currentUser.id &&
                          (!seat.hand || seat.hand.bet <= 0)
                      );
                      const handBetAmount = seat.hand
                        ? seat.hand.bet +
                          (seat.hand.sideBets?.pair || 0) +
                          (seat.hand.sideBets?.twentyOnePlusThree || 0) +
                          (seat.hand.insuranceBet || 0)
                        : 0;
                      const settledBetAmount = sr
                        ? (sr.bet || 0) + (sr.sideBet || 0) + (sr.insuranceBet || 0)
                        : 0;
                      const showLivePreview = Boolean(
                        table.status === 'waiting' &&
                          !sr &&
                          !seat.isReady &&
                          handBetAmount <= 0 &&
                          seat.userId === currentUser.id &&
                          previewBetAmount > 0
                      );
                      const displayAmount = sr
                        ? settledBetAmount
                        : handBetAmount > 0
                        ? handBetAmount
                        : showLivePreview
                        ? previewBetAmount
                        : 0;

                      if (!isSecretOpponentBet && displayAmount <= 0) return null;

                      const useBonus =
                        !isTournament &&
                        Boolean(seat.userId && table.userBalances?.[seat.userId]?.currency === 'Bonus');
                      const isDoubledStack = Boolean(
                        sr ? sr.isDouble : seat.hand?.isDoubled
                      );

                      return (
                        <CasinoChipStack
                          amount={displayAmount}
                          isDoubled={isDoubledStack}
                          isBonusCurrency={useBonus}
                          isPreview={showLivePreview}
                          isSecretBet={isSecretOpponentBet}
                          settlementNet={sr ? sr.net : null}
                          settlementPayout={sr ? sr.win || 0 : 0}
                          compact={table.seats.length > 5}
                        />
                      );
                    })()}
                  </div>
                )}

                {seat.isSplitHand ? (
                  <div className="absolute bottom-1 sm:bottom-1.5 left-1/2 -translate-x-1/2 z-20 flex flex-col items-center pointer-events-none">
                    <div
                      className={cn(
                        'px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider shadow-md whitespace-nowrap flex items-center gap-1.5',
                        isThisSeatTurn && seatDealRevealed
                          ? 'bg-emerald-950/95 border border-emerald-400/75 text-emerald-200'
                          : 'bg-[#13261b]/90 border border-[#d4af37]/50 text-[#f5d97e]'
                      )}
                    >
                      <span>Split Hand</span>
                      {isThisSeatTurn && seatDealRevealed && actionCountdown !== null && (
                        <span className="font-mono text-amber-300">{actionCountdown}s</span>
                      )}
                    </div>
                  </div>
                ) : (
                  <TableSeatButton
                    seat={seat}
                    seatIdx={seatIdx}
                    totalSeats={table.seats.length}
                    currentUser={currentUser}
                    isSelected={isSelected}
                    isSeatLimitReached={mySeats.length >= 1}
                    dealCountdown={dealCountdown}
                    actionCountdown={isThisSeatTurn && seatDealRevealed ? actionCountdown : null}
                    shakeSeats={shakeSeats}
                    isPending={pendingSeatIndex === seatIdx}
                    isInteractionLocked={pendingSeatIndex !== null || isDealing}
                    isDisconnected={Boolean(
                      seat.userId && disconnectedPlayerIds.includes(seat.userId)
                    )}
                    isWaitingNextRound={isWaitingNextRound}
                    isHandInProgress={Boolean(table.status === 'playing' && seat.hand)}
                    onClick={() => onSeatClick(seatIdx)}
                  />
                )}
              </div>
            );
          })}
        </div>

        <div className="md:hidden absolute left-1.5 right-1.5 sm:left-3 sm:right-3 bottom-[96px] sm:bottom-[94px] [@media(max-height:520px)_and_(orientation:landscape)]:!bottom-[42px] [@media(max-height:520px)_and_(orientation:landscape)]:scale-75 flex justify-between pointer-events-none z-30">
          <button
            type="button"
            onClick={() => onScrollSeats('left')}
            className="pointer-events-auto flex items-center justify-center w-8 h-8 sm:w-10 sm:h-10 rounded-full bg-[#0a180f]/90 hover:bg-[#122e1d] active:scale-95 border-2 border-[#d4af37]/80 text-[#ffd86b] shadow-[0_4px_16px_rgba(0,0,0,0.85)] backdrop-blur-md transition-all cursor-pointer group"
            title="Scroll Seats Left"
          >
            <ChevronLeft className="w-5 h-5 sm:w-6 sm:h-6 group-hover:-translate-x-0.5 transition-transform" />
          </button>
          <button
            type="button"
            onClick={() => onScrollSeats('right')}
            className="pointer-events-auto flex items-center justify-center w-8 h-8 sm:w-10 sm:h-10 rounded-full bg-[#0a180f]/90 hover:bg-[#122e1d] active:scale-95 border-2 border-[#d4af37]/80 text-[#ffd86b] shadow-[0_4px_16px_rgba(0,0,0,0.85)] backdrop-blur-md transition-all cursor-pointer group"
            title="Scroll Seats Right"
          >
            <ChevronRight className="w-5 h-5 sm:w-6 sm:h-6 group-hover:translate-x-0.5 transition-transform" />
          </button>
        </div>
      </div>
    </div>
  );
}
