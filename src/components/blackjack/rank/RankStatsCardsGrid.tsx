import React from 'react';
import { cn } from '@/lib/utils';
import type { RankAggregatedStats } from './useRankStats';

interface RankStatsCardsGridProps {
  activeTab: 'all' | 'regular' | 'tournament';
  stats: RankAggregatedStats;
}

export function RankStatsCardsGrid({ activeTab, stats }: RankStatsCardsGridProps) {
  if (activeTab === 'all') {
    return (
      <div className="grid grid-cols-2 gap-2.5">
        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Total Rounds</div>
          <div className="text-xl font-mono font-bold text-white mt-1">{stats.totalRounds}</div>
          <div className="text-[10px] text-emerald-400 font-mono mt-0.5">
            {stats.totalWins} wins ({stats.overallWinRate}%)
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Total Net Won</div>
          <div className={cn('text-xl font-mono font-bold mt-1', stats.totalNet >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
            {stats.totalNet >= 0 ? '+' : ''}{stats.totalNet.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">Coins</div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Blackjacks</div>
          <div className="text-xl font-mono font-bold text-[#ffd86b] mt-1">
            {stats.regular.blackjacks + stats.tournament.blackjacks}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">Natural 21s</div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Best Single Win</div>
          <div className="text-xl font-mono font-bold text-emerald-400 mt-1">
            +{stats.bestSingleWin.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">Highest Hand Net</div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Side Bets Won</div>
          <div className="text-xl font-mono font-bold text-sky-300 mt-1">
            {stats.sideBets.wins}
            <span className="text-xs text-slate-400 font-normal">/{stats.sideBets.hands}</span>
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            Pair: {stats.sideBets.pairWins} · 21+3: {stats.sideBets.plus3Wins}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Side Bets Net</div>
          <div className={cn('text-xl font-mono font-bold mt-1', stats.sideBets.net >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
            {stats.sideBets.net >= 0 ? '+' : ''}{stats.sideBets.net.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            Paid: +{stats.sideBets.grossWin.toLocaleString()}
          </div>
        </div>
      </div>
    );
  }

  if (activeTab === 'regular') {
    return (
      <div className="grid grid-cols-2 gap-2.5">
        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Regular Hands</div>
          <div className="text-xl font-mono font-bold text-white mt-1">{stats.regular.rounds}</div>
          <div className="text-[10px] text-emerald-400 font-mono mt-0.5">
            {stats.regular.wins} wins ({stats.regular.winRate}%)
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Regular Net Won</div>
          <div className={cn('text-xl font-mono font-bold mt-1', stats.regular.net >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
            {stats.regular.net >= 0 ? '+' : ''}{stats.regular.net.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">Coins</div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Double Downs</div>
          <div className="text-xl font-mono font-bold text-[#ffd86b] mt-1">{stats.regular.doubles}</div>
          <div className="text-[10px] text-slate-400 mt-0.5">2x Multipliers</div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Natural BJ</div>
          <div className="text-xl font-mono font-bold text-emerald-400 mt-1">{stats.regular.blackjacks}</div>
          <div className="text-[10px] text-slate-400 mt-0.5">Pays 3:2</div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Side Bets Won</div>
          <div className="text-xl font-mono font-bold text-sky-300 mt-1">
            {stats.regular.sideBetWins}
            <span className="text-xs text-slate-400 font-normal">/{stats.regular.sideBetHands}</span>
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            Pair: {stats.regular.pairWins} · 21+3: {stats.regular.plus3Wins}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider">Side Bets Net</div>
          <div className={cn('text-xl font-mono font-bold mt-1', stats.regular.sideBetNet >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
            {stats.regular.sideBetNet >= 0 ? '+' : ''}{stats.regular.sideBetNet.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            Paid: +{stats.regular.sideBetGrossWin.toLocaleString()}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-2.5">
      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
        <div className="text-[10px] text-slate-400 uppercase tracking-wider">Tournaments Entered</div>
        <div className="text-xl font-mono font-bold text-white mt-1">{stats.tournament.entered}</div>
        <div className="text-[10px] text-amber-300 font-mono mt-0.5">
          {stats.tournament.topFinishes} 1st Place Wins
        </div>
      </div>

      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
        <div className="text-[10px] text-slate-400 uppercase tracking-wider">Tournament Net</div>
        <div className={cn('text-xl font-mono font-bold mt-1', stats.tournament.net >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
          {stats.tournament.net >= 0 ? '+' : ''}{stats.tournament.net.toLocaleString()}
        </div>
        <div className="text-[10px] text-slate-400 mt-0.5">Prizes &amp; Payouts</div>
      </div>

      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
        <div className="text-[10px] text-slate-400 uppercase tracking-wider">Rounds Survived</div>
        <div className="text-xl font-mono font-bold text-[#ffd86b] mt-1">{stats.tournament.rounds}</div>
        <div className="text-[10px] text-emerald-400 font-mono mt-0.5">
          {stats.tournament.wins} hands won
        </div>
      </div>

      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
        <div className="text-[10px] text-slate-400 uppercase tracking-wider">Tournament Win Rate</div>
        <div className="text-xl font-mono font-bold text-amber-400 mt-1">{stats.tournament.winRate}%</div>
        <div className="text-[10px] text-slate-400 mt-0.5">Per-hand win rate</div>
      </div>

      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
        <div className="text-[10px] text-slate-400 uppercase tracking-wider">Side Bets Won</div>
        <div className="text-xl font-mono font-bold text-sky-300 mt-1">
          {stats.tournament.sideBetWins}
          <span className="text-xs text-slate-400 font-normal">/{stats.tournament.sideBetHands}</span>
        </div>
        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
          Pair: {stats.tournament.pairWins} · 21+3: {stats.tournament.plus3Wins}
        </div>
      </div>

      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/5">
        <div className="text-[10px] text-slate-400 uppercase tracking-wider">Side Bets Net</div>
        <div className={cn('text-xl font-mono font-bold mt-1', stats.tournament.sideBetNet >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
          {stats.tournament.sideBetNet >= 0 ? '+' : ''}{stats.tournament.sideBetNet.toLocaleString()}
        </div>
        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
          Paid: +{stats.tournament.sideBetGrossWin.toLocaleString()}
        </div>
      </div>
    </div>
  );
}
