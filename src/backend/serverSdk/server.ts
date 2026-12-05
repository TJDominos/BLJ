import http from "node:http";
import type { GameManifest, GameServer, MatchConfig } from "./types.js";
import { SDK_ERROR_METADATA, SdkProtocolError } from "./errors.js";
import {
  validateGameResult,
  validateGameStateResult,
  validateGameTickResult,
} from "./contract-validation.js";
import { validateAgentGameCapabilities } from "./agent-capabilities.js";
import {
  createAgentPlayerView,
  validateAgentPlayerContract,
  validateAgentPlayerViewRequest,
} from "./agent-player-view.js";
import {
  attachStreamUpgradeHandler,
  resolveStreamDurability,
  STREAM_PROTOCOL_V1,
} from "./stream.js";
import { validateMatchConfig } from "./validators.js";
import {
  assertManifestRoster,
  callGame,
  readJsonBody,
  RequestError,
  requireProjectionRoster,
  resolveFallbackRosterFromState,
  resolveGameId,
  sendJson,
  sendSdkError,
  statusForError,
  validateCommandRequest,
  validateManifest,
  validatePlayerEventRequest,
  validateRequest,
  validateStateRequest,
  validateTickRequest,
} from "./serverRequestUtils.js";

export interface CreateGameServerOptions {
  /** Optional compatibility check; the ID is always obtained from RANDSEED_GAME_ID. */
  gameId?: string;
}

