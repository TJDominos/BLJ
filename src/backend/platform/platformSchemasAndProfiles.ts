import {
  PlatformClient,
  PlatformDataError,
  PlatformDataTransportError,
  type GameDataSchema,
} from "@randseed/server-sdk";
import { hasPersistenceAdapterRegistered } from "./platformLedgerStore";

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
  standingsTransportBackoffUntilMs = 0;
  dailyClaimsTransportBackoffUntilMs = 0;
  ownerAnalyticsTransportBackoffUntilMs = 0;
  coinIssuanceTransportBackoffUntilMs = 0;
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
    const signal = init?.signal ?? AbortSignal.timeout(4000);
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

let gameDataSchemaRegistered = false;
let dailyClaimsSchemaRegistered = false;
let ownerAnalyticsSchemaRegistered = false;
let coinIssuanceSchemaRegistered = false;
let gameDataDisabled = false;
let standingsCollectionDisabled = false;
let dailyClaimsCollectionDisabled = false;
let ownerAnalyticsCollectionDisabled = false;
let coinIssuanceCollectionDisabled = false;
let standingsTransportBackoffUntilMs = 0;
let dailyClaimsTransportBackoffUntilMs = 0;
let ownerAnalyticsTransportBackoffUntilMs = 0;
let coinIssuanceTransportBackoffUntilMs = 0;

const PERMANENT_GAME_DATA_DISABLE_CODES = new Set([
  "GAME_DATA_DISABLED",
  "GAME_DATA_SCOPE_UNAVAILABLE",
  "GAME_DATA_RETIRED",
]);

export function isGameDataDisabled(): boolean {
  if (localPlatformDataFetchInterceptor) return gameDataDisabled;
  return gameDataDisabled || hasPersistenceAdapterRegistered();
}

export function markGameDataDisabled(): void {
  gameDataDisabled = true;
}

export function markStandingsCollectionDisabled(): void {
  standingsCollectionDisabled = true;
}

export function markDailyClaimsCollectionDisabled(): void {
  dailyClaimsCollectionDisabled = true;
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

export function handlePlatformDataCollectionError(
  err: unknown,
  disableCollection: () => void,
  onTransportBackoff?: () => void
): void {
  if (err instanceof PlatformDataError) {
    if (PERMANENT_GAME_DATA_DISABLE_CODES.has(err.code)) {
      gameDataDisabled = true;
      return;
    }
    if (
      err.status === 501 ||
      (!err.retryable &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408 &&
        err.status !== 429)
    ) {
      disableCollection();
    }
    return;
  }
  if (err instanceof PlatformDataTransportError || err instanceof Error) {
    onTransportBackoff?.();
  }
}

let standingsSchemaInFlight: Promise<boolean> | null = null;
let dailyClaimsSchemaInFlight: Promise<boolean> | null = null;
let ownerAnalyticsSchemaInFlight: Promise<boolean> | null = null;
let coinIssuanceSchemaInFlight: Promise<boolean> | null = null;

export async function ensureBlackjackGameDataSchema(): Promise<boolean> {
  if (isStandingsCollectionDisabled()) return false;
  if (gameDataSchemaRegistered) return true;
  if (Date.now() < standingsTransportBackoffUntilMs) return false;
  if (standingsSchemaInFlight) return standingsSchemaInFlight;
  standingsSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        PLAYER_STANDINGS_COLLECTION,
        ROYAL_BLACKJACK_GAME_DATA_SCHEMA
      );
      gameDataSchemaRegistered = true;
      standingsTransportBackoffUntilMs = 0;
      return true;
    } catch (err) {
      handlePlatformDataCollectionError(
        err,
        () => {
          standingsCollectionDisabled = true;
        },
        () => {
          standingsTransportBackoffUntilMs = Date.now() + 800;
        }
      );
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
  if (Date.now() < dailyClaimsTransportBackoffUntilMs) return false;
  if (dailyClaimsSchemaInFlight) return dailyClaimsSchemaInFlight;
  dailyClaimsSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        PLAYER_DAILY_CLAIMS_COLLECTION,
        PLAYER_DAILY_CLAIMS_SCHEMA
      );
      dailyClaimsSchemaRegistered = true;
      dailyClaimsTransportBackoffUntilMs = 0;
      return true;
    } catch (err) {
      handlePlatformDataCollectionError(
        err,
        () => {
          dailyClaimsCollectionDisabled = true;
        },
        () => {
          dailyClaimsTransportBackoffUntilMs = Date.now() + 3000;
        }
      );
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
  if (Date.now() < ownerAnalyticsTransportBackoffUntilMs) return false;
  if (ownerAnalyticsSchemaInFlight) return ownerAnalyticsSchemaInFlight;
  ownerAnalyticsSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        OWNER_ANALYTICS_COLLECTION,
        OWNER_ANALYTICS_SCHEMA
      );
      ownerAnalyticsSchemaRegistered = true;
      ownerAnalyticsTransportBackoffUntilMs = 0;
      return true;
    } catch (err) {
      handlePlatformDataCollectionError(
        err,
        () => {
          ownerAnalyticsCollectionDisabled = true;
        },
        () => {
          ownerAnalyticsTransportBackoffUntilMs = Date.now() + 5000;
        }
      );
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
  if (Date.now() < coinIssuanceTransportBackoffUntilMs) return false;
  if (coinIssuanceSchemaInFlight) return coinIssuanceSchemaInFlight;
  coinIssuanceSchemaInFlight = (async () => {
    try {
      await randseedPlatformClient.data.registerSchema(
        COIN_ISSUANCE_COLLECTION,
        COIN_ISSUANCE_SCHEMA
      );
      coinIssuanceSchemaRegistered = true;
      coinIssuanceTransportBackoffUntilMs = 0;
      return true;
    } catch (err) {
      handlePlatformDataCollectionError(
        err,
        () => {
          coinIssuanceCollectionDisabled = true;
        },
        () => {
          coinIssuanceTransportBackoffUntilMs = Date.now() + 5000;
        }
      );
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

export {
  type PlatformRosterProfileEntry,
  applyPlatformPlayerRosterToState,
  fetchPlatformPlayerRoster,
  shouldRetryPlatformProfileSync,
  syncPlatformPlayerProfilesIntoState,
} from "./platformProfileSync";
