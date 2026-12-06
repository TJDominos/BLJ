import type { Table, User } from '@/store/gameStore';

export function getHostedTablesSummary(
  tables: Record<string, Table>,
  currentUserId: string | undefined
) {
  const userHostedTables = Object.values(tables).filter((t) => t.houseId === currentUserId);
  const hasHostedTables = userHostedTables.length > 0;
  const hasLowLiquidityAlert = userHostedTables.some((t) => {
    if (t.status === 'closed' || t.settings.mode === 'tournament') return false;
    return t.liquidity < t.settings.maxBet * t.settings.maxSeats * 0.5;
  });
  return { userHostedTables, hasHostedTables, hasLowLiquidityAlert };
}

export function getTableTurnCapabilities(
  table: Table,
  currentUser: User,
  myUserBal: number,
  mySeats: number[],
  isTournament: boolean
) {
  const activeSeatIndex = table.currentTurnIndex;
  const isMyTurn =
    table.status === 'playing' &&
    activeSeatIndex >= 0 &&
    table.seats[activeSeatIndex]?.userId === currentUser.id;
  const activeHand = isMyTurn ? table.seats[activeSeatIndex].hand : null;
  const canDouble = isMyTurn && activeHand?.cards.length === 2 && myUserBal >= (activeHand?.bet || 0);
  const isPlayerDealt =
    table.status === 'playing' &&
    (isTournament
      ? mySeats.some((sIdx) => table.seats[sIdx]?.hand !== null)
      : table.seats.some((s) => s.userId === currentUser.id && s.hand !== null));

  const currentHandsCountForSeat = isMyTurn
    ? (() => {
        const seat = table.seats[activeSeatIndex];
        const origIdx = seat.originalSeatIndex !== undefined ? seat.originalSeatIndex : activeSeatIndex;
        return (
          table.seats.filter((s) => s.originalSeatIndex === origIdx).length +
          (seat.originalSeatIndex === undefined ? 1 : 0)
        );
      })()
    : 0;

  const canSplit =
    canDouble &&
    activeHand?.cards[0].value === activeHand?.cards[1].value &&
    myUserBal >= (activeHand?.bet || 0) &&
    currentHandsCountForSeat < 4;

  const canBuyInsurance =
    isMyTurn &&
    activeHand?.cards.length === 2 &&
    !table.seats[activeSeatIndex]?.isSplitHand &&
    myUserBal >= (activeHand?.bet || 0) / 2 &&
    table.dealerHand?.cards[0]?.value === 'A' &&
    !activeHand?.insuranceBet;

  return {
    activeSeatIndex,
    isMyTurn,
    activeHand,
    canDouble,
    canSplit,
    canBuyInsurance,
    isPlayerDealt,
  };
}

export function parseTableBetInputs(
  betAmountStr: string,
  pairBetStr: string,
  plus3BetStr: string,
  sideBetsEnabled: boolean
) {
  let amount = parseInt(betAmountStr.replace(/,/g, '') || '0', 10);
  if (isNaN(amount)) amount = 0;
  let pairAmt = parseInt(pairBetStr.replace(/,/g, '') || '0', 10);
  if (isNaN(pairAmt) || !sideBetsEnabled) pairAmt = 0;
  let plus3Amt = parseInt(plus3BetStr.replace(/,/g, '') || '0', 10);
  if (isNaN(plus3Amt) || !sideBetsEnabled) plus3Amt = 0;
  return { amount, pairAmt, plus3Amt };
}

