import {
  buildOnlinePlayersList,
  disconnectRandseedRoom,
  getRandseedOnlinePlayersOrNull,
  matchRandseedRoom,
  sendRandseedRoomActionConfirmed,
  setRoomClientFactoryForTests,
} from "../../build/game-quality-exports.mjs";

/**
 * Game-bound driver for RandSeed's official `verifyRoomConnectionLifecycle` helper.
 * Drives the actual game Room controller (`roomSessionClient`), browser action
 * executor (`sendRandseedRoomActionConfirmed`), and roster projection
 * (`buildOnlinePlayersList`), substituting only the RoomClient transport double.
 */
export function createDriver() {
  let admissions = 0;
  let actions = 0;
  let disconnects = 0;
  let currentTransport = null;
  let previousTransport = null;
  let displayedSnapshotId = null;
  let lastOptions = null;

  disconnectRandseedRoom();

  setRoomClientFactoryForTests((options) => {
    lastOptions = { ...options };
    const sessionIndex = admissions + 1;
    const transport = {
      options,
      status: "idle",
      allocation: {
        roomId: `room-session-${sessionIndex}`,
        playerId: "seat-a",
        joinToken: "local-test-token",
      },
      snapshot: undefined,
      _players: null,
      tick: 0,
      async connect() {
        admissions += 1;
        this.status = "connecting";
        this.options.onStatusChange?.("connecting");
        return null;
      },
      disconnect() {
        disconnects += 1;
        this.status = "closed";
      },
      getPlayers() {
        return this._players;
      },
      async sendAction() {
        actions += 1;
        return {
          actionId: `transport_act_${actions}`,
          status: "applied",
        };
      },
      async readyForNextMatch() {
        return undefined;
      },
    };
    currentTransport = transport;
    return transport;
  });

  const onSnapshotUpdate = (state, _allocation, snapshot) => {
    const nextId =
      typeof state?.snapshotId === "string"
        ? state.snapshotId
        : typeof snapshot?.state?.snapshotId === "string"
          ? snapshot.state.snapshotId
          : null;
    if (nextId !== null) {
      displayedSnapshotId = nextId;
    }
  };

  const currentOnlineCount = () => {
    const roster = getRandseedOnlinePlayersOrNull();
    if (roster === null) return null;
    const selfId = currentTransport?.allocation?.playerId || "seat-a";
    const list = buildOnlinePlayersList(
      {},
      { id: selfId, name: "Player", balance: 10000, bonusBalance: 0, role: "player" },
      roster,
      null
    );
    return list.length;
  };

  const startSession = async () => {
    await matchRandseedRoom(onSnapshotUpdate);
  };

  return {
    async start() {
      await startSession();
    },
    async play() {
      await startSession();
    },
    async leave() {
      if (currentTransport) {
        previousTransport = currentTransport;
        currentTransport = null;
      }
      disconnectRandseedRoom();
      displayedSnapshotId = null;
    },
    async attemptAction() {
      await sendRandseedRoomActionConfirmed({
        action: "record_visit",
        tableId: "table_1",
      });
    },
    async emit(target, event) {
      const transport = target === "current" ? currentTransport : previousTransport;
      if (!transport) return;
      if (event.type === "status") {
        transport.status = event.status;
        transport.options.onStatusChange?.(event.status);
        return;
      }
      if (event.type === "snapshot") {
        transport.tick += 1;
        const snap = {
          scope: { gameId: "royal-blackjack", releaseId: "local" },
          matchId: transport.allocation.roomId,
          matchSeq: 1,
          tick: transport.tick,
          gameResult: event.phase === "ended" ? { over: true } : { over: false },
          state: {
            phase: event.phase,
            snapshotId: event.id,
            viewRev: transport.tick,
          },
          actionReceipts: [],
        };
        transport.snapshot = snap;
        transport.options.onSnapshot?.(snap);
        return;
      }
      if (event.type === "players") {
        transport._players = Array.isArray(event.players) ? event.players : null;
        transport.options.onPlayersChanged?.(transport._players ?? []);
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
    cleanup() {
      disconnectRandseedRoom();
      setRoomClientFactoryForTests(null);
      currentTransport = null;
      previousTransport = null;
      displayedSnapshotId = null;
    },
  };
}
