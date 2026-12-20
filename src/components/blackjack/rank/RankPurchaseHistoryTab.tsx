import React, { useEffect, useMemo, useState } from 'react';
import {
  Receipt,
  Coins,
  CheckCircle2,
  Clock,
  XCircle,
  Loader2,
  Gift,
  Sparkles,
  Wallet,
  ChevronDown,
} from 'lucide-react';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import { cn } from '@/lib/utils';
import {
  formatPurchaseStatusBadge,
  formatShortOrderId,
  type CoinPurchaseSummary,
  type DisplayCoinPurchaseRecord,
} from './purchaseHistoryHelpers';

interface RankPurchaseHistoryTabProps {
  records: DisplayCoinPurchaseRecord[];
  summary: CoinPurchaseSummary;
  currentBalance: number;
  gameplayNetPL: number;
  totalRecordsCount: number;
  hasMoreServerCoins: boolean;
  isLoadingMoreCoins: boolean;
  onLoadMoreCoins: () => void;
  isRefreshing: boolean;
}

type CoinHistoryFilter = 'all' | 'purchase' | 'claim';
const COINS_PAGE_STEP = 20;

function formatPurchaseTimestamp(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatClaimDayLabel(claimDay?: string, ts?: number): string {
  if (claimDay && /^\d{4}-\d{2}-\d{2}$/.test(claimDay)) {
    const parsed = new Date(`${claimDay}T12:00:00Z`);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      });
    }
    return claimDay;
  }
  return formatPurchaseTimestamp(ts || 0);
}

