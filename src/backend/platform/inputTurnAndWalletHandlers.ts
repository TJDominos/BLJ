import type { TickContext } from "@randseed/server-sdk";
import { gameRules } from "../../config/gameRules";
import { validateGuardedHumanAction } from "./actionGuards";
import {
  DAILY_FREE_COINS,
  DEFAULT_GAME_COINS,
  normalizeClaimDayKey,
  sanitizeAvatarForState,
} from "./constantsAndTime";
import { advanceTurnOrSettle } from "./dealAndTurnFlow";
import {
  calculateHandScore,
  drawCardFromShoe,
  isSubTable,
  resolveTableTarget,
} from "./deckAndScoring";
import {
  type InputApplyOutcome,
  handleHostAndMetaTableAction,
} from "./inputHostTableHandlers";
import { handleSeatAndBetAction } from "./inputSeatAndBetHandlers";
import { hasPersistenceAdapterRegistered } from "./platformLedgerStore";
import { recordOwnerAnalyticsDelta } from "./platformOwnerAnalytics";
import {
  ensureWelcomeBonusRecordedInHistory,
  recordPlayerDailyCoinClaim,
} from "./platformPurchaseHistoryLedger";
import { isStandingsCollectionDisabled } from "./platformSchemasAndProfiles";
import {
  computePlayerTotalAccountCoinsInRoom,
  getSynchronousDurableWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import { armTurnDeadline, RESHUFFLE_TURN_OFFSET_MS } from "./roomClockDeadlines";
import { recordSeatAction } from "./seatActionHelper";
import {
  extendActiveTurnGraceForPlayer,
  isPrivateBankrollRegularTable,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import type {
  BlackjackHostCommand,
  BlackjackPlayerInput,
  RoomSeatState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

const NON_WALLET_ACTIONS = new Set([
  "record_visit",
  "refresh_owner_report",
  "refresh_purchase_history",
  "load_history_page",
  "verify_table_code",
  "leave_seat",
  "ready_next",
  "start_game",
  "pause_table",
  "resume_table",
  "update_table_settings",
  "hit",
  "stand",
]);

function handleTurnHandAction(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  target: TableExecutionTarget,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[]
): InputApplyOutcome | null {
  if (
    data.action !== "hit" &&
    data.action !== "stand" &&
    data.action !== "double_down" &&
    data.action !== "split" &&
    data.action !== "buy_insurance"
  ) {
    return null;
  }

  if (target.phase !== "playing") {
    return { status: "rejected", code: "INVALID_PHASE" };
  }
  if (target.currentTurnSeatIndex !== data.seatIndex) {
    return { status: "rejected", code: "NOT_YOUR_TURN" };
  }
  const seat = target.seats[data.seatIndex];
  if (!seat || seat.playerId !== playerId || !seat.hand) {
    return { status: "rejected", code: "NOT_YOUR_TURN" };
  }

  if (data.action === "hit") {
    const prevSeq = target.shuffleSeq || 0;
    const card = drawCardFromShoe(target);
    seat.hand.cards.push(card);
    seat.hand.score = calculateHandScore(seat.hand.cards);
    recordSeatAction(seat, "hit");
    const reshuffled = (target.shuffleSeq || 0) > prevSeq;
    const reshuffleOffsetMs = reshuffled ? RESHUFFLE_TURN_OFFSET_MS : 0;
    target.phaseStartElapsedSec = ctx.elapsedSeconds + (reshuffled ? 3.5 : 0);

    if (seat.hand.score > 21) {
      seat.hand.status = "busted";
      advanceTurnOrSettle(state, target, broadcasts, reshuffleOffsetMs);
    } else if (seat.hand.score === 21) {
      seat.hand.status = "stood";
      advanceTurnOrSettle(state, target, broadcasts, reshuffleOffsetMs);
    } else {
      armTurnDeadline(state, target, reshuffleOffsetMs);
    }
    return { status: "applied" };
  }

  if (data.action === "stand") {
    seat.hand.status = "stood";
    recordSeatAction(seat, "stand");
    advanceTurnOrSettle(state, target, broadcasts);
    return { status: "applied" };
  }

  if (data.action === "double_down") {
    if (seat.hand.cards.length !== 2) {
      return { status: "rejected", code: "CANNOT_DOUBLE" };
    }
    const extraBet = seat.hand.bet;
    if ((target.balances[playerId] || 0) < extraBet) {
      return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
    }
    target.balances[playerId] -= extraBet;
    if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
      target.liquidity += extraBet;
    }
    if (target.mode === "regular" && !isPrivateBankrollRegularTable(target)) {
      syncPlayerRegularBalanceAcrossTables(state, playerId, target.balances[playerId]);
    }
    seat.hand.bet += extraBet;
    seat.hand.isDoubled = true;
    recordSeatAction(seat, "double", extraBet);
    const prevSeq = target.shuffleSeq || 0;
    const card = drawCardFromShoe(target);
    const reshuffled = (target.shuffleSeq || 0) > prevSeq;
    seat.hand.cards.push(card);
    seat.hand.score = calculateHandScore(seat.hand.cards);
    seat.hand.status = seat.hand.score > 21 ? "busted" : "stood";
    advanceTurnOrSettle(
      state,
      target,
      broadcasts,
      reshuffled ? RESHUFFLE_TURN_OFFSET_MS : 0
    );
    return { status: "applied" };
  }

  if (data.action === "split") {
    if (
      seat.hand.cards.length !== 2 ||
      seat.hand.cards[0].value !== seat.hand.cards[1].value
    ) {
      return { status: "rejected", code: "CANNOT_SPLIT" };
    }
    const splitBet = seat.hand.bet;
    const origIdx = seat.originalSeatIndex ?? seat.seatIndex;
    const currentSplitCount = target.seats.filter(
      (s) => (s.originalSeatIndex ?? s.seatIndex) === origIdx
    ).length;
    if (currentSplitCount >= 4) {
      return { status: "rejected", code: "CANNOT_SPLIT" };
    }
    if ((target.balances[playerId] || 0) < splitBet) {
      return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
    }

    target.balances[playerId] -= splitBet;
    if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
      target.liquidity += splitBet;
    }
    if (target.mode === "regular" && !isPrivateBankrollRegularTable(target)) {
      syncPlayerRegularBalanceAcrossTables(state, playerId, target.balances[playerId]);
    }
    const [c1, c2] = seat.hand.cards;
    const isSplittingAces = c1.value === "A" && c2.value === "A";
    const autoStandSplitAces = isSplittingAces && !gameRules.hitSplitAces;
    const prevSeq = target.shuffleSeq || 0;
    const newC1 = drawCardFromShoe(target);
    const newC2 = drawCardFromShoe(target);
    const reshuffled = (target.shuffleSeq || 0) > prevSeq;
    const reshuffleOffsetMs = reshuffled ? RESHUFFLE_TURN_OFFSET_MS : 0;

    seat.originalSeatIndex = origIdx;
    seat.hand.cards = [c1, newC1];
    seat.hand.score = calculateHandScore(seat.hand.cards);
    recordSeatAction(seat, "split", splitBet);
    if (autoStandSplitAces || seat.hand.score === 21) {
      seat.hand.status = "stood";
    }

    const splitScore = calculateHandScore([c2, newC2]);
    const splitSeat: RoomSeatState = {
      seatIndex: data.seatIndex + 1,
      playerId,
      isReady: true,
      isSplitHand: true,
      ...(seat.isAgentSeat ? { isAgentSeat: true } : {}),
      originalSeatIndex: origIdx,
      lastAction: { kind: "split", seq: 1, amount: splitBet },
      hand: {
        cards: [c2, newC2],
        bet: splitBet,
        insuranceBet: 0,
        sideBets: { pair: 0, twentyOnePlusThree: 0 },
        sideBetPairWon: 0,
        sideBetPlus3Won: 0,
        score: splitScore,
        status: autoStandSplitAces || splitScore === 21 ? "stood" : "playing",
      },
    };

    target.seats.splice(data.seatIndex + 1, 0, splitSeat);
    target.seats.forEach((s, idx) => {
      if (
        idx > data.seatIndex + 1 &&
        typeof s.originalSeatIndex === "number" &&
        s.originalSeatIndex > data.seatIndex
      ) {
        s.originalSeatIndex += 1;
      }
      s.seatIndex = idx;
    });

    target.turnOrder = target.turnOrder.map((idx) => (idx > data.seatIndex ? idx + 1 : idx));
    const curOrderPos = target.turnOrder.indexOf(data.seatIndex);
    if (curOrderPos >= 0) {
      target.turnOrder.splice(curOrderPos + 1, 0, data.seatIndex + 1);
    } else {
      target.turnOrder.push(data.seatIndex + 1);
    }

    if (seat.hand.status !== "playing") {
      advanceTurnOrSettle(state, target, broadcasts, reshuffleOffsetMs);
    } else {
      target.phaseStartElapsedSec = ctx.elapsedSeconds + (reshuffled ? 3.5 : 0);
      armTurnDeadline(state, target, reshuffleOffsetMs);
    }
    return { status: "applied" };
  }

  if (data.action === "buy_insurance") {
    if (
      target.dealerHand?.cards[0]?.value !== "A" ||
      seat.hand.cards.length !== 2 ||
      seat.isSplitHand ||
      seat.hand.insuranceBet !== 0
    ) {
      return { status: "rejected", code: "CANNOT_INSURE" };
    }
    const insCost = seat.hand.bet / 2;
    if ((target.balances[playerId] || 0) < insCost) {
      return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
    }
    target.balances[playerId] -= insCost;
    if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
      target.liquidity += insCost;
    }
    if (target.mode === "regular" && !isPrivateBankrollRegularTable(target)) {
      syncPlayerRegularBalanceAcrossTables(state, playerId, target.balances[playerId]);
    }
    seat.hand.insuranceBet = insCost;
    recordSeatAction(seat, "insurance", insCost);
    target.phaseStartElapsedSec = ctx.elapsedSeconds;
    armTurnDeadline(state, target);
    return { status: "applied" };
  }

  return null;
}

