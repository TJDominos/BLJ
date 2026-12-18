import {
  DEFAULT_GAME_COINS,
  DEFAULT_TOURNAMENT_STARTING_CHIPS,
  type Hand,
  type HandStatus,
  type PlayerSeat,
  type PlayingCard,
  type Table,
  type TableMode,
  type WinningRule,
} from '../../types/blackjack';
import { resolvePreferredPlayerName } from './playerNameResolver';

export const sessionStartedAtMs = Date.now();
const MASKED_CARD: PlayingCard = { suit: 'spades', value: 'A', isHidden: true };
const CACHED_MASKED_DECK: PlayingCard[] = Array.from({ length: 320 }, () => MASKED_CARD);

/**
 * Unwraps a RandSeed RoomSnapshot.state payload regardless of whether the platform
 * sends an AgentPlayerView ({ publicState, self: { playerId, privateState } }),
 * a StateProjectionEnvelope ({ publicState, privateStates }), a nested { state },
 * or a direct RoyalBlackjackRoomState.
 */
export function unwrapOnlineRoomState(
  raw: Record<string, any> | null | undefined
): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  let base: Record<string, any> = { ...raw };
  if (raw.publicState && typeof raw.publicState === 'object' && !Array.isArray(raw.publicState)) {
    base = { ...raw, ...(raw.publicState as Record<string, any>) };
  } else if (raw.state && typeof raw.state === 'object' && !Array.isArray(raw.state)) {
    return unwrapOnlineRoomState(raw.state as Record<string, any>);
  } else if (
    raw.data &&
    typeof raw.data === 'object' &&
    !Array.isArray(raw.data) &&
    Array.isArray((raw.data as any).seats)
  ) {
    base = { ...raw, ...(raw.data as Record<string, any>) };
  }

  const selfObj = raw.self && typeof raw.self === 'object' ? (raw.self as Record<string, any>) : null;
  const selfPlayerId =
    (typeof selfObj?.playerId === 'string' && selfObj.playerId) ||
    (typeof raw.playerId === 'string' && raw.playerId) ||
    undefined;
  const privateState =
    (selfObj?.privateState && typeof selfObj.privateState === 'object'
      ? (selfObj.privateState as Record<string, any>)
      : null) ||
    (raw.privateState && typeof raw.privateState === 'object'
      ? (raw.privateState as Record<string, any>)
      : null) ||
    (selfPlayerId &&
    raw.privateStates &&
    typeof raw.privateStates === 'object' &&
    typeof (raw.privateStates as Record<string, any>)[selfPlayerId] === 'object'
      ? ((raw.privateStates as Record<string, any>)[selfPlayerId] as Record<string, any>)
      : null);

  if (privateState) {
    const pid =
      (typeof privateState.playerId === 'string' && privateState.playerId) || selfPlayerId;
    if (pid) {
      const nextBalances = {
        ...(base.balances && typeof base.balances === 'object' ? base.balances : {}),
      };
      const nextWalletCoins = {
        ...(base.walletCoins && typeof base.walletCoins === 'object' ? base.walletCoins : {}),
      };
      if (typeof privateState.balance === 'number') {
        nextBalances[pid] = privateState.balance;
      }
      if (typeof privateState.walletCoins === 'number') {
        nextWalletCoins[pid] = privateState.walletCoins;
      }
      base = {
        ...base,
        balances: nextBalances,
        walletCoins: nextWalletCoins,
        _privateState: privateState,
      };
    }

    if (Array.isArray(privateState.mySeats)) {
      const primarySeatMap = new Map<number, any>();
      const customSeatMap = new Map<string, Map<number, any>>();
      for (const ms of privateState.mySeats) {
        if (!ms || typeof ms.seatIndex !== 'number') continue;
        const tid = typeof ms.tableId === 'string' && ms.tableId ? ms.tableId : 'table_1';
        if (tid === 'table_1') {
          primarySeatMap.set(ms.seatIndex, ms);
        } else {
          if (!customSeatMap.has(tid)) customSeatMap.set(tid, new Map());
          customSeatMap.get(tid)!.set(ms.seatIndex, ms);
        }
      }

      if (primarySeatMap.size > 0 && Array.isArray(base.seats)) {
        base = {
          ...base,
          seats: base.seats.map((s: any, idx: number) => {
            const seatIdx = typeof s?.seatIndex === 'number' ? s.seatIndex : idx;
            const mySeat = primarySeatMap.get(seatIdx);
            if (!mySeat || !s?.hand) return s;
            return {
              ...s,
              hand: {
                ...s.hand,
                bet: typeof mySeat.actualBet === 'number' ? mySeat.actualBet : s.hand.bet,
                sideBets: mySeat.sideBets || s.hand.sideBets,
              },
            };
          }),
        };
      }

      if (customSeatMap.size > 0 && base.customTables && typeof base.customTables === 'object') {
        const nextCustomTables = { ...base.customTables };
        for (const [tid, seatMap] of customSeatMap.entries()) {
          const ct = nextCustomTables[tid];
          if (!ct || !Array.isArray(ct.seats)) continue;
          nextCustomTables[tid] = {
            ...ct,
            seats: ct.seats.map((s: any, idx: number) => {
              const seatIdx = typeof s?.seatIndex === 'number' ? s.seatIndex : idx;
              const mySeat = seatMap.get(seatIdx);
              if (!mySeat || !s?.hand) return s;
              return {
                ...s,
                hand: {
                  ...s.hand,
                  bet: typeof mySeat.actualBet === 'number' ? mySeat.actualBet : s.hand.bet,
                  sideBets: mySeat.sideBets || s.hand.sideBets,
                },
              };
            }),
          };
        }
        base = { ...base, customTables: nextCustomTables };
      }
    }
  }

  return base;
}

