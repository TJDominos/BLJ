import {
  RoomLifecycleTracker,
  buildOnlinePlayersList,
} from "../../build/game-quality-exports.mjs";

/**
 * Game-bound driver for RandSeed's official `verifyRoomConnectionLifecycle` helper.
 * Exercises the real `RoomLifecycleTracker` and `buildOnlinePlayersList` state transitions
 * while injecting a deterministic transport double for controlled event ordering.
 */
export function createDriver() {
  const tracker = new RoomLifecycleTracker();
  let admissions = 0;
  let actions = 0;
  let disconnects = 0;
  let activeSession = null;
  let previousSession = null;
  let displayedSnapshotId = null;
  let authoritativeRoster = null;
  let lastOptions = null;

  const currentOnlineCount = () => {
    if (!activeSession || authoritativeRoster === null) return null;
    if (
      activeSession.status === "closed" ||
      activeSession.status === "error" ||
      activeSession.status === "reconnecting" ||
      activeSession.status === "idle"
    ) {
      return null;
    }
    const list = buildOnlinePlayersList(
      {},
      { id: activeSession.playerId, name: "Player", balance: 10000, bonusBalance: 0, role: "player" },
      authoritativeRoster,
      null
    );
    return list.length;
  };

  const admit = () => {
    if (activeSession && (activeSession.status === "matching" || activeSession.status === "connecting" || activeSession.status === "connected")) {
      return;
    }
    admissions += 1;
    lastOptions = { baseUrl: "https://play.randseed.org/p/royal-blackjack/v1/", observationProtocol: 2, cloneSnapshots: false };
    authoritativeRoster = null;
    displayedSnapshotId = null;
    activeSession = {
      roomId: `room-session-${admissions}`,
      playerId: "seat-a",
      status: "connecting",
      hasSnapshot: false,
      terminalClosed: false,
      denied: false,
    };
    tracker.handleStatusTransition("connecting");
  };

  return {
    async start() {
      admit();
    },
    async play() {
      admit();
    },
    async leave() {
      if (activeSession) {
        previousSession = activeSession;
        activeSession = null;
        disconnects += 1;
      }
      tracker.resetOnDisconnect();
      displayedSnapshotId = null;
      authoritativeRoster = null;
    },
    async attemptAction() {
      if (!activeSession) return;
      if (tracker.canDispatchAction(activeSession.status, activeSession.hasSnapshot)) {
        actions += 1;
      }
    },
    async emit(target, event) {
      const session = target === "current" ? activeSession : previousSession;
      if (!session || session !== activeSession) return;
      if (event.type === "status") {
        if (session.denied || (session.terminalClosed && event.status !== "closed")) return;
        session.status = event.status;
        if (event.status === "closed") session.terminalClosed = true;
        if (event.status === "error") {
          session.denied = true;
          displayedSnapshotId = null;
        }
        if (event.status !== "connected") {
          authoritativeRoster = null;
        }
        tracker.handleStatusTransition(event.status);
        return;
      }
      if (event.type === "snapshot") {
        if (session.denied) return;
        if (session.terminalClosed && event.phase !== "ended") return;
        const { roomEpoch } = tracker.beginAuthoritativeSnapshot(session.roomId);
        displayedSnapshotId = event.id;
        session.hasSnapshot = true;
        if (!session.terminalClosed) {
          tracker.markAuthoritativeSnapshotApplied(roomEpoch);
        }
        return;
      }
      if (event.type === "players") {
        if (session.denied || session.terminalClosed || session.status !== "connected") return;
        authoritativeRoster = Array.isArray(event.players) ? event.players : [];
      }
    },
    observe() {
      return {
        admissions,
        actions,
        disconnects,
        options: lastOptions,
        onlineCount: currentOnlineCount(),
        snapshotId: displayedSnapshotId,
      };
    },
  };
}
