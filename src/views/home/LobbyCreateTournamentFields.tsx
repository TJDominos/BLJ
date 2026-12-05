import React from 'react';
import { Trophy } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface LobbyCreateTournamentFieldsProps {
  maxSeats: number;
  ticketPrice: number;
  setTicketPrice: (val: number) => void;
  startingChips: number;
  setStartingChips: (val: number) => void;
  minBetChips: number;
  setMinBetChips: (val: number) => void;
  minSeats: number;
  setMinSeats: (val: number) => void;
  hostFeePct: number;
  setHostFeePct: (val: number) => void;
  isSurvivorCap: boolean;
  setIsSurvivorCap: (val: boolean) => void;
  targetSurvivors: number;
  setTargetSurvivors: (val: number) => void;
  isHardCapRounds: boolean;
  setIsHardCapRounds: (val: boolean) => void;
  maxRounds: number;
  setMaxRounds: (val: number) => void;
  isForcedAnte: boolean;
  setIsForcedAnte: (val: boolean) => void;
  antePct: number;
  setAntePct: (val: number) => void;
  isScheduledEscalation: boolean;
  setIsScheduledEscalation: (val: boolean) => void;
  escalationRounds: number;
  setEscalationRounds: (val: number) => void;
  prizeDistribution: 'survivorPaytable' | 'splitByChips';
  setPrizeDistribution: (val: 'survivorPaytable' | 'splitByChips') => void;
}

