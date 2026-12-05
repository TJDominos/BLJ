import crypto from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";
import type {
  GameActionResult,
  GameCommand,
  GameManifest,
  GameResult,
  GameResultEvent,
  GameServer,
  JsonValue,
  StreamDurability,
  TickInput,
} from "./types.js";
import { SdkProtocolError } from "./errors.js";
import {
  validateGameResult,
  validateGameStateResult,
} from "./contract-validation.js";
import {
  isRecord,
  validateJsonValue,
  validatePlayerRoster,
} from "./validators.js";
import {
  applySingleStep,
  assertAllowedKeys,
  encodeWsFrame,
  errorFrame,
  invokeGame,
  parseArray,
  parseEvents,
  parseInputs,
  parseReplayStep,
  parseResyncPlayers,
  sendWsJson,
  streamError,
  validateRosterBounds,
  validateStreamManifest,
} from "./streamStepHelpers.js";

export const STREAM_PROTOCOL_V1 = "session-v1";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;

export type { StreamDurability };

export interface StreamStepEventJoin {
  type: "join";
  playerId: string;
}

export interface StreamStepEventLeave {
  type: "leave";
  playerId: string;
}

export interface StreamStepEventCommand {
  type: "command";
  command: GameCommand;
}

export type StreamStepEvent =
  | StreamStepEventJoin
  | StreamStepEventLeave
  | StreamStepEventCommand;

export interface StreamReplayStep {
  tick: number;
  inputs?: TickInput[];
  events?: StreamStepEvent[];
}

export interface HydrateMessage {
  type: "hydrate";
  matchId: string;
  tickRateHz: number;
  tick: number;
  state: JsonValue;
  players?: string[];
  playerViews?: Record<string, JsonValue>;
  replay?: StreamReplayStep[];
  resyncPlayers?: string[];
}

export interface StepMessage {
  type: "step";
  tick: number;
  inputs?: TickInput[];
  events?: StreamStepEvent[];
  resyncPlayers?: string[];
  wantState?: boolean;
}

class NodeStreamSession<TState = unknown> {
  private tickRateHz = 20;
  private tick = 0;
  private state: TState | undefined;
  private players: string[] = [];
  private manifest: GameManifest | undefined;
  private hydrated = false;
  private gameOver = false;

  constructor(private readonly game: GameServer<TState>) {}

