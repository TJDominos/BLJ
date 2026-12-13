import {
  PlatformClient,
  PlatformDataError,
  PlatformDataTransportError,
  type GameDataSchema,
} from "@randseed/server-sdk";
import {
  isDegradedServerPlayerName,
  shouldAcceptServerPlayerName,
} from "./constantsAndTime";
import { hasPersistenceAdapterRegistered } from "./platformLedgerStore";
import type { RoyalBlackjackRoomState } from "./types";

/**
 * 服务端反向平台客户端 (RandSeed Server SDK PlatformClient)
 * 用于在固定运行时容器环境中向 http://platform.players、http://platform.data、http://platform.db、http://platform.kv 发起反向调用
 */
let localPlatformDataFetchInterceptor: typeof fetch | null = null;
let platformDataInterceptorEpoch = 0;

export function getPlatformDataInterceptorEpoch(): number {
  return platformDataInterceptorEpoch;
}

/**
 * Optional local/test fetch interceptor for `http://platform.data/*`.
 * In RandSeed production containers (`build/room-server.mjs`), never registered (`null`).
 */
export function registerLocalPlatformDataFetchInterceptor(
  interceptor: typeof fetch | null
): void {
  localPlatformDataFetchInterceptor = interceptor;
  platformDataInterceptorEpoch += 1;
  gameDataSchemaRegistered = false;
  dailyClaimsSchemaRegistered = false;
  ownerAnalyticsSchemaRegistered = false;
  coinIssuanceSchemaRegistered = false;
  gameDataDisabled = false;
  standingsCollectionDisabled = false;
  dailyClaimsCollectionDisabled = false;
  ownerAnalyticsCollectionDisabled = false;
  coinIssuanceCollectionDisabled = false;
  platformDataTransportBackoffUntilMs = 0;
}

function buildPlatformVhostMap(): Record<string, string> {
  const map: Record<string, string> = {};
  const stripTrailingSlash = (raw: string | undefined): string =>
    (raw || "").trim().replace(/\/+$/, "");
  const playersUrl = stripTrailingSlash(process.env.PLATFORM_PLAYERS_URL);
  const dataUrl = stripTrailingSlash(process.env.PLATFORM_DATA_URL);
  const paymentsUrl = stripTrailingSlash(process.env.PLATFORM_PAYMENTS_URL);
  if (playersUrl) map["platform.players"] = playersUrl;
  if (dataUrl) map["platform.data"] = dataUrl;
  if (paymentsUrl) map["platform.payments"] = paymentsUrl;
  return map;
}

export const randseedPlatformClient = new PlatformClient({
  vhostMap: buildPlatformVhostMap(),
  fetch: (input, init) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
    if (localPlatformDataFetchInterceptor && urlStr.startsWith("http://platform.data")) {
      return localPlatformDataFetchInterceptor(input, init);
    }
    const signal = init?.signal ?? AbortSignal.timeout(2500);
    return globalThis.fetch(input, { ...init, signal });
  },
});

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

export const COIN_ISSUANCE_COLLECTION = "coinIssuanceStats";
export const COIN_ISSUANCE_GLOBAL_ID = "global";

export const COIN_ISSUANCE_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    claimedCoins: "number",
    purchasedCoins: "number",
    totalIssuedCoins: "number",
    claimedEventsCount: "number",
    purchasedEventsCount: "number",
    updatedAtMs: "number",
  },
  indexes: ["updatedAtMs"],
};

export const PLATFORM_READ_TIMEOUT = Symbol("PLATFORM_READ_TIMEOUT");
export const PLATFORM_DATA_READ_TIMEOUT_MS = 2500;

