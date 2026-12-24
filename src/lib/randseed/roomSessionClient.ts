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
  createRoomClientEventCallbacks,
  getCustomRoomClientFactory,
  hasCustomRoomClientFactory,
} from "./roomClientFactory";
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
  isTerminalClosedSnapshot,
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
let cachedRoomPlayers: RoomPlayer[] | null = null;
let cachedRoomAllocation: RoomMatch | undefined = undefined;
let lastDeliveredSnapshotKey: string | null = null;
let lastSnapshotReceivedAtMs = 0;
let suppressTransientStartupError = false;
let idleWindowPaused = false;
let disconnectGeneration = 0;

let joinDiagnosticSink: ((error: RoomJoinDiagnosticError) => void) | null = null;

export const registerJoinDiagnosticSink = (sink: (error: RoomJoinDiagnosticError) => void): void => {
  joinDiagnosticSink = sink;
};
export const getRoomClientInstanceInternal = (): RoomClient | null => roomClientInstance;
export const getLastSnapshotReceivedAtMs = (): number => lastSnapshotReceivedAtMs;
export const getCurrentRoomEpoch = (): number => roomLifecycle.getRoomEpoch();
export const getActiveRoomId = (): string | null => roomLifecycle.getActiveRoomId();
export const hasAuthoritativeSnapshotForConnection = (): boolean =>
  roomLifecycle.hasAuthoritativeSnapshotForConnection();
export const isActionEpochCurrent = (
  capturedEpoch: number,
  capturedRoomId: string,
  liveRoomId?: string | null
): boolean => roomLifecycle.isActionEpochCurrent(capturedEpoch, capturedRoomId, liveRoomId);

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
  cachedRoomPlayers = null;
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

function getEffectiveRoomStatus(room: RoomClient | null): RoomConnectionStatus {
  if (roomConnectionStatus === "closed" || roomConnectionStatus === "error") {
    return roomConnectionStatus;
  }
  return room?.status ?? roomConnectionStatus;
}

