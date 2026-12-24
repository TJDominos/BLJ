import {
  ChaCha20Rng,
  SdkProtocolError,
  deriveSeedHex,
  isValidSeedHex,
  type InitResult,
  type MatchConfig,
} from "@randseed/server-sdk";
import type { PlayingCard, TournamentSettings } from "../../types/blackjack";
import { gameRules } from "../../config/gameRules";
import {
  DEFAULT_GAME_COINS,
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  computeRoomJoinable,
  formatDefaultOpaquePlayerName,
  resolveConfiguredOwnerPlayerIds,
  sanitizeJson,
} from "./constantsAndTime";
import { shuffleShoeWithVrfRng } from "./deckAndScoring";
import {
  cachedOwnerAnalytics,
  persistedPrimaryRoundHistory,
  persistedRecentSettledRounds,
} from "./platformLedgerStore";
import {
  hydrateOwnerAnalyticsFromPlatform,
  recordOwnerAnalyticsDelta,
} from "./platformOwnerAnalytics";
import {
  applyPlatformPlayerRosterToState,
  fetchPlatformPlayerRoster,
} from "./platformSchemasAndProfiles";
import {
  lastUnverifiedHydrationRetryMsByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import {
  ensureDailyClaimBackfilledInHistory,
  ensureWelcomeBonusRecordedInHistory,
  getCachedPlayerPurchaseHistory,
  mergeCoinPurchaseRecordLists,
  refreshPlayerCoinSummaryInState,
} from "./platformPurchaseHistoryLedger";
import {
  loadDurablePlayerCareerHistory,
  mergeCareerSnapshots,
} from "./platformCareerHistoryLedger";
import type {
  BlackjackCarryover,
  CoinPurchaseRecord,
  OnlineSubTableState,
  PlayerCareerSnapshot,
  RoomSeatState,
  RoyalBlackjackRoomState,
} from "./types";
import { buildCachedRoomPlayerViews } from "./viewProjection";

const LEGACY_FALLBACK_ROOT_SEED_HEX = "0".repeat(64);

export async function initializeRoyalBlackjackRoomState(
  config: MatchConfig
): Promise<InitResult<RoyalBlackjackRoomState>> {
  if (
    config.options !== undefined &&
    config.options !== null &&
    (typeof config.options !== "object" || Array.isArray(config.options))
  ) {
    throw new SdkProtocolError("INVALID_OPTIONS", "options must be a JSON object.");
  }
  const opts = config.options || {};
  if (opts.randomSeed !== undefined && opts.randomSeed !== null && !isValidSeedHex(opts.randomSeed)) {
    throw new SdkProtocolError(
      "INVALID_OPTIONS",
      "options.randomSeed must be a 64-character lowercase hex string."
    );
  }
  if (
    opts.randomSeedIndex !== undefined &&
    opts.randomSeedIndex !== null &&
    (typeof opts.randomSeedIndex !== "number" ||
      !Number.isSafeInteger(opts.randomSeedIndex) ||
      opts.randomSeedIndex < 0)
  ) {
    throw new SdkProtocolError(
      "INVALID_OPTIONS",
      "options.randomSeedIndex must be a non-negative safe integer."
    );
  }
  if (
    opts.seed !== undefined &&
    opts.seed !== null &&
    (typeof opts.seed !== "number" || !Number.isFinite(opts.seed))
  ) {
    throw new SdkProtocolError("INVALID_OPTIONS", "options.seed must be a finite number.");
  }

  const randomSeed = isValidSeedHex(opts.randomSeed)
    ? opts.randomSeed
    : deriveSeedHex(
        LEGACY_FALLBACK_ROOT_SEED_HEX,
        "legacy-options-seed",
        config.gameId || "royal-blackjack",
        config.matchId,
        String(config.matchSeq),
        String(typeof opts.seed === "number" ? opts.seed : 1)
      );
  const randomSeedIndex =
    typeof opts.randomSeedIndex === "number" &&
    Number.isSafeInteger(opts.randomSeedIndex) &&
    opts.randomSeedIndex >= 0
      ? opts.randomSeedIndex
      : undefined;

  const maxSeats = Math.min(7, Math.max(1, Number(opts.maxSeats) || 7));
  const mode = opts.mode === "tournament" ? "tournament" : "regular";
  const minBet = Math.max(1, Number(opts.minBet) || 10);
  const maxBet = Math.max(minBet, Number(opts.maxBet) || 500);
  const actionTimeLimitSec = Math.max(5, Number(opts.actionTimeLimitSec) || 20);
  const disconnectGraceSec = Math.max(
    0,
    Number(opts.disconnectGraceSec ?? DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC)
  );
  const lagGraceSec = Math.max(
    0,
    Number(opts.lagGraceSec ?? DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC)
  );
  const winningRule =
    opts.winningRule === "dealer_wins_ties" ? "dealer_wins_ties" : "standard";
  const order = opts.order === "random" ? "random" : "sequential";

  const carryover = (config.carryover as unknown as BlackjackCarryover | null) || null;
  const tournamentOpts = (opts.tournament as TournamentSettings | undefined) || undefined;
  const initialWallets =
    opts.initialWalletCoins && typeof opts.initialWalletCoins === "object"
      ? (opts.initialWalletCoins as Record<string, number>)
      : {};
  const initialDailyClaims =
    opts.initialDailyClaims && typeof opts.initialDailyClaims === "object"
      ? (opts.initialDailyClaims as Record<string, string>)
      : {};

  const balances: Record<string, number> = { ...(carryover?.balances || {}) };
  const walletCoins: Record<string, number> = {
    ...initialWallets,
    ...(carryover?.walletCoins || {}),
  };
  const lastDailyClaimDayByPlayer: Record<string, string> = {
    ...initialDailyClaims,
    ...(carryover?.lastDailyClaimDayByPlayer || {}),
  };
  const durableWalletLoadedByPlayer: Record<string, boolean> = {};
  const walletSyncStateByPlayer: Record<string, "verified" | "unverified"> = {};
  const lastPersistedWalletCoinsByPlayer: Record<string, number> = {};
  const walletNewlyCreatedByPlayer: Record<string, boolean> = {};
  for (const [pid, val] of Object.entries(walletCoins)) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      durableWalletLoadedByPlayer[pid] = true;
      walletSyncStateByPlayer[pid] = "verified";
      lastPersistedWalletCoinsByPlayer[pid] = Math.round(val);
    }
  }
  const playerNames: Record<string, string> = { ...(carryover?.playerNames || {}) };
  const playerAvatars: Record<string, string> = { ...(carryover?.playerAvatars || {}) };
  let totalTokensIssued = carryover?.totalTokensIssued || 0;
  let totalTokensClaimed = carryover?.totalTokensClaimed || 0;
  const totalTokensPurchased = carryover?.totalTokensPurchased || 0;

  let newUsersInInit = 0;
  const newUserIdsInInit: string[] = [];
  const [walletLoads, careerLoads, prefetchedRoster] = await Promise.all([
    Promise.all(
      config.players.map(async (pid) => {
        const hasExplicitInitialWallet =
          typeof initialWallets[pid] === "number" &&
          Number.isFinite(initialWallets[pid]) &&
          initialWallets[pid] >= 0;
        if (!hasExplicitInitialWallet) {
          return { pid, loaded: await loadDurablePlayerWallet(pid, config.matchId, 1800) };
        }
        return { pid, loaded: null };
      })
    ),
    Promise.all(
      config.players.map(async (pid) => ({
        pid,
        career: await loadDurablePlayerCareerHistory(pid, 600),
      }))
    ),
    fetchPlatformPlayerRoster(750),
  ]);
  const purchaseHistoryByPlayer: Record<string, CoinPurchaseRecord[]> = {};
  if (carryover?.purchaseHistoryByPlayer) {
    for (const [pid, list] of Object.entries(carryover.purchaseHistoryByPlayer)) {
      if (Array.isArray(list) && list.length > 0) {
        purchaseHistoryByPlayer[pid] = mergeCoinPurchaseRecordLists(list);
      }
    }
  }
  for (const pid of config.players) {
    const cached = getCachedPlayerPurchaseHistory(pid);
    const merged = mergeCoinPurchaseRecordLists(cached, purchaseHistoryByPlayer[pid]);
    if (merged.length > 0) {
      purchaseHistoryByPlayer[pid] = merged;
    }
  }
  const standingStatsByPlayer = new Map(
    walletLoads
      .filter((w) => w.loaded?.standingStats)
      .map((w) => [w.pid, w.loaded!.standingStats!])
  );
  const playerCareerByPlayer: Record<string, PlayerCareerSnapshot> = {};
  if (carryover?.playerCareerByPlayer) {
    for (const [pid, snap] of Object.entries(carryover.playerCareerByPlayer)) {
      if (snap && snap.aggregates && Array.isArray(snap.recentRounds)) {
        playerCareerByPlayer[pid] = mergeCareerSnapshots(snap, null, standingStatsByPlayer.get(pid));
      }
    }
  }
  for (const { pid, career } of careerLoads) {
    const standing = standingStatsByPlayer.get(pid);
    if (career || playerCareerByPlayer[pid] || standing) {
      playerCareerByPlayer[pid] = mergeCareerSnapshots(
        career,
        playerCareerByPlayer[pid],
        standing
      );
    }
  }
  for (const { pid, loaded } of walletLoads) {
    const hadCarryoverWallet = typeof walletCoins[pid] === "number";
    if (loaded) {
      if (loaded.status === "found") {
        walletCoins[pid] = loaded.walletCoins;
        durableWalletLoadedByPlayer[pid] = true;
        walletSyncStateByPlayer[pid] = "verified";
        lastPersistedWalletCoinsByPlayer[pid] = loaded.walletCoins;
        if (
          loaded.lastDailyClaimDay &&
          (!lastDailyClaimDayByPlayer[pid] ||
            loaded.lastDailyClaimDay > lastDailyClaimDayByPlayer[pid])
        ) {
          lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
        }
      } else if (loaded.status === "confirmed_new") {
        if (!hadCarryoverWallet) {
          walletCoins[pid] = loaded.walletCoins;
          durableWalletLoadedByPlayer[pid] = true;
          walletSyncStateByPlayer[pid] = "verified";
          lastPersistedWalletCoinsByPlayer[pid] = loaded.walletCoins;
          walletNewlyCreatedByPlayer[pid] = true;
          totalTokensIssued += DEFAULT_GAME_COINS;
          totalTokensClaimed += DEFAULT_GAME_COINS;
          newUsersInInit += 1;
          newUserIdsInInit.push(pid);
        }
        if (
          loaded.lastDailyClaimDay &&
          (!lastDailyClaimDayByPlayer[pid] ||
            loaded.lastDailyClaimDay > lastDailyClaimDayByPlayer[pid])
        ) {
          lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
        }
      } else if (!hadCarryoverWallet) {
        walletCoins[pid] = 0;
        durableWalletLoadedByPlayer[pid] = false;
        walletSyncStateByPlayer[pid] = "unverified";
        lastUnverifiedHydrationRetryMsByPlayer.set(pid, Date.now());
      } else if (
        loaded.lastDailyClaimDay &&
        (!lastDailyClaimDayByPlayer[pid] ||
          loaded.lastDailyClaimDay > lastDailyClaimDayByPlayer[pid])
      ) {
        lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
      }
    }
    if (mode === "regular" && (typeof balances[pid] !== "number" || loaded?.status === "found")) {
      balances[pid] = walletCoins[pid];
    }
    if (!playerNames[pid] || playerNames[pid] === pid) {
      playerNames[pid] = formatDefaultOpaquePlayerName(pid);
    }
  }

  const totalShoeCards = gameRules.deckCount * 52;
  const minRemainingBeforeCutCard = Math.floor(totalShoeCards * (1 - gameRules.shufflePenetration));
  const primaryRng = ChaCha20Rng.fromDerived(randomSeed, "table_1", String(config.matchSeq));
  let deck: PlayingCard[];
  let discardCount: number;

  if (carryover?.deck && carryover.deck.length >= minRemainingBeforeCutCard) {
    deck = carryover.deck.map((c) => ({ suit: c.suit, value: c.value }));
    primaryRng.shuffle(deck);
    discardCount = carryover.discardCount || totalShoeCards - deck.length;
  } else {
    deck = shuffleShoeWithVrfRng(primaryRng, gameRules.deckCount);
    discardCount = 0;
  }
  const rngState = primaryRng.getState();

  const restoreSettled =
    carryover?.settledPhase === "settled" && Array.isArray(carryover.settledSeats);

  const seats: RoomSeatState[] = restoreSettled
    ? JSON.parse(JSON.stringify(carryover!.settledSeats))
    : Array.from({ length: maxSeats }, (_, idx) => {
        const carriedPlayer =
          carryover?.seatedPlayers && idx < carryover.seatedPlayers.length
            ? carryover.seatedPlayers[idx]
            : null;
        return {
          seatIndex: idx,
          playerId: carriedPlayer,
          isReady: false,
          hand: null,
        };
      });

  const state: RoyalBlackjackRoomState = {
    matchId: config.matchId,
    matchSeq: config.matchSeq,
    randomSeed,
    ...(randomSeedIndex !== undefined ? { randomSeedIndex } : {}),
    rngState,
    mode,
    winningRule,
    order,
    minBet,
    maxBet,
    actionTimeLimitSec,
    disconnectGraceSec,
    lagGraceSec,
    disconnectedAtElapsedSec: {},
    disconnectedSeatEvictedByPlayer: {},
    phase: restoreSettled ? "settled" : "betting",
    players: [...config.players],
    playerNames,
    playerAvatars,
    balances,
    walletCoins,
    lastDailyClaimDayByPlayer,
    prizePoolCoins: carryover?.prizePoolCoins || 0,
    ...(tournamentOpts ? { tournament: tournamentOpts } : {}),
    tournamentHistory: carryover?.tournamentHistory || [],
    seats,
    dealerHand: restoreSettled
      ? carryover?.settledDealerHand
        ? JSON.parse(JSON.stringify(carryover.settledDealerHand))
        : null
      : null,
    deck,
    discardCount,
    shuffleSeq: 0,
    turnOrder: Array.from({ length: maxSeats }, (_, i) => maxSeats - 1 - i),
    currentTurnSeatIndex: -1,
    phaseStartElapsedSec: 0,
    elapsedSeconds: 0,
    roundsPlayed: carryover?.roundsPlayed || 0,
    lastSettlementUnit: null,
    lastRoundSummary:
      carryover?.lastRoundSummary || persistedPrimaryRoundHistory[0] || null,
    roundHistory:
      Array.isArray(carryover?.roundHistory) && carryover.roundHistory.length > 0
        ? carryover.roundHistory.slice(0, 50)
        : persistedPrimaryRoundHistory.slice(0, 50),
    matchSettledRounds: persistedRecentSettledRounds.slice(-100),
    matchTournamentResults: [],
    durableWalletLoadedByPlayer,
    walletSyncStateByPlayer,
    lastPersistedWalletCoinsByPlayer,
    ...(Object.keys(walletNewlyCreatedByPlayer).length > 0 ? { walletNewlyCreatedByPlayer } : {}),
    customTables: (() => {
      if (!carryover?.customTables) return {};
      const next: Record<string, OnlineSubTableState> = {};
      for (const [tid, ct] of Object.entries(carryover.customTables)) {
        if (!ct || ct.status === "closed") continue;
        const clonedCt = JSON.parse(JSON.stringify(ct)) as OnlineSubTableState & {
          seed?: unknown;
          prngCalls?: unknown;
        };
        delete clonedCt.seed;
        delete clonedCt.prngCalls;
        const subRng = ChaCha20Rng.fromDerived(
          randomSeed,
          "custom_table_match",
          tid,
          String(config.matchSeq)
        );
        if (Array.isArray(clonedCt.deck) && clonedCt.deck.length > 1) {
          clonedCt.deck = clonedCt.deck.map((c) => ({ suit: c.suit, value: c.value }));
          subRng.shuffle(clonedCt.deck);
        } else if (!Array.isArray(clonedCt.deck) || clonedCt.deck.length === 0) {
          clonedCt.deck = shuffleShoeWithVrfRng(subRng, gameRules.deckCount);
          clonedCt.discardCount = 0;
        }
        clonedCt.rngState = subRng.getState();
        next[tid] = clonedCt;
      }
      return next;
    })(),
    unlockedTablesByPlayer: carryover?.unlockedTablesByPlayer
      ? JSON.parse(JSON.stringify(carryover.unlockedTablesByPlayer))
      : {},
    visits: carryover?.visits ?? 1,
    totalTokensIssued,
    totalTokensClaimed,
    totalTokensPurchased,
    totalTokensPaidOut: carryover?.totalTokensPaidOut || 0,
    totalRefillsCount: carryover?.totalRefillsCount || 0,
    ownerPlayerIds: resolveConfiguredOwnerPlayerIds(opts, carryover?.ownerPlayerIds),
    ...(carryover?.pendingPurchases
      ? { pendingPurchases: JSON.parse(JSON.stringify(carryover.pendingPurchases)) }
      : {}),
    ...(carryover?.fulfilledPurchaseRequestIds
      ? {
          fulfilledPurchaseRequestIds: JSON.parse(
            JSON.stringify(carryover.fulfilledPurchaseRequestIds)
          ),
        }
      : {}),
    ...(Object.keys(purchaseHistoryByPlayer).length > 0
      ? { purchaseHistoryByPlayer }
      : {}),
    ...(Object.keys(playerCareerByPlayer).length > 0
      ? { playerCareerByPlayer }
      : {}),
    viewRev: 1,
    forceClose: false,
  };

  applyPlatformPlayerRosterToState(state, prefetchedRoster);
  for (const pid of config.players) {
    ensureWelcomeBonusRecordedInHistory(state, pid);
    if (state.lastDailyClaimDayByPlayer?.[pid]) {
      ensureDailyClaimBackfilledInHistory(state, pid, state.lastDailyClaimDayByPlayer[pid]);
    }
    refreshPlayerCoinSummaryInState(state, pid);
  }
  if (newUsersInInit > 0) {
    recordOwnerAnalyticsDelta(state, {
      users: newUsersInInit,
      tokensIssued: newUsersInInit * DEFAULT_GAME_COINS,
      tokensClaimed: newUsersInInit * DEFAULT_GAME_COINS,
    });
    persistRoomWalletsToDurableStore(state, newUserIdsInInit);
  }
  state.ownerAnalytics = { ...cachedOwnerAnalytics };
  void hydrateOwnerAnalyticsFromPlatform(null, false).catch(() => {});

  const sanitizedState = sanitizeJson(state);
  return {
    state: sanitizedState,
    joinable: computeRoomJoinable(sanitizedState, config.players),
    playerViews: buildCachedRoomPlayerViews(sanitizedState, config.players) as any,
    broadcasts: [
      {
        type: "match:initialized",
        matchId: config.matchId,
        matchSeq: config.matchSeq,
      },
    ],
  };
}
