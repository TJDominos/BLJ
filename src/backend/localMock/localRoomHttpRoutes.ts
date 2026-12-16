import type express from "express";
import { royalBlackjackGameServer } from "../royalBlackjackRoomServer";
import {
  buildRoomScope,
  getFirstHeader,
  localCreatorFlagsByPlayer,
  resolveAuthenticatedLocalPlayer,
  resolveServerGameId,
} from "./localAuthHelpers";
import { mountLocalMockDiagnosticsAndHistoryRoutes } from "./localDiagnosticsAndHistoryRoutes";
import {
  broadcastRoomSnapshot,
  buildRoomSnapshotEnvelopeV2,
  buildRoomSnapshotFrame,
  getElapsedSeconds,
  getOrCreateHostedRoom,
  hostedRoomInstances,
  issueLocalObservationGrant,
  processRoomTickOutcome,
  resolveLocalObservationGrantRecord,
  rolloverToNextMatchIfNeeded,
} from "./localRoomCoordinator";

export function mountLocalMockHttpRoutes(app: express.Express): void {
  const resolvePlayer = (req: express.Request, roomIdHint?: string) =>
    resolveAuthenticatedLocalPlayer(req, (id) => hostedRoomInstances.get(id), roomIdHint);

  app.post("/api/warm", (req, res) => {
    const gameId = resolveServerGameId(req);
    if (!gameId) {
      res.status(400).json({
        success: false,
        code: "MISSING_GAME_ID",
        error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
      });
      return;
    }
    res.json({
      success: true,
      data: {
        scope: buildRoomScope(gameId),
        status: "ready",
        readiness: "container",
      },
    });
  });

  app.post("/api/match", async (req, res) => {
    try {
      const gameId = resolveServerGameId(req);
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const roomId =
        typeof req.body?.roomId === "string" && req.body.roomId
          ? req.body.roomId
          : "room_main";
      const resolved = resolvePlayer(req, roomId);
      const playerId = resolved.playerId;
      const isHttps =
        req.secure ||
        (typeof req.headers["x-forwarded-proto"] === "string" &&
          req.headers["x-forwarded-proto"].includes("https"));
      res.setHeader(
        "Set-Cookie",
        `rs_player_id=${encodeURIComponent(playerId)}; Path=/; ${
          isHttps ? "SameSite=None; Secure" : "SameSite=Lax"
        }`
      );
      if (resolved.isCreator) {
        localCreatorFlagsByPlayer.set(playerId, true);
      }
      const inst = await getOrCreateHostedRoom(
        roomId,
        playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      inst.nextGenerationSeq = (inst.nextGenerationSeq || 0) + 1;
      const nextGeneration = inst.nextGenerationSeq;
      inst.observationGenerations.set(playerId, nextGeneration);
      inst.generationToPlayer.set(nextGeneration, resolved);
      inst.lastMatchedPlayer = resolved;
      const joinAttemptId = getFirstHeader(req.headers, "x-randseed-join-attempt");
      if (joinAttemptId && /^[A-Za-z0-9_-]{4,128}$/.test(joinAttemptId)) {
        inst.lastJoinAttemptId = joinAttemptId;
        inst.lastJoinAttemptAtMs = Date.now();
        res.setHeader("X-RandSeed-Join-Attempt", joinAttemptId);
      }
      const wantsObservationV2 = req.body?.observationProtocol === 2;
      const wantsObservationAck =
        wantsObservationV2 ||
        req.headers["x-randseed-room-protocol"] === "observation-ack-v1";
      const expectedRoomId =
        typeof req.query.expectedRoomId === "string" ? req.query.expectedRoomId : "";
      const isReconnectResumeV2 =
        wantsObservationV2 &&
        expectedRoomId === roomId &&
        !req.body?.recoverFrom &&
        inst.observedPlayers.has(playerId);
      let observationGrant: string | undefined;
      let observationResumeGrant: string | undefined;
      if (wantsObservationV2) {
        const expiresAtMs = Date.now() + 60_000;
        if (isReconnectResumeV2) {
          observationResumeGrant = issueLocalObservationGrant(expiresAtMs);
        } else {
          observationGrant = issueLocalObservationGrant(expiresAtMs);
          inst.observationGrants.set(observationGrant, {
            playerId,
            observationGeneration: nextGeneration,
            admissionRevision: Math.max(1, nextGeneration),
            expiresAtMs,
          });
        }
      }
      res.json({
        success: true,
        data: {
          roomId,
          playerId,
          ready: true,
          status: "ready" as const,
          scope: inst.scope,
          ...(wantsObservationAck ? { observationGeneration: nextGeneration } : {}),
          ...(wantsObservationV2
            ? {
                observationProtocol: 2,
                ...(observationResumeGrant
                  ? { observationResumeGrant }
                  : { observationGrant }),
              }
            : {}),
        },
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "MATCH_FAILED", error: err?.message });
    }
  });

  app.post("/api/match/observed", (req, res) => {
    const roomId = typeof req.body?.roomId === "string" ? req.body.roomId : "";
    const observationGeneration =
      req.body?.observationGeneration ?? req.body?.startupGeneration;
    if (!roomId || !hostedRoomInstances.has(roomId)) {
      res.status(404).json({
        success: false,
        code: "ROOM_NOT_FOUND",
        error: "Room not found.",
      });
      return;
    }
    if (
      typeof observationGeneration !== "number" ||
      !Number.isSafeInteger(observationGeneration) ||
      observationGeneration < 1
    ) {
      res.status(400).json({
        success: false,
        code: "INVALID_OBSERVATION",
        error: "Invalid observationGeneration.",
      });
      return;
    }
    const inst = hostedRoomInstances.get(roomId);
    if (inst) {
      const ackPlayer =
        inst.generationToPlayer.get(observationGeneration) ?? resolvePlayer(req, roomId);
      if (ackPlayer?.playerId) {
        inst.observedPlayers.add(ackPlayer.playerId);
      }
      for (const client of inst.sockets) {
        if (
          client.observationGeneration === observationGeneration ||
          (ackPlayer?.playerId && client.playerId === ackPlayer.playerId)
        ) {
          client.observationAcked = true;
        }
      }
    }
    const joinAttemptId = getFirstHeader(req.headers, "x-randseed-join-attempt");
    if (joinAttemptId && /^[A-Za-z0-9_-]{4,128}$/.test(joinAttemptId)) {
      if (inst) {
        inst.lastJoinAttemptId = joinAttemptId;
        inst.lastJoinAttemptAtMs = Date.now();
      }
      res.setHeader("X-RandSeed-Join-Attempt", joinAttemptId);
    }
    res.json({
      success: true,
      data: {
        acknowledged: true,
        roomClosed: false,
        terminalProjectionAuthorized: false,
      },
    });
  });

  app.get("/api/room/:roomId/state", async (req, res) => {
    try {
      const gameId =
        resolveServerGameId(req) ||
        hostedRoomInstances.get(req.params.roomId)?.scope.gameId ||
        "";
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const resolved = resolvePlayer(req, req.params.roomId);
      const inst = await getOrCreateHostedRoom(
        req.params.roomId,
        resolved.playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      const wantsBarrierV2 =
        req.query.observationProtocol === "2" &&
        typeof req.query.observationGrant === "string" &&
        req.query.observationGrant.length > 0;
      if (wantsBarrierV2) {
        const grant = String(req.query.observationGrant);
        const rawGen = Number(req.query.observationGeneration);
        const grantRecord = resolveLocalObservationGrantRecord(
          inst,
          grant,
          resolved.playerId,
          Number.isSafeInteger(rawGen) && rawGen >= 1 ? rawGen : undefined
        );
        inst.observedPlayers.add(grantRecord.playerId);
        for (const client of inst.sockets) {
          if (client.observationGrant === grant) {
            client.observationAcked = true;
          }
        }
        res.json({
          success: true,
          data: {
            authority: "open" as const,
            snapshot: buildRoomSnapshotEnvelopeV2(inst, grantRecord),
          },
        });
        return;
      }
      res.json({
        success: true,
        data: buildRoomSnapshotFrame(inst, undefined, resolved.playerId),
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "STATE_FAILED", error: err?.message });
    }
  });

  app.post("/api/room/:roomId/input", async (req, res) => {
    try {
      const gameId =
        resolveServerGameId(req) ||
        hostedRoomInstances.get(req.params.roomId)?.scope.gameId ||
        "";
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const resolved = resolvePlayer(req, req.params.roomId);
      const playerId = resolved.playerId;
      const inst = await getOrCreateHostedRoom(
        req.params.roomId,
        playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      const nowSeenMs = Date.now();
      for (const c of inst.sockets) {
        if (c.playerId === playerId) c.lastSeenMs = nowSeenMs;
      }
      if (
        typeof req.body?.matchId === "string" &&
        req.body.matchId &&
        req.body.matchId !== inst.matchId
      ) {
        res.status(409).json({
          success: false,
          code: "ROOM_CONFLICT",
          error: "Match ID does not match the active room match.",
        });
        return;
      }
      const rawExpected = req.body?.expectedTick;
      const manifest = await royalBlackjackGameServer.manifest();
      const inputData =
        req.body?.data && typeof req.body.data === "object" && !Array.isArray(req.body.data)
          ? (req.body.data as Record<string, unknown>)
          : null;
      const actionName = typeof inputData?.action === "string" ? inputData.action : "";
      const hasValidGuardToken =
        typeof inputData?.actionGuard === "string" &&
        /^[A-Za-z0-9._:-]{1,128}$/.test(inputData.actionGuard);
      const allowGuardedV2Admission =
        manifest.guardedHumanActionsVersion === 2 &&
        Array.isArray(manifest.guardedHumanActions) &&
        manifest.guardedHumanActions.includes(actionName) &&
        hasValidGuardToken;
      if (
        typeof rawExpected === "number" &&
        Number.isSafeInteger(rawExpected) &&
        rawExpected >= 0 &&
        rawExpected !== inst.tick &&
        !(allowGuardedV2Admission && rawExpected < inst.tick)
      ) {
        res.setHeader("X-RandSeed-Input-Conflict", "stale_tick");
        res.status(409).json({
          success: false,
          code: "ROOM_CONFLICT",
          error: `Expected tick ${rawExpected}, got ${inst.tick}.`,
        });
        return;
      }
      const expectedTick =
        typeof rawExpected === "number" && Number.isSafeInteger(rawExpected) && rawExpected >= 0
          ? rawExpected
          : inst.tick;
      const actionId =
        typeof req.body?.actionId === "string" ? req.body.actionId : undefined;
      inst.tick = inst.tick + 1;
      const activeRoster: string[] = Array.isArray(inst.state?.players)
        ? inst.state.players
        : [];
      const tickRes = await royalBlackjackGameServer.tick(
        {
          tick: inst.tick,
          elapsedSeconds: getElapsedSeconds(inst),
          serverTimeMs: Date.now(),
          inputs: [{ playerId, data: req.body?.data, ...(actionId ? { actionId } : {}) }],
        },
        inst.state,
        activeRoster
      );
      await processRoomTickOutcome(inst, tickRes);

      const receipts =
        actionId && tickRes.actionResults
          ? tickRes.actionResults.map((r) => ({
              actionId: r.actionId,
              playerId,
              expectedTick,
              committedTick: inst.tick,
              status: r.status,
              ...(r.code ? { code: r.code } : {}),
            }))
          : undefined;
      broadcastRoomSnapshot(inst, receipts);

      if (
        inst.gameResult?.over &&
        inst.gameResult?.nextMatchPolicy?.mode === "auto_next_match" &&
        Number(inst.gameResult?.nextMatchPolicy?.timeoutMs ?? 0) <= 0
      ) {
        const rolled = await rolloverToNextMatchIfNeeded(inst);
        if (rolled) broadcastRoomSnapshot(inst);
      }

      res.json({
        success: true,
        data: { applied: true },
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "INPUT_FAILED", error: err?.message });
    }
  });

  app.post("/api/room/:roomId/ready", async (req, res) => {
    try {
      const gameId =
        resolveServerGameId(req) ||
        hostedRoomInstances.get(req.params.roomId)?.scope.gameId ||
        "";
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const resolved = resolvePlayer(req, req.params.roomId);
      const inst = await getOrCreateHostedRoom(
        req.params.roomId,
        resolved.playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      if (
        typeof req.body?.matchId === "string" &&
        req.body.matchId &&
        req.body.matchId !== inst.matchId
      ) {
        res.status(409).json({
          success: false,
          code: "ROOM_CONFLICT",
          error: "Match ID does not match the active room match.",
        });
        return;
      }

      const rolled = await rolloverToNextMatchIfNeeded(inst);
      if (!rolled) {
        inst.tick += 1;
        const activeRoster: string[] = Array.isArray(inst.state?.players)
          ? inst.state.players
          : [];
        const tickRes = await royalBlackjackGameServer.tick(
          {
            tick: inst.tick,
            elapsedSeconds: getElapsedSeconds(inst),
            serverTimeMs: Date.now(),
            inputs: [{ playerId: resolved.playerId, data: { action: "ready_next" } }],
          },
          inst.state,
          activeRoster
        );
        await processRoomTickOutcome(inst, tickRes);
      }
      broadcastRoomSnapshot(inst);

      res.json({
        success: true,
        data: {
          ready: true,
          readyCount: 1,
          totalCount: 1,
          allReady: true,
        },
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "READY_FAILED", error: err?.message });
    }
  });

  mountLocalMockDiagnosticsAndHistoryRoutes(app);
}
