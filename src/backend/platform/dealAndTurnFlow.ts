import { ChaCha20Rng } from "@randseed/server-sdk";
import type { PlayingCard } from "../../types/blackjack";
import { gameRules } from "../../config/gameRules";
import {
  DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
  DEFAULT_TOURNAMENT_STARTING_CHIPS,
} from "./constantsAndTime";
import {
  calculateHandScore,
  drawCardFromShoe,
  evaluateSideBets,
  getTargetTableId,
  isSubTable,
  reshuffleTargetShoeWithVrf,
  resolveStateRootSeed,
  restoreTargetRng,
  shuffleShoeWithVrfRng,
} from "./deckAndScoring";
import { runDealerAndSettle } from "./roundSettlement";
import { armTurnDeadline, RESHUFFLE_TURN_OFFSET_MS } from "./roomClockDeadlines";
import {
  isPrivateBankrollRegularTable,
  settleAndClosePrivateRegularTable,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import type {
  RoomSeatState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export function findNextPlayingSeatInTurnOrder(
  target: TableExecutionTarget,
  afterSeatIndex?: number
): number {
  const order =
    target.turnOrder && target.turnOrder.length === target.seats.length
      ? target.turnOrder
      : target.seats.map((_, idx) => idx);

  let startPos = 0;
  if (typeof afterSeatIndex === "number" && afterSeatIndex >= 0) {
    const curPos = order.indexOf(afterSeatIndex);
    startPos = curPos >= 0 ? curPos + 1 : 0;
  }

  for (let p = startPos; p < order.length; p++) {
    const idx = order[p];
    const seat = target.seats[idx];
    if (seat && seat.playerId && seat.hand && seat.hand.status === "playing") {
      return idx;
    }
  }
  return -1;
}

export function advanceTurnOrSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[],
  reshuffleOffsetMs = 0
): void {
  const nextSeat = findNextPlayingSeatInTurnOrder(target, target.currentTurnSeatIndex);
  if (nextSeat === -1) {
    runDealerAndSettle(rootState, target, broadcasts, reshuffleOffsetMs);
  } else {
    target.currentTurnSeatIndex = nextSeat;
    target.phaseStartElapsedSec =
      rootState.elapsedSeconds + (reshuffleOffsetMs > 0 ? reshuffleOffsetMs / 1000 : 0);
    armTurnDeadline(rootState, target, reshuffleOffsetMs);
  }
}

export function dealInitialCards(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[]
): void {
  if (target.seats.some((s) => s.isSplitHand || s.originalSeatIndex !== undefined)) {
    target.seats = target.seats
      .filter((s) => !s.isSplitHand)
      .map((s, idx) => {
        const nextSeat: RoomSeatState = {
          ...s,
          seatIndex: idx,
        };
        delete nextSeat.isSplitHand;
        delete nextSeat.originalSeatIndex;
        return nextSeat;
      });
  }
  const rootSeedHex = resolveStateRootSeed(rootState);
  const prevShuffleSeq = target.shuffleSeq || 0;
  const totalShoeCards = gameRules.deckCount * 52;
  const minRemainingBeforeCutCard = Math.floor(totalShoeCards * (1 - gameRules.shufflePenetration));
  if (target.deck.length <= minRemainingBeforeCutCard) {
    reshuffleTargetShoeWithVrf(target, rootSeedHex);
  }

  if (target.mode === "tournament") {
    const minBetReq = Math.max(1, target.tournament?.minBetChips || target.minBet || 50);
    for (const seat of target.seats) {
      if (seat.playerId && (!seat.hand || seat.hand.bet <= 0)) {
        const pid = seat.playerId;
        const avail = target.balances[pid] || 0;
        const autoBet = Math.min(avail, minBetReq);
        if (autoBet > 0) {
          target.balances[pid] = avail - autoBet;
          seat.isReady = true;
          seat.hand = {
            cards: [],
            bet: autoBet,
            insuranceBet: 0,
            sideBets: { pair: 0, twentyOnePlusThree: 0 },
            sideBetPairWon: 0,
            sideBetPlus3Won: 0,
            status: "playing",
            score: 0,
          };
        }
      }
    }

    if (target.tournament?.isForcedAnte) {
      const anteAmt = Math.max(
        1,
        Math.round(
          ((target.tournament.startingChips || DEFAULT_TOURNAMENT_STARTING_CHIPS) *
            (target.tournament.antePct || 1)) /
            100
        )
      );
      for (const seat of target.seats) {
        if (seat.playerId && seat.hand && seat.hand.bet > 0) {
          const pid = seat.playerId;
          const avail = target.balances[pid] || 0;
          const actualAnte = Math.min(avail, anteAmt);
          if (actualAnte > 0) {
            target.balances[pid] = avail - actualAnte;
            seat.hand.bet += actualAnte;
          }
        }
      }
    }
  }

  const baseOrder = Array.from({ length: target.seats.length }, (_, i) => target.seats.length - 1 - i);
  if (target.order === "random") {
    const orderRng = restoreTargetRng(target, rootSeedHex);
    orderRng.shuffle(baseOrder);
    target.rngState = orderRng.getState();
  }
  target.turnOrder = baseOrder;

  for (const idx of target.turnOrder) {
    const seat = target.seats[idx];
    if (seat && seat.playerId && seat.hand && seat.hand.bet > 0) {
      seat.hand.cards.push(drawCardFromShoe(target));
    }
  }

  const dealerUpCard = drawCardFromShoe(target);

  for (const idx of target.turnOrder) {
    const seat = target.seats[idx];
    if (seat && seat.playerId && seat.hand && seat.hand.bet > 0) {
      seat.hand.cards.push(drawCardFromShoe(target));
      seat.hand.score = calculateHandScore(seat.hand.cards);

      const sideResult = evaluateSideBets(
        seat.hand.cards[0],
        seat.hand.cards[1],
        dealerUpCard,
        seat.hand.sideBets
      );
      seat.hand.sideBetPairWon = sideResult.pairWin;
      seat.hand.sideBetPlus3Won = sideResult.plus3Win;

      if (seat.hand.score === 21) {
        seat.hand.status = "blackjack";
      }
    }
  }

  const dealerHoleCard: PlayingCard = { ...drawCardFromShoe(target), isHidden: true };
  target.dealerHand = {
    cards: [dealerUpCard, dealerHoleCard],
    score: calculateHandScore([dealerUpCard, dealerHoleCard], false),
    status: "playing",
  };

  if (isSubTable(target) && target.status !== "closing") {
    target.status = "playing";
  }

  const reshuffledThisDeal = (target.shuffleSeq || 0) > prevShuffleSeq;
  const reshuffleOffsetMs = reshuffledThisDeal ? RESHUFFLE_TURN_OFFSET_MS : 0;
  const firstSeat = findNextPlayingSeatInTurnOrder(target);
  if (firstSeat === -1) {
    runDealerAndSettle(rootState, target, broadcasts, reshuffleOffsetMs);
  } else {
    target.phase = "playing";
    target.currentTurnSeatIndex = firstSeat;
    target.phaseStartElapsedSec = rootState.elapsedSeconds + (reshuffledThisDeal ? 3.5 : 0);
    armTurnDeadline(rootState, target, reshuffleOffsetMs);
  }

  broadcasts.push({
    type: "round:dealt",
    tableId: getTargetTableId(target),
    dealerUpCard,
    turnOrder: target.turnOrder,
    currentTurnSeatIndex: target.currentTurnSeatIndex,
    reshuffled: reshuffledThisDeal,
  });
}

export function reconcileOnlineRoomTables(state: RoyalBlackjackRoomState): void {
  if (!state.customTables) {
    state.customTables = {};
  }
  const nowMs = Math.max(1000, Math.round(state.elapsedSeconds * 1000));

  for (const ct of Object.values(state.customTables)) {
    if (ct.houseId === "system" || ct.status === "closed") continue;
    const hasSeatedPlayer = ct.seats.some((s) => s.playerId !== null);
    const maxHostingMs = ct.maxHostingTimeMs || DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS;
    ct.maxHostingTimeMs = maxHostingMs;

    if (hasSeatedPlayer || ct.phase === "playing" || ct.phase === "dealer_turn") {
      ct.emptySince = null;
      ct.expiresAt = null;
    } else {
      if (ct.emptySince === null || ct.emptySince === undefined) {
        ct.emptySince = nowMs;
      }
      ct.expiresAt = ct.emptySince + maxHostingMs;
      if (nowMs >= ct.expiresAt && ct.emptySince > 0 && nowMs > ct.emptySince) {
        if (isPrivateBankrollRegularTable(ct)) {
          settleAndClosePrivateRegularTable(state, ct, undefined, "table_closed");
        } else {
          if (ct.mode === "tournament" && ct.roundsPlayed === 0 && ct.prizePoolCoins > 0) {
            for (const [uid] of Object.entries(ct.balances)) {
              const refund = ct.tournament?.ticketPrice || 0;
              if (refund > 0) {
                syncPlayerRegularBalanceAcrossTables(
                  state,
                  uid,
                  (state.walletCoins[uid] || 0) + refund
                );
              }
            }
            ct.balances = {};
            ct.prizePoolCoins = 0;
          }
          if (ct.liquidity > 0 && ct.houseId !== "system") {
            const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
            const redeemable = Math.max(0, ct.liquidity - unbackedBase);
            ct.liquidity = 0;
            ct.stakedFromWallet = 0;
            if (redeemable > 0) {
              syncPlayerRegularBalanceAcrossTables(
                state,
                ct.houseId,
                (state.walletCoins[ct.houseId] || 0) + redeemable
              );
            }
          }
          ct.seats = ct.seats.map((s) => ({ ...s, playerId: null, hand: null, isReady: false }));
          ct.deck = [];
          ct.roundHistory = [];
          ct.status = "closed";
        }
      }
    }
  }

  const extraSysTables = Object.values(state.customTables)
    .filter((ct) => ct.houseId === "system" && ct.status !== "closed")
    .sort((a, b) => a.createdAt - b.createdAt);

  const primaryHasOpenSeat = state.seats.some((s) => !s.playerId);
  const extraHasOpenSeat = extraSysTables.some((ct) => ct.seats.some((s) => !s.playerId));

  if (!primaryHasOpenSeat && !extraHasOpenSeat) {
    let nextNum = 2;
    while (state.customTables[`table_${nextNum}`]) {
      nextNum++;
    }
    const newId = `table_${nextNum}`;
    const subRng = ChaCha20Rng.fromDerived(
      resolveStateRootSeed(state),
      "overflow_system_table",
      newId,
      String(state.roundsPlayed || 0),
      String(nowMs)
    );
    const shoeDeck = shuffleShoeWithVrfRng(subRng, gameRules.deckCount);
    state.customTables[newId] = {
      id: newId,
      name: `Table #${nextNum}`,
      description: "",
      houseId: "system",
      createdAt: nowMs,
      visits: 0,
      liquidity: 100000,
      initialLiquidity: 100000,
      status: "waiting",
      isPublic: true,
      rngState: subRng.getState(),
      mode: "regular",
      winningRule: "standard",
      order: "sequential",
      minBet: 10,
      maxBet: 500,
      actionTimeLimitSec: state.actionTimeLimitSec || 20,
      phase: "betting",
      balances: { ...state.walletCoins },
      prizePoolCoins: 0,
      tournamentHistory: [],
      seats: Array.from({ length: 7 }, (_, idx) => ({
        seatIndex: idx,
        playerId: null,
        isReady: false,
        hand: null,
      })),
      dealerHand: null,
      deck: shoeDeck,
      discardCount: 0,
      turnOrder: Array.from({ length: 7 }, (_, i) => 6 - i),
      currentTurnSeatIndex: -1,
      phaseStartElapsedSec: state.elapsedSeconds,
      roundsPlayed: 0,
      lastSettlementUnit: null,
      lastRoundSummary: null,
      roundHistory: [],
    };
  } else if (extraSysTables.length > 0) {
    const emptyExtraSys = extraSysTables.filter(
      (ct) =>
        (ct.phase === "betting" || ct.phase === "settled") &&
        ct.seats.every((s) => !s.playerId)
    );
    const nonEmptyCount =
      (primaryHasOpenSeat ? 1 : 0) + (extraSysTables.length - emptyExtraSys.length);
    const removable = nonEmptyCount >= 1 ? emptyExtraSys : emptyExtraSys.slice(1);
    for (const rem of removable) {
      delete state.customTables[rem.id];
    }
  }
}
