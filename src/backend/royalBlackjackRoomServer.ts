import {
  ChaCha20Rng,
  deriveSeedHex,
  isValidSeedHex,
  SdkProtocolError,
  PlatformClient,
  PlatformDataError,
  PlatformDataTransportError,
  createAgentObservation,
  type ChaCha20State,
  type GameDataSchema,
  type AgentObservation,
  type AgentGameCapabilities,
  type AgentPlayerContract,
  type AgentPlayerViewProjection,
  type AgentPlayerViewRequest,
  type GameActionResult,
  type GameResultDefinition,
  type GameResultEvent,
  type GameServer,
  type GameManifest,
  type MatchConfig,
  type TickContext,
  type InitResult,
  type TickResult,
  type PlayerEventResult,
  type GameResult,
  type CommandResult,
  type GameCommand,
} from "./serverSdk/index";
import { createVrfShoe, shuffleShoeWithVrfRng } from "./gameRules";
import {
  CardSuit,
  CardValue,
  PlayingCard,
  HandStatus,
  SideBets,
  SeatResult,
  TableSettings,
  TournamentSettings,
  TournamentRecord,
} from "../store/gameStore";
import { gameRules } from "../config/gameRules";
import {
  ROYAL_BLACKJACK_RULES_VERSION,
  projectBlackjackRoomState,
  computeTableCodeHash,
  SettlementUnitEnvelope,
  SettlementParticipantResult,
  LedgerTransferEntry,
  ParticipantOutcome,
} from "./platformContract";

export { computeTableCodeHash };
export const DEFAULT_GAME_COINS = 1000;
export const DAILY_FREE_COINS = 1000;
export const COINS_PER_USD = 10_000;
export const ALLOWED_COIN_PACK_USD = new Set<number>([1, 5, 10, 50]);
export const DEFAULT_TOURNAMENT_STARTING_CHIPS = 5000;
export const DEFAULT_ROOM_MAX_PLAYERS = 50;
export const MAX_ACTIVE_CUSTOM_TABLES_PER_ROOM = 15;
export const MAX_ACTIVE_CUSTOM_TABLES_PER_HOST = 3;
export const DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS = 5 * 60 * 1000;
export const DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC = 10;

function formatUtcDayKey(date: Date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(
    date.getUTCDate()
  ).padStart(2, "0")}`;
}

function normalizeClaimDayKey(candidate?: unknown): string {
  const now = new Date();
  const utcToday = formatUtcDayKey(now);
  if (typeof candidate !== "string") return utcToday;
  const trimmed = candidate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return utcToday;
  const parsedMs = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs)) return utcToday;
  // Allow +/- 1 day from UTC today so the player's local calendar day matches their midnight countdown
  const utcTodayMs = Date.parse(`${utcToday}T00:00:00.000Z`);
  const diffDays = Math.abs(parsedMs - utcTodayMs) / (24 * 60 * 60 * 1000);
  return diffDays <= 1 ? trimmed : utcToday;
}

function dayKeyToNum(dayKey?: string | null): number {
  if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return 0;
  const n = Number(dayKey.replace(/-/g, ""));
  return Number.isSafeInteger(n) && n >= 20000101 ? n : 0;
}

function numToDayKey(num?: number | null): string | undefined {
  if (typeof num !== "number" || !Number.isFinite(num) || num < 20000101) return undefined;
  const s = String(Math.trunc(num));
  if (s.length !== 8) return undefined;
  const formatted = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(formatted) ? formatted : undefined;
}

const DETERMINISTIC_EPOCH_BASE_MS = 1_700_000_000_000;

function deterministicTimestampMs(state: RoyalBlackjackRoomState, seqOffset = 0): number {
  const matchPart = Math.max(1, Math.trunc(Number(state.matchSeq) || 1)) * 10_000_000;
  const elapsedPart = Math.max(0, Math.round((Number(state.elapsedSeconds) || 0) * 1000));
  const roundPart = Math.max(0, Math.trunc(Number(state.roundsPlayed) || 0)) * 10;
  return DETERMINISTIC_EPOCH_BASE_MS + matchPart + elapsedPart + roundPart + seqOffset;
}

export function resolveRoomMaxPlayers(): number {
  const envMax = Number(process.env.RANDSEED_MAX_PLAYERS || process.env.MAX_PLAYERS);
  if (Number.isFinite(envMax) && envMax >= 1) {
    return Math.min(100, Math.trunc(envMax));
  }
  return DEFAULT_ROOM_MAX_PLAYERS;
}

function formatDefaultOpaquePlayerName(playerId: string): string {
  const trimmed = (playerId || "").trim();
  if (!trimmed) return "Player";
  if (trimmed.startsWith("bot_")) return trimmed;
  if (trimmed.length <= 12 && !/^[0-9a-f-]{10,}$/i.test(trimmed)) {
    return trimmed;
  }
  return `Player #${trimmed.slice(-4).toUpperCase()}`;
}

function computeRoomJoinable(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[]
): boolean {
  const activeCount = (rosterPlayers ?? state.players ?? []).length;
  return !state.forceClose && activeCount < resolveRoomMaxPlayers();
}

const SAFE_PLAYER_VIEW_BUDGET_BYTES = 56 * 1024;
const SAFE_TOTAL_PLAYER_VIEWS_BUDGET_BYTES = 920 * 1024;

function enforcePlayerViewByteBudget(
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
  }
  if (measure(trimmed) <= effectiveBudget) {
    return trimmed;
  }

  // Stage 4: high-occupancy emergency compaction (e.g. 40-50 seats + 15 custom tables)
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
      recentPrivateSettlements: state.recentPrivateSettlements?.[pid] || [],
      ...(ownerSet.has(pid) && state.ownerAnalytics ? { ownerAnalytics: state.ownerAnalytics } : {}),
    };
    const recentOutcomes =
      Array.isArray(basePriv.recentActionOutcomes) && basePriv.recentActionOutcomes.length > 0
        ? basePriv.recentActionOutcomes
        : state.recentClientActionOutcomes?.[pid] || [];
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
          recentPrivateSettlements: recentSettlements,
        },
      },
    };
    views[pid] = enforcePlayerViewByteBudget(rawView, perPlayerByteBudget);
  }
  return views;
}

const MAX_VIEW_CACHE_ROOMS = 24;
const roomPlayerViewsCache = new Map<
  string,
  {
    matchSeq: number;
    viewRev: number;
    rosterKey: string;
    views: Record<string, Record<string, unknown>>;
  }
>();

function buildCachedRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[]
): Record<string, Record<string, unknown>> {
  const targetRoster = rosterPlayers !== undefined ? rosterPlayers : state.players || [];
  const rosterKey = targetRoster.join(",");
  const rev = typeof state.viewRev === "number" ? state.viewRev : 0;
  const cacheKey = state.matchId || "default";

  if (rev > 0) {
    const cached = roomPlayerViewsCache.get(cacheKey);
    if (
      cached &&
      cached.matchSeq === state.matchSeq &&
      cached.viewRev === rev &&
      cached.rosterKey === rosterKey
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
      rosterKey,
      views: sanitizedViews,
    });
  }
  return sanitizedViews;
}

function resolveConfiguredOwnerPlayerIds(
  opts?: Record<string, unknown>,
  carryoverOwners?: string[]
): string[] {
  const set = new Set<string>();
  const addRaw = (raw: unknown) => {
    if (typeof raw === "string") {
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed && trimmed.length <= 256) set.add(trimmed);
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim() && item.trim().length <= 256) {
          set.add(item.trim());
        }
      }
    }
  };

  if (typeof process !== "undefined" && process.env) {
    addRaw(process.env.RANDSEED_GAME_OWNER_ID);
    addRaw(process.env.GAME_OWNER_PLAYER_IDS);
    addRaw(process.env.CREATOR_PLAYER_IDS);
    addRaw(process.env.PUBLISHER_PLAYER_IDS);
  }
  if (opts) {
    addRaw(opts.gameOwnerId);
    addRaw(opts.gameOwnerIds);
    addRaw(opts.ownerPlayerId);
    addRaw(opts.ownerPlayerIds);
    addRaw(opts.creatorPlayerId);
  }
  addRaw(carryoverOwners);
  return Array.from(set);
}

/**
 * 权威边注计算（Perfect Pair 完美对子 + 21+3 三张扑克组合）
 * 严格基于发牌初始前两张牌与庄家明牌判定，分牌后不再重复触发
 */
export function evaluateSideBets(
  c1: PlayingCard,
  c2: PlayingCard,
  dealerUp: PlayingCard,
  sideBets: SideBets
): { pairWin: number; plus3Win: number; totalSideWin: number } {
  let pairMult = 0;
  if (c1.value === c2.value) {
    if (c1.suit === c2.suit) {
      pairMult = gameRules.sideBets.perfectPair.perfect;
    } else {
      const c1Red = c1.suit === "hearts" || c1.suit === "diamonds";
      const c2Red = c2.suit === "hearts" || c2.suit === "diamonds";
      pairMult =
        c1Red === c2Red
          ? gameRules.sideBets.perfectPair.colored
          : gameRules.sideBets.perfectPair.mixed;
    }
  }

  let plus3Mult = 0;
  const cards = [c1, c2, dealerUp];
  const suits = cards.map((c) => c.suit);
  const values = cards.map((c) => c.value);
  const isFlush = suits[0] === suits[1] && suits[1] === suits[2];
  const valueMap: Record<string, number> = {
    "2": 2,
    "3": 3,
    "4": 4,
    "5": 5,
    "6": 6,
    "7": 7,
    "8": 8,
    "9": 9,
    "10": 10,
    J: 11,
    Q: 12,
    K: 13,
    A: 14,
  };
  const sortedVals = values.map((v) => valueMap[v]).sort((a, b) => a - b);
  const isStraight =
    (sortedVals[0] + 1 === sortedVals[1] && sortedVals[1] + 1 === sortedVals[2]) ||
    (sortedVals[0] === 2 && sortedVals[1] === 3 && sortedVals[2] === 14);
  const isThreeOfAKind = values[0] === values[1] && values[1] === values[2];

  if (isThreeOfAKind && isFlush) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.suitedThreeOfAKind;
  } else if (isStraight && isFlush) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.straightFlush;
  } else if (isThreeOfAKind) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.threeOfAKind;
  } else if (isStraight) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.straight;
  } else if (isFlush) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.flush;
  }

  const pairWin = pairMult > 0 ? sideBets.pair * (pairMult + 1) : 0;
  const plus3Win = plus3Mult > 0 ? sideBets.twentyOnePlusThree * (plus3Mult + 1) : 0;
  return { pairWin, plus3Win, totalSideWin: pairWin + plus3Win };
}

/**
 * 玩家操作输入类型（支持所有在线牌桌与自建桌，通过 tableId 路由到对应在线实例）
 */
export type BlackjackPlayerInput =
  | {
      action: "join_seat";
      tableId?: string;
      seatIndex: number;
      playerName?: string;
      playerAvatar?: string;
      tableCode?: string;
      buyInAmount?: number;
      seatRole?: "human" | "agent";
    }
  | { action: "table_buy_in"; tableId: string; amount: number }
  | { action: "leave_seat"; tableId?: string; seatIndex?: number; seatIndices?: number[] }
  | {
      action: "place_bet";
      tableId?: string;
      seatIndex?: number;
      seatIndices?: number[];
      amount: number;
      sideBets?: SideBets;
      pairBet?: number;
      plus3Bet?: number;
      seatRole?: "human" | "agent";
    }
  | {
      action: "place_bets";
      tableId?: string;
      seatIndices: number[];
      amount: number;
      sideBets?: SideBets;
      pairBet?: number;
      plus3Bet?: number;
      seatRole?: "human" | "agent";
    }
  | { action: "start_game"; tableId?: string }
  | { action: "hit"; tableId?: string; seatIndex: number }
  | { action: "stand"; tableId?: string; seatIndex: number }
  | { action: "double_down"; tableId?: string; seatIndex: number }
  | { action: "split"; tableId?: string; seatIndex: number }
  | { action: "buy_insurance"; tableId?: string; seatIndex: number }
  | { action: "claim_refill"; tableId?: string; claimDay?: string }
  | { action: "buy_coins"; usdAmount: number }
  | { action: "ready_next"; tableId?: string }
  | {
      action: "sync_profile";
      name?: string;
      avatar?: string;
      restoredWalletCoins?: number;
      restoredLastDailyClaimDay?: string;
    }
  | {
      action: "create_table";
      tableId?: string;
      settings: TableSettings;
      liquidity: number;
      playerName?: string;
      playerAvatar?: string;
    }
  | { action: "verify_table_code"; tableId: string; tableCode: string }
  | { action: "update_table_settings"; tableId: string; settings: Partial<TableSettings> }
  | { action: "deposit_liquidity"; tableId: string; amount: number }
  | { action: "withdraw_liquidity"; tableId: string; amount: number }
  | { action: "pause_table"; tableId: string }
  | { action: "resume_table"; tableId: string }
  | { action: "close_table"; tableId: string }
  | { action: "unlock_table_balance"; tableId: string }
  | { action: "record_visit"; tableId: string }
  | { action: "refresh_owner_report" };

/**
 * 平台或房主可信管理指令（POST /onCommand）
 */
export type BlackjackHostCommand =
  | { action: "force_deal"; tableId?: string }
  | { action: "update_stakes"; tableId?: string; minBet: number; maxBet: number }
  | { action: "close_table"; tableId?: string };

export interface RoomHandState {
  cards: PlayingCard[];
  bet: number;
  insuranceBet: number;
  sideBets: SideBets;
  sideBetPairWon: number;
  sideBetPlus3Won: number;
  isDoubled?: boolean;
  status: HandStatus;
  score: number;
}

export interface RoomSeatState {
  seatIndex: number;
  playerId: string | null;
  isReady: boolean;
  isAgentSeat?: boolean;
  seatedAtElapsedSec?: number;
  hand: RoomHandState | null;
  isSplitHand?: boolean;
  originalSeatIndex?: number;
}

export interface RoomRoundSummary {
  roundId: string;
  timestamp: number;
  winnings: Record<string, number>;
  seatResults: SeatResult[];
  dealerScore: number;
}

/**
 * 联机子房间实例状态（包括玩家创建的 Custom Table 与自动扩容的系统桌）
 */
export interface ArchivedRoundPayload {
  roundId: string;
  tableId: string;
  tableName: string;
  tableMode: "regular" | "tournament";
  tableMinBet: number;
  timestamp: number;
  dealerScore: number;
  winnings: Record<string, number>;
  seatResults: Array<SeatResult & { isDouble?: boolean }>;
  settlementUnit?: SettlementUnitEnvelope | null;
}

export interface ArchivedTournamentPayload {
  tableId: string;
  tableName: string;
  record: TournamentRecord;
  participantIds: string[];
}

export interface PrivateSessionSettlement {
  id: string;
  tableId: string;
  tableName: string;
  role: "player" | "host";
  buyIn: number;
  cashOut: number;
  net: number;
  reason: "leave_table" | "table_closed" | "timeout" | "disconnect_timeout";
  timestamp: number;
}

export interface OnlineSubTableState {
  id: string;
  name: string;
  description?: string;
  houseId: string;
  houseName?: string;
  houseAvatar?: string;
  createdAt: number;
  visits: number;
  liquidity: number;
  initialLiquidity: number;
  stakedFromWallet?: number;
  status: "waiting" | "playing" | "paused" | "closed" | "closing";
  tableCode?: string;
  hasTableCode?: boolean;
  isPublic: boolean;
  emptySince?: number | null;
  maxHostingTimeMs?: number;
  expiresAt?: number | null;
  rngState: ChaCha20State;
  mode: "regular" | "tournament";
  winningRule: "standard" | "dealer_wins_ties";
  order: "sequential" | "random";
  minBet: number;
  maxBet: number;
  actionTimeLimitSec: number;
  phase: "betting" | "playing" | "dealer_turn" | "settled";
  balances: Record<string, number>;
  buyInsByPlayer?: Record<string, number>;
  prizePoolCoins: number;
  tournament?: TournamentSettings;
  tournamentParticipants?: string[];
  tournamentHistory: TournamentRecord[];
  seats: RoomSeatState[];
  dealerHand: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  turnOrder: number[];
  currentTurnSeatIndex: number;
  phaseStartElapsedSec: number;
  roundsPlayed: number;
  lastSettlementUnit: SettlementUnitEnvelope | null;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
}

/**
 * 跨局结转状态 (Carryover)：
 * 常驻牌桌在局与局之间保留玩家筹码、Gcoin钱包、在座座位、所有联机自建桌与扩容桌、锦标赛进度以及当前 6 副牌靴进度
 */
export interface BlackjackCarryover {
  balances: Record<string, number>;
  walletCoins: Record<string, number>;
  lastDailyClaimDayByPlayer?: Record<string, string>;
  roundsPlayed: number;
  prizePoolCoins: number;
  tournamentHistory: TournamentRecord[];
  deck: PlayingCard[];
  discardCount: number;
  seatedPlayers?: Array<string | null>;
  playerNames?: Record<string, string>;
  playerAvatars?: Record<string, string>;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  customTables?: Record<string, OnlineSubTableState>;
  unlockedTablesByPlayer?: Record<string, string[]>;
  visits?: number;
  totalTokensIssued?: number;
  totalTokensPaidOut?: number;
  totalRefillsCount?: number;
  settledPhase?: "betting" | "settled";
  settledDealerHand?: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  settledSeats?: RoomSeatState[];
  ownerPlayerIds?: string[];
  ownerAnalytics?: OwnerAnalyticsSnapshot;
}

export interface OwnerAnalyticsLedger {
  [key: string]: number;
  totalUsersCount: number;
  totalTokensIssued: number;
  totalTokensPaidOut: number;
  totalRefillsCount: number;
  totalRoundsPlayed: number;
  totalVisits: number;
  totalTablesCreated: number;
  updatedAtMs: number;
}

export interface OwnerAnalyticsSnapshot {
  totalUsersCount: number;
  totalTokensIssued: number;
  totalTokensPaidOut: number;
  totalRefillsCount: number;
  totalRoundsPlayed: number;
  totalVisits: number;
  totalTablesCreated: number;
  updatedAtMs: number;
  syncedAtMs: number;
  source: "platform_data" | "durable_ledger";
}

/**
 * 权威房间状态机（纯 JSON 可序列化，不含任何非确定性字段）
 */
export interface RoyalBlackjackRoomState {
  matchId: string;
  matchSeq: number;
  randomSeed: string;
  randomSeedIndex?: number;
  rngState: ChaCha20State;
  mode: "regular" | "tournament";
  winningRule: "standard" | "dealer_wins_ties";
  order: "sequential" | "random";
  minBet: number;
  maxBet: number;
  actionTimeLimitSec: number;
  disconnectGraceSec?: number;
  lagGraceSec?: number;
  disconnectedAtElapsedSec?: Record<string, number>;
  disconnectedSeatEvictedByPlayer?: Record<string, boolean>;
  phase: "betting" | "playing" | "dealer_turn" | "settled";
  players: string[];
  playerNames?: Record<string, string>;
  playerAvatars?: Record<string, string>;
  balances: Record<string, number>;
  walletCoins: Record<string, number>;
  lastDailyClaimDayByPlayer?: Record<string, string>;
  prizePoolCoins: number;
  tournament?: TournamentSettings;
  tournamentParticipants?: string[];
  tournamentHistory: TournamentRecord[];
  seats: RoomSeatState[];
  dealerHand: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  /** 本局座位行动顺序（支持顺序行动与每局确定性随机行动顺序） */
  turnOrder: number[];
  currentTurnSeatIndex: number;
  phaseStartElapsedSec: number;
  elapsedSeconds: number;
  roundsPlayed: number;
  lastSettlementUnit: SettlementUnitEnvelope | null;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  matchSettledRounds?: ArchivedRoundPayload[];
  matchTournamentResults?: ArchivedTournamentPayload[];
  customTables?: Record<string, OnlineSubTableState>;
  unlockedTablesByPlayer?: Record<string, string[]>;
  visits?: number;
  totalTokensIssued?: number;
  totalTokensPaidOut?: number;
  totalRefillsCount?: number;
  ownerPlayerIds?: string[];
  ownerAnalytics?: OwnerAnalyticsSnapshot;
  recentClientActionOutcomes?: Record<
    string,
    Array<{ reqId: string; status: "applied" | "rejected"; code?: string }>
  >;
  recentPrivateSettlements?: Record<string, PrivateSessionSettlement[]>;
  durableWalletLoadedByPlayer?: Record<string, boolean>;
  walletSyncStateByPlayer?: Record<string, "verified" | "unverified">;
  viewRev?: number;
  forceClose: boolean;
}

const LEGACY_FALLBACK_ROOT_SEED_HEX = "0".repeat(64);

export { createVrfShoe, shuffleShoeWithVrfRng };

function resolveStateRootSeed(state: RoyalBlackjackRoomState): string {
  if (isValidSeedHex(state.randomSeed)) {
    return state.randomSeed;
  }
  return deriveSeedHex(
    LEGACY_FALLBACK_ROOT_SEED_HEX,
    "state-fallback-root",
    state.matchId || "match",
    String(state.matchSeq || 1)
  );
}

function restoreTargetRng(
  target: TableExecutionTarget,
  fallbackRootSeedHex?: string
): ChaCha20Rng {
  if (
    target.rngState &&
    isValidSeedHex(target.rngState.seedHex) &&
    Number.isSafeInteger(target.rngState.stream) &&
    target.rngState.stream >= 0 &&
    Number.isSafeInteger(target.rngState.wordPos) &&
    target.rngState.wordPos >= 0
  ) {
    return ChaCha20Rng.fromState(target.rngState);
  }
  const rootHex =
    fallbackRootSeedHex && isValidSeedHex(fallbackRootSeedHex)
      ? fallbackRootSeedHex
      : !isSubTable(target) && isValidSeedHex(target.randomSeed)
      ? target.randomSeed
      : LEGACY_FALLBACK_ROOT_SEED_HEX;
  const tableId = isSubTable(target) ? target.id : "table_1";
  return ChaCha20Rng.fromDerived(
    rootHex,
    "table_fallback_rng",
    tableId,
    String(target.roundsPlayed || 0)
  );
}

