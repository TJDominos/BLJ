import {
  classifyAgentPlayerViewUpdate,
  createAgentPlayerTransition,
  readAgentPlayerView,
  type AgentPlayerTransition,
  type AgentPlayerView,
  type RoomMatch,
  type RoomSnapshot,
} from "@randseed/game-sdk";
import type { RoomAgentProof } from "./environment";

export type AgentPlayerViewStatus = "idle" | "ready" | "unavailable";

let latestAgentPlayerView: AgentPlayerView | null = null;
let latestAgentPlayerProof: RoomAgentProof | undefined = undefined;
let latestAgentPlayerViewStatus: AgentPlayerViewStatus = "idle";
let agentPlayerViewListeners: Array<
  (transition: AgentPlayerTransition | null, status: AgentPlayerViewStatus) => void
> = [];

export function markAgentPlayerViewUnavailable(): void {
  latestAgentPlayerViewStatus = "unavailable";
  for (const listener of agentPlayerViewListeners) {
    listener(null, latestAgentPlayerViewStatus);
  }
}

export function resetAgentPlayerViewState(): void {
  latestAgentPlayerView = null;
  latestAgentPlayerProof = undefined;
  latestAgentPlayerViewStatus = "idle";
}

export function processSnapshotAgentPlayerView(
  snapshot: RoomSnapshot,
  allocation?: RoomMatch
): void {
  if (snapshot.agentPlayerViewStatus === "unavailable") {
    markAgentPlayerViewUnavailable();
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
    if (update.kind !== "stale" && update.kind !== "duplicate") {
      latestAgentPlayerView = view;
      latestAgentPlayerProof = transition.proof;
    }
    latestAgentPlayerViewStatus = "ready";
    for (const listener of agentPlayerViewListeners) {
      listener(transition, latestAgentPlayerViewStatus);
    }
  } catch {
    markAgentPlayerViewUnavailable();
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
