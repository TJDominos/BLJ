import React, { useState } from 'react';
import { Crown, ChevronRight, ChevronDown, ChevronUp, Zap } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LobbyRulesTabsContent } from './LobbyRulesTabsContent';

export interface LobbyOnlinePlayerItem {
  userId: string;
  name: string;
  avatar?: string;
  isGameCreator?: boolean;
  tableId?: string;
  tableName?: string;
  isPlaying?: boolean;
}

interface LobbyShowcaseAndInfoPanelProps {
  realOnlineList: LobbyOnlinePlayerItem[];
  onlinePlayersCount: number | null;
  roomStatus?: string;
  currentUserId?: string;
  onSelectTable: (tableId: string) => void;
}

export function LobbyShowcaseAndInfoPanel({
  realOnlineList,
  onlinePlayersCount,
  roomStatus,
  currentUserId,
  onSelectTable,
}: LobbyShowcaseAndInfoPanelProps) {
  const [activeRulesTab, setActiveRulesTab] = useState<'online' | 'core' | 'sidebets' | 'modes'>('online');
  const [isMobileOnlineExpanded, setIsMobileOnlineExpanded] = useState(false);
  const countBadgeText = onlinePlayersCount === null ? '—' : String(onlinePlayersCount);

  return (
    <div className="w-full lg:col-span-5 flex flex-col gap-3 sm:gap-4 shrink-0 lg:shrink lg:min-h-0">
      {/* 1. Blackjack Poker Felt Showcase */}
      <div className="shrink-0 relative rounded-2xl bg-gradient-to-b from-[#164e2e] via-[#113d23] to-[#0b2616] border-2 border-[#6b4c2a] shadow-[inset_0_0_42px_rgba(0,0,0,0.75)] p-3 sm:p-5 flex flex-col justify-center overflow-hidden">
        <div className="absolute inset-x-2.5 top-2.5 bottom-2.5 sm:inset-x-3 sm:top-3 sm:bottom-3 rounded-xl sm:rounded-2xl border border-[#d4af37]/20 pointer-events-none" />

        {/* Cards Showcase: Dealer vs Player 21 */}
        <div className="relative z-10 my-0.5 sm:my-1 flex items-center justify-around gap-2 sm:gap-4 py-0.5 sm:py-1">
          <div className="flex flex-col items-center gap-1.5 sm:gap-2">
            <span className="text-[10px] sm:text-sm uppercase tracking-wider text-emerald-200 font-semibold whitespace-nowrap">
              Dealer · 17 Stands
            </span>
            <div className="flex items-center -space-x-2.5 sm:-space-x-3">
              <div className="w-11 h-16 sm:w-14 sm:h-20 rounded-lg overflow-hidden border border-[#d4af37]/70 shadow-xl flex items-center justify-center -rotate-6 bg-[#18452B] shrink-0">
                <img
                  src="/card-back.png"
                  alt="Dealer Hole Card"
                  className="w-full h-full object-cover rounded-md"
                />
              </div>
              <div className="w-11 h-16 sm:w-14 sm:h-20 rounded-lg bg-white text-slate-900 border border-slate-200 shadow-lg p-1.5 sm:p-2 flex flex-col justify-between rotate-6">
                <div className="text-[10px] sm:text-xs font-black leading-none">7♣</div>
                <div className="self-center text-base sm:text-xl leading-none">♣</div>
                <div className="text-[10px] sm:text-xs font-black leading-none self-end rotate-180">7</div>
              </div>
            </div>
          </div>

          <div className="flex flex-col items-center gap-0.5 sm:gap-1 shrink-0">
            <span className="text-sm sm:text-base font-mono font-bold text-[#f5d97e] tracking-widest">VS</span>
            <span className="text-[10px] sm:text-xs text-emerald-200/75 whitespace-nowrap">Live Table</span>
          </div>

          <div className="flex flex-col items-center gap-1.5 sm:gap-2">
            <span className="text-[10px] sm:text-sm uppercase tracking-wider text-[#f5d97e] font-bold whitespace-nowrap">
              Natural 21 · 3:2
            </span>
            <div className="flex items-center -space-x-2.5 sm:-space-x-3">
              <div className="w-11 h-16 sm:w-14 sm:h-20 rounded-lg bg-white text-slate-950 border-2 border-[#d4af37] shadow-xl p-1.5 sm:p-2 flex flex-col justify-between -rotate-6">
                <div className="text-[10px] sm:text-xs font-black leading-none">A♠</div>
                <div className="self-center text-base sm:text-xl leading-none">♠</div>
                <div className="text-[10px] sm:text-xs font-black leading-none self-end rotate-180">A</div>
              </div>
              <div className="w-11 h-16 sm:w-14 sm:h-20 rounded-lg bg-white text-[#dc2626] border-2 border-[#d4af37] shadow-xl p-1.5 sm:p-2 flex flex-col justify-between rotate-6">
                <div className="text-[10px] sm:text-xs font-black leading-none">K♦</div>
                <div className="self-center text-base sm:text-xl leading-none">♦</div>
                <div className="text-[10px] sm:text-xs font-black leading-none self-end rotate-180">K</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 2. Online Players & Game Rules Card (Collapsible on Mobile, Collapsed by Default) */}
      <div className="lg:flex-1 lg:min-h-0 rounded-2xl bg-[#111714]/95 border border-white/10 p-3.5 sm:p-5 flex flex-col overflow-hidden shrink-0">
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-2 shrink-0',
            isMobileOnlineExpanded ? 'pb-3 border-b border-white/10' : 'lg:pb-3 lg:border-b lg:border-white/10'
          )}
        >
          <button
            type="button"
            onClick={() => setIsMobileOnlineExpanded(prev => !prev)}
            className="flex items-center gap-2 text-left cursor-pointer lg:cursor-default"
          >
            <h2 className="text-sm sm:text-lg font-bold text-white tracking-wide whitespace-nowrap flex items-center gap-2">
              {activeRulesTab === 'online' ? (
                <>
                  <Zap className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>Online Players</span>
                  <span className="text-xs font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                    {countBadgeText}
                  </span>
                </>
              ) : (
                <span>Game Rules &amp; Payouts</span>
              )}
            </h2>
            <span className="lg:hidden inline-flex items-center gap-1 text-xs font-semibold text-emerald-300 bg-white/5 border border-white/10 px-2 py-0.5 rounded-lg">
              {isMobileOnlineExpanded ? (
                <>
                  <span>Hide</span>
                  <ChevronUp className="w-3.5 h-3.5" />
                </>
              ) : (
                <>
                  <span>Show</span>
                  <ChevronDown className="w-3.5 h-3.5" />
                </>
              )}
            </span>
          </button>

          <div
            className={cn(
              'items-center gap-1 bg-black/40 p-1 rounded-xl border border-white/10 text-xs max-w-full overflow-x-auto hide-scrollbar-custom',
              isMobileOnlineExpanded ? 'flex' : 'hidden lg:flex'
            )}
          >
            <button
              onClick={() => {
                setActiveRulesTab('online');
                setIsMobileOnlineExpanded(true);
              }}
              className={cn(
                'px-2.5 py-1 rounded-lg font-semibold transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1',
                activeRulesTab === 'online' ? 'bg-emerald-500 text-[#090d0b] font-bold' : 'text-slate-300 hover:text-white'
              )}
            >
              <span>Online ({countBadgeText})</span>
            </button>
            {(
              [
                { id: 'core', label: 'Core' },
                { id: 'sidebets', label: 'Side Bets' },
                { id: 'modes', label: 'Actions' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                onClick={() => {
                  setActiveRulesTab(tab.id);
                  setIsMobileOnlineExpanded(true);
                }}
                className={cn(
                  'px-2.5 py-1 rounded-lg font-semibold transition-colors whitespace-nowrap cursor-pointer',
                  activeRulesTab === tab.id ? 'bg-[#d4af37] text-[#090d0b]' : 'text-slate-300 hover:text-white'
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div
          className={cn(
            'lg:flex-1 lg:min-h-0 overflow-y-auto pt-3 pr-1 space-y-2 text-xs sm:text-sm hide-scrollbar-custom',
            isMobileOnlineExpanded ? 'block max-h-[260px] lg:max-h-none' : 'hidden lg:block'
          )}
        >
          {activeRulesTab === 'online' ? (
            <div className="space-y-2">
              {onlinePlayersCount === null ? (
                <div className="text-center py-8 text-slate-400 text-sm">
                  {roomStatus === 'reconnecting'
                    ? 'Reconnecting to room roster...'
                    : roomStatus === 'connecting' || roomStatus === 'matching'
                    ? 'Connecting to room roster...'
                    : 'Room roster unavailable.'}
                </div>
              ) : realOnlineList.length === 0 ? (
                <div className="text-center py-8 text-slate-400 text-sm">
                  No online players in this room.
                </div>
              ) : (
                realOnlineList.map((player) => {
                  const isMe = player.userId === currentUserId;
                  return (
                    <div
                      key={player.userId}
                      className="flex items-center justify-between gap-3 py-2.5 px-3.5 rounded-xl bg-white/[0.03] hover:bg-white/[0.06] border border-white/5 transition-colors"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="relative shrink-0">
                          <div className="w-8 h-8 rounded-full bg-gradient-to-br from-[#126b6f] to-[#0a3e40] border border-[#d4af37]/40 overflow-hidden flex items-center justify-center text-white font-bold text-xs select-none">
                            {player.avatar ? (
                              <img
                                src={player.avatar}
                                alt={player.name}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              (player.name || 'P').charAt(0).toUpperCase()
                            )}
                          </div>
                          <span
                            className={cn(
                              'absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border border-[#111714]',
                              player.tableId
                                ? 'bg-emerald-400 shadow-[0_0_6px_rgba(16,185,129,0.8)]'
                                : 'bg-sky-400'
                            )}
                            title={player.tableId ? 'At Table' : 'In Lobby'}
                          />
                        </div>

                        <div className="min-w-0">
                          <div className="text-sm font-bold text-white truncate flex items-center gap-1.5">
                            <span className="truncate">{player.name}</span>
                            {player.isGameCreator && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-[#d4af37]/20 border border-[#d4af37]/40 text-[#ffd86b] font-mono shrink-0">
                                <Crown className="w-2.5 h-2.5 shrink-0" />
                                <span>Owner</span>
                              </span>
                            )}
                            {isMe && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-mono shrink-0">
                                You
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 font-mono">
                            {player.tableId ? 'Playing at Table' : 'In Lobby'}
                          </div>
                        </div>
                      </div>

                      <div className="shrink-0">
                        {player.tableId && player.tableName ? (
                          <button
                            type="button"
                            onClick={() => onSelectTable(player.tableId!)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-300 hover:text-white transition-all cursor-pointer max-w-[160px]"
                            title={`Join ${player.tableName}`}
                          >
                            <span className="truncate">{player.tableName}</span>
                            <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                          </button>
                        ) : (
                          <span className="px-2.5 py-1 rounded-lg text-xs font-mono bg-white/5 border border-white/10 text-slate-400">
                            Lobby
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
            <LobbyRulesTabsContent activeTab={activeRulesTab} />
          )}
        </div>
      </div>
    </div>
  );
}