let platformPlayersBackoffUntilMs = 0;
let lastPlatformPlayersSyncAttemptMs = 0;
let gameDataSchemaRegistered = false;
let dailyClaimsSchemaRegistered = false;
let ownerAnalyticsSchemaRegistered = false;
let coinIssuanceSchemaRegistered = false;
let gameDataDisabled = false;
let standingsCollectionDisabled = false;
let dailyClaimsCollectionDisabled = false;
let ownerAnalyticsCollectionDisabled = false;
let coinIssuanceCollectionDisabled = false;
let platformDataTransportBackoffUntilMs = 0;

export function isGameDataDisabled(): boolean {
  if (localPlatformDataFetchInterceptor) return gameDataDisabled;
  return gameDataDisabled || hasPersistenceAdapterRegistered();
}

export function markGameDataDisabled(): void {
  gameDataDisabled = true;
}

export function isStandingsCollectionDisabled(): boolean {
  return isGameDataDisabled() || standingsCollectionDisabled;
}

export function isDailyClaimsCollectionDisabled(): boolean {
  return isGameDataDisabled() || dailyClaimsCollectionDisabled;
}

export function isOwnerAnalyticsCollectionDisabled(): boolean {
  return isGameDataDisabled() || ownerAnalyticsCollectionDisabled;
}

export function isCoinIssuanceCollectionDisabled(): boolean {
  return isGameDataDisabled() || coinIssuanceCollectionDisabled;
}

function handlePlatformSchemaError(err: unknown, disableCollection: () => void): void {
  if (err instanceof PlatformDataError) {
    if (err.code === "GAME_DATA_DISABLED") {
      gameDataDisabled = true;
      return;
    }
    if (
      !err.retryable &&
      err.status >= 400 &&
      err.status < 500 &&
      err.status !== 408 &&
      err.status !== 429
    ) {
      disableCollection();
    }
    return;
  }
  // Back off briefly on DNS / connection failures (e.g. outside RandSeed container) to avoid parallel timeouts
  if (err instanceof PlatformDataTransportError || err instanceof Error) {
    platformDataTransportBackoffUntilMs = Date.now() + 5000;
  }
}

let standingsSchemaInFlight: Promise<boolean> | null = null;
let dailyClaimsSchemaInFlight: Promise<boolean> | null = null;
let ownerAnalyticsSchemaInFlight: Promise<boolean> | null = null;
let coinIssuanceSchemaInFlight: Promise<boolean> | null = null;

export async function ensureBlackjackGameDataSchema(): Promise<boolean> {
  if (isStandingsCollectionDisabled()) return false;
  if (gameDataSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  if (standingsSchemaInFlight) return standingsSchemaInFlight;
  standingsSchemaInFlight = (async () => {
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
    } finally {
      standingsSchemaInFlight = null;
    }
  })();
  return standingsSchemaInFlight;
}

export async function ensureDailyClaimsGameDataSchema(): Promise<boolean> {
  if (isDailyClaimsCollectionDisabled()) return false;
  if (dailyClaimsSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  if (dailyClaimsSchemaInFlight) return dailyClaimsSchemaInFlight;
  dailyClaimsSchemaInFlight = (async () => {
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
    } finally {
      dailyClaimsSchemaInFlight = null;
    }
  })();
  return dailyClaimsSchemaInFlight;
}

export async function ensureOwnerAnalyticsSchema(): Promise<boolean> {
  if (isOwnerAnalyticsCollectionDisabled()) return false;
  if (ownerAnalyticsSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  if (ownerAnalyticsSchemaInFlight) return ownerAnalyticsSchemaInFlight;
  ownerAnalyticsSchemaInFlight = (async () => {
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
    } finally {
      ownerAnalyticsSchemaInFlight = null;
    }
  })();
  return ownerAnalyticsSchemaInFlight;
}