  async handleMessage(raw: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(raw)) return errorFrame(new SdkProtocolError("INVALID_STREAM_MESSAGE"));
    if (raw.type === "hydrate") return this.hydrate(raw);
    if (raw.type === "step") return this.step(raw);
    return errorFrame(new SdkProtocolError("INVALID_STREAM_MESSAGE", "Unsupported stream message type."));
  }

  private reset(): void {
    this.state = undefined;
    this.players = [];
    this.manifest = undefined;
    this.tick = 0;
    this.tickRateHz = 20;
    this.gameOver = false;
    this.hydrated = false;
  }

  private async hydrate(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.reset();
    const messageTick = Number.isSafeInteger(message.tick) ? message.tick as number : undefined;
    try {
      assertAllowedKeys(
        message,
        ["type", "matchId", "tickRateHz", "tick", "state", "players", "playerViews", "replay", "resyncPlayers"],
        "Hydrate",
      );
      if (typeof message.matchId !== "string"
        || message.matchId.trim().length === 0
        || typeof message.tickRateHz !== "number"
        || !Number.isFinite(message.tickRateHz)
        || message.tickRateHz < 1
        || message.tickRateHz > 60
        || messageTick === undefined
        || messageTick < 0
        || !Object.hasOwn(message, "state")) {
        streamError("INVALID_STREAM_MESSAGE", "Hydrate requires matchId, tickRateHz, tick, and state.");
      }
      const tickRateHz = message.tickRateHz as number;
      const replayRaw = parseArray(message.replay, "INVALID_STREAM_MESSAGE", "replay");
      const replay = replayRaw.map(parseReplayStep);
      const resyncPlayers = parseResyncPlayers(message.resyncPlayers);
      const manifest = await invokeGame("manifest", () => this.game.manifest());
      validateStreamManifest(manifest);

      const fallbackStatePlayers =
        !Object.hasOwn(message, "players") &&
        isRecord(message.state) &&
        Array.isArray(message.state.players)
          ? message.state.players
          : undefined;
      if (!Object.hasOwn(message, "players") && fallbackStatePlayers === undefined) {
        streamError("WRONG_ROSTER", "Hydrate requires the active players roster.");
      }
      const players = Object.hasOwn(message, "players") ? message.players : fallbackStatePlayers;
      validatePlayerRoster(players, true);
      const activePlayers = players as string[];
      validateRosterBounds(activePlayers, manifest);
      if (Object.hasOwn(message, "resyncPlayers")) {
        for (const playerId of resyncPlayers) {
          if (!activePlayers.includes(playerId)) streamError("WRONG_ROSTER");
        }
      }
      try {
        validateJsonValue(message.state);
      } catch {
        streamError("INVALID_STATE");
      }

      let curTick = messageTick;
      let curState = message.state as TState;
      let curPlayers = [...activePlayers];
      const broadcasts: JsonValue[] = [];
      const resultUnits: GameResultEvent[] = [];
      const actionResults: GameActionResult[] = [];
      let joinable: boolean | undefined;
      let lastViews: Record<string, JsonValue> | undefined;
      const privateViewsRequired = manifest.playerViewMode === "private";

      if (message.playerViews !== undefined) {
        validateGameStateResult(
          { state: curState, playerViews: message.playerViews },
          curPlayers,
          privateViewsRequired && replay.length === 0,
        );
        lastViews = message.playerViews as Record<string, JsonValue>;
      } else if (privateViewsRequired && replay.length === 0) {
        validateGameStateResult({ state: curState }, curPlayers, true);
      }

      const initialResult = { ...(await invokeGame("isGameOver", () => this.game.isGameOver(curState))) };
      validateGameResult(initialResult);
      if (initialResult.resultUnits) resultUnits.push(...initialResult.resultUnits);
      delete initialResult.resultUnits;
      let gameResult: GameResult = initialResult;

      for (const step of replay) {
        if (gameResult.over || step.tick !== curTick + 1) {
          streamError("REPLAY_MISMATCH", "Replay must continue from the checkpoint with contiguous ticks before game over.");
        }
        const out = await applySingleStep(
          this.game,
          manifest,
          tickRateHz,
          curState,
          curPlayers,
          step.tick,
          step.inputs,
          step.events,
          [],
        );
        curTick = step.tick;
        curState = out.state;
        curPlayers = out.players;
        broadcasts.push(...out.broadcasts);
        resultUnits.push(...out.resultUnits);
        if (out.actionResults) actionResults.push(...out.actionResults);
        if (out.joinable !== undefined) joinable = out.joinable;
        lastViews = out.playerViews;
        gameResult = out.gameResult;
      }

      this.tickRateHz = tickRateHz;
      this.tick = curTick;
      this.state = curState;
      this.players = curPlayers;
      this.manifest = manifest;
      this.hydrated = true;
      this.gameOver = gameResult.over;
      return {
        type: "hydrated",
        matchId: message.matchId,
        tick: curTick,
        ...(replay.length > 0 ? { state: curState } : {}),
        ...(lastViews === undefined ? {} : { playerViews: lastViews }),
        ...(broadcasts.length === 0 ? {} : { broadcasts }),
        ...(joinable === undefined ? {} : { joinable }),
        ...(resultUnits.length === 0 ? {} : { resultUnits }),
        ...(actionResults.length === 0 ? {} : { actionResults }),
        gameResult,
      };
    } catch (error) {
      this.reset();
      return errorFrame(error, messageTick);
    }
  }

  private async step(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    const tick = Number.isSafeInteger(message.tick) ? message.tick as number : undefined;
    try {
      assertAllowedKeys(message, ["type", "tick", "inputs", "events", "resyncPlayers", "wantState"], "Step");
      if (tick === undefined || tick < 0) {
        streamError("INVALID_STREAM_MESSAGE", "step.tick must be a non-negative safe integer.");
      }
      const inputs = parseInputs(message.inputs);
      const events = parseEvents(message.events);
      const resyncPlayers = parseResyncPlayers(message.resyncPlayers);
      if (message.wantState !== undefined && typeof message.wantState !== "boolean") {
        streamError("INVALID_STREAM_MESSAGE", "wantState must be a boolean when provided.");
      }
      if (!this.hydrated || this.state === undefined) {
        streamError("INVALID_STREAM_MESSAGE", "Stream session is not hydrated.");
      }
      if (this.gameOver) return { type: "ignoredAfterGameOver", tick };
      if (this.tick >= Number.MAX_SAFE_INTEGER || tick !== this.tick + 1) {
        streamError("TICK_SEQUENCE_MISMATCH", `Expected tick ${this.tick + 1}.`);
      }
      const manifest = this.manifest;
      if (manifest === undefined) streamError("INVALID_STREAM_MESSAGE", "Stream manifest is unavailable.");
      const out = await applySingleStep(
        this.game,
        manifest,
        this.tickRateHz,
        structuredClone(this.state),
        this.players,
        tick,
        inputs,
        events,
        resyncPlayers,
      );
      const includeState =
        message.wantState === true
        || events.length > 0
        || out.persist
        || out.resultUnits.length > 0
        || out.gameResult.over;
      this.tick = tick;
      this.state = out.state;
      this.players = out.players;
      this.gameOver = out.gameResult.over;
      return {
        type: "stepResult",
        tick,
        ...(includeState ? { state: out.state } : {}),
        ...(out.playerViews === undefined ? {} : { playerViews: out.playerViews }),
        broadcasts: out.broadcasts,
        persist: out.persist,
        ...(out.joinable === undefined ? {} : { joinable: out.joinable }),
        ...(out.resultUnits.length === 0 ? {} : { resultUnits: out.resultUnits }),
        ...(out.actionResults === undefined ? {} : { actionResults: out.actionResults }),
        gameResult: out.gameResult,
      };
    } catch (error) {
      if (error instanceof SdkProtocolError
        && ["CALLBACK_FAILED", "INVALID_RESULT", "INVALID_STATE", "INVALID_GAME_OVER_POLICY", "RESOURCE_LIMIT_EXCEEDED", "INTERNAL_ERROR"].includes(error.code)) {
        this.reset();
      }
      return errorFrame(error, tick);
    }
  }
}

