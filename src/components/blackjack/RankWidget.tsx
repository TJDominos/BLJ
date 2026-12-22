import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { User, X, RefreshCw, AlertCircle } from 'lucide-react';
import { canSubmitRoomAction, useGameStore } from '@/store/gameStore';
import { useNavigate } from '@/lib/router';
import { cn } from '@/lib/utils';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import { useRankStats } from './rank/useRankStats';
import { RankStatsCardsGrid } from './rank/RankStatsCardsGrid';
import { RankHistoryList } from './rank/RankHistoryList';
import { RankPurchaseHistoryTab } from './rank/RankPurchaseHistoryTab';
import {
  mergeCoinPurchaseRecords,
  summarizeCoinPurchases,
} from './rank/purchaseHistoryHelpers';

interface RankWidgetProps {
  externalOpen?: boolean;
  onExternalClose?: () => void;
  hideFloatingTrigger?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export const RankWidget: React.FC<RankWidgetProps> = ({
  externalOpen,
  onExternalClose,
  hideFloatingTrigger = false,
  onOpenChange,
}) => {
  const {
    personalArchive,
    personalArchiveStatus,
    personalArchiveError,
    fetchPersonalArchive,
    refreshPurchaseHistory,
    loadHistoryPage,
    coinPurchaseHistory,
    playerCoinSummary,
    lastDailyClaimDay,
    playerCareer,
    loadedCareerRounds,
    roundsHistoryNextCursor,
    roundsHistoryHasMore,
    roundsHistoryTotalCount,
    loadedCoinRecords,
    coinsHistoryNextCursor,
    coinsHistoryHasMore,
    coinsHistoryTotalCount,
    lastHistoryPageSeq,
    historyRefreshInFlight,
    recentPurchaseFeedback,
    currentUser,
    tables,
    gameRecords,
  } = useGameStore();
  const isRoomReady = useGameStore(canSubmitRoomAction);
  const navigate = useNavigate();
  const [internalOpen, setInternalOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [activeTab, setActiveTab] = useState<'all' | 'regular' | 'tournament' | 'coins'>('all');
  const [isRefreshingPurchases, setIsRefreshingPurchases] = useState(false);
  const [isLoadingMoreRounds, setIsLoadingMoreRounds] = useState(false);
  const [isLoadingMoreCoins, setIsLoadingMoreCoins] = useState(false);
  const isServerHistoryRefreshing = isRefreshingPurchases || historyRefreshInFlight;

  const isOpen = externalOpen !== undefined ? externalOpen : internalOpen;
  const handleOpen = () => {
    setInternalOpen(true);
    onOpenChange?.(true);
  };
  const handleClose = () => {
    setInternalOpen(false);
    onOpenChange?.(false);
    onExternalClose?.();
  };

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 767px)');
    const updateMobileState = (event?: MediaQueryList | MediaQueryListEvent) => {
      setIsMobile(event?.matches ?? mediaQuery.matches);
    };
    updateMobileState(mediaQuery);
    const handleChange = (event: MediaQueryListEvent) => updateMobileState(event);
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  const triggerRefreshAll = useCallback(() => {
    fetchPersonalArchive(true).catch(() => {});
    if (isRoomReady) {
      setIsRefreshingPurchases(true);
      refreshPurchaseHistory()
        .catch(() => {})
        .finally(() => setIsRefreshingPurchases(false));
    }
  }, [fetchPersonalArchive, isRoomReady, refreshPurchaseHistory]);

  useEffect(() => {
    if (isOpen) {
      triggerRefreshAll();
    }
  }, [isOpen, triggerRefreshAll]);

  useEffect(() => {
    if (!historyRefreshInFlight) {
      setIsLoadingMoreRounds(false);
      setIsLoadingMoreCoins(false);
    }
  }, [lastHistoryPageSeq, historyRefreshInFlight]);

  const handleLoadMoreRounds = useCallback(() => {
    if (!isRoomReady || !roundsHistoryHasMore || isLoadingMoreRounds) return;
    setIsLoadingMoreRounds(true);
    loadHistoryPage('rounds', roundsHistoryNextCursor, 20)
      .catch(() => setIsLoadingMoreRounds(false))
      .finally(() => {
        if (!useGameStore.getState().historyRefreshInFlight) {
          setIsLoadingMoreRounds(false);
        }
      });
  }, [isRoomReady, roundsHistoryHasMore, isLoadingMoreRounds, loadHistoryPage, roundsHistoryNextCursor]);

  const handleLoadMoreCoins = useCallback(() => {
    if (!isRoomReady || !coinsHistoryHasMore || isLoadingMoreCoins) return;
    setIsLoadingMoreCoins(true);
    loadHistoryPage('coins', coinsHistoryNextCursor, 20)
      .catch(() => setIsLoadingMoreCoins(false))
      .finally(() => {
        if (!useGameStore.getState().historyRefreshInFlight) {
          setIsLoadingMoreCoins(false);
        }
      });
  }, [isRoomReady, coinsHistoryHasMore, isLoadingMoreCoins, loadHistoryPage, coinsHistoryNextCursor]);

  const statsTab = activeTab === 'coins' ? 'all' : activeTab;
  const { stats, filteredRecords } = useRankStats(
    tables,
    gameRecords,
    personalArchive,
    currentUser,
    statsTab,
    playerCareer,
    loadedCareerRounds
  );

  const combinedCoinHistory = useMemo(
    () => [...loadedCoinRecords, ...coinPurchaseHistory],
    [loadedCoinRecords, coinPurchaseHistory]
  );
  const mergedPurchases = useMemo(
    () =>
      mergeCoinPurchaseRecords(
        combinedCoinHistory,
        recentPurchaseFeedback,
        lastDailyClaimDay,
        currentUser?.id
      ),
    [combinedCoinHistory, recentPurchaseFeedback, lastDailyClaimDay, currentUser?.id]
  );
  const purchaseSummary = useMemo(
    () => summarizeCoinPurchases(mergedPurchases, playerCoinSummary),
    [mergedPurchases, playerCoinSummary]
  );

  const handleJoinTable = (targetTableId: string) => {
    navigate(`/t/${targetTableId}`);
    handleClose();
  };

  return (
    <>
      {/* Floating My Stats Trigger Button */}
      {!hideFloatingTrigger && (
        <div className="fixed right-0 top-[52%] md:top-[56%] -translate-y-1/2 z-[90] flex flex-col gap-2 pointer-events-auto">
          <button
            type="button"
            onClick={handleOpen}
            title="My Stats"
            className="bg-zinc-950 border-y-2 border-l-2 border-[#d4af37] rounded-l-2xl p-1.5 md:p-2.5 pr-2 md:pr-3.5 shadow-[0_0_15px_rgba(212,175,55,0.35)] transition-all hover:-translate-x-1 cursor-pointer flex flex-col items-center group relative"
          >
            <User className="w-4 h-4 md:w-5 md:h-5 text-[#ffd86b] group-hover:scale-110 transition-transform" />
            <span className="text-[8px] md:text-[9px] font-bold uppercase tracking-widest text-[#f5e6c8] mt-0.5">
              Stats
            </span>
          </button>
        </div>
      )}

      {/* Personal Stats Slide-Over Panel */}
      <AnimatePresence>
        {isOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={handleClose}
              className="fixed inset-0 z-[250] bg-black/60 backdrop-blur-sm pointer-events-auto"
            />

            <motion.div
              initial={isMobile ? { y: '100%' } : { x: '100%' }}
              animate={isMobile ? { y: 0 } : { x: 0 }}
              exit={isMobile ? { y: '100%' } : { x: '100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 220 }}
              className={cn(
                'fixed z-[260] bg-[#101713] flex flex-col overflow-hidden shadow-2xl border-l border-[#d4af37]/30 pointer-events-auto',
                isMobile
                  ? 'bottom-0 left-0 right-0 h-[88vh] rounded-t-2xl'
                  : 'top-0 right-0 bottom-0 w-[380px]'
              )}
            >
              {/* Header */}
              <div className="p-4 border-b border-white/10 bg-[#0c120e] shrink-0 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <button
                    onClick={handleClose}
                    className="p-1 hover:bg-white/10 rounded-full transition-colors cursor-pointer text-slate-400 hover:text-white"
                  >
                    <X className="w-5 h-5" />
                  </button>
                  <div className="flex items-center gap-2">
                    <User className="w-5 h-5 text-[#ffd86b]" />
                    <h2 className="text-base font-bold text-white tracking-wide">My Stats</h2>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={triggerRefreshAll}
                    disabled={personalArchiveStatus === 'loading' || isServerHistoryRefreshing}
                    title="Refresh Stats & Coin Records"
                    className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw
                      className={cn(
                        'w-3.5 h-3.5',
                        (personalArchiveStatus === 'loading' || isServerHistoryRefreshing) && 'animate-spin'
                      )}
                    />
                  </button>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                    All-Time Archive
                  </span>
                </div>
              </div>

              {/* Player Identity Card */}
              <div className="p-4 bg-gradient-to-r from-[#14231a] to-[#0d1611] border-b border-white/10 shrink-0 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-zinc-900 border border-[#d4af37]/60 overflow-hidden shrink-0 shadow-md flex items-center justify-center">
                    {currentUser?.avatar ? (
                      <img
                        src={currentUser.avatar}
                        alt="Player Avatar"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-[#d4af37] font-bold text-sm bg-black/60 select-none">
                        {(currentUser?.name || 'P').charAt(0).toUpperCase()}
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-white truncate">
                      {currentUser?.name || 'Player'}
                    </div>
                    <div className="text-xs text-slate-400 font-mono flex items-center gap-1.5 mt-0.5">
                      <CurrencyIcon currency="Chip" className="w-3.5 h-3.5" />
                      <span className="text-[#ffd86b] font-bold">
                        {(currentUser?.balance ?? 5000).toLocaleString()}
                      </span>
                      <span>Coins</span>
                    </div>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <div className="text-[10px] text-slate-400 uppercase tracking-wider">Net P/L</div>
                  <div
                    className={cn(
                      'text-sm font-mono font-black mt-0.5',
                      stats.totalNet >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    )}
                  >
                    {stats.totalNet >= 0 ? '+' : ''}{stats.totalNet.toLocaleString()}
                  </div>
                </div>
              </div>

              {/* Mode Tabs */}
              <div className="p-3 bg-black/40 border-b border-white/10 shrink-0">
                <div className="grid grid-cols-4 gap-1 bg-[#141b16] p-1 rounded-xl border border-white/10 text-xs font-semibold">
                  {(
                    [
                      { id: 'all', label: 'All', activeClass: 'bg-[#d4af37] text-[#090d0b] font-bold shadow' },
                      { id: 'regular', label: 'Regular', activeClass: 'bg-emerald-500 text-slate-950 font-bold shadow' },
                      { id: 'tournament', label: 'Tourney', activeClass: 'bg-amber-500 text-slate-950 font-bold shadow' },
                      { id: 'coins', label: 'Coins', activeClass: 'bg-[#f0d89e] text-[#090d0b] font-bold shadow' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      data-testid={`my-stats-tab-${tab.id}`}
                      onClick={() => setActiveTab(tab.id)}
                      className={cn(
                        'py-1.5 px-1.5 rounded-lg transition-all cursor-pointer truncate',
                        activeTab === tab.id ? tab.activeClass : 'text-slate-300 hover:text-white'
                      )}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Scrollable Content (no visible scrollbar on mobile or PC) */}
              <div className="flex-1 overflow-y-auto [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] p-4 space-y-4">
                {activeTab === 'coins' ? (
                  <RankPurchaseHistoryTab
                    records={mergedPurchases}
                    summary={purchaseSummary}
                    currentBalance={currentUser?.balance ?? 0}
                    gameplayNetPL={stats.totalNet}
                    totalRecordsCount={Math.max(
                      coinsHistoryTotalCount,
                      purchaseSummary.totalRecordsCount,
                      mergedPurchases.length
                    )}
                    hasMoreServerCoins={coinsHistoryHasMore}
                    isLoadingMoreCoins={isLoadingMoreCoins}
                    onLoadMoreCoins={handleLoadMoreCoins}
                    isRefreshing={isServerHistoryRefreshing}
                  />
                ) : (
                  <>
                    {personalArchiveStatus === 'error' && personalArchiveError && (
                      <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-between gap-2 text-xs text-rose-200">
                        <div className="flex items-center gap-2 min-w-0">
                          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                          <span className="truncate">{personalArchiveError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => fetchPersonalArchive(true).catch(() => {})}
                          className="px-2 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-100 font-semibold shrink-0 cursor-pointer"
                        >
                          Retry
                        </button>
                      </div>
                    )}

                    <RankStatsCardsGrid activeTab={activeTab} stats={stats} />

                    <RankHistoryList
                      activeTab={statsTab}
                      filteredRecords={filteredRecords}
                      tables={tables}
                      currentUserId={currentUser?.id}
                      personalArchiveStatus={personalArchiveStatus}
                      totalRecordedRoundsCount={Math.max(
                        roundsHistoryTotalCount,
                        playerCareer?.totalRecordedRoundsCount || 0,
                        stats.totalRounds
                      )}
                      hasMoreServerRounds={roundsHistoryHasMore}
                      isLoadingMoreRounds={isLoadingMoreRounds}
                      onLoadMoreRounds={handleLoadMoreRounds}
                      onJoinTable={handleJoinTable}
                    />
                  </>
                )}
              </div>

              {/* Footer */}
              <div className="p-3 bg-[#0c120e] border-t border-white/10 text-center shrink-0">
                <p className="text-[10px] text-slate-400 font-mono">
                  Persistent career archive synced across rooms &amp; releases
                </p>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
};
