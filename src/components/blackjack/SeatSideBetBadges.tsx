import React from 'react';
import { cn } from '@/lib/utils';
import type { Hand } from '@/store/gameStore';

interface SeatSideBetBadgesProps {
  hand: Hand;
  isPairWon: boolean | null;
  isPlus3Won: boolean | null;
}

const BADGE_SIZE_CLASS =
  'w-[34px] h-[34px] sm:w-[36px] sm:h-[36px] md:w-[40px] md:h-[40px] [@media(max-height:760px)]:!w-[32px] [@media(max-height:760px)]:!h-[32px] rounded-full flex flex-col items-center justify-center border font-bold tracking-tighter uppercase transition-all duration-500 relative shrink-0';

export function SeatSideBetBadges({
  hand,
  isPairWon,
  isPlus3Won,
}: SeatSideBetBadgesProps) {
  const pairBet = hand.sideBets?.pair ?? 0;
  const plus3Bet = hand.sideBets?.twentyOnePlusThree ?? 0;
  const insuranceBet = hand.insuranceBet ?? 0;

  if (pairBet <= 0 && plus3Bet <= 0 && insuranceBet <= 0) {
    return null;
  }

  return (
    <div className="relative mt-1 sm:mt-1.5 [@media(max-height:760px)]:mt-1 flex gap-1 sm:gap-1.5 z-20 justify-center items-center shrink-0">
      {pairBet > 0 && (
        <div
          className={cn(
            BADGE_SIZE_CLASS,
            'text-[7px] sm:text-[9px] [@media(max-height:760px)]:!text-[7px]',
            isPairWon === true
              ? 'bg-green-500/90 border-green-300 text-white shadow-[0_0_15px_rgba(34,197,94,0.75)] scale-110'
              : isPairWon === false
              ? 'bg-red-500/30 border-red-500/30 text-white/50'
              : 'bg-blue-500/80 border-blue-400 text-white shadow-[0_0_10px_rgba(59,130,246,0.5)]'
          )}
        >
          <span>Pair</span>
          <span className="font-mono text-[7px] sm:text-[8px] md:text-[9px] [@media(max-height:760px)]:!text-[7px] leading-none">
            {isPairWon === true && (hand.sideBetPairWon || 0) > 0
              ? `+$${hand.sideBetPairWon}`
              : `$${pairBet}`}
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

      {plus3Bet > 0 && (
        <div
          className={cn(
            BADGE_SIZE_CLASS,
            'text-[7px] sm:text-[9px] [@media(max-height:760px)]:!text-[7px]',
            isPlus3Won === true
              ? 'bg-green-500/90 border-green-300 text-white shadow-[0_0_15px_rgba(34,197,94,0.75)] scale-110'
              : isPlus3Won === false
              ? 'bg-red-500/30 border-red-500/30 text-white/50'
              : 'bg-[#ffc53d] border-[#eaaa08] text-black shadow-[0_0_10px_rgba(255,197,61,0.5)]'
          )}
        >
          <span>21+3</span>
          <span className="font-mono text-[7px] sm:text-[8px] md:text-[9px] [@media(max-height:760px)]:!text-[7px] leading-none">
            {isPlus3Won === true && (hand.sideBetPlus3Won || 0) > 0
              ? `+$${hand.sideBetPlus3Won}`
              : `$${plus3Bet}`}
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

      {insuranceBet > 0 && (
        <div
          className={cn(
            BADGE_SIZE_CLASS,
            'text-[6px] sm:text-[8px] [@media(max-height:760px)]:!text-[6px] bg-purple-600/80 border-purple-400 text-white shadow-[0_0_10px_rgba(147,51,234,0.5)]'
          )}
        >
          <span>Insure</span>
          <span className="font-mono text-[7px] sm:text-[8px] md:text-[9px] [@media(max-height:760px)]:!text-[7px] leading-none">
            ${insuranceBet}
          </span>
        </div>
      )}
    </div>
  );
}
