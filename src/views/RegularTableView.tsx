import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { canSubmitRoomAction, useGameStore, isPrivateSessionRegularTable } from '@/store/gameStore';
import {
  useUIStore,
  selectAutoDeal,
  selectBetAmountStr,
  selectConfirmAction,
  selectIsTablePlayersOpen,
  selectPairBetStr,
  selectPlayMode,
  selectPlus3BetStr,
  selectRecentWinAmount,
  selectShowHistory,
  selectShowRules,
  selectSideBetsEnabled,
} from '@/store/uiStore';
import { soundManager } from '@/lib/sounds';
import { RulesModal } from './RulesModal';
import { PrivateBuyInModal, PrivateHostBankrollModal } from '@/components/blackjack/PrivateTableFinanceModals';
import { WinAnimation } from '@/components/blackjack/WinAnimation';
import { ConfirmModal } from '@/components/blackjack/ConfirmModal';
import { TableChromeAndHeader } from '@/components/blackjack/table/TableChromeAndHeader';
import { TableHistoryModal } from '@/components/blackjack/table/TableHistoryModal';
import { TablePlayStage } from '@/components/blackjack/table/TablePlayStage';
import {
  confirmOrNavigateHostManage,
  executePlaceBetsAction,
  getHostedTablesSummary,
  getTableTurnCapabilities,
  parseTableBetInputs,
  showInsufficientCoinsDialog,
} from '@/components/blackjack/table/tableTurnHelpers';
import { useBlackjackTableLifecycle } from '@/hooks/useBlackjackTableLifecycle';
import { useAutoDealEffect } from '@/hooks/useAutoDealEffect';