export function resolveStreamDurability(game: GameServer): StreamDurability | undefined {
  const raw = typeof game.durability === "function" ? game.durability() : game.durability;
  return raw === "checkpoint" || raw === "strict" ? raw : undefined;
}

export function attachStreamUpgradeHandler(server: http.Server, game: GameServer): void {
  const activeSockets = new Set<Duplex>();
  server.on("close", () => {
    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
  });

  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`).pathname;
    const key = req.headers["sec-websocket-key"];
    if (pathname !== "/stream" || typeof key !== "string" || key.length === 0) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));

    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    const durability = resolveStreamDurability(game);
    const durabilityHeader = durability ? `X-RandSeed-Stream-Durability: ${durability}\r\n` : "";
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        `X-RandSeed-Stream-Protocol: ${STREAM_PROTOCOL_V1}\r\n` +
        `${durabilityHeader}\r\n`,
    );

    const session = new NodeStreamSession(game);
    let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentChunks: Buffer[] = [];
    let fragmentBytes = 0;
    let fragmentOpcode = 0;
    let queue = Promise.resolve();

    const dispatchMessage = (payload: Buffer) => {
      const text = payload.toString("utf8");
      queue = queue.then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          sendWsJson(socket, errorFrame(new SdkProtocolError("INVALID_STREAM_MESSAGE")));
          return;
        }
        const reply = await session.handleMessage(parsed);
        sendWsJson(socket, reply);
      });
    };

    const rejectOversizedFrame = () => {
      sendWsJson(socket, errorFrame(new SdkProtocolError("RESOURCE_LIMIT_EXCEEDED")));
      const closePayload = Buffer.allocUnsafe(2);
      closePayload.writeUInt16BE(1009, 0);
      socket.end(encodeWsFrame(0x08, closePayload));
    };

    const processFrames = () => {
      while (buffer.length >= 2) {
        const first = buffer[0]!;
        const second = buffer[1]!;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let payloadLen = second & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
            rejectOversizedFrame();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
          rejectOversizedFrame();
          return;
        }

        const maskBytes = masked ? 4 : 0;
        if (buffer.length < offset + maskBytes + payloadLen) return;

        const payload = Buffer.from(buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen));
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i++) {
            payload[i]! ^= mask[i & 3]!;
          }
        }
        buffer = buffer.subarray(offset + maskBytes + payloadLen);

        if (opcode === 0x08) {
          socket.write(encodeWsFrame(0x08, Buffer.alloc(0)));
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          socket.write(encodeWsFrame(0x0a, payload));
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }
        if (opcode === 0x01 || opcode === 0x02) {
          if (fin) {
            dispatchMessage(payload);
          } else {
            fragmentOpcode = opcode;
            fragmentChunks = [payload];
            fragmentBytes = payload.length;
          }
        } else if (opcode === 0x00 && fragmentOpcode !== 0) {
          fragmentBytes += payload.length;
          if (fragmentBytes > MAX_WS_PAYLOAD_BYTES) {
            rejectOversizedFrame();
            return;
          }
          fragmentChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragmentChunks, fragmentBytes);
            fragmentChunks = [];
            fragmentBytes = 0;
            fragmentOpcode = 0;
            dispatchMessage(full);
          }
        }
      }
    };

    if (buffer.length > 0) processFrames();
    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      processFrames();
    });
    socket.on("error", () => socket.destroy());
  });
}
