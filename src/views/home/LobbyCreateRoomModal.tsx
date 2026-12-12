import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Crown, Lock, X, Landmark } from 'lucide-react';
import { canSubmitRoomAction, useGameStore, type TableSettings, type TournamentSettings } from '@/store/gameStore';
import { systemConfig } from '@/config/systemConfig';
import { cn } from '@/lib/utils';
import { LobbyCreateTournamentFields } from './LobbyCreateTournamentFields';

interface LobbyCreateRoomModalProps {
  open: boolean;
  onClose: () => void;
  currentUserName?: string;
  currentUserBalance: number;
  onCreateTable: (settings: TableSettings, requiredLiquidity: number) => Promise<string | null | undefined>;
  onSelectTable: (tableId: string) => void;
}

export function LobbyCreateRoomModal({
  open,
  onClose,
  currentUserName,
  currentUserBalance,
  onCreateTable,
  onSelectTable,
}: LobbyCreateRoomModalProps) {
  const [roomName, setRoomName] = useState('');
  const [roomMode, setRoomMode] = useState<'regular' | 'tournament'>('regular');
  const [minBet, setMinBet] = useState(10);
  const [maxBet, setMaxBet] = useState(200);
  const [ticketPrice, setTicketPrice] = useState(100);
  const [startingChips, setStartingChips] = useState(5000);
  const [minBetChips, setMinBetChips] = useState(50);
  const [minSeats, setMinSeats] = useState(3);
  const [hostFeePct, setHostFeePct] = useState(3);
  const [isSurvivorCap, setIsSurvivorCap] = useState(true);
  const [targetSurvivors, setTargetSurvivors] = useState(1);
  const [isHardCapRounds, setIsHardCapRounds] = useState(true);
  const [maxRounds, setMaxRounds] = useState(20);
  const [isForcedAnte, setIsForcedAnte] = useState(false);
  const [antePct, setAntePct] = useState(1);
  const [isScheduledEscalation, setIsScheduledEscalation] = useState(true);
  const [escalationRounds, setEscalationRounds] = useState(5);
  const [prizeDistribution, setPrizeDistribution] = useState<'survivorPaytable' | 'splitByChips'>('survivorPaytable');
  const [maxSeats, setMaxSeats] = useState(5);
  const [actionTimeLimit, setActionTimeLimit] = useState(systemConfig.actionTimeLimit.normal);
  const [tableCode, setTableCode] = useState('');
  const [hostBankrollDeposit, setHostBankrollDeposit] = useState(500);
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const minRequiredBankroll = Math.max(1, minBet) * 10 * Math.max(1, maxSeats);

  useEffect(() => {
    setHostBankrollDeposit((prev) => (prev < minRequiredBankroll ? minRequiredBankroll : prev));
  }, [minRequiredBankroll]);

  useEffect(() => {
    if (open) {
      setCreateError(null);
    }
  }, [open]);

  const isRoomReady = useGameStore(canSubmitRoomAction);

  const handleCreateRoom = async (e?: React.SyntheticEvent) => {
    e?.preventDefault();
    if (isCreating || !isRoomReady) return;
    const trimmedName = roomName.trim() || `${currentUserName || 'Creator'}'s Table`;
    const trimmedCode = tableCode.trim();
    if (trimmedCode.length > 0 && !/^\d{4}$/.test(trimmedCode)) {
      setCreateError('Table Code must be exactly 4 digits (0-9), or leave blank for a public table.');
      return;
    }
    if (roomMode === 'regular' && maxBet < minBet) {
      setCreateError('Max bet must be greater than or equal to min bet.');
      return;
    }
    if (roomMode === 'tournament' && !isSurvivorCap && !isHardCapRounds) {
      setCreateError('Tournament requires at least one Winning Rule (Survivor Cap or Round Cap).');
      return;
    }
    const hasTableCode = /^\d{4}$/.test(trimmedCode);
    const isPrivateRegularBankroll = roomMode === 'regular' && hasTableCode;
    const minHostDeposit = Math.max(1, minBet) * 10 * Math.max(1, maxSeats);
    const myWallet = Math.floor(currentUserBalance || 0);
    const roundedDeposit = Math.round(Number(hostBankrollDeposit) || 0);
    if (isPrivateRegularBankroll) {
      if (roundedDeposit < minHostDeposit) {
        setCreateError(
          `Private table host bankroll deposit must be at least ${minHostDeposit.toLocaleString()} Coins (Min Bet ${minBet} × 10 × ${maxSeats} Seats).`
        );
        return;
      }
      if (roundedDeposit > myWallet) {
        setCreateError(
          `Host bankroll deposit (${roundedDeposit.toLocaleString()}) exceeds your wallet balance (${myWallet.toLocaleString()} Coins).`
        );
        return;
      }
    }

    setCreateError(null);
    setIsCreating(true);

    const safeMinSeats = Math.max(2, Math.min(minSeats, maxSeats));
    const safeTargetSurvivors = Math.max(1, Math.min(targetSurvivors, safeMinSeats - 1));

    const defaultTournament: TournamentSettings = {
      ticketPrice: Math.max(1, ticketPrice),
      startingChips: Math.max(100, startingChips),
      hostFeePct: Math.max(0, Math.min(20, hostFeePct)),
      platformFeePct: 2,
      minBetChips: Math.max(1, minBetChips),
      isForcedAnte,
      antePct: Math.max(1, Math.min(5, antePct)),
      isScheduledEscalation,
      escalationRounds: Math.max(2, Math.min(30, escalationRounds)),
      isSurvivorCap,
      targetSurvivors: safeTargetSurvivors,
      isHardCapRounds,
      maxRounds: Math.max(3, Math.min(1000, maxRounds)),
      prizeDistribution,
      minSeats: safeMinSeats,
      autoCloseAndRefundTimeHours: 1,
    };

    const newSettings: TableSettings = {
      name: trimmedName,
      description: roomMode === 'tournament' ? 'Knockout Tournament Table' : 'Custom Blackjack Table',
      mode: roomMode,
      minBet: roomMode === 'regular' ? minBet : defaultTournament.minBetChips,
      maxBet: roomMode === 'regular' ? maxBet : defaultTournament.startingChips,
      minBuyIn: roomMode === 'regular' ? minBet * 5 : defaultTournament.ticketPrice,
      secretBets: roomMode === 'tournament',
      actionTimeLimit,
      isPublic: !hasTableCode,
      tableCode: hasTableCode ? trimmedCode : undefined,
      hasTableCode,
      maxSeats,
      winningRule: 'standard',
      order: 'seat',
      tournament: defaultTournament,
    };

    try {
      const requiredLiquidity =
        roomMode === 'tournament'
          ? 0
          : isPrivateRegularBankroll
          ? roundedDeposit
          : Math.max(minHostDeposit, roundedDeposit);
      const newId = await onCreateTable(newSettings, requiredLiquidity);
      setIsCreating(false);
      onClose();
      setTableCode('');
      if (newId) {
        onSelectTable(newId);
      }
    } catch (err: any) {
      setIsCreating(false);
      setCreateError(err?.message || 'Failed to create custom table.');
    }
  };

  const isPrivateCodeReady = /^\d{4}$/.test(tableCode.trim());
  const availWallet = Math.floor(currentUserBalance || 0);
  const bankrollPresets = [
    { label: 'Min', value: minRequiredBankroll },
    { label: '25%', value: Math.max(minRequiredBankroll, Math.floor(availWallet * 0.25)) },
    { label: '50%', value: Math.max(minRequiredBankroll, Math.floor(availWallet * 0.5)) },
    { label: 'Max', value: Math.max(minRequiredBankroll, availWallet) },
  ];
  const insufficientForMin = isPrivateCodeReady && availWallet < minRequiredBankroll;

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.15 }}
            className="w-full max-w-2xl rounded-2xl bg-[#121915] border border-[#c6a364]/35 shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
          >
            <div className="px-4 sm:px-5 py-3 border-b border-white/10 flex items-center justify-between bg-black/30 shrink-0">
              <div className="flex items-center gap-2.5">
                <Crown className="w-5 h-5 text-[#d4af37]" />
                <h3 className="text-base sm:text-lg font-bold text-white">Create Custom Table</h3>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="text-slate-400 hover:text-white p-1.5 rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto hide-scrollbar-custom [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-1.5 p-1 bg-black/40 rounded-xl border border-white/10">
                <button
                  type="button"
                  onClick={() => setRoomMode('regular')}
                  className={cn(
                    'py-2 px-4 rounded-lg text-sm font-bold transition-colors cursor-pointer',
                    roomMode === 'regular' ? 'bg-[#d4af37] text-[#090d0b]' : 'text-slate-300 hover:text-white'
                  )}
                >
                  Regular Table
                </button>
                <button
                  type="button"
                  onClick={() => setRoomMode('tournament')}
                  className={cn(
                    'py-2 px-4 rounded-lg text-sm font-bold transition-colors cursor-pointer',
                    roomMode === 'tournament' ? 'bg-[#d4af37] text-[#090d0b]' : 'text-slate-300 hover:text-white'
                  )}
                >
                  Tournament
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Table Name</label>
                  <input
                    type="text"
                    placeholder={`e.g. ${currentUserName || 'Creator'}'s Table`}
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl bg-black/40 border border-white/15 text-white text-sm focus:outline-none focus:border-[#d4af37]"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-amber-400" />
                      <span>Code</span>
                    </label>
                    <span
                      className={cn(
                        'text-[11px] font-bold px-2 py-0.5 rounded-md',
                        tableCode.trim().length > 0
                          ? 'bg-amber-500/20 text-amber-300 border border-amber-400/30'
                          : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25'
                      )}
                    >
                      {tableCode.trim().length > 0 ? 'Private' : 'Public'}
                    </span>
                  </div>
                  <div className="relative flex items-center">
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={4}
                      placeholder="e.g. 1234"
                      value={tableCode}
                      onChange={(e) => setTableCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
                      className="w-full pl-3.5 pr-20 py-2 rounded-xl bg-black/40 border border-white/15 text-amber-300 font-mono font-bold tracking-[0.2em] placeholder:tracking-normal placeholder:font-normal placeholder:text-slate-500 text-sm focus:outline-none focus:border-[#d4af37]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (tableCode) {
                          setTableCode('');
                        } else {
                          setTableCode(String(Math.floor(1000 + Math.random() * 9000)));
                        }
                      }}
                      className="absolute right-2 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-slate-200 transition-colors cursor-pointer"
                    >
                      {tableCode ? 'Clear' : 'Random'}
                    </button>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Max Seats ({maxSeats})</label>
                  <div className="flex items-center gap-2">
                    {[3, 5, 7].map((num) => (
                      <button
                        key={num}
                        type="button"
                        onClick={() => {
                          setMaxSeats(num);
                          if (minSeats > num) setMinSeats(num);
                          if (targetSurvivors >= num) setTargetSurvivors(Math.max(1, num - 1));
                        }}
                        className={cn(
                          'flex-1 py-1.5 rounded-xl text-sm font-mono font-bold border transition-colors cursor-pointer',
                          maxSeats === num
                            ? 'bg-[#d4af37]/20 border-[#d4af37] text-[#f5d97e]'
                            : 'bg-black/30 border-white/10 text-slate-400 hover:text-white'
                        )}
                      >
                        {num}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Turn Timer</label>
                  <div className="flex items-center gap-2">
                    {[
                      { label: '10s', val: 10 },
                      { label: '20s', val: 20 },
                      { label: '30s', val: 30 },
                    ].map((t) => (
                      <button
                        key={t.val}
                        type="button"
                        onClick={() => setActionTimeLimit(t.val)}
                        className={cn(
                          'flex-1 py-1.5 rounded-xl text-sm font-mono font-bold border transition-colors cursor-pointer',
                          actionTimeLimit === t.val
                            ? 'bg-[#d4af37]/20 border-[#d4af37] text-[#f5d97e]'
                            : 'bg-black/30 border-white/10 text-slate-400 hover:text-white'
                        )}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {roomMode === 'regular' ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1">
                        Min Bet (Game Coins) <span className="text-rose-400">*</span>
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={minBet}
                        onChange={(e) => setMinBet(Math.max(1, Number(e.target.value)))}
                        className="w-full px-3.5 py-2 rounded-xl bg-black/40 border border-white/15 text-white font-mono text-sm focus:outline-none focus:border-[#d4af37]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1">
                        Max Bet (Game Coins) <span className="text-rose-400">*</span>
                      </label>
                      <input
                        type="number"
                        min={minBet}
                        value={maxBet}
                        onChange={(e) => setMaxBet(Math.max(1, Number(e.target.value)))}
                        className="w-full px-3.5 py-2 rounded-xl bg-black/40 border border-white/15 text-white font-mono text-sm focus:outline-none focus:border-[#d4af37]"
                      />
                    </div>
                  </div>

                  <div className="rounded-xl bg-amber-500/10 border border-amber-400/35 p-3.5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-bold text-amber-300 flex items-center gap-1.5">
                        <Landmark className="w-4 h-4 shrink-0" />
                        <span>Host Bankroll Deposit</span>
                      </span>
                      <span className="text-xs text-slate-300 font-mono">
                        Wallet: <strong className="text-white">{availWallet.toLocaleString()}</strong>
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-3 px-3 py-1.5 rounded-lg bg-black/35 border border-white/10 text-xs">
                      <span className="text-slate-400 whitespace-nowrap truncate">
                        Min Bankroll <span className="font-mono text-slate-300">({minBet} × 10 × {maxSeats} seats)</span>
                      </span>
                      <span className="font-mono font-bold text-amber-300 whitespace-nowrap shrink-0">
                        {minRequiredBankroll.toLocaleString()} Coins
                      </span>
                    </div>

                    <div className="space-y-2">
                      <input
                        type="number"
                        min={minRequiredBankroll}
                        max={isPrivateCodeReady ? Math.max(minRequiredBankroll, availWallet) : undefined}
                        value={hostBankrollDeposit}
                        onChange={(e) => setHostBankrollDeposit(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                        className="w-full px-3.5 py-2 rounded-xl bg-black/50 border border-amber-400/40 text-amber-300 font-mono font-bold text-base focus:outline-none focus:border-[#d4af37]"
                      />
                      <div className="grid grid-cols-4 gap-2">
                        {bankrollPresets.map((p) => {
                          const disabled = isPrivateCodeReady && p.value > availWallet;
                          const isActive = hostBankrollDeposit === p.value && !disabled;
                          return (
                            <button
                              key={p.label}
                              type="button"
                              disabled={disabled}
                              onClick={() => setHostBankrollDeposit(p.value)}
                              className={cn(
                                'py-1.5 px-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
                                isActive
                                  ? 'bg-amber-400/25 border-amber-400 text-amber-200'
                                  : 'bg-black/40 hover:bg-black/60 border-white/10 text-slate-200'
                              )}
                            >
                              {p.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {insufficientForMin ? (
                      <p className="text-[11px] text-rose-300 leading-snug">
                        Wallet balance ({availWallet.toLocaleString()}) is below the minimum required bankroll ({minRequiredBankroll.toLocaleString()}). Lower Min Bet or Max Seats to proceed.
                      </p>
                    ) : (
                      <p className="text-[11px] text-amber-200/85 leading-snug">
                        {isPrivateCodeReady
                          ? 'Private Host Bankroll Mode: deposited from your wallet on creation. Players buy in independent table chips and settle back to their wallet when leaving.'
                          : 'Set your table bankroll (min = Min Bet × 10 × Max Seats). Enter a 4-digit Code above to enable Private Host Bankroll mode with real wallet deposit & leave settlement.'}
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                <LobbyCreateTournamentFields
                  maxSeats={maxSeats}
                  ticketPrice={ticketPrice}
                  setTicketPrice={setTicketPrice}
                  startingChips={startingChips}
                  setStartingChips={setStartingChips}
                  minBetChips={minBetChips}
                  setMinBetChips={setMinBetChips}
                  minSeats={minSeats}
                  setMinSeats={setMinSeats}
                  hostFeePct={hostFeePct}
                  setHostFeePct={setHostFeePct}
                  isSurvivorCap={isSurvivorCap}
                  setIsSurvivorCap={setIsSurvivorCap}
                  targetSurvivors={targetSurvivors}
                  setTargetSurvivors={setTargetSurvivors}
                  isHardCapRounds={isHardCapRounds}
                  setIsHardCapRounds={setIsHardCapRounds}
                  maxRounds={maxRounds}
                  setMaxRounds={setMaxRounds}
                  isForcedAnte={isForcedAnte}
                  setIsForcedAnte={setIsForcedAnte}
                  antePct={antePct}
                  setAntePct={setAntePct}
                  isScheduledEscalation={isScheduledEscalation}
                  setIsScheduledEscalation={setIsScheduledEscalation}
                  escalationRounds={escalationRounds}
                  setEscalationRounds={setEscalationRounds}
                  prizeDistribution={prizeDistribution}
                  setPrizeDistribution={setPrizeDistribution}
                />
              )}

              {createError && (
                <div className="text-xs sm:text-sm text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-xl px-3.5 py-2">
                  {createError}
                </div>
              )}
            </div>

            <div className="px-4 sm:px-5 py-3 border-t border-white/10 bg-black/25 flex items-center justify-end gap-3 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-xl text-sm font-semibold text-slate-300 hover:text-white bg-white/5 hover:bg-white/10 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCreateRoom}
                disabled={isCreating || !isRoomReady}
                className="px-6 py-2 rounded-xl text-sm font-bold text-[#090d0b] bg-gradient-to-b from-[#f5d97e] to-[#c69c3a] hover:from-[#fae396] hover:to-[#d4ab46] transition-all cursor-pointer disabled:opacity-50"
              >
                {isCreating ? 'Creating...' : 'Create & Enter'}
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
