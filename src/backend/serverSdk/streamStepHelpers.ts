import type { Duplex } from "node:stream";
import type {
  GameActionResult,
  GameCommand,
  GameManifest,
  GameResult,
  GameResultEvent,
  GameServer,
  JsonValue,
  TickContext,
  TickInput,
} from "./types.js";
import { SDK_ERROR_METADATA, SdkProtocolError } from "./errors.js";
import {
  validateGameResult,
  validateGameStateResult,
  validateGameTickResult,
} from "./contract-validation.js";
import {
  isRecord,
  normalizeGameCommand,
  normalizeTickContext,
  validateGameCommand,
  validateGameManifest,
  validateTickContext,
} from "./validators.js";
import type { StreamStepEvent } from "./stream.js";

export interface AppliedStreamStep<TState> {
  state: TState;
  players: string[];
  broadcasts: JsonValue[];
  persist: boolean;
  joinable?: boolean;
  playerViews?: Record<string, JsonValue>;
  resultUnits: GameResultEvent[];
  actionResults?: GameActionResult[];
  gameResult: GameResult;
}

export interface ParsedReplayStep {
  tick: number;
  inputs: TickInput[];
  events: StreamStepEvent[];
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function sendWsJson(socket: Duplex, body: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  socket.write(encodeWsFrame(0x01, raw));
}

export function streamError(code: ConstructorParameters<typeof SdkProtocolError>[0], message?: string): never {
  throw new SdkProtocolError(code, message);
}

export function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    streamError("INVALID_STREAM_MESSAGE", `${label} contains an unsupported field.`);
  }
}

export function parseArray(value: unknown, code: "INVALID_ACTION" | "INVALID_STREAM_MESSAGE", field: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) streamError(code, `${field} must be an array when provided.`);
  return value;
}

export function parseInputs(value: unknown): TickInput[] {
  const inputs = parseArray(value, "INVALID_ACTION", "inputs");
  try {
    return normalizeTickContext({ tick: 0, elapsedSeconds: 0, inputs, commands: [] }).inputs;
  } catch (error) {
    streamError("INVALID_ACTION", error instanceof Error ? error.message : undefined);
  }
}

function parseEvent(value: unknown): StreamStepEvent {
  if (!isRecord(value)) streamError("INVALID_STREAM_MESSAGE", "Each event must be an object.");
  if (value.type === "join" || value.type === "leave") {
    assertAllowedKeys(value, ["type", "playerId"], "Lifecycle event");
    if (typeof value.playerId !== "string" || value.playerId.trim().length === 0) {
      streamError("INVALID_STREAM_MESSAGE", "Lifecycle events require a non-empty playerId.");
    }
    return { type: value.type, playerId: value.playerId };
  }
  if (value.type === "command") {
    assertAllowedKeys(value, ["type", "command"], "Command event");
    if (!isRecord(value.command)) streamError("INVALID_ACTION", "command must be an object.");
    assertAllowedKeys(value.command, ["type", "data", "payload", "issuer", "timestamp"], "Command");
    try {
      validateGameCommand(value.command as unknown as GameCommand);
    } catch (error) {
      streamError("INVALID_ACTION", error instanceof Error ? error.message : undefined);
    }
    return { type: "command", command: normalizeGameCommand(value.command as unknown as GameCommand) };
  }
  return streamError("INVALID_STREAM_MESSAGE", "events contains an unsupported event type.");
}

export function parseEvents(value: unknown): StreamStepEvent[] {
  return parseArray(value, "INVALID_STREAM_MESSAGE", "events").map(parseEvent);
}

export function parseResyncPlayers(value: unknown): string[] {
  const players = parseArray(value, "INVALID_STREAM_MESSAGE", "resyncPlayers");
  if (players.some(player => typeof player !== "string" || player.trim().length === 0)
    || new Set(players).size !== players.length) {
    streamError("INVALID_STREAM_MESSAGE", "resyncPlayers must contain unique, non-empty player IDs.");
  }
  return players as string[];
}

