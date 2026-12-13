import { EventEmitter } from "node:events";
import type http from "node:http";
import type express from "express";
import {
  ROYAL_BLACKJACK_RULES_VERSION,
  projectBlackjackRoomState,
} from "../platformContract";
import {
  SDK_ERROR_METADATA,
  SdkProtocolError,
  STREAM_PROTOCOL_V1,
  attachStreamUpgradeHandler,
  createAgentPlayerView,
  validateAgentGameCapabilities,
  validateAgentPlayerContract,
  validateAgentPlayerViewRequest,
  validateMatchConfig,
} from "@randseed/server-sdk";
import { royalBlackjackGameServer } from "./gameServer";

/**
 * Pure RandSeed Platform Engine Routes (`room-host-v1` + `session-v1` `/stream`).
 * Contains zero local preview mock routes or local filesystem fallbacks.
 */
export function mountPlatformEngineRoutes(
  app: express.Express,
  httpServer: http.Server
): void {
  app.get("/manifest", async (_req, res) => {
    try {
      const manifest = await royalBlackjackGameServer.manifest();
      res.setHeader("X-RandSeed-Stream-Protocol", STREAM_PROTOCOL_V1);
      res.setHeader("X-RandSeed-Stream-Durability", "checkpoint");
      res.json(manifest);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || "Failed to load manifest" });
    }
  });

  app.get("/agent/capabilities", async (_req, res) => {
    try {
      if (!royalBlackjackGameServer.agentCapabilities) {
        res.status(404).json({ error: "Agent support is not enabled for this game." });
        return;
      }
      const declaration = await royalBlackjackGameServer.agentCapabilities();
      if (!declaration) {
        res.status(404).json({ error: "Agent support is not enabled for this game." });
        return;
      }
      res.json(validateAgentGameCapabilities(declaration));
    } catch {
      res.status(500).json({ error: "Agent capabilities are unavailable." });
    }
  });

  app.get("/agent/player-contract", async (_req, res) => {
    try {
      if (
        !royalBlackjackGameServer.agentPlayerContract ||
        !royalBlackjackGameServer.projectAgentPlayerView
      ) {
        res
          .status(404)
          .json({ error: "Authoritative Agent player views are not enabled for this game." });
        return;
      }
      const declaration = await royalBlackjackGameServer.agentPlayerContract();
      if (!declaration) {
        res
          .status(404)
          .json({ error: "Authoritative Agent player views are not enabled for this game." });
        return;
      }
      res.json(validateAgentPlayerContract(declaration));
    } catch {
      res.status(500).json({ error: "Agent player contract is unavailable." });
    }
  });

  app.post("/agent/player-view", async (req, res) => {
    try {
      const playerRequest = validateAgentPlayerViewRequest(req.body);
      if (
        !royalBlackjackGameServer.agentPlayerContract ||
        !royalBlackjackGameServer.projectAgentPlayerView
      ) {
        res
          .status(404)
          .json({ error: "Authoritative Agent player views are not enabled for this game." });
        return;
      }
      const declaration = await royalBlackjackGameServer.agentPlayerContract();
      if (!declaration) {
        res
          .status(404)
          .json({ error: "Authoritative Agent player views are not enabled for this game." });
        return;
      }
      const contract = validateAgentPlayerContract(declaration);
      const projection = await royalBlackjackGameServer.projectAgentPlayerView(
        structuredClone(playerRequest)
      );
      res.json(createAgentPlayerView(contract, playerRequest, projection));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "Invalid Agent player view request." });
    }
  });

  app.get(["/health", "/api/health"], (_req, res) => {
    const platformGameId = (process.env.RANDSEED_GAME_ID || "").trim();
    if (!platformGameId) {
      res.status(503).json({
        code: "INTERNAL_ERROR",
        retryable: false,
        creatorAction: SDK_ERROR_METADATA.INTERNAL_ERROR.creatorAction,
        error: "The platform RANDSEED_GAME_ID is unavailable.",
      });
      return;
    }
    res.json({
      status: "ok",
      gameId: platformGameId,
      rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
      uptime: process.uptime(),
    });
  });

  app.post("/init", async (req, res) => {
    try {
      validateMatchConfig(req.body);
      const result = await royalBlackjackGameServer.init(req.body);
      res.json(result);
    } catch (err: any) {
      if (err instanceof SdkProtocolError) {
        res.status(400).json({
          code: err.code,
          retryable: err.retryable,
          creatorAction: SDK_ERROR_METADATA[err.code].creatorAction,
          error: err.message,
        });
        return;
      }
      res.status(400).json({ code: "INVALID_REQUEST", error: err?.message || "Init failed" });
    }
  });

  app.post("/tick", async (req, res) => {
    try {
      const { ctx, state, players } = req.body;
      const effectivePlayers = Array.isArray(players)
        ? players.filter((p: unknown): p is string => typeof p === "string")
        : Array.isArray(state?.players)
        ? state.players
        : undefined;
      const result = await royalBlackjackGameServer.tick(ctx, state, effectivePlayers);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "Tick failed" });
    }
  });

  app.post("/onPlayerJoin", async (req, res) => {
    try {
      const { playerId, state, players } = req.body;
      const effectivePlayers = Array.isArray(players)
        ? players.filter((p: unknown): p is string => typeof p === "string")
        : undefined;
      const result = await royalBlackjackGameServer.onPlayerJoin(playerId, state, effectivePlayers);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "onPlayerJoin failed" });
    }
  });

  app.post("/onPlayerLeave", async (req, res) => {
    try {
      const { playerId, state, players } = req.body;
      const effectivePlayers = Array.isArray(players)
        ? players.filter((p: unknown): p is string => typeof p === "string")
        : undefined;
      const result = await royalBlackjackGameServer.onPlayerLeave(playerId, state, effectivePlayers);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "onPlayerLeave failed" });
    }
  });

  app.post("/isGameOver", async (req, res) => {
    try {
      const { state } = req.body;
      const result = await royalBlackjackGameServer.isGameOver(state);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "isGameOver failed" });
    }
  });

  app.post("/onCommand", async (req, res) => {
    try {
      const { command, state, players } = req.body;
      if (!royalBlackjackGameServer.onCommand) {
        res.status(501).json({ error: "onCommand not implemented" });
        return;
      }
      const effectivePlayers = Array.isArray(players)
        ? players.filter((p: unknown): p is string => typeof p === "string")
        : undefined;
      const result = await royalBlackjackGameServer.onCommand(command, state, effectivePlayers);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "onCommand failed" });
    }
  });

  app.post("/projectState", (req, res) => {
    try {
      const { state } = req.body || {};
      const projection = projectBlackjackRoomState(state);
      res.json(projection);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "State projection failed" });
    }
  });

  const streamUpgradeProxy = new EventEmitter();
  attachStreamUpgradeHandler(
    streamUpgradeProxy as unknown as http.Server,
    royalBlackjackGameServer
  );
  httpServer.on("close", () => streamUpgradeProxy.emit("close"));
  httpServer.on("upgrade", (req, socket, head) => {
    const pathname = new URL(
      req.url || "/",
      `http://${req.headers.host || "localhost"}`
    ).pathname;
    if (pathname === "/stream") {
      streamUpgradeProxy.emit("upgrade", req, socket, head);
    }
  });
}