function reshuffleTargetShoeWithVrf(
  target: TableExecutionTarget,
  fallbackRootSeedHex?: string
): void {
  const rng = restoreTargetRng(target, fallbackRootSeedHex);
  target.deck = shuffleShoeWithVrfRng(rng, gameRules.deckCount);
  target.discardCount = 0;
  target.shuffleSeq = (target.shuffleSeq || 0) + 1;
  target.rngState = rng.getState();
}

/**
 * 权威手牌点数计算（A 软硬点自动降级：<=21 时尽量取 11，爆牌前自动降为 1）
 */
export function calculateHandScore(cards: PlayingCard[], includeHidden = false): number {
  let score = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.isHidden && !includeHidden) continue;
    if (c.value === "A") {
      aces += 1;
      score += 11;
    } else if (["J", "Q", "K"].includes(c.value)) {
      score += 10;
    } else {
      score += parseInt(c.value, 10);
    }
  }
  while (score > 21 && aces > 0) {
    score -= 10;
    aces -= 1;
  }
  return score;
}

type TableExecutionTarget = RoyalBlackjackRoomState | OnlineSubTableState;

function isSubTable(target: TableExecutionTarget): target is OnlineSubTableState {
  return "id" in target && typeof (target as OnlineSubTableState).id === "string";
}

function getTargetTableId(target: TableExecutionTarget): string {
  return isSubTable(target) ? target.id : "table_1";
}

function resolveTableTarget(
  state: RoyalBlackjackRoomState,
  tableId?: string
): TableExecutionTarget | null {
  if (!tableId || tableId === "table_1" || tableId === state.matchId) {
    return state;
  }
  if (!state.customTables) {
    state.customTables = {};
  }
  return state.customTables[tableId] || null;
}

function isPrivateBankrollRegularTable(
  target: TableExecutionTarget
): boolean {
  return (
    isSubTable(target) &&
    target.mode === "regular" &&
    target.houseId !== "system" &&
    Boolean(target.hasTableCode || target.tableCode)
  );
}

function recordPrivateSettlement(
  state: RoyalBlackjackRoomState,
  playerId: string,
  settlement: PrivateSessionSettlement,
  broadcasts?: unknown[]
): void {
  if (!state.recentPrivateSettlements) {
    state.recentPrivateSettlements = {};
  }
  const existing = state.recentPrivateSettlements[playerId] || [];
  const next = [settlement, ...existing].slice(0, 10);
  state.recentPrivateSettlements[playerId] = next;
  if (broadcasts) {
    broadcasts.push({
      type: "table:session_settled",
      playerId,
      settlement,
    });
  }
}

function settleAndCashOutPrivatePlayer(
  state: RoyalBlackjackRoomState,
  target: OnlineSubTableState,
  playerId: string,
  broadcasts?: unknown[],
  reason: PrivateSessionSettlement["reason"] = "leave_table",
  forceEvenIfSeated = false
): PrivateSessionSettlement | null {
  if (!isPrivateBankrollRegularTable(target)) return null;
  if (!forceEvenIfSeated && target.seats.some((s) => s.playerId === playerId)) {
    return null;
  }
  const hasBalanceEntry = Object.prototype.hasOwnProperty.call(target.balances, playerId);
  const remainingChips = Math.max(0, Math.round((target.balances[playerId] || 0) * 100) / 100);
  const totalBuyIn = Math.max(
    0,
    Math.round((target.buyInsByPlayer?.[playerId] || 0) * 100) / 100
  );
  if (!hasBalanceEntry && remainingChips === 0 && totalBuyIn === 0) {
    return null;
  }

  delete target.balances[playerId];
  if (target.buyInsByPlayer) {
    delete target.buyInsByPlayer[playerId];
  }

  if (remainingChips > 0) {
    const nextWallet = (state.walletCoins[playerId] ?? 0) + remainingChips;
    syncPlayerRegularBalanceAcrossTables(state, playerId, nextWallet);
  }

  const net = Math.round((remainingChips - totalBuyIn) * 100) / 100;
  const settlement: PrivateSessionSettlement = {
    id: `ps_${target.id}_${playerId}_${state.matchSeq}_${Math.round(state.elapsedSeconds * 1000)}`,
    tableId: target.id,
    tableName: target.name,
    role: "player",
    buyIn: totalBuyIn,
    cashOut: remainingChips,
    net,
    reason,
    timestamp: deterministicTimestampMs(state),
  };
  recordPrivateSettlement(state, playerId, settlement, broadcasts);
  persistRoomWalletsToDurableStore(state, [playerId]);
  return settlement;
}

function settleAndClosePrivateRegularTable(
  state: RoyalBlackjackRoomState,
  ct: OnlineSubTableState,
  broadcasts?: unknown[],
  reason: PrivateSessionSettlement["reason"] = "table_closed"
): void {
  const affectedPlayers = new Set<string>();
  if (ct.houseId && ct.houseId !== "system") {
    affectedPlayers.add(ct.houseId);
  }

  // 1. Refund any undealt bets from betting phase back into player's table stack
  if (ct.phase === "betting") {
    for (const seat of ct.seats) {
      if (seat.playerId && seat.hand && seat.hand.bet > 0) {
        const refund =
          seat.hand.bet +
          (seat.hand.sideBets?.pair || 0) +
          (seat.hand.sideBets?.twentyOnePlusThree || 0);
        ct.balances[seat.playerId] = (ct.balances[seat.playerId] || 0) + refund;
        ct.liquidity = Math.max(0, ct.liquidity - refund);
      }
    }
  }

  // 2. Clear seats and settle every player's independent table chip stack back to their wallet
  ct.seats = ct.seats.map((s) => ({
    ...s,
    playerId: null,
    hand: null,
    isReady: false,
  }));

  const participantIds = Array.from(
    new Set<string>([
      ...Object.keys(ct.balances || {}),
      ...Object.keys(ct.buyInsByPlayer || {}),
    ])
  );
  for (const pid of participantIds) {
    affectedPlayers.add(pid);
    settleAndCashOutPrivatePlayer(state, ct, pid, broadcasts, reason, true);
  }

  // 3. Return host's remaining real-wallet bankroll (liquidity) and emit host settlement receipt
  if (ct.houseId && ct.houseId !== "system") {
    const staked = Math.max(0, Math.round((ct.stakedFromWallet || 0) * 100) / 100);
    const unbackedBase = Math.max(0, ct.initialLiquidity - staked);
    const redeemable = Math.max(0, Math.round((ct.liquidity - unbackedBase) * 100) / 100);
    ct.liquidity = 0;
    ct.stakedFromWallet = 0;
    if (redeemable > 0) {
      syncPlayerRegularBalanceAcrossTables(
        state,
        ct.houseId,
        (state.walletCoins[ct.houseId] || 0) + redeemable
      );
    }
    if (staked > 0 || redeemable > 0) {
      const hostSettlement: PrivateSessionSettlement = {
        id: `hs_${ct.id}_${ct.houseId}_${state.matchSeq}_${Math.round(state.elapsedSeconds * 1000)}`,
        tableId: ct.id,
        tableName: ct.name,
        role: "host",
        buyIn: staked,
        cashOut: redeemable,
        net: Math.round((redeemable - staked) * 100) / 100,
        reason,
        timestamp: deterministicTimestampMs(state),
      };
      recordPrivateSettlement(state, ct.houseId, hostSettlement, broadcasts);
    }
  }

  ct.balances = {};
  ct.buyInsByPlayer = {};
  ct.deck = [];
  ct.roundHistory = [];
  ct.status = "closed";
  if (affectedPlayers.size > 0) {
    persistRoomWalletsToDurableStore(state, Array.from(affectedPlayers));
  }
}

function syncPlayerRegularBalanceAcrossTables(
  state: RoyalBlackjackRoomState,
  playerId: string,
  newBalance: number
): void {
  const clamped = Math.max(0, Math.round(newBalance * 100) / 100);
  state.walletCoins[playerId] = clamped;
  if (state.mode === "regular") {
    state.balances[playerId] = clamped;
  }
  if (state.customTables) {
    for (const ct of Object.values(state.customTables)) {
      if (ct.mode === "regular" && !isPrivateBankrollRegularTable(ct)) {
        const hasJoinedTable =
          ct.houseId === playerId ||
          Object.prototype.hasOwnProperty.call(ct.balances, playerId) ||
          ct.seats.some((s) => s.playerId === playerId);
        if (hasJoinedTable) {
          ct.balances[playerId] = clamped;
        }
      }
    }
  }
}

/**
 * 按本局 `turnOrder` 查找下一个仍处于 `playing` 状态的座位索引
 */
function findNextPlayingSeatInTurnOrder(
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

function drawCardFromShoe(target: TableExecutionTarget, fallbackRootSeedHex?: string): PlayingCard {
  if (target.deck.length === 0) {
    reshuffleTargetShoeWithVrf(target, fallbackRootSeedHex);
  }
  target.discardCount += 1;
  return target.deck.pop()!;
}

function dealInitialCards(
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
  // 检查切牌卡渗透率（6 副牌 312 张，达到 75% 渗透率即剩余 <= 78 张时才使用平台初始 VRF ChaCha20Rng 重洗，不每手换种子）
  const totalShoeCards = gameRules.deckCount * 52;
  const minRemainingBeforeCutCard = Math.floor(totalShoeCards * (1 - gameRules.shufflePenetration));
  if (target.deck.length <= minRemainingBeforeCutCard) {
    reshuffleTargetShoeWithVrf(target, rootSeedHex);
  }

  // 锦标赛模式：对未下注的在座玩家自动下最低注（禁止跳过），并执行前注 (Forced Ante)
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

  // 生成本局行动顺序（默认从右至左 seats.length-1 -> 0；若配置为 random 则使用 VRF ChaCha20Rng 无偏洗混座位顺序）
  const baseOrder = Array.from({ length: target.seats.length }, (_, i) => target.seats.length - 1 - i);
  if (target.order === "random") {
    const orderRng = restoreTargetRng(target, rootSeedHex);
    orderRng.shuffle(baseOrder);
    target.rngState = orderRng.getState();
  }
  target.turnOrder = baseOrder;

  // 第一轮发牌：按行动顺序给每个已下注座位发第 1 张明牌
  for (const idx of target.turnOrder) {
    const seat = target.seats[idx];
    if (seat && seat.playerId && seat.hand && seat.hand.bet > 0) {
      seat.hand.cards.push(drawCardFromShoe(target));
    }
  }

  // 庄家第 1 张明牌
  const dealerUpCard = drawCardFromShoe(target);

  // 第二轮发牌：按行动顺序给每个已下注座位发第 2 张明牌，立即裁决边注与天牌 Natural Blackjack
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

  // 庄家第 2 张暗牌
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
  const firstSeat = findNextPlayingSeatInTurnOrder(target);
  if (firstSeat === -1) {
    runDealerAndSettle(rootState, target, broadcasts);
  } else {
    target.phase = "playing";
    target.currentTurnSeatIndex = firstSeat;
    // 若触发了 75% 渗透率洗牌，服务端顺延 3.5 秒出牌计时以匹配客户端洗牌动效时长
    target.phaseStartElapsedSec = rootState.elapsedSeconds + (reshuffledThisDeal ? 3.5 : 0);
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

function buildSettlementUnit(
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
    durationMs: Math.max(1000, Math.round((rootState.elapsedSeconds - target.phaseStartElapsedSec) * 1000)),
    participants,
    ledgerReceipt: {
      idempotencyKey: `idem_${settlementUnitId}`,
      settlementUnitId,
      entries: ledgerEntries,
    },
  };
}

function runDealerAndSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[]
): void {
  target.phase = "dealer_turn";
  if (!target.dealerHand) return;

  // 翻开庄家暗牌
  target.dealerHand.cards = target.dealerHand.cards.map((c) => ({ ...c, isHidden: false }));
  target.dealerHand.score = calculateHandScore(target.dealerHand.cards, true);

  // 仅当场上存在未爆牌（stood 或 blackjack）的玩家手牌时，庄家才按 16 必补、17 停牌规则抽牌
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

    // 保险结算：庄家 2 张牌 21 点时，保险按 2:1 赔付（返还本金 + 2倍赔付 = 3倍 insuranceBet）
    if (h.insuranceBet > 0 && dealerBlackjack) {
      insuranceWin = h.insuranceBet * (gameRules.insurancePayout + 1);
      target.balances[pid] = (target.balances[pid] || 0) + insuranceWin;
      totalPayout += insuranceWin;
    }

    if (h.status === "busted") {
      h.status = "lost";
      pStat.handsLost += 1;
    } else {
      // 只有未分牌的初始两张 21 点才算 Natural Blackjack (3:2)
      const isSplit = Boolean(seat.isSplitHand || seat.originalSeatIndex !== undefined);
      const playerBlackjack = h.status === "blackjack" && h.cards.length === 2 && !isSplit;

      if (playerBlackjack && !dealerBlackjack) {
        h.status = "blackjack";
        mainHandWin = h.bet * (gameRules.blackjackPayout + 1); // 2.5x
        target.balances[pid] = (target.balances[pid] || 0) + mainHandWin;
        totalPayout += mainHandWin;
        pStat.handsWon += 1;
        pStat.blackjackCount += 1;
      } else if (dealerBlackjack && !playerBlackjack) {
        h.status = "lost";
        pStat.handsLost += 1;
      } else if (dealerBusted || h.score > dScore) {
        h.status = "won";
        mainHandWin = h.bet * 2; // 2x (1:1 payout)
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

  // 结算阶段保留分牌座位以便前端完整展示每手分牌的牌面、点数与输赢结果；进入下一局下注阶段时再清理分牌临时座位
  target.seats = target.seats.map((s, idx) => ({
    ...s,
    seatIndex: idx,
    isReady: false,
  }));

  target.roundsPlayed += 1;

  // 结算后不再自动补发免费币：余额输至 0 时保持 0，玩家需通过每日免费领取（+1,000）或购买金币获取筹码
  recordOwnerAnalyticsDelta(rootState, {
    rounds: 1,
    tokensPaidOut: roundNetDealerPayout,
  });

  // 锦标赛模式：盲注递增、零筹码淘汰与获胜规则裁决
  if (target.mode === "tournament" && target.tournament) {
    const t = target.tournament;

    if (
      t.isScheduledEscalation &&
      target.roundsPlayed % Math.max(1, t.escalationRounds || 5) === 0
    ) {
      target.minBet *= 2;
      t.minBetChips = (t.minBetChips || 50) * 2;
    }

    for (const seat of target.seats) {
      if (seat.playerId && (target.balances[seat.playerId] || 0) <= 0) {
        seat.playerId = null;
        seat.hand = null;
        seat.isReady = false;
        delete seat.isAgentSeat;
        delete seat.seatedAtElapsedSec;
      }
    }

    const activeSurvivors = Array.from(
      new Set(
        target.seats
          .filter((s) => s.playerId !== null && (target.balances[s.playerId!] || 0) > 0)
          .map((s) => s.playerId as string)
      )
    );

    const targetSurvivors = Math.max(1, t.targetSurvivors || 1);
    const hitSurvivorCap = Boolean(t.isSurvivorCap && activeSurvivors.length <= targetSurvivors);
    const hitRoundCap = Boolean(t.isHardCapRounds && target.roundsPlayed >= (t.maxRounds || 20));

    if (hitSurvivorCap || hitRoundCap || activeSurvivors.length === 0) {
      const grossPool = target.prizePoolCoins;
      const hostFeePct = Math.max(0, t.hostFeePct ?? 3);
      const platformFeePct = Math.max(0, t.platformFeePct ?? 2);
      const feePct = hostFeePct + platformFeePct;
      const netPrizePool = Math.max(0, Math.round(grossPool * (1 - feePct / 100)));
      const hostReward = Math.max(0, Math.round((grossPool * hostFeePct) / 100));

      if (isSubTable(target) && target.houseId !== "system" && hostReward > 0) {
        const nextHostCoins = (rootState.walletCoins[target.houseId] || 0) + hostReward;
        syncPlayerRegularBalanceAcrossTables(rootState, target.houseId, nextHostCoins);
      }

      const ranked = [...activeSurvivors].sort(
        (a, b) => (target.balances[b] || 0) - (target.balances[a] || 0)
      );
      const winners: { userId: string; name: string; chips: number; prizeCoins: number }[] = [];

      if (ranked.length > 0 && netPrizePool > 0) {
        if (t.prizeDistribution === "splitByChips" || !t.isSurvivorCap) {
          const totalChips = ranked.reduce(
            (sum, id) => sum + Math.max(1, target.balances[id] || 1),
            0
          );
          for (const uid of ranked) {
            const prizeCoins = Math.round(
              (netPrizePool * Math.max(1, target.balances[uid] || 1)) / totalChips
            );
            const nextWinnerCoins = (rootState.walletCoins[uid] || 0) + prizeCoins;
            syncPlayerRegularBalanceAcrossTables(rootState, uid, nextWinnerCoins);
            winners.push({
              userId: uid,
              name: rootState.playerNames?.[uid] || uid,
              chips: target.balances[uid] || 0,
              prizeCoins,
            });
          }
        } else {
          const topWinners = ranked.slice(0, Math.min(ranked.length, targetSurvivors));
          const paytableMap: Record<number, number[]> = {
            1: [1.0],
            2: [0.7, 0.3],
            3: [0.5, 0.3, 0.2],
            4: [0.4, 0.3, 0.2, 0.1],
            5: [0.35, 0.25, 0.2, 0.15, 0.05],
          };
          const weights = paytableMap[topWinners.length] || paytableMap[5];
          const weightSum = weights.slice(0, topWinners.length).reduce((a, b) => a + b, 0) || 1;
          topWinners.forEach((uid, idx) => {
            const prizeCoins = Math.round((netPrizePool * (weights[idx] || 0)) / weightSum);
            const nextWinnerCoins = (rootState.walletCoins[uid] || 0) + prizeCoins;
            syncPlayerRegularBalanceAcrossTables(rootState, uid, nextWinnerCoins);
            winners.push({
              userId: uid,
              name: rootState.playerNames?.[uid] || uid,
              chips: target.balances[uid] || 0,
              prizeCoins,
            });
          });
        }
      }

      const tournamentRecord: TournamentRecord = {
        id: `T-${String(target.tournamentHistory.length + 1).padStart(4, "0")}`,
        timestamp: deterministicTimestampMs(rootState, 1),
        rounds: target.roundsPlayed,
        seatsFilled: Math.max(winners.length, activeSurvivors.length),
        maxSeats: target.seats.length,
        ticketPrice: t.ticketPrice || 100,
        prizePool: netPrizePool,
        reason: hitSurvivorCap
          ? "Survivor Cap Reached"
          : hitRoundCap
          ? "Round Cap Reached"
          : "Knockout Finish",
        winners,
      };
      target.tournamentHistory.unshift(tournamentRecord);

      const participantSet = new Set<string>([
        ...(target.tournamentParticipants || []),
        ...Object.keys(target.balances || {}),
        ...winners.map((w) => w.userId),
      ]);
      if (!Array.isArray(rootState.matchTournamentResults)) {
        rootState.matchTournamentResults = [];
      }
      rootState.matchTournamentResults = [
        ...rootState.matchTournamentResults,
        {
          tableId: getTargetTableId(target),
          tableName: isSubTable(target) ? target.name : "Table #1",
          record: tournamentRecord,
          participantIds: Array.from(participantSet),
        },
      ].slice(-20);

      target.tournamentParticipants = [];
      target.prizePoolCoins = 0;
      target.roundsPlayed = 0;
      target.balances = {};
      target.seats = target.seats.map((s) => ({
        ...s,
        playerId: null,
        hand: null,
        isReady: false,
      }));
    }
  }

  target.phase = "settled";
  target.currentTurnSeatIndex = -1;
  target.phaseStartElapsedSec = rootState.elapsedSeconds;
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
  rootState.matchSettledRounds = [
    ...rootState.matchSettledRounds,
    {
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
    },
  ].slice(-100);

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

function cleanJsonInPlace(value: unknown, seen?: Set<object>): unknown {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") {
    const n = value as number;
    if (!Number.isFinite(n)) return null;
    return Object.is(n, -0) ? 0 : n;
  }
  if (t !== "object") return null;

  const tracker = seen || new Set<object>();
  const obj = value as object;
  if (tracker.has(obj)) return null;
  tracker.add(obj);

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      obj[i] = obj[i] === undefined ? null : cleanJsonInPlace(obj[i], tracker);
    }
    tracker.delete(obj);
    return obj;
  }

  const rec = obj as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const v = rec[key];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") {
      delete rec[key];
    } else {
      rec[key] = cleanJsonInPlace(v, tracker);
    }
  }
  tracker.delete(obj);
  return rec;
}

function sanitizeJson<T>(value: T): T {
  return cleanJsonInPlace(value) as T;
}

