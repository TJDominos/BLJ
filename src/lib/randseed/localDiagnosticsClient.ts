import {
  RoomClientError,
  type RoomConnectionStatus,
  type RoomErrorDiagnosticSummary,
  type RoomJoinDiagnosticError,
  type RoomWarmReceipt,
} from "@randseed/game-sdk";
import {
  indeterminateActionsByKey,
  settledActionReceiptsById,
} from "./actionConcurrency";
import {
  type AgentPlayerViewStatus,
  getRandseedAgentPlayerViewStatus,
} from "./agentPlayerViewClient";
import { isHostedRandseedPlatform, RANDSEED_GAME_SDK_VERSION } from "./environment";
import {
  ensureRoomClientInstance,
  getLastSnapshotReceivedAtMs,
  getRandseedRoomAllocation,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  getRoomClientInstanceInternal,
  isRandseedRoomConnected,
  readSafeRoomPlayers,
  registerJoinDiagnosticSink,
} from "./roomSessionClient";
import { getRuntimeClientInstance } from "./runtimeShell";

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
    console.warn("[room-join-diagnostic]", sanitized);
  } catch {
    // Ignore console sink errors
  }
  for (const listener of joinDiagnosticErrorListeners) {
    try {
      listener(sanitized);
    } catch {
      // Listener errors must not disrupt room lifecycle
    }
  }
}

let joinDiagnosticsOptedIn = false;

export function enableRandseedJoinDiagnostics(): void {
  if (joinDiagnosticsOptedIn) return;
  joinDiagnosticsOptedIn = true;
  registerJoinDiagnosticSink(recordJoinDiagnosticError);
}

if (typeof window !== "undefined") {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("randseed_join_debug") === "1") {
      enableRandseedJoinDiagnostics();
    }
  } catch {
    // Ignore malformed query string
  }
}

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
  enableRandseedJoinDiagnostics();
  joinDiagnosticErrorListeners.push(listener);
  return () => {
    joinDiagnosticErrorListeners = joinDiagnosticErrorListeners.filter((l) => l !== listener);
  };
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
  errorDiagnosticSummary: RoomErrorDiagnosticSummary | null;
}

export async function measureRandseedRoomRtt(timeoutMs?: number): Promise<number | null> {
  const result = await measureRandseedRoomRttDiagnostic(timeoutMs);
  return result.ok ? result.rttMs : null;
}

