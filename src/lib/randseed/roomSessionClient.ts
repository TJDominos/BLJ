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
  tryRefreshRuntimeRoomSession,
  waitForRuntimeHandshakeBeforeMatch,
} from "./runtimeShell";
import { ensureNetworkUrlStringNormalizers } from "../networkUrlNormalizer";
import { connectRoomWithStartupRetries } from "./roomConnectRetryPolicy";
import {
  RoomLifecycleTracker,
  type RoomReplacementEvent,
} from "./roomLifecycleState";

export { isRetryableStartupConnectError } from "./roomConnectRetryPolicy";
export type { RoomReplacementEvent } from "./roomLifecycleState";

const roomLifecycle = new RoomLifecycleTracker();

let roomClientInstance: RoomClient | null = null;
let roomConnectionStatus: RoomConnectionStatus = "idle";
let roomConnectionError: string | null = null;
let cachedRoomPlayers: RoomPlayer[] = [];
let cachedRoomAllocation: RoomMatch | undefined = undefined;
let lastDeliveredSnapshotKey: string | null = null;
let lastSnapshotReceivedAtMs = 0;
let suppressTransientStartupError = false;
let idleWindowPaused = false;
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

export function getCurrentRoomEpoch(): number {
  return roomLifecycle.getRoomEpoch();
}

export function getActiveRoomId(): string | null {
  return roomLifecycle.getActiveRoomId();
}

export function hasAuthoritativeSnapshotForConnection(): boolean {
  return roomLifecycle.hasAuthoritativeSnapshotForConnection();
}

export function isActionEpochCurrent(
  capturedEpoch: number,
  capturedRoomId: string,
  liveRoomId?: string | null
): boolean {
  return roomLifecycle.isActionEpochCurrent(capturedEpoch, capturedRoomId, liveRoomId);
}

type SnapshotUpdateHandler = (
  state: Record<string, unknown>,
  allocation?: RoomMatch,
  snapshot?: RoomSnapshot,
  players?: RoomPlayer[]
) => void;
type MatchRoomResult = {
  allocation?: RoomMatch;
  snapshot?: RoomSnapshot;
  players?: RoomPlayer[];
};

let snapshotListener: SnapshotUpdateHandler | null = null;
let playersChangedListener: ((players: RoomPlayer[]) => void) | null = null;
let statusListeners: Array<(status: RoomConnectionStatus, error: string | null) => void> = [];
let roomReplacedListeners: Array<(event: RoomReplacementEvent) => void> = [];

function clearRoomSessionArtifacts(): void {
  cachedRoomPlayers = [];
  lastDeliveredSnapshotKey = null;
  resetAgentPlayerViewState();
  indeterminateActionsByKey.clear();
  settledActionReceiptsById.clear();
}

function handleDetectedRoomReplacement(event: RoomReplacementEvent): void {
  clearRoomSessionArtifacts();
  for (const listener of roomReplacedListeners) {
    try {
      listener(event);
    } catch {
      // Keep failover cleanup resilient to listener errors
    }
  }
}

export function onRandseedRoomReplaced(
  listener: (event: RoomReplacementEvent) => void
): () => void {
  roomReplacedListeners.push(listener);
  return () => {
    roomReplacedListeners = roomReplacedListeners.filter((l) => l !== listener);
  };
}

function notifyRoomStatusChange(
  nextStatus: RoomConnectionStatus,
  errorMessage: string | null = null
): void {
  roomLifecycle.handleStatusTransition(nextStatus);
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
  const allocRoomId =
    cachedRoomAllocation?.roomId ?? roomClientInstance?.allocation?.roomId ?? "";
  const allocPlayerId =
    cachedRoomAllocation?.playerId ?? roomClientInstance?.allocation?.playerId ?? "";
  return `${allocRoomId}:${buildSnapshotKey(snapshot, allocPlayerId, players)}`;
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
  return Boolean(
    roomClientInstance &&
      roomLifecycle.canDispatchAction(
        roomClientInstance.status,
        Boolean(roomClientInstance.snapshot)
      )
  );
}

export function getRandseedRoomStatus(): RoomConnectionStatus {
  return roomClientInstance?.status ?? roomConnectionStatus;
}

export function isRandseedRoomIdlePaused(): boolean {
  return idleWindowPaused && getRandseedRoomStatus() === "idle";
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
  idleWindowPaused = false;
  roomLifecycle.resetOnDisconnect();
  if (roomClientInstance) {
    roomClientInstance.disconnect();
    cachedRoomAllocation = undefined;
    lastSnapshotReceivedAtMs = 0;
    clearRoomSessionArtifacts();
  }
}

