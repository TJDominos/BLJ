import { projectBlackjackRoomState } from "../platformContract";
import { buildPlayerPrivateActionGuards } from "./actionGuards";
import { sanitizeJson } from "./constantsAndTime";
import type { RoyalBlackjackRoomState } from "./types";

const SAFE_PLAYER_VIEW_BUDGET_BYTES = 56 * 1024;
const SAFE_TOTAL_PLAYER_VIEWS_BUDGET_BYTES = 920 * 1024;

export function enforcePlayerViewByteBudget(
  view: Record<string, unknown>,
  budgetBytes: number = SAFE_PLAYER_VIEW_BUDGET_BYTES
): Record<string, unknown> {
  const effectiveBudget = Math.min(
    SAFE_PLAYER_VIEW_BUDGET_BYTES,
    Math.max(8 * 1024, Math.trunc(budgetBytes))
  );
  const measure = (obj: unknown): number =>
    Buffer.byteLength(JSON.stringify(obj), "utf8");

  if (measure(view) <= effectiveBudget) {
    return view;
  }

  // Clone once before trimming non-essential historical/cosmetic fields so authoritative state is untouched.
  const trimmed = structuredClone(view);

  // Stage 1: trim historical round logs first
  if (Array.isArray(trimmed.matchSettledRounds)) {
    trimmed.matchSettledRounds = (trimmed.matchSettledRounds as unknown[]).slice(0, 5);
  }
  if (Array.isArray(trimmed.roundHistory)) {
    trimmed.roundHistory = (trimmed.roundHistory as unknown[]).slice(0, 5);
  }
  if (Array.isArray(trimmed.matchTournamentResults)) {
    trimmed.matchTournamentResults = (trimmed.matchTournamentResults as unknown[]).slice(0, 3);
  }
  if (Array.isArray(trimmed.tournamentHistory)) {
    trimmed.tournamentHistory = (trimmed.tournamentHistory as unknown[]).slice(0, 3);
  }
  if (trimmed.customTables && typeof trimmed.customTables === "object") {
    for (const ct of Object.values(trimmed.customTables as Record<string, Record<string, unknown>>)) {
      if (!ct || typeof ct !== "object") continue;
      if (Array.isArray(ct.roundHistory)) ct.roundHistory = ct.roundHistory.slice(0, 3);
      if (Array.isArray(ct.tournamentHistory)) ct.tournamentHistory = ct.tournamentHistory.slice(0, 2);
    }
  }
  if (measure(trimmed) <= effectiveBudget) {
    return trimmed;
  }

  // Stage 2: strip large inline data: URL avatars from the projected view
  const stripInlineAvatar = (val: unknown): unknown =>
    typeof val === "string" && val.startsWith("data:") ? undefined : val;
  if (trimmed.playerAvatars && typeof trimmed.playerAvatars === "object") {
    const avatars = trimmed.playerAvatars as Record<string, unknown>;
    for (const k of Object.keys(avatars)) {
      if (typeof avatars[k] === "string" && (avatars[k] as string).startsWith("data:")) {
        delete avatars[k];
      }
    }
  }
  if (Array.isArray(trimmed.seats)) {
    for (const seat of trimmed.seats as Array<Record<string, unknown>>) {
      if (seat && typeof seat === "object" && "avatar" in seat) {
        const next = stripInlineAvatar(seat.avatar);
        if (next === undefined) delete seat.avatar;
      }
    }
  }
  if (trimmed.customTables && typeof trimmed.customTables === "object") {
    for (const ct of Object.values(trimmed.customTables as Record<string, Record<string, unknown>>)) {
      if (!ct || typeof ct !== "object") continue;
      if ("houseAvatar" in ct && stripInlineAvatar(ct.houseAvatar) === undefined) {
        delete ct.houseAvatar;
      }
      if (Array.isArray(ct.seats)) {
        for (const seat of ct.seats as Array<Record<string, unknown>>) {
          if (seat && typeof seat === "object" && "avatar" in seat) {
            const next = stripInlineAvatar(seat.avatar);
            if (next === undefined) delete seat.avatar;
          }
        }
      }
    }
  }
  if (measure(trimmed) <= effectiveBudget) {
    return trimmed;
  }

  // Stage 3: clear remaining history lists to satisfy per-view & aggregate 1 MiB protocol caps
  trimmed.matchSettledRounds = [];
  trimmed.roundHistory = [];
  trimmed.matchTournamentResults = [];
  trimmed.tournamentHistory = [];
  if (trimmed.customTables && typeof trimmed.customTables === "object") {
    for (const ct of Object.values(trimmed.customTables as Record<string, Record<string, unknown>>)) {
      if (!ct || typeof ct !== "object") continue;
      ct.roundHistory = [];
      ct.tournamentHistory = [];
    }
  }
  const selfRec = trimmed.self as { privateState?: Record<string, unknown> } | undefined;
  if (selfRec?.privateState) {
    if (Array.isArray(selfRec.privateState.recentPrivateSettlements)) {
      selfRec.privateState.recentPrivateSettlements = (
        selfRec.privateState.recentPrivateSettlements as unknown[]
      ).slice(-4);
    }
    if (Array.isArray(selfRec.privateState.recentActionOutcomes)) {
      selfRec.privateState.recentActionOutcomes = (
        selfRec.privateState.recentActionOutcomes as unknown[]
      ).slice(-8);
    }
    if (Array.isArray(selfRec.privateState.recentPurchaseFeedback)) {
      selfRec.privateState.recentPurchaseFeedback = (
        selfRec.privateState.recentPurchaseFeedback as unknown[]
      ).slice(0, 4);
    }
    if (Array.isArray(selfRec.privateState.purchaseHistory)) {
      selfRec.privateState.purchaseHistory = (
        selfRec.privateState.purchaseHistory as unknown[]
      ).slice(0, 12);
    }
    const careerObj = selfRec.privateState.playerCareer as { recentRounds?: unknown[] } | null | undefined;
    if (careerObj && Array.isArray(careerObj.recentRounds)) {
      careerObj.recentRounds = careerObj.recentRounds.slice(0, 10);
    }
  }
  if (measure(trimmed) <= effectiveBudget) {
    return trimmed;
  }

  // Stage 4: high-occupancy emergency compaction
  trimmed.playerAvatars = {};
  if (Array.isArray(trimmed.seats)) {
    for (const seat of trimmed.seats as Array<Record<string, unknown>>) {
      if (seat && typeof seat === "object") delete seat.avatar;
    }
  }
  if (trimmed.customTables && typeof trimmed.customTables === "object") {
    for (const ct of Object.values(trimmed.customTables as Record<string, Record<string, unknown>>)) {
      if (!ct || typeof ct !== "object") continue;
      delete ct.houseAvatar;
      delete ct.lastRoundSummary;
      if (typeof ct.description === "string" && ct.description.length > 40) {
        ct.description = ct.description.slice(0, 40);
      }
      if (Array.isArray(ct.seats)) {
        for (const seat of ct.seats as Array<Record<string, unknown>>) {
          if (seat && typeof seat === "object") delete seat.avatar;
        }
      }
    }
  }
  delete trimmed.lastRoundSummary;
  if (measure(trimmed) <= effectiveBudget) {
    return trimmed;
  }

  // Stage 5: prune per-player lookup maps & compact empty custom-table seat arrays
  const keepIds = new Set<string>();
  const viewerId = (trimmed.self as { playerId?: unknown } | undefined)?.playerId;
  if (typeof viewerId === "string" && viewerId) keepIds.add(viewerId);
  if (Array.isArray(trimmed.seats)) {
    for (const seat of trimmed.seats as Array<Record<string, unknown>>) {
      if (typeof seat?.playerId === "string" && seat.playerId) keepIds.add(seat.playerId);
    }
  }
  if (trimmed.customTables && typeof trimmed.customTables === "object") {
    for (const ct of Object.values(trimmed.customTables as Record<string, Record<string, unknown>>)) {
      if (!ct || typeof ct !== "object") continue;
      if (typeof ct.houseId === "string" && ct.houseId) keepIds.add(ct.houseId);
      const tableKeep = new Set<string>();
      if (typeof viewerId === "string" && viewerId) tableKeep.add(viewerId);
      if (typeof ct.houseId === "string" && ct.houseId) tableKeep.add(ct.houseId);
      if (Array.isArray(ct.seats)) {
        const rawCtSeats = ct.seats as Array<Record<string, unknown>>;
        const baseCount =
          rawCtSeats.filter((s) => !s?.isSplitHand).length ||
          (typeof ct.maxSeats === "number" ? ct.maxSeats : 7);
        ct.maxSeats = baseCount;
        let anySeated = false;
        for (const seat of rawCtSeats) {
          if (typeof seat?.playerId === "string" && seat.playerId) {
            anySeated = true;
            keepIds.add(seat.playerId);
            tableKeep.add(seat.playerId);
          }
        }
        if (!anySeated) {
          ct.seats = [];
        } else {
          ct.seats = rawCtSeats.map((seat) =>
            seat?.playerId
              ? seat
              : { seatIndex: seat?.seatIndex ?? 0, playerId: null, isReady: false, hand: null }
          );
        }
      }
      if (!ct.description) delete ct.description;
      if (!ct.tournament) delete ct.tournament;
      for (const mapKey of ["balances", "buyInsByPlayer"] as const) {
        const subMap = ct[mapKey];
        if (subMap && typeof subMap === "object" && !Array.isArray(subMap)) {
          const prunedSub: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(subMap as Record<string, unknown>)) {
            if (tableKeep.has(k)) prunedSub[k] = v;
          }
          ct[mapKey] = prunedSub;
        }
      }
    }
  }
  for (const rootMapKey of [
    "balances",
    "walletCoins",
    "durableWalletLoadedByPlayer",
    "playerNames",
  ] as const) {
    const rootMap = trimmed[rootMapKey];
    if (rootMap && typeof rootMap === "object" && !Array.isArray(rootMap)) {
      const prunedRoot: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rootMap as Record<string, unknown>)) {
        if (keepIds.has(k)) prunedRoot[k] = v;
      }
      trimmed[rootMapKey] = prunedRoot;
    }
  }
  return trimmed;
}

