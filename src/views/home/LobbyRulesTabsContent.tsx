import React from 'react';
import { Trophy } from 'lucide-react';

interface LobbyRulesTabsContentProps {
  activeTab: 'core' | 'sidebets' | 'modes';
}

export function LobbyRulesTabsContent({ activeTab }: LobbyRulesTabsContentProps) {
  if (activeTab === 'core') {
    return (
      <div className="grid grid-cols-2 gap-2">
        {/* 1. Blackjack 3:2 Visual Tile */}
        <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex items-center -space-x-1.5 shrink-0">
              <div className="w-5 h-7 rounded bg-white text-slate-950 border border-[#d4af37] shadow flex items-center justify-center text-[9px] font-black -rotate-6">
                A♠
              </div>
              <div className="w-5 h-7 rounded bg-white text-red-600 border border-[#d4af37] shadow flex items-center justify-center text-[9px] font-black rotate-6">
                K♦
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-white truncate">Blackjack</div>
              <div className="text-[10px] text-slate-400 truncate">A + 10/J/Q/K</div>
            </div>
          </div>
          <span className="font-mono font-black text-xs sm:text-sm text-[#f5d97e] bg-[#d4af37]/15 border border-[#d4af37]/30 px-2 py-0.5 rounded-md shrink-0">
            3:2
          </span>
        </div>

        {/* 2. Standard Win 1:1 Visual Tile */}
        <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
              <Trophy className="w-3.5 h-3.5 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-white truncate">Win Hand</div>
              <div className="text-[10px] text-slate-400 truncate">Beat Dealer</div>
            </div>
          </div>
          <span className="font-mono font-black text-xs sm:text-sm text-emerald-400 bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 rounded-md shrink-0">
            1:1
          </span>
        </div>

        {/* 3. Insurance 2:1 Visual Tile */}
        <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-sky-500/15 border border-sky-400/30 flex flex-col items-center justify-center shrink-0 leading-none">
              <span className="text-[9px] font-black text-sky-300">A</span>
              <span className="text-[7px] font-bold text-sky-400 uppercase">Ins</span>
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-white truncate">Insurance</div>
              <div className="text-[10px] text-slate-400 truncate">vs Dealer A</div>
            </div>
          </div>
          <span className="font-mono font-black text-xs sm:text-sm text-sky-300 bg-sky-500/15 border border-sky-400/30 px-2 py-0.5 rounded-md shrink-0">
            2:1
          </span>
        </div>

        {/* 4. Dealer Rule Visual Tile */}
        <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-amber-500/15 border border-amber-400/30 flex items-center justify-center font-mono font-black text-xs text-amber-300 shrink-0">
              17
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-white truncate">Dealer</div>
              <div className="text-[10px] text-slate-400 truncate">Hit ≤16</div>
            </div>
          </div>
          <span className="font-mono font-bold text-[11px] sm:text-xs text-slate-100 bg-white/10 border border-white/15 px-2 py-0.5 rounded-md shrink-0">
            Stand 17
          </span>
        </div>

        {/* 5. Last Rule: 6-Deck Shoe Visual Tile */}
        <div className="col-span-2 flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="relative w-8 h-7 flex items-center justify-center shrink-0">
              <div className="w-5 h-6 rounded bg-emerald-900 border border-white/30 absolute left-0.5 top-0.5 shadow" />
              <div className="w-5 h-6 rounded bg-red-600 border border-red-300 absolute left-1.5 top-0.5 shadow flex items-center justify-center text-[7px] font-black text-white">
                75%
              </div>
              <div className="w-5 h-6 rounded bg-[#18452B] border border-[#d4af37]/70 absolute left-2.5 top-0.5 shadow" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-white truncate">6-Deck Shoe</div>
              <div className="text-[10px] text-slate-400 truncate">Reshuffled at 75% cut card</div>
            </div>
          </div>
          <span className="font-mono font-bold text-[11px] sm:text-xs text-[#ffc53d] bg-[#ffc53d]/10 border border-[#ffc53d]/30 px-2 py-0.5 rounded-md shrink-0">
            6 Decks · 75%
          </span>
        </div>
      </div>
    );
  }

  if (activeTab === 'sidebets') {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        {/* Perfect Pair Visual Graphics */}
        <div className="rounded-xl bg-white/[0.03] border border-white/5 p-2.5 space-y-2 text-xs">
          <div className="flex items-center justify-between border-b border-white/5 pb-1.5">
            <span className="text-xs font-bold text-[#f5d97e]">Perfect Pair</span>
            <span className="text-[10px] text-slate-400 font-mono">1st 2 Cards</span>
          </div>

          <div className="flex items-center justify-between gap-2 bg-black/25 px-2 py-1.5 rounded-lg border border-white/5">
            <div className="flex items-center gap-2 min-w-0">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-5 h-6 rounded bg-white text-slate-950 border border-[#d4af37] shadow flex items-center justify-center text-[9px] font-black -rotate-6">Q♠</span>
                <span className="w-5 h-6 rounded bg-white text-slate-950 border border-[#d4af37] shadow flex items-center justify-center text-[9px] font-black rotate-6">Q♠</span>
              </div>
              <span className="text-[11px] font-semibold text-slate-200 truncate">Same Suit</span>
            </div>
            <span className="font-mono font-black text-xs text-[#f5d97e] bg-[#d4af37]/15 border border-[#d4af37]/30 px-1.5 py-0.5 rounded shrink-0">25:1</span>
          </div>

          <div className="flex items-center justify-between gap-2 bg-black/25 px-2 py-1.5 rounded-lg border border-white/5">
            <div className="flex items-center gap-2 min-w-0">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-5 h-6 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[9px] font-black -rotate-6">Q♥</span>
                <span className="w-5 h-6 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[9px] font-black rotate-6">Q♦</span>
              </div>
              <span className="text-[11px] font-semibold text-slate-200 truncate">Same Color</span>
            </div>
            <span className="font-mono font-black text-xs text-white bg-white/10 border border-white/15 px-1.5 py-0.5 rounded shrink-0">12:1</span>
          </div>

          <div className="flex items-center justify-between gap-2 bg-black/25 px-2 py-1.5 rounded-lg border border-white/5">
            <div className="flex items-center gap-2 min-w-0">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-5 h-6 rounded bg-white text-slate-950 border border-slate-300 shadow flex items-center justify-center text-[9px] font-black -rotate-6">Q♠</span>
                <span className="w-5 h-6 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[9px] font-black rotate-6">Q♥</span>
              </div>
              <span className="text-[11px] font-semibold text-slate-200 truncate">Mixed</span>
            </div>
            <span className="font-mono font-black text-xs text-slate-200 bg-white/5 border border-white/10 px-1.5 py-0.5 rounded shrink-0">6:1</span>
          </div>
        </div>

        {/* 21 + 3 Poker Visual Graphics */}
        <div className="rounded-xl bg-white/[0.03] border border-white/5 p-2.5 space-y-1.5 text-xs">
          <div className="flex items-center justify-between border-b border-white/5 pb-1.5">
            <span className="text-xs font-bold text-emerald-400">21 + 3 Poker</span>
            <span className="text-[10px] text-slate-400 font-mono">Your 2 + Dealer 1</span>
          </div>

          <div className="flex items-center justify-between gap-1.5 bg-black/25 px-2 py-1 rounded-lg border border-white/5">
            <div className="flex items-center gap-1.5 min-w-0">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-4.5 h-5.5 rounded bg-white text-slate-950 border border-[#d4af37] shadow flex items-center justify-center text-[8px] font-black">K♠</span>
                <span className="w-4.5 h-5.5 rounded bg-white text-slate-950 border border-[#d4af37] shadow flex items-center justify-center text-[8px] font-black">K♠</span>
                <span className="w-4.5 h-5.5 rounded bg-white text-slate-950 border border-[#d4af37] shadow flex items-center justify-center text-[8px] font-black">K♠</span>
              </div>
              <span className="text-[10px] font-semibold text-slate-200 truncate">Suited 3</span>
            </div>
            <span className="font-mono font-black text-[11px] text-emerald-300 bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 rounded shrink-0">100:1</span>
          </div>

          <div className="flex items-center justify-between gap-1.5 bg-black/25 px-2 py-1 rounded-lg border border-white/5">
            <div className="flex items-center gap-1.5 min-w-0">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-4.5 h-5.5 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[8px] font-black">9♥</span>
                <span className="w-4.5 h-5.5 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[8px] font-black">10♥</span>
                <span className="w-4.5 h-5.5 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[8px] font-black">J♥</span>
              </div>
              <span className="text-[10px] font-semibold text-slate-200 truncate">Str. Flush</span>
            </div>
            <span className="font-mono font-black text-[11px] text-[#f5d97e] bg-[#d4af37]/15 border border-[#d4af37]/30 px-1.5 py-0.5 rounded shrink-0">40:1</span>
          </div>

          <div className="flex items-center justify-between gap-1.5 bg-black/25 px-2 py-1 rounded-lg border border-white/5">
            <div className="flex items-center gap-1.5 min-w-0">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-4.5 h-5.5 rounded bg-white text-slate-950 border border-slate-300 shadow flex items-center justify-center text-[8px] font-black">8♠</span>
                <span className="w-4.5 h-5.5 rounded bg-white text-red-600 border border-slate-300 shadow flex items-center justify-center text-[8px] font-black">8♥</span>
                <span className="w-4.5 h-5.5 rounded bg-white text-slate-950 border border-slate-300 shadow flex items-center justify-center text-[8px] font-black">8♣</span>
              </div>
              <span className="text-[10px] font-semibold text-slate-200 truncate">3 of Kind</span>
            </div>
            <span className="font-mono font-black text-[11px] text-white bg-white/10 border border-white/15 px-1.5 py-0.5 rounded shrink-0">30:1</span>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <div className="flex items-center justify-between gap-1 bg-black/25 px-1.5 py-1 rounded-lg border border-white/5">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-4 h-5 rounded bg-white text-slate-950 border border-slate-300 flex items-center justify-center text-[7px] font-black">5♠</span>
                <span className="w-4 h-5 rounded bg-white text-red-600 border border-slate-300 flex items-center justify-center text-[7px] font-black">6♦</span>
                <span className="w-4 h-5 rounded bg-white text-slate-950 border border-slate-300 flex items-center justify-center text-[7px] font-black">7♣</span>
              </div>
              <span className="font-mono font-bold text-[10px] text-slate-200">10:1</span>
            </div>
            <div className="flex items-center justify-between gap-1 bg-black/25 px-1.5 py-1 rounded-lg border border-white/5">
              <div className="flex items-center -space-x-1 shrink-0">
                <span className="w-4 h-5 rounded bg-white text-red-600 border border-slate-300 flex items-center justify-center text-[7px] font-black">2♦</span>
                <span className="w-4 h-5 rounded bg-white text-red-600 border border-slate-300 flex items-center justify-center text-[7px] font-black">7♦</span>
                <span className="w-4 h-5 rounded bg-white text-red-600 border border-slate-300 flex items-center justify-center text-[7px] font-black">K♦</span>
              </div>
              <span className="font-mono font-bold text-[10px] text-slate-200">5:1</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2 text-xs sm:text-sm text-slate-200 leading-snug">
      <div className="p-2.5 sm:p-3 rounded-xl bg-white/[0.03] border border-white/5">
        <span className="font-bold text-white">Double &amp; Split: </span>
        Double on any first 2 cards; split matching ranks up to 4 hands (including split Aces, which can be hit, stood, doubled, or re-split).
      </div>
      <div className="p-2.5 sm:p-3 rounded-xl bg-white/[0.03] border border-white/5">
        <span className="font-bold text-[#f5d97e]">Tournament Ticket &amp; Allowance: </span>
        Buy a ticket with Game Coins for an equal locked Allowance. Prize pool is awarded in Game Coins per Survivor Cap or Round Cap rules.
      </div>
    </div>
  );
}
