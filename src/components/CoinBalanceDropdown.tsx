import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Plus, Check, Loader2, Gift, Clock, Sparkles } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import {
  CoinPurchaseConfirmModal,
  type CoinPackOption,
} from '@/components/CoinPurchaseConfirmModal';
import { COIN_PACK_CATALOG, COINS_PER_USD } from '@/backend/platform/coinPackCatalog';
import { defaultPurchaseErrorMessage } from '@/lib/randseed/purchaseMessages';
import { canSubmitRoomAction, useGameStore } from '@/store/gameStore';
import type { ActionOutcome } from '@/store/game/storeTypes';
import { soundManager } from '@/lib/sounds';
import { cn } from '@/lib/utils';

const DAILY_FREE_COINS = 1000;

const COIN_PACKS: readonly CoinPackOption[] = Object.values(COIN_PACK_CATALOG).map((pack) => ({
  itemId: pack.itemId,
  usd: pack.usd,
  gcoin: pack.gcoin,
  coins: pack.coins,
  tag: pack.tag,
}));

function createPurchaseRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getLocalTodayKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate()
  ).padStart(2, '0')}`;
}

function getCountdownToMidnight(): string {
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0
  );
  const diffSec = Math.max(0, Math.floor((nextMidnight.getTime() - now.getTime()) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export interface CoinBalanceDropdownProps {
  /** Displayed balance on the button (e.g. wallet coins or table chips) */
  displayBalance: number;
  /** Optional label prefix shown on larger screens (e.g. "Coins") */
  showLabel?: boolean;
  /** Optional tableId when rendered inside a table view */
  tableId?: string;
  /** Optional custom button id (e.g. "balance-container") */
  id?: string;
  /** Whether the displayed balance is a locked table/tournament stack rather than wallet coins */
  stackSubtitle?: string;
  /** Optional callback for Private Table "+ Chips" buy-in button */
  onPrivateTopUp?: () => void;
  /** Kept optional for backward compatibility */
  allowFreeRefill?: boolean;
  /** Popover horizontal alignment */
  align?: 'right' | 'center' | 'left';
  className?: string;
}

export function CoinBalanceDropdown({
  displayBalance,
  showLabel = false,
  tableId,
  id,
  stackSubtitle,
  onPrivateTopUp,
  align = 'right',
  className,
}: CoinBalanceDropdownProps) {
  const { currentUser, refillGameCoins, buyGameCoins, lastDailyClaimDay, walletSyncState, recentPurchaseFeedback } = useGameStore();
  const isRoomReady = useGameStore(canSubmitRoomAction);
  const [open, setOpen] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const [selectedPack, setSelectedPack] = useState<CoinPackOption | null>(null);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [isPurchasing, setIsPurchasing] = useState(false);
  const [purchaseResult, setPurchaseResult] = useState<ActionOutcome | null>(null);
  const [recentNotice, setRecentNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [todayKey, setTodayKey] = useState<string>(() => getLocalTodayKey());
  const [resetCountdown, setResetCountdown] = useState<string>(() => getCountdownToMidnight());
  const containerRef = useRef<HTMLDivElement>(null);

  const isWalletSyncing = walletSyncState === 'unverified';
  const walletBalance = Math.floor(currentUser?.balance ?? displayBalance);
  const hasClaimedToday = Boolean(lastDailyClaimDay && lastDailyClaimDay >= todayKey);

  useEffect(() => {
    const timer = setInterval(() => {
      const nextDay = getLocalTodayKey();
      if (nextDay !== todayKey) {
        setTodayKey(nextDay);
      }
      if (open) {
        setResetCountdown(getCountdownToMidnight());
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [open, todayKey]);

  useEffect(() => {
    if (!open) return;
    setResetCountdown(getCountdownToMidnight());
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  useEffect(() => {
    if (!recentNotice) return;
    const timer = setTimeout(() => setRecentNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [recentNotice]);

  useEffect(() => {
    if (!selectedPack || !pendingRequestId || purchaseResult?.purchaseStatus === 'FULFILLED') return;
    const matched = recentPurchaseFeedback.find(
      (entry) =>
        entry.requestId === pendingRequestId &&
        (entry.status === 'FULFILLED' ||
          (entry.status === 'POSTED' && purchaseResult?.purchaseStatus !== 'POSTED'))
    );
    if (!matched) return;
    if (matched.status === 'FULFILLED') {
      soundManager.playChip();
    }
    setPurchaseResult({
      ok: true,
      purchaseStatus: matched.status,
      requestId: pendingRequestId,
      retryable: false,
      coinsAdded: matched.status === 'FULFILLED' ? matched.coinsAdded : 0,
      userMessage: matched.userMessage,
    });
  }, [selectedPack, pendingRequestId, purchaseResult?.purchaseStatus, recentPurchaseFeedback]);

  const handleDailyClaim = async () => {
    if (!isRoomReady || isWalletSyncing || isClaiming || hasClaimedToday || isPurchasing) return;
    setIsClaiming(true);
    setErrorMsg(null);
    soundManager.playClick();
    try {
      const res = await refillGameCoins(tableId);
      if (res.ok) {
        soundManager.playChip();
        setRecentNotice(`+${DAILY_FREE_COINS.toLocaleString()} Daily Coins claimed!`);
      } else {
        setErrorMsg(res.error || "Today's free 1,000 Coins have already been claimed.");
      }
    } catch {
      setErrorMsg('Network error. Please try again.');
    } finally {
      setIsClaiming(false);
    }
  };

  const handleOpenPurchaseConfirm = (pack: CoinPackOption) => {
    if (!isRoomReady || isWalletSyncing || isPurchasing || isClaiming) return;
    soundManager.playClick();
    setErrorMsg(null);
    setOpen(false);
    setSelectedPack(pack);
    setPendingRequestId(createPurchaseRequestId());
    setPurchaseResult(null);
  };

  const handleClosePurchaseModal = () => {
    if (isPurchasing) return;
    setSelectedPack(null);
    setPendingRequestId(null);
    setPurchaseResult(null);
  };

  const handleConfirmPurchase = async () => {
    if (!isRoomReady || !selectedPack || isPurchasing) return;
    const activeRequestId = pendingRequestId || createPurchaseRequestId();
    if (!pendingRequestId) {
      setPendingRequestId(activeRequestId);
    }
    setIsPurchasing(true);
    soundManager.playClick();
    try {
      const res = await buyGameCoins(selectedPack.itemId, activeRequestId);
      setPurchaseResult(res);
      if (res.purchaseStatus === 'FULFILLED') {
        soundManager.playChip();
      }
    } catch {
      setPurchaseResult({
        ok: false,
        retryable: true,
        requestId: activeRequestId,
        userMessage: defaultPurchaseErrorMessage(undefined, 503),
      });
    } finally {
      setIsPurchasing(false);
    }
  };

  const popoverAlignClass =
    align === 'left'
      ? 'left-0'
      : align === 'center'
      ? 'left-1/2 -translate-x-1/2'
      : 'right-0';

  return (
    <div ref={containerRef} id={id} className={cn('relative shrink-0', className)}>
      {/* Interactive Coin Balance Trigger */}
      <button
        type="button"
        onClick={() => {
          soundManager.playClick();
          setErrorMsg(null);
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-haspopup="menu"
        title={
          hasClaimedToday
            ? 'Buy Coins or view Wallet'
            : 'Claim Daily Free +1,000 Coins or Buy Coins'
        }
        className={cn(
          'flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1.5 sm:py-2 min-h-[36px] sm:min-h-[40px] rounded-xl border transition-all cursor-pointer tabular-nums select-none',
          open
            ? 'bg-[#101c34] border-[#f0d89e]/75 shadow-[0_0_20px_rgba(216,179,106,0.22)]'
            : 'bg-[#050811] hover:bg-[#0d1629] border-[#d8b36a]/35 hover:border-[#d8b36a]/70'
        )}
      >
        <CurrencyIcon currency="Chip" className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
        {showLabel && (
          <span className="text-slate-400 text-xs hidden lg:inline">Coins</span>
        )}
        {stackSubtitle && (
          <span className="text-[10px] uppercase tracking-wider font-semibold text-amber-200/75 hidden sm:inline">
            {stackSubtitle}
          </span>
        )}
        <span className="text-xs sm:text-sm md:text-base font-mono font-bold text-[#f0d89e]">
          {Math.floor(displayBalance).toLocaleString()}
        </span>
        <span
          className={cn(
            'relative w-4 h-4 rounded-md border flex items-center justify-center shrink-0',
            hasClaimedToday
              ? 'bg-[#d8b36a]/15 border-[#d8b36a]/45 text-[#f0d89e]'
              : 'bg-emerald-500/20 border-emerald-400/60 text-emerald-300'
          )}
        >
          <Plus className="w-2.5 h-2.5 stroke-[3]" />
          {!hasClaimedToday && (
            <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" />
          )}
        </span>
        <ChevronDown
          className={cn(
            'w-3.5 h-3.5 text-slate-400 transition-transform duration-150 shrink-0',
            open && 'rotate-180 text-[#f0d89e]'
          )}
        />
      </button>

      {/* Coins Popover: Daily Free Coins (in-place Claim/Claimed button) + Buy Coins Packs */}
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: 0.14 }}
            role="menu"
            className={cn(
              'absolute mt-2 w-[276px] sm:w-[304px] rounded-2xl bg-[#0b1326]/98 backdrop-blur-xl border border-[#d8b36a]/45 shadow-[0_18px_48px_rgba(0,0,0,0.88)] overflow-hidden z-[150]',
              popoverAlignClass
            )}
          >
            {/* Header */}
            <div className="px-3.5 py-2.5 bg-[#070d1b] border-b border-white/10">
              <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 tabular-nums">
                <span className="font-semibold uppercase tracking-wider text-slate-300">
                  {stackSubtitle ? `${stackSubtitle} · Wallet` : 'Wallet Balance'}
                </span>
                <span className="flex items-center gap-1 font-mono font-bold text-xs text-[#f0d89e]">
                  <CurrencyIcon currency="Chip" className="w-3.5 h-3.5 shrink-0" />
                  {isWalletSyncing ? 'Syncing...' : walletBalance.toLocaleString()}
                </span>
              </div>
              {isWalletSyncing && (
                <div className="mt-1.5 text-[11px] text-amber-300/90 leading-snug">
                  Syncing your wallet balance from the server...
                </div>
              )}
              {onPrivateTopUp && (
                <button
                  type="button"
                  disabled={!isRoomReady || isWalletSyncing}
                  onClick={() => {
                    if (!isRoomReady || isWalletSyncing) return;
                    soundManager.playClick();
                    setOpen(false);
                    onPrivateTopUp();
                  }}
                  className="mt-2 w-full py-1.5 px-3 rounded-lg bg-[#d8b36a]/15 hover:bg-[#d8b36a]/25 border border-[#d8b36a]/40 text-[#f0d89e] text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
                >
                  Transfer Wallet to Table Chips
                </button>
              )}
            </div>

            {/* Body */}
            <div className="p-3 space-y-3">
              {/* Daily Free Coins Row: single right-side in-place Claim / Claimed toggle */}
              <div
                className={cn(
                  'flex items-center justify-between gap-2.5 p-2.5 rounded-xl border transition-colors',
                  hasClaimedToday
                    ? 'bg-white/[0.03] border-white/10'
                    : 'bg-emerald-500/[0.08] border-emerald-400/30'
                )}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className={cn(
                      'w-8 h-8 rounded-lg border flex items-center justify-center shrink-0',
                      hasClaimedToday
                        ? 'bg-white/5 border-white/10 text-slate-400'
                        : 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                    )}
                  >
                    <Gift className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-100 leading-tight truncate">
                      +{DAILY_FREE_COINS.toLocaleString()} Daily Free Coins
                    </div>
                    {hasClaimedToday ? (
                      <div className="mt-0.5 flex items-center gap-1 text-[11px] font-mono text-slate-400 tabular-nums">
                        <Clock className="w-3 h-3 shrink-0 text-slate-500" />
                        <span>Resets in {resetCountdown}</span>
                      </div>
                    ) : (
                      <div className="mt-0.5 text-[11px] text-emerald-300/90 leading-tight">
                        Free daily bonus · 1x / day
                      </div>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!isRoomReady || isWalletSyncing || hasClaimedToday || isClaiming || isPurchasing}
                  onClick={handleDailyClaim}
                  className={cn(
                    'shrink-0 min-w-[74px] h-8 px-2.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1 transition-all',
                    hasClaimedToday || isWalletSyncing
                      ? 'bg-white/5 border border-white/10 text-slate-400 cursor-default'
                      : 'bg-gradient-to-b from-emerald-400 to-emerald-500 hover:brightness-110 text-[#04140d] shadow-[0_2px_10px_rgba(16,185,129,0.35)] cursor-pointer disabled:opacity-60'
                  )}
                >
                  {isClaiming || isWalletSyncing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : hasClaimedToday ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Claimed</span>
                    </>
                  ) : (
                    <span>Claim</span>
                  )}
                </button>
              </div>

              {/* Buy Coins Section */}
              <div className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#f0d89e]">
                    <Sparkles className="w-3.5 h-3.5 text-[#d8b36a]" />
                    <span>Buy Coins</span>
                  </div>
                  <span className="text-[11px] text-slate-400 font-mono">
                    $1 = {COINS_PER_USD.toLocaleString()}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {COIN_PACKS.map((pack) => {
                    const isPopular = pack.tag === 'Popular';
                    return (
                      <button
                        key={pack.usd}
                        type="button"
                        disabled={!isRoomReady || isPurchasing || isClaiming}
                        onClick={() => handleOpenPurchaseConfirm(pack)}
                        className={cn(
                          'relative flex flex-col items-start justify-between p-2.5 rounded-xl border text-left transition-all cursor-pointer disabled:opacity-60 tabular-nums',
                          isPopular
                            ? 'bg-gradient-to-b from-[#1f2940] to-[#11192e] border-[#d8b36a]/65 hover:border-[#f0d89e] shadow-[0_0_16px_rgba(216,179,106,0.14)]'
                            : 'bg-[#0e172b] hover:bg-[#14203b] border-white/10 hover:border-[#d8b36a]/50'
                        )}
                      >
                        <div className="w-full flex items-center justify-between gap-1">
                          <span
                            className={cn(
                              'text-[10px] font-bold uppercase tracking-wider',
                              isPopular ? 'text-[#f0d89e]' : 'text-slate-400'
                            )}
                          >
                            {pack.tag}
                          </span>
                          <span className="text-xs font-mono font-extrabold text-emerald-300">
                            ${pack.usd}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1 text-sm font-mono font-bold text-[#f0d89e]">
                          <CurrencyIcon currency="Chip" className="w-3.5 h-3.5 shrink-0" />
                          <span>+{pack.coins.toLocaleString()}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Feedback Notice / Error */}
              {recentNotice && (
                <div className="px-2.5 py-2 rounded-lg bg-emerald-500/15 border border-emerald-400/35 text-emerald-200 text-xs font-semibold flex items-center gap-1.5">
                  <Check className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                  <span>{recentNotice}</span>
                </div>
              )}
              {errorMsg && (
                <div className="px-2.5 py-2 rounded-lg bg-rose-500/15 border border-rose-400/35 text-rose-200 text-xs font-medium">
                  {errorMsg}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* GCoin Payment Confirmation Modal */}
      <CoinPurchaseConfirmModal
        pack={selectedPack}
        isSubmitting={isPurchasing}
        isRoomReady={isRoomReady}
        result={purchaseResult}
        onConfirm={handleConfirmPurchase}
        onClose={handleClosePurchaseModal}
      />
    </div>
  );
}