function deliverAuthoritativeSnapshot(snapshot: RoomSnapshot): void {
  lastSnapshotReceivedAtMs = Date.now();
  if (roomClientInstance?.allocation) {
    cachedRoomAllocation = roomClientInstance.allocation;
  }
  const liveRoomId = cachedRoomAllocation?.roomId;
  const { replacement, roomEpoch } = roomLifecycle.beginAuthoritativeSnapshot(liveRoomId);
  if (replacement) {
    handleDetectedRoomReplacement(replacement);
  }
  recordObservedActionReceiptsFromSnapshot(snapshot);
  processSnapshotAgentPlayerView(snapshot, cachedRoomAllocation);
  const players = readSafeRoomPlayers(roomClientInstance, snapshot);
  const nextState = extractSnapshotState(snapshot);
  const snapKey = getSnapshotKey(snapshot, players);
  if (nextState && snapshotListener) {
    if (snapKey !== lastDeliveredSnapshotKey || !roomLifecycle.hasAuthoritativeSnapshotForConnection()) {
      lastDeliveredSnapshotKey = snapKey;
      snapshotListener(nextState, cachedRoomAllocation, snapshot, players);
    }
    roomLifecycle.markAuthoritativeSnapshotApplied(roomEpoch);
  } else if (playersChangedListener && Array.isArray(players)) {
    playersChangedListener(players);
  }
}

function syncLiveAllocationAndDetectReplacement(): void {
  if (!roomClientInstance?.allocation) return;
  cachedRoomAllocation = roomClientInstance.allocation;
  const replacement = roomLifecycle.detectRoomReplacement(cachedRoomAllocation.roomId);
  if (replacement) {
    handleDetectedRoomReplacement(replacement);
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
    observationProtocol: 2,
    cloneSnapshots: false,
    ...(joinDiagnosticSink ? { onJoinDiagnosticError: joinDiagnosticSink } : {}),
    onStatusChange: (nextStatus) => {
      if (suppressTransientStartupError && (nextStatus === "error" || nextStatus === "closed")) {
        return;
      }
      syncLiveAllocationAndDetectReplacement();
      if (nextStatus === "idle") {
        idleWindowPaused = roomLifecycle.getActiveRoomId() !== null;
        lastDeliveredSnapshotKey = null;
      } else {
        idleWindowPaused = false;
        if (nextStatus === "reconnecting") {
          lastDeliveredSnapshotKey = null;
        }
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
      if (isReconnecting) {
        lastDeliveredSnapshotKey = null;
      }
      notifyRoomStatusChange(
        isReconnecting ? "reconnecting" : "error",
        formatRoomErrorMessage(err, "Failed to connect to the online room.")
      );
    },
    onAgentPlayerViewUnavailable: () => {
      markAgentPlayerViewUnavailable();
    },
    onPlayersChanged: (players) => {
      syncLiveAllocationAndDetectReplacement();
      if (Array.isArray(players)) {
        cachedRoomPlayers = players;
        playersChangedListener?.(players);
      }
    },
    onSnapshot: (snapshot) => {
      try {
        deliverAuthoritativeSnapshot(snapshot);
      } catch {
        // Ignore malformed snapshot frame
      }
    },
  });

  return roomClientInstance;
}

let matchInFlightPromise: Promise<MatchRoomResult | null> | null = null;

function resetClosedClient(client: RoomClient): void {
  if (client.status !== "closed") return;
  client.disconnect();
  roomLifecycle.resetOnDisconnect();
  cachedRoomAllocation = undefined;
  clearRoomSessionArtifacts();
}

export async function matchRandseedRoom(
  onSnapshotUpdate?: SnapshotUpdateHandler,
  onPlayersUpdate?: (players: RoomPlayer[]) => void
): Promise<MatchRoomResult | null> {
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
        client.status === "matching" ||
        (client.status === "idle" && idleWindowPaused)
      ) {
        return null;
      }

      resetClosedClient(client);

      const startDisconnectGen = disconnectGeneration;
      const snapshot = await connectRoomWithStartupRetries({
        client,
        isAborted: () => disconnectGeneration !== startDisconnectGen,
        setSuppressTransientError: (suppress) => {
          suppressTransientStartupError = suppress;
        },
        resetBeforeRetry: () => resetClosedClient(client),
        refreshAuthSession: tryRefreshRuntimeRoomSession,
        notifyMatching: () => notifyRoomStatusChange("matching", null),
      });

      if (!snapshot) {
        return null;
      }

      const authoritativeSnap = roomClientInstance?.snapshot ?? snapshot;
      deliverAuthoritativeSnapshot(authoritativeSnap);
      const finalStatus = roomClientInstance?.status === "closed" ? "closed" : "connected";
      notifyRoomStatusChange(finalStatus, null);
      const players = readSafeRoomPlayers(roomClientInstance, authoritativeSnap);
      return { allocation: cachedRoomAllocation, snapshot: authoritativeSnap, players };
    } catch (err: unknown) {
      suppressTransientStartupError = false;
      const currentStatus = roomClientInstance?.status;
      if (err instanceof RoomClientError && err.code === "NOT_CONNECTED" && currentStatus === "idle") {
        idleWindowPaused = roomLifecycle.getActiveRoomId() !== null;
        notifyRoomStatusChange("idle", null);
        return null;
      }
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
  deliverAuthoritativeSnapshot(snap);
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
  if (
    status === "reconnecting" ||
    status === "connecting" ||
    status === "matching" ||
    (status === "idle" && idleWindowPaused)
  ) {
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