export async function executePlaceBetsAction(params: {
  tableId: string;
  mySeats: number[];
  amount: number;
  pairAmt: number;
  plus3Amt: number;
  isPlacingBetRef: { current: boolean };
  setIsDealing: (v: boolean) => void;
  placeBets: (
    tableId: string,
    seatIndices: number[],
    amount: number,
    sideBets: { pair: number; twentyOnePlusThree: number }
  ) => Promise<{ ok: boolean; error?: string } | void>;
  getLatestTable: () => Table | undefined;
  onError: (message: string) => void;
}) {
  const {
    tableId,
    mySeats,
    amount,
    pairAmt,
    plus3Amt,
    isPlacingBetRef,
    setIsDealing,
    placeBets,
    getLatestTable,
    onError,
  } = params;
  if (isPlacingBetRef.current) return;
  try {
    isPlacingBetRef.current = true;
    setIsDealing(true);
    const betRes = await placeBets(tableId, mySeats, amount, {
      pair: pairAmt,
      twentyOnePlusThree: plus3Amt,
    });
    if (betRes && !betRes.ok) {
      const latestTable = getLatestTable();
      const alreadyDealtOrReady =
        latestTable?.status === 'playing' ||
        (mySeats.length > 0 && mySeats.every((sIdx) => Boolean(latestTable?.seats?.[sIdx]?.isReady)));
      if (!alreadyDealtOrReady) {
        onError(betRes.error || 'Unable to place bet right now.');
      }
    }
  } catch (err) {
    console.warn('Could not place bet:', err);
  } finally {
    isPlacingBetRef.current = false;
    setIsDealing(false);
  }
}

export function showInsufficientCoinsDialog(params: {
  tableId: string;
  minBet: number;
  myUserBal: number;
  totalBet: number;
  refillGameCoins: (tableId: string) => Promise<{ ok: boolean; error?: string } | void>;
  setConfirmAction: (action: {
    title: string;
    message: string;
    confirmText?: string;
    onConfirm: () => void | Promise<void>;
  }) => void;
}) {
  const { tableId, minBet, myUserBal, totalBet, refillGameCoins, setConfirmAction } = params;
  if (myUserBal < minBet) {
    setConfirmAction({
      title: 'Insufficient Game Coins',
      message:
        'You do not have enough Game Coins for the minimum bet. Claim your +1,000 Daily Free Coins (1x/day) or buy a Coins pack from the Coins menu above.',
      confirmText: 'Claim Daily +1,000',
      onConfirm: async () => {
        const res = await refillGameCoins(tableId);
        if (res && !res.ok) {
          setConfirmAction({
            title: 'Daily Free Coins Unavailable',
            message:
              res.error ||
              "Today's free 1,000 Coins have already been claimed. Open the Coins menu above to purchase a Coins pack.",
            confirmText: 'OK',
            onConfirm: () => {},
          });
        }
      },
    });
    return;
  }
  setConfirmAction({
    title: 'Insufficient Game Coins',
    message: `Total bet (${totalBet.toLocaleString()}) exceeds your current Game Coins (${myUserBal.toLocaleString()}). Lower your bet or open the Coins menu above to claim Daily Free Coins or buy a Coins pack.`,
    confirmText: 'OK',
    onConfirm: () => {},
  });
}

export function confirmOrNavigateHostManage(params: {
  table: Table;
  currentUserId: string;
  isPrivateSession: boolean;
  hasHostedTables: boolean;
  onNavigate: (view: 'host_table' | 'manage_tables') => boolean | void;
  leaveTable: (tableId: string) => Promise<unknown>;
  unlockTableBalance: (tableId: string) => Promise<unknown>;
  setConfirmAction: (action: {
    title: string;
    message: string;
    confirmText?: string;
    cancelText?: string;
    onConfirm: () => void | Promise<void>;
    onCancel?: () => void;
  }) => void;
}) {
  const {
    table,
    currentUserId,
    isPrivateSession,
    hasHostedTables,
    onNavigate,
    leaveTable,
    unlockTableBalance,
    setConfirmAction,
  } = params;
  const processNavigate = () => {
    const success = onNavigate(hasHostedTables ? 'manage_tables' : 'host_table');
    if (success !== false) {
      void leaveTable(table.id);
    }
  };
  const userBal = table.userBalances?.[currentUserId];
  if (userBal && !isPrivateSession) {
    setConfirmAction({
      title: 'Leave Table',
      message: 'You have Game Coins on this table. Do you want to unlock your funds?',
      confirmText: 'Unlock & Leave',
      cancelText: 'Just Leave',
      onConfirm: async () => {
        await unlockTableBalance(table.id);
        processNavigate();
      },
      onCancel: () => processNavigate(),
    });
  } else {
    processNavigate();
  }
}