export function readSafeRoomPlayers(
  room: RoomClient | null,
  snapshot?: RoomSnapshot
): RoomPlayer[] | null {
  const status = getEffectiveRoomStatus(room);
  if (status === "closed" || status === "error" || status === "idle" || status === "reconnecting") {
    return null;
  }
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

function getSnapshotKey(snapshot: RoomSnapshot, players?: RoomPlayer[] | null): string {
  const allocRoomId =
    cachedRoomAllocation?.roomId ?? roomClientInstance?.allocation?.roomId ?? "";
  const allocPlayerId =
    cachedRoomAllocation?.playerId ?? roomClientInstance?.allocation?.playerId ?? "";
  return `${allocRoomId}:${buildSnapshotKey(snapshot, allocPlayerId, players ?? undefined)}`;
}

export const getRandseedOnlinePlayersOrNull = (): RoomPlayer[] | null =>
  readSafeRoomPlayers(roomClientInstance);
export const getRandseedOnlinePlayers = (): RoomPlayer[] =>
  readSafeRoomPlayers(roomClientInstance) ?? [];

export function getRandseedCurrentPlayerProfile(playerIdOverride?: string): RoomPlayer | null {
  const targetId =
    playerIdOverride || cachedRoomAllocation?.playerId || roomClientInstance?.allocation?.playerId || "";
  if (!targetId) return null;
  return (readSafeRoomPlayers(roomClientInstance) ?? []).find((p) => p.playerId === targetId) || null;
}

export const isRandseedRoomConnected = (): boolean =>
  Boolean(
    roomClientInstance &&
      roomLifecycle.canDispatchAction(
        getEffectiveRoomStatus(roomClientInstance),
        Boolean(roomClientInstance.snapshot)
      )
  );
export const getRandseedRoomStatus = (): RoomConnectionStatus =>
  getEffectiveRoomStatus(roomClientInstance);
export const isRandseedRoomIdlePaused = (): boolean =>
  idleWindowPaused && getRandseedRoomStatus() === "idle";
export const getRandseedRoomError = (): string | null => roomConnectionError;
export function getRandseedRoomAllocation(): RoomMatch | undefined {
  if (roomClientInstance?.allocation) cachedRoomAllocation = roomClientInstance.allocation;
  return cachedRoomAllocation;
}
export const getRandseedRoomSnapshot = (): RoomSnapshot | undefined => roomClientInstance?.snapshot;

export function disconnectRandseedRoom(): void {
  disconnectGeneration += 1;
  matchInFlightPromise = null;
  suppressTransientStartupError = false;
  idleWindowPaused = false;
  roomLifecycle.resetOnDisconnect();
  const prevClient = roomClientInstance;
  roomClientInstance = null;
  if (prevClient) {
    prevClient.disconnect();
  }
  cachedRoomAllocation = undefined;
  lastSnapshotReceivedAtMs = 0;
  clearRoomSessionArtifacts();
  notifyRoomStatusChange("idle", null);
}

function deliverAuthoritativeSnapshot(snapshot: RoomSnapshot): void {
  const liveStatus = getEffectiveRoomStatus(roomClientInstance);
  if (liveStatus === "error") {
    return;
  }
  if (liveStatus === "closed" && !isTerminalClosedSnapshot(snapshot)) {
    return;
  }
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
  const players = liveStatus === "closed" ? null : readSafeRoomPlayers(roomClientInstance, snapshot);
  const nextState = extractSnapshotState(snapshot);
  const snapKey = getSnapshotKey(snapshot, players);
  if (nextState && snapshotListener) {
    if (snapKey !== lastDeliveredSnapshotKey || !roomLifecycle.hasAuthoritativeSnapshotForConnection()) {
      lastDeliveredSnapshotKey = snapKey;
      snapshotListener(nextState, cachedRoomAllocation, snapshot, players ?? undefined);
    }
    if (liveStatus !== "closed") {
      roomLifecycle.markAuthoritativeSnapshotApplied(roomEpoch);
    }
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
  if (typeof window === "undefined" && !hasCustomRoomClientFactory()) return null;
  ensureNetworkUrlStringNormalizers();
  if (roomClientInstance) return roomClientInstance;

  lastDeliveredSnapshotKey = null;
  let client: RoomClient | null = null;
  const callbacks = createRoomClientEventCallbacks(() => client, {
    isCurrentClient: (candidate) => Boolean(candidate && roomClientInstance === candidate),
    isSuppressingStartupError: () => suppressTransientStartupError,
    getConnectionStatus: () => roomConnectionStatus,
    getEffectiveStatus: (candidate) => getEffectiveRoomStatus(candidate),
    hasActiveRoom: () => roomLifecycle.getActiveRoomId() !== null,
    syncAllocation: syncLiveAllocationAndDetectReplacement,
    clearPlayers: () => {
      cachedRoomPlayers = null;
    },
    setPlayers: (players) => {
      cachedRoomPlayers = players;
      playersChangedListener?.(players);
    },
    clearLastSnapshotKey: () => {
      lastDeliveredSnapshotKey = null;
    },
    setIdleWindowPaused: (paused) => {
      idleWindowPaused = paused;
    },
    notifyStatus: notifyRoomStatusChange,
    markAgentViewUnavailable: markAgentPlayerViewUnavailable,
    deliverSnapshot: deliverAuthoritativeSnapshot,
  });
  const customFactory = getCustomRoomClientFactory();
  client = customFactory
    ? customFactory({
        ...(joinDiagnosticSink ? { onJoinDiagnosticError: joinDiagnosticSink } : {}),
        ...callbacks,
        baseUrl: "./",
        cloneSnapshots: false,
        observationProtocol: 2,
      })
    : new RoomClient({
        ...(joinDiagnosticSink ? { onJoinDiagnosticError: joinDiagnosticSink } : {}),
        ...callbacks,
        baseUrl: "./",
        cloneSnapshots: false,
        observationProtocol: 2,
      });
  roomClientInstance = client;

  return roomClientInstance;
}

let matchInFlightPromise: Promise<MatchRoomResult | null> | null = null;

function resetClosedClient(client: RoomClient): void {
  const effectiveStatus = getEffectiveRoomStatus(client);
  if (effectiveStatus !== "closed" && effectiveStatus !== "error") return;
  client.disconnect();
  roomLifecycle.resetOnDisconnect();
  cachedRoomAllocation = undefined;
  roomConnectionStatus = "idle";
  clearRoomSessionArtifacts();
}

export async function matchRandseedRoom(
  onSnapshotUpdate?: SnapshotUpdateHandler,
  onPlayersUpdate?: (players: RoomPlayer[]) => void
): Promise<MatchRoomResult | null> {
  if (typeof window === "undefined" && !hasCustomRoomClientFactory()) return null;
  if (onSnapshotUpdate) snapshotListener = onSnapshotUpdate;
  if (onPlayersUpdate) playersChangedListener = onPlayersUpdate;
  if (matchInFlightPromise) return matchInFlightPromise;

  const startDisconnectGen = disconnectGeneration;
  let activePromise: Promise<MatchRoomResult | null> | null = null;
  const runConnect = async () => {
    try {
      ensureNetworkUrlStringNormalizers();
      await waitForRuntimeHandshakeBeforeMatch();
      if (disconnectGeneration !== startDisconnectGen) return null;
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

      if (!snapshot || disconnectGeneration !== startDisconnectGen) {
        return null;
      }

      const authoritativeSnap = roomClientInstance?.snapshot ?? snapshot;
      deliverAuthoritativeSnapshot(authoritativeSnap);
      const finalStatus = roomClientInstance?.status === "closed" ? "closed" : "connected";
      notifyRoomStatusChange(finalStatus, null);
      const players = readSafeRoomPlayers(roomClientInstance, authoritativeSnap);
      return { allocation: cachedRoomAllocation, snapshot: authoritativeSnap, players: players ?? undefined };
    } catch (err: unknown) {
      if (disconnectGeneration !== startDisconnectGen) {
        return null;
      }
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
      if (disconnectGeneration === startDisconnectGen) {
        suppressTransientStartupError = false;
      }
      if (matchInFlightPromise === activePromise) {
        matchInFlightPromise = null;
      }
    }
  };

  activePromise = runConnect();
  matchInFlightPromise = activePromise;
  return activePromise;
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
