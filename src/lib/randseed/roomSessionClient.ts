import {
  RoomClient,
  RoomClientError,
  type RoomConnectionStatus,
  type RoomJoinDiagnosticError,
  type RoomMatch,
  type RoomPlayer,
  type RoomSnapshot,
} from "@randseed/game-sdk";
import {
  formatRoomErrorMessage,
  indeterminateActionsByKey,
  recordObservedActionReceiptsFromSnapshot,
  settledActionReceiptsById,
} from "./actionConcurrency";
import {
  markAgentPlayerViewUnavailable,
  processSnapshotAgentPlayerView,
  resetAgentPlayerViewState,
} from "./agentPlayerViewClient";
import {
  buildSnapshotKey,
  extractSnapshotState,
  resolveRoomBaseUrl,
} from "./roomSnapshotHelpers";
import {
  getRuntimeClientInstance,
  initRandseedRuntime,
  waitForRuntimeHandshakeBeforeMatch,
} from "./runtimeShell";
import { ensureNetworkUrlStringNormalizers } from "../networkUrlNormalizer";
import {
  isAuthStartupConnectError,
  isRetryableStartupConnectError,
  MAX_STARTUP_CONNECT_ATTEMPTS,
} from "./roomConnectRetryPolicy";

export { isRetryableStartupConnectError } from "./roomConnectRetryPolicy";

let roomClientInstance: RoomClient | null = null;
let roomConnectionStatus: RoomConnectionStatus = "idle";
let roomConnectionError: string | null = null;
let cachedRoomPlayers: RoomPlayer[] = [];
let cachedRoomAllocation: RoomMatch | undefined = undefined;
let lastDeliveredSnapshotKey: string | null = null;
let lastSnapshotReceivedAtMs = 0;
let suppressTransientStartupError = false;
let disconnectGeneration = 0;

let joinDiagnosticSink: ((error: RoomJoinDiagnosticError) => void) | null = null;

export function registerJoinDiagnosticSink(
  sink: (error: RoomJoinDiagnosticError) => void
): void {
  joinDiagnosticSink = sink;
}

export function getRoomClientInstanceInternal(): RoomClient | null {
  return roomClientInstance;
}

