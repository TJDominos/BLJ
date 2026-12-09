import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Coins,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import { defaultPurchaseErrorMessage } from '@/backend/serverSdk/platform-purchase-messages';
import type { ActionOutcome } from '@/store/game/storeTypes';
import { cn } from '@/lib/utils';

export interface CoinPackOption {
  itemId: string;
  usd: number;
  gcoin: number;
  coins: number;
  tag: string;
}

export interface CoinPurchaseConfirmModalProps {
  pack: CoinPackOption | null;
  isSubmitting: boolean;
  isRoomReady?: boolean;
  result: ActionOutcome | null;
  onConfirm: () => void;
  onClose: () => void;
}

export function CoinPurchaseConfirmModal({
  pack,
  isSubmitting,
  isRoomReady = true,
  result,
  onConfirm,
  onClose,
}: CoinPurchaseConfirmModalProps) {
  useEffect(() => {
    if (!pack) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [pack, isSubmitting, onClose]);

  if (typeof document === 'undefined') return null;

  const isFulfilled = Boolean(result && result.purchaseStatus === 'FULFILLED');
  const isPosted = Boolean(result && result.purchaseStatus === 'POSTED');
  const isProcessing = Boolean(result && result.purchaseStatus === 'PROCESSING');
  const isError = Boolean(result && !isFulfilled && !isPosted && !isProcessing);
  const canRetrySameOrder = Boolean(result && !isFulfilled && !isPosted && result.retryable);
  const displayMessage =
    result?.userMessage || (isError ? defaultPurchaseErrorMessage(result?.code, 503) : '');

  const coinsCredited = isFulfilled ? result?.coinsAdded ?? pack?.coins ?? 0 : 0;

  return createPortal(
    <AnimatePresence>
      {pack && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-[260] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="coin-purchase-modal-title"
          onClick={() => {
            if (!isSubmitting) onClose();
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 6 }}
            transition={{ duration: 0.18 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[380px] rounded-2xl bg-[#0b1326] border border-[#d8b36a]/50 shadow-[0_24px_64px_rgba(0,0,0,0.92)] overflow-hidden"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3.5 bg-[#070d1b] border-b border-white/10">
              <div className="flex items-center gap-2">
                <span className="w-7 h-7 rounded-lg bg-[#d8b36a]/15 border border-[#d8b36a]/40 flex items-center justify-center text-[#f0d89e]">
                  <ShieldCheck className="w-4 h-4" />
                </span>
                <div>
                  <h2
                    id="coin-purchase-modal-title"
                    className="text-sm font-bold text-slate-100 leading-tight"
                  >
                    {isFulfilled
                      ? 'Coins Delivered'
                      : isPosted
                      ? 'Payment Confirmed'
                      : isProcessing
                      ? 'Payment Processing'
                      : isError
                      ? 'Payment Result'
                      : 'Confirm Purchase'}
                  </h2>
                  <p className="text-[11px] text-slate-400 leading-tight mt-0.5">
                    Charged in GCoin · $1 = 10 GCoin
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onClose}
                aria-label="Close payment modal"
                className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/10 transition-colors disabled:opacity-40 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Body */}
            <div className="p-4 space-y-4">
              {/* Selected Pack Summary */}
              <div className="p-3.5 rounded-xl bg-gradient-to-b from-[#15223d] to-[#0e172b] border border-[#d8b36a]/35">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#f0d89e]">
                    {pack.tag} Coin Pack
                  </span>
                  <span className="text-xs font-mono font-bold text-emerald-300 tabular-nums">
                    ${pack.usd}
                  </span>
                </div>
                <div className="mt-2 flex items-center gap-2 text-xl font-mono font-extrabold text-[#f0d89e] tabular-nums">
                  <CurrencyIcon currency="Chip" className="w-5 h-5 shrink-0" />
                  <span>+{pack.coins.toLocaleString()}</span>
                  <span className="text-xs font-sans font-semibold text-slate-300">
                    Game Coins
                  </span>
                </div>
              </div>

              {/* Payment Deduction Details */}
              <div className="rounded-xl bg-[#070d1b]/80 border border-white/10 p-3 space-y-2 text-xs tabular-nums">
                <div className="flex items-center justify-between text-slate-300">
                  <span>Pack Price</span>
                  <span className="font-mono font-semibold text-slate-100">${pack.usd}.00</span>
                </div>
                <div className="flex items-center justify-between text-slate-300">
                  <span>Exchange Rate</span>
                  <span className="font-mono text-slate-400">$1 = 10 GCoin</span>
                </div>
                <div className="pt-2 border-t border-white/10 flex items-center justify-between">
                  <span className="font-semibold text-slate-200">Total Deduction</span>
                  <span className="flex items-center gap-1.5 font-mono text-sm font-extrabold text-[#f0d89e]">
                    <Coins className="w-4 h-4 text-[#d8b36a]" />
                    <span>{pack.gcoin.toLocaleString()} GCoin</span>
                  </span>
                </div>
              </div>

              {/* SDK Result / Error Message Banner */}
              {result && displayMessage && (
                <div
                  role="status"
                  className={cn(
                    'p-3 rounded-xl border text-xs leading-relaxed flex items-start gap-2.5',
                    isFulfilled
                      ? 'bg-emerald-500/12 border-emerald-400/40 text-emerald-100'
                      : isPosted
                      ? 'bg-sky-500/12 border-sky-400/40 text-sky-100'
                      : isProcessing
                      ? 'bg-amber-500/12 border-amber-400/40 text-amber-100'
                      : 'bg-rose-500/12 border-rose-400/40 text-rose-100'
                  )}
                >
                  {isFulfilled ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : isPosted ? (
                    <Loader2 className="w-4 h-4 text-sky-300 shrink-0 mt-0.5 animate-spin" />
                  ) : isProcessing ? (
                    <Clock className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-1 min-w-0">
                    <p className="font-medium break-words">{displayMessage}</p>
                    {isFulfilled && coinsCredited > 0 && (
                      <p className="text-[11px] font-mono font-bold text-emerald-300 tabular-nums">
                        +{coinsCredited.toLocaleString()} Game Coins added to your wallet
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Footer Action Bar */}
            <div className="px-4 py-3.5 bg-[#070d1b] border-t border-white/10 flex items-center gap-2.5">
              {isFulfilled ? (
                <button
                  type="button"
                  onClick={onClose}
                  className="w-full h-10 rounded-xl bg-gradient-to-b from-emerald-400 to-emerald-500 hover:brightness-110 text-[#04140d] text-sm font-bold transition-all cursor-pointer"
                >
                  Done
                </button>
              ) : result ? (
                <>
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onClose}
                    className={cn(
                      'h-10 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-slate-200 text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50',
                      canRetrySameOrder ? 'flex-1' : 'w-full'
                    )}
                  >
                    Close
                  </button>
                  {canRetrySameOrder && (
                    <button
                      type="button"
                      disabled={isSubmitting || !isRoomReady}
                      onClick={onConfirm}
                      className="flex-1 h-10 rounded-xl bg-gradient-to-b from-[#f0d89e] to-[#cfa351] hover:brightness-110 text-[#140e04] text-sm font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-60"
                    >
                      {isSubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Checking...</span>
                        </>
                      ) : (
                        <>
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>{isProcessing ? 'Check Status' : 'Retry'}</span>
                        </>
                      )}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onClose}
                    className="flex-1 h-10 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-slate-200 text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isSubmitting || !isRoomReady}
                    onClick={onConfirm}
                    className="flex-[1.5] h-10 rounded-xl bg-gradient-to-b from-[#f0d89e] to-[#cfa351] hover:brightness-110 text-[#140e04] text-sm font-extrabold flex items-center justify-center gap-1.5 shadow-[0_4px_16px_rgba(216,179,106,0.3)] transition-all cursor-pointer disabled:opacity-60 tabular-nums"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Processing...</span>
                      </>
                    ) : (
                      <span>Pay {pack.gcoin.toLocaleString()} GCoin</span>
                    )}
                  </button>
                </>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}
