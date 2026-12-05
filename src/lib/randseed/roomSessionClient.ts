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
  fetchAuthoritativeRoomStateHttp,
  isSnapshotOlderThan,
  resolveRoomBaseUrl,
} from "./roomSnapshotHelpers";
import {
  getRuntimeClientInstance,
  initRandseedRuntime,
  waitForRuntimeHandshakeBeforeMatch,
} from "./runtimeShell";
import { ensureNetworkUrlStringNormalizers } from "../networkUrlNormalizer";

let roomClientInstance: RoomClient | null = null;
let roomConnectionStatus: RoomConnectionStatus = "idle";
let roomConnectionError: string | null = null;
let cachedRoomPlayers: RoomPlayer[] = [];
let cachedRoomAllocation: RoomMatch | undefined = undefined;
let latestRawSnapshot: RoomSnapshot | undefined = undefined;
let lastDeliveredSnapshotKey: string | null = null;
let lastSnapshotReceivedAtMs = 0;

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
  const snapPlayers = (snapshot ?? latestRawSnapshot)?.players;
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
    resetAgentPlayerViewState();
    indeterminateActionsByKey.clear();
    settledActionReceiptsById.clear();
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
    refreshSession: async () => {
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
          snapshotListener(nextState, cachedRoomAllocation, snapshot, players);
        }
      } else if (playersChangedListener && Array.isArray(players)) {
        playersChangedListener(players);
      }
      return { allocation: cachedRoomAllocation, snapshot, players };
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

export function syncLatestClientSnapshotToListeners(): RoomSnapshot | undefined {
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

let refreshInFlightPromise: Promise<{
  ok: boolean;
  disconnected: boolean;
  snapshot?: RoomSnapshot;
}> | null = null;
let lastHttpRefreshAtMs = 0;

export async function refreshRandseedRoomSnapshot(force = false): Promise<{
  ok: boolean;
  disconnected: boolean;
  snapshot?: RoomSnapshot;
}> {
  if (typeof window === "undefined") return { ok: false, disconnected: false };
  const status = getRandseedRoomStatus();
  if (status === "reconnecting" || status === "connecting" || status === "matching") {
    return { ok: true, disconnected: false, snapshot: latestRawSnapshot };
  }
  const allocation = getRandseedRoomAllocation();
  if (!allocation?.roomId) return { ok: false, disconnected: true };
  if (refreshInFlightPromise) return refreshInFlightPromise;
  const now = Date.now();
  if (!force && now - lastHttpRefreshAtMs < 800) {
    return { ok: true, disconnected: false, snapshot: latestRawSnapshot };
  }
  lastHttpRefreshAtMs = now;

  refreshInFlightPromise = (async () => {
    try {
      ensureNetworkUrlStringNormalizers();
      const fetched = await fetchAuthoritativeRoomStateHttp(allocation);
      if (!fetched.ok || !fetched.snapshot) return fetched;
      const nextSnap = fetched.snapshot;
      if (isSnapshotOlderThan(nextSnap, latestRawSnapshot)) {
        return { ok: true, disconnected: false, snapshot: latestRawSnapshot };
      }
      latestRawSnapshot = nextSnap;
      lastSnapshotReceivedAtMs = Date.now();
      recordObservedActionReceiptsFromSnapshot(nextSnap);
      processSnapshotAgentPlayerView(nextSnap, cachedRoomAllocation);
      const players = readSafeRoomPlayers(roomClientInstance, nextSnap);
      const snapKey = getSnapshotKey(nextSnap, players);
      if (snapKey !== lastDeliveredSnapshotKey) {
        const nextState = extractSnapshotState(nextSnap);
        if (nextState && snapshotListener) {
          lastDeliveredSnapshotKey = snapKey;
          snapshotListener(nextState, cachedRoomAllocation, nextSnap, players);
        }
      }
      return { ok: true, disconnected: false, snapshot: nextSnap };
    } catch {
      const cur = getRandseedRoomStatus();
      return { ok: false, disconnected: cur === "error" || cur === "closed" };
    } finally {
      refreshInFlightPromise = null;
    }
  })();

  return refreshInFlightPromise;
}