function sanitizeAvatarForState(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function mapSeatIndexBeforePreparingSettledTable(
  target: TableExecutionTarget,
  rawIdx: number
): number {
  const idx = Math.trunc(Number(rawIdx));
  if (!Number.isSafeInteger(idx) || idx < 0) return -1;
  if (target.phase !== "settled" || !target.seats.some((s) => s.isSplitHand)) {
    return idx;
  }
  const seatObj = target.seats[idx];
  if (!seatObj) return idx;
  if (!seatObj.isSplitHand) {
    return target.seats.slice(0, idx).filter((s) => !s.isSplitHand).length;
  }
  for (let i = idx - 1; i >= 0; i--) {
    const prev = target.seats[i];
    if (prev && !prev.isSplitHand && prev.playerId === seatObj.playerId) {
      return target.seats.slice(0, i).filter((s) => !s.isSplitHand).length;
    }
  }
  return -1;
}

function prepareNextBettingPhaseIfSettled(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget
): void {
  if (target.phase !== "settled") return;
  target.phase = "betting";
  target.dealerHand = null;
  target.currentTurnSeatIndex = -1;
  target.phaseStartElapsedSec = rootState.elapsedSeconds;
  target.seats = target.seats
    .filter((s) => !s.isSplitHand)
    .map((seat, idx) => {
      const nextSeat: RoomSeatState = {
        ...seat,
        seatIndex: idx,
        isReady: false,
        hand: null,
      };
      if (nextSeat.playerId) {
        nextSeat.seatedAtElapsedSec = rootState.elapsedSeconds;
      } else {
        delete nextSeat.seatedAtElapsedSec;
      }
      delete nextSeat.isSplitHand;
      delete nextSeat.originalSeatIndex;
      return nextSeat;
    });
  target.turnOrder = target.seats.map((_, i) => target.seats.length - 1 - i);
}

export const ROYAL_BLACKJACK_RESULT_DEFINITION: GameResultDefinition = {
  version: "1.1.0",
  unitTypes: ["hand"],
  metrics: [
    { id: "hands_played", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "hands_won", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "hands_lost", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "hands_pushed", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "blackjack_count", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "double_count", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "split_count", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_hands", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_wins", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_net", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_gross_win", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "sum" },
    { id: "pair_wins", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "plus3_wins", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "best_single_win", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "max" },
    { id: "net_coins_delta", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "sum" },
    { id: "ending_balance", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "max" },
  ],
};

function buildResultUnitEventsFromSettlement(target: TableExecutionTarget, matchId: string): GameResultEvent[] {
  const unit = target.lastSettlementUnit;
  if (!unit || !Array.isArray(unit.participants) || unit.participants.length === 0) {
    return [];
  }
  return [
    {
      schemaVersion: 1,
      eventId: `evt_${unit.settlementUnitId}`,
      matchId,
      unitId: unit.settlementUnitId,
      unitType: "hand",
      rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
      definitionVersion: ROYAL_BLACKJACK_RESULT_DEFINITION.version,
      occurredAt: Math.max(0, unit.timestampMs || 0),
      participants: unit.participants.map((p) => ({
        playerId: p.playerId,
        outcome: p.outcome === "win" || p.outcome === "loss" || p.outcome === "push" ? p.outcome : "push",
        metrics: {
          hands_played: Number(p.metrics.hands_played) || 0,
          hands_won: Number(p.metrics.hands_won) || 0,
          hands_lost: Number(p.metrics.hands_lost) || 0,
          hands_pushed: Number(p.metrics.hands_pushed) || 0,
          blackjack_count: Number(p.metrics.blackjack_count) || 0,
          double_count: Number(p.metrics.double_count) || 0,
          split_count: Number(p.metrics.split_count) || 0,
          side_bet_hands: Number(p.metrics.side_bet_hands) || 0,
          side_bet_wins: Number(p.metrics.side_bet_wins) || 0,
          side_bet_net: Number(p.metrics.side_bet_net) || 0,
          side_bet_gross_win: Number(p.metrics.side_bet_gross_win) || 0,
          pair_wins: Number(p.metrics.pair_wins) || 0,
          plus3_wins: Number(p.metrics.plus3_wins) || 0,
          best_single_win: Number(p.metrics.best_single_win) || 0,
          net_coins_delta: Number(p.metrics.net_coins_delta) || 0,
          ending_balance: Number(p.metrics.ending_balance) || 0,
        },
      })),
    },
  ];
}

function advanceTurnOrSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[]
): void {
  const nextSeat = findNextPlayingSeatInTurnOrder(target, target.currentTurnSeatIndex);
  if (nextSeat === -1) {
    runDealerAndSettle(rootState, target, broadcasts);
  } else {
    target.currentTurnSeatIndex = nextSeat;
    target.phaseStartElapsedSec = rootState.elapsedSeconds;
  }
}

/**
 * 联机房间生命周期调谐：
 * 1. 当所有系统桌满座时自动扩容新系统桌（table_2, table_3...），并在多余系统桌空闲时回收
 * 2. 自建桌在无人落座达到 maxHostingTimeMs 后自动关闭并退还流动性或未开赛门票
 */
function reconcileOnlineRoomTables(state: RoyalBlackjackRoomState): void {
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

  // 系统桌自动扩容与回收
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

/**
 * 服务端反向平台客户端 (RandSeed Server SDK PlatformClient)
 * 用于在固定运行时容器环境中向 http://platform.players、http://platform.data、http://platform.db、http://platform.kv 发起反向调用
 */
export const randseedPlatformClient = new PlatformClient({
  fetch: (input, init) => {
    const signal = init?.signal ?? AbortSignal.timeout(300);
    return globalThis.fetch(input, { ...init, signal });
  },
});

let platformPlayersBackoffUntilMs = 0;

/**
 * 通过更新后的后端 SDK 接口 randseedPlatformClient.getPlayers() 读取在线玩家的
 * displayName、avatarUrl 与 isGameCreator（isOwner），同步到权威状态中供全桌与前端展示。
 */
export async function syncPlatformPlayerProfilesIntoState(
  state: RoyalBlackjackRoomState
): Promise<boolean> {
  if (!process.env.PLATFORM_PLAYERS_URL) {
    return false;
  }
  if (Date.now() < platformPlayersBackoffUntilMs) {
    return false;
  }
  try {
    const roster = await readWithTimeout(randseedPlatformClient.getPlayers(), 800);
    if (roster === PLATFORM_READ_TIMEOUT || !Array.isArray(roster)) {
      platformPlayersBackoffUntilMs = Date.now() + 5000;
      return false;
    }
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    const ownerSet = new Set<string>(
      Array.isArray(state.ownerPlayerIds) ? state.ownerPlayerIds : []
    );
    let mutated = false;

    for (const p of roster) {
      if (!p || typeof p.playerId !== "string" || !p.playerId.trim()) continue;
      const pid = p.playerId.trim();

      if (typeof p.displayName === "string" && p.displayName.trim().length > 0) {
        const strippedName = p.displayName.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
        const cleanName = Array.from(strippedName).slice(0, 60).join("").trim();
        if (cleanName && state.playerNames[pid] !== cleanName) {
          state.playerNames[pid] = cleanName;
          mutated = true;
        }
        if (cleanName && state.customTables) {
          for (const ct of Object.values(state.customTables)) {
            if (ct && ct.houseId === pid && ct.houseName !== cleanName) {
              ct.houseName = cleanName;
              mutated = true;
            }
          }
        }
      }

      if (typeof p.avatarUrl === "string" && p.avatarUrl.trim().length > 0) {
        const trimmedAvatar = p.avatarUrl.trim();
        const isSafeAvatar =
          trimmedAvatar.length <= 4096 &&
          !/[\u0000-\u001f\u007f-\u009f]/.test(trimmedAvatar) &&
          (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmedAvatar) ||
            (() => {
              try {
                const parsed = new URL(trimmedAvatar);
                return (
                  parsed.protocol === "https:" &&
                  !parsed.username &&
                  !parsed.password &&
                  !parsed.hash
                );
              } catch {
                return false;
              }
            })());
        if (isSafeAvatar && state.playerAvatars[pid] !== trimmedAvatar) {
          state.playerAvatars[pid] = trimmedAvatar;
          mutated = true;
        }
        if (isSafeAvatar && state.customTables) {
          for (const ct of Object.values(state.customTables)) {
            if (ct && ct.houseId === pid && ct.houseAvatar !== trimmedAvatar) {
              ct.houseAvatar = trimmedAvatar;
              mutated = true;
            }
          }
        }
      }

      if (p.isGameCreator === true && !ownerSet.has(pid)) {
        ownerSet.add(pid);
        mutated = true;
      }
    }

    state.ownerPlayerIds = Array.from(ownerSet);
    return mutated;
  } catch {
    platformPlayersBackoffUntilMs = Date.now() + 5000;
    return false;
  }
}

export const PLAYER_STANDINGS_COLLECTION = "playerStandings";

export const ROYAL_BLACKJACK_GAME_DATA_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    season: "number",
    netProfit: "number",
    handsPlayed: "number",
    handsWon: "number",
    blackjacks: "number",
    walletCoins: "number",
    updatedAtMs: "number",
  },
  indexes: ["netProfit", "handsWon", "updatedAtMs"],
  compoundIndexes: [["season", "netProfit"]],
};

export interface BlackjackDurablePlayerStanding {
  [key: string]: number;
  season: number;
  netProfit: number;
  handsPlayed: number;
  handsWon: number;
  blackjacks: number;
  walletCoins: number;
  updatedAtMs: number;
}

export const PLAYER_DAILY_CLAIMS_COLLECTION = "playerDailyClaims";

export const PLAYER_DAILY_CLAIMS_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    claimDayNum: "number",
    updatedAtMs: "number",
  },
  indexes: ["updatedAtMs"],
};

export interface PlayerDailyClaimRecord {
  [key: string]: number;
  claimDayNum: number;
  updatedAtMs: number;
}

export const OWNER_ANALYTICS_COLLECTION = "ownerAnalytics";
export const OWNER_ANALYTICS_GLOBAL_ID = "global";

export const OWNER_ANALYTICS_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    totalUsersCount: "number",
    totalTokensIssued: "number",
    totalTokensPaidOut: "number",
    totalRefillsCount: "number",
    totalRoundsPlayed: "number",
    totalVisits: "number",
    totalTablesCreated: "number",
    updatedAtMs: "number",
  },
  indexes: ["updatedAtMs"],
};

const PLATFORM_READ_TIMEOUT = Symbol("PLATFORM_READ_TIMEOUT");
const PLATFORM_DATA_READ_TIMEOUT_MS = 2500;

let gameDataSchemaRegistered = false;
let dailyClaimsSchemaRegistered = false;
let ownerAnalyticsSchemaRegistered = false;
let gameDataDisabled = false;
let standingsCollectionDisabled = false;
let dailyClaimsCollectionDisabled = false;
let ownerAnalyticsCollectionDisabled = false;
let platformDataTransportBackoffUntilMs = 0;

function handlePlatformSchemaError(err: unknown, disableCollection: () => void): void {
  if (err instanceof PlatformDataError) {
    if (err.code === "GAME_DATA_DISABLED") {
      gameDataDisabled = true;
      return;
    }
    if (!err.retryable && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
      disableCollection();
    }
    return;
  }
  // Back off briefly on DNS / connection failures (e.g. outside RandSeed container) to avoid 50x parallel timeouts
  if (err instanceof PlatformDataTransportError || err instanceof Error) {
    platformDataTransportBackoffUntilMs = Date.now() + 5000;
  }
}