export function RegularTableView({
  onNavigate,
  onToggleSidebar,
  isSidebarOpen,
}: {
  onNavigate: (view: 'lobby' | 'create' | 'table' | 'host_table' | 'manage_tables') => boolean | void;
  onToggleSidebar?: () => void;
  isSidebarOpen?: boolean;
}) {
  const {
    tables, activeTableId, currentUser, disconnectedPlayerIds, leaveTable, joinTable,
    buyInTableChips, depositLiquidity, withdrawLiquidity, closeTable, placeBets,
    startGame, gameRecords: allGameRecords, unlockTableBalance, refillGameCoins, roomEpoch,
  } = useGameStore();

  const [buyInModalState, setBuyInModalState] = useState<{ mode: 'sit' | 'topup'; seatIndex?: number } | null>(null);
  const [showHostBankrollModal, setShowHostBankrollModal] = useState(false);
  const [isStatsOpen, setIsStatsOpen] = useState(false);
  const [pendingSeatIndex, setPendingSeatIndex] = useState<number | null>(null);
  const [isDealing, setIsDealing] = useState(false);
  const isPlacingBetRef = useRef(false);
  const seatActionInFlightRef = useRef(false);

  const uiStore = useUIStore();
  const betAmountStr = useUIStore(selectBetAmountStr);
  const sideBetsEnabled = useUIStore(selectSideBetsEnabled);
  const autoDeal = useUIStore(selectAutoDeal);
  const pairBetStr = useUIStore(selectPairBetStr);
  const plus3BetStr = useUIStore(selectPlus3BetStr);
  const showHistory = useUIStore(selectShowHistory);
  const showRules = useUIStore(selectShowRules);
  const isTablePlayersOpen = useUIStore(selectIsTablePlayersOpen);
  const confirmAction = useUIStore(selectConfirmAction);
  const recentWinAmount = useUIStore(selectRecentWinAmount);
  const playMode = useUIStore(selectPlayMode);

  const table = tables[activeTableId || ''];
  const { hasHostedTables, hasLowLiquidityAlert } = useMemo(
    () => getHostedTablesSummary(tables, currentUser?.id),
    [tables, currentUser?.id]
  );

  const seatedCurrency = table?.userBalances?.[currentUser?.id || '']?.currency;
  useEffect(() => {
    if (seatedCurrency && seatedCurrency !== playMode) {
      uiStore.setPlayMode(seatedCurrency as 'Gcoin' | 'Bonus');
    }
  }, [seatedCurrency, playMode]);

  useEffect(() => {
    setPendingSeatIndex(null);
    setIsDealing(false);
    setBuyInModalState(null);
    setShowHostBankrollModal(false);
    isPlacingBetRef.current = false;
    seatActionInFlightRef.current = false;
  }, [roomEpoch]);

  const activeCurrency = table?.houseId !== 'system' ? 'Gcoin' : seatedCurrency || playMode;
  const gameRecords = useMemo(() => {
    if (!table) return [];
    return allGameRecords.filter(
      (r) => r.tableId === table.id && (r.currency || 'Gcoin') === activeCurrency
    );
  }, [allGameRecords, table?.id, activeCurrency]);

  const isPrivateSession = isPrivateSessionRegularTable(table);
  const myUserBal = table && currentUser
    ? isPrivateSession
      ? table.userBalances?.[currentUser.id]?.balance ?? 0
      : table.userBalances?.[currentUser.id]?.balance ?? currentUser.balance
    : 0;

  const lifecycle = useBlackjackTableLifecycle({
    table,
    currentUser,
    isTournament: false,
    isPrivateSession,
    myUserBal,
    isDealing,
    isPlacingBetRef,
    seatActionInFlightRef,
    onDealCountdownZero: async (mySeats) => {
      if (!table || !canSubmitRoomAction(useGameStore.getState())) return;
      const latestBeforeLeave = useGameStore.getState().tables[table.id];
      if (!latestBeforeLeave || latestBeforeLeave.status !== 'waiting' || isPlacingBetRef.current) {
        return;
      }
      const myNotReady = mySeats.filter((sIdx) => !latestBeforeLeave.seats[sIdx]?.isReady);
      if (myNotReady.length > 0 && !isPlacingBetRef.current) {
        const leaveRes = await leaveTable(table.id, myNotReady, true);
        if (!leaveRes.ok) {
          uiStore.setDealCountdown(2);
          return;
        }
      }
      const latestAfterLeave = useGameStore.getState().tables[table.id];
      if (!latestAfterLeave || latestAfterLeave.status !== 'waiting') return;
      const hasOtherReady = latestAfterLeave.seats.some(
        (s, idx) => s.userId !== null && s.isReady && !myNotReady.includes(idx)
      );
      if (
        hasOtherReady &&
        (latestAfterLeave.houseId === 'system' || latestAfterLeave.houseId === currentUser?.id)
      ) {
        const startRes = await startGame(table.id);
        if (!startRes.ok && useGameStore.getState().tables[table.id]?.status === 'waiting') {
          uiStore.setDealCountdown(2);
        }
      } else if (!hasOtherReady) {
        uiStore.setDealCountdown(null);
      }
    },
  });

  const isRoomReady = useGameStore(canSubmitRoomAction);

  const handleStartGame = async (fromAutoDeal = false) => {
    if (!table || !currentUser || !canSubmitRoomAction(useGameStore.getState())) return;
    if (isPlacingBetRef.current || isDealing || seatActionInFlightRef.current) return;
    if (lifecycle.mySeats.length === 0) {
      if (fromAutoDeal) return;
      soundManager.playChip();
      uiStore.setRecentWinAmount(null);
      uiStore.setShakeSeats(true);
      setTimeout(() => uiStore.setShakeSeats(false), 500);
      return;
    }
    const myUnreadySeats = lifecycle.mySeats.filter((sIdx) => !table.seats[sIdx]?.isReady);
    if (myUnreadySeats.length === 0) return;
    soundManager.playChip();
    uiStore.setRecentWinAmount(null);
    const { amount, pairAmt, plus3Amt } = parseTableBetInputs(
      betAmountStr,
      pairBetStr,
      plus3BetStr,
      sideBetsEnabled
    );

    const totalBet = (amount + pairAmt + plus3Amt) * myUnreadySeats.length;
    const canAfford = myUserBal >= totalBet;

    if (amount >= table.settings.minBet && amount <= table.settings.maxBet && canAfford) {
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
        onError: (message) => {
          if (fromAutoDeal) uiStore.setAutoDeal(false);
          uiStore.setConfirmAction({
            title: 'Cannot Place Bet',
            message,
            confirmText: 'OK',
            onConfirm: () => {},
          });
        },
      });
    } else {
      if (fromAutoDeal) uiStore.setAutoDeal(false);
      if (!canAfford && isPrivateSession) {
        setBuyInModalState({ mode: 'topup' });
      } else {
        showInsufficientCoinsDialog({
          tableId: table.id,
          minBet: table.settings.minBet,
          myUserBal,
          totalBet,
          refillGameCoins,
          setConfirmAction: uiStore.setConfirmAction,
        });
      }
    }
  };

  const myUnreadySeatsKey = table
    ? lifecycle.mySeats.filter((sIdx) => !table.seats[sIdx]?.isReady).join(',')
    : '';

  useAutoDealEffect({
    autoDeal,
    isRoomReady,
    effectiveIsShuffling: lifecycle.effectiveIsShuffling,
    isRoundSettlingRevealPending: lifecycle.isRoundSettlingRevealPending,
    isResolvingRef: lifecycle.isResolvingRef,
    tableId: table?.id,
    tableStatus: table?.status,
    roundsPlayed: table?.roundsPlayed,
    mySeatsKey: lifecycle.mySeatsKey,
    myUnreadySeatsKey,
    recentWinAmount,
    isDealing,
    hasConfirmModal: confirmAction !== null,
    isPlacingBetRef,
    seatActionInFlightRef,
    myUserBal,
    betAmountStr,
    sideBetsEnabled,
    pairBetStr,
    plus3BetStr,
    onTriggerAutoDeal: () => handleStartGame(true),
  });

  if (!table || !currentUser) {
    return (
      <div className="w-full flex-1 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-emerald-400" />
      </div>
    );
  }

  const isHostOfThisTable = table.houseId === currentUser.id;
  const mySessionBuyIn = isPrivateSession ? table.buyInsByPlayer?.[currentUser.id] || 0 : 0;
  const hasActiveTableStack = isPrivateSession
    ? Boolean(table.userBalances?.[currentUser.id]) || mySessionBuyIn > 0
    : true;
  const mySessionNet = myUserBal - mySessionBuyIn;
  const {
    activeSeatIndex,
    isMyTurn,
    canDouble,
    canSplit,
    canBuyInsurance,
    isPlayerDealt,
  } = getTableTurnCapabilities(table, currentUser, myUserBal, lifecycle.mySeats, false);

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
    if (table.status !== 'waiting' && table.status !== 'playing') {
      uiStore.setConfirmAction({
        title: 'Table Unavailable',
        message: `Cannot change seats while table is ${table.status}.`,
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }
    const seat = table.seats[seatIndex];
    if (!seat || seat.isReady || seat.isSplitHand) return;
    if (seat.userId !== null && seat.userId !== currentUser.id) return;
    if (table.status === 'playing' && seat.userId === currentUser.id && seat.hand) {
      uiStore.setConfirmAction({
        title: 'Round in Progress',
        message: 'Your hand is currently in play. Please wait for this round to finish before leaving your seat.',
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }
    if (seat.userId === null && lifecycle.mySeats.length >= 1) {
      uiStore.setConfirmAction({
        title: 'Seat Limit Reached',
        message:
          'Each player can occupy at most 1 seat per table (your Agent may occupy 1 additional seat). Click your current seat to stand up first if you wish to switch seats.',
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }
    if (isPrivateSession && seat.userId === null && myUserBal <= 0) {
      const clickPan = table.seats.length > 1 ? (seatIndex / (table.seats.length - 1)) * 2 - 1 : 0;
      soundManager.playClick(clickPan);
      setBuyInModalState({ mode: 'sit', seatIndex });
      return;
    }

    seatActionInFlightRef.current = true;
    setPendingSeatIndex(seatIndex);
    const clickPan = table.seats.length > 1 ? (seatIndex / (table.seats.length - 1)) * 2 - 1 : 0;
    soundManager.playClick(clickPan);
    try {
      const res =
        seat.userId === null
          ? await joinTable(table.id, seatIndex, 'Gcoin')
          : await leaveTable(table.id, seatIndex);
      if (res && !res.ok && res.code !== 'ROOM_REPLACED') {
        uiStore.setConfirmAction({
          title:
            res.code === 'WALLET_SYNC_PENDING'
              ? 'Syncing Wallet'
              : seat.userId === null
              ? 'Cannot Join Seat'
              : 'Cannot Leave Seat',
          message: res.error || 'Unable to update seat right now. Please try again.',
          confirmText: 'OK',
          onConfirm: () => {},
        });
      }
    } finally {
      seatActionInFlightRef.current = false;
      setPendingSeatIndex(null);
    }
  };

  const handleHostManageClick = () =>
    confirmOrNavigateHostManage({
      table,
      currentUserId: currentUser.id,
      isPrivateSession,
      hasHostedTables,
      onNavigate,
      leaveTable,
      unlockTableBalance,
      setConfirmAction: uiStore.setConfirmAction,
    });

  return (
    <div className="w-full h-full flex flex-col items-center relative overflow-hidden font-sans select-none">
      <div className="absolute inset-0 z-0 bg-gradient-to-b from-[#134226] via-[#1a5b33] to-[#0f341d] shadow-[inset_0_0_100px_rgba(0,0,0,0.8)]">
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
      {confirmAction && (
        <ConfirmModal action={confirmAction} onClose={() => uiStore.setConfirmAction(null)} />
      )}

      <TableChromeAndHeader
        table={table}
        currentUser={currentUser}
        gameRecords={gameRecords}
        isTournament={false}
        isPrivateSession={isPrivateSession}
        isHostOfThisTable={isHostOfThisTable}
        hasActiveTableStack={hasActiveTableStack}
        myUserBal={myUserBal}
        mySessionBuyIn={mySessionBuyIn}
        mySessionNet={mySessionNet}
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
        onHostManageClick={handleHostManageClick}
        onPrivateTopUp={
          isPrivateSession && hasActiveTableStack && table.status === 'waiting'
            ? () => setBuyInModalState({ mode: 'topup' })
            : undefined
        }
        onOpenHostBankroll={() => setShowHostBankrollModal(true)}
      />

      {isPrivateSession && table.status === 'paused' && (
        <div className="w-full max-w-[780px] mx-auto px-3 pt-1.5 z-40">
          <div className="rounded-xl bg-amber-500/15 border border-amber-400/40 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200 backdrop-blur-md">
            <span>
              {isHostOfThisTable
                ? 'House bankroll is depleted. Deposit bankroll from your wallet to resume play, or close & settle the table.'
                : 'Table is paused while the host tops up the house bankroll.'}
            </span>
            {isHostOfThisTable && (
              <button
                type="button"
                onClick={() => setShowHostBankrollModal(true)}
                className="px-3 py-1 rounded-lg bg-[#e5c158] hover:bg-[#f5d97e] text-[#090d0b] font-bold cursor-pointer shrink-0"
              >
                Manage Bankroll
              </button>
            )}
          </div>
        </div>
      )}

      <TableHistoryModal
        showHistory={showHistory}
        onCloseHistory={() => uiStore.setShowHistory(false)}
        gameRecords={gameRecords}
        currentUser={currentUser}
        showBonusBadge={true}
        showDealerScore={true}
      />

      <TablePlayStage
        table={table}
        currentUser={currentUser}
        isTournament={false}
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
        onDeal={() => void handleStartGame(false)}
      />

      {isPrivateSession && buyInModalState && (
        <PrivateBuyInModal
          table={table}
          walletBalance={currentUser.balance}
          currentTableChips={myUserBal}
          mode={buyInModalState.mode}
          onConfirm={async (amount) => {
            if (buyInModalState.mode === 'sit' && buyInModalState.seatIndex !== undefined) {
              return joinTable(table.id, buyInModalState.seatIndex, 'Gcoin', amount);
            }
            return buyInTableChips(table.id, amount);
          }}
          onClose={() => setBuyInModalState(null)}
        />
      )}

      {isPrivateSession && isHostOfThisTable && showHostBankrollModal && (
        <PrivateHostBankrollModal
          table={table}
          walletBalance={currentUser.balance}
          isMidHand={table.status === 'playing'}
          onDeposit={(amount) => depositLiquidity(table.id, amount)}
          onWithdraw={(amount) => withdrawLiquidity(table.id, amount)}
          onCloseTable={async () => {
            await closeTable(table.id);
            onNavigate('lobby');
          }}
          onClose={() => setShowHostBankrollModal(false)}
        />
      )}
    </div>
  );
}