export const RankPurchaseHistoryTab: React.FC<RankPurchaseHistoryTabProps> = ({
  records,
  summary,
  currentBalance,
  gameplayNetPL,
  totalRecordsCount,
  hasMoreServerCoins,
  isLoadingMoreCoins,
  onLoadMoreCoins,
  isRefreshing,
}) => {
  const [filter, setFilter] = useState<CoinHistoryFilter>('all');
  const [visibleCount, setVisibleCount] = useState(COINS_PAGE_STEP);

  useEffect(() => {
    setVisibleCount(COINS_PAGE_STEP);
  }, [filter]);

  const filteredRecords = useMemo(() => {
    if (filter === 'all') return records;
    if (filter === 'claim') {
      return records.filter((rec) => rec.recordKind === 'claim' || rec.recordKind === 'welcome');
    }
    return records.filter((rec) => rec.recordKind === 'purchase');
  }, [records, filter]);

  const displayedRecords = useMemo(
    () => filteredRecords.slice(0, visibleCount),
    [filteredRecords, visibleCount]
  );

  const effectiveTotalForFilter =
    filter === 'all'
      ? Math.max(filteredRecords.length, totalRecordsCount, summary.totalRecordsCount)
      : filter === 'claim'
      ? Math.max(filteredRecords.length, summary.claimedCount)
      : Math.max(filteredRecords.length, summary.totalOrdersCount);

  const hasMoreLocal = visibleCount < filteredRecords.length;
  const canLoadMore = hasMoreLocal || hasMoreServerCoins;

  const handleLoadMore = () => {
    const nextVisible = visibleCount + COINS_PAGE_STEP;
    setVisibleCount(nextVisible);
    if (nextVisible >= filteredRecords.length && hasMoreServerCoins && !isLoadingMoreCoins) {
      onLoadMoreCoins();
    }
  };

  const claimedSubtitle =
    summary.welcomeBonusCoins > 0
      ? `${summary.welcomeBonusCoins.toLocaleString()} welcome · ${summary.dailyClaimsCount} daily`
      : `${summary.dailyClaimsCount} ${summary.dailyClaimsCount === 1 ? 'daily claim' : 'daily claims'}`;

  return (
    <div className="space-y-4" data-testid="my-stats-coins-tab">
      {/* 2x2 Summary Cards Grid: Balance, Total Acquired, Purchased, Claimed & Bonus */}
      <div className="grid grid-cols-2 gap-3 tabular-nums">
        <div className="bg-[#141b16] p-3 rounded-xl border border-[#d4af37]/30">
          <div className="text-[10px] text-[#ffd86b]/90 uppercase tracking-wider font-semibold">
            Current Balance
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-lg font-mono font-bold text-[#ffd86b]">
            <Wallet className="w-4 h-4 shrink-0 text-[#ffd86b]" />
            <span data-testid="coins-summary-current-balance">
              {currentBalance.toLocaleString()}
            </span>
          </div>
          <div className="text-[10px] text-slate-400 mt-1 font-mono truncate">
            <span>Net P/L: </span>
            <span className={gameplayNetPL >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
              {gameplayNetPL >= 0 ? '+' : ''}
              {gameplayNetPL.toLocaleString()}
            </span>
          </div>
        </div>

        <div className="bg-[#141b16] p-3 rounded-xl border border-white/15">
          <div className="text-[10px] text-slate-300 uppercase tracking-wider font-semibold">
            Total Acquired
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-lg font-mono font-bold text-white">
            <CurrencyIcon currency="Chip" className="w-4 h-4 shrink-0" />
            <span data-testid="coins-summary-total-acquired">
              {summary.totalAcquiredCoins.toLocaleString()}
            </span>
          </div>
          <div className="text-[10px] text-slate-400 mt-1 truncate">
            Purchased + Claimed
          </div>
        </div>

        <div className="bg-[#141b16] p-3 rounded-xl border border-white/10">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider font-semibold">
            Coins Purchased
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-lg font-mono font-bold text-[#ffd86b]">
            <CurrencyIcon currency="Chip" className="w-4 h-4 shrink-0" />
            <span data-testid="coins-summary-total-purchased">
              {summary.totalPurchasedCoins.toLocaleString()}
            </span>
          </div>
          <div className="text-[10px] text-slate-400 mt-1 font-mono truncate">
            <span data-testid="coins-summary-total-spent">
              ${summary.totalUsdSpent.toFixed(2)}
            </span>
            <span> · {summary.totalGcoinSpent.toLocaleString()} Gcoin</span>
          </div>
        </div>

        <div className="bg-[#141b16] p-3 rounded-xl border border-emerald-500/20">
          <div className="text-[10px] text-emerald-300/90 uppercase tracking-wider font-semibold">
            Claimed &amp; Bonus
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-lg font-mono font-bold text-emerald-300">
            <Gift className="w-4 h-4 shrink-0 text-emerald-400" />
            <span data-testid="coins-summary-total-claimed">
              {summary.totalClaimedCoins.toLocaleString()}
            </span>
          </div>
          <div className="text-[10px] text-slate-400 mt-1 truncate" title={claimedSubtitle}>
            {claimedSubtitle}
          </div>
        </div>
      </div>

      {/* Filter Bar: All / Purchased / Claimed */}
      <div className="grid grid-cols-3 gap-1 bg-[#141b16] p-1 rounded-xl border border-white/10 text-[11px] font-semibold">
        {(
          [
            {
              id: 'all',
              label: `All (${Math.max(records.length, totalRecordsCount, summary.totalRecordsCount)})`,
            },
            { id: 'purchase', label: `Purchased (${summary.totalOrdersCount})` },
            { id: 'claim', label: `Claimed (${summary.claimedCount})` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            data-testid={`coins-filter-${item.id}`}
            onClick={() => setFilter(item.id)}
            className={cn(
              'py-1 px-1.5 rounded-lg transition-colors cursor-pointer truncate',
              filter === item.id
                ? 'bg-white/15 text-white font-bold'
                : 'text-slate-400 hover:text-slate-200'
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Coin Records List */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold text-slate-300 uppercase tracking-wider">
            <Receipt className="w-3.5 h-3.5 text-[#ffd86b]" />
            <span>Coin Records</span>
          </div>
          <span className="text-[11px] font-mono text-slate-400" data-testid="coins-records-count">
            {isRefreshing ? (
              <span className="inline-flex items-center gap-1 text-[#ffd86b]">
                <Loader2 className="w-3 h-3 animate-spin" />
                Syncing
              </span>
            ) : (
              `Showing ${displayedRecords.length} of ${effectiveTotalForFilter}`
            )}
          </span>
        </div>

        {displayedRecords.length === 0 ? (
          <div
            className="bg-[#141b16] rounded-xl border border-white/10 p-6 text-center space-y-2"
            data-testid="coins-purchase-empty"
          >
            <div className="w-10 h-10 rounded-xl bg-[#d4af37]/10 border border-[#d4af37]/25 flex items-center justify-center mx-auto text-[#ffd86b]">
              {filter === 'claim' ? (
                <Gift className="w-5 h-5 text-emerald-400" />
              ) : (
                <Coins className="w-5 h-5" />
              )}
            </div>
            <div className="text-sm font-semibold text-white">
              {filter === 'claim'
                ? 'No claimed bonuses yet'
                : filter === 'purchase'
                ? 'No coin purchases yet'
                : 'No coin records yet'}
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              {filter === 'claim'
                ? 'Welcome bonus and daily free claims will appear here across rooms.'
                : filter === 'purchase'
                ? 'Purchased coin packs will appear here and stay synced across rooms.'
                : 'Welcome bonus, daily claims, and coin purchases stay synced across rooms.'}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5" data-testid="coins-purchase-list">
            {displayedRecords.map((rec) => {
              const badge = formatPurchaseStatusBadge(rec.status);
              const isWelcome = rec.recordKind === 'welcome';
              const isClaim = rec.recordKind === 'claim';
              const isBonus = isWelcome || isClaim;
              const isFulfilled = badge.tone === 'fulfilled';
              const isPending = badge.tone === 'pending';
              const isPositive = isBonus || isFulfilled;
              const displayCoins = isPositive
                ? rec.coinsAdded > 0
                  ? rec.coinsAdded
                  : rec.coinsExpected
                : rec.coinsExpected;

              return (
                <div
                  key={rec.requestId}
                  data-testid={
                    isWelcome
                      ? 'coins-welcome-row'
                      : isClaim
                      ? 'coins-claim-row'
                      : 'coins-purchase-row'
                  }
                  className={cn(
                    'bg-[#141b16] rounded-xl border p-3 transition-colors tabular-nums',
                    isWelcome
                      ? 'border-[#d4af37]/35'
                      : isClaim
                      ? 'border-emerald-500/30'
                      : isFulfilled
                      ? 'border-emerald-500/25'
                      : isPending
                      ? 'border-amber-500/30'
                      : 'border-rose-500/25'
                  )}
                >
                  {/* Row 1: Title + status */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-white truncate flex items-center gap-1.5">
                      {isWelcome ? (
                        <Sparkles className="w-3.5 h-3.5 text-[#ffd86b] shrink-0" />
                      ) : isClaim ? (
                        <Gift className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : null}
                      <span className="truncate">{rec.packTitle}</span>
                    </span>
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded border shrink-0',
                        isWelcome
                          ? 'bg-[#d4af37]/15 border-[#d4af37]/40 text-[#ffd86b]'
                          : isClaim
                          ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                          : isFulfilled
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                          : isPending
                          ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                          : 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                      )}
                    >
                      {isWelcome ? (
                        <Sparkles className="w-3 h-3 shrink-0" />
                      ) : isClaim ? (
                        <Gift className="w-3 h-3 shrink-0" />
                      ) : isFulfilled ? (
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                      ) : isPending ? (
                        <Clock className="w-3 h-3 shrink-0" />
                      ) : (
                        <XCircle className="w-3 h-3 shrink-0" />
                      )}
                      <span>{badge.label}</span>
                    </span>
                  </div>

                  {/* Row 2: Coins amount + Cost or Free label */}
                  <div className="mt-2 flex items-baseline justify-between gap-2">
                    <div
                      className={cn(
                        'flex items-center gap-1.5 text-sm font-mono font-bold',
                        isWelcome
                          ? 'text-[#ffd86b]'
                          : isClaim
                          ? 'text-emerald-300'
                          : isFulfilled
                          ? 'text-[#ffd86b]'
                          : isPending
                          ? 'text-amber-200'
                          : 'text-slate-400 line-through'
                      )}
                    >
                      <CurrencyIcon currency="Chip" className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {isPositive ? '+' : ''}
                        {displayCoins.toLocaleString()} Coins
                      </span>
                    </div>
                    {isWelcome ? (
                      <div className="text-xs font-mono text-[#ffd86b]/85 shrink-0">
                        Starter Gift
                      </div>
                    ) : isClaim ? (
                      <div className="text-xs font-mono text-emerald-300/85 shrink-0">
                        Free Bonus
                      </div>
                    ) : (
                      <div className="text-xs font-mono text-slate-300 shrink-0">
                        ${rec.usdAmount.toFixed(2)}
                        <span className="text-slate-500 mx-1">·</span>
                        <span className="text-slate-400">{rec.gcoinAmount} Gcoin</span>
                      </div>
                    )}
                  </div>

                  {/* Row 3: Timestamp + Order ID / Claim Day */}
                  <div className="mt-2 pt-2 border-t border-white/5 flex items-center justify-between gap-2 text-[10px] text-slate-400 font-mono">
                    <span>
                      {isClaim
                        ? formatClaimDayLabel(rec.claimDay, rec.timestamp)
                        : formatPurchaseTimestamp(rec.timestamp)}
                    </span>
                    <span className="text-slate-500">
                      {isWelcome
                        ? 'WELCOME BONUS'
                        : isClaim
                        ? `DAILY · ${rec.claimDay || 'BONUS'}`
                        : formatShortOrderId(rec.requestId)}
                    </span>
                  </div>
                </div>
              );
            })}

            {canLoadMore && (
              <button
                type="button"
                data-testid="coins-load-more-btn"
                disabled={isLoadingMoreCoins}
                onClick={handleLoadMore}
                className="w-full py-2.5 px-3 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-semibold text-slate-200 flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
              >
                {isLoadingMoreCoins ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#ffd86b]" />
                    <span>Loading more records...</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-3.5 h-3.5 text-[#ffd86b]" />
                    <span>Load More Coin Records</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
