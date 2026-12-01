import {
  MAX_RUNTIME_FRAME_WIDTH,
  RuntimeClient,
  RuntimeClientError,
  isOwnerReportPage,
  RoomClient,
  RoomClientError,
  getRandseedGameId,
  getRandseedHostOrigin,
  peekRoomSnapshotState,
  readAgentPlayerView,
  classifyAgentPlayerViewUpdate,
  createAgentPlayerTransition,
  fetchMatchReplay,
  fetchPlayerMatchHistory,
  type AgentPlayerTransition,
  type AgentPlayerView,
  type AgentPlayerViewUpdate,
  type ArchiveHistoryEntry,
  type ArchiveHistoryPage,
  type JsonValue,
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
  type RoomJoinDiagnosticError,
  type RoomMatch,
  type RoomPlayer,
  type RoomSnapshot,
  type RoomWarmReceipt,
  type RuntimeViewportDeclaration,
} from "@randseed/game-sdk";
import { useUIStore } from "@/store/uiStore";
import { soundManager } from "@/lib/sounds";

export const RANDSEED_GAME_SDK_VERSION = "0.12.0";

export type RoomAgentProof = NonNullable<AgentPlayerTransition["proof"]>;

export type {
  AgentPlayerTransition,
  AgentPlayerView,
  AgentPlayerViewUpdate,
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
  RoomJoinDiagnosticError,
  RoomMatch,
  RoomPlayer,
  RoomSnapshot,
  RoomWarmReceipt,
  RuntimeViewportDeclaration,
  ArchiveHistoryEntry,
  ArchiveHistoryPage,
  MatchReplayResult,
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

function safeGetRandseedGameId(): string {
  try {
    return getRandseedGameId() || "";
  } catch {
    return "";
  }
}

function safeGetRandseedHostOrigin(): string {
  try {
    return getRandseedHostOrigin() || "";
  } catch {
    return "";
  }
}

export const RANDSEED_GAME_ID = safeGetRandseedGameId();
export const RANDSEED_HOST_ORIGIN = safeGetRandseedHostOrigin();
export const GAME_SLUG = "royal-blackjack";

let runtimeClientInstance: RuntimeClient | null = null;
let runtimeInitPromise: Promise<RuntimeClient | null> | null = null;
let roomClientInstance: RoomClient | null = null;
let roomConnectionStatus: RoomConnectionStatus = "idle";
let roomConnectionError: string | null = null;
let cachedRoomPlayers: RoomPlayer[] = [];
let cachedRoomAllocation: RoomMatch | undefined = undefined;
let latestRawSnapshot: RoomSnapshot | undefined = undefined;
let lastDeliveredSnapshotKey: string | null = null;
let lastSnapshotReceivedAtMs = 0;

const MAX_JOIN_DIAGNOSTIC_ERRORS = 20;
let recentJoinDiagnosticErrors: RoomJoinDiagnosticError[] = [];
let joinDiagnosticErrorListeners: Array<(error: RoomJoinDiagnosticError) => void> = [];

function recordJoinDiagnosticError(error: RoomJoinDiagnosticError): void {
  const sanitized: RoomJoinDiagnosticError = {
    joinAttemptId: String(error.joinAttemptId || ""),
    stage: error.stage,
    code: error.code,
    elapsedMs: Number.isFinite(error.elapsedMs) ? Math.max(0, Math.round(error.elapsedMs)) : 0,
  };
  recentJoinDiagnosticErrors = [...recentJoinDiagnosticErrors, sanitized].slice(
    -MAX_JOIN_DIAGNOSTIC_ERRORS
  );
  try {
    // Developer-only correlation log for Dev Preview Worker logs; never surfaced in player UI.
    console.warn("[room-join-diagnostic]", sanitized);
  } catch {
    // Ignore console sink errors
  }
  for (const listener of joinDiagnosticErrorListeners) {
    try {
      listener(sanitized);
    } catch {
      // Developer listener failures must not disrupt room lifecycle
    }
  }
}

/**
 * Returns recent sanitized Dev Preview join diagnostic errors (@randseed/game-sdk@0.12.0).
 * Developer troubleshooting only; never display raw diagnostics to players.
 */
export function getRandseedJoinDiagnosticErrors(): RoomJoinDiagnosticError[] {
  return recentJoinDiagnosticErrors.map((entry) => ({ ...entry }));
}

export function getLatestRandseedJoinDiagnosticError(): RoomJoinDiagnosticError | null {
  if (recentJoinDiagnosticErrors.length === 0) return null;
  return { ...recentJoinDiagnosticErrors[recentJoinDiagnosticErrors.length - 1] };
}

export function clearRandseedJoinDiagnosticErrors(): void {
  recentJoinDiagnosticErrors = [];
}

export function onRandseedJoinDiagnosticError(
  listener: (error: RoomJoinDiagnosticError) => void
): () => void {
  joinDiagnosticErrorListeners.push(listener);
  return () => {
    joinDiagnosticErrorListeners = joinDiagnosticErrorListeners.filter((l) => l !== listener);
  };
}

export type AgentPlayerViewStatus = "idle" | "ready" | "unavailable";
let latestAgentPlayerView: AgentPlayerView | null = null;
let latestAgentPlayerProof: RoomAgentProof | undefined = undefined;
let latestAgentPlayerViewStatus: AgentPlayerViewStatus = "idle";
let agentPlayerViewListeners: Array<
  (transition: AgentPlayerTransition | null, status: AgentPlayerViewStatus) => void
> = [];

function processSnapshotAgentPlayerView(
  snapshot: RoomSnapshot,
  allocation?: RoomMatch
): void {
  if (snapshot.agentPlayerViewStatus === "unavailable") {
    latestAgentPlayerViewStatus = "unavailable";
    for (const listener of agentPlayerViewListeners) {
      listener(null, latestAgentPlayerViewStatus);
    }
    return;
  }
  if (!snapshot.agentPlayer) return;
  const expectedPlayerId = allocation?.playerId;
  const expectedRoomId = allocation?.roomId;
  if (!expectedPlayerId || !expectedRoomId) return;

  try {
    const view = readAgentPlayerView(snapshot, expectedPlayerId, expectedRoomId);
    const update = classifyAgentPlayerViewUpdate(latestAgentPlayerView, view);
    const transition = createAgentPlayerTransition(
      snapshot,
      latestAgentPlayerView,
      expectedPlayerId,
      expectedRoomId,
      latestAgentPlayerProof
    );
    // Preserve monotonic cursor: never roll back on stale or duplicate frames.
    if (update.kind !== "stale" && update.kind !== "duplicate") {
      latestAgentPlayerView = view;
      latestAgentPlayerProof = transition.proof;
    }
    latestAgentPlayerViewStatus = "ready";
    for (const listener of agentPlayerViewListeners) {
      listener(transition, latestAgentPlayerViewStatus);
    }
  } catch {
    // Keep gameplay snapshots uninterrupted even if optional Agent projection fails validation.
    latestAgentPlayerViewStatus = "unavailable";
    for (const listener of agentPlayerViewListeners) {
      listener(null, latestAgentPlayerViewStatus);
    }
  }
}

export function getLatestRandseedAgentPlayerView(): AgentPlayerView | null {
  return latestAgentPlayerView;
}

export function getRandseedAgentPlayerViewStatus(): AgentPlayerViewStatus {
  return latestAgentPlayerViewStatus;
}

export function onRandseedAgentPlayerViewUpdate(
  listener: (transition: AgentPlayerTransition | null, status: AgentPlayerViewStatus) => void
): () => void {
  agentPlayerViewListeners.push(listener);
  return () => {
    agentPlayerViewListeners = agentPlayerViewListeners.filter((l) => l !== listener);
  };
}

let snapshotListener:
  | ((
      state: Record<string, unknown>,
      allocation?: RoomMatch,
      snapshot?: RoomSnapshot,
      players?: RoomPlayer[]
    ) => void)
  | null = null;

let playersChangedListener: ((players: RoomPlayer[]) => void) | null = null;
let statusListeners: Array<(status: RoomConnectionStatus, error: string | null) => void> = [];

function notifyRoomStatusChange(nextStatus: RoomConnectionStatus, errorMessage: string | null = null) {
  roomConnectionStatus = nextStatus;
  if (nextStatus === "connected" || nextStatus === "matching" || nextStatus === "connecting") {
    roomConnectionError = null;
  } else if (errorMessage !== null) {
    roomConnectionError = errorMessage;
  }
  for (const listener of statusListeners) {
    listener(roomConnectionStatus, roomConnectionError);
  }
}

export function onRandseedRoomStatusChange(
  listener: (status: RoomConnectionStatus, error: string | null) => void
): () => void {
  statusListeners.push(listener);
  listener(getRandseedRoomStatus(), roomConnectionError);
  return () => {
    statusListeners = statusListeners.filter((l) => l !== listener);
  };
}

function readSafeRoomPlayers(room: RoomClient | null, snapshot?: RoomSnapshot): RoomPlayer[] {
  if (room) {
    try {
      const list = room.getPlayers();
      if (Array.isArray(list)) {
        cachedRoomPlayers = list;
        return list;
      }
    } catch {
      // Room hosts that do not include a roster cause getPlayers() to throw CAPABILITY_UNAVAILABLE
    }
  }
  const snapPlayers = (snapshot ?? latestRawSnapshot)?.players;
  if (Array.isArray(snapPlayers)) {
    cachedRoomPlayers = snapPlayers;
    return snapPlayers;
  }
  return cachedRoomPlayers;
}


function formatRoomErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof RoomClientError) {
    switch (err.code) {
      case "GAME_ID_UNAVAILABLE":
        return "Platform Game ID is unavailable. Launch through RandSeed or configure VITE_RANDSEED_GAME_ID.";
      case "ROOM_SDK_UPGRADE_REQUIRED":
        return "Room SDK update required. Please refresh to load the latest version.";
      case "GAME_SCOPE_MISMATCH":
        return "Game scope mismatch with platform room allocation.";
      case "ROOM_SCOPE_CHANGED":
        return "Room scope changed during connection. Please reconnect.";
      case "ROOM_START_TIMEOUT":
        return "The online room did not finish starting in time.";
      case "ROOM_AUTH_REFRESH_TIMEOUT":
        return "Session renewal timed out. Please refresh to reconnect.";
      case "ROOM_TIMEOUT":
        return "The room request timed out — waiting for table state to sync before acting again.";
      case "ACTION_RECEIPT_TIMEOUT":
        return "Action confirmation timed out — outcome is still pending on the server. Please wait for table sync rather than resubmitting.";
      case "CAPABILITY_UNAVAILABLE":
        return "Online room capability is unavailable on this host.";
      case "INVALID_GAME_STATE":
        return "Received an invalid game state from the room host.";
      case "INVALID_ROOM_RESPONSE":
        return "Received an invalid room protocol response.";
      case "ROOM_CONFLICT":
        return "Table state just updated. Please review the latest state before acting.";
      case "SECURE_RANDOM_UNAVAILABLE":
        return "Browser secure random generator is unavailable.";
      default:
        if (err.message) return err.message;
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

interface IndeterminateActionRecord {
  actionId: string;
  intentKey: string;
  matchId: string;
  dispatchedTick: number;
  createdAtMs: number;
}

const INDETERMINATE_ACTION_GUARD_MS = 60_000;
const INDETERMINATE_TICK_ADVANCE_CLEAR_MS = 2_500;
const MAX_ROOM_CONFLICT_RETRIES = 4;
const indeterminateActionsByKey = new Map<string, IndeterminateActionRecord>();
const settledActionReceiptsById = new Map<
  string,
  { status: "applied" | "rejected"; code?: string; observedAtMs: number }
>();

function generateAuthoritativeActionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `act_${crypto.randomUUID().replace(/-/g, "")}`;
    }
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `act_${hex}`;
    }
  } catch {
    // Fallback below
  }
  return `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function getSnapshotStateRecord(snapshot?: RoomSnapshot): Record<string, unknown> | null {
  return snapshot?.state && typeof snapshot.state === "object" && !Array.isArray(snapshot.state)
    ? (snapshot.state as Record<string, unknown>)
    : null;
}

function getSnapshotTableObject(
  snapshot: RoomSnapshot | undefined,
  tableId: string
): Record<string, unknown> | null {
  const stateRec = getSnapshotStateRecord(snapshot);
  if (!stateRec) return null;
  if (!tableId || tableId === "table_1") {
    return stateRec;
  }
  const customTables = stateRec.customTables;
  if (customTables && typeof customTables === "object" && !Array.isArray(customTables)) {
    const sub = (customTables as Record<string, unknown>)[tableId];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      return sub as Record<string, unknown>;
    }
  }
  return null;
}

function getSeatHandSignature(seatObj: Record<string, unknown> | undefined): string {
  const handObj =
    seatObj?.hand && typeof seatObj.hand === "object" && !Array.isArray(seatObj.hand)
      ? (seatObj.hand as Record<string, unknown>)
      : undefined;
  if (!handObj) return "empty";
  const cards = Array.isArray(handObj.cards)
    ? (handObj.cards as Array<Record<string, unknown>>)
        .map((c) => `${String(c?.value ?? "")}${String(c?.suit ?? "")}`)
        .join(",")
    : "";
  const status = typeof handObj.status === "string" ? handObj.status : "";
  const insBet = typeof handObj.insuranceBet === "number" ? handObj.insuranceBet : 0;
  return `${cards}:${status}:${insBet}`;
}

function mapSettledSeatIndexIfCollapsed(
  beforeTable: Record<string, unknown> | null,
  afterTable: Record<string, unknown> | null,
  rawIndex: number
): number {
  if (
    !beforeTable ||
    !afterTable ||
    beforeTable.phase !== "settled" ||
    afterTable.phase !== "betting" ||
    !Array.isArray(beforeTable.seats)
  ) {
    return rawIndex;
  }
  const beforeSeats = beforeTable.seats as Array<Record<string, unknown>>;
  if (!beforeSeats.some((s) => s?.isSplitHand === true)) {
    return rawIndex;
  }
  const clamped = Math.max(0, Math.min(rawIndex, beforeSeats.length - 1));
  let mapped = 0;
  for (let i = 0; i < clamped; i++) {
    if (!beforeSeats[i]?.isSplitHand) {
      mapped++;
    }
  }
  return mapped;
}

function buildActionIntentKey(
  action: Record<string, JsonValue>,
  snapshot?: RoomSnapshot
): string {
  const matchId = snapshot?.matchId ?? "";
  const actionType = typeof action.action === "string" ? action.action : "unknown";
  const tableId = typeof action.tableId === "string" && action.tableId ? action.tableId : "table_1";

  let roundsPlayed = 0;
  let phase = "";
  let seatCardCount = 0;
  let seatHandSig = "empty";
  const tableObj = getSnapshotTableObject(snapshot, tableId);
  if (tableObj) {
    if (typeof tableObj.roundsPlayed === "number") roundsPlayed = tableObj.roundsPlayed;
    if (typeof tableObj.phase === "string") phase = tableObj.phase;
    const seatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (seatIdx >= 0 && Array.isArray(tableObj.seats)) {
      const seatObj = tableObj.seats[seatIdx] as Record<string, unknown> | undefined;
      seatHandSig = getSeatHandSignature(seatObj);
      const handObj = seatObj?.hand as Record<string, unknown> | undefined;
      if (Array.isArray(handObj?.cards)) seatCardCount = handObj.cards.length;
    }
  }

  switch (actionType) {
    case "place_bet":
    case "place_bets": {
      const seatsPart = Array.isArray(action.seatIndices)
        ? action.seatIndices.join(",")
        : String(action.seatIndex ?? "");
      return `${matchId}:${tableId}:r${roundsPlayed}:${phase}:${actionType}:${seatsPart}:${action.amount ?? ""}`;
    }
    case "hit":
    case "stand":
    case "double_down":
    case "split":
    case "buy_insurance":
      return `${matchId}:${tableId}:r${roundsPlayed}:${actionType}:s${action.seatIndex ?? ""}:c${seatCardCount}:${seatHandSig}`;
    case "buy_coins":
      return `${matchId}:buy_coins:${action.usdAmount ?? ""}`;
    case "claim_refill":
      return `${matchId}:claim_refill:${action.claimDay ?? ""}`;
    case "create_table":
      return `${matchId}:create_table:${action.tableId ?? ""}`;
    default:
      return `${matchId}:${tableId}:r${roundsPlayed}:${actionType}:${JSON.stringify(action)}`;
  }
}

function recordObservedActionReceiptsFromSnapshot(snapshot?: RoomSnapshot): void {
  if (!snapshot) return;
  const now = Date.now();
  const receipts = snapshot.actionReceipts;
  if (Array.isArray(receipts)) {
    for (const receipt of receipts) {
      if (!receipt || typeof receipt.actionId !== "string") continue;
      if (receipt.status === "applied" || receipt.status === "rejected") {
        settledActionReceiptsById.set(receipt.actionId, {
          status: receipt.status,
          ...(receipt.code ? { code: receipt.code } : {}),
          observedAtMs: now,
        });
      }
    }
  }

  // Also check server-side private recentActionOutcomes for late receipt confirmation
  const stateRec = getSnapshotStateRecord(snapshot);
  const selfRec =
    stateRec?.self && typeof stateRec.self === "object" && !Array.isArray(stateRec.self)
      ? (stateRec.self as Record<string, unknown>)
      : null;
  const privRec =
    selfRec?.privateState &&
    typeof selfRec.privateState === "object" &&
    !Array.isArray(selfRec.privateState)
      ? (selfRec.privateState as Record<string, unknown>)
      : null;
  if (Array.isArray(privRec?.recentActionOutcomes)) {
    for (const item of privRec.recentActionOutcomes) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as any).reqId === "string" &&
        ((item as any).status === "applied" || (item as any).status === "rejected")
      ) {
        settledActionReceiptsById.set((item as any).reqId, {
          status: (item as any).status,
          ...((item as any).code ? { code: String((item as any).code) } : {}),
          observedAtMs: now,
        });
      }
    }
  }

  for (const [key, pending] of Array.from(indeterminateActionsByKey.entries())) {
    const tickConfirmedPastDispatch =
      typeof snapshot.tick === "number" &&
      snapshot.tick >= pending.dispatchedTick + 2 &&
      now - pending.createdAtMs >= INDETERMINATE_TICK_ADVANCE_CLEAR_MS;
    if (
      pending.matchId !== snapshot.matchId ||
      settledActionReceiptsById.has(pending.actionId) ||
      tickConfirmedPastDispatch ||
      now - pending.createdAtMs > INDETERMINATE_ACTION_GUARD_MS
    ) {
      indeterminateActionsByKey.delete(key);
    }
  }

  // Keep settled cache bounded
  if (settledActionReceiptsById.size > 64) {
    const entries = Array.from(settledActionReceiptsById.entries()).sort(
      (a, b) => a[1].observedAtMs - b[1].observedAtMs
    );
    for (let i = 0; i < entries.length - 48; i++) {
      settledActionReceiptsById.delete(entries[i][0]);
    }
  }
}

function getSnapshotKey(snapshot: RoomSnapshot, players?: RoomPlayer[]): string {
  const rosterSig = Array.isArray(players)
    ? players
        .map(
          (p) =>
            `${p.playerId}:${p.displayName ?? ""}:${p.avatarUrl ?? ""}:${
              p.isGameCreator === true ? "1" : p.isGameCreator === false ? "0" : ""
            }`
        )
        .join(",")
    : "";
  const broadcastLen = Array.isArray(snapshot.broadcasts) ? snapshot.broadcasts.length : 0;
  const stateRec =
    snapshot.state && typeof snapshot.state === "object" && !Array.isArray(snapshot.state)
      ? (snapshot.state as Record<string, unknown>)
      : null;
  const viewRev = typeof stateRec?.viewRev === "number" ? stateRec.viewRev : 0;
  const receiptsLen = Array.isArray(snapshot.actionReceipts) ? snapshot.actionReceipts.length : 0;
  const allocPlayerId =
    cachedRoomAllocation?.playerId ?? roomClientInstance?.allocation?.playerId ?? "";
  return `${snapshot.scope.gameId}:${snapshot.matchId}:${snapshot.matchSeq}:${snapshot.tick}:${viewRev}:${receiptsLen}:${allocPlayerId}:${rosterSig}:${broadcastLen}`;
}

function extractSnapshotState(
  snapshot: RoomSnapshot
): Record<string, unknown> | null {
  const validated = peekRoomSnapshotState<Record<string, JsonValue>>(
    snapshot,
    (val: JsonValue): val is Record<string, JsonValue> =>
      Boolean(val && typeof val === "object" && !Array.isArray(val))
  );
  return validated as Record<string, unknown>;
}

export function getRandseedOnlinePlayers(): RoomPlayer[] {
  return readSafeRoomPlayers(roomClientInstance);
}

/**
 * Read the current player's trusted public profile & owner display hint
 * (`displayName`, `avatarUrl`, `isGameCreator`) from @randseed/game-sdk@0.12.0 RoomClient.getPlayers().
 */
export function getRandseedCurrentPlayerProfile(playerIdOverride?: string): RoomPlayer | null {
  const targetId =
    playerIdOverride ||
    cachedRoomAllocation?.playerId ||
    roomClientInstance?.allocation?.playerId ||
    "";
  if (!targetId) return null;
  const players = readSafeRoomPlayers(roomClientInstance);
  return players.find((p) => p.playerId === targetId) || null;
}

const RUNTIME_CLIENT_TIMEOUT_MS = 10_000;
const INITIAL_RUNTIME_READY_WAIT_MS = 2500;

function isEmbeddedInIframe(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

function getExplicitMetaHostOrigin(): string {
  if (typeof document === "undefined") return "";
  return (
    document
      .querySelector('meta[name="randseed-host-origin"]')
      ?.getAttribute("content")
      ?.trim() || ""
  );
}

const LOCAL_PREVIEW_FALLBACK_GAME_ID = "royal-blackjack-preview";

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

/**
 * Initialize RandSeed RuntimeClient (@randseed/game-sdk@0.12.0) for responsive shell viewport,
 * room session refresh, authenticated owner reports, fullscreen & audio mute bridging.
 */
export async function initRandseedRuntime(): Promise<RuntimeClient | null> {
  if (typeof window === "undefined") return null;
  if (runtimeClientInstance) return runtimeClientInstance;
  if (runtimeInitPromise) return runtimeInitPromise;

  const explicitMetaHostOrigin = getExplicitMetaHostOrigin();
  const shellOrigin = resolveRandseedShellOrigin();

  // Skip postMessage handshake when not embedded inside a RandSeed Player Shell
  if (!shellOrigin || (!isEmbeddedInIframe() && !explicitMetaHostOrigin)) {
    return null;
  }

  runtimeInitPromise = (async () => {
    let client: RuntimeClient | null = null;
    try {
      // Only pass hostOrigin when explicitly declared via <meta name="randseed-host-origin">.
      // Otherwise let RuntimeClient use its built-in referrerOrigin() -> getRandseedHostOrigin()
      // precedence so preview/staging/sandbox Player Shell origins match event.origin cleanly.
      client = new RuntimeClient({
        ...(explicitMetaHostOrigin ? { hostOrigin: explicitMetaHostOrigin } : {}),
        viewport: DEFAULT_RUNTIME_VIEWPORT,
        readinessMode: "game",
        // Governs both initial handshake and runtime requests such as room.refreshSession.
        // Keep generous (>= 10s) so auth cookie renewal is never aborted with RANDSEED_RUNTIME_CANCEL.
        timeoutMs: RUNTIME_CLIENT_TIMEOUT_MS,
      });

      client.onStateChanged((nextState) => {
        const muted = !!nextState?.sound?.muted;
        useUIStore.getState().setIsMuted(muted);
        soundManager.setMuted(muted);
      });

      const initialState = await client.connect();
      // Only expose runtimeClientInstance AFTER connect() resolves so callers (such as
      // room.refreshSession) never invoke methods on an unconnected client.
      runtimeClientInstance = client;

      if (initialState?.sound) {
        const muted = !!initialState.sound.muted;
        useUIStore.getState().setIsMuted(muted);
        soundManager.setMuted(muted);
      }

      client.markReady();
      return client;
    } catch {
      // Running outside of the Randseed Player Shell or host did not respond
      if (client) {
        try {
          client.disconnect();
        } catch {
          // Ignore cleanup errors
        }
      }
      if (runtimeClientInstance === client) {
        runtimeClientInstance = null;
      }
      return null;
    } finally {
      runtimeInitPromise = null;
    }
  })();

  return runtimeInitPromise;
}

/**
 * Wait briefly for an embedded RandSeed Player Shell RuntimeClient handshake before starting
 * the first RoomClient.connect() call, without aborting the handshake if it takes longer.
 */
async function waitForRuntimeHandshakeBeforeMatch(maxWaitMs = INITIAL_RUNTIME_READY_WAIT_MS): Promise<void> {
  if (typeof window === "undefined") return;
  if (runtimeClientInstance) return;
  const explicitMetaHostOrigin = getExplicitMetaHostOrigin();
  const shellOrigin = resolveRandseedShellOrigin();
  if (!shellOrigin || (!isEmbeddedInIframe() && !explicitMetaHostOrigin)) {
    return;
  }

  const initTask = initRandseedRuntime();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      initTask.then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function requestRandseedFullscreen(): Promise<boolean> {
  const client = runtimeClientInstance ?? (await initRandseedRuntime());
  if (!client) return false;
  const caps = client.getCapabilities();
  if (caps.length > 0 && !caps.includes("display.requestFullscreen")) {
    return false;
  }
  try {
    return await client.display.requestFullscreen();
  } catch {
    return false;
  }
}

export function isRandseedRoomConnected(): boolean {
  return Boolean(roomClientInstance && roomClientInstance.status === "connected");
}

export function getRandseedRoomStatus(): RoomConnectionStatus {
  return roomClientInstance?.status ?? roomConnectionStatus;
}

export function getRandseedRoomError(): string | null {
  return roomConnectionError;
}

export function getRandseedRoomAllocation(): RoomMatch | undefined {
  if (roomClientInstance?.allocation) {
    cachedRoomAllocation = roomClientInstance.allocation;
  }
  return cachedRoomAllocation;
}

export function getRandseedRoomSnapshot(): RoomSnapshot | undefined {
  return latestRawSnapshot ?? roomClientInstance?.snapshot;
}

export function disconnectRandseedRoom(): void {
  if (roomClientInstance) {
    roomClientInstance.disconnect();
    cachedRoomAllocation = undefined;
    latestRawSnapshot = undefined;
    cachedRoomPlayers = [];
    lastDeliveredSnapshotKey = null;
    lastSnapshotReceivedAtMs = 0;
    latestAgentPlayerView = null;
    latestAgentPlayerProof = undefined;
    latestAgentPlayerViewStatus = "idle";
    indeterminateActionsByKey.clear();
    settledActionReceiptsById.clear();
  }
}

let matchInFlightPromise: Promise<{
  allocation?: RoomMatch;
  snapshot?: RoomSnapshot;
  players?: RoomPlayer[];
} | null> | null = null;

function ensureRoomClientInstance(): RoomClient | null {
  if (typeof window === "undefined") return null;
  if (roomClientInstance) return roomClientInstance;

  lastDeliveredSnapshotKey = null;
  const baseUrl = new URL("./", window.location.href).href;
  roomClientInstance = new RoomClient({
    baseUrl,
    cloneSnapshots: false,
    // @randseed/game-sdk@0.12.0: explicitly opt into Dev Preview join probes & correlation headers
    // (X-RandSeed-Join-Attempt / ?joinAttemptId=...). Production & Sandbox automatically ignore this.
    onJoinDiagnosticError: (diagnosticError) => {
      recordJoinDiagnosticError(diagnosticError);
    },
    refreshSession: async () => {
      // Wait for an in-flight RuntimeClient handshake (or start one if embedded) before
      // requesting room.refreshSession so first-join 401s can renew the session cookie cleanly.
      const client = runtimeClientInstance ?? (await initRandseedRuntime());
      if (!client) return false;
      const caps = client.getCapabilities();
      if (caps.length > 0 && !caps.includes("room.refreshSession")) {
        return false;
      }
      try {
        const res = await client.refreshRoomSession();
        return Boolean(res?.renewed);
      } catch {
        return false;
      }
    },
    onStatusChange: (nextStatus) => {
      notifyRoomStatusChange(nextStatus);
    },
    onError: (err) => {
      const currentStatus = roomClientInstance?.status;
      const isReconnecting =
        (err instanceof RoomClientError && err.code === "RECONNECTING") ||
        currentStatus === "reconnecting";
      notifyRoomStatusChange(
        isReconnecting ? "reconnecting" : "error",
        formatRoomErrorMessage(err, "Failed to connect to the online room.")
      );
    },
    onAgentPlayerViewUnavailable: () => {
      // Optional Agent projection unavailable; never fall back to raw gameplay state for Agent APIs,
      // while keeping live gameplay snapshots completely uninterrupted.
      latestAgentPlayerViewStatus = "unavailable";
      for (const listener of agentPlayerViewListeners) {
        listener(null, latestAgentPlayerViewStatus);
      }
    },
    onPlayersChanged: (players) => {
      if (roomClientInstance?.allocation) {
        cachedRoomAllocation = roomClientInstance.allocation;
      }
      if (Array.isArray(players)) {
        cachedRoomPlayers = players;
        if (playersChangedListener) {
          playersChangedListener(players);
        }
      }
    },
    onSnapshot: (snapshot) => {
      try {
        latestRawSnapshot = snapshot;
        lastSnapshotReceivedAtMs = Date.now();
        if (roomClientInstance?.allocation) {
          cachedRoomAllocation = roomClientInstance.allocation;
        }
        recordObservedActionReceiptsFromSnapshot(snapshot);
        processSnapshotAgentPlayerView(snapshot, cachedRoomAllocation);
        const players = readSafeRoomPlayers(roomClientInstance, snapshot);
        const nextState = extractSnapshotState(snapshot);
        if (nextState && snapshotListener) {
          lastDeliveredSnapshotKey = getSnapshotKey(snapshot, players);
          snapshotListener(nextState, cachedRoomAllocation, snapshot, players);
        } else if (playersChangedListener && Array.isArray(players)) {
          playersChangedListener(players);
        }
      } catch {
        // Ignore malformed snapshot frame
      }
    },
  });

  return roomClientInstance;
}

/**
 * Connect to the full-stack RandSeed Room backend via RoomClient (@randseed/game-sdk@0.12.0).
 */
export async function matchRandseedRoom(
  onSnapshotUpdate?: (
    state: Record<string, unknown>,
    allocation?: RoomMatch,
    snapshot?: RoomSnapshot,
    players?: RoomPlayer[]
  ) => void,
  onPlayersUpdate?: (players: RoomPlayer[]) => void
): Promise<{
  allocation?: RoomMatch;
  snapshot?: RoomSnapshot;
  players?: RoomPlayer[];
} | null> {
  if (typeof window === "undefined") return null;

  if (onSnapshotUpdate) {
    snapshotListener = onSnapshotUpdate;
  }
  if (onPlayersUpdate) {
    playersChangedListener = onPlayersUpdate;
  }

  if (matchInFlightPromise) {
    return matchInFlightPromise;
  }

  const runConnect = async (): Promise<{
    allocation?: RoomMatch;
    snapshot?: RoomSnapshot;
    players?: RoomPlayer[];
  } | null> => {
    try {
      // Allow Player Shell RuntimeClient handshake to complete before POST api/match so
      // room.refreshSession is ready immediately if the initial request requires auth renewal.
      await waitForRuntimeHandshakeBeforeMatch();

      const client = ensureRoomClientInstance();
      if (!client) return null;

      // Clear any stale room/player selection after a previous terminal error or closed state
      // so a refreshed user identity never collides with ROOM_SCOPE_CHANGED.
      if (client.status === "error" || client.status === "closed") {
        client.disconnect();
      }

      let snapshot: RoomSnapshot;
      try {
        snapshot = await client.connect();
      } catch (firstErr: unknown) {
        if (firstErr instanceof RoomClientError && firstErr.code === "ROOM_SCOPE_CHANGED") {
          client.disconnect();
          cachedRoomAllocation = undefined;
          latestRawSnapshot = undefined;
          lastDeliveredSnapshotKey = null;
          snapshot = await client.connect();
        } else {
          throw firstErr;
        }
      }

      latestRawSnapshot = snapshot;
      lastSnapshotReceivedAtMs = Date.now();
      cachedRoomAllocation = roomClientInstance?.allocation;
      recordObservedActionReceiptsFromSnapshot(snapshot);
      processSnapshotAgentPlayerView(snapshot, cachedRoomAllocation);
      notifyRoomStatusChange("connected", null);
      const players = readSafeRoomPlayers(roomClientInstance, snapshot);
      const snapKey = getSnapshotKey(snapshot, players);
      if (snapKey !== lastDeliveredSnapshotKey) {
        const nextState = extractSnapshotState(snapshot);
        if (nextState && snapshotListener) {
          lastDeliveredSnapshotKey = snapKey;
          snapshotListener(
            nextState,
            cachedRoomAllocation,
            snapshot,
            players
          );
        }
      } else if (playersChangedListener && Array.isArray(players)) {
        playersChangedListener(players);
      }
      return {
        allocation: cachedRoomAllocation,
        snapshot,
        players,
      };
    } catch (err: unknown) {
      const currentStatus = roomClientInstance?.status;
      const isReconnecting =
        (err instanceof RoomClientError && err.code === "RECONNECTING") ||
        currentStatus === "reconnecting";
      notifyRoomStatusChange(
        isReconnecting
          ? "reconnecting"
          : currentStatus === "closed"
          ? "closed"
          : "error",
        formatRoomErrorMessage(err, "Unable to connect to the online room.")
      );
      return null;
    } finally {
      matchInFlightPromise = null;
    }
  };

  matchInFlightPromise = runConnect();
  return matchInFlightPromise;
}

function isSnapshotGameOver(snapshot?: RoomSnapshot): boolean {
  const res = snapshot?.gameResult;
  return Boolean(
    res &&
      typeof res === "object" &&
      !Array.isArray(res) &&
      (res as Record<string, JsonValue>).over === true
  );
}

function formatActionRejectionCode(code?: string): string {
  switch (code) {
    case "ROOM_TABLE_LIMIT_REACHED":
      return "This room has reached the maximum number of active custom tables (15).";
    case "HOST_TABLE_LIMIT_REACHED":
      return "You already have 3 active custom tables open. Close an existing table first.";
    case "INVALID_TABLE_CODE":
      return "Incorrect 4-digit Table Code.";
    case "TABLE_NOT_FOUND":
      return "The requested table was not found or has already closed.";
    case "TABLE_UNAVAILABLE":
      return "This table is currently paused or closed.";
    case "UNAUTHORIZED":
      return "Only the table host can perform this action.";
    case "INSUFFICIENT_FUNDS":
      return "Insufficient Game Coins for this action.";
    case "INSUFFICIENT_LIQUIDITY":
      return "Amount exceeds available table liquidity.";
    case "HOUSE_INSUFFICIENT_LIQUIDITY":
      return "Host bankroll cannot cover this wager. Ask the host to add liquidity or lower your bet.";
    case "INVALID_LIQUIDITY":
      return "Host bankroll must meet the minimum requirement (Min Bet × 10 × Max Seats).";
    case "INVALID_BUY_IN":
      return "Buy-in amount must be at least the table minimum bet and within your wallet balance.";
    case "INVALID_AMOUNT":
      return "Please enter a valid positive amount.";
    case "SEAT_TAKEN":
      return "That seat has already been taken by another player.";
    case "ALREADY_SEATED":
      return "You already occupy a seat at this table (limit: 1 seat per player).";
    case "AGENT_SEAT_LIMIT_REACHED":
      return "Your Agent already occupies a seat at this table (limit: 1 seat per Agent).";
    case "NOT_SEATED":
      return "You are not currently seated at this table.";
    case "TOURNAMENT_LOCKED":
      return "Tournament seats are locked until the tournament concludes.";
    case "NO_READY_PLAYERS":
      return "Not enough ready seats to start the hand yet.";
    case "NOT_YOUR_TURN":
      return "Please wait for your turn to act.";
    case "INVALID_PHASE":
      return "This action is not available during the current table phase.";
    case "CANNOT_DOUBLE":
      return "Double Down is only available on your initial two cards.";
    case "CANNOT_SPLIT":
      return "Split is only available on matching initial two-card pairs (up to 4 hands).";
    case "CANNOT_INSURE":
      return "Insurance is not available on this hand.";
    case "DAILY_CLAIM_ALREADY_USED":
      return "Today's free 1,000 Coins have already been claimed.";
    case "INVALID_COIN_PACK":
      return "Please select a valid Coins pack ($1, $5, $10, or $50).";
    case "REFILL_NOT_ELIGIBLE":
      return "Today's free 1,000 Coins have already been claimed.";
    case "WALLET_SYNC_PENDING":
      return "Syncing your wallet balance from the server. Please wait a moment.";
    case "ACTION_UNRESOLVED":
    case "ACTION_OUTCOME_PENDING":
      return "Action outcome is still being confirmed by the server. Please wait for the table state to sync before acting again.";
    default:
      return code
        ? `Action rejected by room server (${code}).`
        : "Action was rejected by the room server.";
  }
}

let confirmedActionChain: Promise<unknown> = Promise.resolve();

async function waitForRandseedRoomConnected(maxWaitMs = 15000): Promise<boolean> {
  const getStatus = (): RoomConnectionStatus | undefined => roomClientInstance?.status;
  if (getStatus() === "connected") return true;

  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const status = getStatus();
    if (status === "connected") return true;
    if (status === "error" || status === "closed") {
      return false;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  return getStatus() === "connected";
}

async function waitForMatchRolloverIfOver(maxWaitMs = 3000): Promise<boolean> {
  if (!roomClientInstance) return false;
  const curSnap = latestRawSnapshot ?? roomClientInstance.snapshot;
  if (!isSnapshotGameOver(curSnap)) {
    return roomClientInstance.status === "connected";
  }

  await roomClientInstance.readyForNextMatch().catch(() => {});
  const waitStart = Date.now();
  while (Date.now() - waitStart < maxWaitMs) {
    if (!roomClientInstance || roomClientInstance.status !== "connected") {
      return false;
    }
    if (!isSnapshotGameOver(latestRawSnapshot ?? roomClientInstance.snapshot)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isSnapshotGameOver(latestRawSnapshot ?? roomClientInstance?.snapshot);
}

function isIndeterminateActionError(err: unknown): boolean {
  if (err instanceof RoomClientError) {
    return (
      err.code === "ACTION_RECEIPT_TIMEOUT" ||
      err.code === "ROOM_TIMEOUT" ||
      err.code === "ROOM_NETWORK_ERROR"
    );
  }
  return false;
}

function isPreCommitRoomConflictError(err: unknown): boolean {
  return (
    err instanceof RoomClientError &&
    (err.code === "ROOM_CONFLICT" || err.status === 409)
  );
}

function syncLatestClientSnapshotToListeners(): RoomSnapshot | undefined {
  const snap = roomClientInstance?.snapshot ?? latestRawSnapshot;
  if (!snap) return undefined;
  latestRawSnapshot = snap;
  if (roomClientInstance?.allocation) {
    cachedRoomAllocation = roomClientInstance.allocation;
  }
  recordObservedActionReceiptsFromSnapshot(snap);
  const players = readSafeRoomPlayers(roomClientInstance, snap);
  const snapKey = getSnapshotKey(snap, players);
  if (snapKey !== lastDeliveredSnapshotKey) {
    const nextState = extractSnapshotState(snap);
    if (nextState && snapshotListener) {
      lastDeliveredSnapshotKey = snapKey;
      snapshotListener(nextState, cachedRoomAllocation, snap, players);
    }
  }
  return snap;
}

type PostConflictDisposition =
  | { kind: "already_satisfied" }
  | { kind: "retry"; nextAction: Record<string, JsonValue> }
  | { kind: "abort" };

/**
 * Evaluates whether a player action rejected pre-commit with HTTP 409 (ROOM_CONFLICT)
 * is still 100% valid against the refreshed authoritative snapshot (`afterSnap`) that
 * `RoomClient.sendAction` just pulled via `this.refresh()`.
 *
 * Background ticks (`canFastPathIdle`) advance `room.tick` without mutating the player's
 * hand or betting step; re-validating the exact decision preconditions prevents spurious
 * "Table state just updated" modals on Deal and silent stalls on Hit while never replaying
 * an action whose turn/phase/cards genuinely changed.
 */
function evaluatePostConflictActionDisposition(
  action: Record<string, JsonValue>,
  beforeSnap: RoomSnapshot | undefined,
  afterSnap: RoomSnapshot | undefined,
  selfPlayerId: string
): PostConflictDisposition {
  if (!afterSnap || isSnapshotGameOver(afterSnap)) {
    return { kind: "abort" };
  }

  const actionType = typeof action.action === "string" ? action.action : "";
  const tableId = typeof action.tableId === "string" && action.tableId ? action.tableId : "table_1";

  // Account / lobby / host administration actions do not depend on transient card state
  if (
    actionType === "create_table" ||
    actionType === "verify_table_code" ||
    actionType === "update_table_settings" ||
    actionType === "deposit_liquidity" ||
    actionType === "withdraw_liquidity" ||
    actionType === "pause_table" ||
    actionType === "resume_table" ||
    actionType === "close_table" ||
    actionType === "claim_refill" ||
    actionType === "buy_coins" ||
    actionType === "sync_profile" ||
    actionType === "refresh_owner_report" ||
    actionType === "record_visit"
  ) {
    return { kind: "retry", nextAction: action };
  }

  if (beforeSnap && afterSnap.matchId !== beforeSnap.matchId) {
    return { kind: "abort" };
  }

  const beforeTable = getSnapshotTableObject(beforeSnap, tableId);
  const afterTable = getSnapshotTableObject(afterSnap, tableId);
  if (!afterTable) {
    return { kind: "abort" };
  }

  const afterTableStatus = typeof afterTable.status === "string" ? afterTable.status : "open";
  if (afterTableStatus === "closed" || afterTableStatus === "paused") {
    return { kind: "abort" };
  }

  const beforeRounds =
    typeof beforeTable?.roundsPlayed === "number" ? beforeTable.roundsPlayed : undefined;
  const afterRounds =
    typeof afterTable.roundsPlayed === "number" ? afterTable.roundsPlayed : undefined;
  const afterPhase = typeof afterTable.phase === "string" ? afterTable.phase : "";
  const afterSeats = Array.isArray(afterTable.seats)
    ? (afterTable.seats as Array<Record<string, unknown>>)
    : [];
  const afterMaxSeats =
    typeof afterTable.maxSeats === "number" && afterTable.maxSeats > 0
      ? afterTable.maxSeats
      : afterSeats.length || 7;

  if (
    actionType === "hit" ||
    actionType === "stand" ||
    actionType === "double_down" ||
    actionType === "split" ||
    actionType === "buy_insurance"
  ) {
    const seatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (seatIdx < 0 || afterPhase !== "playing") {
      return { kind: "abort" };
    }
    if (beforeRounds !== undefined && afterRounds !== beforeRounds) {
      return { kind: "abort" };
    }
    if (afterTable.currentTurnSeatIndex !== seatIdx) {
      return { kind: "abort" };
    }
    const beforeSeats = Array.isArray(beforeTable?.seats)
      ? (beforeTable!.seats as Array<Record<string, unknown>>)
      : null;
    if (beforeSeats && beforeSeats.length !== afterSeats.length) {
      return { kind: "abort" };
    }
    const afterSeat = afterSeats[seatIdx];
    if (!afterSeat) {
      return { kind: "abort" };
    }
    if (selfPlayerId && afterSeat.playerId !== selfPlayerId) {
      return { kind: "abort" };
    }
    const afterHand =
      afterSeat.hand && typeof afterSeat.hand === "object" && !Array.isArray(afterSeat.hand)
        ? (afterSeat.hand as Record<string, unknown>)
        : null;
    if (!afterHand || afterHand.status !== "playing") {
      return { kind: "abort" };
    }
    if (beforeSeats) {
      const beforeSig = getSeatHandSignature(beforeSeats[seatIdx]);
      const afterSig = getSeatHandSignature(afterSeat);
      if (beforeSig !== afterSig) {
        return { kind: "abort" };
      }
    }
    return { kind: "retry", nextAction: action };
  }

  if (actionType === "place_bet" || actionType === "place_bets") {
    const rawIndices: number[] = Array.isArray(action.seatIndices)
      ? action.seatIndices
          .map((v) => Number(v))
          .filter((v) => Number.isSafeInteger(v) && v >= 0)
      : typeof action.seatIndex === "number" && Number.isSafeInteger(action.seatIndex)
      ? [action.seatIndex]
      : [];
    if (rawIndices.length === 0) {
      return { kind: "abort" };
    }

    const mappedIndices = rawIndices.map((idx) =>
      mapSettledSeatIndexIfCollapsed(beforeTable, afterTable, idx)
    );

    if (
      afterPhase === "playing" &&
      (beforeRounds === undefined || afterRounds === beforeRounds) &&
      selfPlayerId &&
      afterSeats.some((s) => s?.playerId === selfPlayerId && Boolean(s?.hand))
    ) {
      return { kind: "already_satisfied" };
    }

    if (afterPhase !== "betting" && afterPhase !== "settled") {
      return { kind: "abort" };
    }
    if (beforeRounds !== undefined && afterRounds !== beforeRounds) {
      return { kind: "abort" };
    }

    let allAlreadyReadyWithSameBet = selfPlayerId.length > 0;
    const requestedAmt = Number(action.amount) || 0;
    for (const sIdx of mappedIndices) {
      if (afterSeats.length === 0) {
        if (sIdx < 0 || sIdx >= afterMaxSeats) {
          return { kind: "abort" };
        }
        allAlreadyReadyWithSameBet = false;
        continue;
      }
      const seat = afterSeats[sIdx];
      if (!seat) {
        return { kind: "abort" };
      }
      const ownerId = typeof seat.playerId === "string" ? seat.playerId : "";
      if (ownerId && selfPlayerId && ownerId !== selfPlayerId) {
        return { kind: "abort" };
      }
      const handObj =
        seat.hand && typeof seat.hand === "object" && !Array.isArray(seat.hand)
          ? (seat.hand as Record<string, unknown>)
          : null;
      const isReadySame =
        ownerId === selfPlayerId &&
        seat.isReady === true &&
        typeof handObj?.bet === "number" &&
        handObj.bet === requestedAmt;
      if (!isReadySame) {
        allAlreadyReadyWithSameBet = false;
      }
    }

    if (allAlreadyReadyWithSameBet) {
      return { kind: "already_satisfied" };
    }

    const indicesChanged =
      mappedIndices.length === rawIndices.length &&
      mappedIndices.some((v, idx) => v !== rawIndices[idx]);
    const nextAction: Record<string, JsonValue> = indicesChanged
      ? actionType === "place_bets"
        ? { ...action, seatIndices: mappedIndices }
        : {
            ...action,
            seatIndex: mappedIndices[0],
            ...(Array.isArray(action.seatIndices) ? { seatIndices: mappedIndices } : {}),
          }
      : action;
    return { kind: "retry", nextAction };
  }

  if (actionType === "start_game") {
    if (afterPhase === "playing") {
      return { kind: "already_satisfied" };
    }
    if (
      (afterPhase === "betting" || afterPhase === "settled") &&
      (beforeRounds === undefined || afterRounds === beforeRounds)
    ) {
      return { kind: "retry", nextAction: action };
    }
    return { kind: "abort" };
  }

  if (actionType === "ready_next") {
    if (afterPhase === "betting" || afterPhase === "playing") {
      return { kind: "already_satisfied" };
    }
    if (afterPhase === "settled") {
      return { kind: "retry", nextAction: action };
    }
    return { kind: "abort" };
  }

  if (actionType === "join_seat") {
    const rawSeatIdx = typeof action.seatIndex === "number" ? action.seatIndex : -1;
    if (rawSeatIdx < 0) return { kind: "abort" };
    const mappedSeatIdx = mapSettledSeatIndexIfCollapsed(beforeTable, afterTable, rawSeatIdx);
    if (afterPhase !== "betting" && afterPhase !== "settled") {
      return { kind: "abort" };
    }
    if (afterSeats.length === 0) {
      if (mappedSeatIdx >= 0 && mappedSeatIdx < afterMaxSeats) {
        return {
          kind: "retry",
          nextAction:
            mappedSeatIdx !== rawSeatIdx ? { ...action, seatIndex: mappedSeatIdx } : action,
        };
      }
      return { kind: "abort" };
    }
    const seat = afterSeats[mappedSeatIdx];
    if (!seat) return { kind: "abort" };
    if (selfPlayerId && seat.playerId === selfPlayerId) {
      return { kind: "already_satisfied" };
    }
    if (!seat.playerId) {
      return {
        kind: "retry",
        nextAction:
          mappedSeatIdx !== rawSeatIdx ? { ...action, seatIndex: mappedSeatIdx } : action,
      };
    }
    return { kind: "abort" };
  }

  if (
    actionType === "leave_seat" ||
    actionType === "table_buy_in" ||
    actionType === "unlock_table_balance"
  ) {
    if (afterPhase === "betting" || afterPhase === "settled") {
      return { kind: "retry", nextAction: action };
    }
    return { kind: "abort" };
  }

  return { kind: "abort" };
}

async function executeConfirmedRoomAction(
  initialAction: Record<string, JsonValue>
): Promise<{ ok: boolean; code?: string; error?: string; indeterminate?: boolean }> {
  const connected = await waitForRandseedRoomConnected(15000);
  if (!connected || !roomClientInstance) {
    const status = roomClientInstance?.status ?? roomConnectionStatus;
    return {
      ok: false,
      code: status === "reconnecting" ? "RECONNECTING" : "NOT_CONNECTED",
      error:
        status === "reconnecting"
          ? "Reconnecting to the online room. Please wait a moment."
          : getRandseedRoomError() ||
            "Online room is still starting up. Please wait a moment.",
    };
  }

  const ready = await waitForMatchRolloverIfOver(3000);
  if (!ready || !roomClientInstance) {
    return {
      ok: false,
      code: "MATCH_TRANSITIONING",
      error: "The room is transitioning between rounds. Please wait a moment.",
    };
  }

  let activeAction: Record<string, JsonValue> = initialAction;
  let baselineSnap = roomClientInstance.snapshot ?? latestRawSnapshot;
  recordObservedActionReceiptsFromSnapshot(baselineSnap);

  const intentKey = buildActionIntentKey(activeAction, baselineSnap);
  const existingIndeterminate = indeterminateActionsByKey.get(intentKey);
  if (existingIndeterminate) {
    const settled = settledActionReceiptsById.get(existingIndeterminate.actionId);
    if (settled) {
      indeterminateActionsByKey.delete(intentKey);
      if (settled.status === "applied") {
        return { ok: true };
      }
      return {
        ok: false,
        code: settled.code,
        error: formatActionRejectionCode(settled.code),
      };
    }

    if (
      baselineSnap &&
      existingIndeterminate.matchId === baselineSnap.matchId &&
      Date.now() - existingIndeterminate.createdAtMs <= INDETERMINATE_ACTION_GUARD_MS
    ) {
      return {
        ok: false,
        indeterminate: true,
        code: "ACTION_OUTCOME_PENDING",
        error: formatActionRejectionCode("ACTION_OUTCOME_PENDING"),
      };
    }
    indeterminateActionsByKey.delete(intentKey);
  }

  const selfPlayerId =
    cachedRoomAllocation?.playerId || roomClientInstance.allocation?.playerId || "";

  let conflictRetries = 0;
  let inputPendingRetries = 0;

  while (true) {
    if (!roomClientInstance || roomClientInstance.status !== "connected") {
      const status = roomClientInstance?.status ?? roomConnectionStatus;
      return {
        ok: false,
        code: status === "reconnecting" ? "RECONNECTING" : "NOT_CONNECTED",
        error:
          status === "reconnecting"
            ? "Reconnecting to the online room. Please wait a moment."
            : getRandseedRoomError() || "Online room connection was interrupted.",
      };
    }

    const currentSnap = roomClientInstance.snapshot ?? latestRawSnapshot;
    const actionId = generateAuthoritativeActionId();
    const dispatchedMatchId = currentSnap?.matchId ?? "";
    const dispatchedTick = currentSnap?.tick ?? 0;

    try {
      // Official @randseed/game-sdk@0.12.0 single-path authoritative action submission.
      // Never duplicates across WS/HTTP and NEVER auto-retries on indeterminate timeouts.
      const receipt: RoomActionReceipt = await roomClientInstance.sendAction(
        activeAction,
        actionId
      );

      if (receipt.status === "applied") {
        settledActionReceiptsById.set(actionId, { status: "applied", observedAtMs: Date.now() });
        indeterminateActionsByKey.delete(intentKey);
        return { ok: true };
      }

      if (receipt.status === "rejected") {
        settledActionReceiptsById.set(actionId, {
          status: "rejected",
          ...(receipt.code ? { code: receipt.code } : {}),
          observedAtMs: Date.now(),
        });
        indeterminateActionsByKey.delete(intentKey);
        return {
          ok: false,
          code: receipt.code,
          error: formatActionRejectionCode(receipt.code),
        };
      }

      // status === "unresolved": outcome is indeterminate — do NOT auto-retry or issue a fresh actionId.
      indeterminateActionsByKey.set(intentKey, {
        actionId,
        intentKey,
        matchId: dispatchedMatchId,
        dispatchedTick,
        createdAtMs: Date.now(),
      });
      return {
        ok: false,
        indeterminate: true,
        code: receipt.code || "ACTION_UNRESOLVED",
        error: formatActionRejectionCode("ACTION_UNRESOLVED"),
      };
    } catch (err: unknown) {
      if (isIndeterminateActionError(err)) {
        indeterminateActionsByKey.set(intentKey, {
          actionId,
          intentKey,
          matchId: dispatchedMatchId,
          dispatchedTick,
          createdAtMs: Date.now(),
        });
        return {
          ok: false,
          indeterminate: true,
          code: err instanceof RoomClientError ? err.code : "ACTION_RECEIPT_TIMEOUT",
          error: formatRoomErrorMessage(
            err,
            "Action confirmation timed out — outcome is still pending on the server. Please wait for table sync rather than resubmitting."
          ),
        };
      }

      if (
        err instanceof RoomClientError &&
        err.code === "INPUT_PENDING" &&
        inputPendingRetries < 3
      ) {
        inputPendingRetries++;
        await new Promise((r) => setTimeout(r, 30 * inputPendingRetries));
        continue;
      }

      // HTTP 409 ROOM_CONFLICT is a deterministic pre-commit rejection from the Room DO
      // (the input was NOT queued/applied, and RoomClient.sendAction has already called
      // `await this.refresh()` to sync `this.current` to the latest authoritative tick).
      if (isPreCommitRoomConflictError(err)) {
        let refreshedSnap = syncLatestClientSnapshotToListeners();
        if (isSnapshotGameOver(refreshedSnap)) {
          await waitForMatchRolloverIfOver(2000);
          refreshedSnap = syncLatestClientSnapshotToListeners();
        }
        const alreadySettled = settledActionReceiptsById.get(actionId);
        if (alreadySettled?.status === "applied") {
          indeterminateActionsByKey.delete(intentKey);
          return { ok: true };
        }

        const disposition = evaluatePostConflictActionDisposition(
          activeAction,
          baselineSnap,
          refreshedSnap,
          selfPlayerId
        );
        if (disposition.kind === "already_satisfied") {
          indeterminateActionsByKey.delete(intentKey);
          return { ok: true };
        }
        if (disposition.kind === "retry" && conflictRetries < MAX_ROOM_CONFLICT_RETRIES) {
          conflictRetries++;
          const wasSameTickDispatch =
            Boolean(currentSnap && refreshedSnap && refreshedSnap.tick === currentSnap.tick);
          await new Promise((r) =>
            setTimeout(r, (wasSameTickDispatch ? 40 : 15) * conflictRetries)
          );
          if (wasSameTickDispatch && roomClientInstance?.status === "connected") {
            refreshedSnap = syncLatestClientSnapshotToListeners() ?? refreshedSnap;
            const postWaitDisposition = evaluatePostConflictActionDisposition(
              activeAction,
              baselineSnap,
              refreshedSnap,
              selfPlayerId
            );
            if (postWaitDisposition.kind === "already_satisfied") {
              indeterminateActionsByKey.delete(intentKey);
              return { ok: true };
            }
            if (postWaitDisposition.kind === "abort") {
              return {
                ok: false,
                code: err instanceof RoomClientError ? err.code : "ROOM_CONFLICT",
                error: formatRoomErrorMessage(err, "Failed to send action to the room server."),
              };
            }
            activeAction = postWaitDisposition.nextAction;
          } else {
            activeAction = disposition.nextAction;
          }
          baselineSnap = refreshedSnap ?? baselineSnap;
          continue;
        }
      }

      return {
        ok: false,
        code: err instanceof RoomClientError ? err.code : undefined,
        error: formatRoomErrorMessage(err, "Failed to send action to the room server."),
      };
    }
  }
}

export async function sendRandseedRoomActionConfirmed(
  action: Record<string, JsonValue>
): Promise<{ ok: boolean; code?: string; error?: string; indeterminate?: boolean }> {
  const run = confirmedActionChain.then(
    () => executeConfirmedRoomAction(action),
    () => executeConfirmedRoomAction(action)
  );
  confirmedActionChain = run.catch(() => {});
  return run;
}

export async function sendRandseedRoomAction(
  action: Record<string, JsonValue>
): Promise<boolean> {
  if (!roomClientInstance || roomClientInstance.status !== "connected") {
    return false;
  }
  if (isSnapshotGameOver(latestRawSnapshot ?? roomClientInstance.snapshot)) {
    return false;
  }
  const res = await sendRandseedRoomActionConfirmed(action);
  return res.ok;
}

export async function readyRandseedRoom(): Promise<void> {
  if (!roomClientInstance || roomClientInstance.status !== "connected") return;
  if (!isSnapshotGameOver(latestRawSnapshot ?? roomClientInstance.snapshot)) return;
  try {
    await roomClientInstance.readyForNextMatch();
  } catch {
    // Ignore when match is not complete
  }
}

export interface PersonalArchiveFetchResult {
  items: ArchiveHistoryEntry[];
  total: number;
  error: string | null;
}

export async function fetchAllRandseedMatchHistory(options?: {
  pageSize?: number;
  maxPages?: number;
}): Promise<PersonalArchiveFetchResult> {
  const gameId = safeGetRandseedGameId() || cachedRoomAllocation?.scope.gameId;
  if (!gameId) {
    return {
      items: [],
      total: 0,
      error: "Game ID is unavailable until the room session connects.",
    };
  }

  const pageSize = Math.min(100, Math.max(1, Math.trunc(options?.pageSize ?? 100)));
  const maxPages = Math.max(1, Math.trunc(options?.maxPages ?? 10));
  const baseUrl = new URL("./", window.location.href).href;
  const allItems: ArchiveHistoryEntry[] = [];
  let total = 0;

  try {
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const offset = pageIndex * pageSize;
      const page = await fetchPlayerMatchHistory({
        gameId,
        playerId: "me",
        baseUrl,
        limit: pageSize,
        offset,
      });
      total = page.pagination?.total ?? allItems.length + page.items.length;
      if (page.items.length > 0) {
        allItems.push(...page.items);
      }
      if (page.items.length < pageSize || allItems.length >= total) {
        break;
      }
    }
    return {
      items: allItems,
      total: Math.max(total, allItems.length),
      error: null,
    };
  } catch (err: unknown) {
    return {
      items: allItems,
      total: allItems.length,
      error:
        err instanceof Error && err.message
          ? err.message
          : "Failed to load persistent player archive.",
    };
  }
}

export async function fetchRandseedMatchHistory(options?: {
  limit?: number;
  offset?: number;
}): Promise<ArchiveHistoryPage | null> {
  const gameId = safeGetRandseedGameId() || cachedRoomAllocation?.scope.gameId;
  if (!gameId) return null;
  try {
    return await fetchPlayerMatchHistory({
      gameId,
      baseUrl: new URL("./", window.location.href).href,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.offset !== undefined ? { offset: options.offset } : {}),
    });
  } catch {
    return null;
  }
}

export async function fetchRandseedMatchReplay(matchId: string): Promise<MatchReplayResult | null> {
  const gameId = safeGetRandseedGameId() || cachedRoomAllocation?.scope.gameId;
  if (!gameId || !matchId) return null;
  try {
    return await fetchMatchReplay({
      gameId,
      matchId,
      baseUrl: new URL("./", window.location.href).href,
    });
  } catch {
    return null;
  }
}

export async function setRandseedMuted(muted: boolean): Promise<void> {
  useUIStore.getState().setIsMuted(muted);
  soundManager.setMuted(muted);
  if (!runtimeClientInstance) return;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("sound.setMuted")) return;
  try {
    await runtimeClientInstance.request("sound.setMuted", { muted });
  } catch {
    // Ignore when outside RandSeed Player Shell
  }
}

export async function readRandseedProgress<T = Record<string, unknown>>(): Promise<T | null> {
  if (!runtimeClientInstance) return null;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("storage.getProgress")) return null;
  try {
    const progress = await runtimeClientInstance.storage.getProgress();
    return (progress?.data as T) ?? null;
  } catch {
    return null;
  }
}

export async function saveRandseedProgress(
  data: Record<string, string | number | boolean | null>
): Promise<void> {
  if (!runtimeClientInstance) return;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("storage.saveProgress")) return;
  try {
    runtimeClientInstance.storage.onSyncStatusChanged(() => {});
    await runtimeClientInstance.storage.saveProgress({
      schemaVersion: 1,
      summary: {
        level: 1,
        score: 0,
        playTimeSec: 0,
        milestones: [],
        leaderboards: [],
      },
      data,
    });
    await runtimeClientInstance.storage.flush();
  } catch {
    // Ignore when outside RandSeed Player Shell
  }
}

export interface RandseedRoomRttDiagnosticResult {
  ok: boolean;
  rttMs: number | null;
  code?: string;
  error?: string;
  measuredAtMs: number;
}

export interface RandseedRoomWarmDiagnosticResult {
  ok: boolean;
  receipt: RoomWarmReceipt | null;
  elapsedMs: number;
  code?: string;
  error?: string;
}

export interface RandseedRoomDiagnosticsSnapshot {
  sdkVersion: string;
  status: RoomConnectionStatus;
  connected: boolean;
  hasRoomClient: boolean;
  hasRuntimeClient: boolean;
  runtimeCapabilities: string[];
  scope: {
    gameId: string;
    environment: string;
    versionId: string;
  } | null;
  roomId: string | null;
  matchId: string | null;
  matchSeq: number | null;
  tick: number | null;
  playerCount: number;
  lastSnapshotReceivedAtMs: number | null;
  lastSnapshotAgeMs: number | null;
  agentPlayerViewStatus: AgentPlayerViewStatus;
  indeterminateActionCount: number;
  settledReceiptCacheSize: number;
  joinDiagnosticErrorCount: number;
  latestJoinDiagnosticError: RoomJoinDiagnosticError | null;
  recentJoinDiagnosticErrors: RoomJoinDiagnosticError[];
}

/**
 * Opt-in browser-to-room WebSocket RTT diagnostic (@randseed/game-sdk@0.12.0).
 * Never called automatically; returns null if disconnected or probe fails/fenced.
 */
export async function measureRandseedRoomRtt(timeoutMs?: number): Promise<number | null> {
  const result = await measureRandseedRoomRttDiagnostic(timeoutMs);
  return result.ok ? result.rttMs : null;
}

/**
 * Opt-in browser-to-room WebSocket RTT diagnostic with structured failure codes (@randseed/game-sdk@0.12.0).
 * Never called automatically; sends a single bare ping over the live room WebSocket.
 */
export async function measureRandseedRoomRttDiagnostic(
  timeoutMs?: number
): Promise<RandseedRoomRttDiagnosticResult> {
  const measuredAtMs = Date.now();
  if (!roomClientInstance || roomClientInstance.status !== "connected") {
    return {
      ok: false,
      rttMs: null,
      code: "NOT_CONNECTED",
      error: "Room WebSocket is not connected.",
      measuredAtMs,
    };
  }
  try {
    const rttMs = await roomClientInstance.measureRoundTripTime(timeoutMs);
    return {
      ok: true,
      rttMs,
      measuredAtMs: Date.now(),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      rttMs: null,
      code: err instanceof RoomClientError ? err.code : "RTT_PROBE_FAILED",
      error: err instanceof Error ? err.message : "WebSocket RTT probe failed.",
      measuredAtMs: Date.now(),
    };
  }
}

/**
 * Pre-warm a standby room container for the current game scope (@randseed/game-sdk@0.12.0).
 * Instantiates the RoomClient lazily so lobby pre-warming works before connect().
 */
export async function warmRandseedRoom(): Promise<RoomWarmReceipt | null> {
  const result = await warmRandseedRoomDiagnostic();
  return result.ok ? result.receipt : null;
}

/**
 * Pre-warm a standby room container and return structured diagnostic timing & status (@randseed/game-sdk@0.12.0).
 */
export async function warmRandseedRoomDiagnostic(): Promise<RandseedRoomWarmDiagnosticResult> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const client = ensureRoomClientInstance();
  if (!client) {
    return {
      ok: false,
      receipt: null,
      elapsedMs: 0,
      code: "UNAVAILABLE",
      error: "RoomClient is only available in a browser environment.",
    };
  }
  try {
    const receipt = await client.warm();
    const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    return {
      ok: true,
      receipt,
      elapsedMs: Math.max(0, Math.round(endedAt - startedAt)),
    };
  } catch (err: unknown) {
    const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    return {
      ok: false,
      receipt: null,
      elapsedMs: Math.max(0, Math.round(endedAt - startedAt)),
      code: err instanceof RoomClientError ? err.code : "WARM_FAILED",
      error: err instanceof Error ? err.message : "Room pre-warm failed.",
    };
  }
}

/**
 * Returns a sanitized, read-only diagnostic snapshot of the RoomClient & RuntimeClient state.
 * Contains no credentials, tokens, action payloads, or private game state.
 */
export function getRandseedRoomDiagnosticsSnapshot(): RandseedRoomDiagnosticsSnapshot {
  const now = Date.now();
  const alloc = cachedRoomAllocation ?? roomClientInstance?.allocation;
  const snap = latestRawSnapshot ?? roomClientInstance?.snapshot;
  const scope = snap?.scope ?? alloc?.scope ?? null;
  const players = readSafeRoomPlayers(roomClientInstance, snap);
  const recentErrors = getRandseedJoinDiagnosticErrors();

  return {
    sdkVersion: RANDSEED_GAME_SDK_VERSION,
    status: getRandseedRoomStatus(),
    connected: isRandseedRoomConnected(),
    hasRoomClient: Boolean(roomClientInstance),
    hasRuntimeClient: Boolean(runtimeClientInstance),
    runtimeCapabilities: runtimeClientInstance ? [...runtimeClientInstance.getCapabilities()] : [],
    scope: scope
      ? {
          gameId: scope.gameId,
          environment: scope.environment,
          versionId: scope.versionId,
        }
      : null,
    roomId: alloc?.roomId ?? null,
    matchId: snap?.matchId ?? null,
    matchSeq: typeof snap?.matchSeq === "number" ? snap.matchSeq : null,
    tick: typeof snap?.tick === "number" ? snap.tick : null,
    playerCount: players.length,
    lastSnapshotReceivedAtMs: lastSnapshotReceivedAtMs > 0 ? lastSnapshotReceivedAtMs : null,
    lastSnapshotAgeMs:
      lastSnapshotReceivedAtMs > 0 ? Math.max(0, now - lastSnapshotReceivedAtMs) : null,
    agentPlayerViewStatus: latestAgentPlayerViewStatus,
    indeterminateActionCount: indeterminateActionsByKey.size,
    settledReceiptCacheSize: settledActionReceiptsById.size,
    joinDiagnosticErrorCount: recentErrors.length,
    latestJoinDiagnosticError:
      recentErrors.length > 0 ? recentErrors[recentErrors.length - 1] : null,
    recentJoinDiagnosticErrors: recentErrors,
  };
}

/**
 * Opt-in developer query against the local/gateway room diagnostics endpoint (`/api/diagnostics`
 * or `/api/room/:roomId/diagnostics`). Never called automatically during gameplay.
 */
export async function fetchRandseedServerDiagnostics(options?: {
  roomId?: string;
  benchmark?: boolean;
  samples?: number;
}): Promise<Record<string, unknown> | null> {
  if (typeof window === "undefined") return null;
  try {
    const base = new URL("./", window.location.href);
    const path = options?.roomId
      ? `api/room/${encodeURIComponent(options.roomId)}/diagnostics`
      : "api/diagnostics";
    const url = new URL(path, base);
    if (options?.benchmark) {
      url.searchParams.set("benchmark", "true");
      if (typeof options.samples === "number" && Number.isFinite(options.samples)) {
        url.searchParams.set("samples", String(Math.max(1, Math.min(50, Math.trunc(options.samples)))));
      }
    }
    const res = await fetch(url.toString(), { credentials: "same-origin" });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface RandseedRoomDiagnosticsDevHandle {
  sdkVersion: string;
  getSnapshot: () => RandseedRoomDiagnosticsSnapshot;
  getJoinErrors: () => RoomJoinDiagnosticError[];
  getLatestJoinError: () => RoomJoinDiagnosticError | null;
  clearJoinErrors: () => void;
  onJoinDiagnosticError: (listener: (error: RoomJoinDiagnosticError) => void) => () => void;
  measureRtt: (timeoutMs?: number) => Promise<RandseedRoomRttDiagnosticResult>;
  warm: () => Promise<RandseedRoomWarmDiagnosticResult>;
  fetchServerDiagnostics: (options?: {
    roomId?: string;
    benchmark?: boolean;
    samples?: number;
  }) => Promise<Record<string, unknown> | null>;
}

declare global {
  interface Window {
    __RANDSEED_ROOM_DIAGNOSTICS__?: RandseedRoomDiagnosticsDevHandle;
  }
}

if (typeof window !== "undefined") {
  window.__RANDSEED_ROOM_DIAGNOSTICS__ = {
    sdkVersion: RANDSEED_GAME_SDK_VERSION,
    getSnapshot: getRandseedRoomDiagnosticsSnapshot,
    getJoinErrors: getRandseedJoinDiagnosticErrors,
    getLatestJoinError: getLatestRandseedJoinDiagnosticError,
    clearJoinErrors: clearRandseedJoinDiagnosticErrors,
    onJoinDiagnosticError: onRandseedJoinDiagnosticError,
    measureRtt: measureRandseedRoomRttDiagnostic,
    warm: warmRandseedRoomDiagnostic,
    fetchServerDiagnostics: fetchRandseedServerDiagnostics,
  };
}

function addIntegerSeparators(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Format an exact OwnerReportDecimal ({ coefficient, scale }) without floating-point precision loss.
 */
export function formatOwnerReportDecimal(decimal: OwnerReportDecimal): string {
  const raw = String(decimal.coefficient ?? "0").trim();
  const isNegative = raw.startsWith("-");
  const digits = (isNegative ? raw.slice(1) : raw).replace(/^0+(?=\d)/, "") || "0";
  const scale = Math.max(0, Math.min(9, Math.trunc(Number(decimal.scale) || 0)));

  if (scale === 0) {
    return `${isNegative && digits !== "0" ? "-" : ""}${addIntegerSeparators(digits)}`;
  }

  const padded = digits.padStart(scale + 1, "0");
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale).replace(/0+$/, "");
  const sign = isNegative && (intPart !== "0" || fracPart.length > 0) ? "-" : "";
  return fracPart
    ? `${sign}${addIntegerSeparators(intPart)}.${fracPart}`
    : `${sign}${addIntegerSeparators(intPart)}`;
}

/**
 * Format an exact OwnerReportAverage ({ sumCoefficient, count, scale }) using BigInt arithmetic
 * so precision is preserved up to 4 fractional digits without JS Number overflow.
 */
export function formatOwnerReportAverage(avg: OwnerReportAverage): string {
  try {
    const sum = BigInt(avg.sumCoefficient);
    const count = BigInt(avg.count);
    if (count <= 0n) return "—";
    const scale = Math.max(0, Math.min(9, Math.trunc(Number(avg.scale) || 0)));
    const displayFracDigits = 4;
    const isNeg = sum < 0n;
    const absSum = isNeg ? -sum : sum;
    // Value = (absSum / count) * 10^-scale. Compute scaled integer with `displayFracDigits` decimals:
    const mul = 10n ** BigInt(displayFracDigits);
    const div = count * 10n ** BigInt(scale);
    const rounded = (absSum * mul + div / 2n) / div;
    const str = rounded.toString().padStart(displayFracDigits + 1, "0");
    const intPart = str.slice(0, str.length - displayFracDigits);
    const fracPart = str.slice(str.length - displayFracDigits).replace(/0+$/, "");
    const sign = isNeg && (intPart !== "0" || fracPart.length > 0) ? "-" : "";
    return fracPart
      ? `${sign}${addIntegerSeparators(intPart)}.${fracPart}`
      : `${sign}${addIntegerSeparators(intPart)}`;
  } catch {
    return `${avg.sumCoefficient}/${avg.count}`;
  }
}

export function formatOwnerReportMetric(metric: OwnerReportMetric): string {
  if (metric === null || metric === undefined) return "—";
  if (typeof metric === "string") {
    return /^-?\d+$/.test(metric.trim())
      ? `${metric.trim().startsWith("-") ? "-" : ""}${addIntegerSeparators(metric.trim().replace(/^-/, ""))}`
      : metric;
  }
  if ("sumCoefficient" in metric) {
    return formatOwnerReportAverage(metric);
  }
  return formatOwnerReportDecimal(metric);
}

export function formatOwnerReportDimension(value: OwnerReportDimensionValue): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value;
  return formatOwnerReportDecimal(value);
}

export interface OwnerReportsReadResult {
  status: "loaded" | "unavailable" | "error" | "aborted";
  pages: OwnerReportPage[];
  rows: OwnerReportRow[];
  revision: number | null;
  environment: OwnerReportEnvironment | null;
  releaseChannel: OwnerReportReleaseChannel | null;
  publishedAt: number | null;
  health: OwnerReportPage["health"] | null;
  coverage: OwnerReportPage["coverage"] | null;
  hasMore: boolean;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Read private cross-room owner report pages via @randseed/game-sdk@0.12.0
 * `runtime.ownerReports.getPage(...)`, pinning the publication revision across cursor pages
 * and failing explicitly (never fabricating empty success pages) when unavailable or rejected.
 */
export async function fetchRandseedOwnerReports(options?: {
  limit?: number;
  maxPages?: number;
  signal?: AbortSignal;
}): Promise<OwnerReportsReadResult> {
  const emptyBase = {
    pages: [] as OwnerReportPage[],
    rows: [] as OwnerReportRow[],
    revision: null,
    environment: null,
    releaseChannel: null,
    publishedAt: null,
    health: null,
    coverage: null,
    hasMore: false,
  };

  let client = runtimeClientInstance;
  if (!client) {
    client = await initRandseedRuntime();
  }
  if (!client) {
    return {
      ...emptyBase,
      status: "unavailable",
      errorCode: "RUNTIME_NOT_CONNECTED",
      errorMessage: "Launch inside the RandSeed Player Shell to query authenticated platform owner reports.",
    };
  }

  const caps = client.getCapabilities();
  if (caps.length > 0 && !caps.includes("ownerReports.getPage")) {
    return {
      ...emptyBase,
      status: "unavailable",
      errorCode: "CAPABILITY_UNAVAILABLE",
      errorMessage: "Platform ownerReports.getPage capability is not enabled on this Player Shell environment.",
    };
  }

  const limit = Math.min(100, Math.max(1, Math.trunc(options?.limit ?? 50)));
  const maxPages = Math.max(1, Math.min(10, Math.trunc(options?.maxPages ?? 4)));
  const signal = options?.signal;

  const pages: OwnerReportPage[] = [];
  const rows: OwnerReportRow[] = [];
  let pinnedRevision: number | null = null;
  let nextCursor: string | null = null;

  try {
    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      if (signal?.aborted) {
        return { ...emptyBase, status: "aborted" };
      }

      const req: OwnerReportPageRequest =
        pageIdx === 0
          ? { limit, ...(signal ? { signal } : {}) }
          : {
              limit,
              cursor: nextCursor!,
              revision: pinnedRevision!,
              ...(signal ? { signal } : {}),
            };

      const page = await client.ownerReports.getPage(req);
      if (!isOwnerReportPage(page)) {
        return {
          ...emptyBase,
          status: "error",
          errorCode: "INVALID_OWNER_REPORT_PAGE",
          errorMessage: "Received an invalid owner report page envelope from the Player Shell.",
        };
      }

      if (pinnedRevision === null) {
        pinnedRevision = page.revision;
      } else if (page.revision !== pinnedRevision) {
        return {
          ...emptyBase,
          status: "error",
          errorCode: "REVISION_MISMATCH",
          errorMessage: `Owner report publication revision changed mid-pagination (${pinnedRevision} -> ${page.revision}). Please refresh.`,
        };
      }

      pages.push(page);
      rows.push(...page.rows);
      nextCursor = page.nextCursor;
      if (!nextCursor) break;
    }

    const first = pages[0];
    return {
      status: "loaded",
      pages,
      rows,
      revision: first?.revision ?? null,
      environment: first?.environment ?? null,
      releaseChannel: first?.releaseChannel ?? null,
      publishedAt: first?.publishedAt ?? null,
      health: first?.health ?? null,
      coverage: first?.coverage ?? null,
      hasMore: Boolean(nextCursor),
    };
  } catch (err: unknown) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ...emptyBase, status: "aborted" };
    }
    if (err instanceof RuntimeClientError) {
      return {
        ...emptyBase,
        status: "error",
        errorCode: err.code,
        errorMessage: err.message || `Platform owner reports rejected (${err.code}).`,
      };
    }
    return {
      ...emptyBase,
      status: "error",
      errorCode: "OWNER_REPORTS_FAILED",
      errorMessage: err instanceof Error && err.message ? err.message : "Failed to load platform owner reports.",
    };
  }
}