export async function measureRandseedRoomRttDiagnostic(
  timeoutMs?: number
): Promise<RandseedRoomRttDiagnosticResult> {
  const measuredAtMs = Date.now();
  const room = getRoomClientInstanceInternal();
  if (!room || room.status !== "connected") {
    return {
      ok: false,
      rttMs: null,
      code: "NOT_CONNECTED",
      error: "Room WebSocket is not connected.",
      measuredAtMs,
    };
  }
  try {
    const rttMs = await room.measureRoundTripTime(timeoutMs);
    return { ok: true, rttMs, measuredAtMs: Date.now() };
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

export async function warmRandseedRoom(): Promise<RoomWarmReceipt | null> {
  const result = await warmRandseedRoomDiagnostic();
  return result.ok ? result.receipt : null;
}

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
    return { ok: true, receipt, elapsedMs: Math.max(0, Math.round(endedAt - startedAt)) };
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

export function getRandseedRoomDiagnosticsSnapshot(): RandseedRoomDiagnosticsSnapshot {
  const now = Date.now();
  const room = getRoomClientInstanceInternal();
  const runtime = getRuntimeClientInstance();
  const alloc = getRandseedRoomAllocation();
  const snap = getRandseedRoomSnapshot();
  const scope = snap?.scope ?? alloc?.scope ?? null;
  const players = readSafeRoomPlayers(room, snap);
  const recentErrors = getRandseedJoinDiagnosticErrors();
  const lastRecv = getLastSnapshotReceivedAtMs();

  return {
    sdkVersion: RANDSEED_GAME_SDK_VERSION,
    status: getRandseedRoomStatus(),
    connected: isRandseedRoomConnected(),
    hasRoomClient: Boolean(room),
    hasRuntimeClient: Boolean(runtime),
    runtimeCapabilities: runtime ? [...runtime.getCapabilities()] : [],
    scope: scope
      ? { gameId: scope.gameId, environment: scope.environment, versionId: scope.versionId }
      : null,
    roomId: alloc?.roomId ?? null,
    matchId: snap?.matchId ?? null,
    matchSeq: typeof snap?.matchSeq === "number" ? snap.matchSeq : null,
    tick: typeof snap?.tick === "number" ? snap.tick : null,
    playerCount: players.length,
    lastSnapshotReceivedAtMs: lastRecv > 0 ? lastRecv : null,
    lastSnapshotAgeMs: lastRecv > 0 ? Math.max(0, now - lastRecv) : null,
    agentPlayerViewStatus: getRandseedAgentPlayerViewStatus(),
    indeterminateActionCount: indeterminateActionsByKey.size,
    settledReceiptCacheSize: settledActionReceiptsById.size,
    joinDiagnosticErrorCount: recentErrors.length,
    latestJoinDiagnosticError:
      recentErrors.length > 0 ? recentErrors[recentErrors.length - 1] : null,
    recentJoinDiagnosticErrors: recentErrors,
    errorDiagnosticSummary: room?.getErrorDiagnosticSummary?.() ?? null,
  };
}

export async function fetchRandseedServerDiagnostics(options?: {
  roomId?: string;
  benchmark?: boolean;
  samples?: number;
}): Promise<Record<string, unknown> | null> {
  if (typeof window === "undefined" || isHostedRandseedPlatform()) return null;
  try {
    const base = new URL("./", window.location.href);
    const path = options?.roomId
      ? `api/room/${encodeURIComponent(options.roomId)}/diagnostics`
      : "api/diagnostics";
    const url = new URL(path, base);
    if (options?.benchmark) {
      url.searchParams.set("benchmark", "true");
      if (typeof options.samples === "number" && Number.isFinite(options.samples)) {
        url.searchParams.set(
          "samples",
          String(Math.max(1, Math.min(50, Math.trunc(options.samples))))
        );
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

export function onRandseedErrorDiagnosticChange(
  listener: (summary: RoomErrorDiagnosticSummary | undefined) => void
): () => void {
  const room = getRoomClientInstanceInternal();
  if (!room || typeof room.onErrorDiagnosticChange !== "function") {
    return () => {};
  }
  return room.onErrorDiagnosticChange(listener);
}

export interface RandseedRoomDiagnosticsDevHandle {
  sdkVersion: string;
  getSnapshot: () => RandseedRoomDiagnosticsSnapshot;
  enableJoinDiagnostics: () => void;
  getJoinErrors: () => RoomJoinDiagnosticError[];
  getLatestJoinError: () => RoomJoinDiagnosticError | null;
  clearJoinErrors: () => void;
  onJoinDiagnosticError: (listener: (error: RoomJoinDiagnosticError) => void) => () => void;
  onErrorDiagnosticChange: (
    listener: (summary: RoomErrorDiagnosticSummary | undefined) => void
  ) => () => void;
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
    enableJoinDiagnostics: enableRandseedJoinDiagnostics,
    getJoinErrors: getRandseedJoinDiagnosticErrors,
    getLatestJoinError: getLatestRandseedJoinDiagnosticError,
    clearJoinErrors: clearRandseedJoinDiagnosticErrors,
    onJoinDiagnosticError: onRandseedJoinDiagnosticError,
    onErrorDiagnosticChange: onRandseedErrorDiagnosticChange,
    measureRtt: measureRandseedRoomRttDiagnostic,
    warm: warmRandseedRoomDiagnostic,
    fetchServerDiagnostics: fetchRandseedServerDiagnostics,
  };
}
