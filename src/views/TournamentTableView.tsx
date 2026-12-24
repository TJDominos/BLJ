import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { canSubmitRoomAction, useGameStore } from '@/store/gameStore';
import {
  useUIStore,
  selectBetAmountStr,
  selectConfirmAction,
  selectIsTablePlayersOpen,
  selectPairBetStr,
  selectPlus3BetStr,
  selectRecentWinAmount,
  selectShowHistory,
  selectShowRules,
  selectShowTournamentHistory,
  selectSideBetsEnabled,
} from '@/store/uiStore';
import { soundManager } from '@/lib/sounds';
import { RulesModal } from './RulesModal';
import { WinAnimation } from '@/components/blackjack/WinAnimation';
import { ConfirmModal } from '@/components/blackjack/ConfirmModal';
import { TableChromeAndHeader } from '@/components/blackjack/table/TableChromeAndHeader';
import { TableHistoryModal, TournamentHistoryModal } from '@/components/blackjack/table/TableHistoryModal';
import { TablePlayStage } from '@/components/blackjack/table/TablePlayStage';
import {
  executePlaceBetsAction,
  getHostedTablesSummary,
  getTableTurnCapabilities,
  parseTableBetInputs,
} from '@/components/blackjack/table/tableTurnHelpers';
import { useBlackjackTableLifecycle } from '@/hooks/useBlackjackTableLifecycle';

