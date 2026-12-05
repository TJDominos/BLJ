import http from "node:http";
import type {
  GameCommand,
  GameManifest,
  JsonValue,
  MatchConfig,
  TickContext,
} from "./types.js";
import { SDK_ERROR_METADATA, SdkProtocolError, type SdkErrorCode } from "./errors.js";
import {
  isRecord,
  normalizeGameCommand,
  normalizeTickContext,
  validateGameCommand,
  validateGameManifest,
  validateJsonValue,
  validatePlayerRoster,
  validateTickContext,
} from "./validators.js";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

export function resolveGameId(configuredId: string | undefined): string | undefined {
  const platformId = process.env.RANDSEED_GAME_ID;
  for (const [name, value] of [["RANDSEED_GAME_ID", platformId], ["gameId", configuredId]] as const) {
    if (value !== undefined && (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value))) {
      throw new TypeError(`${name} must be a valid RandSeed Game ID.`);
    }
  }
  if (platformId !== undefined && configuredId !== undefined && platformId !== configuredId) {
    throw new TypeError("gameId must match the platform-provided RANDSEED_GAME_ID.");
  }
  return platformId;
}

export class RequestError extends Error {
  constructor(
    readonly statusCode: 400 | 413,
    readonly code: SdkErrorCode,
    message: string,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return false;
  }
}

export interface TickRequest {
  ctx: TickContext;
  state: JsonValue;
  players?: string[];
}

export interface StateRequest {
  state: JsonValue;
}

export function isRequestRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new RequestError(400, "INVALID_REQUEST", "Request body must be a JSON object.");
  }
  return value;
}

export function validateRequest<T>(
  value: unknown,
  validator: (input: unknown) => asserts input is T,
  fallbackCode: SdkErrorCode = "INVALID_REQUEST",
): T {
  try {
    validator(value);
  } catch (error) {
    const code = error instanceof SdkProtocolError ? error.code : fallbackCode;
    throw new RequestError(400, code, error instanceof Error ? error.message : "Request validation failed.");
  }
  return value as T;
}

export function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string" && Number(contentLength) > MAX_REQUEST_BODY_BYTES) {
    req.resume();
    throw new RequestError(413, "RESOURCE_LIMIT_EXCEEDED", "Request body exceeds the 1 MiB limit.");
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let settled = false;
    let oversized = false;

    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };

    req.on("data", (chunk: Buffer) => {
      if (oversized) return;
      bytesRead += chunk.length;
      if (bytesRead > MAX_REQUEST_BODY_BYTES) {
        oversized = true;
        chunks.length = 0;
        fail(new RequestError(413, "RESOURCE_LIMIT_EXCEEDED", "Request body exceeds the 1 MiB limit."));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch {
        reject(new RequestError(400, "INVALID_REQUEST", "Request body must contain valid JSON."));
      }
    });

    req.on("error", () => fail(new RequestError(400, "INVALID_REQUEST", "Could not read request body.")));
    req.on("aborted", () => fail(new RequestError(400, "INVALID_REQUEST", "Request body was interrupted.")));
  });
}

export function validateStateRequest(value: unknown): StateRequest {
  const body = isRequestRecord(value);
  if (!Object.hasOwn(body, "state")) {
    throw new RequestError(400, "INVALID_STATE", "state is required.");
  }
  return {
    state: validateRequest<JsonValue>(body.state, validateJsonValue, "INVALID_STATE"),
  };
}

export function validateTickRequest(value: unknown): TickRequest {
  const body = isRequestRecord(value);
  const ctx = validateRequest<TickContext>(body.ctx, validateTickContext, "INVALID_ACTION");
  if (!Object.hasOwn(body, "state")) {
    throw new RequestError(400, "INVALID_STATE", "state is required.");
  }
  if (Object.hasOwn(body, "players")) {
    validateRequest<string[]>(body.players, value => validatePlayerRoster(value, true), "WRONG_ROSTER");
  }
  return {
    ctx: normalizeTickContext(ctx),
    state: validateRequest<JsonValue>(body.state, validateJsonValue, "INVALID_STATE"),
    ...(body.players === undefined ? {} : { players: body.players as string[] }),
  };
}

