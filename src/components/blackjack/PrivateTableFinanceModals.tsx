import React, { useState } from 'react';
import { X, Landmark, ArrowDownLeft, ArrowUpRight, Loader2, AlertCircle, CheckCircle2 } from 'lucide-react';
import { canSubmitRoomAction as selectCanSubmitRoomAction, useGameStore, type Table, type PrivateSessionSettlement } from '@/store/gameStore';

export { PrivateBuyInModal, type PrivateBuyInModalProps } from './PrivateBuyInModal';

interface PrivateHostBankrollModalProps {
  table: Table;
  walletBalance: number;
  isMidHand: boolean;
  onDeposit: (amount: number) => Promise<{ ok: boolean; error?: string }>;
  onWithdraw: (amount: number) => Promise<{ ok: boolean; error?: string }>;
  onCloseTable: () => Promise<void>;
  onClose: () => void;
}

export function PrivateHostBankrollModal({
  table,
  walletBalance,
  isMidHand,
  onDeposit,
  onWithdraw,
  onCloseTable,
  onClose,
}: PrivateHostBankrollModalProps) {
  const [tab, setTab] = useState<'deposit' | 'withdraw'>('deposit');
  const [amountStr, setAmountStr] = useState('500');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canSubmitRoomAction = useGameStore(selectCanSubmitRoomAction);
  const staked = Math.round(table.stakedFromWallet ?? table.initialLiquidity ?? 0);
  const currentBankroll = Math.round(table.liquidity || 0);
  const houseNet = currentBankroll - staked;
  const maxForTab = tab === 'deposit' ? Math.floor(walletBalance) : Math.floor(currentBankroll);
  const parsedAmount = Math.max(0, Math.floor(Number(amountStr) || 0));

  const handleAction = async () => {
    if (busy || !canSubmitRoomAction) return;
    if (parsedAmount <= 0 || parsedAmount > maxForTab) {
      setError(`Enter an amount between 1 and ${maxForTab.toLocaleString()} Coins.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res =
        tab === 'deposit'
          ? await onDeposit(parsedAmount)
          : await onWithdraw(parsedAmount);
      if (res.ok) {
        setAmountStr('');
        onClose();
      } else {
        setError(res.error || 'Action failed.');
      }
    } catch (err: any) {
      setError(err?.message || 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[115] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-2xl bg-[#111915] border border-[#c6a364]/40 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between bg-black/35">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-400/35 flex items-center justify-center shrink-0">
              <Landmark className="w-4 h-4 text-amber-400" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-bold text-white truncate">Host Bankroll</h3>
              <p className="text-xs text-slate-400 truncate">{table.name}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1.5 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-sm">
          <div className="grid grid-cols-3 gap-2.5">
            <div className="rounded-xl bg-black/35 border border-white/10 p-3">
              <div className="text-[10px] text-slate-400 uppercase tracking-wider">Bankroll</div>
              <div className="font-mono font-bold text-amber-300 text-sm mt-0.5">
                {currentBankroll.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl bg-black/35 border border-white/10 p-3">
              <div className="text-[10px] text-slate-400 uppercase tracking-wider">Staked</div>
              <div className="font-mono font-bold text-white text-sm mt-0.5">
                {staked.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl bg-black/35 border border-white/10 p-3">
              <div className="text-[10px] text-slate-400 uppercase tracking-wider">House P/L</div>
              <div
                className={`font-mono font-bold text-sm mt-0.5 ${
                  houseNet > 0 ? 'text-emerald-400' : houseNet < 0 ? 'text-rose-400' : 'text-slate-300'
                }`}
              >
                {houseNet >= 0 ? '+' : ''}
                {houseNet.toLocaleString()}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5 p-1 bg-black/40 rounded-xl border border-white/10">
            <button
              type="button"
              onClick={() => {
                setTab('deposit');
                setError(null);
              }}
              className={`py-2 rounded-lg text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                tab === 'deposit' ? 'bg-[#e5c158] text-[#090d0b]' : 'text-slate-300 hover:text-white'
              }`}
            >
              <ArrowDownLeft className="w-3.5 h-3.5" />
              <span>Deposit</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('withdraw');
                setError(null);
              }}
              className={`py-2 rounded-lg text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                tab === 'withdraw' ? 'bg-[#e5c158] text-[#090d0b]' : 'text-slate-300 hover:text-white'
              }`}
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
              <span>Withdraw</span>
            </button>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-300">
              <span>{tab === 'deposit' ? 'Transfer from Wallet' : 'Return to Wallet'}</span>
              <span className="text-slate-400">Available: {maxForTab.toLocaleString()}</span>
            </div>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={maxForTab}
              disabled={busy || (tab === 'withdraw' && isMidHand)}
              value={amountStr}
              onChange={(e) => {
                setAmountStr(e.target.value);
                setError(null);
              }}
              className="w-full px-4 py-2.5 rounded-xl bg-black/50 border border-white/15 text-amber-300 font-mono text-lg font-bold focus:outline-none focus:border-[#d4af37]"
            />
            {tab === 'withdraw' && isMidHand && (
              <p className="text-xs text-amber-300/90">
                Withdrawal is locked while a hand is in progress.
              </p>
            )}
          </div>

          {error && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/10">
            <button
              type="button"
              disabled={busy || !canSubmitRoomAction}
              onClick={async () => {
                if (!canSubmitRoomAction) return;
                setBusy(true);
                try {
                  await onCloseTable();
                  onClose();
                } finally {
                  setBusy(false);
                }
              }}
              className="px-3.5 py-2 rounded-xl text-xs font-bold text-rose-300 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 disabled:opacity-50 cursor-pointer"
            >
              Close &amp; Settle Table
            </button>
            <button
              type="button"
              disabled={busy || !canSubmitRoomAction || parsedAmount <= 0 || parsedAmount > maxForTab || (tab === 'withdraw' && isMidHand)}
              onClick={() => void handleAction()}
              className="px-5 py-2 rounded-xl text-xs sm:text-sm font-bold text-[#090d0b] bg-[#e5c158] hover:bg-[#f5d97e] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{tab === 'deposit' ? 'Deposit Coins' : 'Withdraw Coins'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface PrivateSettlementReceiptBannerProps {
  settlement: PrivateSessionSettlement;
  onDismiss: () => void;
}

export function PrivateSettlementReceiptBanner({
  settlement,
  onDismiss,
}: PrivateSettlementReceiptBannerProps) {
  const isPositive = settlement.net > 0;
  const isNegative = settlement.net < 0;

  return (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[120] w-[calc(100%-2rem)] max-w-md pointer-events-auto">
      <div className="rounded-2xl bg-[#111a16]/95 backdrop-blur-md border border-[#d4af37]/50 shadow-[0_12px_40px_rgba(0,0,0,0.75)] p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-5 h-5 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-bold text-white truncate">
                {settlement.role === 'host'
                  ? 'House Bankroll Settled'
                  : 'Private Table Settled'}
              </div>
              <div className="text-xs text-slate-400 truncate">
                {settlement.tableName} · Credited to Wallet
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            className="text-slate-400 hover:text-white p-1 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-3 gap-2 mt-3 pt-3 border-t border-white/10 text-center">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              {settlement.role === 'host' ? 'Deposited' : 'Buy-In'}
            </div>
            <div className="font-mono font-bold text-sm text-slate-200 mt-0.5">
              {settlement.buyIn.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              {settlement.role === 'host' ? 'Returned' : 'Cash-Out'}
            </div>
            <div className="font-mono font-bold text-sm text-amber-300 mt-0.5">
              {settlement.cashOut.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Net P/L</div>
            <div
              className={`font-mono font-bold text-sm mt-0.5 ${
                isPositive ? 'text-emerald-400' : isNegative ? 'text-rose-400' : 'text-slate-300'
              }`}
            >
              {settlement.net > 0 ? '+' : ''}
              {settlement.net.toLocaleString()}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
