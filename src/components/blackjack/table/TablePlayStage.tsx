import React from 'react';
import type { Table, User } from '@/store/gameStore';
import {
  useUIStore,
  selectActionCountdown,
  selectAutoDeal,
  selectBetAmountStr,
  selectConfirmAction,
  selectDealCountdown,
  selectIsCommentsOpen,
  selectIsTablePlayersOpen,
  selectPairBetStr,
  selectPlus3BetStr,
  selectRecentWinAmount,
  selectShakeSeats,
  selectShowDiscardStats,
  selectShowHistory,
  selectShowRules,
  selectShowTournamentHistory,
  selectSideBetsEnabled,
} from '@/store/uiStore';
import { calculateBaseRTP } from '@/config/gameRules';
import { DealControlHUD } from '@/components/blackjack/DealControlHUD';
import { ActiveTurnHUD } from '@/components/blackjack/ActiveTurnHUD';
import { TableCenterFeltAndShoe } from '@/components/blackjack/table/TableCenterFeltAndShoe';
import { TableSeatsViewport } from '@/components/blackjack/table/TableSeatsViewport';
import type { BlackjackTableLifecycleResult } from '@/hooks/useBlackjackTableLifecycle';

export interface TablePlayStageProps {
  table: Table;
  currentUser: User;
  isTournament: boolean;
  lifecycle: BlackjackTableLifecycleResult;
  activeSeatIndex: number;
  isMyTurn: boolean;
  canBuyInsurance: boolean;
  canSplit: boolean;
  canDouble: boolean;
  pendingSeatIndex: number | null;
  isDealing: boolean;
  disconnectedPlayerIds: string[];
  isSidebarOpen?: boolean;
  isStatsOpen: boolean;
  onSeatClick: (seatIndex: number) => void;
  onDeal: () => void;
}

const HUD_POSITION_CLASS =
  'absolute bottom-7 sm:bottom-2 [@media(max-height:740px)]:bottom-6 sm:[@media(max-height:740px)]:bottom-1.5 [@media(max-height:520px)_and_(orientation:landscape)]:!bottom-0.5 [@media(max-height:520px)_and_(orientation:landscape)]:scale-[0.78] [@media(max-height:520px)_and_(orientation:landscape)]:origin-bottom w-full flex flex-col items-center z-[80] px-2 sm:px-4 pointer-events-none';

