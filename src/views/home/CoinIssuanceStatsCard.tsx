import React from 'react';
import { Gift, ShoppingBag } from 'lucide-react';
import { CurrencyIcon } from '@/components/CurrencyIcon';

interface CoinIssuanceStatsCardProps {
  tokensIssued: number;
  tokensClaimed: number;
  tokensPurchased: number;
  analyticsSource?: string;
}

export function CoinIssuanceStatsCard({
  tokensIssued,
  tokensClaimed,
  tokensPurchased,
  analyticsSource,
}: CoinIssuanceStatsCardProps) {
  const safeClaimed = Math.max(0, Math.round(Number(tokensClaimed) || 0));
  const safePurchased = Math.max(0, Math.round(Number(tokensPurchased) || 0));
  const safeTotal = Math.max(
    Math.max(0, Math.round(Number(tokensIssued) || 0)),
    safeClaimed + safePurchased
  );
  const splitSum = safeClaimed + safePurchased;
  const claimedPct = splitSum > 0 ? Math.round((safeClaimed / splitSum) * 100) : 0;
  const purchasedPct = splitSum > 0 ? 100 - claimedPct : 0;

  return (
    <section
      aria-label="Coin Issuance Statistics"
      className="rounded-xl bg-black/35 border border-white/10 p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-bold uppercase tracking-wider text-[#f5d97e] flex items-center gap-1.5">
          <CurrencyIcon currency="Chip" className="w-4 h-4" />
          Coin Issuance (Claimed vs Purchased)
        </span>
        <span
          className={
            analyticsSource === 'platform_data'
              ? 'text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
              : 'text-[11px] font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30'
          }
        >
          {analyticsSource === 'platform_data' ? 'platform.data' : 'Local Ledger'}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="rounded-xl bg-white/5 p-3 border border-white/5">
          <div className="text-xs text-slate-400">Total Issued</div>
          <div className="text-lg font-mono font-bold text-[#f5d97e] mt-1">
            {safeTotal.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">All Game Coins</div>
        </div>

        <div className="rounded-xl bg-emerald-500/5 p-3 border border-emerald-500/20">
          <div className="text-xs text-emerald-300 flex items-center gap-1.5 font-semibold">
            <Gift className="w-3.5 h-3.5 shrink-0" />
            Claimed
          </div>
          <div className="text-lg font-mono font-bold text-emerald-400 mt-1">
            {safeClaimed.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Welcome &amp; Daily Refills ({claimedPct}%)
          </div>
        </div>

        <div className="rounded-xl bg-sky-500/5 p-3 border border-sky-500/20">
          <div className="text-xs text-sky-300 flex items-center gap-1.5 font-semibold">
            <ShoppingBag className="w-3.5 h-3.5 shrink-0" />
            Purchased
          </div>
          <div className="text-lg font-mono font-bold text-sky-300 mt-1">
            {safePurchased.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            In-Game Purchases ({purchasedPct}%)
          </div>
        </div>
      </div>

      {splitSum > 0 && (
        <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden flex">
          <div
            className="h-full bg-emerald-400 transition-all duration-300"
            style={{ width: `${claimedPct}%` }}
          />
          <div
            className="h-full bg-sky-400 transition-all duration-300"
            style={{ width: `${purchasedPct}%` }}
          />
        </div>
      )}
    </section>
  );
}