export async function ensureBlackjackGameDataSchema(): Promise<boolean> {
  if (gameDataDisabled || standingsCollectionDisabled) return false;
  if (gameDataSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  try {
    await randseedPlatformClient.data.registerSchema(
      PLAYER_STANDINGS_COLLECTION,
      ROYAL_BLACKJACK_GAME_DATA_SCHEMA
    );
    gameDataSchemaRegistered = true;
    return true;
  } catch (err) {
    handlePlatformSchemaError(err, () => {
      standingsCollectionDisabled = true;
    });
    return false;
  }
}

export async function ensureDailyClaimsGameDataSchema(): Promise<boolean> {
  if (gameDataDisabled || dailyClaimsCollectionDisabled) return false;
  if (dailyClaimsSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  try {
    await randseedPlatformClient.data.registerSchema(
      PLAYER_DAILY_CLAIMS_COLLECTION,
      PLAYER_DAILY_CLAIMS_SCHEMA
    );
    dailyClaimsSchemaRegistered = true;
    return true;
  } catch (err) {
    handlePlatformSchemaError(err, () => {
      dailyClaimsCollectionDisabled = true;
    });
    return false;
  }
}

export async function ensureOwnerAnalyticsSchema(): Promise<boolean> {
  if (gameDataDisabled || ownerAnalyticsCollectionDisabled) return false;
  if (ownerAnalyticsSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  try {
    await randseedPlatformClient.data.registerSchema(
      OWNER_ANALYTICS_COLLECTION,
      OWNER_ANALYTICS_SCHEMA
    );
    ownerAnalyticsSchemaRegistered = true;
    return true;
  } catch (err) {
    handlePlatformSchemaError(err, () => {
      ownerAnalyticsCollectionDisabled = true;
    });
    return false;
  }
}

async function readWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs = PLATFORM_DATA_READ_TIMEOUT_MS
): Promise<T | typeof PLATFORM_READ_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | typeof PLATFORM_READ_TIMEOUT>([
      promise,
      new Promise<typeof PLATFORM_READ_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(PLATFORM_READ_TIMEOUT), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface DurableAccountSnapshot {
  walletCoins: number;
  liquidWalletCoins: number;
  lastDailyClaimDay?: string;
  activeMatchId?: string;
  netProfit: number;
  handsPlayed: number;
  handsWon: number;
  blackjacks: number;
  revision: number;
  updatedAtMs: number;
}

interface OwnerAnalyticsDelta {
  users?: number;
  tokensIssued?: number;
  tokensPaidOut?: number;
  refills?: number;
  rounds?: number;
  visits?: number;
  tablesCreated?: number;
}

const inMemoryPlayerAccountLedger = new Map<string, DurableAccountSnapshot>();
let persistedPrimaryRoundHistory: RoomRoundSummary[] = [];
let persistedRecentSettledRounds: ArchivedRoundPayload[] = [];
let cachedOwnerAnalytics: OwnerAnalyticsSnapshot = {
  totalUsersCount: 0,
  totalTokensIssued: 0,
  totalTokensPaidOut: 0,
  totalRefillsCount: 0,
  totalRoundsPlayed: 0,
  totalVisits: 0,
  totalTablesCreated: 0,
  updatedAtMs: 0,
  syncedAtMs: 0,
  source: "durable_ledger",
};
let cachedOwnerAnalyticsRevision = 0;
let pendingOwnerAnalyticsDelta: Required<OwnerAnalyticsDelta> = {
  users: 0,
  tokensIssued: 0,
  tokensPaidOut: 0,
  refills: 0,
  rounds: 0,
  visits: 0,
  tablesCreated: 0,
};
let ownerAnalyticsFlushInFlight: Promise<void> | null = null;
let ownerAnalyticsLastHydratedAtMs = 0;
let diskLedgerLoaded = false;
const DISK_LEDGER_PATH = "/tmp/royal-blackjack-account-ledger.json";

function getNodeFs(): any | null {
  try {
    const proc = (globalThis as any).process;
    if (proc && typeof proc.getBuiltinModule === "function") {
      return proc.getBuiltinModule("node:fs");
    }
  } catch {
    // Ignore in environments without node:fs
  }
  return null;
}

function cleanPositiveInt(val: unknown): number {
  const n = Math.max(0, Math.round(Number(val) || 0));
  return Object.is(n, -0) ? 0 : n;
}

function loadDiskLedgerOnce(): void {
  if (diskLedgerLoaded) return;
  diskLedgerLoaded = true;
  const fs = getNodeFs();
  if (!fs) return;
  try {
    if (!fs.existsSync(DISK_LEDGER_PATH)) return;
    const raw = fs.readFileSync(DISK_LEDGER_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (parsed.accounts && typeof parsed.accounts === "object") {
        for (const [pid, entry] of Object.entries(parsed.accounts)) {
          if (
            pid &&
            entry &&
            typeof entry === "object" &&
            typeof (entry as any).walletCoins === "number"
          ) {
            inMemoryPlayerAccountLedger.set(pid, entry as DurableAccountSnapshot);
          }
        }
      }
      if (Array.isArray(parsed.primaryRoundHistory)) {
        persistedPrimaryRoundHistory = parsed.primaryRoundHistory.slice(0, 50);
      }
      if (Array.isArray(parsed.recentSettledRounds)) {
        persistedRecentSettledRounds = parsed.recentSettledRounds.slice(-100);
      }
      if (parsed.ownerAnalytics && typeof parsed.ownerAnalytics === "object") {
        const oa = parsed.ownerAnalytics as Partial<OwnerAnalyticsSnapshot>;
        cachedOwnerAnalytics = {
          totalUsersCount: Math.max(
            cleanPositiveInt(oa.totalUsersCount),
            inMemoryPlayerAccountLedger.size
          ),
          totalTokensIssued: Math.max(
            cleanPositiveInt(oa.totalTokensIssued),
            inMemoryPlayerAccountLedger.size * DEFAULT_GAME_COINS
          ),
          totalTokensPaidOut: cleanPositiveInt(oa.totalTokensPaidOut),
          totalRefillsCount: cleanPositiveInt(oa.totalRefillsCount),
          totalRoundsPlayed: cleanPositiveInt(oa.totalRoundsPlayed),
          totalVisits: cleanPositiveInt(oa.totalVisits),
          totalTablesCreated: cleanPositiveInt(oa.totalTablesCreated),
          updatedAtMs: cleanPositiveInt(oa.updatedAtMs),
          syncedAtMs: cleanPositiveInt(oa.syncedAtMs),
          source: oa.source === "platform_data" ? "platform_data" : "durable_ledger",
        };
      } else if (inMemoryPlayerAccountLedger.size > 0) {
        let sumHands = 0;
        for (const acc of inMemoryPlayerAccountLedger.values()) {
          sumHands += cleanPositiveInt(acc.handsPlayed);
        }
        cachedOwnerAnalytics = {
          ...cachedOwnerAnalytics,
          totalUsersCount: Math.max(cachedOwnerAnalytics.totalUsersCount, inMemoryPlayerAccountLedger.size),
          totalTokensIssued: Math.max(
            cachedOwnerAnalytics.totalTokensIssued,
            inMemoryPlayerAccountLedger.size * DEFAULT_GAME_COINS
          ),
          totalRoundsPlayed: Math.max(cachedOwnerAnalytics.totalRoundsPlayed, sumHands),
          updatedAtMs: Date.now(),
        };
      }
    }
  } catch {
    // Ignore disk read error
  }
}

function saveDiskLedger(): void {
  const fs = getNodeFs();
  if (!fs) return;
  try {
    const accounts: Record<string, DurableAccountSnapshot> = {};
    for (const [pid, snap] of inMemoryPlayerAccountLedger.entries()) {
      accounts[pid] = snap;
    }
    fs.writeFileSync(
      DISK_LEDGER_PATH,
      JSON.stringify({
        accounts,
        primaryRoundHistory: persistedPrimaryRoundHistory.slice(0, 50),
        recentSettledRounds: persistedRecentSettledRounds.slice(-100),
        ownerAnalytics: cachedOwnerAnalytics,
      }),
      "utf8"
    );
  } catch {
    // Ignore disk write error
  }
}

function hasPendingOwnerAnalyticsDelta(): boolean {
  return (
    pendingOwnerAnalyticsDelta.users > 0 ||
    pendingOwnerAnalyticsDelta.tokensIssued > 0 ||
    pendingOwnerAnalyticsDelta.tokensPaidOut > 0 ||
    pendingOwnerAnalyticsDelta.refills > 0 ||
    pendingOwnerAnalyticsDelta.rounds > 0 ||
    pendingOwnerAnalyticsDelta.visits > 0 ||
    pendingOwnerAnalyticsDelta.tablesCreated > 0
  );
}

async function flushOwnerAnalyticsDeltaToPlatformDataAsync(): Promise<void> {
  if (gameDataDisabled || !hasPendingOwnerAnalyticsDelta()) return;
  if (ownerAnalyticsFlushInFlight) return ownerAnalyticsFlushInFlight;

  ownerAnalyticsFlushInFlight = (async () => {
    let flushedOk = false;
    const batch: Required<OwnerAnalyticsDelta> = { ...pendingOwnerAnalyticsDelta };
    pendingOwnerAnalyticsDelta = {
      users: 0,
      tokensIssued: 0,
      tokensPaidOut: 0,
      refills: 0,
      rounds: 0,
      visits: 0,
      tablesCreated: 0,
    };

    try {
      const schemaOk = await Promise.race<boolean>([
        ensureOwnerAnalyticsSchema(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 900)),
      ]);
      if (!schemaOk) {
        pendingOwnerAnalyticsDelta.users += batch.users;
        pendingOwnerAnalyticsDelta.tokensIssued += batch.tokensIssued;
        pendingOwnerAnalyticsDelta.tokensPaidOut += batch.tokensPaidOut;
        pendingOwnerAnalyticsDelta.refills += batch.refills;
        pendingOwnerAnalyticsDelta.rounds += batch.rounds;
        pendingOwnerAnalyticsDelta.visits += batch.visits;
        pendingOwnerAnalyticsDelta.tablesCreated += batch.tablesCreated;
        return;
      }

      const now = Date.now();
      const baseIdem = `oa_${now}_${Math.random().toString(36).slice(2, 7)}`.replace(
        /[^A-Za-z0-9._:-]/g,
        "_"
      );

      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await readWithTimeout(
          randseedPlatformClient.data.get<OwnerAnalyticsLedger>(
            OWNER_ANALYTICS_COLLECTION,
            OWNER_ANALYTICS_GLOBAL_ID
          ),
          1500
        );
        if (remote === PLATFORM_READ_TIMEOUT) {
          throw new Error("OWNER_ANALYTICS_READ_TIMEOUT");
        }

        const remoteVal = remote && !remote.deleted && remote.value ? remote.value : null;
        const expectedRevision = typeof remote?.revision === "number" ? remote.revision : 0;

        // If the remote global ledger does not exist yet, initialize it from cachedOwnerAnalytics baseline
        const baseUsers = remoteVal
          ? cleanPositiveInt(remoteVal.totalUsersCount)
          : Math.max(0, cachedOwnerAnalytics.totalUsersCount - batch.users);
        const baseIssued = remoteVal
          ? cleanPositiveInt(remoteVal.totalTokensIssued)
          : Math.max(0, cachedOwnerAnalytics.totalTokensIssued - batch.tokensIssued);
        const basePaidOut = remoteVal
          ? cleanPositiveInt(remoteVal.totalTokensPaidOut)
          : Math.max(0, cachedOwnerAnalytics.totalTokensPaidOut - batch.tokensPaidOut);
        const baseRefills = remoteVal
          ? cleanPositiveInt(remoteVal.totalRefillsCount)
          : Math.max(0, cachedOwnerAnalytics.totalRefillsCount - batch.refills);
        const baseRounds = remoteVal
          ? cleanPositiveInt(remoteVal.totalRoundsPlayed)
          : Math.max(0, cachedOwnerAnalytics.totalRoundsPlayed - batch.rounds);
        const baseVisits = remoteVal
          ? cleanPositiveInt(remoteVal.totalVisits)
          : Math.max(0, cachedOwnerAnalytics.totalVisits - batch.visits);
        const baseTablesCreated = remoteVal
          ? cleanPositiveInt(remoteVal.totalTablesCreated)
          : Math.max(0, cachedOwnerAnalytics.totalTablesCreated - batch.tablesCreated);

        const nextLedger: OwnerAnalyticsLedger = {
          totalUsersCount: baseUsers + batch.users,
          totalTokensIssued: baseIssued + batch.tokensIssued,
          totalTokensPaidOut: basePaidOut + batch.tokensPaidOut,
          totalRefillsCount: baseRefills + batch.refills,
          totalRoundsPlayed: baseRounds + batch.rounds,
          totalVisits: baseVisits + batch.visits,
          totalTablesCreated: baseTablesCreated + batch.tablesCreated,
          updatedAtMs: Date.now(),
        };

        try {
          const receipt = await randseedPlatformClient.data.put<OwnerAnalyticsLedger>({
            idempotencyKey: attempt === 0 ? baseIdem : `${baseIdem}_r${attempt}`,
            collection: OWNER_ANALYTICS_COLLECTION,
            id: OWNER_ANALYTICS_GLOBAL_ID,
            expectedRevision,
            value: nextLedger,
          });
          const newRev = receipt?.items?.[0]?.revision;
          if (typeof newRev === "number") {
            cachedOwnerAnalyticsRevision = newRev;
          }
          cachedOwnerAnalytics = {
            totalUsersCount: nextLedger.totalUsersCount + pendingOwnerAnalyticsDelta.users,
            totalTokensIssued: nextLedger.totalTokensIssued + pendingOwnerAnalyticsDelta.tokensIssued,
            totalTokensPaidOut: nextLedger.totalTokensPaidOut + pendingOwnerAnalyticsDelta.tokensPaidOut,
            totalRefillsCount: nextLedger.totalRefillsCount + pendingOwnerAnalyticsDelta.refills,
            totalRoundsPlayed: nextLedger.totalRoundsPlayed + pendingOwnerAnalyticsDelta.rounds,
            totalVisits: nextLedger.totalVisits + pendingOwnerAnalyticsDelta.visits,
            totalTablesCreated: nextLedger.totalTablesCreated + pendingOwnerAnalyticsDelta.tablesCreated,
            updatedAtMs: nextLedger.updatedAtMs,
            syncedAtMs: Date.now(),
            source: "platform_data",
          };
          saveDiskLedger();
          flushedOk = true;
          return;
        } catch (putErr) {
          if (putErr instanceof PlatformDataError && putErr.status === 409) {
            continue;
          }
          throw putErr;
        }
      }
    } catch {
      // Restore deltas if transient failure occurred so nothing is lost
      pendingOwnerAnalyticsDelta.users += batch.users;
      pendingOwnerAnalyticsDelta.tokensIssued += batch.tokensIssued;
      pendingOwnerAnalyticsDelta.tokensPaidOut += batch.tokensPaidOut;
      pendingOwnerAnalyticsDelta.refills += batch.refills;
      pendingOwnerAnalyticsDelta.rounds += batch.rounds;
      pendingOwnerAnalyticsDelta.visits += batch.visits;
      pendingOwnerAnalyticsDelta.tablesCreated += batch.tablesCreated;
    } finally {
      ownerAnalyticsFlushInFlight = null;
      // Only chain an immediate follow-up flush when the previous write succeeded and new deltas arrived in flight;
      // otherwise keep deltas buffered until the next game event to prevent infinite background retry storms.
      if (flushedOk && !gameDataDisabled && hasPendingOwnerAnalyticsDelta()) {
        const timer = setTimeout(() => {
          void flushOwnerAnalyticsDeltaToPlatformDataAsync();
        }, 400);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  return ownerAnalyticsFlushInFlight;
}

function recordOwnerAnalyticsDelta(
  state: RoyalBlackjackRoomState | null,
  delta: OwnerAnalyticsDelta
): void {
  loadDiskLedgerOnce();
  const dUsers = cleanPositiveInt(delta.users);
  const dIssued = cleanPositiveInt(delta.tokensIssued);
  const dPaidOut = cleanPositiveInt(delta.tokensPaidOut);
  const dRefills = cleanPositiveInt(delta.refills);
  const dRounds = cleanPositiveInt(delta.rounds);
  const dVisits = cleanPositiveInt(delta.visits);
  const dTables = cleanPositiveInt(delta.tablesCreated);

  if (!dUsers && !dIssued && !dPaidOut && !dRefills && !dRounds && !dVisits && !dTables) {
    return;
  }

  pendingOwnerAnalyticsDelta.users += dUsers;
  pendingOwnerAnalyticsDelta.tokensIssued += dIssued;
  pendingOwnerAnalyticsDelta.tokensPaidOut += dPaidOut;
  pendingOwnerAnalyticsDelta.refills += dRefills;
  pendingOwnerAnalyticsDelta.rounds += dRounds;
  pendingOwnerAnalyticsDelta.visits += dVisits;
  pendingOwnerAnalyticsDelta.tablesCreated += dTables;

  const now = Date.now();
  cachedOwnerAnalytics = {
    totalUsersCount: Math.max(
      cachedOwnerAnalytics.totalUsersCount + dUsers,
      inMemoryPlayerAccountLedger.size
    ),
    totalTokensIssued: cachedOwnerAnalytics.totalTokensIssued + dIssued,
    totalTokensPaidOut: cachedOwnerAnalytics.totalTokensPaidOut + dPaidOut,
    totalRefillsCount: cachedOwnerAnalytics.totalRefillsCount + dRefills,
    totalRoundsPlayed: cachedOwnerAnalytics.totalRoundsPlayed + dRounds,
    totalVisits: cachedOwnerAnalytics.totalVisits + dVisits,
    totalTablesCreated: cachedOwnerAnalytics.totalTablesCreated + dTables,
    updatedAtMs: now,
    syncedAtMs: cachedOwnerAnalytics.syncedAtMs || now,
    source: cachedOwnerAnalytics.source,
  };

  if (state) {
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
  }
  saveDiskLedger();
  void flushOwnerAnalyticsDeltaToPlatformDataAsync();
}

export async function hydrateOwnerAnalyticsFromPlatform(
  state?: RoyalBlackjackRoomState | null,
  forceRefresh = false
): Promise<OwnerAnalyticsSnapshot> {
  loadDiskLedgerOnce();
  const now = Date.now();
  if (!forceRefresh && now - ownerAnalyticsLastHydratedAtMs < 10_000 && cachedOwnerAnalytics.syncedAtMs > 0) {
    if (state) {
      state.ownerAnalytics = { ...cachedOwnerAnalytics };
    }
    return { ...cachedOwnerAnalytics };
  }
  ownerAnalyticsLastHydratedAtMs = now;

  // Flush any buffered deltas first so platform.data reflects our latest local increments
  if (hasPendingOwnerAnalyticsDelta()) {
    await Promise.race([
      flushOwnerAnalyticsDeltaToPlatformDataAsync(),
      new Promise<void>((resolve) => setTimeout(resolve, 600)),
    ]);
  }

  if (!gameDataDisabled) {
    try {
      const [ownerSchemaOk, standingsSchemaOk] = await Promise.race<[boolean, boolean]>([
        Promise.all([ensureOwnerAnalyticsSchema(), ensureBlackjackGameDataSchema()]),
        new Promise<[boolean, boolean]>((resolve) => setTimeout(() => resolve([false, false]), 800)),
      ]);

      const [remoteLedgerRec, standingsCountAgg, standingsHandsAgg] = await Promise.race([
        Promise.all([
          ownerSchemaOk
            ? randseedPlatformClient.data
                .get<OwnerAnalyticsLedger>(OWNER_ANALYTICS_COLLECTION, OWNER_ANALYTICS_GLOBAL_ID)
                .catch(() => null)
            : Promise.resolve(null),
          standingsSchemaOk
            ? randseedPlatformClient.data
                .aggregate({
                  collection: PLAYER_STANDINGS_COLLECTION,
                  metric: { op: "count" },
                  scanLimit: 1000,
                })
                .catch(() => null)
            : Promise.resolve(null),
          standingsSchemaOk
            ? randseedPlatformClient.data
                .aggregate({
                  collection: PLAYER_STANDINGS_COLLECTION,
                  metric: { op: "sum", field: "handsPlayed" },
                  scanLimit: 1000,
                })
                .catch(() => null)
            : Promise.resolve(null),
        ]),
        new Promise<[null, null, null]>((resolve) => setTimeout(() => resolve([null, null, null]), 900)),
      ]);

      if (ownerSchemaOk || standingsSchemaOk) {
        const remoteVal =
          remoteLedgerRec && !remoteLedgerRec.deleted && remoteLedgerRec.value
            ? remoteLedgerRec.value
            : null;
        if (typeof remoteLedgerRec?.revision === "number") {
          cachedOwnerAnalyticsRevision = remoteLedgerRec.revision;
        }
        const standingsCount = cleanPositiveInt(standingsCountAgg?.value);
        const standingsHands = cleanPositiveInt(standingsHandsAgg?.value);

        const mergedUsers = Math.max(
          cleanPositiveInt(remoteVal?.totalUsersCount),
          standingsCount,
          inMemoryPlayerAccountLedger.size,
          cachedOwnerAnalytics.totalUsersCount
        );
        const mergedIssued = Math.max(
          cleanPositiveInt(remoteVal?.totalTokensIssued),
          mergedUsers * DEFAULT_GAME_COINS,
          cachedOwnerAnalytics.totalTokensIssued
        );
        const mergedPaidOut = Math.max(
          cleanPositiveInt(remoteVal?.totalTokensPaidOut),
          cachedOwnerAnalytics.totalTokensPaidOut
        );
        const mergedRefills = Math.max(
          cleanPositiveInt(remoteVal?.totalRefillsCount),
          cachedOwnerAnalytics.totalRefillsCount
        );
        const mergedRounds = Math.max(
          cleanPositiveInt(remoteVal?.totalRoundsPlayed),
          standingsHands,
          cachedOwnerAnalytics.totalRoundsPlayed
        );
        const mergedVisits = Math.max(
          cleanPositiveInt(remoteVal?.totalVisits),
          cachedOwnerAnalytics.totalVisits
        );
        const mergedTables = Math.max(
          cleanPositiveInt(remoteVal?.totalTablesCreated),
          cachedOwnerAnalytics.totalTablesCreated
        );

        // If ownerAnalytics/global didn't exist yet on platform.data, seed it with the backfilled historical totals!
        if (ownerSchemaOk && !remoteVal && (mergedUsers > 0 || mergedRounds > 0)) {
          const seedDoc: OwnerAnalyticsLedger = {
            totalUsersCount: mergedUsers,
            totalTokensIssued: mergedIssued,
            totalTokensPaidOut: mergedPaidOut,
            totalRefillsCount: mergedRefills,
            totalRoundsPlayed: mergedRounds,
            totalVisits: mergedVisits,
            totalTablesCreated: mergedTables,
            updatedAtMs: Date.now(),
          };
          void randseedPlatformClient.data
            .put<OwnerAnalyticsLedger>({
              idempotencyKey: `oa_seed_${Date.now()}`,
              collection: OWNER_ANALYTICS_COLLECTION,
              id: OWNER_ANALYTICS_GLOBAL_ID,
              expectedRevision: cachedOwnerAnalyticsRevision || 0,
              value: seedDoc,
            })
            .catch(() => {});
        }

        cachedOwnerAnalytics = {
          totalUsersCount: mergedUsers + pendingOwnerAnalyticsDelta.users,
          totalTokensIssued: mergedIssued + pendingOwnerAnalyticsDelta.tokensIssued,
          totalTokensPaidOut: mergedPaidOut + pendingOwnerAnalyticsDelta.tokensPaidOut,
          totalRefillsCount: mergedRefills + pendingOwnerAnalyticsDelta.refills,
          totalRoundsPlayed: mergedRounds + pendingOwnerAnalyticsDelta.rounds,
          totalVisits: mergedVisits + pendingOwnerAnalyticsDelta.visits,
          totalTablesCreated: mergedTables + pendingOwnerAnalyticsDelta.tablesCreated,
          updatedAtMs: Math.max(cleanPositiveInt(remoteVal?.updatedAtMs), cachedOwnerAnalytics.updatedAtMs, now),
          syncedAtMs: Date.now(),
          source: "platform_data",
        };
        saveDiskLedger();
      }
    } catch {
      // Keep local durable ledger snapshot on transient errors
    }
  }

  if (state) {
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
  }
  return { ...cachedOwnerAnalytics };
}

export async function getDurableOwnerAnalyticsSnapshot(): Promise<OwnerAnalyticsSnapshot> {
  return hydrateOwnerAnalyticsFromPlatform(null, true);
}

function computePlayerTotalAccountCoinsInRoom(
  state: RoyalBlackjackRoomState,
  playerId: string
): number {
  const liquid =
    typeof state.walletCoins?.[playerId] === "number"
      ? state.walletCoins[playerId]
      : typeof state.balances?.[playerId] === "number"
      ? state.balances[playerId]
      : 0;

  let locked = 0;
  // 1. Undealt regular bets on Table #1 during betting phase
  if (state.mode === "regular" && state.phase === "betting" && Array.isArray(state.seats)) {
    for (const s of state.seats) {
      if (s && s.playerId === playerId && s.hand) {
        locked +=
          (Number(s.hand.bet) || 0) +
          (Number(s.hand.sideBets?.pair) || 0) +
          (Number(s.hand.sideBets?.twentyOnePlusThree) || 0);
      }
    }
  }

  // 2. Custom tables: undealt regular bets, private session table stacks, redeemable host liquidity, or unstarted tournament tickets
  if (state.customTables && typeof state.customTables === "object") {
    for (const ct of Object.values(state.customTables)) {
      if (!ct || ct.status === "closed") continue;
      if (isPrivateBankrollRegularTable(ct)) {
        const stack = Number(ct.balances?.[playerId]) || 0;
        if (stack > 0) {
          locked += stack;
        }
      }
      if (ct.mode === "regular" && ct.phase === "betting" && Array.isArray(ct.seats)) {
        for (const s of ct.seats) {
          if (s && s.playerId === playerId && s.hand) {
            locked +=
              (Number(s.hand.bet) || 0) +
              (Number(s.hand.sideBets?.pair) || 0) +
              (Number(s.hand.sideBets?.twentyOnePlusThree) || 0);
          }
        }
      }
      if (ct.houseId === playerId && ct.liquidity > 0) {
        const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
        const redeemable = Math.max(0, ct.liquidity - unbackedBase);
        locked += redeemable;
      }
      if (
        ct.mode === "tournament" &&
        ct.roundsPlayed === 0 &&
        ct.prizePoolCoins > 0 &&
        ct.balances &&
        typeof ct.balances[playerId] === "number"
      ) {
        locked += Number(ct.tournament?.ticketPrice) || 0;
      }
    }
  }

  return Math.max(0, Math.round(liquid + locked));
}

export type DurableWalletLoadStatus = "found" | "confirmed_new" | "read_failed";

export interface DurableWalletLoadResult {
  status: DurableWalletLoadStatus;
  walletCoins: number;
  found: boolean;
  lastDailyClaimDay: string | null;
  revision: number;
}

interface ConfirmedCloudStanding {
  value: BlackjackDurablePlayerStanding | null;
  revision: number;
  deleted: boolean;
}

interface PendingStandingDelta {
  walletDelta: number;
  handsPlayedDelta: number;
  handsWonDelta: number;
  blackjacksDelta: number;
  netProfitDelta: number;
  isInitialCreate: boolean;
  baseCoinsIfCreate: number;
  updatedAtMs: number;
}

interface ConfirmedCloudDailyClaim {
  claimDayNum: number;
  revision: number;
  deleted: boolean;
}

const confirmedCloudStandingByPlayer = new Map<string, ConfirmedCloudStanding>();
const pendingStandingDeltasByPlayer = new Map<string, PendingStandingDelta>();
const standingSyncInFlightByPlayer = new Map<string, Promise<void>>();
const confirmedCloudDailyClaimByPlayer = new Map<string, ConfirmedCloudDailyClaim>();
const pendingDailyClaimDayByPlayer = new Map<string, number>();
const dailyClaimSyncInFlightByPlayer = new Map<string, Promise<void>>();
const lastUnverifiedHydrationRetryMsByPlayer = new Map<string, number>();

function cleanSignedInt(val: unknown): number {
  const n = Math.round(Number(val) || 0);
  return Object.is(n, -0) ? 0 : n;
}

function getSynchronousDurableWallet(
  playerId: string,
  currentMatchId?: string
): DurableWalletLoadResult {
  loadDiskLedgerOnce();
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) {
    return {
      status: "confirmed_new",
      walletCoins: DEFAULT_GAME_COINS,
      found: false,
      lastDailyClaimDay: null,
      revision: 0,
    };
  }
  const local = inMemoryPlayerAccountLedger.get(cleanId);
  if (
    !local ||
    typeof local.walletCoins !== "number" ||
    !Number.isFinite(local.walletCoins) ||
    local.walletCoins < 0
  ) {
    return {
      status: gameDataDisabled || standingsCollectionDisabled ? "confirmed_new" : "read_failed",
      walletCoins: gameDataDisabled || standingsCollectionDisabled ? DEFAULT_GAME_COINS : 0,
      found: false,
      lastDailyClaimDay: null,
      revision: 0,
    };
  }
  const resolvedCoins =
    currentMatchId &&
    local.activeMatchId === currentMatchId &&
    typeof local.liquidWalletCoins === "number" &&
    local.liquidWalletCoins >= 0
      ? local.liquidWalletCoins
      : local.walletCoins;
  return {
    status: "found",
    walletCoins: resolvedCoins,
    found: true,
    lastDailyClaimDay: local.lastDailyClaimDay || null,
    revision: local.revision || 0,
  };
}

async function loadDurablePlayerWallet(
  playerId: string,
  currentMatchId?: string
): Promise<DurableWalletLoadResult> {
  loadDiskLedgerOnce();
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) {
    return {
      status: "confirmed_new",
      walletCoins: DEFAULT_GAME_COINS,
      found: false,
      lastDailyClaimDay: null,
      revision: 0,
    };
  }

  let bestSnap = inMemoryPlayerAccountLedger.get(cleanId) || null;
  let cloudReadSucceeded = false;
  let cloudConfirmedAbsent = false;
  let cloudAbsentRevision = 0;

  const standingsReadTask = (async () => {
    if (gameDataDisabled || standingsCollectionDisabled) return;
    try {
      const schemaOk = await readWithTimeout(
        ensureBlackjackGameDataSchema(),
        PLATFORM_DATA_READ_TIMEOUT_MS
      );
      if (schemaOk === true) {
        const remoteRec = await readWithTimeout(
          randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
            PLAYER_STANDINGS_COLLECTION,
            cleanId
          ),
          PLATFORM_DATA_READ_TIMEOUT_MS
        );

        if (remoteRec !== PLATFORM_READ_TIMEOUT) {
          cloudReadSucceeded = true;
          if (
            remoteRec &&
            !remoteRec.deleted &&
            remoteRec.value &&
            typeof remoteRec.value.walletCoins === "number" &&
            Number.isFinite(remoteRec.value.walletCoins) &&
            remoteRec.value.walletCoins >= 0
          ) {
            const remoteCoins = Math.max(0, Math.round(remoteRec.value.walletCoins));
            const remoteUpdated = Number(remoteRec.value.updatedAtMs) || 0;
            const remoteRev = typeof remoteRec.revision === "number" ? remoteRec.revision : 0;
            const normalizedRemoteValue: BlackjackDurablePlayerStanding = {
              season: cleanSignedInt(remoteRec.value.season) || 1,
              netProfit: cleanSignedInt(remoteRec.value.netProfit),
              handsPlayed: cleanPositiveInt(remoteRec.value.handsPlayed),
              handsWon: cleanPositiveInt(remoteRec.value.handsWon),
              blackjacks: cleanPositiveInt(remoteRec.value.blackjacks),
              walletCoins: remoteCoins,
              updatedAtMs: remoteUpdated || Date.now(),
            };
            confirmedCloudStandingByPlayer.set(cleanId, {
              value: normalizedRemoteValue,
              revision: remoteRev,
              deleted: false,
            });
            const sameMatchLiquid =
              currentMatchId &&
              bestSnap?.activeMatchId === currentMatchId &&
              typeof bestSnap.liquidWalletCoins === "number" &&
              bestSnap.liquidWalletCoins >= 0
                ? Math.min(remoteCoins, bestSnap.liquidWalletCoins)
                : remoteCoins;
            bestSnap = {
              walletCoins: remoteCoins,
              liquidWalletCoins: sameMatchLiquid,
              lastDailyClaimDay: bestSnap?.lastDailyClaimDay,
              activeMatchId:
                currentMatchId && bestSnap?.activeMatchId === currentMatchId
                  ? bestSnap.activeMatchId
                  : undefined,
              netProfit: normalizedRemoteValue.netProfit,
              handsPlayed: normalizedRemoteValue.handsPlayed,
              handsWon: normalizedRemoteValue.handsWon,
              blackjacks: normalizedRemoteValue.blackjacks,
              revision: remoteRev,
              updatedAtMs: normalizedRemoteValue.updatedAtMs,
            };
            inMemoryPlayerAccountLedger.set(cleanId, bestSnap);
            saveDiskLedger();
          } else if (remoteRec === null || remoteRec.deleted) {
            // Authoritative absence (or tombstone) returned by a successful platform.data.get()
            cloudConfirmedAbsent = true;
            cloudAbsentRevision = typeof remoteRec?.revision === "number" ? remoteRec.revision : 0;
            bestSnap = null;
            confirmedCloudStandingByPlayer.set(cleanId, {
              value: null,
              revision: cloudAbsentRevision,
              deleted: Boolean(remoteRec?.deleted),
            });
          }
        }
      }
    } catch (err) {
      if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
        gameDataDisabled = true;
      }
      // Do NOT treat a failed read as an absent record (per RandSeed Node SDK contract).
    }
  })();

  // Independently read daily claim record from playerDailyClaims (v1 collection) in parallel
  const dailyClaimReadTask = (async () => {
    if (gameDataDisabled || dailyClaimsCollectionDisabled) return;
    try {
      const claimSchemaOk = await readWithTimeout(
        ensureDailyClaimsGameDataSchema(),
        1200
      );
      if (claimSchemaOk === true) {
        const claimRec = await readWithTimeout(
          randseedPlatformClient.data.get<PlayerDailyClaimRecord>(
            PLAYER_DAILY_CLAIMS_COLLECTION,
            cleanId
          ),
          1200
        );
        if (claimRec !== PLATFORM_READ_TIMEOUT) {
          if (claimRec && !claimRec.deleted && claimRec.value) {
            const claimDayNum = cleanPositiveInt(claimRec.value.claimDayNum);
            const claimRev = typeof claimRec.revision === "number" ? claimRec.revision : 0;
            confirmedCloudDailyClaimByPlayer.set(cleanId, {
              claimDayNum,
              revision: claimRev,
              deleted: false,
            });
          } else if (claimRec === null || claimRec.deleted) {
            confirmedCloudDailyClaimByPlayer.set(cleanId, {
              claimDayNum: 0,
              revision: typeof claimRec?.revision === "number" ? claimRec.revision : 0,
              deleted: Boolean(claimRec?.deleted),
            });
          }
        }
      }
    } catch (err) {
      if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
        gameDataDisabled = true;
      }
    }
  })();

  await Promise.all([standingsReadTask, dailyClaimReadTask]);

  const syncedClaimDayKey = numToDayKey(
    confirmedCloudDailyClaimByPlayer.get(cleanId)?.claimDayNum
  );
  if (
    syncedClaimDayKey &&
    bestSnap &&
    (!bestSnap.lastDailyClaimDay || syncedClaimDayKey > bestSnap.lastDailyClaimDay)
  ) {
    bestSnap = { ...bestSnap, lastDailyClaimDay: syncedClaimDayKey };
    inMemoryPlayerAccountLedger.set(cleanId, bestSnap);
    saveDiskLedger();
  }

  const confirmedClaimDayKey = numToDayKey(
    confirmedCloudDailyClaimByPlayer.get(cleanId)?.claimDayNum
  );
  const resolvedClaimDay =
    confirmedClaimDayKey && (!bestSnap?.lastDailyClaimDay || confirmedClaimDayKey > bestSnap.lastDailyClaimDay)
      ? confirmedClaimDayKey
      : bestSnap?.lastDailyClaimDay || confirmedClaimDayKey || null;

  const cloudEnabled = !gameDataDisabled && !standingsCollectionDisabled;
  if (cloudEnabled && !cloudReadSucceeded) {
    // Cloud storage is active, but platform.data.get() failed or timed out:
    // NEVER treat a failed read as absent AND never trust a potentially stale /tmp cache
    // over an unreadable cloud record.
    return {
      status: "read_failed",
      walletCoins: 0,
      found: false,
      lastDailyClaimDay: resolvedClaimDay,
      revision: 0,
    };
  }

  if (
    bestSnap &&
    typeof bestSnap.walletCoins === "number" &&
    Number.isFinite(bestSnap.walletCoins) &&
    bestSnap.walletCoins >= 0
  ) {
    const resolvedCoins =
      currentMatchId &&
      bestSnap.activeMatchId === currentMatchId &&
      typeof bestSnap.liquidWalletCoins === "number" &&
      bestSnap.liquidWalletCoins >= 0
        ? bestSnap.liquidWalletCoins
        : bestSnap.walletCoins;
    return {
      status: "found",
      walletCoins: resolvedCoins,
      found: true,
      lastDailyClaimDay: resolvedClaimDay,
      revision: bestSnap.revision || 0,
    };
  }

  // Only classify as a brand-new user when:
  // 1) platform.data is explicitly disabled (local preview/dev without cloud store), OR
  // 2) platform.data.get() SUCCEEDED and explicitly returned null / deleted.
  if (!cloudEnabled || (cloudReadSucceeded && cloudConfirmedAbsent)) {
    return {
      status: "confirmed_new",
      walletCoins: DEFAULT_GAME_COINS,
      found: false,
      lastDailyClaimDay: resolvedClaimDay,
      revision: cloudAbsentRevision,
    };
  }

  // Read failed or timed out: NEVER misclassify a returning player as a new user!
  return {
    status: "read_failed",
    walletCoins: 0,
    found: false,
    lastDailyClaimDay: resolvedClaimDay,
    revision: 0,
  };
}

function mergePendingStandingDelta(playerId: string, delta: PendingStandingDelta): void {
  const existing = pendingStandingDeltasByPlayer.get(playerId);
  if (!existing) {
    pendingStandingDeltasByPlayer.set(playerId, { ...delta });
    return;
  }
  existing.walletDelta += delta.walletDelta;
  existing.handsPlayedDelta += delta.handsPlayedDelta;
  existing.handsWonDelta += delta.handsWonDelta;
  existing.blackjacksDelta += delta.blackjacksDelta;
  existing.netProfitDelta += delta.netProfitDelta;
  if (delta.isInitialCreate) {
    existing.isInitialCreate = true;
    existing.baseCoinsIfCreate = delta.baseCoinsIfCreate;
  }
  existing.updatedAtMs = Math.max(existing.updatedAtMs, delta.updatedAtMs);
}

async function flushPlayerStandingToPlatformDataAsync(playerId: string): Promise<void> {
  if (gameDataDisabled || standingsCollectionDisabled) return;
  if (standingSyncInFlightByPlayer.has(playerId)) {
    return standingSyncInFlightByPlayer.get(playerId);
  }

  const run = (async () => {
    let standingFlushedOk = false;
    const batch = pendingStandingDeltasByPlayer.get(playerId);
    if (!batch) return;
    pendingStandingDeltasByPlayer.delete(playerId);

    const hasBusinessDelta =
      batch.walletDelta !== 0 ||
      batch.handsPlayedDelta !== 0 ||
      batch.handsWonDelta !== 0 ||
      batch.blackjacksDelta !== 0 ||
      batch.netProfitDelta !== 0;

    if (!hasBusinessDelta && !batch.isInitialCreate) {
      return;
    }

    try {
      const schemaOk = await ensureBlackjackGameDataSchema();
      if (!schemaOk) {
        if (!gameDataDisabled && !standingsCollectionDisabled) {
          mergePendingStandingDelta(playerId, batch);
        }
        return;
      }

      const baseIdem = `wb_${playerId.slice(0, 32)}_${batch.updatedAtMs}_${Math.random()
        .toString(36)
        .slice(2, 7)}`.replace(/[^A-Za-z0-9._:-]/g, "_");

      for (let conflictAttempt = 0; conflictAttempt < 4; conflictAttempt++) {
        const confirmed = confirmedCloudStandingByPlayer.get(playerId);
        let expectedRevision: number;
        let standingValue: BlackjackDurablePlayerStanding;

        if (confirmed && !confirmed.deleted && confirmed.value) {
          if (!hasBusinessDelta) {
            // Existing remote record already exists and we have zero delta to apply — do not overwrite!
            standingFlushedOk = true;
            return;
          }
          expectedRevision = confirmed.revision;
          standingValue = {
            season: confirmed.value.season || 1,
            walletCoins: Math.max(0, cleanSignedInt(confirmed.value.walletCoins + batch.walletDelta)),
            handsPlayed: Math.max(0, cleanPositiveInt(confirmed.value.handsPlayed + batch.handsPlayedDelta)),
            handsWon: Math.max(0, cleanPositiveInt(confirmed.value.handsWon + batch.handsWonDelta)),
            blackjacks: Math.max(0, cleanPositiveInt(confirmed.value.blackjacks + batch.blackjacksDelta)),
            netProfit: cleanSignedInt(confirmed.value.netProfit + batch.netProfitDelta),
            updatedAtMs: Math.max(Date.now(), cleanPositiveInt(confirmed.value.updatedAtMs) + 1),
          };
        } else if (batch.isInitialCreate || (confirmed && confirmed.deleted)) {
          expectedRevision = confirmed ? confirmed.revision : 0;
          const initialBase = batch.isInitialCreate ? batch.baseCoinsIfCreate : DEFAULT_GAME_COINS;
          standingValue = {
            season: 1,
            walletCoins: Math.max(0, cleanSignedInt(initialBase + batch.walletDelta)),
            handsPlayed: Math.max(0, cleanPositiveInt(batch.handsPlayedDelta)),
            handsWon: Math.max(0, cleanPositiveInt(batch.handsWonDelta)),
            blackjacks: Math.max(0, cleanPositiveInt(batch.blackjacksDelta)),
            netProfit: cleanSignedInt(batch.netProfitDelta),
            updatedAtMs: Math.max(Date.now(), cleanPositiveInt(batch.updatedAtMs)),
          };
        } else {
          // We have no confirmed remote baseline yet — read first before attempting any write!
          const fetched = await readWithTimeout(
            randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
              PLAYER_STANDINGS_COLLECTION,
              playerId
            ),
            PLATFORM_DATA_READ_TIMEOUT_MS
          );
          if (fetched === PLATFORM_READ_TIMEOUT) {
            mergePendingStandingDelta(playerId, batch);
            return;
          }
          if (fetched && !fetched.deleted && fetched.value) {
            confirmedCloudStandingByPlayer.set(playerId, {
              value: {
                season: cleanSignedInt(fetched.value.season) || 1,
                walletCoins: Math.max(0, cleanSignedInt(fetched.value.walletCoins)),
                handsPlayed: cleanPositiveInt(fetched.value.handsPlayed),
                handsWon: cleanPositiveInt(fetched.value.handsWon),
                blackjacks: cleanPositiveInt(fetched.value.blackjacks),
                netProfit: cleanSignedInt(fetched.value.netProfit),
                updatedAtMs: cleanPositiveInt(fetched.value.updatedAtMs),
              },
              revision: typeof fetched.revision === "number" ? fetched.revision : 0,
              deleted: false,
            });
          } else {
            confirmedCloudStandingByPlayer.set(playerId, {
              value: null,
              revision: typeof fetched?.revision === "number" ? fetched.revision : 0,
              deleted: Boolean(fetched?.deleted),
            });
            batch.isInitialCreate = true;
            batch.baseCoinsIfCreate = DEFAULT_GAME_COINS;
          }
          continue;
        }

        const attemptIdemKey =
          conflictAttempt === 0 ? baseIdem : `${baseIdem}_c${conflictAttempt}`;

        // Transport-error safe put: if an uncertain transport/5xx error occurs, retry ONCE
        // with the EXACT same idempotencyKey, expectedRevision, and value per Node SDK spec.
        const executePut = async () =>
          randseedPlatformClient.data.put<BlackjackDurablePlayerStanding>({
            idempotencyKey: attemptIdemKey,
            collection: PLAYER_STANDINGS_COLLECTION,
            id: playerId,
            expectedRevision,
            value: standingValue,
          });

        try {
          let receipt;
          try {
            receipt = await executePut();
          } catch (firstErr) {
            if (
              firstErr instanceof PlatformDataTransportError ||
              (firstErr instanceof PlatformDataError && firstErr.retryable)
            ) {
              receipt = await executePut();
            } else {
              throw firstErr;
            }
          }

          const newRev = receipt?.items?.[0]?.revision;
          const resolvedRev = typeof newRev === "number" ? newRev : expectedRevision + 1;
          confirmedCloudStandingByPlayer.set(playerId, {
            value: standingValue,
            revision: resolvedRev,
            deleted: false,
          });
          const cur = inMemoryPlayerAccountLedger.get(playerId);
          if (cur) {
            cur.revision = resolvedRev;
          }
          standingFlushedOk = true;
          return;
        } catch (putErr) {
          if (
            putErr instanceof PlatformDataError &&
            (putErr.status === 409 || putErr.code === "DATA_REVISION_CONFLICT")
          ) {
            // Per RandSeed Node SDK contract: on DATA_REVISION_CONFLICT, reread the authoritative
            // record and reconcile the original business delta on top of it — NEVER blindly overwrite
            // with a stale absolute snapshot.
            const latest = await readWithTimeout(
              randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
                PLAYER_STANDINGS_COLLECTION,
                playerId
              ),
              PLATFORM_DATA_READ_TIMEOUT_MS
            );
            if (latest === PLATFORM_READ_TIMEOUT) {
              mergePendingStandingDelta(playerId, batch);
              return;
            }
            if (latest && !latest.deleted && latest.value) {
              const latestVal: BlackjackDurablePlayerStanding = {
                season: cleanSignedInt(latest.value.season) || 1,
                walletCoins: Math.max(0, cleanSignedInt(latest.value.walletCoins)),
                handsPlayed: cleanPositiveInt(latest.value.handsPlayed),
                handsWon: cleanPositiveInt(latest.value.handsWon),
                blackjacks: cleanPositiveInt(latest.value.blackjacks),
                netProfit: cleanSignedInt(latest.value.netProfit),
                updatedAtMs: cleanPositiveInt(latest.value.updatedAtMs),
              };
              const latestRev = typeof latest.revision === "number" ? latest.revision : 0;
              confirmedCloudStandingByPlayer.set(playerId, {
                value: latestVal,
                revision: latestRev,
                deleted: false,
              });

              // If this write was only an initial create (zero business delta), the other writer
              // already created or updated the account — adopt the authoritative cloud record and STOP.
              if (!hasBusinessDelta) {
                const existingLocal = inMemoryPlayerAccountLedger.get(playerId);
                inMemoryPlayerAccountLedger.set(playerId, {
                  walletCoins: latestVal.walletCoins,
                  liquidWalletCoins: latestVal.walletCoins,
                  ...(existingLocal?.lastDailyClaimDay
                    ? { lastDailyClaimDay: existingLocal.lastDailyClaimDay }
                    : {}),
                  ...(existingLocal?.activeMatchId
                    ? { activeMatchId: existingLocal.activeMatchId }
                    : {}),
                  netProfit: latestVal.netProfit,
                  handsPlayed: latestVal.handsPlayed,
                  handsWon: latestVal.handsWon,
                  blackjacks: latestVal.blackjacks,
                  revision: latestRev,
                  updatedAtMs: latestVal.updatedAtMs || Date.now(),
                });
                saveDiskLedger();
                standingFlushedOk = true;
                return;
              }
              // Otherwise loop once more to apply our exact business delta onto latestVal at latestRev!
              continue;
            }
            if (latest && latest.deleted) {
              // Tombstone retains its revision — preserve revision if recreating
              confirmedCloudStandingByPlayer.set(playerId, {
                value: null,
                revision: typeof latest.revision === "number" ? latest.revision : 0,
                deleted: true,
              });
              continue;
            }
            // Unexpected null after 409 — stop safely and keep delta queued
            mergePendingStandingDelta(playerId, batch);
            return;
          }
          if (putErr instanceof PlatformDataError && putErr.code === "GAME_DATA_DISABLED") {
            gameDataDisabled = true;
            return;
          }
          throw putErr;
        }
      }

      // Exhausted bounded conflict retries — preserve delta for next flush instead of losing or forcing stale overwrite
      mergePendingStandingDelta(playerId, batch);
    } catch {
      if (!gameDataDisabled && !standingsCollectionDisabled) {
        mergePendingStandingDelta(playerId, batch);
      }
    } finally {
      standingSyncInFlightByPlayer.delete(playerId);
      if (
        standingFlushedOk &&
        !gameDataDisabled &&
        !standingsCollectionDisabled &&
        pendingStandingDeltasByPlayer.has(playerId)
      ) {
        const timer = setTimeout(() => {
          void flushPlayerStandingToPlatformDataAsync(playerId);
        }, 350);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }
    }
  })();

  standingSyncInFlightByPlayer.set(playerId, run);
  return run;
}