export function applyAuthoritativePlayerInput(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[],
  actionSchemaId?: string
): InputApplyOutcome {
  if (!data || typeof data !== "object" || typeof data.action !== "string") {
    return { status: "rejected", code: "INVALID_INPUT" };
  }

  const preconditionRejection = validateGuardedHumanAction(
    state,
    playerId,
    data,
    actionSchemaId
  );
  if (preconditionRejection) {
    return preconditionRejection;
  }

  if (state.disconnectedAtElapsedSec![playerId] !== undefined) {
    delete state.disconnectedAtElapsedSec![playerId];
    if (state.disconnectedAtServerTimeMs) {
      delete state.disconnectedAtServerTimeMs[playerId];
    }
    if (state.disconnectedSeatEvictedByPlayer) {
      delete state.disconnectedSeatEvictedByPlayer[playerId];
    }
    extendActiveTurnGraceForPlayer(state, playerId);
  }
  if (!state.players.includes(playerId)) {
    state.players.push(playerId);
  }
  if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
  if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
  if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};

  if (typeof state.walletCoins[playerId] !== "number") {
    const syncLoaded = getSynchronousDurableWallet(playerId, state.matchId);
    if (syncLoaded.status === "read_failed") {
      state.walletCoins[playerId] = 0;
      state.durableWalletLoadedByPlayer[playerId] = false;
      state.walletSyncStateByPlayer[playerId] = "unverified";
    } else {
      if (!state.lastPersistedWalletCoinsByPlayer) state.lastPersistedWalletCoinsByPlayer = {};
      state.walletCoins[playerId] = syncLoaded.walletCoins;
      state.durableWalletLoadedByPlayer[playerId] = true;
      state.walletSyncStateByPlayer[playerId] = "verified";
      state.lastPersistedWalletCoinsByPlayer[playerId] = syncLoaded.walletCoins;
      if (syncLoaded.lastDailyClaimDay) {
        state.lastDailyClaimDayByPlayer[playerId] = syncLoaded.lastDailyClaimDay;
      }
      if (syncLoaded.status === "confirmed_new") {
        if (!state.walletNewlyCreatedByPlayer) state.walletNewlyCreatedByPlayer = {};
        state.walletNewlyCreatedByPlayer[playerId] = true;
        ensureWelcomeBonusRecordedInHistory(state, playerId);
        state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
        state.totalTokensClaimed = (state.totalTokensClaimed || 0) + DEFAULT_GAME_COINS;
        recordOwnerAnalyticsDelta(state, {
          users: 1,
          tokensIssued: DEFAULT_GAME_COINS,
          tokensClaimed: DEFAULT_GAME_COINS,
        });
        persistRoomWalletsToDurableStore(state, [playerId]);
      }
    }
  }
  if (state.mode === "regular" && typeof state.balances[playerId] !== "number") {
    state.balances[playerId] = state.walletCoins[playerId];
  }

  if (data.action === "sync_profile") {
    const hasLocalAdapter = hasPersistenceAdapterRegistered();
    const allowClientProfileOverride = hasLocalAdapter || !process.env.PLATFORM_PLAYERS_URL;
    if (allowClientProfileOverride) {
      if (typeof data.name === "string" && data.name.trim()) {
        state.playerNames![playerId] = data.name.trim().slice(0, 120);
      }
      const cleanAvatar = sanitizeAvatarForState(data.avatar);
      if (cleanAvatar) {
        state.playerAvatars![playerId] = cleanAvatar;
      }
    }
    if (
      hasLocalAdapter &&
      state.walletSyncStateByPlayer[playerId] !== "unverified" &&
      typeof data.restoredLastDailyClaimDay === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(data.restoredLastDailyClaimDay.trim()) &&
      !state.lastDailyClaimDayByPlayer[playerId]
    ) {
      state.lastDailyClaimDayByPlayer[playerId] = data.restoredLastDailyClaimDay.trim();
      persistRoomWalletsToDurableStore(state, [playerId]);
    }
    if (
      hasLocalAdapter &&
      isStandingsCollectionDisabled() &&
      state.walletSyncStateByPlayer[playerId] !== "unverified" &&
      !state.durableWalletLoadedByPlayer[playerId] &&
      typeof data.restoredWalletCoins === "number" &&
      Number.isFinite(data.restoredWalletCoins) &&
      data.restoredWalletCoins >= 0
    ) {
      const currentTotal = computePlayerTotalAccountCoinsInRoom(state, playerId);
      const currentLiquid = state.walletCoins[playerId] ?? DEFAULT_GAME_COINS;
      if (currentTotal === currentLiquid && currentLiquid === DEFAULT_GAME_COINS) {
        const restored = Math.min(100_000_000, Math.max(0, Math.round(data.restoredWalletCoins)));
        syncPlayerRegularBalanceAcrossTables(state, playerId, restored);
        state.durableWalletLoadedByPlayer[playerId] = true;
        persistRoomWalletsToDurableStore(state, [playerId]);
      }
    }
    for (const ct of Object.values(state.customTables!)) {
      if (ct.houseId === playerId) {
        if (state.playerNames![playerId]) ct.houseName = state.playerNames![playerId];
        if (state.playerAvatars![playerId]) ct.houseAvatar = state.playerAvatars![playerId];
      }
    }
    return { status: "applied" };
  }

  if (
    state.walletSyncStateByPlayer[playerId] === "unverified" &&
    !NON_WALLET_ACTIONS.has(data.action)
  ) {
    return { status: "rejected", code: "WALLET_SYNC_PENDING" };
  }

  if (data.action === "claim_refill") {
    const resolvedClaimDay = normalizeClaimDayKey(data.claimDay);
    const alreadyClaimedDay = state.lastDailyClaimDayByPlayer[playerId];
    if (alreadyClaimedDay && alreadyClaimedDay >= resolvedClaimDay) {
      return { status: "rejected", code: "DAILY_CLAIM_ALREADY_USED" };
    }
    const currentWallet = Math.max(0, Math.round(state.walletCoins[playerId] ?? 0));
    const nextWallet = currentWallet + DAILY_FREE_COINS;
    syncPlayerRegularBalanceAcrossTables(state, playerId, nextWallet);
    state.lastDailyClaimDayByPlayer[playerId] = resolvedClaimDay;
    state.durableWalletLoadedByPlayer[playerId] = true;
    state.totalTokensIssued = (state.totalTokensIssued || 0) + DAILY_FREE_COINS;
    state.totalTokensClaimed = (state.totalTokensClaimed || 0) + DAILY_FREE_COINS;
    state.totalRefillsCount = (state.totalRefillsCount || 0) + 1;
    recordOwnerAnalyticsDelta(state, {
      refills: 1,
      tokensIssued: DAILY_FREE_COINS,
      tokensClaimed: DAILY_FREE_COINS,
    });
    persistRoomWalletsToDurableStore(state, [playerId]);
    recordPlayerDailyCoinClaim(state, playerId, resolvedClaimDay, DAILY_FREE_COINS);
    broadcasts.push({
      type: "player:coins_refilled",
      playerId,
      amount: DAILY_FREE_COINS,
      claimDay: resolvedClaimDay,
    });
    return { status: "applied" };
  }

  if (data.action === "buy_coins") {
    return { status: "rejected", code: "CREATOR_API_NOT_CONFIGURED" };
  }

  const hostOutcome = handleHostAndMetaTableAction(state, ctx, playerId, data, broadcasts);
  if (hostOutcome) return hostOutcome;

  const target = resolveTableTarget(state, "tableId" in data ? data.tableId : undefined);
  if (!target) {
    return { status: "rejected", code: "TABLE_NOT_FOUND" };
  }
  if (isSubTable(target) && (target.status === "closed" || target.status === "paused")) {
    return { status: "rejected", code: "TABLE_UNAVAILABLE" };
  }
  if (
    isSubTable(target) &&
    target.tableCode &&
    target.houseId !== playerId &&
    data.action !== "join_seat" &&
    data.action !== "leave_seat"
  ) {
    const isUnlocked = Boolean(state.unlockedTablesByPlayer?.[playerId]?.includes(target.id));
    const isSeated = target.seats.some((s) => s.playerId === playerId);
    if (!isUnlocked && !isSeated) {
      return { status: "rejected", code: "INVALID_TABLE_CODE" };
    }
  }

  const seatOutcome = handleSeatAndBetAction(state, target, playerId, data, broadcasts);
  if (seatOutcome) return seatOutcome;

  const turnOutcome = handleTurnHandAction(state, ctx, target, playerId, data, broadcasts);
  if (turnOutcome) return turnOutcome;

  return { status: "rejected", code: "UNKNOWN_ACTION" };
}
