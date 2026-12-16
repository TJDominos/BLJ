import crypto from "node:crypto";
import {
  deriveRoomPlayerViews,
  royalBlackjackGameServer,
} from "../royalBlackjackRoomServer";
import {
  buildRoomScope,
  localCreatorFlagsByPlayer,
  sanitizeSdkAvatarUrl,
  sanitizeSdkDisplayName,
} from "./localAuthHelpers";
import {
  accumulateResultUnitsIntoMatchStats,
  persistCompletedMatchArchive,
  persistedPlayerDailyClaims,
  persistedPlayerWallets,
  syncRoomWalletsToPersistentStore,
} from "./localDiskPersistence";
import {
  type HostedRoomInstance,
  type LocalActionReceipt,
  broadcastRoomSnapshot,
  buildRoomResumeEnvelopeV2,
  buildRoomSnapshotEnvelopeV2,
  buildRoomSnapshotFrame,
  encodeWsControlFrame,
  encodeWsTextFrame,
  issueLocalObservationGrant,
  resolveLocalObservationGrantRecord,
} from "./localWsCodec";

export {
  type HostedRoomInstance,
  type LocalActionReceipt,
  broadcastRoomSnapshot,
  buildRoomResumeEnvelopeV2,
  buildRoomSnapshotEnvelopeV2,
  buildRoomSnapshotFrame,
  encodeWsControlFrame,
  encodeWsTextFrame,
  issueLocalObservationGrant,
  resolveLocalObservationGrantRecord,
};

export const hostedRoomInstances = new Map<string, HostedRoomInstance>();

export const getElapsedSeconds = (inst: { startedAtMs: number }): number =>
  Math.max(0, (Date.now() - inst.startedAtMs) / 1000);

function applyPlayerProfileToRoomState(
  inst: HostedRoomInstance,
  playerId: string,
  playerName?: string,
  playerAvatar?: string
): boolean {
  const cleanName = sanitizeSdkDisplayName(playerName);
  const cleanAvatar = sanitizeSdkAvatarUrl(playerAvatar);
  const usableName =
    cleanName && cleanName !== "Player" && !cleanName.startsWith("Player #")
      ? cleanName
      : undefined;
  let changed = false;

  if (!inst.state.playerNames || typeof inst.state.playerNames !== "object") {
    inst.state.playerNames = {};
  }
  if (!inst.state.playerAvatars || typeof inst.state.playerAvatars !== "object") {
    inst.state.playerAvatars = {};
  }
  if (!Array.isArray(inst.state.ownerPlayerIds)) {
    inst.state.ownerPlayerIds = [];
  }
  if (usableName && inst.state.playerNames[playerId] !== usableName) {
    inst.state.playerNames[playerId] = usableName;
    changed = true;
  }
  if (cleanAvatar && inst.state.playerAvatars[playerId] !== cleanAvatar) {
    inst.state.playerAvatars[playerId] = cleanAvatar;
    changed = true;
  }
  if (
    localCreatorFlagsByPlayer.get(playerId) &&
    !inst.state.ownerPlayerIds.includes(playerId)
  ) {
    inst.state.ownerPlayerIds.push(playerId);
    changed = true;
  }
  return changed;
}

export async function processRoomTickOutcome(
  inst: HostedRoomInstance,
  tickRes: {
    state: any;
    playerViews?: Record<string, any>;
    broadcasts?: unknown[];
    resultUnits?: unknown[];
  }
): Promise<void> {
  inst.state = tickRes.state;
  if (tickRes.playerViews) {
    inst.playerViews = tickRes.playerViews;
  }
  inst.broadcasts = tickRes.broadcasts || [];
  syncRoomWalletsToPersistentStore(inst.state);
  const hasSettledUnits =
    Array.isArray(tickRes.resultUnits) && tickRes.resultUnits.length > 0;
  if (hasSettledUnits) {
    accumulateResultUnitsIntoMatchStats(inst.matchStatsByPlayer, tickRes.resultUnits);
  }
  inst.gameResult = await royalBlackjackGameServer.isGameOver(inst.state);
  if (inst.gameResult?.over) {
    if (!inst.gameOverAtMs) {
      inst.gameOverAtMs = Date.now();
    }
    persistCompletedMatchArchive(inst, false);
  } else if (hasSettledUnits) {
    persistCompletedMatchArchive(inst, true);
  }
}