export function buildRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[]
): Record<string, Record<string, unknown>> {
  const projection = projectBlackjackRoomState(state);
  const ownerSet = new Set<string>(
    Array.isArray(state.ownerPlayerIds) ? state.ownerPlayerIds : []
  );
  const views: Record<string, Record<string, unknown>> = {};
  const targetRoster = (rosterPlayers !== undefined ? rosterPlayers : state.players || []).filter(
    (pid): pid is string => Boolean(pid)
  );
  const perPlayerByteBudget = Math.min(
    SAFE_PLAYER_VIEW_BUDGET_BYTES,
    Math.max(
      8 * 1024,
      Math.floor(SAFE_TOTAL_PLAYER_VIEWS_BUDGET_BYTES / Math.max(1, targetRoster.length))
    )
  );
  for (const pid of targetRoster) {
    const basePriv = (projection.privateStates[pid] as Record<string, unknown> | undefined) || {
      playerId: pid,
      isGameOwner: ownerSet.has(pid),
      balance: state.balances?.[pid] ?? 0,
      walletCoins: state.walletCoins?.[pid] ?? 0,
      walletSyncState: state.walletSyncStateByPlayer?.[pid] ?? "verified",
      lastDailyClaimDay: state.lastDailyClaimDayByPlayer?.[pid] ?? null,
      mySeats: [],
      unlockedTableIds: state.unlockedTablesByPlayer?.[pid] || [],
      ownedTableCodes: {},
      recentActionOutcomes: state.recentClientActionOutcomes?.[pid] || [],
      recentPurchaseFeedback: state.recentPurchaseFeedback?.[pid] || [],
      purchaseHistory: state.purchaseHistoryByPlayer?.[pid] || [],
      coinSummary: state.coinSummaryByPlayer?.[pid] || null,
      playerCareer: state.playerCareerByPlayer?.[pid] || null,
      historyPageResponse: state.historyPageResponseByPlayer?.[pid] || null,
      recentPrivateSettlements: state.recentPrivateSettlements?.[pid] || [],
      actionGuards: buildPlayerPrivateActionGuards(state, pid),
      ...(ownerSet.has(pid) && state.ownerAnalytics ? { ownerAnalytics: state.ownerAnalytics } : {}),
    };
    const recentOutcomes =
      Array.isArray(basePriv.recentActionOutcomes) && basePriv.recentActionOutcomes.length > 0
        ? basePriv.recentActionOutcomes
        : state.recentClientActionOutcomes?.[pid] || [];
    const recentPurchaseFeedback =
      Array.isArray(basePriv.recentPurchaseFeedback) && basePriv.recentPurchaseFeedback.length > 0
        ? basePriv.recentPurchaseFeedback
        : state.recentPurchaseFeedback?.[pid] || [];
    const purchaseHistory =
      Array.isArray(basePriv.purchaseHistory) && basePriv.purchaseHistory.length > 0
        ? basePriv.purchaseHistory
        : state.purchaseHistoryByPlayer?.[pid] || [];
    const coinSummary = basePriv.coinSummary ?? state.coinSummaryByPlayer?.[pid] ?? null;
    const playerCareer = basePriv.playerCareer ?? state.playerCareerByPlayer?.[pid] ?? null;
    const historyPageResponse =
      basePriv.historyPageResponse ?? state.historyPageResponseByPlayer?.[pid] ?? null;
    const historyRefreshInFlight =
      typeof basePriv.historyRefreshInFlight === "boolean"
        ? basePriv.historyRefreshInFlight
        : Boolean(state.historyRefreshPendingByPlayer?.[pid]);
    const recentSettlements =
      Array.isArray(basePriv.recentPrivateSettlements) && basePriv.recentPrivateSettlements.length > 0
        ? basePriv.recentPrivateSettlements
        : state.recentPrivateSettlements?.[pid] || [];
    const rawView: Record<string, unknown> = {
      ...(projection.publicState as Record<string, unknown>),
      self: {
        playerId: pid,
        privateState: {
          ...basePriv,
          recentActionOutcomes: recentOutcomes,
          recentPurchaseFeedback,
          purchaseHistory,
          coinSummary,
          playerCareer,
          historyPageResponse,
          historyRefreshInFlight,
          recentPrivateSettlements: recentSettlements,
        },
      },
    };
    views[pid] = enforcePlayerViewByteBudget(rawView, perPlayerByteBudget);
  }
  return views;
}