async function flushPlayerDailyClaimToPlatformDataAsync(playerId: string): Promise<void> {
  if (gameDataDisabled || dailyClaimsCollectionDisabled) return;
  if (dailyClaimSyncInFlightByPlayer.has(playerId)) {
    return dailyClaimSyncInFlightByPlayer.get(playerId);
  }

  const run = (async () => {
    const targetClaimDayNum = pendingDailyClaimDayByPlayer.get(playerId);
    if (!targetClaimDayNum) return;
    pendingDailyClaimDayByPlayer.delete(playerId);

    try {
      const schemaOk = await ensureDailyClaimsGameDataSchema();
      if (!schemaOk) {
        if (!gameDataDisabled && !dailyClaimsCollectionDisabled) {
          const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
          if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
        }
        return;
      }

      const baseIdem = `dc_${playerId.slice(0, 32)}_${targetClaimDayNum}`.replace(
        /[^A-Za-z0-9._:-]/g,
        "_"
      );

      for (let attempt = 0; attempt < 3; attempt++) {
        let confirmed = confirmedCloudDailyClaimByPlayer.get(playerId);
        if (!confirmed) {
          const fetched = await readWithTimeout(
            randseedPlatformClient.data.get<PlayerDailyClaimRecord>(
              PLAYER_DAILY_CLAIMS_COLLECTION,
              playerId
            ),
            1500
          );
          if (fetched === PLATFORM_READ_TIMEOUT) {
            const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
            if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
            return;
          }
          confirmed = {
            claimDayNum: fetched && !fetched.deleted && fetched.value ? cleanPositiveInt(fetched.value.claimDayNum) : 0,
            revision: typeof fetched?.revision === "number" ? fetched.revision : 0,
            deleted: Boolean(fetched?.deleted),
          };
          confirmedCloudDailyClaimByPlayer.set(playerId, confirmed);
        }

        if (!confirmed.deleted && confirmed.claimDayNum >= targetClaimDayNum) {
          return;
        }

        const value: PlayerDailyClaimRecord = {
          claimDayNum: targetClaimDayNum,
          updatedAtMs: Date.now(),
        };
        const idemKey = attempt === 0 ? baseIdem : `${baseIdem}_c${attempt}`;
        try {
          const receipt = await randseedPlatformClient.data.put<PlayerDailyClaimRecord>({
            idempotencyKey: idemKey,
            collection: PLAYER_DAILY_CLAIMS_COLLECTION,
            id: playerId,
            expectedRevision: confirmed.revision,
            value,
          });
          const newRev = receipt?.items?.[0]?.revision;
          confirmedCloudDailyClaimByPlayer.set(playerId, {
            claimDayNum: targetClaimDayNum,
            revision: typeof newRev === "number" ? newRev : confirmed.revision + 1,
            deleted: false,
          });
          return;
        } catch (putErr) {
          if (
            putErr instanceof PlatformDataError &&
            (putErr.status === 409 || putErr.code === "DATA_REVISION_CONFLICT")
          ) {
            const latest = await readWithTimeout(
              randseedPlatformClient.data.get<PlayerDailyClaimRecord>(
                PLAYER_DAILY_CLAIMS_COLLECTION,
                playerId
              ),
              1500
            );
            if (latest === PLATFORM_READ_TIMEOUT) {
              const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
              if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
              return;
            }
            const latestDay =
              latest && !latest.deleted && latest.value
                ? cleanPositiveInt(latest.value.claimDayNum)
                : 0;
            const latestRev = typeof latest?.revision === "number" ? latest.revision : 0;
            confirmedCloudDailyClaimByPlayer.set(playerId, {
              claimDayNum: latestDay,
              revision: latestRev,
              deleted: Boolean(latest?.deleted),
            });
            if (!latest?.deleted && latestDay >= targetClaimDayNum) {
              return;
            }
            continue;
          }
          if (putErr instanceof PlatformDataError && putErr.code === "GAME_DATA_DISABLED") {
            gameDataDisabled = true;
            return;
          }
          throw putErr;
        }
      }
    } catch {
      if (!gameDataDisabled && !dailyClaimsCollectionDisabled) {
        const cur = pendingDailyClaimDayByPlayer.get(playerId) || 0;
        if (targetClaimDayNum > cur) pendingDailyClaimDayByPlayer.set(playerId, targetClaimDayNum);
      }
    } finally {
      dailyClaimSyncInFlightByPlayer.delete(playerId);
    }
  })();

  dailyClaimSyncInFlightByPlayer.set(playerId, run);
  return run;
}