export function TablePlayStage({
  table,
  currentUser,
  isTournament,
  lifecycle,
  activeSeatIndex,
  isMyTurn,
  canBuyInsurance,
  canSplit,
  canDouble,
  pendingSeatIndex,
  isDealing,
  disconnectedPlayerIds,
  isSidebarOpen,
  isStatsOpen,
  onSeatClick,
  onDeal,
}: TablePlayStageProps) {
  const uiStore = useUIStore();
  const betAmountStr = useUIStore(selectBetAmountStr);
  const sideBetsEnabled = useUIStore(selectSideBetsEnabled);
  const autoDeal = useUIStore(selectAutoDeal);
  const pairBetStr = useUIStore(selectPairBetStr);
  const plus3BetStr = useUIStore(selectPlus3BetStr);
  const showHistory = useUIStore(selectShowHistory);
  const showTournamentHistory = useUIStore(selectShowTournamentHistory);
  const showRules = useUIStore(selectShowRules);
  const shakeSeats = useUIStore(selectShakeSeats);
  const showDiscardStats = useUIStore(selectShowDiscardStats);
  const isCommentsOpen = useUIStore(selectIsCommentsOpen);
  const isTablePlayersOpen = useUIStore(selectIsTablePlayersOpen);
  const confirmAction = useUIStore(selectConfirmAction);
  const actionCountdown = useUIStore(selectActionCountdown);
  const dealCountdown = useUIStore(selectDealCountdown);
  const recentWinAmount = useUIStore(selectRecentWinAmount);

  const isMyWaitingNextRound =
    !isTournament &&
    table.status === 'playing' &&
    lifecycle.mySeats.length > 0 &&
    lifecycle.mySeats.every((idx) => !table.seats[idx]?.hand);

  const isMidRoundCanSitPrompt =
    !isTournament &&
    table.status === 'playing' &&
    lifecycle.mySeats.length === 0 &&
    table.seats.some((s) => s.userId === null && !s.isSplitHand);

  const shouldShowDealHud =
    table.status === 'waiting' &&
    !lifecycle.isRoundSettlingRevealPending &&
    !lifecycle.effectiveIsShuffling &&
    !showRules &&
    !showHistory &&
    (!isTournament || !showTournamentHistory) &&
    !isCommentsOpen &&
    !confirmAction &&
    !isSidebarOpen &&
    !isTablePlayersOpen &&
    !isStatsOpen &&
    table.seats.some((s) => s.userId === currentUser.id || s.userId === null);

  return (
    <div className="flex-1 w-full max-w-[1200px] flex flex-col items-center justify-between pb-0 pt-0 mt-0 ml-0 relative min-h-0 overflow-hidden origin-center">
      <TableCenterFeltAndShoe
        table={table}
        currentUser={currentUser}
        isTournament={isTournament}
        effectiveIsShuffling={lifecycle.effectiveIsShuffling}
        shouldHoldDealtCards={lifecycle.shouldHoldDealtCards}
        isRoundSettlingRevealPending={lifecycle.isRoundSettlingRevealPending}
        isInitialDealSettlementReveal={lifecycle.isInitialDealSettlementReveal}
        isShowingSettledResult={lifecycle.isShowingSettledResult}
        dealerDealEpoch={lifecycle.dealerDealEpoch}
        displayDealerHand={lifecycle.displayDealerHand}
        isResolving={lifecycle.isResolvingRef.current}
        activeDealtCount={lifecycle.activeDealtCount}
        recentWinAmount={recentWinAmount}
        dealCountdown={dealCountdown}
        showDiscardStats={showDiscardStats}
        onToggleDiscardStats={() => uiStore.setShowDiscardStats(!showDiscardStats)}
      />

      <TableSeatsViewport
        table={table}
        currentUser={currentUser}
        isTournament={isTournament}
        mySeats={lifecycle.mySeats}
        sideBetsEnabled={sideBetsEnabled}
        shouldHoldDealtCards={lifecycle.shouldHoldDealtCards}
        isRoundSettlingRevealPending={lifecycle.isRoundSettlingRevealPending}
        isInitialDealSettlementReveal={lifecycle.isInitialDealSettlementReveal}
        isShowingSettledResult={lifecycle.isShowingSettledResult}
        isResolving={lifecycle.isResolvingRef.current}
        recentWinAmount={recentWinAmount}
        activeDealtSeatOrder={lifecycle.activeDealtSeatOrder}
        activeDealtCount={lifecycle.activeDealtCount}
        isSeatDealRevealed={lifecycle.isSeatDealRevealed}
        dealCountdown={dealCountdown}
        actionCountdown={actionCountdown}
        shakeSeats={shakeSeats}
        pendingSeatIndex={pendingSeatIndex}
        isDealing={isDealing}
        disconnectedPlayerIds={disconnectedPlayerIds}
        previewBetAmount={Math.max(0, Number(betAmountStr) || 0)}
        seatsContainerRef={lifecycle.seatsContainerRef}
        onScrollSeats={lifecycle.scrollSeats}
        onSeatClick={onSeatClick}
      />

      {shouldShowDealHud && (
        <DealControlHUD
          table={table}
          mySeats={lifecycle.mySeats}
          betAmountStr={betAmountStr}
          onBetChange={lifecycle.handleBetChange}
          onBetBlur={lifecycle.handleBetBlur}
          onMinus={lifecycle.handleMinus}
          onPlus={lifecycle.handlePlus}
          sideBetsEnabled={sideBetsEnabled}
          pairBetStr={pairBetStr}
          onPairChange={lifecycle.pairHandlers.onChange}
          onPairBlur={lifecycle.pairHandlers.onBlur}
          onPairMinus={lifecycle.pairHandlers.onMinus}
          onPairPlus={lifecycle.pairHandlers.onPlus}
          plus3BetStr={plus3BetStr}
          onPlus3Change={lifecycle.plus3Handlers.onChange}
          onPlus3Blur={lifecycle.plus3Handlers.onBlur}
          onPlus3Minus={lifecycle.plus3Handlers.onMinus}
          onPlus3Plus={lifecycle.plus3Handlers.onPlus}
          onDeal={onDeal}
          isDealing={isDealing}
          dealCountdown={dealCountdown}
          isTournament={isTournament}
          onSideBetsToggle={() => uiStore.setSideBetsEnabled(!sideBetsEnabled)}
          {...(!isTournament
            ? {
                autoDeal,
                onAutoDealToggle: () => uiStore.setAutoDeal(!autoDeal),
              }
            : {})}
          className={HUD_POSITION_CLASS}
        />
      )}

      {table.status === 'playing' &&
        isMyTurn &&
        !lifecycle.effectiveIsShuffling &&
        lifecycle.isActiveTurnDealRevealed &&
        !isSidebarOpen &&
        !isTablePlayersOpen &&
        !isStatsOpen && (
          <div className={HUD_POSITION_CLASS}>
            <ActiveTurnHUD
              tableId={table.id}
              activeSeatIndex={activeSeatIndex}
              canBuyInsurance={canBuyInsurance}
              canSplit={canSplit}
              canDouble={canDouble}
            />
          </div>
        )}

      {isMyWaitingNextRound &&
        !confirmAction &&
        !isSidebarOpen &&
        !isTablePlayersOpen &&
        !isStatsOpen && (
          <div className={HUD_POSITION_CLASS}>
            <div className="pointer-events-auto flex items-center gap-2.5 px-4 sm:px-5 py-2 sm:py-2.5 rounded-full bg-gradient-to-b from-[#16291e]/95 to-[#0d1c13]/95 border border-[#d4af37]/65 shadow-[0_8px_24px_rgba(0,0,0,0.65),inset_0_1px_1px_rgba(255,255,255,0.12)] backdrop-blur-md">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.85)] shrink-0" />
              <span className="text-[#f5e1a4] text-xs sm:text-sm font-bold tracking-wide whitespace-nowrap">
                Waiting for next round
              </span>
              <span className="hidden sm:inline text-white/55 text-xs whitespace-nowrap">
                · You&apos;ll join betting when this hand ends
              </span>
            </div>
          </div>
        )}

      {isMidRoundCanSitPrompt &&
        !confirmAction &&
        !isSidebarOpen &&
        !isTablePlayersOpen &&
        !isStatsOpen && (
          <div className={HUD_POSITION_CLASS}>
            <div className="pointer-events-none flex items-center gap-2 px-4 py-1.5 sm:py-2 rounded-full bg-black/65 border border-white/15 shadow-[0_6px_18px_rgba(0,0,0,0.55)] backdrop-blur-md">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
              <span className="text-white/85 text-[11px] sm:text-xs font-semibold tracking-wide whitespace-nowrap">
                Round in progress · Tap an open seat to join next round
              </span>
            </div>
          </div>
        )}

      <button
        type="button"
        onClick={() => uiStore.setShowRules(true)}
        title={isTournament ? 'View Payout Rate, Prizes & Table Rules' : 'View Payout Rate & Table Rules'}
        className="absolute bottom-1.5 right-2.5 sm:bottom-3 sm:right-4 z-[85] pointer-events-auto flex items-center gap-1.5 px-2 sm:px-2.5 py-0.5 sm:py-1 rounded-lg bg-black/55 hover:bg-black/80 border border-[#ffc53d]/35 hover:border-[#ffc53d] text-[#ffc53d] hover:text-white text-[9px] sm:text-[11px] font-bold tracking-wider uppercase backdrop-blur-md shadow-[0_2px_10px_rgba(0,0,0,0.6)] transition-all cursor-pointer"
      >
        <span className="drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]">
          RTP {calculateBaseRTP(table.settings.winningRule)}
          {isTournament ? ' · Rules' : ''}
        </span>
      </button>
    </div>
  );
}
