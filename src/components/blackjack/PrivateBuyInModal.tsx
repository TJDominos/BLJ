import React, { useEffect, useState } from 'react';
import { X, Coins, Loader2, ShieldCheck, AlertCircle } from 'lucide-react';
import { canSubmitRoomAction as selectCanSubmitRoomAction, useGameStore, type Table } from '@/store/gameStore';

export interface PrivateBuyInModalProps {
  table: Table;
  walletBalance: number;
  currentTableChips: number;
  mode: 'sit' | 'topup';
  onConfirm: (amount: number) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
}

export function PrivateBuyInModal({
  table,
  walletBalance,
  currentTableChips,
  mode,
  onConfirm,
  onClose,
}: PrivateBuyInModalProps) {
  const minAmount = Math.max(1, table.settings.minBet);
  const maxAmount = Math.max(0, Math.floor(walletBalance));
  const defaultBuyIn = Math.min(
    maxAmount,
    Math.max(minAmount, Math.min(table.settings.minBet * 20, table.settings.maxBet * 2))
  );

  const [amountStr, setAmountStr] = useState(String(defaultBuyIn > 0 ? defaultBuyIn : minAmount));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setAmountStr(String(defaultBuyIn > 0 ? defaultBuyIn : minAmount));
    setError(null);
  }, [table.id, mode, defaultBuyIn, minAmount]);

  const canSubmitRoomAction = useGameStore(selectCanSubmitRoomAction);
  const parsedAmount = Math.max(0, Math.floor(Number(amountStr) || 0));
  const canAffordMin = maxAmount >= minAmount;
  const isValid = canSubmitRoomAction && canAffordMin && parsedAmount >= minAmount && parsedAmount <= maxAmount;

  const handleSubmit = async () => {
    if (submitting || !canSubmitRoomAction) return;
    if (!canAffordMin) {
      setError(`You need at least ${minAmount.toLocaleString()} Coins in your wallet to buy in.`);
      return;
    }
    if (parsedAmount < minAmount) {
      setError(`Minimum buy-in is ${minAmount.toLocaleString()} Coins.`);
      return;
    }
    if (parsedAmount > maxAmount) {
      setError(`Amount exceeds your wallet balance (${maxAmount.toLocaleString()} Coins).`);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await onConfirm(parsedAmount);
      if (res.ok) {
        onClose();
      } else {
        setError(res.error || 'Failed to buy in. Please try again.');
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to buy in.');
    } finally {
      setSubmitting(false);
    }
  };

  const presets = [
    { label: 'Min', value: Math.min(maxAmount, minAmount) },
    { label: '25%', value: Math.max(minAmount, Math.floor(maxAmount * 0.25)) },
    { label: '50%', value: Math.max(minAmount, Math.floor(maxAmount * 0.5)) },
    { label: 'Max', value: maxAmount },
  ].filter((p) => p.value >= minAmount && p.value <= maxAmount);

  return (
    <div
      className="fixed inset-0 z-[115] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-2xl bg-[#111915] border border-[#c6a364]/40 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between bg-black/35">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-400/35 flex items-center justify-center shrink-0">
              <Coins className="w-4 h-4 text-amber-400" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-bold text-white truncate">
                {mode === 'sit' ? 'Table Buy-In' : 'Top Up Table Chips'}
              </h3>
              <p className="text-xs text-slate-400 truncate">
                {table.name} · Independent Session Stack
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1.5 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-xl bg-black/35 border border-white/10 p-3">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">Wallet Available</div>
              <div className="font-mono font-bold text-amber-300 text-base mt-0.5">
                {maxAmount.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl bg-black/35 border border-white/10 p-3">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                {mode === 'topup' ? 'Current Table Chips' : 'House Bankroll'}
              </div>
              <div className="font-mono font-bold text-emerald-300 text-base mt-0.5">
                {mode === 'topup'
                  ? currentTableChips.toLocaleString()
                  : Math.floor(table.liquidity).toLocaleString()}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-300">
              <span className="font-semibold">Buy-In Amount (Game Coins)</span>
              <span className="text-slate-400">
                Min {minAmount.toLocaleString()} · Max {maxAmount.toLocaleString()}
              </span>
            </div>
            <input
              type="number"
              inputMode="numeric"
              min={minAmount}
              max={maxAmount}
              disabled={submitting || !canAffordMin}
              value={amountStr}
              onChange={(e) => {
                setAmountStr(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && isValid && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              className="w-full px-4 py-3 rounded-xl bg-black/50 border border-amber-400/40 text-amber-300 font-mono text-xl font-bold focus:outline-none focus:border-[#d4af37]"
            />
            {presets.length > 0 && (
              <div className="grid grid-cols-4 gap-2 pt-0.5">
                {presets.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setAmountStr(String(p.value));
                      setError(null);
                    }}
                    className="py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-slate-200 transition-colors cursor-pointer"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-2.5 text-xs text-emerald-200 leading-relaxed flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Table chips are settled independently during play and automatically returned to your wallet when you leave the table.
            </span>
          </div>

          {error && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2.5 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl text-xs sm:text-sm font-semibold text-slate-300 bg-white/5 hover:bg-white/10 border border-white/10 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={submitting || !isValid}
              onClick={() => void handleSubmit()}
              className="px-5 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-[#090d0b] bg-[#e5c158] hover:bg-[#f5d97e] disabled:opacity-50 inline-flex items-center gap-2 cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Processing...</span>
                </>
              ) : (
                <span>{mode === 'sit' ? 'Buy In & Sit' : 'Add Table Chips'}</span>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