export function TournamentTableView({
  onNavigate,
  onToggleSidebar,
  isSidebarOpen,
}: {
  onNavigate: (view: 'lobby' | 'create' | 'table' | 'host_table' | 'manage_tables') => boolean | void;
  onToggleSidebar?: () => void;
  isSidebarOpen?: boolean;
}) {
  const {
    tables,
    activeTableId,
    currentUser,
    disconnectedPlayerIds,
    joinTable,
    placeBets,
    startGame,
    gameRecords,
    refillGameCoins,
    roomEpoch,
  } = useGameStore();

  const [isStatsOpen, setIsStatsOpen] = useState(false);
  const [pendingSeatIndex, setPendingSeatIndex] = useState<number | null>(null);
  const [isDealing, setIsDealing] = useState(false);
  const isPlacingBetRef = useRef(false);
  const seatActionInFlightRef = useRef(false);

  const uiStore = useUIStore();
  const betAmountStr = useUIStore(selectBetAmountStr);
  const sideBetsEnabled = useUIStore(selectSideBetsEnabled);
  const pairBetStr = useUIStore(selectPairBetStr);
  const plus3BetStr = useUIStore(selectPlus3BetStr);
  const showHistory = useUIStore(selectShowHistory);
  const showTournamentHistory = useUIStore(selectShowTournamentHistory);
  const showRules = useUIStore(selectShowRules);
  const isTablePlayersOpen = useUIStore(selectIsTablePlayersOpen);
  const confirmAction = useUIStore(selectConfirmAction);
  const recentWinAmount = useUIStore(selectRecentWinAmount);

  const table = tables[activeTableId || ''];
  const { hasHostedTables, hasLowLiquidityAlert } = useMemo(
    () => getHostedTablesSummary(tables, currentUser?.id),
    [tables, currentUser?.id]
  );

  const myUserBal = table && currentUser ? table.userBalances?.[currentUser.id]?.balance || 0 : 0;

  useEffect(() => {
    setPendingSeatIndex(null);
    setIsDealing(false);
    isPlacingBetRef.current = false;
    seatActionInFlightRef.current = false;
  }, [roomEpoch]);

  const lifecycle = useBlackjackTableLifecycle({
    table,
    currentUser,
    isTournament: true,
    myUserBal,
    isDealing,
    isPlacingBetRef,
    seatActionInFlightRef,
    onDealCountdownZero: async (mySeats) => {
      if (!table || !currentUser || !canSubmitRoomAction(useGameStore.getState())) return;
      const latestBeforeBet = useGameStore.getState().tables[table.id];
      if (!latestBeforeBet || latestBeforeBet.status !== 'waiting' || isPlacingBetRef.current) {
        return;
      }
      const myNotReady = mySeats.filter((sIdx) => !latestBeforeBet.seats[sIdx]?.isReady);
      if (myNotReady.length > 0) {
        const minBet =
          latestBeforeBet.settings.tournament?.minBetChips || latestBeforeBet.settings.minBet || 50;
        const userAllowance = latestBeforeBet.userBalances?.[currentUser.id]?.balance || 0;
        const desiredBet = parseInt(betAmountStr.replace(/,/g, '') || '0', 10) || minBet;
        const perSeatBet = Math.min(userAllowance, Math.max(minBet, desiredBet));
        if (perSeatBet > 0) {
          await placeBets(table.id, myNotReady, perSeatBet, {
            pair: 0,
            twentyOnePlusThree: 0,
          }).catch(() => {});
        }
      }
      const latestAfterBet = useGameStore.getState().tables[table.id];
      if (
        latestAfterBet?.status === 'waiting' &&
        (latestAfterBet.houseId === 'system' || latestAfterBet.houseId === currentUser.id)
      ) {
        await startGame(table.id);
      }
    },
  });

  if (!table || !currentUser) {
    return (
      <div className="w-full flex-1 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-emerald-400" />
      </div>
    );
  }

  const {
    activeSeatIndex,
    isMyTurn,
    canDouble,
    canSplit,
    canBuyInsurance,
    isPlayerDealt,
  } = getTableTurnCapabilities(table, currentUser, myUserBal, lifecycle.mySeats, true);

  const toggleSeatSelection = async (seatIndex: number) => {
    if (
      !canSubmitRoomAction(useGameStore.getState()) ||
      seatActionInFlightRef.current ||
      isPlacingBetRef.current ||
      isDealing ||
      pendingSeatIndex !== null
    ) {
      return;
    }
    if (table.status !== 'waiting') {
      uiStore.setConfirmAction({
        title: table.status === 'playing' ? 'Round in Progress' : 'Table Unavailable',
        message:
          table.status === 'playing'
            ? 'A hand is currently being played. Please wait for this round to finish.'
            : `Cannot join seats while table is ${table.status}.`,
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }
    if (lifecycle.mySeats.length > 0) return;

    const seat = table.seats[seatIndex];
    if (!seat || seat.isReady || seat.userId !== null) return;

    const clickPan = table.seats.length > 1 ? (seatIndex / (table.seats.length - 1)) * 2 - 1 : 0;
    soundManager.playClick(clickPan);

    const userBal = table.userBalances?.[currentUser.id]?.balance || 0;
    if (userBal > 0) {
      seatActionInFlightRef.current = true;
      setPendingSeatIndex(seatIndex);
      try {
        const res = await joinTable(table.id, seatIndex);
        if (res && !res.ok && res.code !== 'ROOM_REPLACED') {
          uiStore.setConfirmAction({
            title: res.code === 'WALLET_SYNC_PENDING' ? 'Syncing Wallet' : 'Cannot Join Seat',
            message: res.error || 'Unable to join tournament seat.',
            confirmText: 'OK',
            onConfirm: () => {},
          });
        }
      } finally {
        seatActionInFlightRef.current = false;
        setPendingSeatIndex(null);
      }
      return;
    }

    const ticketPriceCoins = table.settings.tournament?.ticketPrice || 100;
    const lockedAllowance = table.settings.tournament?.startingChips || 5000;
    const canAffordTicket = (currentUser.balance || 0) >= ticketPriceCoins;
    uiStore.setConfirmAction({
      title: 'Purchase Tournament Ticket',
      message: (
        <div className="space-y-3">
          <p>
            Purchase a tournament ticket for{' '}
            <span className="font-bold text-yellow-400">
              {ticketPriceCoins.toLocaleString()} Game Coins
            </span>{' '}
            from your wallet (
            <span className="font-mono text-white">
              {currentUser.balance.toLocaleString()} Game Coins
            </span>{' '}
            available)?
          </p>
          <div className="bg-emerald-500/10 border border-emerald-500/30 p-2.5 rounded text-xs text-emerald-300">
            Every player receives an equal locked{' '}
            <span className="font-bold text-white">
              {lockedAllowance.toLocaleString()} Tournament Allowance
            </span>{' '}
            for fair competition.
          </div>
          {!canAffordTicket && (
            <div className="bg-red-500/15 border border-red-500/40 p-2 rounded text-xs text-red-300">
              Insufficient Game Coins ({currentUser.balance} Game Coins &lt; {ticketPriceCoins} Game
              Coins ticket price). Click below to claim your +1,000 Daily Free Coins (1x/day), or
              buy a Coins pack from the Coins menu above.
            </div>
          )}
          <div className="bg-yellow-500/10 border border-yellow-500/30 p-2 rounded text-xs text-yellow-300">
            <div className="font-bold mb-1">Winning Rules:</div>
            <div>
              {table.settings.tournament?.isSurvivorCap
                ? `• Knockout: Ends when ${table.settings.tournament.targetSurvivors || 1} survivor(s) remain.`
                : ''}
            </div>
            <div>
              {table.settings.tournament?.isHardCapRounds
                ? `• Round Cap: Max ${table.settings.tournament.maxRounds || 20} rounds.`
                : ''}
            </div>
            <div>
              • Payout:{' '}
              {table.settings.tournament?.prizeDistribution === 'splitByChips'
                ? 'Proportional to Remaining Allowance'
                : 'Rank Survivor Paytable'}{' '}
              (Paid in Game Coins)
            </div>
          </div>
          <div className="bg-white/5 border border-white/10 p-2 rounded text-xs text-white/60">
            Note: Once seated, you cannot leave your seat, and every player must place a bet each
            round (no skipping).
          </div>
        </div>
      ),
      confirmText: !canAffordTicket ? 'Claim Daily +1,000 & Buy Ticket' : 'Buy Ticket & Sit',
      onConfirm: async () => {
        seatActionInFlightRef.current = true;
        setPendingSeatIndex(seatIndex);
        try {
          if (!canAffordTicket) {
            const refillRes = await refillGameCoins(table.id);
            if (refillRes && !refillRes.ok) {
              uiStore.setConfirmAction({
                title:
                  refillRes.code === 'WALLET_SYNC_PENDING'
                    ? 'Syncing Wallet'
                    : 'Daily Free Coins Unavailable',
                message:
                  refillRes.error ||
                  "Today's free 1,000 Coins have already been claimed. Open the Coins menu above to purchase a Coins pack.",
                confirmText: 'OK',
                onConfirm: () => {},
              });
              return;
            }
          }
          const joinRes = await joinTable(table.id, seatIndex);
          if (joinRes && !joinRes.ok) {
            uiStore.setConfirmAction({
              title:
                joinRes.code === 'WALLET_SYNC_PENDING'
                  ? 'Syncing Wallet'
                  : 'Ticket Purchase Failed',
              message: joinRes.error || 'Insufficient Game Coins to purchase tournament ticket.',
              confirmText: 'OK',
              onConfirm: () => {},
            });
          }
        } catch (err: any) {
          uiStore.setConfirmAction({
            title: 'Ticket Purchase Failed',
            message: err?.message || 'Insufficient Game Coins to purchase tournament ticket.',
            confirmText: 'OK',
            onConfirm: () => {},
          });
        } finally {
          seatActionInFlightRef.current = false;
          setPendingSeatIndex(null);
        }
      },
    });
  };

  const handleStartGame = async () => {
    if (!canSubmitRoomAction(useGameStore.getState())) return;
    if (isPlacingBetRef.current || isDealing || seatActionInFlightRef.current) return;
    if (lifecycle.mySeats.length === 0) {
      soundManager.playChip();
      uiStore.setRecentWinAmount(null);
      uiStore.setShakeSeats(true);
      setTimeout(() => uiStore.setShakeSeats(false), 500);
      return;
    }
    const myUnreadySeats = lifecycle.mySeats.filter((sIdx) => !table.seats[sIdx]?.isReady);
    if (myUnreadySeats.length === 0) {
      return;
    }
    soundManager.playChip();
    uiStore.setRecentWinAmount(null);
    const { amount, pairAmt, plus3Amt } = parseTableBetInputs(
      betAmountStr,
      pairBetStr,
      plus3BetStr,
      sideBetsEnabled
    );

    const minBet = table.settings.tournament?.minBetChips || table.settings.minBet;
    const effectiveMinBet = Math.min(minBet, myUserBal);
    const totalBet = (amount + pairAmt + plus3Amt) * myUnreadySeats.length;
    const canAfford = myUserBal >= totalBet;

    if (amount >= effectiveMinBet && amount > 0 && canAfford) {
      await executePlaceBetsAction({
        tableId: table.id,
        mySeats: myUnreadySeats,
        amount,
        pairAmt,
        plus3Amt,
        isPlacingBetRef,
        setIsDealing,
        placeBets,
        getLatestTable: () => useGameStore.getState().tables[table.id],
        onError: (message) =>
          uiStore.setConfirmAction({
            title: 'Cannot Place Bet',
            message,
            confirmText: 'OK',
            onConfirm: () => {},
          }),
      });
    } else {
      uiStore.setConfirmAction({
        title: 'Invalid Bet',
        message: `Minimum bet is ${effectiveMinBet} (Total required: ${totalBet}, Locked Allowance: ${myUserBal}). Skipping rounds is not allowed in tournaments.`,
        confirmText: 'OK',
        onConfirm: () => {},
      });
    }
  };

  return (
    <div className="w-full h-full flex flex-col items-center relative overflow-hidden font-sans select-none">
      <div className="absolute inset-0 z-0 bg-gradient-to-b from-[#0f2146] via-[#153459] to-[#0a1b30] shadow-[inset_0_0_100px_rgba(0,0,0,0.8)]">
        <div className="absolute inset-0 opacity-20 bg-[radial-gradient(#ffffff_1px,transparent_1px)] [background-size:20px_20px] mix-blend-overlay" />
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              'radial-gradient(ellipse at 50% 50%, transparent 50%, rgba(0,0,0,0.5) 100%)',
          }}
        />
      </div>

      <WinAnimation />
      {showRules && (
        <RulesModal
          onClose={() => uiStore.setShowRules(false)}
          winningRule={table.settings.winningRule}
          settings={table.settings}
        />
      )}
      <TournamentHistoryModal
        isOpen={showTournamentHistory}
        onClose={() => uiStore.setShowTournamentHistory(false)}
        table={table}
      />
      {confirmAction && (
        <ConfirmModal action={confirmAction} onClose={() => uiStore.setConfirmAction(null)} />
      )}

      <TableChromeAndHeader
        table={table}
        currentUser={currentUser}
        gameRecords={gameRecords}
        isTournament={true}
        myUserBal={myUserBal}
        mySeatsLength={lifecycle.mySeats.length}
        myTotalBet={lifecycle.myTotalBet}
        recentWinAmount={recentWinAmount}
        isPlayerDealt={isPlayerDealt}
        hasHostedTables={hasHostedTables}
        hasLowLiquidityAlert={hasLowLiquidityAlert}
        isTablePlayersOpen={isTablePlayersOpen}
        onSetTablePlayersOpen={uiStore.setIsTablePlayersOpen}
        onSetStatsOpen={setIsStatsOpen}
        onToggleHistory={() => uiStore.setShowHistory(!showHistory)}
        onToggleSidebar={onToggleSidebar}
        onNavigateLobby={() => onNavigate('lobby')}
        onHostManageClick={() => onNavigate(hasHostedTables ? 'manage_tables' : 'host_table')}
        onOpenTournamentHistory={() => uiStore.setShowTournamentHistory(true)}
      />

      <TableHistoryModal
        showHistory={showHistory}
        onCloseHistory={() => uiStore.setShowHistory(false)}
        gameRecords={gameRecords}
        currentUser={currentUser}
        showBonusBadge={false}
        showDealerScore={false}
      />

      <TablePlayStage
        table={table}
        currentUser={currentUser}
        isTournament={true}
        lifecycle={lifecycle}
        activeSeatIndex={activeSeatIndex}
        isMyTurn={isMyTurn}
        canBuyInsurance={canBuyInsurance}
        canSplit={canSplit}
        canDouble={canDouble}
        pendingSeatIndex={pendingSeatIndex}
        isDealing={isDealing}
        disconnectedPlayerIds={disconnectedPlayerIds}
        isSidebarOpen={isSidebarOpen}
        isStatsOpen={isStatsOpen}
        onSeatClick={toggleSeatSelection}
        onDeal={handleStartGame}
      />
    </div>
  );
}
