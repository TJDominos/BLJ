import {
  createAgentObservation,
  type AgentObservation,
  type AgentPlayerViewProjection,
  type AgentPlayerViewRequest,
} from "@randseed/server-sdk";
import type { HandStatus, PlayingCard } from "../../types/blackjack";
import { projectBlackjackRoomState } from "../platformContract";
import { DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC } from "./constantsAndTime";
import { isSubTable } from "./deckAndScoring";
import type {
  RoomSeatState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export interface AgentLegalActionDescriptor {
  action:
    | "join_seat"
    | "place_bet"
    | "start_game"
    | "hit"
    | "stand"
    | "double_down"
    | "split"
    | "buy_insurance"
    | "claim_refill";
  tableId: string;
  seatIndex?: number;
  minAmount?: number;
  maxAmount?: number;
}

export function computeAgentLegalActionsAndFocus(
  state: RoyalBlackjackRoomState,
  playerId: string
): {
  focusTableId: string;
  legalActions: AgentLegalActionDescriptor[];
  deadlineAt: number | null;
} {
  const lagGraceSec =
    typeof state.lagGraceSec === "number"
      ? state.lagGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
  const walletBal = state.walletCoins?.[playerId] ?? state.balances?.[playerId] ?? 0;
  const unlockedSet = new Set<string>(state.unlockedTablesByPlayer?.[playerId] || []);

  const allOpenTargets: Array<{ tid: string; target: TableExecutionTarget }> = [
    { tid: "table_1", target: state },
  ];
  for (const [tid, ct] of Object.entries(state.customTables || {})) {
    if (!ct || ct.status === "closed" || ct.status === "paused") continue;
    allOpenTargets.push({ tid, target: ct });
  }

  let focusTableId = "table_1";
  let foundSeatedTable = false;
  let foundTurnTable = false;
  let earliestDeadlineMs: number | null = null;
  const legalActions: AgentLegalActionDescriptor[] = [];

  for (const { tid, target } of allOpenTargets) {
    const seats = Array.isArray(target.seats) ? target.seats : [];
    const mySeats = seats.filter((s) => s && s.playerId === playerId);
    if (mySeats.length > 0 && !foundSeatedTable && !foundTurnTable) {
      focusTableId = tid;
      foundSeatedTable = true;
    }

    if (target.phase === "playing" && target.currentTurnSeatIndex >= 0) {
      const turnSeat = seats[target.currentTurnSeatIndex];
      if (turnSeat && turnSeat.playerId === playerId && turnSeat.hand) {
        if (!foundTurnTable) {
          focusTableId = tid;
          foundTurnTable = true;
        }
        const turnDeadlineMs =
          typeof target.turnDeadlineMs === "number" && Number.isSafeInteger(target.turnDeadlineMs)
            ? target.turnDeadlineMs
            : Math.max(0, Math.round(((target.phaseStartElapsedSec || 0) + (target.actionTimeLimitSec || 20) + lagGraceSec) * 1000));
        if (earliestDeadlineMs === null || turnDeadlineMs < earliestDeadlineMs) {
          earliestDeadlineMs = turnDeadlineMs;
        }

        const curBal =
          target.mode === "regular"
            ? state.walletCoins?.[playerId] ?? target.balances?.[playerId] ?? 0
            : target.balances?.[playerId] ?? 0;

        legalActions.push(
          { action: "hit", tableId: tid, seatIndex: turnSeat.seatIndex },
          { action: "stand", tableId: tid, seatIndex: turnSeat.seatIndex }
        );

        if (turnSeat.hand.cards.length === 2 && curBal >= turnSeat.hand.bet) {
          legalActions.push({
            action: "double_down",
            tableId: tid,
            seatIndex: turnSeat.seatIndex,
          });
        }

        const origIdx = turnSeat.originalSeatIndex ?? turnSeat.seatIndex;
        const currentSplitCount = seats.filter(
          (s) => (s.originalSeatIndex ?? s.seatIndex) === origIdx
        ).length;
        if (
          turnSeat.hand.cards.length === 2 &&
          turnSeat.hand.cards[0]?.value === turnSeat.hand.cards[1]?.value &&
          currentSplitCount < 4 &&
          curBal >= turnSeat.hand.bet
        ) {
          legalActions.push({
            action: "split",
            tableId: tid,
            seatIndex: turnSeat.seatIndex,
          });
        }

        if (
          target.dealerHand?.cards?.[0]?.value === "A" &&
          turnSeat.hand.cards.length === 2 &&
          !turnSeat.isSplitHand &&
          turnSeat.hand.insuranceBet === 0 &&
          curBal >= turnSeat.hand.bet / 2
        ) {
          legalActions.push({
            action: "buy_insurance",
            tableId: tid,
            seatIndex: turnSeat.seatIndex,
          });
        }
      }
    } else if ((target.phase === "betting" || target.phase === "settled") && mySeats.length > 0) {
      const availBal =
        target.mode === "regular"
          ? state.walletCoins?.[playerId] ?? target.balances?.[playerId] ?? 0
          : target.balances?.[playerId] ?? 0;

      for (const ms of mySeats) {
        if (!ms.isReady || target.phase === "settled") {
          if (availBal >= target.minBet) {
            legalActions.push({
              action: "place_bet",
              tableId: tid,
              seatIndex: ms.seatIndex,
              minAmount: target.minBet,
              maxAmount: Math.min(target.maxBet, Math.floor(availBal)),
            });
          } else if (target.mode === "regular") {
            legalActions.push({
              action: "claim_refill",
              tableId: tid,
            });
          }
        }
      }

      const readyCount =
        target.phase === "betting" ? seats.filter((s) => s.playerId && s.isReady).length : 0;
      const minSeatsToStart =
        target.mode === "tournament" ? Math.max(2, target.tournament?.minSeats || 2) : 1;
      if (readyCount >= minSeatsToStart) {
        legalActions.push({
          action: "start_game",
          tableId: tid,
        });
      }
    }
  }

  if (!foundSeatedTable && !foundTurnTable) {
    if (walletBal < (state.minBet || 10)) {
      legalActions.push({ action: "claim_refill", tableId: "table_1" });
    }
    let joinSuggestions = 0;
    for (const { tid, target } of allOpenTargets) {
      if (joinSuggestions >= 4) break;
      if (target.phase !== "betting" && target.phase !== "settled") continue;
      if (isSubTable(target) && target.tableCode && target.houseId !== playerId) {
        if (!unlockedSet.has(tid)) continue;
      }
      const entryReq =
        target.mode === "tournament"
          ? Math.max(0, target.tournament?.ticketPrice || 100)
          : target.minBet || 10;
      if (walletBal < entryReq) continue;
      const firstOpenSeat = (target.seats || []).find((s) => !s.playerId);
      if (firstOpenSeat) {
        if (joinSuggestions === 0) focusTableId = tid;
        legalActions.push({
          action: "join_seat",
          tableId: tid,
          seatIndex: firstOpenSeat.seatIndex,
        });
        joinSuggestions++;
      }
    }
  }

  return {
    focusTableId,
    legalActions,
    deadlineAt: earliestDeadlineMs,
  };
}

export function buildBlackjackAgentObservation(
  state: RoyalBlackjackRoomState,
  playerId: string,
  tick: number
): AgentObservation {
  const projection = projectBlackjackRoomState(state);
  const privateMap = new Map<string, any>();
  for (const [pid, priv] of Object.entries(projection.privateStates)) {
    privateMap.set(pid, priv as any);
  }
  if (!privateMap.has(playerId)) {
    privateMap.set(playerId, {
      playerId,
      balance: state.balances[playerId] || 0,
      walletCoins: state.walletCoins[playerId] || 0,
      mySeats: [],
      unlockedTableIds: state.unlockedTablesByPlayer?.[playerId] || [],
      ownedTableCodes: {},
    });
  }
  return createAgentObservation(
    {
      matchId: state.matchId,
      sequence: state.matchSeq,
      tick,
      playerId,
    },
    projection.publicState as any,
    privateMap
  );
}

export const projectAgentPlayerView = buildBlackjackAgentObservation;

function encodeAgentCard(card: PlayingCard | undefined | null): string {
  if (!card || card.isHidden) return "??";
  const suitCode =
    card.suit === "spades"
      ? "S"
      : card.suit === "hearts"
      ? "H"
      : card.suit === "diamonds"
      ? "D"
      : "C";
  return `${card.value}${suitCode}`;
}

export function buildCompactServerAgentPlayerViewProjection(
  request: AgentPlayerViewRequest
): AgentPlayerViewProjection {
  const playerId = request.context.playerId;
  const rawState = request.state as unknown as Partial<RoyalBlackjackRoomState> | null;

  if (!rawState || typeof rawState !== "object") {
    return {
      publicState: { tableId: "table_1", phase: "betting", seats: [] },
      privateState: {
        playerId,
        walletCoins: 0,
        tableBalance: 0,
        mySeatIndices: [],
        legalActions: [],
      },
      visibleEvents: [],
      decision: { canAct: false, deadlineAt: null },
    };
  }

  let targetTableId = "table_1";
  let target: {
    mode: "regular" | "tournament";
    minBet: number;
    maxBet: number;
    phase: "betting" | "playing" | "dealer_turn" | "settled";
    balances: Record<string, number>;
    seats: RoomSeatState[];
    dealerHand: { cards: PlayingCard[]; score: number; status: HandStatus } | null;
    deck: PlayingCard[];
    currentTurnSeatIndex: number;
    roundsPlayed: number;
    status?: string;
  } = {
    mode: rawState.mode === "tournament" ? "tournament" : "regular",
    minBet: Number(rawState.minBet) || 10,
    maxBet: Number(rawState.maxBet) || 500,
    phase: rawState.phase || "betting",
    balances: rawState.balances || {},
    seats: Array.isArray(rawState.seats) ? rawState.seats : [],
    dealerHand: rawState.dealerHand || null,
    deck: Array.isArray(rawState.deck) ? rawState.deck : [],
    currentTurnSeatIndex:
      typeof rawState.currentTurnSeatIndex === "number" ? rawState.currentTurnSeatIndex : -1,
    roundsPlayed: Number(rawState.roundsPlayed) || 0,
  };

  if (rawState.customTables && typeof rawState.customTables === "object") {
    for (const [subId, sub] of Object.entries(rawState.customTables)) {
      if (!sub || sub.status === "closed") continue;
      if (Array.isArray(sub.seats) && sub.seats.some((s) => s.playerId === playerId)) {
        targetTableId = subId;
        target = {
          mode: sub.mode === "tournament" ? "tournament" : "regular",
          minBet: Number(sub.minBet) || 10,
          maxBet: Number(sub.maxBet) || 500,
          phase: sub.phase || "betting",
          balances: sub.balances || {},
          seats: sub.seats,
          dealerHand: sub.dealerHand || null,
          deck: Array.isArray(sub.deck) ? sub.deck : [],
          currentTurnSeatIndex:
            typeof sub.currentTurnSeatIndex === "number" ? sub.currentTurnSeatIndex : -1,
          roundsPlayed: Number(sub.roundsPlayed) || 0,
          status: sub.status,
        };
        break;
      }
    }
  }

  const walletCoins = Math.floor(Number(rawState.walletCoins?.[playerId]) || 0);
  const tableBalance =
    target.balances[playerId] !== undefined
      ? Math.floor(Number(target.balances[playerId]) || 0)
      : walletCoins;
  const hideSecretBets = target.mode === "tournament" && target.phase === "betting";
  const revealDealerHole = target.phase === "dealer_turn" || target.phase === "settled";

  const mySeatIndices: number[] = [];
  const myHands: Array<{
    seatIndex: number;
    cards: string[];
    score: number;
    bet: number;
    ins: number;
    status: string;
  }> = [];

  const compactSeats = target.seats.map((seat, idx) => {
    const isMine = seat.playerId === playerId;
    if (isMine) {
      mySeatIndices.push(idx);
      if (seat.hand) {
        myHands.push({
          seatIndex: idx,
          cards: (seat.hand.cards || []).map((c) => encodeAgentCard(c)),
          score: seat.hand.score,
          bet: seat.hand.bet,
          ins: seat.hand.insuranceBet || 0,
          status: seat.hand.status,
        });
      }
    }
    return {
      i: idx,
      p: seat.playerId || null,
      r: Boolean(seat.isReady),
      sp: Boolean(seat.isSplitHand),
      ag: Boolean(seat.isAgentSeat),
      h: seat.hand
        ? {
            c: (seat.hand.cards || []).map((c) => encodeAgentCard(c)),
            s: seat.hand.score,
            b: hideSecretBets ? 0 : seat.hand.bet,
            st: seat.hand.status,
          }
        : null,
    };
  });

  const dealerCards = target.dealerHand
    ? (target.dealerHand.cards || []).map((card, idx) =>
        idx === 1 && !revealDealerHole ? "??" : encodeAgentCard(card)
      )
    : [];
  const dealerVisibleScore =
    target.dealerHand && !revealDealerHole && target.dealerHand.cards?.[0]
      ? target.dealerHand.cards[0].value === "A"
        ? 11
        : ["K", "Q", "J", "10"].includes(target.dealerHand.cards[0].value)
        ? 10
        : Number(target.dealerHand.cards[0].value) || 0
      : target.dealerHand?.score || 0;

  const legalActions: string[] = [];
  const isPlaying = target.phase === "playing";
  const isTournament = target.mode === "tournament";
  const hasNonSplitSeat = target.seats.some((s) => s.playerId === playerId && !s.isSplitHand);

  if (target.status !== "closed" && target.status !== "paused") {
    if (target.phase === "betting" || target.phase === "settled") {
      if (!hasNonSplitSeat && target.seats.some((s) => !s.playerId)) {
        legalActions.push("join_seat");
      }
      if (mySeatIndices.length > 0) {
        if (!isTournament) legalActions.push("leave_seat");
        if (
          mySeatIndices.some((idx) => {
            const s = target.seats[idx];
            return !s?.isReady || !s.hand || s.hand.bet <= 0;
          })
        ) {
          legalActions.push("place_bet");
        }
        if (mySeatIndices.some((idx) => target.seats[idx]?.isReady)) {
          legalActions.push("start_game");
        }
      }
      if (target.phase === "settled") {
        legalActions.push("ready_next");
      }
    } else if (isPlaying) {
      const activeSeat =
        target.currentTurnSeatIndex >= 0 ? target.seats[target.currentTurnSeatIndex] : null;
      if (activeSeat && activeSeat.playerId === playerId && activeSeat.hand?.status === "playing") {
        legalActions.push("hit", "stand");
        const hand = activeSeat.hand;
        if (hand.cards.length === 2 && tableBalance >= hand.bet) {
          legalActions.push("double_down");
          if (
            hand.cards[0]?.value &&
            hand.cards[0].value === hand.cards[1]?.value &&
            target.seats.filter((s) => s.playerId === playerId && s.hand).length < 4
          ) {
            legalActions.push("split");
          }
        }
        const upCard = target.dealerHand?.cards?.[0];
        if (
          upCard?.value === "A" &&
          hand.cards.length === 2 &&
          !activeSeat.isSplitHand &&
          !hand.insuranceBet &&
          tableBalance >= Math.floor(hand.bet / 2)
        ) {
          legalActions.push("buy_insurance");
        }
      }
    }
  }

  const isMyTurn =
    isPlaying &&
    target.currentTurnSeatIndex >= 0 &&
    target.seats[target.currentTurnSeatIndex]?.playerId === playerId;
  const canAct = legalActions.length > 0;
  const visibleEvents = Array.isArray(request.committedEvents)
    ? request.committedEvents.slice(-4)
    : [];

  return {
    publicState: {
      tableId: targetTableId,
      mode: target.mode,
      phase: target.phase,
      minBet: target.minBet,
      maxBet: target.maxBet,
      roundsPlayed: target.roundsPlayed,
      deckRemaining: target.deck.length,
      activeSeatIndex: target.currentTurnSeatIndex,
      dealer: target.dealerHand
        ? {
            cards: dealerCards,
            score: dealerVisibleScore,
            status: target.dealerHand.status,
          }
        : null,
      seats: compactSeats,
    },
    privateState: {
      playerId,
      walletCoins,
      tableBalance,
      mySeatIndices,
      isMyTurn,
      legalActions,
      myHands,
    },
    visibleEvents,
    decision: {
      canAct,
      deadlineAt: null,
    },
  };
}
