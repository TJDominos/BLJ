import type { JsonValue } from "@randseed/game-sdk";
import type { GameStore } from "@/store/game/storeTypes";
import type { PlayingCard, Table } from "@/types/blackjack";

let registeredStoreGetter: (() => GameStore) | null = null;

export function registerAgentStoreAccessor(getter: () => GameStore): void {
  registeredStoreGetter = getter;
}

export function getRegisteredAgentStore(): GameStore | null {
  return registeredStoreGetter ? registeredStoreGetter() : null;
}

function encodeCardCompact(card: PlayingCard): string {
  if (!card || card.isHidden) return "??";
  const suitChar =
    card.suit === "spades"
      ? "S"
      : card.suit === "hearts"
      ? "H"
      : card.suit === "diamonds"
      ? "D"
      : "C";
  return `${card.value}${suitChar}`;
}

export function resolveObservedTable(): Table | null {
  const store = getRegisteredAgentStore();
  if (!store) return null;
  if (store.activeTableId && store.tables[store.activeTableId]) {
    return store.tables[store.activeTableId];
  }
  const uid = store.currentUser?.id;
  if (uid) {
    for (const table of Object.values(store.tables)) {
      if (table.status !== "closed" && table.seats.some((s) => s.userId === uid)) {
        return table;
      }
    }
  }
  return (
    store.tables["table_1"] ||
    Object.values(store.tables).find((t) => t.status !== "closed") ||
    null
  );
}

export function computeLegalActionsForPlayer(
  table: Table | null,
  playerId: string,
  walletCoins: number
): string[] {
  if (!table || table.status === "closed" || table.status === "paused") return [];
  const actions: string[] = [];
  const mySeatIndices: number[] = [];
  table.seats.forEach((s, idx) => {
    if (s.userId === playerId) mySeatIndices.push(idx);
  });
  const isPlaying = table.status === "playing";
  const isTournament = table.settings.mode === "tournament";
  const hasAnyNonSplitSeat = table.seats.some((s) => s.userId === playerId && !s.isSplitHand);
  const hasAgentSeat = table.seats.some(
    (s) => s.userId === playerId && !s.isSplitHand && s.isAgentSeat === true
  );
  const canAgentJoinAnotherSeat = isTournament ? !hasAnyNonSplitSeat : !hasAgentSeat;

  if (!isPlaying) {
    if (canAgentJoinAnotherSeat && table.seats.some((s) => s.userId === null)) {
      actions.push("join_seat");
    }
    if (mySeatIndices.length > 0) {
      if (!isTournament) actions.push("leave_seat");
      const unready = mySeatIndices.some((idx) => {
        const s = table.seats[idx];
        return !s.isReady || !s.hand || s.hand.bet <= 0;
      });
      if (unready) actions.push("place_bet");
      if (mySeatIndices.some((idx) => table.seats[idx]?.isReady)) {
        actions.push("start_game");
      }
    } else if (
      !isTournament &&
      canAgentJoinAnotherSeat &&
      walletCoins >= table.settings.minBet
    ) {
      actions.push("place_bet");
    }
    return actions;
  }

  const activeSeatIdx = table.currentTurnIndex;
  const activeSeat = activeSeatIdx >= 0 ? table.seats[activeSeatIdx] : null;
  if (
    !activeSeat ||
    activeSeat.userId !== playerId ||
    !activeSeat.hand ||
    activeSeat.hand.status !== "playing"
  ) {
    return actions;
  }

  actions.push("hit", "stand");
  const hand = activeSeat.hand;
  const tableBal = table.userBalances?.[playerId]?.balance ?? walletCoins;
  if (hand.cards.length === 2 && tableBal >= hand.bet) {
    actions.push("double_down");
    const c1 = hand.cards[0];
    const c2 = hand.cards[1];
    const rankEq = c1 && c2 && c1.value === c2.value;
    const totalOwnedHands = table.seats.filter((s) => s.userId === playerId && s.hand).length;
    if (rankEq && totalOwnedHands < 4) {
      actions.push("split");
    }
  }
  const dealerUp = table.dealerHand?.cards?.find((c) => !c.isHidden);
  if (
    dealerUp?.value === "A" &&
    hand.cards.length === 2 &&
    !(hand.insuranceBet && hand.insuranceBet > 0) &&
    tableBal >= Math.floor(hand.bet / 2)
  ) {
    actions.push("buy_insurance");
  }

  return actions;
}