function computePrivateHistoryCacheStamp(
  state: RoyalBlackjackRoomState,
  targetRoster: readonly string[]
): string {
  const parts: string[] = [];
  for (const pid of targetRoster) {
    const career = state.playerCareerByPlayer?.[pid];
    const coin = state.coinSummaryByPlayer?.[pid];
    const page = state.historyPageResponseByPlayer?.[pid];
    const purLen = state.purchaseHistoryByPlayer?.[pid]?.length || 0;
    const refreshing = state.historyRefreshPendingByPlayer?.[pid] ? 1 : 0;
    if (career || coin || page || purLen > 0 || refreshing > 0) {
      parts.push(
        `${pid}:${career?.updatedAtMs || 0}:${career?.totalRecordedRoundsCount || 0}:${
          coin?.updatedAtMs || 0
        }:${coin?.totalAcquiredCoins || 0}:${page?.pageSeq || 0}:${purLen}:${refreshing}`
      );
    }
  }
  return parts.join("|");
}

const MAX_VIEW_CACHE_ROOMS = 24;
const roomPlayerViewsCache = new Map<
  string,
  {
    matchSeq: number;
    viewRev: number;
    lastServerTimeMs: number | undefined;
    rosterKey: string;
    seatsRef: unknown;
    customTablesRef: unknown;
    walletsRef: unknown;
    walletSyncRef: unknown;
    balancesRef: unknown;
    feedbackRef: unknown;
    purchaseHistoryRef: unknown;
    historyStamp: string;
    outcomesRef: unknown;
    views: Record<string, Record<string, unknown>>;
  }