export function getLastSnapshotReceivedAtMs(): number {
  return lastSnapshotReceivedAtMs;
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

function notifyRoomStatusChange(
  nextStatus: RoomConnectionStatus,
  errorMessage: string | null = null
): void {
  roomConnectionStatus = nextStatus;
  if (
    nextStatus === "connected" ||
    nextStatus === "matching" ||
    nextStatus === "connecting"
  ) {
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

export function readSafeRoomPlayers(
  room: RoomClient | null,
  snapshot?: RoomSnapshot
): RoomPlayer[] {
  if (room) {
    try {
      const list = room.getPlayers();
      if (Array.isArray(list)) {
        cachedRoomPlayers = list;
        return list;
      }
    } catch {
      // Room hosts without a roster throw CAPABILITY_UNAVAILABLE
    }
  }
  const snapPlayers = (snapshot ?? room?.snapshot)?.players;
  if (Array.isArray(snapPlayers)) {
    cachedRoomPlayers = snapPlayers;
    return snapPlayers;
  }
  return cachedRoomPlayers;
}

function getSnapshotKey(snapshot: RoomSnapshot, players?: RoomPlayer[]): string {
  const allocPlayerId =
    cachedRoomAllocation?.playerId ?? roomClientInstance?.allocation?.playerId ?? "";
  return buildSnapshotKey(snapshot, allocPlayerId, players);
}

export function getRandseedOnlinePlayers(): RoomPlayer[] {
  return readSafeRoomPlayers(roomClientInstance);
}

export function getRandseedCurrentPlayerProfile(
  playerIdOverride?: string
): RoomPlayer | null {
  const targetId =
    playerIdOverride ||
    cachedRoomAllocation?.playerId ||
    roomClientInstance?.allocation?.playerId ||
    "";
  if (!targetId) return null;
  const players = readSafeRoomPlayers(roomClientInstance);
  return players.find((p) => p.playerId === targetId) || null;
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
  return roomClientInstance?.snapshot;
}

export function disconnectRandseedRoom(): void {
  disconnectGeneration += 1;
  suppressTransientStartupError = false;
  if (roomClientInstance) {
    roomClientInstance.disconnect();
    cachedRoomAllocation = undefined;
    cachedRoomPlayers = [];
    lastDeliveredSnapshotKey = null;
    lastSnapshotReceivedAtMs = 0;
    resetAgentPlayerViewState();
    indeterminateActionsByKey.clear();
    settledActionReceiptsById.clear();
  }
}

async function tryRefreshRuntimeRoomSession(): Promise<boolean> {
  const client = getRuntimeClientInstance() ?? (await initRandseedRuntime());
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
}


export function ensureRoomClientInstance(): RoomClient | null {
  if (typeof window === "undefined") return null;
  ensureNetworkUrlStringNormalizers();
  if (roomClientInstance) return roomClientInstance;

  lastDeliveredSnapshotKey = null;
  const baseUrl = resolveRoomBaseUrl();
  roomClientInstance = new RoomClient({
    baseUrl,
    cloneSnapshots: false,
    onJoinDiagnosticError: (diagnosticError) => {
      joinDiagnosticSink?.(diagnosticError);
    },
    refreshSession: tryRefreshRuntimeRoomSession,
    onStatusChange: (nextStatus) => {
      if (suppressTransientStartupError && (nextStatus === "error" || nextStatus === "closed")) {
        return;
      }
      notifyRoomStatusChange(nextStatus);
    },
    onError: (err) => {
      if (suppressTransientStartupError) {
        return;
      }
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
      markAgentPlayerViewUnavailable();
    },
    onPlayersChanged: (players) => {
      if (roomClientInstance?.allocation) {
        cachedRoomAllocation = roomClientInstance.allocation;
      }
      if (Array.isArray(players)) {
        cachedRoomPlayers = players;
        playersChangedListener?.(players);
      }
    },
    onSnapshot: (snapshot) => {
      try {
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

let matchInFlightPromise: Promise<{
  allocation?: RoomMatch;
  snapshot?: RoomSnapshot;
  players?: RoomPlayer[];
} | null> | null = null;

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

  if (onSnapshotUpdate) snapshotListener = onSnapshotUpdate;
  if (onPlayersUpdate) playersChangedListener = onPlayersUpdate;

  if (matchInFlightPromise) return matchInFlightPromise;

  const runConnect = async () => {
    try {
      ensureNetworkUrlStringNormalizers();
      await waitForRuntimeHandshakeBeforeMatch();
      ensureNetworkUrlStringNormalizers();
      const client = ensureRoomClientInstance();
      if (!client) return null;

      if (
        client.status === "reconnecting" ||
        client.status === "connecting" ||
        client.status === "matching"
      ) {
        return null;
      }

      if (client.status === "error" || client.status === "closed") {
        client.disconnect();
      }

      const startDisconnectGen = disconnectGeneration;
      let snapshot: RoomSnapshot | null = null;
      let attemptedAuthRefresh = false;

      for (let attempt = 0; attempt < MAX_STARTUP_CONNECT_ATTEMPTS; attempt++) {
        if (disconnectGeneration !== startDisconnectGen) {
          return null;
        }
        const hasRetriesRemaining = attempt < MAX_STARTUP_CONNECT_ATTEMPTS - 1;
        suppressTransientStartupError = hasRetriesRemaining;
        if (attempt > 0) {
          client.disconnect();
          cachedRoomAllocation = undefined;
          lastDeliveredSnapshotKey = null;
          notifyRoomStatusChange("matching", null);
        }
        const attemptStartedAt = Date.now();
        try {
          snapshot = await client.connect();
          suppressTransientStartupError = false;
          break;
        } catch (connectErr: unknown) {
          suppressTransientStartupError = false;
          const elapsedMs = Math.max(0, Date.now() - attemptStartedAt);
          if (!hasRetriesRemaining || !isRetryableStartupConnectError(connectErr, elapsedMs)) {
            throw connectErr;
          }
          if (isAuthStartupConnectError(connectErr) && !attemptedAuthRefresh) {
            attemptedAuthRefresh = true;
            await tryRefreshRuntimeRoomSession();
          }
          const isScopeChanged =
            connectErr instanceof RoomClientError && connectErr.code === "ROOM_SCOPE_CHANGED";
          const delayMs = isScopeChanged ? 300 : 1200;
          try {
            console.warn("[room-connect-retry]", {
              attempt: attempt + 1,
              code: connectErr instanceof RoomClientError ? connectErr.code : "UNKNOWN",
              status: connectErr instanceof RoomClientError ? connectErr.status : 0,
              elapsedMs,
              delayMs,
            });
          } catch {
            // Ignore console errors
          }
          notifyRoomStatusChange("matching", null);
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        }
      }

      if (!snapshot) {
        return null;
      }

      lastSnapshotReceivedAtMs = Date.now();
      cachedRoomAllocation = roomClientInstance?.allocation;
      const authoritativeSnap = roomClientInstance?.snapshot ?? snapshot;
      recordObservedActionReceiptsFromSnapshot(authoritativeSnap);
      processSnapshotAgentPlayerView(authoritativeSnap, cachedRoomAllocation);
      notifyRoomStatusChange("connected", null);
      const players = readSafeRoomPlayers(roomClientInstance, authoritativeSnap);
      const snapKey = getSnapshotKey(authoritativeSnap, players);
      if (snapKey !== lastDeliveredSnapshotKey) {
        const nextState = extractSnapshotState(authoritativeSnap);
        if (nextState && snapshotListener) {
          lastDeliveredSnapshotKey = snapKey;
          snapshotListener(nextState, cachedRoomAllocation, authoritativeSnap, players);
        }
      } else if (playersChangedListener && Array.isArray(players)) {
        playersChangedListener(players);
      }
      return { allocation: cachedRoomAllocation, snapshot: authoritativeSnap, players };
    } catch (err: unknown) {
      suppressTransientStartupError = false;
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
      suppressTransientStartupError = false;
      matchInFlightPromise = null;
    }
  };

  matchInFlightPromise = runConnect();
  return matchInFlightPromise;
}

export function syncLatestClientSnapshotToListeners(): RoomSnapshot | undefined {
  const snap = roomClientInstance?.snapshot;
  if (!snap) return undefined;
  if (roomClientInstance?.allocation) {
    cachedRoomAllocation = roomClientInstance.allocation;
  }
  recordObservedActionReceiptsFromSnapshot(snap);
  processSnapshotAgentPlayerView(snap, cachedRoomAllocation);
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

/**
 * Synchronizes UI listeners strictly from `RoomClient.snapshot` (never issuing a
 * side-channel raw HTTP `/state` fetch that could diverge from `RoomClient`'s
 * internal `expectedTick` baseline used by `sendAction`).
 */
export async function refreshRandseedRoomSnapshot(_force = false): Promise<{
  ok: boolean;
  disconnected: boolean;
  snapshot?: RoomSnapshot;
}> {
  if (typeof window === "undefined") return { ok: false, disconnected: false };
  const status = getRandseedRoomStatus();
  if (status === "reconnecting" || status === "connecting" || status === "matching") {
    return { ok: true, disconnected: false, snapshot: roomClientInstance?.snapshot };
  }
  if (status === "error" || status === "closed" || status === "idle") {
    return { ok: false, disconnected: true };
  }
  const allocation = getRandseedRoomAllocation();
  if (!allocation?.roomId || !roomClientInstance) {
    return { ok: false, disconnected: true };
  }
  const snapshot = syncLatestClientSnapshotToListeners();
  return { ok: Boolean(snapshot), disconnected: false, snapshot };
}