export function validatePlayerEventRequest(value: unknown): { playerId: string; state: JsonValue; players?: string[] } {
  const body = isRequestRecord(value);
  if (typeof body.playerId !== "string" || body.playerId.trim().length === 0) {
    throw new RequestError(400, "WRONG_ROSTER", "playerId must be a non-empty string.");
  }
  if (Object.hasOwn(body, "players")) {
    const players = body.players;
    if (!Array.isArray(players) || players.length > 100
      || players.some(player => typeof player !== "string" || player.trim().length === 0)
      || new Set(players).size !== players.length) {
      throw new RequestError(400, "WRONG_ROSTER", "players must contain unique, non-empty player IDs.");
    }
  }
  const { state } = validateStateRequest(body);
  return {
    playerId: body.playerId,
    state,
    ...(body.players === undefined ? {} : { players: body.players as string[] }),
  };
}

function validateCommand(value: unknown): asserts value is GameCommand {
  validateGameCommand(value);
}

export function validateCommandRequest(value: unknown): {
  command: GameCommand;
  state: JsonValue;
  players?: string[];
} {
  const body = isRequestRecord(value);
  if (!Object.hasOwn(body, "command")) {
    throw new RequestError(400, "INVALID_ACTION", "command is required.");
  }
  const command = validateRequest<GameCommand>(body.command, validateCommand, "INVALID_ACTION");
  const { state } = validateStateRequest(body);
  if (Object.hasOwn(body, "players")) {
    validateRequest<string[]>(body.players, value => validatePlayerRoster(value, true), "WRONG_ROSTER");
  }
  return {
    command: normalizeGameCommand(command),
    state,
    ...(body.players === undefined ? {} : { players: body.players as string[] }),
  };
}

export function statusForError(code: SdkErrorCode): number {
  if (code === "RESOURCE_LIMIT_EXCEEDED") return 413;
  if (code === "UNSUPPORTED_FEATURE") return 501;
  if (code === "NOT_FOUND") return 404;
  if (code === "INVALID_REQUEST"
    || code === "INVALID_STREAM_MESSAGE"
    || code === "INVALID_OPTIONS"
    || code === "INVALID_STATE"
    || code === "WRONG_ROSTER"
    || code === "INVALID_ACTION"
    || code === "TICK_SEQUENCE_MISMATCH"
    || code === "REPLAY_MISMATCH") return 400;
  return 500;
}

export async function callGame<T>(callback: () => T | Promise<T>): Promise<T> {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof SdkProtocolError) throw error;
    console.error("[server-sdk] Game callback failed.");
    throw new SdkProtocolError("CALLBACK_FAILED");
  }
}

export function validateManifest(value: unknown): asserts value is GameManifest {
  try {
    validateGameManifest(value);
  } catch (error) {
    if (error instanceof SdkProtocolError) throw error;
    throw new SdkProtocolError("INVALID_MANIFEST");
  }
}

export function assertManifestRoster(config: MatchConfig, manifest: GameManifest): void {
  if (config.players.length < manifest.minPlayers || config.players.length > manifest.maxPlayers) {
    throw new RequestError(
      400,
      "WRONG_ROSTER",
      "players must satisfy the game manifest minPlayers and maxPlayers.",
    );
  }
}

export function resolveFallbackRosterFromState(
  state: JsonValue,
  adjustment?: { type: "join" | "leave"; playerId: string },
): string[] | undefined {
  if (!isRecord(state) || !Array.isArray(state.players)) return undefined;
  const base: string[] = [];
  const seen = new Set<string>();
  for (const item of state.players) {
    if (typeof item !== "string" || item.trim().length === 0 || seen.has(item)) {
      return undefined;
    }
    seen.add(item);
    base.push(item);
  }
  if (!adjustment) return base;
  if (adjustment.type === "join") {
    return seen.has(adjustment.playerId) ? base : [...base, adjustment.playerId];
  }
  return base;
}

export function requireProjectionRoster(
  players: readonly string[] | undefined,
  manifest: GameManifest,
  allowEmpty = false,
): void {
  if (manifest.playerViewMode === "private" && players === undefined) {
    throw new RequestError(
      400,
      "WRONG_ROSTER",
      "Private player views require the active players roster in the request.",
    );
  }
  if (players !== undefined
    && ((!allowEmpty && players.length === 0) || players.length > manifest.maxPlayers)) {
    throw new RequestError(400, "WRONG_ROSTER", "players must satisfy the active game roster limits.");
  }
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  if (payload === undefined) {
    throw new Error("Response is not JSON serializable.");
  }
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendSdkError(
  res: http.ServerResponse,
  statusCode: number,
  code: SdkErrorCode,
  message: string = SDK_ERROR_METADATA[code].creatorAction,
): void {
  sendJson(res, statusCode, {
    code,
    retryable: SDK_ERROR_METADATA[code].retryable,
    creatorAction: SDK_ERROR_METADATA[code].creatorAction,
    error: message,
  });
}
