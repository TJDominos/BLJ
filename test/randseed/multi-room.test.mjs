import {
  RoomLifecycleTracker,
  buildOnlinePlayersList,
  computePlayerTotalAccountCoinsInRoom,
  flushPlayerStandingToPlatformDataAsync,
  persistRoomWalletsToDurableStore,
  registerLocalPlatformDataFetchInterceptor,
  resolvePreferredPlayerName,
  royalBlackjackGameServer,
} from "../../build/game-quality-exports.mjs";
import { verifyRoomConnectionLifecycle } from "./support/room-connection.mjs";
import { createDriver } from "./bind-room-driver.mjs";
import {
  clearTestInterceptors,
  createOfflinePlatformDouble,
  resetAllInMemoryLedgers,
} from "./cloudMock.mjs";

export default async function multiRoom({ assert, capabilities, skip }) {
  if (!capabilities.includes("persistence") && !capabilities.includes("room")) return skip();

  // 0. Official RandSeed Room connection lifecycle verification (entry, observationProtocol: 2,
  //    authoritative roster null/2/0, reconnect order, room switch, stale events, terminal closed, denial)
  let activeRoomDriver = null;
  try {
    await verifyRoomConnectionLifecycle(
      { assert, skip },
      {
        entry: "automatic",
        targetProtocol: 2,
        createDriver: () => {
          activeRoomDriver = createDriver();
          return activeRoomDriver;
        },
      }
    );
  } finally {
    activeRoomDriver?.cleanup();
  }

  // 0b. Public Room roster profile display (displayName, avatarUrl, allocation.playerId, guest fallback, no phantom seats)
  const sampleTables = {
    table_1: {
      id: "table_1",
      name: "VIP Table",
      status: "playing",
      houseId: "system",
      houseName: "Royal House",
      settings: { mode: "regular", maxSeats: 5 },
      seats: [
        { seatIndex: 0, userId: "seat_roster_a", name: "SeatOldName", avatar: "", hand: { bet: 100 } },
        { seatIndex: 1, userId: "seat_phantom_not_in_roster", name: "GhostSeat", avatar: "", hand: null },
      ],
    },
  };
  const rosterEntries = buildOnlinePlayersList(
    sampleTables,
    { id: "seat_roster_a", name: "Player", balance: 10000, bonusBalance: 0, role: "player" },
    [
      { playerId: "seat_roster_a", displayName: "Alice Royal", avatarUrl: "https://cdn.example/alice.png", isGameCreator: true },
      { playerId: "seat_guest_b" },
    ],
    null
  );
  assert.equal(rosterEntries.length, 2);
  assert.equal(rosterEntries[0].name, "Alice Royal");
  assert.equal(rosterEntries[0].avatar, "https://cdn.example/alice.png");
  assert.equal(rosterEntries[0].isGameCreator, true);
  assert.equal(rosterEntries[0].tableId, "table_1");
  assert.equal(rosterEntries[1].userId, "seat_guest_b");
  assert.ok(rosterEntries[1].name.length > 0);
  assert.equal(rosterEntries.some((p) => p.userId === "seat_phantom_not_in_roster"), false);
  assert.equal(buildOnlinePlayersList(sampleTables, { id: "seat_roster_a", name: "Alice" }, [], null).length, 0);
  assert.equal(buildOnlinePlayersList(sampleTables, { id: "seat_roster_a", name: "Alice" }, null, null).length, 0);
  assert.equal(resolvePreferredPlayerName({ playerId: "seat_roster_a", sdkName: "Alice Royal", serverName: "Old" }), "Alice Royal");

  clearTestInterceptors();
  resetAllInMemoryLedgers();
  const pid = "seat_multi_a";
  const otherPid = "seat_multi_b";
  const cloud = createOfflinePlatformDouble({
    [pid]: { walletCoins: 40_000, revision: 6 },
    [otherPid]: { walletCoins: 12_000, revision: 4 },
  });
  registerLocalPlatformDataFetchInterceptor(cloud.interceptor);

  try {
    // 1. Mid-hand locked stake preservation on reconnect
    const room1 = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_m1",
      matchSeq: 1,
      players: [pid, otherPid],
      options: { randomSeed: "2".repeat(64) },
    });
    const midHand = structuredClone(room1.state);
    midHand.phase = "playing";
    midHand.walletCoins[pid] = 39_500;
    midHand.balances[pid] = 39_500;
    midHand.seats[0] = {
      seatIndex: 0,
      playerId: pid,
      isReady: true,
      hand: {
        cards: [],
        bet: 500,
        insuranceBet: 0,
        sideBets: { pair: 0, twentyOnePlusThree: 0 },
        sideBetPairWon: 0,
        sideBetPlus3Won: 0,
        status: "playing",
        score: 14,
      },
    };
    const reconnected = await royalBlackjackGameServer.onPlayerJoin(pid, midHand, [pid, otherPid]);
    assert.equal(reconnected.state.walletCoins[pid], 39_500);
    assert.equal(computePlayerTotalAccountCoinsInRoom(reconnected.state, pid), 40_000);

    // 2. Player leaves Room 1, wins in Room 2, Room 1 ticks without overwriting Room 2 cloud balance
    const leftRoom1 = await royalBlackjackGameServer.onPlayerLeave(pid, room1.state, [otherPid]);
    const room2 = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_m2",
      matchSeq: 1,
      players: [pid],
      options: { randomSeed: "3".repeat(64) },
    });
    room2.state.walletCoins[pid] = 41_200;
    room2.state.balances[pid] = 41_200;
    persistRoomWalletsToDurableStore(room2.state, [pid]);
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 41_200);

    resetAllInMemoryLedgers();
    const room1Tick = await royalBlackjackGameServer.tick(
      {
        tick: 1,
        elapsedSeconds: 1,
        serverTimeMs: 1_760_000_050_000,
        inputs: [{ playerId: otherPid, data: { action: "record_visit", tableId: "table_1" } }],
      },
      leftRoom1.state,
      [otherPid]
    );
    await flushPlayerStandingToPlatformDataAsync(pid);
    assert.equal(cloud.getStandingWallet(pid), 41_200);

    // Rejoining Room 1 refreshes latest 41,200 from cloud
    const rejoinRoom1 = await royalBlackjackGameServer.onPlayerJoin(pid, room1Tick.state, [otherPid, pid]);
    assert.equal(rejoinRoom1.state.walletCoins[pid], 41_200);

    // 3. Test BOTH readiness/snapshot event orders on RoomLifecycleTracker
    const orderA = new RoomLifecycleTracker();
    orderA.handleStatusTransition("connected");
    assert.equal(orderA.canDispatchAction("connected", true), false);
    const snapA = orderA.beginAuthoritativeSnapshot("room-order-a");
    orderA.markAuthoritativeSnapshotApplied(snapA.roomEpoch);
    assert.equal(orderA.canDispatchAction("connected", true), true);

    const orderB = new RoomLifecycleTracker();
    const snapB = orderB.beginAuthoritativeSnapshot("room-order-b");
    orderB.markAuthoritativeSnapshotApplied(snapB.roomEpoch);
    assert.equal(orderB.canDispatchAction("connecting", true), false);
    orderB.handleStatusTransition("connected");
    assert.equal(orderB.canDispatchAction("connected", true), true);

    // 4. Fault room replacement fences old epoch and terminal closed keeps input locked after final snapshot
    const prevEpoch = orderA.getRoomEpoch();
    const replaced = orderA.beginAuthoritativeSnapshot("room-order-a-replacement");
    assert.ok(replaced.replacement !== null);
    assert.ok(replaced.roomEpoch > prevEpoch);
    orderA.markAuthoritativeSnapshotApplied(prevEpoch);
    assert.equal(orderA.canDispatchAction("connected", true), false);
    orderA.markAuthoritativeSnapshotApplied(replaced.roomEpoch);
    assert.equal(orderA.canDispatchAction("connected", true), true);

    orderA.handleStatusTransition("closed");
    const finalSnap = orderA.beginAuthoritativeSnapshot("room-order-a-replacement");
    orderA.markAuthoritativeSnapshotApplied(finalSnap.roomEpoch);
    assert.equal(orderA.canDispatchAction("closed", true), false);
  } finally {
    clearTestInterceptors();
    resetAllInMemoryLedgers();
  }
}