export async function rolloverToNextMatchIfNeeded(
  inst: HostedRoomInstance
): Promise<boolean> {
  if (!inst.gameResult?.over) return false;
  const policy = inst.gameResult.nextMatchPolicy;
  if (policy?.mode !== "auto_next_match") return false;

  inst.matchSeq += 1;
  inst.matchId = `${inst.roomId}_m${inst.matchSeq}`;
  inst.tick = 0;
  inst.startedAtMs = Date.now();
  inst.gameOverAtMs = undefined;
  inst.matchStatsByPlayer = {};

  const fallbackJoinedPlayers = Array.from(inst.playerJoinedAt.keys());
  const activePlayers =
    Array.isArray(inst.state?.players) && inst.state.players.length > 0
      ? inst.state.players
      : fallbackJoinedPlayers.length > 0
      ? fallbackJoinedPlayers
      : ["player_1"];

  const randomSeed = crypto.randomBytes(32).toString("hex");
  const initRes = await royalBlackjackGameServer.init({
    matchId: inst.matchId,
    gameId: inst.scope.gameId,
    players: activePlayers,
    matchSeq: inst.matchSeq,
    options: {
      randomSeed,
      randomSeedIndex: inst.matchSeq,
      mode: "regular",
      minBet: 10,
      maxBet: 500,
      maxSeats: 7,
      initialWalletCoins: { ...persistedPlayerWallets },
      initialDailyClaims: { ...persistedPlayerDailyClaims },
    },
    ...(policy.carryover ? { carryover: policy.carryover } : {}),
  });
  inst.state = initRes.state;
  inst.playerViews = initRes.playerViews as Record<string, any> | undefined;
  inst.broadcasts = initRes.broadcasts || [];
  inst.gameResult = { over: false };
  inst.recentActionReceipts = [];
  syncRoomWalletsToPersistentStore(inst.state);
  return true;
}

