import {
  RoomClientError,
  type RoomClient,
  type RoomClientOptions,
  type RoomConnectionStatus,
  type RoomPlayer,
  type RoomSnapshot,
} from "@randseed/game-sdk";
import { formatRoomErrorMessage } from "./actionConcurrency";

export type RoomClientFactory = (options: RoomClientOptions) => RoomClient;

let customRoomClientFactory: RoomClientFactory | null = null;

/**
 * Registers a local transport double factory for deterministic Room lifecycle
 * and receipt verification tests. Always null in production browser builds.
 */
export function setRoomClientFactoryForTests(
  factory: RoomClientFactory | null
): void {
  customRoomClientFactory = factory;
}

export function getCustomRoomClientFactory(): RoomClientFactory | null {
  return customRoomClientFactory;
}

export function hasCustomRoomClientFactory(): boolean {
  return customRoomClientFactory !== null;
}

export interface RoomClientCallbackBridge {
  isCurrentClient: (client: RoomClient | null) => boolean;
  isSuppressingStartupError: () => boolean;
  getConnectionStatus: () => RoomConnectionStatus;
  getEffectiveStatus: (client: RoomClient) => RoomConnectionStatus;
  hasActiveRoom: () => boolean;
  syncAllocation: () => void;
  clearPlayers: () => void;
  setPlayers: (players: RoomPlayer[]) => void;
  clearLastSnapshotKey: () => void;
  setIdleWindowPaused: (paused: boolean) => void;
  notifyStatus: (status: RoomConnectionStatus, error?: string | null) => void;
  markAgentViewUnavailable: () => void;
  deliverSnapshot: (snapshot: RoomSnapshot) => void;
}

export function createRoomClientEventCallbacks(
  getClient: () => RoomClient | null,
  bridge: RoomClientCallbackBridge
): Pick<
  RoomClientOptions,
  "onStatusChange" | "onError" | "onAgentPlayerViewUnavailable" | "onPlayersChanged" | "onSnapshot"
> {
  return {
    onStatusChange: (nextStatus) => {
      const client = getClient();
      if (!client || !bridge.isCurrentClient(client)) return;
      if (
        bridge.isSuppressingStartupError() &&
        (nextStatus === "error" || nextStatus === "closed")
      ) {
        return;
      }
      const prevStatus = bridge.getConnectionStatus();
      if (
        (prevStatus === "closed" || prevStatus === "error") &&
        nextStatus !== prevStatus
      ) {
        return;
      }
      bridge.syncAllocation();
      if (nextStatus !== "connected") {
        bridge.clearPlayers();
      }
      if (nextStatus === "idle") {
        bridge.setIdleWindowPaused(bridge.hasActiveRoom());
        bridge.clearLastSnapshotKey();
      } else {
        bridge.setIdleWindowPaused(false);
        if (nextStatus === "reconnecting" || nextStatus === "closed" || nextStatus === "error") {
          bridge.clearLastSnapshotKey();
        }
      }
      bridge.notifyStatus(nextStatus);
    },
    onError: (err) => {
      const client = getClient();
      if (!client || !bridge.isCurrentClient(client) || bridge.isSuppressingStartupError()) {
        return;
      }
      bridge.clearPlayers();
      const currentStatus = bridge.getEffectiveStatus(client);
      const isReconnecting =
        (err instanceof RoomClientError && err.code === "RECONNECTING") ||
        currentStatus === "reconnecting";
      if (isReconnecting) {
        bridge.clearLastSnapshotKey();
      }
      bridge.notifyStatus(
        isReconnecting ? "reconnecting" : "error",
        formatRoomErrorMessage(err, "Failed to connect to the online room.")
      );
    },
    onAgentPlayerViewUnavailable: () => {
      const client = getClient();
      if (!client || !bridge.isCurrentClient(client)) return;
      bridge.markAgentViewUnavailable();
    },
    onPlayersChanged: (players) => {
      const client = getClient();
      if (!client || !bridge.isCurrentClient(client)) return;
      const liveStatus = bridge.getEffectiveStatus(client);
      if (
        liveStatus === "closed" ||
        liveStatus === "error" ||
        liveStatus === "idle" ||
        liveStatus === "reconnecting"
      ) {
        return;
      }
      bridge.syncAllocation();
      if (Array.isArray(players)) {
        bridge.setPlayers(players);
      }
    },
    onSnapshot: (snapshot) => {
      const client = getClient();
      if (!client || !bridge.isCurrentClient(client)) return;
      try {
        bridge.deliverSnapshot(snapshot);
      } catch {
        // Ignore malformed snapshot frame
      }
    },
  };
}
