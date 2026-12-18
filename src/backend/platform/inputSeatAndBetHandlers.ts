import { DEFAULT_TOURNAMENT_STARTING_CHIPS, isDegradedServerPlayerName, sanitizeAvatarForState, shouldAcceptServerPlayerName } from "./constantsAndTime";
import { ACTION_PRECONDITION_FAILED_CODE, resolveGuardedDealSeatIndices, resolveGuardedSitSeatIndex } from "./actionGuards";
import { dealInitialCards } from "./dealAndTurnFlow";
import { isSubTable } from "./deckAndScoring";
import type { InputApplyOutcome } from "./inputHostTableHandlers";
import { hasPersistenceAdapterRegistered } from "./platformLedgerStore";
import { persistRoomWalletsToDurableStore } from "./platformWalletLedger";
import { armBetDeadlineIfNeeded } from "./roomClockDeadlines";
import { recordSeatAction } from "./seatActionHelper";
import { isPrivateBankrollRegularTable, mapSeatIndexBeforePreparingSettledTable, prepareNextBettingPhaseIfSettled, settleAndCashOutPrivatePlayer, syncPlayerRegularBalanceAcrossTables } from "./tableAndBankrollHelpers";
import type { BlackjackPlayerInput, RoomSeatState, RoyalBlackjackRoomState, TableExecutionTarget } from "./types";

