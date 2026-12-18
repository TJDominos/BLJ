import React from 'react';
import { motion } from 'motion/react';
import { ArrowDown, Crown, History, Landmark, LogOut, Menu, Volume2, VolumeX } from 'lucide-react';
import { cn } from '@/lib/utils';
import { soundManager } from '@/lib/sounds';
import { setRandseedMuted } from '@/lib/randseedRuntime';
import { stopTableVoiceAnnouncements } from '@/lib/tableVoiceAnnouncer';
import { selectIsMuted, useUIStore } from '@/store/uiStore';
import { CoinBalanceDropdown } from '@/components/CoinBalanceDropdown';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import { RankWidget } from '@/components/blackjack/RankWidget';
import { TablePlayersSidebar } from '@/components/blackjack/TablePlayersSidebar';
import type { GameRecord, Table, User } from '@/store/gameStore';

interface RecentWinInfo {
  amount: number;
  won: boolean;
  seats?: number[];
}

interface TableChromeAndHeaderProps {
  table: Table;
  currentUser: User;
  gameRecords: GameRecord[];
  isTournament: boolean;
  isPrivateSession?: boolean;
  isHostOfThisTable?: boolean;
  hasActiveTableStack?: boolean;
  myUserBal: number;
  mySessionBuyIn?: number;
  mySessionNet?: number;
  mySeatsLength: number;
  myTotalBet: number;
  recentWinAmount: RecentWinInfo | null;
  isPlayerDealt: boolean;
  hasHostedTables: boolean;
  hasLowLiquidityAlert: boolean;
  isTablePlayersOpen: boolean;
  onSetTablePlayersOpen: (open: boolean) => void;
  onSetStatsOpen: (open: boolean) => void;
  onToggleHistory: () => void;
  onToggleSidebar?: () => void;
  onNavigateLobby: () => void;
  onHostManageClick: () => void;
  onPrivateTopUp?: () => void;
  onOpenHostBankroll?: () => void;
  onOpenTournamentHistory?: () => void;
}