>();

export function buildCachedRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[]
): Record<string, Record<string, unknown>> {
  const targetRoster = rosterPlayers !== undefined ? rosterPlayers : state.players || [];
  const rosterKey = targetRoster.join(",");
  const rev = typeof state.viewRev === "number" ? state.viewRev : 0;
  const cacheKey = state.matchId || "default";
  const historyStamp = computePrivateHistoryCacheStamp(state, targetRoster);

  if (rev > 0) {
    const cached = roomPlayerViewsCache.get(cacheKey);
    if (
      cached &&
      cached.matchSeq === state.matchSeq &&
      cached.viewRev === rev &&
      cached.lastServerTimeMs === state.lastServerTimeMs &&
      cached.rosterKey === rosterKey &&
      cached.seatsRef === state.seats &&
      cached.customTablesRef === state.customTables &&
      cached.walletsRef === state.walletCoins &&
      cached.walletSyncRef === state.walletSyncStateByPlayer &&
      cached.balancesRef === state.balances &&
      cached.feedbackRef === state.recentPurchaseFeedback &&
      cached.purchaseHistoryRef === state.purchaseHistoryByPlayer &&
      cached.historyStamp === historyStamp &&
      cached.outcomesRef === state.recentClientActionOutcomes
    ) {
      return cached.views;
    }
  }

  const sanitizedViews = sanitizeJson(buildRoomPlayerViews(state, targetRoster));
  if (rev > 0) {
    if (!roomPlayerViewsCache.has(cacheKey) && roomPlayerViewsCache.size >= MAX_VIEW_CACHE_ROOMS) {
      const oldestKey = roomPlayerViewsCache.keys().next().value;
      if (oldestKey !== undefined) {
        roomPlayerViewsCache.delete(oldestKey);
      }
    }
    roomPlayerViewsCache.set(cacheKey, {
      matchSeq: state.matchSeq,
      viewRev: rev,
      lastServerTimeMs: state.lastServerTimeMs,
      rosterKey,
      seatsRef: state.seats,
      customTablesRef: state.customTables,
      walletsRef: state.walletCoins,
      walletSyncRef: state.walletSyncStateByPlayer,
      balancesRef: state.balances,
      feedbackRef: state.recentPurchaseFeedback,
      purchaseHistoryRef: state.purchaseHistoryByPlayer,
      historyStamp,
      outcomesRef: state.recentClientActionOutcomes,
      views: sanitizedViews,
    });
  }
  return sanitizedViews;
}

export function deriveRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  players?: readonly string[]
): Record<string, any> {
  return buildCachedRoomPlayerViews(state, players);
}