export function handleSeatAndBetAction(
  state: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[]
): InputApplyOutcome | null {
  if (data.action === "ready_next" || data.action === "unlock_table_balance") {
    prepareNextBettingPhaseIfSettled(state, target);
    if (
      data.action === "unlock_table_balance" &&
      isSubTable(target) &&
      isPrivateBankrollRegularTable(target)
    ) {
      if (target.phase === "betting" && !target.seats.some((s) => s.playerId === playerId)) {
        settleAndCashOutPrivatePlayer(state, target, playerId, broadcasts, "leave_table");
      }
    }
    return { status: "applied" };
  }

  if (data.action === "table_buy_in") {
    if (!isSubTable(target) || !isPrivateBankrollRegularTable(target)) {
      return { status: "rejected", code: "UNSUPPORTED_TABLE" };
    }
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase !== "betting") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const amt = Math.max(0, Math.round(Number(data.amount) || 0));
    if (amt < target.minBet) {
      return { status: "rejected", code: "INVALID_AMOUNT" };
    }
    const walletBal = state.walletCoins[playerId] ?? 0;
    if (walletBal < amt) {
      return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
    }
    syncPlayerRegularBalanceAcrossTables(state, playerId, walletBal - amt);
    target.balances[playerId] = (target.balances[playerId] || 0) + amt;
    if (!target.buyInsByPlayer) target.buyInsByPlayer = {};
    target.buyInsByPlayer[playerId] = (target.buyInsByPlayer[playerId] || 0) + amt;
    persistRoomWalletsToDurableStore(state, [playerId]);
    return { status: "applied" };
  }

  if (data.action === "join_seat") {
    const guardedJoinIdx = resolveGuardedSitSeatIndex(target, data.seatIndex, data.actionGuard);
    const mappedJoinSeatIndex = mapSeatIndexBeforePreparingSettledTable(target, guardedJoinIdx);
    prepareNextBettingPhaseIfSettled(state, target);
    const allowClientProfileOnSeat =
      hasPersistenceAdapterRegistered() ||
      !process.env.PLATFORM_PLAYERS_URL ||
      isDegradedServerPlayerName(state.playerNames?.[playerId], playerId);
    if (
      allowClientProfileOnSeat &&
      typeof data.playerName === "string" &&
      shouldAcceptServerPlayerName(state.playerNames?.[playerId], data.playerName, playerId)
    ) {
      state.playerNames![playerId] = data.playerName.trim().slice(0, 120);
    }
    const cleanAvatar = allowClientProfileOnSeat
      ? sanitizeAvatarForState(data.playerAvatar)
      : undefined;
    if (cleanAvatar) {
      state.playerAvatars![playerId] = cleanAvatar;
    }
    if (isSubTable(target) && target.tableCode && target.houseId !== playerId) {
      const isUnlocked = state.unlockedTablesByPlayer![playerId]?.includes(target.id);
      const submitted = typeof data.tableCode === "string" ? data.tableCode.trim() : "";
      if (!isUnlocked && submitted !== target.tableCode.trim()) {
        return { status: "rejected", code: "INVALID_TABLE_CODE" };
      }
      if (!isUnlocked) {
        if (!state.unlockedTablesByPlayer![playerId]) {
          state.unlockedTablesByPlayer![playerId] = [];
        }
        state.unlockedTablesByPlayer![playerId].push(target.id);
      }
    }
    const allowMidRoundSit =
      target.mode === "regular" &&
      (target.phase === "playing" || target.phase === "dealer_turn");
    if (target.phase !== "betting" && !allowMidRoundSit) {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const seat = target.seats[mappedJoinSeatIndex];
    if (!seat || seat.isSplitHand) {
      return { status: "rejected", code: "INVALID_SEAT" };
    }
    if (seat.playerId === playerId) {
      return { status: "applied" };
    }
    if (seat.playerId !== null) {
      return { status: "rejected", code: "SEAT_TAKEN" };
    }

    const isAgentJoin = data.seatRole === "agent";
    const existingHumanSeat = target.seats.some(
      (s) => s.playerId === playerId && !s.isSplitHand && !s.isAgentSeat
    );
    const existingAgentSeat = target.seats.some(
      (s) => s.playerId === playerId && !s.isSplitHand && s.isAgentSeat === true
    );
    const alreadySeatedAtTarget = existingHumanSeat || existingAgentSeat;

    if (target.mode === "tournament" && target.tournament) {
      if (alreadySeatedAtTarget) {
        return { status: "rejected", code: "ALREADY_SEATED" };
      }
      const ticketPriceCoins = Math.max(0, target.tournament.ticketPrice || 100);
      const lockedAllowance = Math.max(
        100,
        target.tournament.startingChips || DEFAULT_TOURNAMENT_STARTING_CHIPS
      );
      const playerWallet = state.walletCoins[playerId] ?? 0;
      if ((target.balances[playerId] || 0) <= 0) {
        if (playerWallet < ticketPriceCoins) {
          return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
        }
        syncPlayerRegularBalanceAcrossTables(
          state,
          playerId,
          playerWallet - ticketPriceCoins
        );
        target.prizePoolCoins += ticketPriceCoins;
        target.balances[playerId] = lockedAllowance;
      }
      if (!Array.isArray(target.tournamentParticipants)) {
        target.tournamentParticipants = [];
      }
      if (!target.tournamentParticipants.includes(playerId)) {
        target.tournamentParticipants.push(playerId);
      }
      seat.playerId = playerId;
      seat.seatedAtElapsedSec = state.elapsedSeconds;
      if (isAgentJoin) {
        seat.isAgentSeat = true;
      } else {
        delete seat.isAgentSeat;
      }
    } else if (isSubTable(target) && isPrivateBankrollRegularTable(target)) {
      if (isAgentJoin) {
        if (existingAgentSeat) return { status: "rejected", code: "AGENT_SEAT_LIMIT_REACHED" };
      } else if (existingHumanSeat) {
        return { status: "rejected", code: "ALREADY_SEATED" };
      }
      const hasActiveStack =
        typeof target.balances[playerId] === "number" && target.balances[playerId] > 0;
      if (!hasActiveStack) {
        const playerWallet = state.walletCoins[playerId] ?? 0;
        const defaultBuyIn = Math.min(playerWallet, Math.max(target.minBet * 10, target.minBet));
        const requestedBuyIn =
          typeof data.buyInAmount === "number" && Number.isFinite(data.buyInAmount)
            ? Math.round(data.buyInAmount)
            : defaultBuyIn;
        if (requestedBuyIn < target.minBet) {
          return { status: "rejected", code: "INVALID_BUY_IN" };
        }
        if (playerWallet < requestedBuyIn) {
          return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
        }
        syncPlayerRegularBalanceAcrossTables(state, playerId, playerWallet - requestedBuyIn);
        target.balances[playerId] = requestedBuyIn;
        if (!target.buyInsByPlayer) target.buyInsByPlayer = {};
        target.buyInsByPlayer[playerId] = (target.buyInsByPlayer[playerId] || 0) + requestedBuyIn;
        persistRoomWalletsToDurableStore(state, [playerId]);
      }
      seat.playerId = playerId;
      seat.seatedAtElapsedSec = state.elapsedSeconds;
      if (isAgentJoin) {
        seat.isAgentSeat = true;
      } else {
        delete seat.isAgentSeat;
      }
    } else {
      if (isAgentJoin) {
        if (existingAgentSeat) return { status: "rejected", code: "AGENT_SEAT_LIMIT_REACHED" };
      } else if (existingHumanSeat) {
        return { status: "rejected", code: "ALREADY_SEATED" };
      }
      seat.playerId = playerId;
      seat.seatedAtElapsedSec = state.elapsedSeconds;
      if (isAgentJoin) {
        seat.isAgentSeat = true;
      } else {
        delete seat.isAgentSeat;
      }
      if (typeof target.balances[playerId] !== "number") {
        target.balances[playerId] = state.walletCoins[playerId] ?? 0;
      }
    }
    seat.isReady = false;
    seat.hand = null;
    delete seat.lastAction;
    if (!alreadySeatedAtTarget) {
      target.visits = (target.visits ?? 1) + 1;
    }
    armBetDeadlineIfNeeded(state, target);
    return { status: "applied" };
  }

  if (data.action === "leave_seat") {
    const rawLeaveIndices: number[] | null =
      Array.isArray(data.seatIndices) && data.seatIndices.length > 0
        ? data.seatIndices.map((idx) => mapSeatIndexBeforePreparingSettledTable(target, idx))
        : typeof data.seatIndex === "number"
        ? [mapSeatIndexBeforePreparingSettledTable(target, data.seatIndex)]
        : null;
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.mode === "tournament") {
      return { status: "rejected", code: "TOURNAMENT_LOCKED" };
    }
    const isMidRoundRegular =
      target.mode === "regular" &&
      (target.phase === "playing" || target.phase === "dealer_turn");
    if (target.phase !== "betting" && !isMidRoundRegular) {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const indicesToLeave = rawLeaveIndices
      ? Array.from(new Set(rawLeaveIndices.filter((idx) => idx >= 0)))
      : target.seats
          .map((s, idx) => (s.playerId === playerId ? idx : -1))
          .filter((idx) => idx >= 0);

    const isPrivateSession = isPrivateBankrollRegularTable(target);
    let leftAny = false;
    let blockedByActiveHand = false;
    for (const sIdx of indicesToLeave) {
      const seat = target.seats[sIdx];
      if (seat && seat.playerId === playerId) {
        if (isMidRoundRegular && seat.hand) {
          blockedByActiveHand = true;
          continue;
        }
        if (seat.hand && seat.hand.bet > 0) {
          const refund =
            seat.hand.bet +
            (seat.hand.sideBets?.pair || 0) +
            (seat.hand.sideBets?.twentyOnePlusThree || 0);
          target.balances[playerId] = (target.balances[playerId] || 0) + refund;
          if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
            target.liquidity = Math.max(0, target.liquidity - refund);
          }
          if (target.mode === "regular" && !isPrivateSession) {
            syncPlayerRegularBalanceAcrossTables(state, playerId, target.balances[playerId]);
          }
        }
        seat.playerId = null;
        seat.isReady = false;
        seat.hand = null;
        delete seat.isAgentSeat;
        delete seat.seatedAtElapsedSec;
        delete seat.betDeadlineMs;
        delete seat.lastAction;
        leftAny = true;
      }
    }
    if (isSubTable(target) && isPrivateSession) {
      const settled = settleAndCashOutPrivatePlayer(
        state,
        target,
        playerId,
        broadcasts,
        "leave_table"
      );
      if (settled) leftAny = true;
    }
    if (leftAny) {
      armBetDeadlineIfNeeded(state, target);
      return { status: "applied" };
    }
    return { status: "rejected", code: blockedByActiveHand ? "INVALID_PHASE" : "NOT_SEATED" };
  }

  if (data.action === "place_bet" || data.action === "place_bets") {
    const rawSeatIndices: number[] =
      data.action === "place_bets"
        ? Array.isArray(data.seatIndices)
          ? data.seatIndices
          : []
        : Array.isArray(data.seatIndices) && data.seatIndices.length > 0
        ? data.seatIndices
        : typeof data.seatIndex === "number"
        ? [data.seatIndex]
        : [];

    const guardedResolved = resolveGuardedDealSeatIndices(
      target,
      rawSeatIndices,
      data.actionGuard
    );
    const baseIndices = guardedResolved ?? rawSeatIndices;
    const mappedRawIndices = baseIndices.map((idx) =>
      mapSeatIndexBeforePreparingSettledTable(target, idx)
    );
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase !== "betting") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }

    const seatIndices = Array.from(
      new Set(
        mappedRawIndices
          .map((idx) => Math.trunc(Number(idx)))
          .filter((idx) => Number.isSafeInteger(idx) && idx >= 0)
      )
    );

    if (seatIndices.length === 0) {
      return { status: "rejected", code: "INVALID_SEAT" };
    }

    const targetSeats: RoomSeatState[] = [];
    for (const sIdx of seatIndices) {
      const seat = target.seats[sIdx];
      if (!seat || seat.isSplitHand) return { status: "rejected", code: "INVALID_SEAT" };
      if (seat.playerId && seat.playerId !== playerId) {
        return { status: "rejected", code: "SEAT_TAKEN" };
      }
      if (!seat.playerId && target.mode !== "regular") {
        return { status: "rejected", code: "NOT_SEATED" };
      }
      if (seat.isReady) {
        return {
          status: "rejected",
          code: data.actionGuard ? ACTION_PRECONDITION_FAILED_CODE : "ALREADY_READY",
        };
      }
      targetSeats.push(seat);
    }

    const isAgentBet = data.seatRole === "agent";
    const emptyTargetSeats = targetSeats.filter((s) => !s.playerId);
    if (emptyTargetSeats.length > 0) {
      const existingHumanSeats = target.seats.filter(
        (s) => s.playerId === playerId && !s.isSplitHand && !s.isAgentSeat
      ).length;
      const existingAgentSeats = target.seats.filter(
        (s) => s.playerId === playerId && !s.isSplitHand && s.isAgentSeat === true
      ).length;
      if (isAgentBet) {
        if (existingAgentSeats + emptyTargetSeats.length > 1) {
          return { status: "rejected", code: "AGENT_SEAT_LIMIT_REACHED" };
        }
      } else if (existingHumanSeats + emptyTargetSeats.length > 1) {
        return { status: "rejected", code: "ALREADY_SEATED" };
      }
    }

    const betAmt = Math.max(
      target.minBet,
      Math.min(target.maxBet, Number(data.amount) || target.minBet)
    );
    const pairAmt = Math.max(0, Number(data.sideBets?.pair ?? data.pairBet) || 0);
    const plus3Amt = Math.max(
      0,
      Number(data.sideBets?.twentyOnePlusThree ?? data.plus3Bet) || 0
    );
    const singleSeatCost = betAmt + pairAmt + plus3Amt;
    const totalNewCost = singleSeatCost * targetSeats.length;

    let totalPrevCost = 0;
    for (const seat of targetSeats) {
      if (seat.playerId === playerId && seat.hand && seat.hand.bet > 0) {
        totalPrevCost +=
          seat.hand.bet +
          (seat.hand.sideBets?.pair || 0) +
          (seat.hand.sideBets?.twentyOnePlusThree || 0);
      }
    }

    const isPrivateSession = isPrivateBankrollRegularTable(target);
    if (target.mode === "regular" && !isPrivateSession) {
      target.balances[playerId] =
        state.walletCoins[playerId] ?? target.balances[playerId] ?? 0;
    }
    const baseBal = target.balances[playerId] || 0;
    const effectiveAvail = baseBal + totalPrevCost;
    if (effectiveAvail < totalNewCost) {
      return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
    }
    if (
      isSubTable(target) &&
      isPrivateSession &&
      target.liquidity < Math.max(0, totalNewCost - totalPrevCost)
    ) {
      return { status: "rejected", code: "HOUSE_INSUFFICIENT_LIQUIDITY" };
    }

    if (
      totalPrevCost > 0 &&
      isSubTable(target) &&
      target.houseId !== "system" &&
      target.mode === "regular"
    ) {
      target.liquidity = Math.max(0, target.liquidity - totalPrevCost);
    }

    target.balances[playerId] = effectiveAvail - totalNewCost;
    if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
      target.liquidity += totalNewCost;
    }
    if (target.mode === "regular" && !isPrivateSession) {
      syncPlayerRegularBalanceAcrossTables(state, playerId, target.balances[playerId]);
    }

    for (const seat of targetSeats) {
      if (!seat.playerId && target.mode === "regular") {
        seat.playerId = playerId;
        seat.seatedAtElapsedSec = state.elapsedSeconds;
        if (isAgentBet) {
          seat.isAgentSeat = true;
        } else {
          delete seat.isAgentSeat;
        }
      }
      seat.isReady = true;
      seat.hand = {
        cards: [],
        bet: betAmt,
        insuranceBet: 0,
        sideBets: {
          pair: pairAmt,
          twentyOnePlusThree: plus3Amt,
        },
        sideBetPairWon: 0,
        sideBetPlus3Won: 0,
        status: "playing",
        score: 0,
      };
      recordSeatAction(seat, "bet", betAmt, pairAmt + plus3Amt);
    }

    const seatedCount = target.seats.filter((s) => s.playerId !== null).length;
    const readyCount = target.seats.filter((s) => s.playerId !== null && s.isReady).length;
    const minSeatsToStart =
      target.mode === "tournament" ? Math.max(2, target.tournament?.minSeats || 2) : 1;

    if (seatedCount >= minSeatsToStart && seatedCount === readyCount) {
      dealInitialCards(state, target, broadcasts);
    } else {
      armBetDeadlineIfNeeded(state, target);
    }
    return { status: "applied" };
  }

  if (data.action === "start_game") {
    if (target.phase === "playing") {
      return { status: "applied" };
    }
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase !== "betting") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const readyCount = target.seats.filter((s) => s.playerId !== null && s.isReady).length;
    const minSeatsToStart =
      target.mode === "tournament" ? Math.max(2, target.tournament?.minSeats || 2) : 1;
    if (readyCount < minSeatsToStart) {
      return { status: "rejected", code: "NO_READY_PLAYERS" };
    }
    if (target.mode === "regular") {
      for (const seat of target.seats) {
        if (seat.playerId && !seat.isReady) {
          if (state.disconnectedAtElapsedSec?.[seat.playerId] !== undefined) {
            continue;
          }
          seat.playerId = null;
          seat.hand = null;
          delete seat.isAgentSeat;
          delete seat.seatedAtElapsedSec;
        }
      }
    }
    dealInitialCards(state, target, broadcasts);
    return { status: "applied" };
  }

  return null;
}