function persistRoomWalletsToDurableStore(
  state: RoyalBlackjackRoomState,
  onlyPlayerIds?: string[]
): void {
  loadDiskLedgerOnce();
  if (Array.isArray(state.roundHistory) && state.roundHistory.length > 0) {
    const seen = new Set<string>();
    const merged: RoomRoundSummary[] = [];
    for (const r of [...state.roundHistory, ...persistedPrimaryRoundHistory]) {
      if (!r || !r.roundId || seen.has(r.roundId)) continue;
      seen.add(r.roundId);
      merged.push(r);
    }
    persistedPrimaryRoundHistory = merged.slice(0, 50);
  }
  if (Array.isArray(state.matchSettledRounds) && state.matchSettledRounds.length > 0) {
    const seen = new Set<string>();
    const merged: ArchivedRoundPayload[] = [];
    for (const r of [...persistedRecentSettledRounds, ...state.matchSettledRounds]) {
      if (!r || !r.roundId || seen.has(r.roundId)) continue;
      seen.add(r.roundId);
      merged.push(r);
    }
    persistedRecentSettledRounds = merged.slice(-100);
  }

  const candidateIds =
    onlyPlayerIds && onlyPlayerIds.length > 0
      ? onlyPlayerIds
      : Array.from(
          new Set([
            ...(state.players || []),
            ...Object.keys(state.walletCoins || {}),
          ])
        );

  let changedAny = false;
  const nowMs = Date.now();

  for (const rawPid of candidateIds) {
    const pid = (rawPid || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    // CRITICAL: Never persist an unverified wallet (e.g. after a read timeout) to durable storage!
    if (state.walletSyncStateByPlayer?.[pid] === "unverified") continue;
    if (typeof state.walletCoins?.[pid] !== "number") continue;

    const totalAccountCoins = computePlayerTotalAccountCoinsInRoom(state, pid);
    const liquidCoins = Math.max(0, Math.round(state.walletCoins[pid]));
    if (totalAccountCoins < 0) continue;

    const prev = inMemoryPlayerAccountLedger.get(pid);
    const stateClaimDay = state.lastDailyClaimDayByPlayer?.[pid];
    const nextClaimDay =
      stateClaimDay && (!prev?.lastDailyClaimDay || stateClaimDay > prev.lastDailyClaimDay)
        ? stateClaimDay
        : prev?.lastDailyClaimDay;

    let handsPlayed = 0;
    let handsWon = 0;
    let blackjacks = 0;
    for (const r of persistedRecentSettledRounds) {
      for (const sr of r.seatResults || []) {
        if (sr.userId !== pid) continue;
        handsPlayed += 1;
        const act = String(sr.action || "").toLowerCase();
        if (act.includes("won") || act.includes("blackjack") || (sr.net || 0) > 0) {
          handsWon += 1;
        }
        if (act.includes("blackjack")) {
          blackjacks += 1;
        }
      }
    }

    const nextHandsPlayed = Math.max(handsPlayed, prev?.handsPlayed || 0);
    const nextHandsWon = Math.max(handsWon, prev?.handsWon || 0);
    const nextBlackjacks = Math.max(blackjacks, prev?.blackjacks || 0);
    const nextNetProfit = prev
      ? prev.netProfit + (totalAccountCoins - prev.walletCoins)
      : totalAccountCoins - DEFAULT_GAME_COINS;

    const walletChanged =
      !prev ||
      prev.walletCoins !== totalAccountCoins ||
      prev.liquidWalletCoins !== liquidCoins ||
      prev.lastDailyClaimDay !== nextClaimDay ||
      prev.activeMatchId !== state.matchId ||
      prev.handsPlayed !== nextHandsPlayed;

    if (!walletChanged) continue;

    const confirmedCloud = confirmedCloudStandingByPlayer.get(pid);
    const nextSnap: DurableAccountSnapshot = {
      walletCoins: totalAccountCoins,
      liquidWalletCoins: liquidCoins,
      ...(nextClaimDay ? { lastDailyClaimDay: nextClaimDay } : {}),
      activeMatchId: state.matchId,
      netProfit: nextNetProfit,
      handsPlayed: nextHandsPlayed,
      handsWon: nextHandsWon,
      blackjacks: nextBlackjacks,
      revision: confirmedCloud?.revision ?? prev?.revision ?? 0,
      updatedAtMs: nowMs,
    };
    inMemoryPlayerAccountLedger.set(pid, nextSnap);
    changedAny = true;

    const isInitialCreate = !prev && (!confirmedCloud || confirmedCloud.value === null);
    const walletDelta = prev ? totalAccountCoins - prev.walletCoins : totalAccountCoins - DEFAULT_GAME_COINS;
    const handsPlayedDelta = Math.max(0, nextHandsPlayed - (prev?.handsPlayed || 0));
    const handsWonDelta = Math.max(0, nextHandsWon - (prev?.handsWon || 0));
    const blackjacksDelta = Math.max(0, nextBlackjacks - (prev?.blackjacks || 0));
    const netProfitDelta = prev ? nextNetProfit - prev.netProfit : totalAccountCoins - DEFAULT_GAME_COINS;

    if (
      isInitialCreate ||
      walletDelta !== 0 ||
      handsPlayedDelta > 0 ||
      handsWonDelta > 0 ||
      blackjacksDelta > 0
    ) {
      mergePendingStandingDelta(pid, {
        walletDelta: isInitialCreate ? totalAccountCoins - DEFAULT_GAME_COINS : walletDelta,
        handsPlayedDelta,
        handsWonDelta,
        blackjacksDelta,
        netProfitDelta,
        isInitialCreate,
        baseCoinsIfCreate: DEFAULT_GAME_COINS,
        updatedAtMs: nowMs,
      });
      void flushPlayerStandingToPlatformDataAsync(pid);
    }

    if (nextClaimDay && nextClaimDay !== prev?.lastDailyClaimDay) {
      const claimDayNum = dayKeyToNum(nextClaimDay);
      if (claimDayNum > 0) {
        const queued = pendingDailyClaimDayByPlayer.get(pid) || 0;
        if (claimDayNum > queued) {
          pendingDailyClaimDayByPlayer.set(pid, claimDayNum);
        }
        void flushPlayerDailyClaimToPlatformDataAsync(pid);
      }
    }
  }

  if (changedAny) {
    saveDiskLedger();
  }
}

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

function utf8ByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function compactCommittedEventsForAgent(events: unknown[]): Array<Record<string, unknown>> {
  if (!Array.isArray(events) || events.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const raw of events.slice(-3)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const ev = raw as Record<string, unknown>;
    const summary: Record<string, unknown> = {
      type: typeof ev.type === "string" ? ev.type : "event",
    };
    if (typeof ev.tableId === "string") summary.tableId = ev.tableId;
    if (typeof ev.playerId === "string") summary.playerId = ev.playerId;
    if (typeof ev.dealerScore === "number" && Number.isFinite(ev.dealerScore)) {
      summary.dealerScore = ev.dealerScore;
    }
    if (typeof ev.currentTurnSeatIndex === "number" && Number.isFinite(ev.currentTurnSeatIndex)) {
      summary.currentTurnSeatIndex = ev.currentTurnSeatIndex;
    }
    out.push(summary);
  }
  return out;
}

function computeAgentLegalActionsAndFocus(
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
        const turnDeadlineMs = Math.max(
          0,
          Math.round(
            ((target.phaseStartElapsedSec || 0) +
              (target.actionTimeLimitSec || 20) +
              lagGraceSec) *
              1000
          )
        );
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

  // If the Agent is not yet seated at any table, expose joinable seats across open tables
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
        if (joinSuggestions === 0) {
          focusTableId = tid;
        }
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

type InputApplyOutcome =
  | { status: "applied" }
  | { status: "rejected"; code: string };

function countActiveCustomTables(
  state: RoyalBlackjackRoomState,
  hostPlayerId?: string
): number {
  let count = 0;
  for (const ct of Object.values(state.customTables || {})) {
    if (!ct || ct.houseId === "system" || ct.status === "closed") continue;
    if (hostPlayerId && ct.houseId !== hostPlayerId) continue;
    count++;
  }
  return count;
}

function extendActiveTurnGraceForPlayer(
  state: RoyalBlackjackRoomState,
  playerId: string
): void {
  const lagGraceSec =
    typeof state.lagGraceSec === "number"
      ? state.lagGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
  const targets: TableExecutionTarget[] = [
    state,
    ...Object.values(state.customTables || {}).filter((ct) => ct && ct.status !== "closed"),
  ];
  for (const target of targets) {
    if (target.phase !== "playing" || target.currentTurnSeatIndex < 0) continue;
    const activeSeat = target.seats[target.currentTurnSeatIndex];
    if (activeSeat?.playerId === playerId && activeSeat.hand?.status === "playing") {
      const minStartForFullGrace =
        (state.elapsedSeconds || 0) - Math.max(0, target.actionTimeLimitSec || 20);
      if (target.phaseStartElapsedSec < minStartForFullGrace) {
        target.phaseStartElapsedSec = minStartForFullGrace;
      }
      void lagGraceSec;
    }
  }
}

function applyAuthoritativePlayerInput(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[]
): InputApplyOutcome {
  if (!data || typeof data !== "object" || typeof data.action !== "string") {
    return { status: "rejected", code: "INVALID_INPUT" };
  }

  if (state.disconnectedAtElapsedSec![playerId] !== undefined) {
    delete state.disconnectedAtElapsedSec![playerId];
    if (state.disconnectedSeatEvictedByPlayer) {
      delete state.disconnectedSeatEvictedByPlayer[playerId];
    }
    extendActiveTurnGraceForPlayer(state, playerId);
  }
  if (!state.players.includes(playerId)) {
    state.players.push(playerId);
  }
  if (!state.durableWalletLoadedByPlayer) {
    state.durableWalletLoadedByPlayer = {};
  }
  if (!state.walletSyncStateByPlayer) {
    state.walletSyncStateByPlayer = {};
  }
  if (!state.lastDailyClaimDayByPlayer) {
    state.lastDailyClaimDayByPlayer = {};
  }
  if (typeof state.walletCoins[playerId] !== "number") {
    const syncLoaded = getSynchronousDurableWallet(playerId, state.matchId);
    if (syncLoaded.status === "read_failed") {
      state.walletCoins[playerId] = 0;
      state.durableWalletLoadedByPlayer[playerId] = false;
      state.walletSyncStateByPlayer[playerId] = "unverified";
    } else {
      state.walletCoins[playerId] = syncLoaded.walletCoins;
      state.durableWalletLoadedByPlayer[playerId] = true;
      state.walletSyncStateByPlayer[playerId] = "verified";
      if (syncLoaded.lastDailyClaimDay) {
        state.lastDailyClaimDayByPlayer[playerId] = syncLoaded.lastDailyClaimDay;
      }
      if (syncLoaded.status === "confirmed_new") {
        state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
        recordOwnerAnalyticsDelta(state, { users: 1, tokensIssued: DEFAULT_GAME_COINS });
        persistRoomWalletsToDurableStore(state, [playerId]);
      }
    }
  }
  if (state.mode === "regular" && typeof state.balances[playerId] !== "number") {
    state.balances[playerId] = state.walletCoins[playerId];
  }

  if (data.action === "sync_profile") {
    if (typeof data.name === "string" && data.name.trim()) {
      state.playerNames![playerId] = data.name.trim().slice(0, 120);
    }
    const cleanAvatar = sanitizeAvatarForState(data.avatar);
    if (cleanAvatar) {
      state.playerAvatars![playerId] = cleanAvatar;
    }
    if (
      state.walletSyncStateByPlayer[playerId] !== "unverified" &&
      typeof data.restoredLastDailyClaimDay === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(data.restoredLastDailyClaimDay.trim()) &&
      !state.lastDailyClaimDayByPlayer[playerId]
    ) {
      state.lastDailyClaimDayByPlayer[playerId] = data.restoredLastDailyClaimDay.trim();
      persistRoomWalletsToDurableStore(state, [playerId]);
    }
    // Only allow browser-cache wallet restoration in local preview when cloud platform.data is disabled
    if (
      (gameDataDisabled || standingsCollectionDisabled) &&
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

  // Block wallet-mutating actions if durable wallet read failed/timed out and has not been verified yet
  const NON_WALLET_ACTIONS = new Set([
    "record_visit",
    "refresh_owner_report",
    "verify_table_code",
    "leave_seat",
    "ready_next",
    "hit",
    "stand",
  ]);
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
    state.totalRefillsCount = (state.totalRefillsCount || 0) + 1;
    recordOwnerAnalyticsDelta(state, { refills: 1, tokensIssued: DAILY_FREE_COINS });
    persistRoomWalletsToDurableStore(state, [playerId]);
    broadcasts.push({
      type: "player:coins_refilled",
      playerId,
      amount: DAILY_FREE_COINS,
      claimDay: resolvedClaimDay,
    });
    return { status: "applied" };
  }

  if (data.action === "buy_coins") {
    const usdAmount = Number(data.usdAmount);
    if (!Number.isFinite(usdAmount) || !ALLOWED_COIN_PACK_USD.has(usdAmount)) {
      return { status: "rejected", code: "INVALID_COIN_PACK" };
    }
    const coinsAdded = Math.round(usdAmount * COINS_PER_USD);
    const currentWallet = Math.max(0, Math.round(state.walletCoins[playerId] ?? 0));
    const nextWallet = currentWallet + coinsAdded;
    syncPlayerRegularBalanceAcrossTables(state, playerId, nextWallet);
    state.durableWalletLoadedByPlayer[playerId] = true;
    state.totalTokensIssued = (state.totalTokensIssued || 0) + coinsAdded;
    recordOwnerAnalyticsDelta(state, { tokensIssued: coinsAdded });
    persistRoomWalletsToDurableStore(state, [playerId]);
    broadcasts.push({
      type: "player:coins_purchased",
      playerId,
      usdAmount,
      amount: coinsAdded,
    });
    return { status: "applied" };
  }

  if (data.action === "create_table") {
    if (typeof data.playerName === "string" && data.playerName.trim()) {
      state.playerNames![playerId] = data.playerName.trim().slice(0, 120);
    }
    const cleanAvatar = sanitizeAvatarForState(data.playerAvatar);
    if (cleanAvatar) {
      state.playerAvatars![playerId] = cleanAvatar;
    }

    const requestedTableId = typeof data.tableId === "string" ? data.tableId.trim() : "";
    if (
      requestedTableId &&
      requestedTableId !== "table_1" &&
      state.customTables![requestedTableId] &&
      state.customTables![requestedTableId].houseId === playerId &&
      state.customTables![requestedTableId].status !== "closed"
    ) {
      if (!state.unlockedTablesByPlayer![playerId]) {
        state.unlockedTablesByPlayer![playerId] = [];
      }
      if (!state.unlockedTablesByPlayer![playerId].includes(requestedTableId)) {
        state.unlockedTablesByPlayer![playerId].push(requestedTableId);
      }
      broadcasts.push({
        type: "table:created",
        tableId: requestedTableId,
        houseId: playerId,
      });
      return { status: "applied" };
    }

    if (countActiveCustomTables(state) >= MAX_ACTIVE_CUSTOM_TABLES_PER_ROOM) {
      return { status: "rejected", code: "ROOM_TABLE_LIMIT_REACHED" };
    }
    if (countActiveCustomTables(state, playerId) >= MAX_ACTIVE_CUSTOM_TABLES_PER_HOST) {
      return { status: "rejected", code: "HOST_TABLE_LIMIT_REACHED" };
    }

    const s = data.settings || ({} as TableSettings);
    const rawCode = typeof s.tableCode === "string" ? s.tableCode.trim() : "";
    if (rawCode.length > 0 && !/^\d{4}$/.test(rawCode)) {
      return { status: "rejected", code: "INVALID_TABLE_CODE" };
    }

    const trimmedName =
      (typeof s.name === "string" && s.name.trim().slice(0, 60)) ||
      `${state.playerNames![playerId] || "Creator"}'s Table`;
    const hasCode = /^\d{4}$/.test(rawCode);
    const mode = s.mode === "tournament" ? "tournament" : "regular";
    const maxSeats = Math.min(mode === "tournament" ? 15 : 7, Math.max(1, Number(s.maxSeats) || 5));
    const minBet = Math.max(
      1,
      Number(mode === "tournament" ? s.tournament?.minBetChips || s.minBet : s.minBet) || 10
    );
    const maxBet = Math.max(
      minBet,
      Number(mode === "tournament" ? s.tournament?.startingChips || s.maxBet : s.maxBet) || 200
    );
    const actionTimeLimitSec = Math.max(5, Number(s.actionTimeLimit) || 20);
    const winningRule = s.winningRule === "dealer_wins_ties" ? "dealer_wins_ties" : "standard";
    const order = s.order === "random" ? "random" : "sequential";
    const requestedLiq = mode === "tournament" ? 0 : Math.max(0, Math.round(Number(data.liquidity) || 0));
    const isPrivateBankroll = hasCode && mode === "regular";
    let actualLiquidity = requestedLiq;
    let stakedFromWallet = 0;

    const minHostDeposit = minBet * 10 * maxSeats;
    if (isPrivateBankroll) {
      const hostWallet = state.walletCoins[playerId] ?? 0;
      if (requestedLiq < minHostDeposit) {
        return { status: "rejected", code: "INVALID_LIQUIDITY" };
      }
      if (requestedLiq > hostWallet) {
        return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
      }
      syncPlayerRegularBalanceAcrossTables(state, playerId, hostWallet - requestedLiq);
      actualLiquidity = requestedLiq;
      stakedFromWallet = requestedLiq;
    } else if (mode === "regular") {
      actualLiquidity = Math.max(minHostDeposit, requestedLiq);
    }

    const customTableRng = ChaCha20Rng.fromDerived(
      resolveStateRootSeed(state),
      "custom_table",
      playerId,
      String(Object.keys(state.customTables!).length),
      String(ctx.tick)
    );
    let newTableId =
      requestedTableId &&
      requestedTableId !== "table_1" &&
      !state.customTables![requestedTableId]
        ? requestedTableId
        : `table_${customTableRng.nextU32().toString(36)}${customTableRng.nextBounded(1296).toString(36)}`;
    while (state.customTables![newTableId]) {
      newTableId = `table_${customTableRng.nextU32().toString(36)}${customTableRng.nextBounded(1296).toString(36)}`;
    }

    const shoeDeck = shuffleShoeWithVrfRng(customTableRng, gameRules.deckCount);
    const nowMs = Math.max(1000, Math.round(state.elapsedSeconds * 1000));

    const subTable: OnlineSubTableState = {
      id: newTableId,
      name: trimmedName,
      description: typeof s.description === "string" ? s.description.slice(0, 240) : "",
      houseId: playerId,
      houseName: state.playerNames![playerId] || playerId,
      houseAvatar: sanitizeAvatarForState(state.playerAvatars![playerId]),
      createdAt: nowMs,
      visits: 1,
      liquidity: actualLiquidity,
      initialLiquidity: actualLiquidity,
      stakedFromWallet,
      status: "waiting",
      tableCode: hasCode ? rawCode : undefined,
      hasTableCode: hasCode,
      isPublic: hasCode ? false : Boolean(s.isPublic ?? true),
      emptySince: nowMs,
      maxHostingTimeMs: DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
      expiresAt: nowMs + DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
      rngState: customTableRng.getState(),
      mode,
      winningRule,
      order,
      minBet,
      maxBet,
      actionTimeLimitSec,
      phase: "betting",
      balances:
        mode === "regular" && !isPrivateBankroll
          ? { [playerId]: state.walletCoins[playerId] ?? 0 }
          : {},
      buyInsByPlayer: {},
      prizePoolCoins: 0,
      ...(s.tournament ? { tournament: s.tournament } : {}),
      tournamentHistory: [],
      seats: Array.from({ length: maxSeats }, (_, idx) => ({
        seatIndex: idx,
        playerId: null,
        isReady: false,
        hand: null,
      })),
      dealerHand: null,
      deck: shoeDeck,
      discardCount: 0,
      turnOrder: Array.from({ length: maxSeats }, (_, i) => maxSeats - 1 - i),
      currentTurnSeatIndex: -1,
      phaseStartElapsedSec: state.elapsedSeconds,
      roundsPlayed: 0,
      lastSettlementUnit: null,
      lastRoundSummary: null,
      roundHistory: [],
    };

    state.customTables![newTableId] = subTable;
    if (!state.unlockedTablesByPlayer![playerId]) {
      state.unlockedTablesByPlayer![playerId] = [];
    }
    if (!state.unlockedTablesByPlayer![playerId].includes(newTableId)) {
      state.unlockedTablesByPlayer![playerId].push(newTableId);
    }
    if (isPrivateBankroll) {
      persistRoomWalletsToDurableStore(state, [playerId]);
    }
    recordOwnerAnalyticsDelta(state, { tablesCreated: 1 });

    broadcasts.push({
      type: "table:created",
      tableId: newTableId,
      houseId: playerId,
    });
    return { status: "applied" };
  }

  if (data.action === "verify_table_code") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") {
      return { status: "rejected", code: "TABLE_NOT_FOUND" };
    }
    const submitted = typeof data.tableCode === "string" ? data.tableCode.trim() : "";
    if (!ct.tableCode || ct.houseId === playerId || submitted === ct.tableCode.trim()) {
      if (!state.unlockedTablesByPlayer![playerId]) {
        state.unlockedTablesByPlayer![playerId] = [];
      }
      if (!state.unlockedTablesByPlayer![playerId].includes(ct.id)) {
        state.unlockedTablesByPlayer![playerId].push(ct.id);
      }
      return { status: "applied" };
    }
    return { status: "rejected", code: "INVALID_TABLE_CODE" };
  }

  if (data.action === "update_table_settings") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") {
      return { status: "rejected", code: "TABLE_NOT_FOUND" };
    }
    if (ct.houseId !== playerId) {
      return { status: "rejected", code: "UNAUTHORIZED" };
    }
    const s = data.settings || {};
    if (typeof s.tableCode === "string") {
      const rawCode = s.tableCode.trim();
      if (rawCode.length > 0 && !/^\d{4}$/.test(rawCode)) {
        return { status: "rejected", code: "INVALID_TABLE_CODE" };
      }
      const prevCode = typeof ct.tableCode === "string" ? ct.tableCode.trim() : "";
      if (/^\d{4}$/.test(rawCode)) {
        ct.tableCode = rawCode;
        ct.hasTableCode = true;
        ct.isPublic = false;
        if (rawCode !== prevCode && state.unlockedTablesByPlayer) {
          const seatedSet = new Set(
            ct.seats.map((seat) => seat.playerId).filter((pid): pid is string => Boolean(pid))
          );
          for (const [pid, list] of Object.entries(state.unlockedTablesByPlayer)) {
            if (pid === ct.houseId || seatedSet.has(pid) || !Array.isArray(list)) continue;
            state.unlockedTablesByPlayer[pid] = list.filter((tid) => tid !== ct.id);
          }
        }
      } else {
        delete ct.tableCode;
        ct.hasTableCode = false;
        ct.isPublic = true;
      }
    }
    if (typeof s.name === "string" && s.name.trim()) ct.name = s.name.trim().slice(0, 60);
    if (typeof s.description === "string") ct.description = s.description.slice(0, 240);
    if (typeof s.minBet === "number" && s.minBet >= 1) ct.minBet = s.minBet;
    if (typeof s.maxBet === "number" && s.maxBet >= ct.minBet) ct.maxBet = s.maxBet;
    if (typeof s.actionTimeLimit === "number" && s.actionTimeLimit >= 5) {
      ct.actionTimeLimitSec = s.actionTimeLimit;
    }
    if (s.winningRule === "dealer_wins_ties" || s.winningRule === "standard") {
      ct.winningRule = s.winningRule;
    }
    if (s.order === "random") ct.order = "random";
    else if (s.order === "seat") ct.order = "sequential";
    if (s.tournament) ct.tournament = { ...ct.tournament, ...s.tournament };
    return { status: "applied" };
  }

  if (data.action === "deposit_liquidity") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    const amt = Math.max(0, Math.round(Number(data.amount) || 0));
    if (amt <= 0) return { status: "rejected", code: "INVALID_AMOUNT" };
    const availWallet = state.walletCoins[playerId] || 0;
    if (isPrivateBankrollRegularTable(ct)) {
      if (availWallet < amt) {
        return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
      }
      syncPlayerRegularBalanceAcrossTables(state, playerId, availWallet - amt);
      ct.stakedFromWallet = (ct.stakedFromWallet || 0) + amt;
      ct.initialLiquidity += amt;
      ct.liquidity += amt;
      if (ct.liquidity >= ct.minBet && ct.status === "paused") {
        if (!Array.isArray(ct.deck) || ct.deck.length === 0) {
          reshuffleTargetShoeWithVrf(ct, resolveStateRootSeed(state));
        }
        ct.status = "waiting";
      }
      persistRoomWalletsToDurableStore(state, [playerId]);
      return { status: "applied" };
    }
    const walletDeducted = Math.min(availWallet, amt);
    if (walletDeducted > 0) {
      syncPlayerRegularBalanceAcrossTables(state, playerId, availWallet - walletDeducted);
      ct.stakedFromWallet = (ct.stakedFromWallet || 0) + walletDeducted;
    } else {
      ct.initialLiquidity += amt;
    }
    ct.liquidity += amt;
    const req = ct.maxBet * ct.seats.length;
    if (ct.liquidity >= req && ct.status === "paused") {
      if (!Array.isArray(ct.deck) || ct.deck.length === 0) {
        reshuffleTargetShoeWithVrf(ct, resolveStateRootSeed(state));
      }
      ct.status = "waiting";
    }
    return { status: "applied" };
  }

  if (data.action === "withdraw_liquidity") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    if (ct.phase === "playing" || ct.phase === "dealer_turn") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const amt = Math.max(0, Math.round(Number(data.amount) || 0));
    if (amt <= 0 || amt > ct.liquidity) {
      return { status: "rejected", code: "INSUFFICIENT_LIQUIDITY" };
    }
    if (isPrivateBankrollRegularTable(ct)) {
      ct.liquidity -= amt;
      ct.stakedFromWallet = Math.max(0, (ct.stakedFromWallet || 0) - amt);
      ct.initialLiquidity = Math.max(0, ct.initialLiquidity - amt);
      syncPlayerRegularBalanceAcrossTables(
        state,
        playerId,
        (state.walletCoins[playerId] || 0) + amt
      );
      if (ct.liquidity <= 0) {
        ct.status = "paused";
      }
      persistRoomWalletsToDurableStore(state, [playerId]);
      return { status: "applied" };
    }
    const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
    const maxRedeemableToWallet = Math.max(0, ct.liquidity - unbackedBase);
    const walletCredit = Math.min(amt, maxRedeemableToWallet);
    ct.liquidity -= amt;
    if (walletCredit > 0) {
      ct.stakedFromWallet = Math.max(0, (ct.stakedFromWallet || 0) - walletCredit);
      syncPlayerRegularBalanceAcrossTables(
        state,
        playerId,
        (state.walletCoins[playerId] || 0) + walletCredit
      );
    }
    const unbackedReduction = amt - walletCredit;
    if (unbackedReduction > 0) {
      ct.initialLiquidity = Math.max(0, ct.initialLiquidity - unbackedReduction);
    }
    if (ct.liquidity <= 0 && ct.mode === "regular") {
      ct.status = "paused";
    }
    return { status: "applied" };
  }

  if (data.action === "pause_table") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    ct.status = "paused";
    return { status: "applied" };
  }

  if (data.action === "resume_table") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    if (ct.status === "paused") {
      ct.status = "waiting";
    }
    return { status: "applied" };
  }

  if (data.action === "close_table") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    if (ct.phase === "playing" || ct.phase === "dealer_turn") {
      ct.status = "closing";
    } else if (isPrivateBankrollRegularTable(ct)) {
      settleAndClosePrivateRegularTable(state, ct, broadcasts, "table_closed");
    } else {
      if (ct.mode === "tournament" && ct.roundsPlayed === 0) {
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
      if (ct.liquidity > 0) {
        const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
        const redeemable = Math.max(0, ct.liquidity - unbackedBase);
        ct.liquidity = 0;
        ct.stakedFromWallet = 0;
        if (redeemable > 0) {
          syncPlayerRegularBalanceAcrossTables(
            state,
            playerId,
            (state.walletCoins[playerId] || 0) + redeemable
          );
        }
      }
      ct.seats = ct.seats.map((s) => ({
        ...s,
        playerId: null,
        hand: null,
        isReady: false,
      }));
      ct.deck = [];
      ct.roundHistory = [];
      ct.status = "closed";
    }
    return { status: "applied" };
  }

  if (data.action === "refresh_owner_report") {
    const isOwner = Array.isArray(state.ownerPlayerIds) && state.ownerPlayerIds.includes(playerId);
    if (!isOwner) {
      return { status: "rejected", code: "UNAUTHORIZED" };
    }
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
    return { status: "applied" };
  }

  if (data.action === "record_visit") {
    const target = resolveTableTarget(state, data.tableId);
    if (!target) return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (isSubTable(target)) {
      if (
        target.tableCode &&
        target.houseId !== playerId &&
        !state.unlockedTablesByPlayer?.[playerId]?.includes(target.id) &&
        !target.seats.some((s) => s.playerId === playerId)
      ) {
        return { status: "rejected", code: "INVALID_TABLE_CODE" };
      }
      target.visits = (target.visits || 0) + 1;
    } else {
      state.visits = (state.visits || 0) + 1;
    }
    recordOwnerAnalyticsDelta(state, { visits: 1 });
    return { status: "applied" };
  }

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

  if (data.action === "ready_next" || data.action === "unlock_table_balance") {
    prepareNextBettingPhaseIfSettled(state, target);
    if (data.action === "unlock_table_balance" && isSubTable(target) && isPrivateBankrollRegularTable(target)) {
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
    const mappedJoinSeatIndex = mapSeatIndexBeforePreparingSettledTable(target, data.seatIndex);
    prepareNextBettingPhaseIfSettled(state, target);
    if (
      typeof data.playerName === "string" &&
      data.playerName.trim() &&
      data.playerName.trim() !== "Player"
    ) {
      state.playerNames![playerId] = data.playerName.trim().slice(0, 120);
    }
    const cleanAvatar = sanitizeAvatarForState(data.playerAvatar);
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
    if (target.phase !== "betting") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const seat = target.seats[mappedJoinSeatIndex];
    if (!seat) {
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
        if (existingAgentSeat) {
          return { status: "rejected", code: "AGENT_SEAT_LIMIT_REACHED" };
        }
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
        if (existingAgentSeat) {
          return { status: "rejected", code: "AGENT_SEAT_LIMIT_REACHED" };
        }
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
    if (!alreadySeatedAtTarget) {
      target.visits = (target.visits ?? 1) + 1;
    }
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
    if (target.phase !== "betting") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const indicesToLeave = rawLeaveIndices
      ? Array.from(new Set(rawLeaveIndices.filter((idx) => idx >= 0)))
      : target.seats
          .map((s, idx) => (s.playerId === playerId ? idx : -1))
          .filter((idx) => idx >= 0);

    const isPrivateSession = isPrivateBankrollRegularTable(target);
    let leftAny = false;
    for (const sIdx of indicesToLeave) {
      const seat = target.seats[sIdx];
      if (seat && seat.playerId === playerId) {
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
      if (settled) {
        leftAny = true;
      }
    }
    return leftAny ? { status: "applied" } : { status: "rejected", code: "NOT_SEATED" };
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

    const mappedRawIndices = rawSeatIndices.map((idx) =>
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
      if (!seat) {
        return { status: "rejected", code: "INVALID_SEAT" };
      }
      if (seat.playerId && seat.playerId !== playerId) {
        return { status: "rejected", code: "SEAT_TAKEN" };
      }
      if (!seat.playerId && target.mode !== "regular") {
        return { status: "rejected", code: "NOT_SEATED" };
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
    if (isSubTable(target) && isPrivateSession && target.liquidity < Math.max(0, totalNewCost - totalPrevCost)) {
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
    }

    const seatedCount = target.seats.filter((s) => s.playerId !== null).length;
    const readyCount = target.seats.filter((s) => s.playerId !== null && s.isReady).length;
    const minSeatsToStart =
      target.mode === "tournament" ? Math.max(2, target.tournament?.minSeats || 2) : 1;

    if (seatedCount >= minSeatsToStart && seatedCount === readyCount) {
      dealInitialCards(state, target, broadcasts);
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
          // 10秒断线/卡顿等待期内，服务端不踢出或清理在座玩家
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

  if (
    data.action === "hit" ||
    data.action === "stand" ||
    data.action === "double_down" ||
    data.action === "split" ||
    data.action === "buy_insurance"
  ) {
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
      target.phaseStartElapsedSec =
        ctx.elapsedSeconds + ((target.shuffleSeq || 0) > prevSeq ? 3.5 : 0);

      if (seat.hand.score > 21) {
        seat.hand.status = "busted";
        advanceTurnOrSettle(state, target, broadcasts);
      } else if (seat.hand.score === 21) {
        seat.hand.status = "stood";
        advanceTurnOrSettle(state, target, broadcasts);
      }
      return { status: "applied" };
    }

    if (data.action === "stand") {
      seat.hand.status = "stood";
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
      const card = drawCardFromShoe(target);
      seat.hand.cards.push(card);
      seat.hand.score = calculateHandScore(seat.hand.cards);
      seat.hand.status = seat.hand.score > 21 ? "busted" : "stood";
      advanceTurnOrSettle(state, target, broadcasts);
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
      const newC1 = drawCardFromShoe(target);
      const newC2 = drawCardFromShoe(target);

      seat.originalSeatIndex = origIdx;
      seat.hand.cards = [c1, newC1];
      seat.hand.score = calculateHandScore(seat.hand.cards);
      if (isSplittingAces || seat.hand.score === 21) {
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
        hand: {
          cards: [c2, newC2],
          bet: splitBet,
          insuranceBet: 0,
          sideBets: { pair: 0, twentyOnePlusThree: 0 },
          sideBetPairWon: 0,
          sideBetPlus3Won: 0,
          score: splitScore,
          status: isSplittingAces || splitScore === 21 ? "stood" : "playing",
        },
      };

      target.seats.splice(data.seatIndex + 1, 0, splitSeat);
      target.seats.forEach((s, idx) => {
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
        advanceTurnOrSettle(state, target, broadcasts);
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
      return { status: "applied" };
    }
  }

  return { status: "rejected", code: "UNKNOWN_ACTION" };
}

/**
 * 构建符合 RandSeed Server SDK 规范的单玩家受控观测视图 (createAgentObservation)
 * 自动剥离未翻开暗牌、完整牌靴与他人的私有余额/暗注
 */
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

function buildCompactServerAgentPlayerViewProjection(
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

  // Locate the active table where this player is seated (check custom tables first, fallback to main table_1)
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
    target.balances[playerId] !== undefined ? Math.floor(Number(target.balances[playerId]) || 0) : walletCoins;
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

  // Include at most 4 recent sanitized events so the entire view stays well under 6,000 bytes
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

/**
 * Royal BlackJack 标准 RandSeed 房间服务端实现（Node.js / TypeScript，严格遵循 RandSeed Server SDK 契约）
 */
export const royalBlackjackGameServer: GameServer<
  RoyalBlackjackRoomState,
  BlackjackPlayerInput,
  BlackjackHostCommand
> = {
  durability: "checkpoint",

  manifest(): GameManifest {
    const maxPlayers = resolveRoomMaxPlayers();
    return {
      title: "Royal BlackJack",
      version: "1.2.0",
      minPlayers: 1,
      maxPlayers,
      tickRateHz: 2,
      persistentTable: true,
      playerViewMode: "private",
      playerViewSchemaVersion: 1,
      resultDefinition: ROYAL_BLACKJACK_RESULT_DEFINITION,
      optionsSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["regular", "tournament"] },
          minBet: { type: "number" },
          maxBet: { type: "number" },
          maxSeats: { type: "number" },
          actionTimeLimitSec: { type: "number" },
          disconnectGraceSec: { type: "number" },
          lagGraceSec: { type: "number" },
          winningRule: { type: "string", enum: ["standard", "dealer_wins_ties"] },
          order: { type: "string", enum: ["sequential", "random"] },
          initialWalletCoins: { type: "object" },
        },
      },
    };
  },

  agentCapabilities(): AgentGameCapabilities {
    return {
      observationProtocolVersion: 1,
      actionProtocolVersion: 1,
      modes: ["copilot", "autoplay", "follow"],
      maxDecisionHz: 2,
      backgroundAutoplay: false,
    };
  },

  agentPlayerContract(): AgentPlayerContract {
    return {
      playerViewProtocolVersion: 1,
      actionProtocolVersion: 1,
      playerViewSchemaId: "royal-blackjack.player-view.v1",
      actionSchemaId: "royal-blackjack.action.v1",
      modes: ["follow", "autoplay"],
      maxDecisionHz: 2,
      independentSeats: true,
      backgroundAutoplay: false,
    };
  },

  projectAgentPlayerView(request: AgentPlayerViewRequest): AgentPlayerViewProjection {
    return buildCompactServerAgentPlayerViewProjection(request);
  },

  async init(config: MatchConfig): Promise<InitResult<RoyalBlackjackRoomState>> {
    if (
      config.options !== undefined &&
      (typeof config.options !== "object" || config.options === null || Array.isArray(config.options))
    ) {
      throw new SdkProtocolError("INVALID_OPTIONS", "options must be a JSON object.");
    }
    const opts = config.options || {};
    if (Object.hasOwn(opts, "randomSeed") && !isValidSeedHex(opts.randomSeed)) {
      throw new SdkProtocolError(
        "INVALID_OPTIONS",
        "options.randomSeed must be a 64-character lowercase hex string."
      );
    }
    if (
      Object.hasOwn(opts, "randomSeedIndex") &&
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
      Object.hasOwn(opts, "seed") &&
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
    for (const [pid, val] of Object.entries(walletCoins)) {
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        durableWalletLoadedByPlayer[pid] = true;
        walletSyncStateByPlayer[pid] = "verified";
      }
    }
    const playerNames: Record<string, string> = { ...(carryover?.playerNames || {}) };
    const playerAvatars: Record<string, string> = { ...(carryover?.playerAvatars || {}) };
    let totalTokensIssued = carryover?.totalTokensIssued || 0;

    let newUsersInInit = 0;
    const newUserIdsInInit: string[] = [];
    const walletLoads = await Promise.all(
      config.players.map(async (pid) => {
        if (typeof walletCoins[pid] !== "number" || !lastDailyClaimDayByPlayer[pid]) {
          return { pid, loaded: await loadDurablePlayerWallet(pid, config.matchId) };
        }
        return { pid, loaded: null };
      })
    );
    for (const { pid, loaded } of walletLoads) {
      if (typeof walletCoins[pid] !== "number" && loaded) {
        if (loaded.status === "read_failed") {
          walletCoins[pid] = 0;
          durableWalletLoadedByPlayer[pid] = false;
          walletSyncStateByPlayer[pid] = "unverified";
          lastUnverifiedHydrationRetryMsByPlayer.set(pid, Date.now());
        } else {
          walletCoins[pid] = loaded.walletCoins;
          durableWalletLoadedByPlayer[pid] = true;
          walletSyncStateByPlayer[pid] = "verified";
          if (loaded.lastDailyClaimDay && !lastDailyClaimDayByPlayer[pid]) {
            lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
          }
          if (loaded.status === "confirmed_new") {
            totalTokensIssued += DEFAULT_GAME_COINS;
            newUsersInInit += 1;
            newUserIdsInInit.push(pid);
          }
        }
      } else if (!lastDailyClaimDayByPlayer[pid] && loaded?.lastDailyClaimDay) {
        lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
      }
      if (mode === "regular" && typeof balances[pid] !== "number") {
        balances[pid] = walletCoins[pid];
      }
      if (!playerNames[pid] || playerNames[pid] === pid) {
        playerNames[pid] = formatDefaultOpaquePlayerName(pid);
      }
    }

    // 使用新 Match 注入的 VRF randomSeed 初始化主桌 ChaCha20Rng：
    // 若 Carryover 中已有未打穿 75% 切牌卡的牌靴，保留剩余牌张集合并用新 VRF 种子重新洗混剩余牌序（防止上一局链上公开的 randomSeed 推演剩余牌序）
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
      roundHistory: Array.isArray(carryover?.roundHistory) && carryover.roundHistory.length > 0
        ? carryover.roundHistory.slice(0, 50)
        : persistedPrimaryRoundHistory.slice(0, 50),
      matchSettledRounds: persistedRecentSettledRounds.slice(-100),
      matchTournamentResults: [],
      durableWalletLoadedByPlayer,
      walletSyncStateByPlayer,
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
      totalTokensPaidOut: carryover?.totalTokensPaidOut || 0,
      totalRefillsCount: carryover?.totalRefillsCount || 0,
      ownerPlayerIds: resolveConfiguredOwnerPlayerIds(opts, carryover?.ownerPlayerIds),
      viewRev: 1,
      forceClose: false,
    };

    await syncPlatformPlayerProfilesIntoState(state);
    if (newUsersInInit > 0) {
      recordOwnerAnalyticsDelta(state, {
        users: newUsersInInit,
        tokensIssued: newUsersInInit * DEFAULT_GAME_COINS,
      });
      persistRoomWalletsToDurableStore(state, newUserIdsInInit);
    }
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
    // Warm owner analytics in the background so cold room init never stalls waiting on extra queries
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
  },

  async tick(
    ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): Promise<TickResult<RoyalBlackjackRoomState>> {
    const disconnectGraceSecPrev =
      typeof prevState.disconnectGraceSec === "number"
        ? prevState.disconnectGraceSec
        : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    const lagGraceSecPrev =
      typeof prevState.lagGraceSec === "number"
        ? prevState.lagGraceSec
        : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;

    const canFastPathIdle = (() => {
      if (ctx.inputs.length > 0 || (ctx.commands?.length ?? 0) > 0) return false;
      if (
        prevState.walletSyncStateByPlayer &&
        Object.values(prevState.walletSyncStateByPlayer).includes("unverified")
      ) {
        return false;
      }
      if (typeof prevState.viewRev !== "number" || prevState.viewRev <= 0) return false;
      if (players !== undefined) {
        if (prevState.players.length !== players.length) return false;
        for (let i = 0; i < players.length; i++) {
          if (prevState.players[i] !== players[i]) return false;
        }
      }
      const prevDisconnected = prevState.disconnectedAtElapsedSec || {};
      const prevEvicted = prevState.disconnectedSeatEvictedByPlayer || {};
      for (const [pid, disconnectedAt] of Object.entries(prevDisconnected)) {
        if (!prevEvicted[pid] && ctx.elapsedSeconds - disconnectedAt > disconnectGraceSecPrev) {
          return false;
        }
      }

      const checkActiveTurnTimedOut = (target: TableExecutionTarget): boolean => {
        if (target.phase !== "playing") return false;
        const activeSeat = target.seats[target.currentTurnSeatIndex];
        if (!activeSeat || !activeSeat.hand || activeSeat.hand.status !== "playing") return false;
        const activePid = activeSeat.playerId;
        if (!activePid || activePid.startsWith("bot_")) return false;
        const disconnectedAt = prevDisconnected[activePid];
        const alreadyEvicted =
          !prevState.players.includes(activePid) && disconnectedAt === undefined;
        if (alreadyEvicted) return true;
        if (disconnectedAt !== undefined) {
          return ctx.elapsedSeconds - disconnectedAt > disconnectGraceSecPrev;
        }
        return ctx.elapsedSeconds - target.phaseStartElapsedSec > target.actionTimeLimitSec + lagGraceSecPrev;
      };

      const checkBettingSeatTimedOut = (target: TableExecutionTarget): boolean => {
        if (target.phase !== "betting" || target.mode === "tournament") return false;
        for (const seat of target.seats) {
          if (!seat.playerId || seat.playerId.startsWith("bot_") || seat.isReady) continue;
          if (typeof seat.seatedAtElapsedSec !== "number") return true;
          const disconnectedAt = prevDisconnected[seat.playerId];
          if (disconnectedAt !== undefined) {
            if (ctx.elapsedSeconds - disconnectedAt > disconnectGraceSecPrev) return true;
            continue;
          }
          if (ctx.elapsedSeconds - seat.seatedAtElapsedSec > target.actionTimeLimitSec + 2) {
            return true;
          }
        }
        return false;
      };

      if (checkActiveTurnTimedOut(prevState)) return false;
      if (checkBettingSeatTimedOut(prevState)) return false;

      const nowMs = Math.max(1000, Math.round(ctx.elapsedSeconds * 1000));
      let extraHasOpenSeat = false;
      const customMap = prevState.customTables || {};
      for (const ct of Object.values(customMap)) {
        if (!ct || ct.status === "closed") continue;
        if (checkActiveTurnTimedOut(ct)) return false;
        if (checkBettingSeatTimedOut(ct)) return false;
        if (ct.houseId === "system") {
          if (ct.seats.some((s) => !s.playerId)) {
            extraHasOpenSeat = true;
          }
          continue;
        }
        const hasSeated = ct.seats.some((s) => s.playerId !== null);
        if (!hasSeated && ct.phase !== "playing" && ct.phase !== "dealer_turn") {
          if (ct.emptySince === null || ct.emptySince === undefined) return false;
          if (typeof ct.expiresAt === "number" && nowMs >= ct.expiresAt) return false;
        } else if (ct.emptySince !== null && ct.emptySince !== undefined) {
          return false;
        }
      }

      const primaryHasOpenSeat = prevState.seats.some((s) => !s.playerId);
      if (!primaryHasOpenSeat && !extraHasOpenSeat) return false;

      return true;
    })();

    if (canFastPathIdle) {
      const idleState: RoyalBlackjackRoomState = {
        ...prevState,
        elapsedSeconds: ctx.elapsedSeconds,
      };
      const targetRoster = players !== undefined ? players : idleState.players;
      return {
        state: idleState,
        joinable: computeRoomJoinable(idleState, targetRoster),
        playerViews: buildCachedRoomPlayerViews(idleState, targetRoster) as any,
        broadcasts: [],
        persist: ctx.tick % 20 === 0,
      };
    }

    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    state.elapsedSeconds = ctx.elapsedSeconds;
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    if (!state.customTables) state.customTables = {};
    if (!state.unlockedTablesByPlayer) state.unlockedTablesByPlayer = {};
    if (!state.disconnectedAtElapsedSec) state.disconnectedAtElapsedSec = {};
    if (!state.disconnectedSeatEvictedByPlayer) state.disconnectedSeatEvictedByPlayer = {};
    if (!state.recentClientActionOutcomes) state.recentClientActionOutcomes = {};
    if (!Array.isArray(state.ownerPlayerIds)) {
      state.ownerPlayerIds = resolveConfiguredOwnerPlayerIds();
    }
    if (typeof state.disconnectGraceSec !== "number") {
      state.disconnectGraceSec = DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    }
    if (typeof state.lagGraceSec !== "number") {
      state.lagGraceSec = DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    }
    const broadcasts: unknown[] = [];
    const actionResults: GameActionResult[] = [];

    const prevSettlementIdByTable = new Map<string, string>();
    prevSettlementIdByTable.set("table_1", state.lastSettlementUnit?.settlementUnitId || "");
    for (const [tid, ct] of Object.entries(state.customTables)) {
      prevSettlementIdByTable.set(tid, ct.lastSettlementUnit?.settlementUnitId || "");
    }

    if (ctx.commands && ctx.commands.length > 0) {
      for (const cmd of ctx.commands) {
        const target = resolveTableTarget(state, cmd.data?.tableId);
        if (cmd.data?.action === "close_table") {
          if (target && isSubTable(target)) {
            target.status = "closed";
          } else {
            state.forceClose = true;
          }
        } else if (cmd.data?.action === "force_deal" && target) {
          prepareNextBettingPhaseIfSettled(state, target);
          if (target.phase === "betting") {
            dealInitialCards(state, target, broadcasts);
          }
        }
      }
    }

    const wantsOwnerReportRefresh = ctx.inputs.some(
      (inp) => (inp.data as { action?: string } | undefined)?.action === "refresh_owner_report"
    );
    if (wantsOwnerReportRefresh) {
      await syncPlatformPlayerProfilesIntoState(state);
    }

    if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
    if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
    if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};

    // Retry cloud wallet hydration for any player whose initial read timed out / failed or was not yet loaded
    const unverifiedCandidates = new Set<string>();
    for (const inp of ctx.inputs) {
      if (
        state.walletSyncStateByPlayer[inp.playerId] === "unverified" ||
        typeof state.walletCoins[inp.playerId] !== "number"
      ) {
        unverifiedCandidates.add(inp.playerId);
      }
    }
    const nowHydrateMs = Date.now();
    for (const pid of state.players) {
      if (state.walletSyncStateByPlayer[pid] === "unverified") {
        const lastTry = lastUnverifiedHydrationRetryMsByPlayer.get(pid) || 0;
        if (nowHydrateMs - lastTry >= 1500) {
          unverifiedCandidates.add(pid);
        }
      }
    }
    for (const pid of unverifiedCandidates) {
      lastUnverifiedHydrationRetryMsByPlayer.set(pid, nowHydrateMs);
      const loaded = await loadDurablePlayerWallet(pid, state.matchId);
      if (loaded.status === "read_failed") {
        if (typeof state.walletCoins[pid] !== "number") {
          state.walletCoins[pid] = 0;
        }
        state.durableWalletLoadedByPlayer[pid] = false;
        state.walletSyncStateByPlayer[pid] = "unverified";
      } else {
        state.walletCoins[pid] = loaded.walletCoins;
        state.durableWalletLoadedByPlayer[pid] = true;
        state.walletSyncStateByPlayer[pid] = "verified";
        if (loaded.lastDailyClaimDay && !state.lastDailyClaimDayByPlayer[pid]) {
          state.lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
        }
        syncPlayerRegularBalanceAcrossTables(state, pid, loaded.walletCoins);
        if (loaded.status === "confirmed_new") {
          state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
          recordOwnerAnalyticsDelta(state, { users: 1, tokensIssued: DEFAULT_GAME_COINS });
          persistRoomWalletsToDurableStore(state, [pid]);
        }
      }
    }

    const emittedActionIds = new Set<string>();
    for (const input of ctx.inputs) {
      const rawData =
        input.data && typeof input.data === "object" && !Array.isArray(input.data)
          ? (input.data as unknown as Record<string, unknown>)
          : null;
      const authoritativeActionId =
        typeof input.actionId === "string" && input.actionId.trim().length > 0
          ? input.actionId.trim()
          : "";
      const legacyClientReqId =
        rawData && typeof rawData.clientReqId === "string"
          ? rawData.clientReqId.trim().slice(0, 96)
          : "";
      const dedupeKey = authoritativeActionId || legacyClientReqId;

      const playerHistory = state.recentClientActionOutcomes[input.playerId] || [];
      const duplicateOutcome = dedupeKey
        ? playerHistory.find((entry) => entry.reqId === dedupeKey)
        : undefined;

      const outcome: { status: "applied" | "rejected"; code?: string } = duplicateOutcome
        ? { status: duplicateOutcome.status, code: duplicateOutcome.code }
        : applyAuthoritativePlayerInput(
            state,
            ctx,
            input.playerId,
            input.data,
            broadcasts
          );

      if (dedupeKey && !duplicateOutcome) {
        const nextHistory = [
          ...playerHistory,
          {
            reqId: dedupeKey,
            status: outcome.status,
            ...(outcome.code ? { code: outcome.code } : {}),
          },
        ];
        state.recentClientActionOutcomes[input.playerId] =
          nextHistory.length > 32 ? nextHistory.slice(nextHistory.length - 32) : nextHistory;
      }

      if (authoritativeActionId && !emittedActionIds.has(authoritativeActionId)) {
        emittedActionIds.add(authoritativeActionId);
        actionResults.push(
          outcome.status === "applied"
            ? { actionId: authoritativeActionId, status: "applied" }
            : {
                actionId: authoritativeActionId,
                status: "rejected",
                ...(outcome.code ? { code: outcome.code } : {}),
              }
        );
      }
    }

    const disconnectGraceSec =
      typeof state.disconnectGraceSec === "number"
        ? state.disconnectGraceSec
        : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    const lagGraceSec =
      typeof state.lagGraceSec === "number"
        ? state.lagGraceSec
        : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;

    // 1. 统计已超过默认 10s 等待期且尚未从牌桌离座的断线玩家（10s 内服务端不做任何清理处理）
    const expiredDisconnectedPlayers: string[] = [];
    for (const [pid, disconnectedAt] of Object.entries(state.disconnectedAtElapsedSec)) {
      if (
        !state.disconnectedSeatEvictedByPlayer[pid] &&
        ctx.elapsedSeconds - disconnectedAt > disconnectGraceSec
      ) {
        expiredDisconnectedPlayers.push(pid);
      }
    }

    // 2. 确定性超时裁决（遍历主桌及所有在线自建桌/扩容桌）
    const allTargets: TableExecutionTarget[] = [
      state,
      ...Object.values(state.customTables).filter((ct) => ct.status !== "closed"),
    ];
    for (const target of allTargets) {
      let safetyGuard = 0;
      while (target.phase === "playing" && safetyGuard < target.seats.length + 2) {
        safetyGuard++;
        const activeSeat = target.seats[target.currentTurnSeatIndex];
        if (!activeSeat || !activeSeat.hand || activeSeat.hand.status !== "playing") {
          break;
        }
        const activePid = activeSeat.playerId;
        if (!activePid || activePid.startsWith("bot_")) {
          break;
        }

        const disconnectedAt = state.disconnectedAtElapsedSec[activePid];
        const turnElapsed = ctx.elapsedSeconds - target.phaseStartElapsedSec;
        const alreadyEvicted =
          !state.players.includes(activePid) && disconnectedAt === undefined;

        let shouldProcessTimeout = false;
        if (alreadyEvicted) {
          shouldProcessTimeout = true;
        } else if (disconnectedAt !== undefined) {
          if (ctx.elapsedSeconds - disconnectedAt > disconnectGraceSec) {
            shouldProcessTimeout = true;
          }
        } else if (turnElapsed > target.actionTimeLimitSec + lagGraceSec) {
          shouldProcessTimeout = true;
        }

        if (!shouldProcessTimeout) {
          break;
        }

        activeSeat.hand.status = "stood";
        advanceTurnOrSettle(state, target, broadcasts);
      }

      if (target.phase === "betting" && target.mode !== "tournament") {
        let removedUnreadySeat = false;
        for (const seat of target.seats) {
          if (!seat.playerId || seat.playerId.startsWith("bot_") || seat.isReady) continue;
          if (typeof seat.seatedAtElapsedSec !== "number") {
            seat.seatedAtElapsedSec = ctx.elapsedSeconds;
            continue;
          }
          const disconnectedAt = state.disconnectedAtElapsedSec[seat.playerId];
          if (
            disconnectedAt !== undefined &&
            ctx.elapsedSeconds - disconnectedAt <= disconnectGraceSec
          ) {
            // Respect 10s disconnect grace before removing seat
            continue;
          }
          if (ctx.elapsedSeconds - seat.seatedAtElapsedSec > target.actionTimeLimitSec + 2) {
            const evictedPid = seat.playerId;
            if (seat.hand && seat.hand.bet > 0) {
              const refund =
                seat.hand.bet +
                (seat.hand.sideBets?.pair || 0) +
                (seat.hand.sideBets?.twentyOnePlusThree || 0);
              target.balances[evictedPid] = (target.balances[evictedPid] || 0) + refund;
              if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
                target.liquidity = Math.max(0, target.liquidity - refund);
              }
              if (!isPrivateBankrollRegularTable(target)) {
                syncPlayerRegularBalanceAcrossTables(state, evictedPid, target.balances[evictedPid]);
              }
            }
            seat.playerId = null;
            seat.isReady = false;
            seat.hand = null;
            delete seat.isAgentSeat;
            delete seat.seatedAtElapsedSec;
            if (isSubTable(target) && isPrivateBankrollRegularTable(target)) {
              settleAndCashOutPrivatePlayer(state, target, evictedPid, broadcasts, "timeout");
            }
            removedUnreadySeat = true;
            broadcasts.push({
              type: "seat:bet_timeout",
              tableId: getTargetTableId(target),
              seatIndex: seat.seatIndex,
              playerId: evictedPid,
            });
          }
        }
        if (removedUnreadySeat) {
          const seatedAfter = target.seats.filter((s) => s.playerId !== null);
          if (seatedAfter.length > 0 && seatedAfter.every((s) => s.isReady)) {
            dealInitialCards(state, target, broadcasts);
          }
        }
      }
    }

    // 3. 超过 10s 的断线玩家从牌桌座位离座并退还下注期筹码，但绝不擅自把玩家从 state.players（房间席位名单）中移除，
    //    确保 private playerViews 的 key 集合始终与平台保留的房间席位名单完全一致。
    for (const pid of expiredDisconnectedPlayers) {
      let stillSeatedInActiveHand = false;

      if (state.mode !== "tournament" && (state.phase === "betting" || state.phase === "settled")) {
        for (const seat of state.seats) {
          if (seat.playerId === pid) {
            if (seat.hand && seat.hand.bet > 0 && state.phase === "betting") {
              const refund =
                seat.hand.bet +
                (seat.hand.sideBets?.pair || 0) +
                (seat.hand.sideBets?.twentyOnePlusThree || 0);
              state.balances[pid] = (state.balances[pid] || 0) + refund;
              syncPlayerRegularBalanceAcrossTables(state, pid, state.balances[pid]);
            }
            seat.playerId = null;
            seat.isReady = false;
            seat.hand = null;
            delete seat.isAgentSeat;
            delete seat.seatedAtElapsedSec;
          }
        }
      } else if (state.seats.some((seat) => seat.playerId === pid)) {
        stillSeatedInActiveHand = true;
      }

      if (state.customTables) {
        for (const ct of Object.values(state.customTables)) {
          if (ct.mode !== "tournament" && (ct.phase === "betting" || ct.phase === "settled")) {
            const isPriv = isPrivateBankrollRegularTable(ct);
            for (const seat of ct.seats) {
              if (seat.playerId === pid) {
                if (seat.hand && seat.hand.bet > 0 && ct.phase === "betting") {
                  const refund =
                    seat.hand.bet +
                    (seat.hand.sideBets?.pair || 0) +
                    (seat.hand.sideBets?.twentyOnePlusThree || 0);
                  ct.balances[pid] = (ct.balances[pid] || 0) + refund;
                  if (ct.houseId !== "system") {
                    ct.liquidity = Math.max(0, ct.liquidity - refund);
                  }
                  if (!isPriv) {
                    syncPlayerRegularBalanceAcrossTables(state, pid, ct.balances[pid]);
                  }
                }
                seat.playerId = null;
                seat.isReady = false;
                seat.hand = null;
                delete seat.isAgentSeat;
                delete seat.seatedAtElapsedSec;
              }
            }
            if (isPriv) {
              settleAndCashOutPrivatePlayer(state, ct, pid, broadcasts, "disconnect_timeout");
            }
          } else if (ct.seats.some((seat) => seat.playerId === pid)) {
            stillSeatedInActiveHand = true;
          }
        }
      }

      if (!stillSeatedInActiveHand) {
        state.disconnectedSeatEvictedByPlayer[pid] = true;
        broadcasts.push({ type: "player:left", playerId: pid, reason: "disconnect_timeout" });
      }
    }

    reconcileOnlineRoomTables(state);

    const resultUnits: GameResultEvent[] = [];
    const curPrimaryUnitId = state.lastSettlementUnit?.settlementUnitId || "";
    if (
      curPrimaryUnitId &&
      curPrimaryUnitId !== (prevSettlementIdByTable.get("table_1") ?? "")
    ) {
      resultUnits.push(...buildResultUnitEventsFromSettlement(state, state.matchId));
    }
    for (const [tid, ct] of Object.entries(state.customTables)) {
      const curSubUnitId = ct.lastSettlementUnit?.settlementUnitId || "";
      if (curSubUnitId && curSubUnitId !== (prevSettlementIdByTable.get(tid) ?? "")) {
        resultUnits.push(...buildResultUnitEventsFromSettlement(ct, state.matchId));
      }
    }

    if (players !== undefined) {
      state.players = [...players];
    }

    if (wantsOwnerReportRefresh) {
      await hydrateOwnerAnalyticsFromPlatform(state, true);
    } else if (!state.ownerAnalytics) {
      state.ownerAnalytics = { ...cachedOwnerAnalytics };
    }

    persistRoomWalletsToDurableStore(state);

    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    const targetRoster = players !== undefined ? players : sanitizedState.players;
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, targetRoster),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
      broadcasts: sanitizeJson(broadcasts),
      persist: true,
      ...(resultUnits.length > 0 ? { resultUnits: sanitizeJson(resultUnits) } : {}),
      ...(actionResults.length > 0 ? { actionResults: sanitizeJson(actionResults) } : {}),
    };
  },

  async onPlayerJoin(
    playerId: string,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): Promise<PlayerEventResult<RoyalBlackjackRoomState>> {
    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    if (state.disconnectedAtElapsedSec?.[playerId] !== undefined) {
      delete state.disconnectedAtElapsedSec[playerId];
      if (state.disconnectedSeatEvictedByPlayer) {
        delete state.disconnectedSeatEvictedByPlayer[playerId];
      }
      extendActiveTurnGraceForPlayer(state, playerId);
    }
    if (players !== undefined) {
      state.players = [...players];
      if (!state.players.includes(playerId)) {
        state.players.push(playerId);
      }
    } else if (!state.players.includes(playerId)) {
      state.players.push(playerId);
    }
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
    if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
    if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};
    if (!Array.isArray(state.ownerPlayerIds)) {
      state.ownerPlayerIds = resolveConfiguredOwnerPlayerIds();
    }
    if (!state.playerNames[playerId] || state.playerNames[playerId] === playerId) {
      state.playerNames[playerId] = formatDefaultOpaquePlayerName(playerId);
    }
    const needsWalletLoad =
      typeof state.walletCoins[playerId] !== "number" ||
      state.walletSyncStateByPlayer[playerId] === "unverified";
    const needsClaimLoad = !needsWalletLoad && !state.lastDailyClaimDayByPlayer[playerId];

    const [, loadedWallet] = await Promise.all([
      syncPlatformPlayerProfilesIntoState(state),
      needsWalletLoad || needsClaimLoad
        ? loadDurablePlayerWallet(playerId, state.matchId)
        : Promise.resolve(null),
    ]);

    if (needsWalletLoad && loadedWallet) {
      if (loadedWallet.status === "read_failed") {
        state.walletCoins[playerId] = 0;
        state.durableWalletLoadedByPlayer[playerId] = false;
        state.walletSyncStateByPlayer[playerId] = "unverified";
        lastUnverifiedHydrationRetryMsByPlayer.set(playerId, Date.now());
      } else {
        state.walletCoins[playerId] = loadedWallet.walletCoins;
        state.durableWalletLoadedByPlayer[playerId] = true;
        state.walletSyncStateByPlayer[playerId] = "verified";
        if (loadedWallet.lastDailyClaimDay && !state.lastDailyClaimDayByPlayer[playerId]) {
          state.lastDailyClaimDayByPlayer[playerId] = loadedWallet.lastDailyClaimDay;
        }
        if (loadedWallet.status === "confirmed_new") {
          state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
          recordOwnerAnalyticsDelta(state, { users: 1, tokensIssued: DEFAULT_GAME_COINS });
        }
        syncPlayerRegularBalanceAcrossTables(state, playerId, state.walletCoins[playerId]);
      }
    } else {
      state.durableWalletLoadedByPlayer[playerId] = true;
      state.walletSyncStateByPlayer[playerId] = "verified";
      if (needsClaimLoad && loadedWallet?.lastDailyClaimDay) {
        state.lastDailyClaimDayByPlayer[playerId] = loadedWallet.lastDailyClaimDay;
      }
      if (state.mode === "regular" && typeof state.balances[playerId] !== "number") {
        state.balances[playerId] = state.walletCoins[playerId];
      }
    }
    const joiningIsOwner = Array.isArray(state.ownerPlayerIds) && state.ownerPlayerIds.includes(playerId);
    state.ownerAnalytics = { ...cachedOwnerAnalytics };
    if (joiningIsOwner) {
      await hydrateOwnerAnalyticsFromPlatform(state, false);
    } else {
      void hydrateOwnerAnalyticsFromPlatform(null, false).catch(() => {});
    }
    if (state.walletSyncStateByPlayer[playerId] !== "unverified") {
      persistRoomWalletsToDurableStore(state, [playerId]);
    }
    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    const targetRoster = sanitizedState.players;
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, targetRoster),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
      broadcasts: [{ type: "player:joined", playerId }],
    };
  },

  onPlayerLeave(
    playerId: string,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): PlayerEventResult<RoyalBlackjackRoomState> {
    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    if (!state.disconnectedAtElapsedSec) {
      state.disconnectedAtElapsedSec = {};
    }
    if (!state.disconnectedSeatEvictedByPlayer) {
      state.disconnectedSeatEvictedByPlayer = {};
    }
    // 严格遵守平台席位名单：若平台显式传入 players 则原样同步（不擅自剔除）；
    // 若平台未传入 players，则保留 state.players 中的断线席位，仅通过 disconnectedAtElapsedSec 标记离线宽限期，
    // 防止 private 模式下的 playerViews 键集合与平台保留的房间座位名单失配。
    if (players !== undefined) {
      state.players = [...players];
    }
    if (state.disconnectedAtElapsedSec[playerId] === undefined) {
      state.disconnectedAtElapsedSec[playerId] = state.elapsedSeconds;
    }
    delete state.disconnectedSeatEvictedByPlayer[playerId];
    reconcileOnlineRoomTables(state);
    persistRoomWalletsToDurableStore(state, [playerId]);
    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    const targetRoster = players !== undefined ? players : sanitizedState.players;
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, targetRoster),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
      broadcasts: [
        {
          type: "player:disconnected_wait",
          playerId,
          waitSeconds:
            typeof sanitizedState.disconnectGraceSec === "number"
              ? sanitizedState.disconnectGraceSec
              : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
        },
      ],
    };
  },

  isGameOver(state: RoyalBlackjackRoomState): GameResult {
    if (state.forceClose) {
      const settledRounds = Array.isArray(state.matchSettledRounds) ? state.matchSettledRounds : [];
      const tournamentResults = Array.isArray(state.matchTournamentResults)
        ? state.matchTournamentResults
        : [];

      const matchNetByPlayer: Record<string, number> = {};
      for (const r of settledRounds) {
        for (const sr of r.seatResults || []) {
          if (!sr.userId) continue;
          matchNetByPlayer[sr.userId] = (matchNetByPlayer[sr.userId] || 0) + (sr.net || 0);
        }
      }
      let winnerPlayerId: string | undefined;
      let bestMatchNet = 0;
      for (const [pid, net] of Object.entries(matchNetByPlayer)) {
        if (net > bestMatchNet) {
          bestMatchNet = net;
          winnerPlayerId = pid;
        }
      }

      return sanitizeJson({
        over: true,
        summary: {
          ...(winnerPlayerId ? { winnerPlayerId } : {}),
          scores: state.balances,
          durationSeconds: state.elapsedSeconds,
          customMetrics: {
            roundsPlayed: state.roundsPlayed,
            ...(typeof state.randomSeedIndex === "number"
              ? { randomSeedIndex: state.randomSeedIndex }
              : {}),
            settlementUnit: state.lastSettlementUnit,
            settledRounds,
            tournamentResults,
          },
        },
        nextMatchPolicy: {
          mode: "close_room",
          timeoutMs: 0,
        },
      });
    }

    // Persistent room tables emit per-hand resultUnits via tick() without terminating/re-initializing
    // the match between hands, eliminating reconnects and match-rollover 409 conflicts.
    return { over: false };
  },

  onCommand(
    cmd: GameCommand<BlackjackHostCommand>,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): CommandResult<RoyalBlackjackRoomState> {
    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    if (players !== undefined) {
      state.players = [...players];
    }
    const broadcasts: unknown[] = [];
    const target = resolveTableTarget(state, cmd.data?.tableId);

    if (cmd.type === "close_table" || cmd.data?.action === "close_table") {
      if (target && isSubTable(target)) {
        target.status = "closed";
      } else {
        state.forceClose = true;
      }
    } else if ((cmd.type === "force_deal" || cmd.data?.action === "force_deal") && target) {
      prepareNextBettingPhaseIfSettled(state, target);
      if (target.phase === "betting") {
        dealInitialCards(state, target, broadcasts);
      }
    } else if (cmd.type === "update_stakes" && cmd.data?.action === "update_stakes" && target) {
      target.minBet = Math.max(1, Number(cmd.data.minBet) || target.minBet);
      target.maxBet = Math.max(target.minBet, Number(cmd.data.maxBet) || target.maxBet);
    }

    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    const targetRoster = players !== undefined ? players : sanitizedState.players;
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, targetRoster),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
      broadcasts: sanitizeJson(broadcasts),
    };
  },
};

export function deriveRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  players?: readonly string[]
): Record<string, any> {
  return buildCachedRoomPlayerViews(state, players);
}
