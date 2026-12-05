import React from 'react';
import { Crown, Trophy } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface TableLeaderboardEntry {
  userId: string;
  name: string;
  avatar?: string;
  isGameCreator?: boolean;
  rounds: number;
  wins: number;
  amountWon: number;
  sideBetWins: number;
  sideBetNet: number;
}

interface TableLeaderboardSectionProps {
  tableLeaderboard: TableLeaderboardEntry[];
  currentUserId?: string;
}

export function TableLeaderboardSection({
  tableLeaderboard,
  currentUserId,
}: TableLeaderboardSectionProps) {
  return (
    <div className="space-y-2.5 pt-1">
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
          <Trophy className="w-3.5 h-3.5 text-emerald-400" />
          Table Record
        </span>
        <span className="text-[10px] font-mono text-zinc-400">Sorted by Net Won</span>
      </div>

      <div className="rounded-xl bg-white/[0.02] border border-white/10 overflow-hidden">
        <div className="grid grid-cols-12 py-2 px-3 bg-white/[0.03] border-b border-white/10 text-[10px] font-bold text-white/50 uppercase tracking-widest">
          <span className="col-span-6">Player</span>
          <span className="col-span-3 text-center">Rounds</span>
          <span className="col-span-3 text-right">Net</span>
        </div>

        <div className="divide-y divide-white/5">
          {tableLeaderboard.length === 0 ? (
            <div className="text-center py-8 px-4 text-white/35 text-xs">
              No table records yet. Complete a hand on this table to appear on the leaderboard.
            </div>
          ) : (
            tableLeaderboard.map((user, idx) => {
              const isMe = user.userId === currentUserId;
              return (
                <div
                  key={user.userId}
                  className={cn(
                    'grid grid-cols-12 items-center py-2.5 px-3 hover:bg-white/[0.04] transition-colors',
                    idx === 0 ? 'bg-yellow-500/5' : '',
                    isMe ? 'bg-emerald-500/5' : ''
                  )}
                >
                  <div className="col-span-6 flex items-center gap-2.5 min-w-0 pr-1">
                    <span
                      className={cn(
                        'w-4 text-[11px] font-mono font-bold text-center shrink-0',
                        idx === 0
                          ? 'text-yellow-400'
                          : idx === 1
                          ? 'text-slate-300'
                          : idx === 2
                          ? 'text-amber-500'
                          : 'text-zinc-500'
                      )}
                    >
                      {idx + 1}
                    </span>
                    <div className="relative shrink-0">
                      <div className="w-7 h-7 rounded-full bg-gradient-to-br from-[#126b6f] to-[#0a3e40] border border-white/15 overflow-hidden flex items-center justify-center text-white font-bold text-[11px] select-none">
                        {user.avatar ? (
                          <img
                            src={user.avatar}
                            alt={user.name}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          (user.name || 'P').charAt(0).toUpperCase()
                        )}
                      </div>
                      {idx === 0 && (
                        <div className="absolute -top-1 -right-1 bg-yellow-500 rounded-full p-[2px] shadow-lg">
                          <Crown className="w-2 h-2 text-zinc-950" />
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div
                        className={cn(
                          'text-xs font-bold truncate flex items-center gap-1',
                          idx === 0 ? 'text-yellow-400' : 'text-white'
                        )}
                      >
                        <span className="truncate">{user.name}</span>
                        {user.isGameCreator && (
                          <span className="text-[9px] px-1 py-0.2 rounded bg-[#d4af37]/20 border border-[#d4af37]/35 text-[#ffd86b] font-mono shrink-0">
                            Owner
                          </span>
                        )}
                        {isMe && (
                          <span className="text-[9px] px-1 py-0.2 rounded bg-emerald-500/20 text-emerald-300 font-mono shrink-0">
                            You
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-zinc-400 font-mono flex items-center gap-1.5">
                        <span>{user.wins} wins</span>
                        {user.sideBetWins > 0 && (
                          <span className="text-sky-300">· {user.sideBetWins} side</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="col-span-3 text-center font-mono text-xs text-zinc-300">
                    {user.rounds}
                  </div>

                  <div className="col-span-3 text-right">
                    <span
                      className={cn(
                        'text-xs font-mono font-bold whitespace-nowrap',
                        user.amountWon >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      )}
                    >
                      {user.amountWon >= 0 ? '+' : ''}
                      {user.amountWon.toLocaleString()}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
