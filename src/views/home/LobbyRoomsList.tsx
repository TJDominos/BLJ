import React from 'react';
import {
  Trophy,
  Plus,
  Users,
  Lock,
  ChevronRight,
  Settings,
  RefreshCw,
  Loader2,
  AlertCircle,
  Landmark,
} from 'lucide-react';
import {
  canSubmitRoomAction,
  isPrivateTableLockedForUser,
  isPrivateSessionRegularTable,
  useGameStore,
  type Table,
} from '@/store/gameStore';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import { cn } from '@/lib/utils';

export type RoomFilter = 'regular' | 'tournament';

interface LobbyRoomsListProps {
  tables: Record<string, Table>;
  filteredRooms: Table[];
  roomFilter: RoomFilter;
  onChangeFilter: (filter: RoomFilter) => void;
  userHostedTablesCount: number;
  currentUserId?: string;
  unlockedTableIds: Record<string, boolean>;
  roomStatus: string;
  roomError: string | null;
  onReconnectRoom: () => void;
  onSelectTable: (tableId: string) => void;
  onOpenCreateModal: () => void;
  onNavigateManageTables: () => void;
}

export function LobbyRoomsList({
  tables,
  filteredRooms,
  roomFilter,
  onChangeFilter,
  userHostedTablesCount,
  currentUserId,
  unlockedTableIds,
  roomStatus,
  roomError,
  onReconnectRoom,
  onSelectTable,
  onOpenCreateModal,
  onNavigateManageTables,
}: LobbyRoomsListProps) {
  const isRoomReady = useGameStore(canSubmitRoomAction);
  const hasAuthoritativeSnapshot = useGameStore((s) => s.hasAuthoritativeSnapshot);

  return (
    <div className="w-full lg:col-span-7 rounded-2xl bg-[#111714]/95 border border-white/10 p-3.5 sm:p-5 flex flex-col shrink-0 lg:shrink lg:min-h-0 lg:overflow-hidden">
      {/* Top Bar: Regular & Tournament Tabs + Custom Table Button on the same row */}
      <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3 pb-3 sm:pb-4 mb-3 sm:mb-4 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-2.5 flex-nowrap max-w-full overflow-x-auto hide-scrollbar-custom">
          <div className="flex items-center gap-1 sm:gap-1.5 bg-black/40 p-1 sm:p-1.5 rounded-xl border border-white/10 text-xs sm:text-sm shrink-0">
            {(
              [
                { id: 'regular', label: 'Regular' },
                { id: 'tournament', label: 'Tournament' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                onClick={() => onChangeFilter(tab.id)}
                className={cn(
                  'px-2.5 sm:px-4 py-1.5 rounded-lg font-semibold transition-colors cursor-pointer whitespace-nowrap',
                  roomFilter === tab.id ? 'bg-[#d4af37] text-[#090d0b]' : 'text-slate-300 hover:text-white'
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={!isRoomReady}
            onClick={() => {
              if (!isRoomReady) return;
              onOpenCreateModal();
            }}
            className="px-2.5 sm:px-4 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-bold text-[#04120b] bg-gradient-to-b from-emerald-400 to-emerald-600 hover:from-emerald-300 hover:to-emerald-500 border border-emerald-300/40 shadow-[0_4px_14px_rgba(16,185,129,0.28)] transition-all flex items-center gap-1 sm:gap-1.5 whitespace-nowrap cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[2.5]" />
            <span>Custom Table</span>
          </button>
        </div>

        {userHostedTablesCount > 0 && (
          <button
            type="button"
            disabled={!isRoomReady}
            onClick={() => {
              if (!isRoomReady) return;
              onNavigateManageTables();
            }}
            className="px-3 sm:px-4 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold text-slate-200 bg-white/5 hover:bg-white/10 border border-white/10 transition-colors flex items-center gap-1.5 sm:gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Settings className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-[#d4af37]" />
            <span>My Tables ({userHostedTablesCount})</span>
          </button>
        )}
      </div>

      {/* Tables List (Scrollbars hidden) */}
      <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto space-y-3 sm:space-y-4 hide-scrollbar-custom">
        {Object.keys(tables).length === 0 ||
        (!hasAuthoritativeSnapshot && roomStatus !== 'reconnecting' && roomStatus !== 'idle') ? (
          roomStatus === 'error' || roomStatus === 'closed' ? (
            <div className="rounded-2xl p-6 sm:p-8 border border-rose-500/35 bg-[#141b17] text-center space-y-4">
              <div className="w-11 h-11 rounded-full bg-rose-500/15 border border-rose-500/30 flex items-center justify-center mx-auto">
                <AlertCircle className="w-5 h-5 text-rose-400" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base sm:text-lg font-bold text-white">Room Connection Failed</h3>
                <p className="text-xs sm:text-sm text-slate-300 max-w-md mx-auto">
                  {roomError || 'Disconnected from the online multiplayer room server.'}
                </p>
              </div>
              <button
                type="button"
                onClick={onReconnectRoom}
                className="px-5 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-[#090d0b] bg-[#e5c158] hover:bg-[#f5d97e] transition-colors inline-flex items-center gap-2 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Retry Room Connection</span>
              </button>
            </div>
          ) : (
            <div className="rounded-2xl p-6 sm:p-8 border border-[#c6a364]/30 bg-[#141b17] text-center space-y-3">
              <Loader2 className="w-7 h-7 animate-spin text-emerald-400 mx-auto" />
              <h3 className="text-base sm:text-lg font-bold text-white">
                {roomStatus === 'reconnecting'
                  ? 'Reconnecting to Online Room...'
                  : roomStatus === 'idle'
                  ? 'Room Paused While Inactive...'
                  : roomStatus === 'matching'
                  ? 'Matching Online Room...'
                  : 'Connecting to Online Room...'}
              </h3>
              <p className="text-xs sm:text-sm text-slate-400">
                Waiting for authoritative RoomClient match &amp; snapshot...
              </p>
            </div>
          )
        ) : (
          <>
            {(roomStatus === 'error' || roomStatus === 'closed') && (
              <div className="rounded-xl px-4 py-3 border border-rose-500/35 bg-[#1a1314] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                  <p className="text-xs sm:text-sm text-slate-200 truncate">
                    {roomError || 'Disconnected from the online multiplayer room server.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onReconnectRoom}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-bold text-[#090d0b] bg-[#e5c158] hover:bg-[#f5d97e] transition-colors inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Connection</span>
                </button>
              </div>
            )}

            {(roomStatus === 'reconnecting' || roomStatus === 'idle') && (
              <div className="rounded-xl px-4 py-2.5 border border-[#c6a364]/30 bg-[#141b17] flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-400 shrink-0" />
                  <span className="text-xs sm:text-sm text-slate-200 truncate">
                    {roomStatus === 'idle'
                      ? 'Room paused while inactive — interact or return to resume...'
                      : 'Reconnecting to Online Room...'}
                  </span>
                </div>
              </div>
            )}

            {filteredRooms.length === 0 ? (
              <div className="rounded-2xl p-6 sm:p-8 border border-white/10 bg-[#141b17] text-center space-y-2">
                <h3 className="text-base font-bold text-white">
                  No Active {roomFilter === 'tournament' ? 'Tournament' : 'Regular'} Tables
                </h3>
                <p className="text-xs sm:text-sm text-slate-400">
                  Click &ldquo;+ Custom Table&rdquo; above to host a new online table.
                </p>
              </div>
            ) : (
              filteredRooms.map((room) => {
                const isTournament = room.settings.mode === 'tournament';
                const isSystemTable = room.houseId === 'system';
                const occupiedSeats = room.seats.filter(s => s.userId !== null).length;
                const totalSeats = room.settings.maxSeats;
                const isFull = occupiedSeats >= totalSeats;
                const trn = room.settings.tournament;
                const isLockedForMe = isPrivateTableLockedForUser(room, currentUserId, unlockedTableIds);

                return (
                  <div
                    key={room.id}
                    onClick={() => {
                      if (!isRoomReady) return;
                      onSelectTable(room.id);
                    }}
                    className={cn(
                      'group relative rounded-2xl p-4 sm:p-5 md:p-6 border transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4',
                      isRoomReady ? 'cursor-pointer' : 'opacity-65 cursor-not-allowed',
                      isSystemTable
                        ? 'bg-gradient-to-r from-[#14241b] to-[#0f1814] border-[#c6a364]/40 hover:border-[#d4af37]'
                        : 'bg-[#141b17] border-white/10 hover:border-[#c6a364]/50'
                    )}
                  >
                    {/* Left: Table Info & Visual Seat Occupancy */}
                    <div className="min-w-0 flex-1 space-y-3">
                      <div className="flex flex-wrap items-center gap-3">
                        {isTournament ? (
                          <span className="px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-400/30 text-amber-300 text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
                            <Trophy className="w-3.5 h-3.5" /> Tournament
                          </span>
                        ) : (
                          <span className="px-2.5 py-1 rounded-md bg-emerald-500/15 border border-emerald-400/30 text-emerald-300 text-xs font-bold uppercase tracking-wider">
                            {isSystemTable ? 'Standard Table' : 'Creator Custom Room'}
                          </span>
                        )}

                        <h3 className="text-lg sm:text-xl font-bold text-white truncate group-hover:text-[#f5d97e] transition-colors flex items-center gap-2">
                          {(!room.settings.isPublic || room.settings.hasTableCode) && (
                            <Lock className="w-4 h-4 text-amber-400 shrink-0" title="Private Table (4-Digit Code)" />
                          )}
                          <span className="truncate">{room.name}</span>
                        </h3>

                        {(!room.settings.isPublic || room.settings.hasTableCode) && (
                          <span className="px-2.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-400/35 text-amber-300 text-xs font-semibold flex items-center gap-1.5 shrink-0">
                            <Lock className="w-3 h-3" />
                            <span>
                              Private
                              {room.houseId === currentUserId &&
                              room.settings.tableCode &&
                              room.settings.tableCode !== '****'
                                ? ` · ${room.settings.tableCode}`
                                : ''}
                            </span>
                          </span>
                        )}

                        {!isSystemTable && (room.houseName || room.houseAvatar) && (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-white/[0.04] border border-white/10 text-xs text-slate-300 shrink-0 max-w-[180px]">
                            {room.houseAvatar ? (
                              <img
                                src={room.houseAvatar}
                                alt={room.houseName || 'Host'}
                                className="w-4 h-4 rounded-full object-cover shrink-0"
                              />
                            ) : (
                              <span className="w-4 h-4 rounded-full bg-[#126b6f] text-white text-[9px] font-bold flex items-center justify-center shrink-0">
                                {(room.houseName || 'H').charAt(0).toUpperCase()}
                              </span>
                            )}
                            <span className="truncate">{room.houseName || 'Host'}</span>
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 sm:gap-x-6 text-xs sm:text-base text-slate-200">
                        {isTournament && trn ? (
                          <>
                            <div className="flex items-center gap-1.5 sm:gap-2">
                              <CurrencyIcon currency="Chip" className="w-4 h-4 shrink-0" />
                              <span className="text-slate-400">Ticket:</span>
                              <span className="font-mono font-bold text-[#ffc53d]">
                                {trn.ticketPrice} Coins
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 sm:gap-2">
                              <span className="text-slate-400">Allowance:</span>
                              <span className="font-mono font-bold text-emerald-300">
                                {(trn.startingChips || 5000).toLocaleString()}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 sm:gap-2">
                              <span className="text-slate-400">Win Rule:</span>
                              <span className="font-mono font-semibold text-amber-200">
                                {trn.isSurvivorCap ? `Top ${trn.targetSurvivors}` : ''}
                                {trn.isSurvivorCap && trn.isHardCapRounds ? ' · ' : ''}
                                {trn.isHardCapRounds ? `${trn.maxRounds} Rds` : ''}
                              </span>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="flex items-center gap-1.5 sm:gap-2">
                              <CurrencyIcon currency="Chip" className="w-4 h-4 shrink-0" />
                              <span className="text-slate-400">Bet Limits:</span>
                              <span className="font-mono font-bold text-white">
                                {room.settings.minBet} – {room.settings.maxBet}
                              </span>
                            </div>
                            {isPrivateSessionRegularTable(room) && (
                              <div className="flex items-center gap-1.5">
                                <Landmark className="w-4 h-4 text-amber-400 shrink-0" />
                                <span className="text-slate-400">Bankroll:</span>
                                <span className="font-mono font-bold text-amber-300">
                                  {Math.floor(room.liquidity || 0).toLocaleString()}
                                </span>
                              </div>
                            )}
                          </>
                        )}

                        <div className="flex items-center gap-1.5 sm:gap-2">
                          <Users className="w-4 h-4 text-slate-400 shrink-0" />
                          <span className={cn('font-mono font-bold', isFull ? 'text-amber-400' : 'text-emerald-400')}>
                            {occupiedSeats}/{totalSeats} Seats
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {Array.from({ length: totalSeats }).map((_, idx) => {
                            const taken = Boolean(room.seats[idx]?.userId);
                            return (
                              <span
                                key={idx}
                                className={cn(
                                  'w-2.5 h-2.5 rounded-full transition-colors',
                                  taken ? 'bg-[#d4af37]' : 'bg-white/20'
                                )}
                              />
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    {/* Right: Single Enter Table / Enter PIN Button */}
                    <button
                      type="button"
                      disabled={!isRoomReady}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isRoomReady) return;
                        onSelectTable(room.id);
                      }}
                      className="w-full sm:w-auto min-h-[44px] px-4 sm:px-5 py-2.5 sm:py-3 rounded-xl text-sm sm:text-base font-bold text-[#090d0b] bg-[#e5c158] group-hover:bg-[#f5d97e] transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {isLockedForMe ? (
                        <>
                          <Lock className="w-4 h-4" />
                          <span>Enter PIN</span>
                        </>
                      ) : (
                        <>
                          <span>Enter Table</span>
                          <ChevronRight className="w-5 h-5" />
                        </>
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </>
        )}
      </div>
    </div>
  );
}