export async function getOrCreateHostedRoom(
  roomId: string,
  playerId: string,
  gameId: string,
  playerName?: string,
  playerAvatar?: string,
  forceReconnectRefresh = false
): Promise<HostedRoomInstance> {
  if (!gameId) {
    throw new Error("RANDSEED_GAME_ID is required from the server environment or request.");
  }
  let inst = hostedRoomInstances.get(roomId);
  if (!inst) {
    const matchId = `${roomId}_m1`;
    const nowMs = Date.now();
    const scope = buildRoomScope(gameId);
    const randomSeed = crypto.randomBytes(32).toString("hex");
    const initRes = await royalBlackjackGameServer.init({
      matchId,
      gameId,
      players: [playerId],
      matchSeq: 1,
      options: {
        randomSeed,
        randomSeedIndex: 1,
        mode: "regular",
        minBet: 10,
        maxBet: 500,
        maxSeats: 7,
        initialWalletCoins: { ...persistedPlayerWallets },
        initialDailyClaims: { ...persistedPlayerDailyClaims },
      },
    });
    inst = {
      roomId,
      matchId,
      matchSeq: 1,
      tick: 0,
      startedAtMs: nowMs,
      scope,
      state: initRes.state,
      playerViews: initRes.playerViews as Record<string, any> | undefined,
      broadcasts: initRes.broadcasts || [],
      gameResult: { over: false },
      matchStatsByPlayer: {},
      sockets: new Set(),
      playerJoinedAt: new Map([[playerId, nowMs]]),
      observationGenerations: new Map(),
      observationGrants: new Map(),
      observedPlayers: new Set(),
      nextGenerationSeq: 0,
      generationToPlayer: new Map(),
      recentActionReceipts: [],
    };
    if (applyPlayerProfileToRoomState(inst, playerId, playerName, playerAvatar)) {
      inst.playerViews = deriveRoomPlayerViews(inst.state, inst.state.players);
    }
    syncRoomWalletsToPersistentStore(inst.state);
    hostedRoomInstances.set(roomId, inst);
    return inst;
  }

  if (
    playerId !== "player_1" &&
    Array.isArray(inst.state?.players) &&
    inst.state.players.includes("player_1")
  ) {
    const hasPlayer1Socket = Array.from(inst.sockets).some((c) => c.playerId === "player_1");
    const isPlayer1Seated =
      (Array.isArray(inst.state?.seats) &&
        inst.state.seats.some((s: any) => s?.playerId === "player_1")) ||
      (inst.state?.customTables &&
        typeof inst.state.customTables === "object" &&
        Object.values(inst.state.customTables).some(
          (ct: any) =>
            Array.isArray(ct?.seats) && ct.seats.some((s: any) => s?.playerId === "player_1")
        ));
    if (!hasPlayer1Socket && !isPlayer1Seated) {
      inst.state.players = inst.state.players.filter((id: string) => id !== "player_1");
      inst.playerJoinedAt.delete("player_1");
      if (inst.state.playerNames) delete inst.state.playerNames["player_1"];
      if (inst.state.playerAvatars) delete inst.state.playerAvatars["player_1"];
      if (inst.state.disconnectedAtElapsedSec) delete inst.state.disconnectedAtElapsedSec["player_1"];
    }
  }

  if (!inst.playerJoinedAt.has(playerId)) {
    inst.playerJoinedAt.set(playerId, Date.now());
  }
  const isReconnecting = inst.state?.disconnectedAtElapsedSec?.[playerId] !== undefined;
  if (!inst.state.players.includes(playerId) || isReconnecting || forceReconnectRefresh) {
    if (
      typeof inst.state.walletCoins?.[playerId] !== "number" &&
      typeof persistedPlayerWallets[playerId] === "number" &&
      persistedPlayerWallets[playerId] >= 0
    ) {
      inst.state.walletCoins[playerId] = persistedPlayerWallets[playerId];
      if (inst.state.mode === "regular") {
        inst.state.balances[playerId] = persistedPlayerWallets[playerId];
      }
    }
    if (persistedPlayerDailyClaims[playerId]) {
      if (!inst.state.lastDailyClaimDayByPlayer) {
        inst.state.lastDailyClaimDayByPlayer = {};
      }
      if (!inst.state.lastDailyClaimDayByPlayer[playerId]) {
        inst.state.lastDailyClaimDayByPlayer[playerId] = persistedPlayerDailyClaims[playerId];
      }
    }
    applyPlayerProfileToRoomState(inst, playerId, playerName, playerAvatar);
    inst.state.elapsedSeconds = getElapsedSeconds(inst);
    const nextRoster = Array.from(new Set([...(inst.state.players || []), playerId]));
    const joinRes = await royalBlackjackGameServer.onPlayerJoin(
      playerId,
      inst.state,
      nextRoster
    );
    inst.state = joinRes.state;
    inst.playerViews = joinRes.playerViews as Record<string, any> | undefined;
    inst.broadcasts = joinRes.broadcasts || [];
    syncRoomWalletsToPersistentStore(inst.state);
    broadcastRoomSnapshot(inst);
  } else if (applyPlayerProfileToRoomState(inst, playerId, playerName, playerAvatar)) {
    inst.playerViews = deriveRoomPlayerViews(inst.state, inst.state.players);
    broadcastRoomSnapshot(inst);
  }
  return inst;
}

