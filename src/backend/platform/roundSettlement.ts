import type { SeatResult } from "../../types/blackjack";
import { gameRules } from "../../config/gameRules";
import {
  type LedgerTransferEntry,
  type ParticipantOutcome,
  ROYAL_BLACKJACK_RULES_VERSION,
  type SettlementParticipantResult,
  type SettlementUnitEnvelope,
} from "../platformContract";
import { deterministicTimestampMs } from "./constantsAndTime";
import {
  calculateHandScore,
  drawCardFromShoe,
  getTargetTableId,
  isSubTable,
} from "./deckAndScoring";
import { recordOwnerAnalyticsDelta } from "./platformOwnerAnalytics";
import { recordSettledRoundToPlayerCareer } from "./platformCareerHistoryLedger";
import {
  armBetDeadlineIfNeeded,
  POST_SETTLEMENT_BET_BUFFER_MS,
  RESHUFFLE_TURN_OFFSET_MS,
} from "./roomClockDeadlines";
import {
  isPrivateBankrollRegularTable,
  settleAndClosePrivateRegularTable,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import {
  ROYAL_BLACKJACK_RESULT_DEFINITION,
  buildResultUnitEventsFromSettlement,
  evaluateAndSettleTournamentElimination,
} from "./tournamentSettlement";
import type {
  RoomRoundSummary,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export { ROYAL_BLACKJACK_RESULT_DEFINITION, buildResultUnitEventsFromSettlement };

interface PerPlayerRoundStat {
  handsPlayed: number;
  handsWon: number;
  handsLost: number;
  handsPushed: number;
  blackjackCount: number;
  doubleCount: number;
  splitCount: number;
  sideBetHands: number;
  sideBetWins: number;
  sideBetNet: number;
  sideBetGrossWin: number;
  pairWins: number;
  plus3Wins: number;
  bestSingleWin: number;
  netCoinsDelta: number;
  grossWager: number;
  grossPayout: number;
}

export function buildSettlementUnit(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  perPlayerStats: Map<string, PerPlayerRoundStat>
): SettlementUnitEnvelope {
  const participants: SettlementParticipantResult[] = [];
  const ledgerEntries: LedgerTransferEntry[] = [];
  const assetCode = "GAME_COIN";
  const tableId = getTargetTableId(target);
  const settlementUnitId = `${rootState.matchId}_${tableId}_seq_${rootState.matchSeq}_r_${target.roundsPlayed}`;

  for (const [playerId, st] of perPlayerStats.entries()) {
    const outcome: ParticipantOutcome =
      st.handsWon > st.handsLost ? "win" : st.handsLost > st.handsWon ? "loss" : "push";

    participants.push({
      playerId,
      outcome,
      metrics: {
        hands_played: st.handsPlayed,
        hands_won: st.handsWon,
        hands_lost: st.handsLost,
        hands_pushed: st.handsPushed,
        blackjack_count: st.blackjackCount,
        double_count: st.doubleCount,
        split_count: st.splitCount,
        side_bet_hands: st.sideBetHands,
        side_bet_wins: st.sideBetWins,
        side_bet_net: Math.round(st.sideBetNet),
        side_bet_gross_win: Math.round(st.sideBetGrossWin),
        pair_wins: st.pairWins,
        plus3_wins: st.plus3Wins,
        best_single_win: Math.round(st.bestSingleWin),
        net_coins_delta: Math.round(st.netCoinsDelta),
        ending_balance: Math.round(
          target.mode === "tournament"
            ? target.balances[playerId] ?? 0
            : rootState.walletCoins[playerId] ?? target.balances[playerId] ?? 0
        ),
      },
    });

    if (st.grossWager > 0) {
      ledgerEntries.push({
        playerId,
        assetCode,
        direction: "DEBIT",
        amountMinor: String(Math.round(st.grossWager)),
        reason: "bet_wager",
      });
    }
    if (st.grossPayout > 0) {
      ledgerEntries.push({
        playerId,
        assetCode,
        direction: "CREDIT",
        amountMinor: String(Math.round(st.grossPayout)),
        reason: st.blackjackCount > 0 ? "blackjack_payout" : "hand_payout",
      });
    }
  }

  return {
    gameId: "royal-blackjack",
    roomId: tableId,
    matchId: `${rootState.matchId}_${rootState.matchSeq}`,
    settlementUnitId,
    unitSeq: target.roundsPlayed,
    unitType: "hand",
    rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
    timestampMs: deterministicTimestampMs(rootState),
    durationMs: Math.max(
      1000,
      Math.round((rootState.elapsedSeconds - target.phaseStartElapsedSec) * 1000)
    ),
    participants,
    ledgerReceipt: {
      idempotencyKey: `idem_${settlementUnitId}`,
      settlementUnitId,
      entries: ledgerEntries,
    },
  };
}

export function runDealerAndSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[],
  reshuffleOffsetMs = 0
): void {
  target.phase = "dealer_turn";
  if (!target.dealerHand) return;
  const prevShuffleSeq = target.shuffleSeq || 0;

  target.dealerHand.cards = target.dealerHand.cards.map((c) => ({ ...c, isHidden: false }));
  target.dealerHand.score = calculateHandScore(target.dealerHand.cards, true);

  const anyPlayerAlive = target.seats.some(
    (s) => s.hand && (s.hand.status === "stood" || s.hand.status === "blackjack")
  );

  while (anyPlayerAlive && target.dealerHand.score < 17) {
    const card = drawCardFromShoe(target);
    target.dealerHand.cards.push(card);
    target.dealerHand.score = calculateHandScore(target.dealerHand.cards, true);
  }

  const dScore = target.dealerHand.score;
  const dealerBlackjack = target.dealerHand.cards.length === 2 && dScore === 21;
  const dealerBusted = dScore > 21;
  target.dealerHand.status = dealerBusted ? "busted" : dealerBlackjack ? "blackjack" : "stood";

  const perPlayerStats = new Map<string, PerPlayerRoundStat>();
  const winnings: Record<string, number> = {};
  const seatResults: Array<SeatResult & { isDouble?: boolean }> = [];
  const isCustomRegularHouse =
    isSubTable(target) && target.houseId !== "system" && target.mode === "regular";
  let roundNetDealerPayout = 0;

  for (const seat of target.seats) {
    if (!seat.playerId || !seat.hand) continue;
    const h = seat.hand;
    const pid = seat.playerId;

    const pStat = perPlayerStats.get(pid) || {
      handsPlayed: 0,
      handsWon: 0,
      handsLost: 0,
      handsPushed: 0,
      blackjackCount: 0,
      doubleCount: 0,
      splitCount: 0,
      sideBetHands: 0,
      sideBetWins: 0,
      sideBetNet: 0,
      sideBetGrossWin: 0,
      pairWins: 0,
      plus3Wins: 0,
      bestSingleWin: 0,
      netCoinsDelta: 0,
      grossWager: 0,
      grossPayout: 0,
    };

    const sideWager = (h.sideBets?.pair || 0) + (h.sideBets?.twentyOnePlusThree || 0);
    const totalWager = h.bet + sideWager + (h.insuranceBet || 0);
    const sideBetWin = (h.sideBetPairWon || 0) + (h.sideBetPlus3Won || 0);
    if (sideBetWin > 0) {
      target.balances[pid] = (target.balances[pid] || 0) + sideBetWin;
    }
    let totalPayout = sideBetWin;
    let insuranceWin = 0;
    let mainHandWin = 0;

    if (h.insuranceBet > 0 && dealerBlackjack) {
      insuranceWin = h.insuranceBet * (gameRules.insurancePayout + 1);
      target.balances[pid] = (target.balances[pid] || 0) + insuranceWin;
      totalPayout += insuranceWin;
    }

    if (h.status === "busted") {
      h.status = "lost";
      pStat.handsLost += 1;
    } else {
      const isSplit = Boolean(seat.isSplitHand || seat.originalSeatIndex !== undefined);
      const playerBlackjack = h.status === "blackjack" && h.cards.length === 2 && !isSplit;

      if (playerBlackjack && !dealerBlackjack) {
        h.status = "blackjack";
        mainHandWin = h.bet * (gameRules.blackjackPayout + 1);
        target.balances[pid] = (target.balances[pid] || 0) + mainHandWin;
        totalPayout += mainHandWin;
        pStat.handsWon += 1;
        pStat.blackjackCount += 1;
      } else if (dealerBlackjack && !playerBlackjack) {
        h.status = "lost";
        pStat.handsLost += 1;
      } else if (dealerBusted || h.score > dScore) {
        h.status = "won";
        mainHandWin = h.bet * 2;
        target.balances[pid] = (target.balances[pid] || 0) + mainHandWin;
        totalPayout += mainHandWin;
        pStat.handsWon += 1;
      } else if (h.score === dScore) {
        if (target.winningRule === "dealer_wins_ties" && !playerBlackjack) {
          h.status = "lost";
          pStat.handsLost += 1;
        } else {
          h.status = "push";
          mainHandWin = h.bet;
          target.balances[pid] = (target.balances[pid] || 0) + mainHandWin;
          totalPayout += mainHandWin;
          pStat.handsPushed += 1;
        }
      } else {
        h.status = "lost";
        pStat.handsLost += 1;
      }
    }

    if (isCustomRegularHouse && totalPayout > 0) {
      target.liquidity = Math.max(0, target.liquidity - totalPayout);
    }

    if (target.mode === "regular") {
      if (!isPrivateBankrollRegularTable(target)) {
        syncPlayerRegularBalanceAcrossTables(rootState, pid, target.balances[pid]);
      }
      if (totalPayout > totalWager) {
        const netGain = totalPayout - totalWager;
        rootState.totalTokensPaidOut = (rootState.totalTokensPaidOut || 0) + netGain;
        roundNetDealerPayout += netGain;
      }
    }

    const netDelta = totalPayout - totalWager;
    const isSplitHand = Boolean(seat.isSplitHand || seat.originalSeatIndex !== undefined);
    const isDoubleHand = Boolean(h.isDoubled);
    winnings[pid] = (winnings[pid] || 0) + totalPayout;
    seatResults.push({
      seatIndex: seat.seatIndex,
      originalSeatIndex: seat.originalSeatIndex ?? seat.seatIndex,
      userId: pid,
      playerName: rootState.playerNames?.[pid] || pid,
      playerAvatar: rootState.playerAvatars?.[pid],
      bet: h.bet,
      sideBet: sideWager,
      sideBetWin,
      pairBet: h.sideBets?.pair || 0,
      pairWin: h.sideBetPairWon || 0,
      plus3Bet: h.sideBets?.twentyOnePlusThree || 0,
      plus3Win: h.sideBetPlus3Won || 0,
      insuranceBet: h.insuranceBet || 0,
      insuranceWin,
      isSplit: isSplitHand,
      isDouble: isDoubleHand,
      win: totalPayout,
      net: netDelta,
      action: h.status,
      score: h.score,
    });

    pStat.handsPlayed += 1;
    if (isDoubleHand) pStat.doubleCount += 1;
    if (isSplitHand) pStat.splitCount += 1;
    if (sideWager > 0 || sideBetWin > 0) {
      pStat.sideBetHands += 1;
      if (sideBetWin > 0) pStat.sideBetWins += 1;
      pStat.sideBetGrossWin += sideBetWin;
      pStat.sideBetNet += sideBetWin - sideWager;
    }
    if ((h.sideBetPairWon || 0) > 0) pStat.pairWins += 1;
    if ((h.sideBetPlus3Won || 0) > 0) pStat.plus3Wins += 1;
    if (netDelta > pStat.bestSingleWin) pStat.bestSingleWin = netDelta;
    pStat.grossWager += totalWager;
    pStat.grossPayout += totalPayout;
    pStat.netCoinsDelta += netDelta;
    perPlayerStats.set(pid, pStat);
  }

  target.seats = target.seats.map((s, idx) => ({
    ...s,
    seatIndex: idx,
    isReady: false,
  }));

  target.roundsPlayed += 1;
  recordOwnerAnalyticsDelta(rootState, {
    rounds: 1,
    tokensPaidOut: roundNetDealerPayout,
  });

  if (target.mode === "tournament" && target.tournament) {
    evaluateAndSettleTournamentElimination(rootState, target);
  }

  const dealerReshuffled = (target.shuffleSeq || 0) > prevShuffleSeq;
  const effectiveShuffleBufferMs =
    reshuffleOffsetMs > 0 || dealerReshuffled ? RESHUFFLE_TURN_OFFSET_MS : 0;
  target.phase = "settled";
  target.currentTurnSeatIndex = -1;
  target.phaseStartElapsedSec = rootState.elapsedSeconds;
  target.turnDeadlineMs = null;
  armBetDeadlineIfNeeded(rootState, target, {
    forceReset: true,
    postSettlementBufferMs: POST_SETTLEMENT_BET_BUFFER_MS + effectiveShuffleBufferMs,
  });
  target.lastSettlementUnit = buildSettlementUnit(rootState, target, perPlayerStats);
  const nowTimestamp = deterministicTimestampMs(rootState);
  const summaryObj: RoomRoundSummary = {
    roundId: target.lastSettlementUnit.settlementUnitId,
    timestamp: nowTimestamp,
    winnings,
    seatResults,
    dealerScore: dScore,
  };
  target.lastRoundSummary = summaryObj;
  target.roundHistory = [summaryObj, ...(target.roundHistory || [])].slice(0, 50);

  if (!Array.isArray(rootState.matchSettledRounds)) {
    rootState.matchSettledRounds = [];
  }
  const compactSeatResults = seatResults.map(({ playerAvatar: _avatar, ...rest }) => rest);
  const archivedRoundPayload = {
    roundId: summaryObj.roundId,
    tableId: getTargetTableId(target),
    tableName: isSubTable(target) ? target.name : "Table #1",
    tableMode: target.mode,
    tableMinBet: target.minBet,
    timestamp: nowTimestamp,
    dealerScore: dScore,
    winnings,
    seatResults: compactSeatResults,
    settlementUnit: target.lastSettlementUnit,
  };
  rootState.matchSettledRounds = [
    ...rootState.matchSettledRounds,
    archivedRoundPayload,
  ].slice(-100);
  recordSettledRoundToPlayerCareer(rootState, archivedRoundPayload);

  if (isSubTable(target)) {
    if (target.status === "closing") {
      if (isPrivateBankrollRegularTable(target)) {
        settleAndClosePrivateRegularTable(rootState, target, broadcasts, "table_closed");
      } else {
        if (target.houseId !== "system" && target.liquidity > 0) {
          const unbackedBase = Math.max(0, target.initialLiquidity - (target.stakedFromWallet || 0));
          const redeemable = Math.max(0, target.liquidity - unbackedBase);
          target.liquidity = 0;
          target.stakedFromWallet = 0;
          if (redeemable > 0) {
            syncPlayerRegularBalanceAcrossTables(
              rootState,
              target.houseId,
              (rootState.walletCoins[target.houseId] || 0) + redeemable
            );
          }
        }
        target.seats = target.seats.map((s) => ({
          ...s,
          playerId: null,
          hand: null,
          isReady: false,
        }));
        target.status = "closed";
      }
    } else if (target.houseId !== "system" && target.mode === "regular" && target.liquidity <= 0) {
      target.status = "paused";
    } else {
      target.status = "waiting";
    }
  }

  broadcasts.push({
    type: "round:settled",
    tableId: getTargetTableId(target),
    dealerScore: dScore,
    balances: target.balances,
    walletCoins: rootState.walletCoins,
    settlementUnit: target.lastSettlementUnit,
    lastRoundSummary: target.lastRoundSummary,
  });
}