export function buildRoyalBlackjackAgentObservation(): {
  publicState: JsonValue;
  privateState: JsonValue;
} {
  const store = getRegisteredAgentStore();
  if (!store) {
    return {
      publicState: { view: "lobby", activeTableCount: 0 },
      privateState: { playerId: "", walletCoins: 0, isMyTurn: false, legalActions: [] },
    };
  }
  const user = store.currentUser;
  const playerId = user?.id || "";
  const walletCoins = Math.floor(user?.balance || 0);
  const table = resolveObservedTable();

  if (!table) {
    return {
      publicState: {
        view: "lobby",
        activeTableCount: Object.values(store.tables).filter((t) => t.status !== "closed")
          .length,
      },
      privateState: {
        playerId,
        walletCoins,
        isMyTurn: false,
        legalActions: [],
      },
    };
  }

  const hideSecretBets = table.settings.mode === "tournament" && table.status !== "playing";
  const mySeatIndices: number[] = [];
  const myHands: JsonValue[] = [];

  const publicSeats: JsonValue[] = table.seats.map((seat, idx) => {
    if (seat.userId === playerId) {
      mySeatIndices.push(idx);
      if (seat.hand) {
        myHands.push({
          seatIndex: idx,
          cards: seat.hand.cards.map(encodeCardCompact),
          score: seat.hand.score,
          bet: seat.hand.bet,
          insuranceBet: seat.hand.insuranceBet || 0,
          sidePair: seat.hand.sideBets?.pair || 0,
          sidePlus3: seat.hand.sideBets?.twentyOnePlusThree || 0,
          status: seat.hand.status,
        });
      }
    }
    return {
      seatIndex: idx,
      occupied: seat.userId !== null,
      playerId: seat.userId,
      isReady: seat.isReady,
      isAgentSeat: Boolean(seat.isAgentSeat),
      isSplit: Boolean(seat.isSplitHand),
      hand: seat.hand
        ? {
            cards: seat.hand.cards.map(encodeCardCompact),
            score: seat.hand.score,
            bet: hideSecretBets ? 0 : seat.hand.bet,
            status: seat.hand.status,
          }
        : null,
    };
  });

  const dealerCards = table.dealerHand ? table.dealerHand.cards.map(encodeCardCompact) : [];
  const legalActions = computeLegalActionsForPlayer(table, playerId, walletCoins);
  const isMyTurn =
    table.status === "playing" &&
    table.currentTurnIndex >= 0 &&
    table.seats[table.currentTurnIndex]?.userId === playerId;
  const tableBalance =
    table.userBalances?.[playerId]?.balance !== undefined
      ? Math.floor(table.userBalances[playerId].balance)
      : walletCoins;

  const publicState: JsonValue = {
    tableId: table.id,
    mode: table.settings.mode,
    status: table.status,
    minBet: table.settings.minBet,
    maxBet: table.settings.maxBet,
    roundsPlayed: table.roundsPlayed || 0,
    deckRemaining: Array.isArray(table.deck) ? table.deck.length : 0,
    activeSeatIndex: table.currentTurnIndex,
    dealer: table.dealerHand
      ? {
          cards: dealerCards,
          score: table.dealerHand.score,
          status: table.dealerHand.status,
        }
      : null,
    seats: publicSeats,
  };

  const privateState: JsonValue = {
    playerId,
    walletCoins,
    tableBalance,
    mySeatIndices,
    isMyTurn,
    legalActions,
    myHands,
  };

  return { publicState, privateState };
}
