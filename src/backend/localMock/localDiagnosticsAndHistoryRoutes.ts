import type express from "express";
import {
  ROYAL_BLACKJACK_RULES_VERSION,
  projectBlackjackRoomState,
} from "../platformContract";
import {
  getDurableOwnerAnalyticsSnapshot,
  royalBlackjackGameServer,
} from "../royalBlackjackRoomServer";
import { STREAM_PROTOCOL_V1, runSerialBenchmark } from "@randseed/server-sdk";
import {
  isAuthorizedCreator,
  resolveAuthenticatedLocalPlayer,
  resolveServerGameId,
} from "./localAuthHelpers";
import {
  persistedMatchArchive,
  persistedPlayerWallets,
} from "./localDiskPersistence";
import { type HostedRoomInstance, hostedRoomInstances } from "./localRoomCoordinator";

const buildSanitizedRoomDiagnostics = (inst: HostedRoomInstance) => ({
  roomId: inst.roomId,
  scope: inst.scope,
  matchId: inst.matchId,
  matchSeq: inst.matchSeq,
  tick: inst.tick,
  uptimeSeconds: Math.max(0, Math.round((Date.now() - inst.startedAtMs) / 1000)),
  playerCount: Array.isArray(inst.state?.players) ? inst.state.players.length : 0,
  activeSocketCount: inst.sockets.size,
  recentActionReceiptsCount: inst.recentActionReceipts.length,
  gameOver: Boolean(inst.gameResult?.over),
  lastJoinAttemptId: inst.lastJoinAttemptId ?? null,
  lastJoinAttemptAtMs: inst.lastJoinAttemptAtMs ?? null,
});

