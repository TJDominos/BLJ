import React from 'react';
import { Receipt, Coins, CheckCircle2, Clock, XCircle, Loader2 } from 'lucide-react';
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
  isRefreshing: boolean;
}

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

export const RankPurchaseHistoryTab: React.FC<RankPurchaseHistoryTabProps> = ({
  records,
  summary,
  isRefreshing,
}) => {
  return (
    <div className="space-y-4" data-testid="my-stats-coins-tab">
      {/* Summary Cards Grid (Matches RankStatsCardsGrid visual language) */}
      <div className="grid grid-cols-2 gap-3 tabular-nums">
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
          <div className="text-[10px] text-slate-400 mt-1">
            {summary.fulfilledOrdersCount}{' '}
            {summary.fulfilledOrdersCount === 1 ? 'fulfilled order' : 'fulfilled orders'}
          </div>
        </div>

        <div className="bg-[#141b16] p-3 rounded-xl border border-white/10">
          <div className="text-[10px] text-slate-400 uppercase tracking-wider font-semibold">
            Total Spent
          </div>
          <div
            className="mt-1 text-lg font-mono font-bold text-emerald-300"
            data-testid="coins-summary-total-spent"
          >
            ${summary.totalUsdSpent.toFixed(2)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1 font-mono">
            {summary.totalGcoinSpent.toLocaleString()} Gcoin
            {summary.pendingOrdersCount > 0 ? ` · ${summary.pendingOrdersCount} pending` : ''}
          </div>
        </div>
      </div>

      {/* Purchase Records List */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold text-slate-300 uppercase tracking-wider">
            <Receipt className="w-3.5 h-3.5 text-[#ffd86b]" />
            <span>Purchase Records</span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            {isRefreshing ? (
              <span className="inline-flex items-center gap-1 text-[#ffd86b]">
                <Loader2 className="w-3 h-3 animate-spin" />
                Syncing
              </span>
            ) : (
              `${records.length} ${records.length === 1 ? 'record' : 'records'}`
            )}
          </span>
        </div>

        {records.length === 0 ? (
          <div
            className="bg-[#141b16] rounded-xl border border-white/10 p-6 text-center space-y-2"
            data-testid="coins-purchase-empty"
          >
            <div className="w-10 h-10 rounded-xl bg-[#d4af37]/10 border border-[#d4af37]/25 flex items-center justify-center mx-auto text-[#ffd86b]">
              <Coins className="w-5 h-5" />
            </div>
            <div className="text-sm font-semibold text-white">No coin purchases yet</div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Purchased coin packs will appear here and stay synced across rooms.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5" data-testid="coins-purchase-list">
            {records.map((rec) => {
              const badge = formatPurchaseStatusBadge(rec.status);
              const isFulfilled = badge.tone === 'fulfilled';
              const isPending = badge.tone === 'pending';
              const displayCoins = isFulfilled
                ? rec.coinsAdded > 0
                  ? rec.coinsAdded
                  : rec.coinsExpected
                : rec.coinsExpected;

              return (
                <div
                  key={rec.requestId}
                  data-testid="coins-purchase-row"
                  className={cn(
                    'bg-[#141b16] rounded-xl border p-3 transition-colors tabular-nums',
                    isFulfilled
                      ? 'border-emerald-500/25'
                      : isPending
                      ? 'border-amber-500/30'
                      : 'border-rose-500/25'
                  )}
                >
                  {/* Row 1: Pack title + status */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-white truncate">{rec.packTitle}</span>
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded border shrink-0',
                        isFulfilled
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                          : isPending
                          ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                          : 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                      )}
                    >
                      {isFulfilled ? (
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                      ) : isPending ? (
                        <Clock className="w-3 h-3 shrink-0" />
                      ) : (
                        <XCircle className="w-3 h-3 shrink-0" />
                      )}
                      <span>{badge.label}</span>
                    </span>
                  </div>

                  {/* Row 2: Coins amount + Gcoin / USD cost */}
                  <div className="mt-2 flex items-baseline justify-between gap-2">
                    <div
                      className={cn(
                        'flex items-center gap-1.5 text-sm font-mono font-bold',
                        isFulfilled
                          ? 'text-[#ffd86b]'
                          : isPending
                          ? 'text-amber-200'
                          : 'text-slate-400 line-through'
                      )}
                    >
                      <CurrencyIcon currency="Chip" className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {isFulfilled ? '+' : ''}
                        {displayCoins.toLocaleString()} Coins
                      </span>
                    </div>
                    <div className="text-xs font-mono text-slate-300 shrink-0">
                      ${rec.usdAmount.toFixed(2)}
                      <span className="text-slate-500 mx-1">·</span>
                      <span className="text-slate-400">{rec.gcoinAmount} Gcoin</span>
                    </div>
                  </div>

                  {/* Row 3: Timestamp + Order ID */}
                  <div className="mt-2 pt-2 border-t border-white/5 flex items-center justify-between gap-2 text-[10px] text-slate-400 font-mono">
                    <span>{formatPurchaseTimestamp(rec.timestamp)}</span>
                    <span className="text-slate-500">{formatShortOrderId(rec.requestId)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