export function LobbyCreateTournamentFields({
  maxSeats,
  ticketPrice,
  setTicketPrice,
  startingChips,
  setStartingChips,
  minBetChips,
  setMinBetChips,
  minSeats,
  setMinSeats,
  hostFeePct,
  setHostFeePct,
  isSurvivorCap,
  setIsSurvivorCap,
  targetSurvivors,
  setTargetSurvivors,
  isHardCapRounds,
  setIsHardCapRounds,
  maxRounds,
  setMaxRounds,
  isForcedAnte,
  setIsForcedAnte,
  antePct,
  setAntePct,
  isScheduledEscalation,
  setIsScheduledEscalation,
  escalationRounds,
  setEscalationRounds,
  prizeDistribution,
  setPrizeDistribution,
}: LobbyCreateTournamentFieldsProps) {
  return (
    <div className="space-y-2.5 rounded-xl bg-black/30 border border-[#d4af37]/25 p-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
        <span className="text-xs sm:text-sm font-bold text-[#f5d97e] flex items-center gap-1.5 truncate">
          <Trophy className="w-4 h-4 shrink-0" />
          <span className="truncate">Tournament Ticket &amp; Equal Locked Allowance</span>
        </span>
        <span className="text-xs text-slate-300 whitespace-nowrap shrink-0">
          Est. Pool: {Math.round(ticketPrice * maxSeats * (1 - (hostFeePct + 2) / 100))} Coins
        </span>
      </div>

      {/* Ticket Price (Game Coins), Equal Locked Tournament Allowance, Min Bet, Min Seats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div>
          <label className="block text-[11px] font-semibold text-amber-300 mb-1 whitespace-nowrap">
            Ticket Price <span className="text-rose-400">*</span>
          </label>
          <input
            type="number"
            min={1}
            value={ticketPrice}
            onChange={(e) => setTicketPrice(Math.max(1, Number(e.target.value)))}
            className="w-full px-2.5 py-1.5 rounded-lg bg-black/50 border border-amber-400/30 text-[#ffc53d] font-mono font-bold text-sm focus:outline-none focus:border-[#d4af37]"
          />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-emerald-300 mb-1 whitespace-nowrap">
            Locked Allowance <span className="text-rose-400">*</span>
          </label>
          <input
            type="number"
            min={100}
            value={startingChips}
            onChange={(e) => setStartingChips(Math.max(100, Number(e.target.value)))}
            className="w-full px-2.5 py-1.5 rounded-lg bg-black/50 border border-emerald-400/30 text-emerald-300 font-mono font-bold text-sm focus:outline-none focus:border-[#d4af37]"
          />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1 whitespace-nowrap">
            Min Bet <span className="text-rose-400">*</span>
          </label>
          <input
            type="number"
            min={1}
            value={minBetChips}
            onChange={(e) => setMinBetChips(Math.max(1, Number(e.target.value)))}
            className="w-full px-2.5 py-1.5 rounded-lg bg-black/50 border border-white/15 text-white font-mono text-sm focus:outline-none focus:border-[#d4af37]"
          />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1 whitespace-nowrap">
            Min Seats (2–{maxSeats}) <span className="text-rose-400">*</span>
          </label>
          <input
            type="number"
            min={2}
            max={maxSeats}
            value={minSeats}
            onChange={(e) => {
              const val = Math.max(2, Math.min(maxSeats, Number(e.target.value)));
              setMinSeats(val);
              if (targetSurvivors >= val) setTargetSurvivors(Math.max(1, val - 1));
            }}
            className="w-full px-2.5 py-1.5 rounded-lg bg-black/50 border border-white/15 text-white font-mono text-sm focus:outline-none focus:border-[#d4af37]"
          />
        </div>
      </div>

      {/* Win Conditions: Survivor Cap & Round Cap */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div
          className={cn(
            'p-2.5 rounded-xl border transition-colors',
            isSurvivorCap ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-black/20 border-white/10 opacity-60'
          )}
        >
          <div className="flex items-center justify-between mb-1.5">
            <label className="flex items-center gap-2 text-xs font-semibold text-white cursor-pointer">
              <input
                type="checkbox"
                checked={isSurvivorCap}
                onChange={(e) => setIsSurvivorCap(e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>Survivor Cap</span>
            </label>
            <span className="text-[11px] text-emerald-300 font-mono">Knockout</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
            <span>End at Top N Survivors:</span>
            <input
              type="number"
              disabled={!isSurvivorCap}
              min={1}
              max={Math.max(1, minSeats - 1)}
              value={targetSurvivors}
              onChange={(e) =>
                setTargetSurvivors(Math.max(1, Math.min(Math.max(1, minSeats - 1), Number(e.target.value))))
              }
              className="w-16 px-2 py-1 rounded bg-black/50 border border-white/15 text-white font-mono text-center text-xs"
            />
          </div>
        </div>

        <div
          className={cn(
            'p-2.5 rounded-xl border transition-colors',
            isHardCapRounds ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-black/20 border-white/10 opacity-60'
          )}
        >
          <div className="flex items-center justify-between mb-1.5">
            <label className="flex items-center gap-2 text-xs font-semibold text-white cursor-pointer">
              <input
                type="checkbox"
                checked={isHardCapRounds}
                onChange={(e) => setIsHardCapRounds(e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>Round Cap</span>
            </label>
            <span className="text-[11px] text-emerald-300 font-mono">Max Hands</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
            <span>Max Rounds:</span>
            <input
              type="number"
              disabled={!isHardCapRounds}
              min={3}
              max={1000}
              value={maxRounds}
              onChange={(e) => setMaxRounds(Math.max(3, Math.min(1000, Number(e.target.value))))}
              className="w-16 px-2 py-1 rounded bg-black/50 border border-white/15 text-white font-mono text-center text-xs"
            />
          </div>
        </div>
      </div>

      {/* Escalation Rules: Forced Ante & Double Blinds */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="p-2 rounded-xl bg-black/25 border border-white/10 flex items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={isForcedAnte}
              onChange={(e) => setIsForcedAnte(e.target.checked)}
              className="rounded accent-[#d4af37]"
            />
            <span>Forced Ante (%)</span>
          </label>
          <input
            type="number"
            disabled={!isForcedAnte}
            min={1}
            max={5}
            value={antePct}
            onChange={(e) => setAntePct(Math.max(1, Math.min(5, Number(e.target.value))))}
            className="w-14 px-2 py-1 rounded bg-black/50 border border-white/15 text-white font-mono text-center text-xs"
          />
        </div>

        <div className="p-2 rounded-xl bg-black/25 border border-white/10 flex items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={isScheduledEscalation}
              onChange={(e) => setIsScheduledEscalation(e.target.checked)}
              className="rounded accent-[#d4af37]"
            />
            <span>2x Blind Every Rds</span>
          </label>
          <input
            type="number"
            disabled={!isScheduledEscalation}
            min={2}
            max={30}
            value={escalationRounds}
            onChange={(e) => setEscalationRounds(Math.max(2, Math.min(30, Number(e.target.value))))}
            className="w-14 px-2 py-1 rounded bg-black/50 border border-white/15 text-white font-mono text-center text-xs"
          />
        </div>
      </div>

      {/* Prize Distribution Mode & Host Fee */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div className="sm:col-span-2">
          <label className="block text-[11px] font-semibold text-slate-300 mb-1">
            Prize Pool Payout Rule
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setPrizeDistribution('survivorPaytable')}
              className={cn(
                'py-1.5 px-2.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer',
                prizeDistribution === 'survivorPaytable'
                  ? 'bg-[#d4af37]/20 border-[#d4af37] text-[#f5d97e]'
                  : 'bg-black/30 border-white/10 text-slate-400 hover:text-white'
              )}
            >
              Rank Paytable (1st/2nd/3rd)
            </button>
            <button
              type="button"
              onClick={() => setPrizeDistribution('splitByChips')}
              className={cn(
                'py-1.5 px-2.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer',
                prizeDistribution === 'splitByChips'
                  ? 'bg-[#d4af37]/20 border-[#d4af37] text-[#f5d97e]'
                  : 'bg-black/30 border-white/10 text-slate-400 hover:text-white'
              )}
            >
              Proportional by Allowance
            </button>
          </div>
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1">
            Host Fee (%)
          </label>
          <input
            type="number"
            min={0}
            max={20}
            value={hostFeePct}
            onChange={(e) => setHostFeePct(Math.max(0, Math.min(20, Number(e.target.value))))}
            className="w-full px-2.5 py-1.5 rounded-lg bg-black/50 border border-white/15 text-white font-mono text-sm focus:outline-none focus:border-[#d4af37]"
          />
        </div>
      </div>
    </div>
  );
}