export function parseReplayStep(value: unknown): ParsedReplayStep {
  if (!isRecord(value) || !Number.isSafeInteger(value.tick) || (value.tick as number) < 0) {
    streamError("INVALID_STREAM_MESSAGE", "Each replay step must have a non-negative safe-integer tick.");
  }
  assertAllowedKeys(value, ["tick", "inputs", "events"], "Replay step");
  return {
    tick: value.tick as number,
    inputs: parseInputs(value.inputs),
    events: parseEvents(value.events),
  };
}

export async function invokeGame<T>(name: string, callback: () => T | Promise<T>): Promise<T> {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof SdkProtocolError) throw error;
    console.error(`[server-sdk] Stream game callback failed: ${name}.`);
    throw new SdkProtocolError("CALLBACK_FAILED");
  }
}

export function validateStreamManifest(value: unknown): asserts value is GameManifest {
  try {
    validateGameManifest(value);
  } catch (error) {
    if (error instanceof SdkProtocolError) throw error;
    streamError("INVALID_MANIFEST");
  }
}

export function validateRosterBounds(players: readonly string[], manifest: GameManifest): void {
  if (players.length > manifest.maxPlayers) {
    streamError("WRONG_ROSTER", "The active roster exceeds manifest.maxPlayers.");
  }
}

function assertActiveRoster(players: readonly string[], inputs: readonly TickInput[]): void {
  const active = new Set(players);
  const actionIds = new Set<string>();
  for (const input of inputs) {
    if (!active.has(input.playerId)) streamError("WRONG_ROSTER");
    if (input.actionId !== undefined && actionIds.has(input.actionId)) {
      streamError("INVALID_ACTION", "A tick must not repeat an actionId.");
    }
    if (input.actionId !== undefined) actionIds.add(input.actionId);
  }
}

