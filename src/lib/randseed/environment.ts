import {
  MAX_RUNTIME_FRAME_WIDTH,
  getRandseedGameId,
  getRandseedHostOrigin,
  type AgentPlayerTransition,
  type AgentPlayerView,
  type AgentPlayerViewUpdate,
  type ArchiveHistoryEntry,
  type ArchiveHistoryPage,
  type MatchReplayResult,
  type OwnerReportAverage,
  type OwnerReportDecimal,
  type OwnerReportDimensionValue,
  type OwnerReportEnvironment,
  type OwnerReportHealthStatus,
  type OwnerReportMetric,
  type OwnerReportPage,
  type OwnerReportPageRequest,
  type OwnerReportReleaseChannel,
  type OwnerReportRow,
  type RoomActionReceipt,
  type RoomConnectionStatus,
  type RoomErrorDiagnosticSummary,
  type RoomJoinDiagnosticError,
  type RoomMatch,
  type RoomPlayer,
  type RoomSnapshot,
  type RoomWarmReceipt,
  type RuntimeViewportDeclaration,
} from "@randseed/game-sdk";

export const RANDSEED_GAME_SDK_VERSION = "0.14.0";

export type RoomAgentProof = NonNullable<AgentPlayerTransition["proof"]>;

export type {
  AgentPlayerTransition,
  AgentPlayerView,
  AgentPlayerViewUpdate,
  ArchiveHistoryEntry,
  ArchiveHistoryPage,
  MatchReplayResult,
  OwnerReportAverage,
  OwnerReportDecimal,
  OwnerReportDimensionValue,
  OwnerReportEnvironment,
  OwnerReportHealthStatus,
  OwnerReportMetric,
  OwnerReportPage,
  OwnerReportPageRequest,
  OwnerReportReleaseChannel,
  OwnerReportRow,
  RoomActionReceipt,
  RoomConnectionStatus,
  RoomErrorDiagnosticSummary,
  RoomJoinDiagnosticError,
  RoomMatch,
  RoomPlayer,
  RoomSnapshot,
  RoomWarmReceipt,
  RuntimeViewportDeclaration,
};

export const DESIGN_VIEWPORT_WIDTH = MAX_RUNTIME_FRAME_WIDTH; // 1280
export const DESIGN_VIEWPORT_HEIGHT = 720;

export const DEFAULT_RUNTIME_VIEWPORT: RuntimeViewportDeclaration = {
  designWidth: DESIGN_VIEWPORT_WIDTH,
  designHeight: DESIGN_VIEWPORT_HEIGHT,
  resizeMode: "responsive",
};

export function formatOpaquePlayerId(playerId: string): string {
  const trimmed = (playerId || "").trim();
  if (!trimmed) return "Player";
  if (trimmed.startsWith("bot_")) return trimmed;
  if (trimmed.length <= 12 && !/^[0-9a-f-]{10,}$/i.test(trimmed)) {
    return trimmed;
  }
  return `Player #${trimmed.slice(-4).toUpperCase()}`;
}

export function safeGetRandseedGameId(): string {
  try {
    return getRandseedGameId() || "";
  } catch {
    return "";
  }
}

export function safeGetRandseedHostOrigin(): string {
  try {
    return getRandseedHostOrigin() || "";
  } catch {
    return "";
  }
}

export const RANDSEED_GAME_ID = safeGetRandseedGameId();
export const RANDSEED_HOST_ORIGIN = safeGetRandseedHostOrigin();
export const GAME_SLUG = "royal-blackjack";

export const LOCAL_PREVIEW_FALLBACK_GAME_ID = "royal-blackjack-preview";

export function isEmbeddedInIframe(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

export function getExplicitMetaHostOrigin(): string {
  if (typeof document === "undefined") return "";
  return (
    document
      .querySelector('meta[name="randseed-host-origin"]')
      ?.getAttribute("content")
      ?.trim() || ""
  );
}

function isRandseedDomainHostname(hostname: string): boolean {
  const lower = (hostname || "").trim().toLowerCase();
  return (
    lower === "randseed.org" ||
    lower.endsWith(".randseed.org") ||
    lower === "randseedplay.com" ||
    lower.endsWith(".randseedplay.com")
  );
}

/**
 * Resolves a genuine RandSeed Player Shell origin when embedded in RandSeed
 * (explicit env, <meta name="randseed-host-origin">, RandSeed referrer, or SDK host inference).
 * Returns "" inside unrelated iframes such as AI Studio preview (`aistudio.google.com`).
 */
export function resolveRandseedShellOrigin(): string {
  const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> }).env;
  const configured =
    typeof metaEnv?.VITE_RANDSEED_PLAYER_SHELL_ORIGIN === "string"
      ? metaEnv.VITE_RANDSEED_PLAYER_SHELL_ORIGIN.trim()
      : "";
  if (configured) return configured;

  const explicitMeta = getExplicitMetaHostOrigin();
  if (explicitMeta) return explicitMeta;

  if (typeof document !== "undefined" && document.referrer) {
    try {
      const parsed = new URL(document.referrer);
      if (parsed.origin && parsed.origin !== "null") {
        const refHost = parsed.hostname.toLowerCase();
        if (isRandseedDomainHostname(refHost)) {
          return parsed.origin;
        }
        const currentGameId = safeGetRandseedGameId();
        if (
          (refHost === "localhost" || refHost === "127.0.0.1") &&
          currentGameId &&
          currentGameId !== LOCAL_PREVIEW_FALLBACK_GAME_ID
        ) {
          return parsed.origin;
        }
      }
    } catch {
      // Ignore malformed referrer
    }
  }

  return safeGetRandseedHostOrigin();
}

/**
 * True when running on hosted RandSeed infrastructure (Prod / Sandbox / Dev Preview)
 * rather than the local Express / AI Studio preview server.
 */
export function isHostedRandseedPlatform(): boolean {
  if (resolveRandseedShellOrigin()) return true;
  if (typeof window !== "undefined") {
    const host = (window.location?.hostname || "").toLowerCase();
    if (isRandseedDomainHostname(host)) return true;
  }
  const currentGameId = safeGetRandseedGameId();
  return Boolean(currentGameId && currentGameId !== LOCAL_PREVIEW_FALLBACK_GAME_ID);
}