export function createGameServer(
  game: GameServer,
  port = 8080,
  options: CreateGameServerOptions = {},
): http.Server {
  const gameId = resolveGameId(options.gameId);
  const getManifest = async (): Promise<GameManifest> => {
    const manifest = await callGame(() => game.manifest());
    validateManifest(manifest);
    return manifest;
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";

    try {
      const pathname = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`).pathname;

      if (method === "GET" && pathname === "/agent/capabilities") {
        if (!game.agentCapabilities) {
          sendSdkError(res, 404, "NOT_FOUND", "Agent support is not enabled for this game.");
          return;
        }
        const declaration = await callGame(() => game.agentCapabilities!());
        if (declaration === null) {
          sendSdkError(res, 404, "NOT_FOUND", "Agent support is not enabled for this game.");
          return;
        }
        try {
          sendJson(res, 200, validateAgentGameCapabilities(declaration));
        } catch {
          sendSdkError(res, 500, "INVALID_RESULT");
        }
        return;
      }

      if (method === "GET" && pathname === "/agent/player-contract") {
        if (!game.agentPlayerContract || !game.projectAgentPlayerView) {
          sendSdkError(res, 404, "NOT_FOUND", "Authoritative Agent player views are not enabled for this game.");
          return;
        }
        const declaration = await callGame(() => game.agentPlayerContract!());
        if (declaration === null) {
          sendSdkError(res, 404, "NOT_FOUND", "Authoritative Agent player views are not enabled for this game.");
          return;
        }
        try {
          const contract = validateAgentPlayerContract(declaration);
          sendJson(res, 200, contract);
        } catch {
          sendSdkError(res, 500, "INVALID_RESULT");
        }
        return;
      }

      if (method === "POST" && pathname === "/agent/player-view") {
        let playerRequest: ReturnType<typeof validateAgentPlayerViewRequest>;
        try {
          playerRequest = validateAgentPlayerViewRequest(await readJsonBody(req));
        } catch (error) {
          const code = error instanceof RequestError ? error.code : "INVALID_REQUEST";
          const status = error instanceof RequestError ? error.statusCode : 400;
          sendSdkError(
            res,
            status,
            code,
            error instanceof Error ? error.message : "Invalid Agent player view request.",
          );
          return;
        }
        if (!gameId) {
          sendSdkError(res, 503, "INTERNAL_ERROR", "The platform RANDSEED_GAME_ID is unavailable.");
          return;
        }
        if (playerRequest.context.scope.gameId !== gameId) {
          sendSdkError(res, 400, "INVALID_REQUEST", "Agent player view game scope does not match this server.");
          return;
        }
        if (!game.agentPlayerContract || !game.projectAgentPlayerView) {
          sendSdkError(res, 404, "NOT_FOUND", "Authoritative Agent player views are not enabled for this game.");
          return;
        }
        const declaration = await callGame(() => game.agentPlayerContract!());
        if (declaration === null) {
          sendSdkError(res, 404, "NOT_FOUND", "Authoritative Agent player views are not enabled for this game.");
          return;
        }
        let contract: ReturnType<typeof validateAgentPlayerContract>;
        try {
          contract = validateAgentPlayerContract(declaration);
        } catch {
          sendSdkError(res, 500, "INVALID_RESULT");
          return;
        }
        const projection = await callGame(() =>
          game.projectAgentPlayerView!(structuredClone(playerRequest)),
        );
        try {
          sendJson(res, 200, createAgentPlayerView(contract, playerRequest, projection));
        } catch {
          sendSdkError(res, 500, "INVALID_RESULT");
        }
        return;
      }

      if (method === "GET" && pathname === "/manifest") {
        const manifest = await getManifest();
        const durability = resolveStreamDurability(game);
        const headers: Record<string, string> = {
          "X-RandSeed-Stream-Protocol": STREAM_PROTOCOL_V1,
        };
        if (durability) {
          headers["X-RandSeed-Stream-Durability"] = durability;
        }
        sendJson(res, 200, manifest, headers);
        return;
      }

      if (method === "GET" && pathname === "/health") {
        if (!gameId) {
          sendSdkError(res, 503, "INTERNAL_ERROR", "The platform RANDSEED_GAME_ID is unavailable.");
          return;
        }
        sendJson(res, 200, {
          status: "ok",
          gameId,
          uptime: process.uptime(),
        });
        return;
      }

      if (method === "POST" && pathname === "/init") {
        const config = validateRequest<MatchConfig>(await readJsonBody(req), validateMatchConfig);
        const manifest = await getManifest();
        assertManifestRoster(config, manifest);
        const result = await callGame(() => game.init(config));
        validateGameStateResult(
          result,
          config.players,
          manifest.playerViewMode === "private",
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/tick") {
        const body = validateTickRequest(await readJsonBody(req));
        const manifest = await getManifest();
        const effectivePlayers =
          body.players !== undefined
            ? body.players
            : resolveFallbackRosterFromState(body.state);
        requireProjectionRoster(effectivePlayers, manifest, true);
        if (effectivePlayers !== undefined
          && body.ctx.inputs.some(input => !effectivePlayers.includes(input.playerId))) {
          throw new RequestError(400, "WRONG_ROSTER", "Every input playerId must belong to the active roster.");
        }
        const callbackPlayers = effectivePlayers === undefined ? undefined : [...effectivePlayers];
        const result = await callGame(() => game.tick(body.ctx, body.state, callbackPlayers));
        validateGameTickResult(
          result,
          body.ctx.inputs,
          effectivePlayers,
          manifest.playerViewMode === "private",
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/onPlayerJoin") {
        const body = validatePlayerEventRequest(await readJsonBody(req));
        const manifest = await getManifest();
        const effectivePlayers =
          body.players !== undefined
            ? body.players
            : resolveFallbackRosterFromState(body.state, { type: "join", playerId: body.playerId });
        requireProjectionRoster(effectivePlayers, manifest, true);
        if (effectivePlayers !== undefined && !effectivePlayers.includes(body.playerId)) {
          throw new RequestError(400, "WRONG_ROSTER", "A joining player must be included in the resulting roster.");
        }
        const callbackPlayers = effectivePlayers === undefined ? undefined : [...effectivePlayers];
        const result = await callGame(() => game.onPlayerJoin(body.playerId, body.state, callbackPlayers));
        validateGameStateResult(result, effectivePlayers, manifest.playerViewMode === "private");
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/onPlayerLeave") {
        const body = validatePlayerEventRequest(await readJsonBody(req));
        const manifest = await getManifest();
        const effectivePlayers =
          body.players !== undefined
            ? body.players
            : resolveFallbackRosterFromState(body.state, { type: "leave", playerId: body.playerId });
        requireProjectionRoster(effectivePlayers, manifest, true);
        const callbackPlayers = effectivePlayers === undefined ? undefined : [...effectivePlayers];
        const result = await callGame(() => game.onPlayerLeave(body.playerId, body.state, callbackPlayers));
        validateGameStateResult(result, effectivePlayers, manifest.playerViewMode === "private");
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/isGameOver") {
        const { state } = validateStateRequest(await readJsonBody(req));
        const result = await callGame(() => game.isGameOver(state));
        validateGameResult(result);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/onCommand") {
        if (typeof game.onCommand !== "function") {
          sendJson(res, 501, {
            code: "UNSUPPORTED_FEATURE",
            retryable: false,
            creatorAction: "Remove the unsupported feature or implement its required callback.",
            error: "This game server does not implement onCommand.",
          });
          return;
        }
        const body = validateCommandRequest(await readJsonBody(req));
        const manifest = await getManifest();
        const effectivePlayers =
          body.players !== undefined
            ? body.players
            : resolveFallbackRosterFromState(body.state);
        requireProjectionRoster(effectivePlayers, manifest, true);
        const callbackPlayers = effectivePlayers === undefined ? undefined : [...effectivePlayers];
        const result = await callGame(() => game.onCommand!(body.command, body.state, callbackPlayers));
        validateGameStateResult(result, effectivePlayers, manifest.playerViewMode === "private");
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, {
        code: "NOT_FOUND",
        retryable: false,
        creatorAction: "Correct the endpoint or resource identifier.",
        error: `Endpoint not found: ${method} ${pathname}`,
      });
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof RequestError) {
        sendJson(res, error.statusCode, {
          code: error.code,
          retryable: error.retryable,
          creatorAction: SDK_ERROR_METADATA[error.code].creatorAction,
          error: error.message,
        });
        return;
      }
      if (error instanceof SdkProtocolError) {
        sendJson(res, statusForError(error.code), {
          code: error.code,
          retryable: error.retryable,
          creatorAction: SDK_ERROR_METADATA[error.code].creatorAction,
          error: error.message,
        });
        return;
      }
      console.error("[server-sdk] Request handler failed.");
      const internalError = new SdkProtocolError("INTERNAL_ERROR");
      sendJson(res, 500, {
        code: internalError.code,
        retryable: internalError.retryable,
        creatorAction: SDK_ERROR_METADATA[internalError.code].creatorAction,
        error: internalError.message,
      });
    }
  });

  attachStreamUpgradeHandler(server, game);
  server.listen(port);
  return server;
}
