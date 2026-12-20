import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, History, Loader2 } from 'lucide-react';
import { type GameRecord, type Table } from '@/store/gameStore';
import { cn } from '@/lib/utils';

interface RankHistoryListProps {
  activeTab: 'all' | 'regular' | 'tournament';
  filteredRecords: GameRecord[];
  tables: Record<string, Table>;
  currentUserId?: string;
  personalArchiveStatus: string;
  totalRecordedRoundsCount: number;
  hasMoreServerRounds: boolean;
  isLoadingMoreRounds: boolean;
  onLoadMoreRounds: () => void;
  onJoinTable: (tableId: string) => void;
}

const HISTORY_PAGE_STEP = 20;

export function RankHistoryList({
  activeTab,
  filteredRecords,
  tables,
  currentUserId,
  personalArchiveStatus,
  totalRecordedRoundsCount,
  hasMoreServerRounds,
  isLoadingMoreRounds,
  onLoadMoreRounds,
  onJoinTable,
}: RankHistoryListProps) {
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_STEP);

  useEffect(() => {
    setVisibleCount(HISTORY_PAGE_STEP);
  }, [activeTab]);

  const displayedRecords = useMemo(
    () => filteredRecords.slice(0, visibleCount),
    [filteredRecords, visibleCount]
  );

  const hasMoreLocal = visibleCount < filteredRecords.length;
  const canLoadMore = hasMoreLocal || hasMoreServerRounds;
  const totalLabelCount =
    activeTab === 'all'
      ? Math.max(filteredRecords.length, totalRecordedRoundsCount)
      : filteredRecords.length;

  const handleLoadMore = () => {
    const nextVisible = visibleCount + HISTORY_PAGE_STEP;
    setVisibleCount(nextVisible);
    if (nextVisible >= filteredRecords.length && hasMoreServerRounds && !isLoadingMoreRounds) {
      onLoadMoreRounds();
    }
  };

  return (
    <div className="space-y-2 pt-2">
      <div className="flex items-center justify-between px-1">
        <span className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
          <History className="w-3.5 h-3.5 text-[#ffd86b]" />
          Game History
        </span>
        <span className="text-[10px] text-slate-400 font-mono" data-testid="history-records-count">
          Showing {displayedRecords.length} of {totalLabelCount}
          {activeTab !== 'all' && hasMoreServerRounds ? '+' : ''}
        </span>
      </div>

      <div className="space-y-2" data-testid="history-records-list">
        {personalArchiveStatus === 'loading' && filteredRecords.length === 0 ? (
          <div className="p-6 rounded-xl bg-white/[0.02] border border-white/5 text-center text-xs text-slate-400 space-y-1">
            <p className="font-semibold text-slate-300">Loading persistent archive...</p>
            <p>Fetching your career stats across all rooms &amp; releases.</p>
          </div>
        ) : filteredRecords.length === 0 ? (
          <div className="p-6 rounded-xl bg-white/[0.02] border border-white/5 text-center text-xs text-slate-400 space-y-1">
            <p className="font-semibold text-slate-300">No archived round history yet.</p>
            <p>Completed rounds persist automatically across rooms and versions.</p>
          </div>
        ) : (
          <>
            {displayedRecords.map((record) => {
              const liveTable = tables[record.tableId];
              const targetTable = liveTable && liveTable.status !== 'closed' ? liveTable : undefined;
              const isTournament =
                record.tableMode === 'tournament' ||
                targetTable?.settings.mode === 'tournament';
              const mySeats = (record.seatResults || []).filter((sr) =>
                currentUserId
                  ? sr.userId === currentUserId || sr.userId === 'me'
                  : sr.userId === 'me'
              );
              const mySeat = mySeats[0];
              const net =
                mySeats.length > 0
                  ? mySeats.reduce((sum, s) => sum + (s.net || 0), 0)
                  : record.amountWon ?? 0;
              const actionStr = (mySeat?.action || '').toLowerCase();
              const isBJ = record.result === 'blackjack' || actionStr.includes('blackjack');
              const isHandWon =
                actionStr.includes('won') || isBJ || (!mySeat && record.result === 'win');
              const isPush = actionStr.includes('push') || (!mySeat && record.result === 'push');

              const sideBetBadges: { label: string; won: boolean }[] = [];
              let unmatchedSideLoss = 0;

              for (const s of mySeats) {
                const pBet = Number(s.pairBet || 0);
                const pWin = Number(s.pairWin || 0);
                const p3Bet = Number(s.plus3Bet || 0);
                const p3Win = Number(s.plus3Win || 0);
                const totalSb = Number(s.sideBet || 0);
                const totalSbWin = Number(s.sideBetWin || 0);

                if (pWin > 0) {
                  const mult = pBet > 0 ? Math.round(pWin / pBet) - 1 : 0;
                  const pairName =
                    mult >= 25
                      ? 'Perfect Pair 25:1'
                      : mult >= 12
                      ? 'Colored Pair 12:1'
                      : mult > 0
                      ? `Mixed Pair ${mult}:1`
                      : 'Pair Hit';
                  sideBetBadges.push({ label: `${pairName} (+${pWin})`, won: true });
                } else if (pBet > 0) {
                  unmatchedSideLoss += pBet;
                }

                if (p3Win > 0) {
                  const mult = p3Bet > 0 ? Math.round(p3Win / p3Bet) - 1 : 0;
                  const plus3Name =
                    mult >= 100
                      ? '21+3 Suited Trips 100:1'
                      : mult >= 40
                      ? '21+3 Str. Flush 40:1'
                      : mult >= 30
                      ? '21+3 Trips 30:1'
                      : mult >= 10
                      ? '21+3 Straight 10:1'
                      : mult > 0
                      ? `21+3 Flush ${mult}:1`
                      : '21+3 Hit';
                  sideBetBadges.push({ label: `${plus3Name} (+${p3Win})`, won: true });
                } else if (p3Bet > 0) {
                  unmatchedSideLoss += p3Bet;
                }

                if (pBet === 0 && p3Bet === 0 && pWin === 0 && p3Win === 0 && totalSb > 0) {
                  if (totalSbWin > 0) {
                    sideBetBadges.push({ label: `Side Hit (+${totalSbWin})`, won: true });
                  } else {
                    unmatchedSideLoss += totalSb;
                  }
                }
              }

              if (unmatchedSideLoss > 0) {
                sideBetBadges.push({ label: `Side -${unmatchedSideLoss}`, won: false });
              }

              return (
                <div
                  key={record.id}
                  data-testid="history-round-row"
                  className="p-3 rounded-xl bg-white/[0.03] hover:bg-white/[0.06] border border-white/5 transition-colors space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex items-center gap-1.5">
                      <span
                        className={cn(
                          'px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider',
                          isTournament
                            ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                            : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                        )}
                      >
                        {isTournament ? 'Tournament' : 'Regular'}
                      </span>

                      {targetTable ? (
                        <button
                          type="button"
                          onClick={() => onJoinTable(targetTable.id)}
                          className="text-xs font-semibold text-slate-200 hover:text-[#ffd86b] truncate transition-colors flex items-center gap-0.5 cursor-pointer max-w-[130px]"
                          title={`Join ${targetTable.name}`}
                        >
                          <span className="truncate">{targetTable.name}</span>
                          <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />
                        </button>
                      ) : (
                        <span className="text-xs text-slate-400 truncate max-w-[130px]">
                          {record.tableName ||
                            `Table #${record.tableId.substring(Math.max(0, record.tableId.length - 4))}`}
                        </span>
                      )}
                    </div>

                    <span
                      className={cn(
                        'px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider shrink-0',
                        isBJ
                          ? 'bg-[#ffd86b]/20 text-[#ffd86b] border border-[#ffd86b]/40 font-extrabold'
                          : isHandWon
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                          : isPush
                          ? 'bg-slate-500/20 text-slate-300 border border-slate-500/40'
                          : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                      )}
                    >
                      {isBJ ? 'Blackjack 3:2' : isHandWon ? 'Won' : isPush ? 'Push' : 'Lost'}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-xs text-slate-300 pt-1 border-t border-white/5 gap-2">
                    <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-400 flex-wrap">
                      <span>Score: {mySeat?.score ?? '-'}</span>
                      {record.dealerScore !== undefined && (
                        <span>vs Dealer {record.dealerScore}</span>
                      )}
                      {sideBetBadges.map((badge, bIdx) => (
                        <span
                          key={bIdx}
                          className={cn(
                            'px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border',
                            badge.won
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/40 shadow-[0_0_8px_rgba(16,185,129,0.2)]'
                              : 'bg-white/5 text-slate-400 border-white/10'
                          )}
                        >
                          {badge.label}
                        </span>
                      ))}
                    </div>

                    <div
                      className={cn(
                        'font-mono font-bold text-xs shrink-0',
                        net > 0 ? 'text-emerald-400' : net < 0 ? 'text-rose-400' : 'text-slate-400'
                      )}
                    >
                      {net > 0 ? '+' : ''}
                      {net.toLocaleString()} Coins
                    </div>
                  </div>
                </div>
              );
            })}

            {canLoadMore && (
              <button
                type="button"
                data-testid="history-load-more-btn"
                disabled={isLoadingMoreRounds}
                onClick={handleLoadMore}
                className="w-full py-2.5 px-3 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-semibold text-slate-200 flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
              >
                {isLoadingMoreRounds ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ffd86b]" />
                    <span>Loading more rounds...</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-3.5 h-3.5 text-[#ffd86b]" />
                    <span>Load More History</span>
                  </>
                )}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