export function mountLocalMockDiagnosticsAndHistoryRoutes(app: express.Express): void {
  const resolvePlayer = (req: express.Request, roomIdHint?: string) =>
    resolveAuthenticatedLocalPlayer(req, (id) => hostedRoomInstances.get(id), roomIdHint);

  app.get("/api/diagnostics", async (req, res) => {
    try {
      const wantsBenchmark =
        req.query.benchmark === "1" || req.query.benchmark === "true";
      const rawSamples = Number(req.query.samples);
      const sampleCount = Number.isFinite(rawSamples)
        ? Math.max(1, Math.min(50, Math.trunc(rawSamples)))
        : 10;

      const rooms = Array.from(hostedRoomInstances.values()).map(
        buildSanitizedRoomDiagnostics
      );
      let benchmark: { sampleCount: number; p50Ms: number; p95Ms: number } | undefined;
      if (wantsBenchmark) {
        const targetRoom = hostedRoomInstances.values().next().value;
        benchmark = await runSerialBenchmark(
          async () => {
            if (targetRoom?.state) {
              projectBlackjackRoomState(targetRoom.state);
            } else {
              await royalBlackjackGameServer.manifest();
            }
          },
          { sampleCount }
        );
      }

      res.json({
        success: true,
        data: {
          sdkVersion: "0.17.0",
          gameId: resolveServerGameId(req),
          rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
          streamProtocol: STREAM_PROTOCOL_V1,
          roomProtocol: "observation-ack-v1",
          supportsJoinAttemptCorrelation: true,
          supportsWebSocketRttPing: true,
          supportsWarm: true,
          uptimeSeconds: Math.floor(process.uptime()),
          activeRoomCount: rooms.length,
          rooms,
          ...(benchmark ? { benchmark } : {}),
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        code: "DIAGNOSTICS_FAILED",
        error: err?.message || "Failed to collect diagnostics.",
      });
    }
  });

  app.get("/api/room/:roomId/diagnostics", async (req, res) => {
    try {
      const roomId = String(req.params.roomId || "").trim();
      const inst = hostedRoomInstances.get(roomId);
      if (!inst) {
        res.status(404).json({
          success: false,
          code: "ROOM_NOT_FOUND",
          error: "Room not found.",
        });
        return;
      }

      const wantsBenchmark =
        req.query.benchmark === "1" || req.query.benchmark === "true";
      const rawSamples = Number(req.query.samples);
      const sampleCount = Number.isFinite(rawSamples)
        ? Math.max(1, Math.min(50, Math.trunc(rawSamples)))
        : 10;

      const benchmark = wantsBenchmark
        ? await runSerialBenchmark(
            () => {
              projectBlackjackRoomState(inst.state);
            },
            { sampleCount }
          )
        : undefined;

      res.json({
        success: true,
        data: {
          sdkVersion: "0.17.0",
          rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
          streamProtocol: STREAM_PROTOCOL_V1,
          roomProtocol: "observation-ack-v1",
          supportsJoinAttemptCorrelation: true,
          supportsWebSocketRttPing: true,
          room: buildSanitizedRoomDiagnostics(inst),
          ...(benchmark ? { benchmark } : {}),
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        code: "ROOM_DIAGNOSTICS_FAILED",
        error: err?.message || "Failed to collect room diagnostics.",
      });
    }
  });

  app.get("/api/:gameId/history/:playerId", (req, res) => {
    try {
      const gameId = String(req.params.gameId || "").trim();
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "INVALID_GAME_ID",
          error: "gameId is required.",
        });
        return;
      }

      const rawPlayerId = String(req.params.playerId || "me").trim();
      const targetPlayerId =
        rawPlayerId === "me" ? resolvePlayer(req).playerId : rawPlayerId;

      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const offset = Math.max(0, Number(req.query.offset) || 0);

      const playerEntries = persistedMatchArchive
        .filter(
          (entry) =>
            entry.gameId === gameId &&
            (entry.playerIds.includes(targetPlayerId) ||
              Object.prototype.hasOwnProperty.call(entry.scores || {}, targetPlayerId) ||
              Object.prototype.hasOwnProperty.call(
                entry.statsByPlayer || {},
                targetPlayerId
              ))
        )
        .sort((a, b) => b.endTime - a.endTime || b.startTime - a.startTime);

      const total = playerEntries.length;
      const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
      const page = Math.floor(offset / limit) + 1;
      const slice = playerEntries.slice(offset, offset + limit);

      const data = slice.map((entry) => {
        const sortedScoreIds = Object.entries(entry.scores || {})
          .filter(([pid]) => !pid.startsWith("bot_"))
          .sort((a, b) => b[1] - a[1])
          .map(([pid]) => pid);
        const rankIdx = sortedScoreIds.indexOf(targetPlayerId);
        const rank =
          rankIdx >= 0
            ? rankIdx + 1
            : entry.winnerPlayerId === targetPlayerId
            ? 1
            : null;
        const score =
          typeof entry.scores?.[targetPlayerId] === "number" &&
          Number.isFinite(entry.scores[targetPlayerId])
            ? entry.scores[targetPlayerId]
            : null;

        return {
          matchId: entry.matchId,
          gameId: entry.gameId,
          startTime: entry.startTime,
          endTime: entry.endTime,
          durationSeconds: entry.durationSeconds,
          playerCount: entry.playerIds.length,
          winnerPlayerId: entry.winnerPlayerId,
          summary: entry.summary,
          hasReplay: false,
          rank,
          score,
          stats: entry.statsByPlayer?.[targetPlayerId] || {},
        };
      });

      res.json({
        success: true,
        data,
        pagination: { page, pageSize: limit, total, totalPages },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        code: "ARCHIVE_REQUEST_FAILED",
        error: err?.message || "Failed to load player match history.",
      });
    }
  });

  app.get("/api/stats", async (req, res) => {
    const ownerAuthorized = isAuthorizedCreator(req);
    const liveInstances = Array.from(hostedRoomInstances.values());
    const durable = await getDurableOwnerAnalyticsSnapshot().catch(() => null);

    const rooms: Array<{
      id: string;
      name: string;
      mode: string;
      status: string;
      roundsPlayed: number;
      visits: number;
      seatedPlayers: number;
      maxSeats: number;
    }> = [];
    let liveRoundsPlayed = 0;
    let liveVisits = 0;
    let seatedPlayersCount = 0;
    let liveTokensIssued = 0;
    let liveTokensClaimed = 0;
    let liveTokensPurchased = 0;
    let liveTokensPaidOut = 0;
    let liveRefillsCount = 0;
    const knownUsers = new Set<string>(Object.keys(persistedPlayerWallets));

    for (const inst of liveInstances) {
      const s = inst.state || {};
      if (Array.isArray(s.players)) {
        for (const pid of s.players) {
          if (typeof pid === "string" && !pid.startsWith("bot_")) knownUsers.add(pid);
        }
      }
      liveTokensIssued += Number(s.totalTokensIssued) || 0;
      liveTokensClaimed += Number(s.totalTokensClaimed) || 0;
      liveTokensPurchased += Number(s.totalTokensPurchased) || 0;
      liveTokensPaidOut += Number(s.totalTokensPaidOut) || 0;
      liveRefillsCount += Number(s.totalRefillsCount) || 0;

      const addRoomSummary = (tbl: any, id: string, defaultName: string) => {
        if (!tbl || tbl.status === "closed") return;
        const seatsArr: any[] = Array.isArray(tbl.seats) ? tbl.seats : [];
        const seated = seatsArr.filter((seat) =>
          Boolean(seat?.playerId || seat?.userId)
        ).length;
        const rounds = Number(tbl.roundsPlayed) || 0;
        const visits = Number(tbl.visits) || 0;
        liveRoundsPlayed += rounds;
        liveVisits += visits;
        seatedPlayersCount += seated;
        rooms.push({
          id,
          name: typeof tbl.name === "string" && tbl.name ? tbl.name : defaultName,
          mode: tbl.mode === "tournament" ? "tournament" : "regular",
          status: tbl.status || "waiting",
          roundsPlayed: rounds,
          visits,
          seatedPlayers: seated,
          maxSeats:
            Number(tbl.maxSeats) ||
            seatsArr.filter((seat) => !seat?.isSplitHand).length ||
            7,
        });
      };

      addRoomSummary(s, inst.roomId === "table_1" ? "table_1" : inst.roomId, "Table #1");
      if (s.customTables && typeof s.customTables === "object") {
        for (const [cid, ct] of Object.entries(s.customTables)) {
          addRoomSummary(ct, cid, cid);
        }
      }
    }

    const tokensPurchased = Math.max(
      durable?.totalTokensPurchased || 0,
      liveTokensPurchased
    );
    const tokensClaimed = Math.max(
      durable?.totalTokensClaimed || 0,
      liveTokensClaimed,
      Math.max(0, (durable?.totalTokensIssued || 0) - tokensPurchased)
    );
    const tokensIssued = Math.max(
      durable?.totalTokensIssued || 0,
      liveTokensIssued,
      tokensClaimed + tokensPurchased
    );
    const tokensPaidOut = Math.max(durable?.totalTokensPaidOut || 0, liveTokensPaidOut);
    const totalRefillsCount = Math.max(
      durable?.totalRefillsCount || 0,
      liveRefillsCount
    );
    const totalRoundsPlayed = Math.max(
      durable?.totalRoundsPlayed || 0,
      liveRoundsPlayed
    );
    const totalVisits = Math.max(durable?.totalVisits || 0, liveVisits);
    const totalUsersCount = Math.max(durable?.totalUsersCount || 0, knownUsers.size);
    const totalTablesCreated = durable?.totalTablesCreated || 0;

    res.json({
      gameId: resolveServerGameId(req) || "royal-blackjack",
      rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
      uptimeSeconds: Math.floor(process.uptime()),
      activeRoomsCount: rooms.length,
      seatedPlayersCount,
      totalRoundsPlayed,
      totalVisits,
      totalUsersCount,
      totalTablesCreated,
      houseDistributedTokens: tokensIssued + tokensPaidOut,
      tokensIssued,
      tokensClaimed,
      tokensPurchased,
      tokensPaidOut,
      totalRefillsCount,
      analyticsSource: durable?.source || "durable_ledger",
      analyticsSyncedAtMs: durable?.syncedAtMs || Date.now(),
      isCreator: ownerAuthorized,
      isGameOwner: ownerAuthorized,
      rooms,
    });
  });
}