export function startLocalRoomBackgroundTickLoop(): void {
  let backgroundLoopCycle = 0;
  setInterval(async () => {
    backgroundLoopCycle++;
    const nowMs = Date.now();
    for (const inst of hostedRoomInstances.values()) {
      for (const client of [...inst.sockets]) {
        if (client.socket.destroyed || !client.socket.writable) {
          inst.sockets.delete(client);
          continue;
        }
        if (nowMs - client.lastSeenMs > 45_000) {
          try {
            client.socket.destroy();
          } catch {
            // Ignore close failure
          }
          continue;
        }
        if (backgroundLoopCycle % 10 === 0) {
          try {
            client.socket.write(encodeWsControlFrame(0x09));
          } catch {
            // Destroy handled on next error/close
          }
        }
      }
      const hasDisconnectedPlayers =
        Boolean(inst.state?.disconnectedAtElapsedSec) &&
        Object.keys(inst.state.disconnectedAtElapsedSec).length > 0;
      const pendingRollover =
        Boolean(inst.gameResult?.over) &&
        inst.gameResult?.nextMatchPolicy?.mode === "auto_next_match";
      const hasActiveCustomTable =
        inst.state?.customTables && typeof inst.state.customTables === "object"
          ? Object.values(inst.state.customTables).some(
              (ct: any) =>
                ct &&
                ct.status !== "closed" &&
                (ct.phase === "playing" ||
                  ct.phase === "dealer_turn" ||
                  Boolean(ct.emptySince) ||
                  ((ct.phase === "betting" || ct.phase === "settled") &&
                    Array.isArray(ct.seats) &&
                    ct.seats.some((s: any) => s?.playerId && (ct.phase === "settled" || !s.isReady))))
            )
          : false;
      const hasSeatedBettingPlayerOnTable1 =
        (inst.state?.phase === "betting" || inst.state?.phase === "settled") &&
        Array.isArray(inst.state?.seats) &&
        inst.state.seats.some(
          (s: any) => s?.playerId && (inst.state?.phase === "settled" || !s.isReady)
        );
      const hasActivePlayingTable =
        inst.state?.phase === "playing" ||
        inst.state?.phase === "dealer_turn" ||
        hasSeatedBettingPlayerOnTable1 ||
        hasActiveCustomTable;
      if (inst.sockets.size === 0 && !hasDisconnectedPlayers && !pendingRollover) continue;
      if (!hasActivePlayingTable && !hasDisconnectedPlayers && !pendingRollover) continue;
      try {
        if (pendingRollover) {
          const timeoutMs = Number(inst.gameResult?.nextMatchPolicy?.timeoutMs ?? 3000);
          if (inst.gameOverAtMs && Date.now() - inst.gameOverAtMs >= timeoutMs) {
            const rolled = await rolloverToNextMatchIfNeeded(inst);
            if (rolled) broadcastRoomSnapshot(inst);
          }
          continue;
        }
        const prevViewRev = Number(inst.state?.viewRev || 0);
        const candidateTick = inst.tick + 1;
        const activeRoster: string[] = Array.isArray(inst.state?.players)
          ? inst.state.players
          : [];
        const tickRes = await royalBlackjackGameServer.tick(
          {
            tick: candidateTick,
            elapsedSeconds: getElapsedSeconds(inst),
            serverTimeMs: Date.now(),
            inputs: [],
          },
          inst.state,
          activeRoster
        );
        await processRoomTickOutcome(inst, tickRes);
        const nextViewRev = Number(inst.state?.viewRev || 0);
        if (
          nextViewRev !== prevViewRev ||
          (tickRes.broadcasts && tickRes.broadcasts.length > 0) ||
          (tickRes.actionResults && tickRes.actionResults.length > 0)
        ) {
          inst.tick = candidateTick;
          broadcastRoomSnapshot(inst);
        }
        if (
          inst.gameResult?.over &&
          inst.gameResult?.nextMatchPolicy?.mode === "auto_next_match" &&
          Number(inst.gameResult?.nextMatchPolicy?.timeoutMs ?? 0) <= 0
        ) {
          const rolled = await rolloverToNextMatchIfNeeded(inst);
          if (rolled) broadcastRoomSnapshot(inst);
        }
      } catch {
        // Ignore background tick error
      }
    }
  }, 1000);
}