export function mapRoomStateToTable(
  rawRoomState: Record<string, any>,
  tableId: string,
  existing?: Table,
  ownedCodeOverride?: string
): Table {
  const roomState = unwrapOnlineRoomState(rawRoomState);
  const mode: TableMode = roomState.mode === 'tournament' ? 'tournament' : 'regular';
  const minBet = Number(roomState.minBet) || existing?.settings?.minBet || 10;
  const maxBet = Number(roomState.maxBet) || existing?.settings?.maxBet || 500;
  const actionTimeLimit =
    Number(roomState.actionTimeLimitSec) || existing?.settings?.actionTimeLimit || 20;
  const winningRule: WinningRule =
    roomState.winningRule === 'dealer_wins_ties' ? 'dealer_wins_ties' : 'standard';
  const order: 'seat' | 'random' = roomState.order === 'random' ? 'random' : 'seat';

  const playerNames: Record<string, string> =
    roomState.playerNames && typeof roomState.playerNames === 'object' ? roomState.playerNames : {};
  const playerAvatars: Record<string, string> =
    roomState.playerAvatars && typeof roomState.playerAvatars === 'object'
      ? roomState.playerAvatars
      : {};
  const balances: Record<string, number> =
    roomState.balances && typeof roomState.balances === 'object' ? roomState.balances : {};

  const rawSeats: any[] = Array.isArray(roomState.seats) ? roomState.seats : [];
  const baseSeatCount = Math.max(
    1,
    rawSeats.filter((s) => !s?.isSplitHand).length ||
      Number(roomState.maxSeats) ||
      existing?.settings?.maxSeats ||
      7
  );

  let seats: PlayerSeat[];
  if (rawSeats.length > 0) {
    seats = rawSeats.map((s) => {
      const pid =
        typeof s?.playerId === 'string' && s.playerId
          ? s.playerId
          : typeof s?.userId === 'string' && s.userId
          ? s.userId
          : null;
      return {
        userId: pid,
        name: pid
          ? resolvePreferredPlayerName({
              playerId: pid,
              sdkName: playerNames[pid],
              serverName: s?.name,
            })
          : s?.name,
        avatar: (pid ? playerAvatars[pid] : undefined) || s?.avatar,
        isReady: Boolean(s?.isReady),
        isAgentSeat: Boolean(s?.isAgentSeat),
        isSplitHand: Boolean(s?.isSplitHand),
        originalSeatIndex:
          typeof s?.originalSeatIndex === 'number' ? s.originalSeatIndex : undefined,
        lastAction:
          s?.lastAction && typeof s.lastAction === 'object' && typeof s.lastAction.kind === 'string'
            ? s.lastAction
            : null,
        hand: s?.hand
          ? {
              cards: Array.isArray(s.hand.cards) ? s.hand.cards : [],
              bet: Number(s.hand.bet) || 0,
              insuranceBet: Number(s.hand.insuranceBet) || 0,
              sideBets: s.hand.sideBets || { pair: 0, twentyOnePlusThree: 0 },
              sideBetPairWon: Number(s.hand.sideBetPairWon) || 0,
              sideBetPlus3Won: Number(s.hand.sideBetPlus3Won) || 0,
              isDoubled: Boolean(s.hand.isDoubled),
              status: (s.hand.status as HandStatus) || 'playing',
              score: Number(s.hand.score) || 0,
            }
          : null,
      };
    });
    while (seats.length < baseSeatCount) {
      seats.push({ userId: null, isReady: false, hand: null });
    }
  } else if (existing?.seats && existing.seats.length >= baseSeatCount) {
    seats = existing.seats.map((s) => ({ ...s }));
  } else {
    seats = Array.from({ length: baseSeatCount }, () => ({
      userId: null,
      isReady: false,
      hand: null,
    }));
  }

  const hasPinCode = Boolean(
    roomState.hasTableCode ??
      existing?.settings?.hasTableCode ??
      (typeof roomState.tableCode === 'string' && roomState.tableCode.trim().length > 0)
  );
  const resolvedHouseIdForBal =
    (typeof roomState.houseId === 'string' && roomState.houseId) || existing?.houseId || 'system';
  const isPrivateSession = mode === 'regular' && resolvedHouseIdForBal !== 'system' && hasPinCode;

  const buyInsByPlayer: Record<string, number> =
    roomState.buyInsByPlayer && typeof roomState.buyInsByPlayer === 'object'
      ? roomState.buyInsByPlayer
      : {};

  const userBalances: Record<
    string,
    { balance: number; initialBuyIn: number; currency?: 'Gcoin' | 'Bonus' }
  > = isPrivateSession ? {} : { ...(existing?.userBalances || {}) };

  const startingBuyIn =
    mode === 'tournament'
      ? Number(roomState.tournament?.startingChips) || DEFAULT_TOURNAMENT_STARTING_CHIPS
      : DEFAULT_GAME_COINS;

  for (const [pid, bal] of Object.entries(balances)) {
    const buyInForPlayer =
      typeof buyInsByPlayer[pid] === 'number' && buyInsByPlayer[pid] > 0
        ? buyInsByPlayer[pid]
        : userBalances[pid]?.initialBuyIn || startingBuyIn;
    userBalances[pid] = {
      balance: Number(bal) || 0,
      initialBuyIn: buyInForPlayer,
      currency: 'Gcoin',
    };
  }

  const deckCount =
    typeof roomState.deckRemainingCount === 'number'
      ? roomState.deckRemainingCount
      : Array.isArray(roomState.deck)
      ? roomState.deck.length
      : 312;

  const isPlayingPhase = roomState.phase === 'playing' || roomState.phase === 'dealer_turn';
  const resolvedStatus: Table['status'] =
    roomState.status === 'closed' || roomState.status === 'closing' || roomState.status === 'paused'
      ? roomState.status
      : isPlayingPhase
      ? 'playing'
      : 'waiting';

  const dealerHand: Hand | null = roomState.dealerHand
    ? {
        cards: Array.isArray(roomState.dealerHand.cards)
          ? roomState.dealerHand.cards.map((c: PlayingCard) => (c.isHidden ? MASKED_CARD : c))
          : [],
        bet: 0,
        status: (roomState.dealerHand.status as HandStatus) || 'playing',
        score: Number(roomState.dealerHand.score) || 0,
      }
    : null;

  const tableName =
    (typeof roomState.name === 'string' && roomState.name.trim()) ||
    existing?.name ||
    (tableId === 'table_1' ? 'Table #1' : tableId);
  const tableDesc =
    typeof roomState.description === 'string' ? roomState.description : existing?.description || '';
  const houseId =
    (typeof roomState.houseId === 'string' && roomState.houseId) || existing?.houseId || 'system';
  const houseName =
    houseId !== 'system'
      ? resolvePreferredPlayerName({
          playerId: houseId,
          sdkName: playerNames[houseId],
          serverName: roomState.houseName,
          seatName: existing?.houseName,
        })
      : roomState.houseName || undefined;
  const houseAvatar =
    (houseId !== 'system' ? playerAvatars[houseId] : undefined) ||
    roomState.houseAvatar ||
    (houseId !== 'system' ? existing?.houseAvatar : undefined);
  const hasTableCode = Boolean(roomState.hasTableCode ?? existing?.settings?.hasTableCode);
  const tableCode =
    ownedCodeOverride ||
    (typeof roomState.tableCode === 'string' ? roomState.tableCode : existing?.settings?.tableCode);
  const tableCodeHash =
    typeof roomState.tableCodeHash === 'string'
      ? roomState.tableCodeHash
      : existing?.settings?.tableCodeHash;
  const isPublic = hasTableCode ? false : Boolean(roomState.isPublic ?? existing?.settings?.isPublic ?? true);

  return {
    id: tableId,
    name: tableName,
    description: tableDesc,
    houseId,
    houseName,
    houseAvatar,
    createdAt: Number(roomState.createdAt) || existing?.createdAt || sessionStartedAtMs,
    visits: Number(roomState.visits ?? existing?.visits ?? 1),
    liquidity: Number(roomState.liquidity ?? existing?.liquidity ?? 100000),
    initialLiquidity: Number(roomState.initialLiquidity ?? existing?.initialLiquidity ?? 100000),
    stakedFromWallet: Number(roomState.stakedFromWallet ?? existing?.stakedFromWallet ?? 0),
    safeAccountAddress: '',
    settings: {
      name: tableName,
      description: tableDesc,
      mode,
      tournament: roomState.tournament || existing?.settings?.tournament,
      minBet,
      maxBet,
      minBuyIn: mode === 'tournament' ? Number(roomState.tournament?.ticketPrice) || 100 : minBet * 5,
      secretBets: mode === 'tournament',
      actionTimeLimit,
      isPublic,
      hasTableCode,
      tableCode,
      tableCodeHash,
      maxSeats: baseSeatCount,
      winningRule,
      order,
    },
    seats,
    userBalances,
    buyInsByPlayer,
    inviteLink: `/t/${tableId}`,
    status: resolvedStatus,
    dealerHand,
    deck:
      deckCount <= CACHED_MASKED_DECK.length
        ? CACHED_MASKED_DECK.slice(0, Math.max(0, deckCount))
        : Array.from({ length: Math.max(0, deckCount) }, () => MASKED_CARD),
    discardCount: Number(roomState.discardCount) || 0,
    shuffleSeq:
      typeof roomState.shuffleSeq === 'number' ? roomState.shuffleSeq : existing?.shuffleSeq ?? 0,
    discardedCards:
      Number(roomState.discardCount || 0) === 0 ? [] : existing?.discardedCards || [],
    currentTurnIndex:
      roomState.phase === 'playing' ? Number(roomState.currentTurnSeatIndex ?? -1) : -1,
    turnOrder: Array.isArray(roomState.turnOrder)
      ? roomState.turnOrder.map((n: unknown) => Number(n))
      : existing?.turnOrder,
    serverTimeMs:
      typeof roomState.serverTimeMs === 'number'
        ? roomState.serverTimeMs
        : existing?.serverTimeMs ?? null,
    turnDeadlineMs:
      roomState.turnDeadlineMs === null
        ? null
        : typeof roomState.turnDeadlineMs === 'number'
        ? roomState.turnDeadlineMs
        : existing?.turnDeadlineMs ?? null,
    betDeadlineMs:
      roomState.betDeadlineMs === null
        ? null
        : typeof roomState.betDeadlineMs === 'number'
        ? roomState.betDeadlineMs
        : existing?.betDeadlineMs ?? null,
    roundsPlayed: Number(roomState.roundsPlayed) || 0,
    tournamentHistory: Array.isArray(roomState.tournamentHistory)
      ? roomState.tournamentHistory
      : existing?.tournamentHistory || [],
    emptySince: roomState.emptySince ?? existing?.emptySince ?? null,
    maxHostingTimeMs: roomState.maxHostingTimeMs ?? existing?.maxHostingTimeMs,
    expiresAt: roomState.expiresAt ?? existing?.expiresAt ?? null,
    lastRoundSummary: roomState.lastRoundSummary || existing?.lastRoundSummary,
    roundHistory: Array.isArray(roomState.roundHistory)
      ? roomState.roundHistory
      : existing?.roundHistory || [],
  };
}