export async function applySingleStep<TState>(
  game: GameServer<TState>,
  manifest: GameManifest,
  tickRateHz: number,
  curState: TState,
  currentPlayers: readonly string[],
  tick: number,
  inputs: TickInput[],
  events: StreamStepEvent[],
  resyncPlayers: readonly string[],
): Promise<AppliedStreamStep<TState>> {
  let state = curState;
  const players = [...currentPlayers];
  const broadcasts: JsonValue[] = [];
  const resultUnits: GameResultEvent[] = [];
  let joinable: boolean | undefined;
  let playerViews: Record<string, JsonValue> | undefined;
  const privateViewsRequired = manifest.playerViewMode === "private";

  const expectedPlayers = [...players];
  for (const event of events) {
    if (event.type === "join") {
      if (!expectedPlayers.includes(event.playerId)) {
        expectedPlayers.push(event.playerId);
        validateRosterBounds(expectedPlayers, manifest);
      }
    } else if (event.type === "leave") {
      const index = expectedPlayers.indexOf(event.playerId);
      if (index < 0) streamError("WRONG_ROSTER");
      expectedPlayers.splice(index, 1);
    }
  }
  assertActiveRoster(expectedPlayers, inputs);
  for (const playerId of resyncPlayers) {
    if (!expectedPlayers.includes(playerId)) streamError("WRONG_ROSTER");
  }

  function applyStateResult(
    result: unknown,
  ): asserts result is Record<string, unknown> & { state: TState } {
    validateGameStateResult(result, players, privateViewsRequired);
  }

  for (const event of events) {
    if (event.type === "join") {
      if (!players.includes(event.playerId)) {
        players.push(event.playerId);
        validateRosterBounds(players, manifest);
      }
      const result = await invokeGame("onPlayerJoin", () => game.onPlayerJoin(event.playerId, state, [...players]));
      applyStateResult(result);
      state = result.state;
      if (result.broadcasts) broadcasts.push(...(result.broadcasts as JsonValue[]));
      if (result.resultUnits) resultUnits.push(...result.resultUnits as GameResultEvent[]);
      if (result.joinable !== undefined) joinable = result.joinable as boolean;
      if (result.playerViews !== undefined) playerViews = result.playerViews as Record<string, JsonValue>;
    } else if (event.type === "leave") {
      const playerIndex = players.indexOf(event.playerId);
      if (playerIndex < 0) streamError("WRONG_ROSTER");
      players.splice(playerIndex, 1);
      const result = await invokeGame("onPlayerLeave", () => game.onPlayerLeave(event.playerId, state, [...players]));
      applyStateResult(result);
      state = result.state;
      if (result.broadcasts) broadcasts.push(...(result.broadcasts as JsonValue[]));
      if (result.resultUnits) resultUnits.push(...result.resultUnits as GameResultEvent[]);
      if (result.joinable !== undefined) joinable = result.joinable as boolean;
      if (result.playerViews !== undefined) playerViews = result.playerViews as Record<string, JsonValue>;
    } else {
      if (typeof game.onCommand !== "function") streamError("UNSUPPORTED_FEATURE");
      const result = await invokeGame("onCommand", () => game.onCommand!(event.command, state, [...players]));
      applyStateResult(result);
      state = result.state;
      if (result.broadcasts) broadcasts.push(...(result.broadcasts as JsonValue[]));
      if (result.resultUnits) resultUnits.push(...result.resultUnits as GameResultEvent[]);
      if (result.joinable !== undefined) joinable = result.joinable as boolean;
      if (result.playerViews !== undefined) playerViews = result.playerViews as Record<string, JsonValue>;
    }
  }

  const tickContext: TickContext = {
    tick,
    elapsedSeconds: tick / tickRateHz,
    inputs,
    commands: [],
  };
  try {
    validateTickContext(tickContext);
  } catch (error) {
    streamError("INVALID_ACTION", error instanceof Error ? error.message : undefined);
  }
  const tickResult = await invokeGame("tick", () => game.tick(tickContext, state, [...players]));
  validateGameTickResult(tickResult, inputs, players, privateViewsRequired);
  state = tickResult.state;
  if (tickResult.broadcasts) broadcasts.push(...(tickResult.broadcasts as JsonValue[]));
  if (tickResult.resultUnits) resultUnits.push(...tickResult.resultUnits as GameResultEvent[]);
  if (tickResult.joinable !== undefined) joinable = tickResult.joinable;
  if (tickResult.playerViews !== undefined) playerViews = tickResult.playerViews as Record<string, JsonValue>;

  const gameResult = { ...(await invokeGame("isGameOver", () => game.isGameOver(state))) };
  validateGameResult(gameResult);
  if (gameResult.resultUnits) {
    resultUnits.push(...gameResult.resultUnits as GameResultEvent[]);
    delete gameResult.resultUnits;
  }
  if (gameResult.over && joinable !== undefined) joinable = false;
  validateGameStateResult(
    { state, ...(playerViews === undefined ? {} : { playerViews }) },
    players,
    privateViewsRequired,
  );

  return {
    state,
    players,
    broadcasts,
    persist: tickResult.persist,
    ...(joinable === undefined ? {} : { joinable }),
    ...(playerViews === undefined ? {} : { playerViews }),
    resultUnits,
    ...(tickResult.actionResults === undefined
      ? {}
      : { actionResults: tickResult.actionResults as GameActionResult[] }),
    gameResult,
  };
}

export function errorFrame(error: unknown, tick?: number): Record<string, unknown> {
  if (error instanceof SdkProtocolError) {
    return {
      type: "error",
      ...(tick === undefined ? {} : { tick }),
      code: error.code,
      retryable: error.retryable,
      creatorAction: SDK_ERROR_METADATA[error.code].creatorAction,
      error: error.message,
    };
  }
  console.error("[server-sdk] Session Stream handler failed.");
  const internalError = new SdkProtocolError("INTERNAL_ERROR");
  return {
    type: "error",
    ...(tick === undefined ? {} : { tick }),
    code: internalError.code,
    retryable: internalError.retryable,
    creatorAction: SDK_ERROR_METADATA[internalError.code].creatorAction,
    error: internalError.message,
  };
}