export function TableChromeAndHeader({
  table,
  currentUser,
  gameRecords,
  isTournament,
  isPrivateSession = false,
  isHostOfThisTable = false,
  hasActiveTableStack = true,
  myUserBal,
  mySessionBuyIn = 0,
  mySessionNet = 0,
  mySeatsLength,
  myTotalBet,
  recentWinAmount,
  isPlayerDealt,
  hasHostedTables,
  hasLowLiquidityAlert,
  isTablePlayersOpen,
  onSetTablePlayersOpen,
  onSetStatsOpen,
  onToggleHistory,
  onToggleSidebar,
  onNavigateLobby,
  onHostManageClick,
  onPrivateTopUp,
  onOpenHostBankroll,
  onOpenTournamentHistory,
}: TableChromeAndHeaderProps) {
  const isMuted = useUIStore(selectIsMuted);
  const setIsMuted = useUIStore((s) => s.setIsMuted);
  const handleToggleAudio = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    soundManager.setMuted(nextMuted);
    if (nextMuted) {
      stopTableVoiceAnnouncements();
    }
    void setRandseedMuted(nextMuted);
  };
  const userBal = table.userBalances?.[currentUser.id];
  const isSeatedInTournament = isTournament && mySeatsLength > 0 && Boolean(userBal);
  const displayBalance = isTournament
    ? isSeatedInTournament
      ? userBal!.balance
      : currentUser.balance || 0
    : isPrivateSession
    ? hasActiveTableStack
      ? myUserBal
      : currentUser.balance
    : userBal
    ? userBal.balance
    : currentUser.balance;

  const stackSubtitle = isTournament
    ? isSeatedInTournament
      ? 'Allowance'
      : undefined
    : isPrivateSession
    ? hasActiveTableStack
      ? 'Chips'
      : 'Wallet'
    : undefined;

  return (
    <>
      <RankWidget onOpenChange={onSetStatsOpen} />

      {isTournament && onOpenTournamentHistory && (
        <div
          className="fixed left-0 top-[calc(50%-5.2rem)] md:top-[calc(52%-6.2rem)] -translate-y-1/2 z-[90] bg-zinc-950 border-y-2 border-r-2 border-[#ffc53d]/60 p-1.5 md:p-2 pl-2 md:pl-3 rounded-r-2xl shadow-[0_0_15px_rgba(255,197,61,0.2)] hover:translate-x-1 transition-all group pointer-events-auto cursor-pointer flex flex-col items-center [@media(max-height:520px)_and_(orientation:landscape)]:scale-75 [@media(max-height:520px)_and_(orientation:landscape)]:origin-left"
          onClick={onOpenTournamentHistory}
          title="Tournament History"
        >
          <History className="w-4 h-4 md:w-5 md:h-5 text-[#ffc53d] group-hover:scale-110 transition-transform" />
          <span className="text-[8px] md:text-[9px] font-bold uppercase tracking-widest text-[#f5e6c8] mt-0.5">
            Hist
          </span>
        </div>
      )}

      <div className="fixed left-0 top-[calc(50%-1.75rem)] md:top-[calc(52%-2.4rem)] -translate-y-1/2 z-[90] flex flex-col gap-2 pointer-events-auto">
        <button
          type="button"
          onClick={() => onSetTablePlayersOpen(true)}
          title="Play Board (Table Record & My Record)"
          className="bg-zinc-950 border-y-2 border-r-2 border-[#d4af37] rounded-r-2xl p-1.5 md:p-2.5 pl-2 md:pl-3.5 shadow-[0_0_15px_rgba(212,175,55,0.35)] transition-all hover:translate-x-1 cursor-pointer flex flex-col items-center group relative"
        >
          <Crown className="w-4 h-4 md:w-5 md:h-5 text-[#ffd86b] group-hover:scale-110 transition-transform" />
          <span className="text-[8px] md:text-[9px] font-bold uppercase tracking-widest text-[#f5e6c8] mt-0.5">
            Board
          </span>
        </button>
      </div>
      <TablePlayersSidebar
        isOpen={isTablePlayersOpen}
        onClose={() => onSetTablePlayersOpen(false)}
        table={table}
        gameRecords={gameRecords}
      />

      <div className="fixed left-0 top-[calc(50%+1.75rem)] md:top-[calc(52%+2.6rem)] -translate-y-1/2 z-[90] flex flex-col gap-2 pointer-events-auto">
        <button
          type="button"
          onClick={() => onToggleSidebar && onToggleSidebar()}
          title="Tables Lobby"
          className="bg-zinc-950 border-y-2 border-r-2 border-[#d4af37] rounded-r-2xl p-1.5 md:p-2.5 pl-2 md:pl-3.5 shadow-[0_0_15px_rgba(212,175,55,0.35)] transition-all hover:translate-x-1 cursor-pointer flex flex-col items-center group relative"
        >
          <div className="relative">
            <Menu className="w-4 h-4 md:w-5 md:h-5 text-[#ffd86b] group-hover:scale-110 transition-transform" />
          </div>
          <span className="text-[8px] md:text-[9px] font-bold uppercase tracking-widest text-[#f5e6c8] mt-0.5">
            Tables
          </span>
        </button>
      </div>

      {/* Top Header Bar */}
      <div className="w-full max-w-[1200px] flex items-center justify-between gap-1.5 sm:gap-3 z-40 px-2 sm:px-4 pt-2 sm:pt-2.5 md:pt-3 [@media(max-height:740px)]:pt-1.5 pb-0.5 relative pointer-events-none shrink-0">
        <button
          onClick={onNavigateLobby}
          className="w-8 h-8 sm:w-9 sm:h-9 md:w-10 md:h-10 flex items-center justify-center text-white/80 hover:text-white rounded-full bg-black/50 hover:bg-black/70 border border-white/20 backdrop-blur-md transition-all cursor-pointer pointer-events-auto shadow-lg shrink-0"
          title="Return to Lobby"
        >
          <LogOut className="w-4 h-4 sm:w-4.5 sm:h-4.5 scale-x-[-1]" />
        </button>

        <div className="flex flex-row items-center justify-center gap-1.5 sm:gap-2.5 pointer-events-auto flex-1 max-w-[520px] mx-auto min-w-0">
          <CoinBalanceDropdown
            id="balance-container"
            displayBalance={displayBalance}
            tableId={table.id}
            align="center"
            stackSubtitle={stackSubtitle}
            onPrivateTopUp={onPrivateTopUp}
          />

          {!isTournament &&
            isPrivateSession &&
            hasActiveTableStack &&
            mySessionBuyIn > 0 &&
            mySessionNet !== 0 && (
              <span
                className={cn(
                  'hidden md:inline font-mono text-[11px] font-bold px-2 py-1 rounded-xl shrink-0',
                  mySessionNet > 0
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
                    : 'bg-rose-500/20 text-rose-300 border border-rose-400/30'
                )}
              >
                {mySessionNet > 0 ? '+' : ''}
                {mySessionNet.toLocaleString()}
              </span>
            )}

          <button
            type="button"
            className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 sm:py-2 min-h-[36px] sm:min-h-[40px] rounded-xl bg-[#050811]/90 hover:bg-[#0d1629] border border-[#d8b36a]/30 text-[10px] sm:text-[11px] font-bold tracking-wider cursor-pointer transition-colors shrink-0"
            onClick={onToggleHistory}
            title="View Round History"
          >
            {recentWinAmount ? (
              <motion.div
                key="win"
                initial={{ y: -10, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                className={cn(
                  'flex items-center gap-1 sm:gap-1.5 text-[12px] sm:text-[14px]',
                  recentWinAmount.won
                    ? 'text-emerald-400'
                    : recentWinAmount.amount > 0
                    ? 'text-yellow-400'
                    : 'text-white/60'
                )}
              >
                <span className="uppercase font-bold tracking-wider text-[10px] sm:text-[12px]">
                  {recentWinAmount.won ? 'WIN' : recentWinAmount.amount > 0 ? 'RET' : ''}
                </span>
                {recentWinAmount.amount > 0 && (
                  <>
                    <CurrencyIcon currency="Chip" className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                    <span
                      className={cn(
                        'font-mono text-[12px] sm:text-[15px]',
                        isTournament ? 'text-[#32d5a4]' : 'text-[#f0d89e]'
                      )}
                    >
                      {recentWinAmount.amount % 1 !== 0
                        ? recentWinAmount.amount.toFixed(2)
                        : recentWinAmount.amount}
                    </span>
                  </>
                )}
              </motion.div>
            ) : (
              <div className="flex items-center gap-1">
                <div className="flex items-center gap-0.5 text-slate-400 uppercase text-[9px] sm:text-[10px]">
                  <ArrowDown className="w-2.5 h-2.5 sm:w-3 sm:h-3" />
                  <span>Bet</span>
                </div>
                <CurrencyIcon currency="Chip" className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                <span
                  className={cn(
                    'font-mono text-[12px] sm:text-[14px]',
                    isTournament ? 'text-[#32d5a4]' : 'text-[#f0d89e]'
                  )}
                >
                  {myTotalBet % 1 !== 0 ? myTotalBet.toFixed(2) : myTotalBet}
                </span>
              </div>
            )}
          </button>

          {!isTournament && isPrivateSession && (
            <button
              type="button"
              onClick={() => {
                if (isHostOfThisTable && onOpenHostBankroll) onOpenHostBankroll();
              }}
              className={cn(
                'flex text-[9px] sm:text-[11px] font-bold tracking-wider px-2 sm:px-2.5 py-1.5 sm:py-2 rounded-[10px] sm:rounded-[14px] items-center gap-1 border shadow-[0_4px_8px_rgba(0,0,0,0.5)] whitespace-nowrap shrink-0',
                isHostOfThisTable
                  ? 'bg-gradient-to-b from-amber-500/30 to-amber-700/30 border-amber-400/50 text-amber-200 hover:brightness-110 cursor-pointer'
                  : 'bg-black/45 border-white/15 text-slate-200 cursor-default'
              )}
              title={
                isHostOfThisTable
                  ? 'Manage Host Bankroll (Deposit / Withdraw / Settle)'
                  : 'House Bankroll'
              }
            >
              <Landmark className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="font-mono">{Math.floor(table.liquidity || 0).toLocaleString()}</span>
            </button>
          )}

          <button
            disabled={isPlayerDealt}
            onClick={onHostManageClick}
            className={cn(
              'flex text-[9px] sm:text-[11px] font-black uppercase tracking-wider text-white px-1.5 sm:px-2.5 py-1.5 sm:py-2 rounded-[10px] sm:rounded-[14px] items-center gap-1 shadow-[inset_0_2px_2px_rgba(255,255,255,0.3),inset_0_-2px_4px_rgba(0,0,0,0.4),0_4px_8px_rgba(0,0,0,0.5)] border transition-transform whitespace-nowrap shrink-0 group relative',
              isPlayerDealt
                ? 'bg-black/50 border-white/10 opacity-50'
                : 'bg-gradient-to-b from-[#28a19b] to-[#126b6f] hover:from-[#2ebaba] hover:to-[#178287] border-[#0d4f52] hover:scale-105 active:scale-95'
            )}
          >
            {hasLowLiquidityAlert && (
              <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-red-500 rounded-full animate-pulse border border-white/20 shadow-[0_0_8px_rgba(239,68,68,0.8)] z-10" />
            )}
            <span className="drop-shadow-[0_2px_2px_rgba(0,0,0,0.8)]">
              {hasHostedTables ? 'Manage' : 'Host'}
              {isTournament && <span className="hidden sm:inline"> Tables</span>}
            </span>
          </button>
        </div>

        <button
          type="button"
          onClick={handleToggleAudio}
          aria-label={isMuted ? 'Unmute Table Audio' : 'Mute Table Audio'}
          title={isMuted ? 'Unmute Table Audio' : 'Mute Table Audio'}
          className={cn(
            'w-8 h-8 sm:w-9 sm:h-9 md:w-10 md:h-10 flex items-center justify-center rounded-full border backdrop-blur-md transition-all cursor-pointer pointer-events-auto shadow-lg shrink-0',
            isMuted
              ? 'bg-black/60 border-rose-400/45 text-rose-300 hover:bg-black/80'
              : 'bg-black/50 border-[#d4af37]/45 text-[#f5d97e] hover:bg-black/70 hover:border-[#f5d97e]'
          )}
        >
          {isMuted ? (
            <VolumeX className="w-4 h-4 sm:w-4.5 sm:h-4.5" />
          ) : (
            <Volume2 className="w-4 h-4 sm:w-4.5 sm:h-4.5" />
          )}
        </button>
      </div>
    </>
  );
}