export function mapAllRoomTablesFromSnapshot(
  roomState: Record<string, any>,
  existingTables: Record<string, Table>
): Record<string, Table> {
  if (!roomState || !Array.isArray(roomState.seats)) {
    return {};
  }

  const ownedTableCodes: Record<string, string> =
    roomState._privateState?.ownedTableCodes &&
    typeof roomState._privateState.ownedTableCodes === 'object'
      ? roomState._privateState.ownedTableCodes
      : {};

  const nextTables: Record<string, Table> = {};
  nextTables['table_1'] = mapRoomStateToTable(roomState, 'table_1', existingTables['table_1']);

  if (roomState.customTables && typeof roomState.customTables === 'object') {
    for (const [tid, rawSub] of Object.entries(roomState.customTables)) {
      if (!rawSub || typeof rawSub !== 'object') continue;
      const subObj = rawSub as Record<string, any>;
      if (subObj.status === 'closed') continue;
      nextTables[tid] = mapRoomStateToTable(
        {
          ...subObj,
          serverTimeMs: roomState.serverTimeMs ?? subObj.serverTimeMs ?? null,
          playerNames: roomState.playerNames,
          playerAvatars: roomState.playerAvatars,
          walletCoins: roomState.walletCoins,
        },
        tid,
        existingTables[tid],
        ownedTableCodes[tid]
      );
    }
  }

  return nextTables;
}

export function createInitialBootstrapTable1(): Table {
  return mapRoomStateToTable(
    {
      name: 'Table #1',
      houseId: 'system',
      mode: 'regular',
      winningRule: 'standard',
      order: 'sequential',
      minBet: 10,
      maxBet: 500,
      actionTimeLimitSec: 20,
      phase: 'betting',
      isPublic: true,
      visits: 1,
      liquidity: 100000,
      initialLiquidity: 100000,
      deckRemainingCount: 312,
      discardCount: 0,
      roundsPlayed: 0,
      seats: Array.from({ length: 7 }, (_, seatIndex) => ({
        seatIndex,
        playerId: null,
        isReady: false,
        hand: null,
      })),
      balances: {},
      walletCoins: {},
    },
    'table_1'
  );
}