export async function ensureCoinIssuanceSchema(): Promise<boolean> {
  if (isCoinIssuanceCollectionDisabled()) return false;
  if (coinIssuanceSchemaRegistered) return true;
  if (Date.now() < platformDataTransportBackoffUntilMs) return false;
  if (coinIssuanceSchemaInFlight) return coinIssuanceSchemaInFlight;
  coinIssuanceSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        COIN_ISSUANCE_COLLECTION,
        COIN_ISSUANCE_SCHEMA
      );
      coinIssuanceSchemaRegistered = true;
      return true;
    } catch (err) {
      handlePlatformSchemaError(err, () => {
        coinIssuanceCollectionDisabled = true;
      });
      return false;
    } finally {
      coinIssuanceSchemaInFlight = null;
    }
  })();
  return coinIssuanceSchemaInFlight;
}

export async function readWithTimeout<T>(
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

const PLATFORM_PLAYERS_RETRY_INTERVAL_MS = 5000;
const PLATFORM_PLAYERS_FAILURE_BACKOFF_MS = 15000;

export function shouldRetryPlatformProfileSync(state: RoyalBlackjackRoomState): boolean {
  if (hasPersistenceAdapterRegistered()) {
    return false;
  }
  const now = Date.now();
  if (now < platformPlayersBackoffUntilMs) {
    return false;
  }
  if (now - lastPlatformPlayersSyncAttemptMs < PLATFORM_PLAYERS_RETRY_INTERVAL_MS) {
    return false;
  }
  const activePlayers = Array.isArray(state.players) ? state.players : [];
  for (const pid of activePlayers) {
    if (!pid || pid.startsWith("bot_")) continue;
    if (isDegradedServerPlayerName(state.playerNames?.[pid], pid)) {
      return true;
    }
  }
  return false;
}

export interface PlatformRosterProfileEntry {
  playerId?: string;
  displayName?: string;
  avatarUrl?: string;
  isGameCreator?: boolean;
}

export async function fetchPlatformPlayerRoster(
  timeoutMs = 1500
): Promise<PlatformRosterProfileEntry[] | null> {
  if (hasPersistenceAdapterRegistered()) {
    return null;
  }
  const now = Date.now();
  if (now < platformPlayersBackoffUntilMs) {
    return null;
  }
  lastPlatformPlayersSyncAttemptMs = now;
  try {
    const roster = await readWithTimeout(
      randseedPlatformClient.getPlayers(),
      Math.max(150, timeoutMs)
    );
    if (roster === PLATFORM_READ_TIMEOUT || !Array.isArray(roster)) {
      platformPlayersBackoffUntilMs = Date.now() + PLATFORM_PLAYERS_FAILURE_BACKOFF_MS;
      return null;
    }
    return roster as PlatformRosterProfileEntry[];
  } catch {
    platformPlayersBackoffUntilMs = Date.now() + PLATFORM_PLAYERS_FAILURE_BACKOFF_MS;
    return null;
  }
}

export function applyPlatformPlayerRosterToState(
  state: RoyalBlackjackRoomState,
  roster: readonly PlatformRosterProfileEntry[] | null
): boolean {
  if (!Array.isArray(roster) || roster.length === 0) {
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
        if (cleanName && shouldAcceptServerPlayerName(state.playerNames[pid], cleanName, pid)) {
          state.playerNames[pid] = cleanName;
          mutated = true;
        }
        const effectiveName = state.playerNames[pid];
        if (effectiveName && state.customTables) {
          for (const ct of Object.values(state.customTables)) {
            if (
              ct &&
              ct.houseId === pid &&
              shouldAcceptServerPlayerName(ct.houseName, effectiveName, pid)
            ) {
              ct.houseName = effectiveName;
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
}

/**
 * 通过后端 SDK 接口 randseedPlatformClient.getPlayers() 读取在线玩家的
 * displayName、avatarUrl 与 isGameCreator（isOwner），同步到权威状态中供全桌与前端展示。
 */
export async function syncPlatformPlayerProfilesIntoState(
  state: RoyalBlackjackRoomState,
  timeoutMs = 1500
): Promise<boolean> {
  const roster = await fetchPlatformPlayerRoster(timeoutMs);
  return applyPlatformPlayerRosterToState(state, roster);
}
