import type { Duplex } from "node:stream";
import { projectBlackjackRoomState } from "../platformContract";
import type { ResolvedLocalMockPlayer } from "./localAuthHelpers";

export interface LocalActionReceipt {
  actionId: string;
  playerId: string;
  expectedTick: number;
  committedTick: number;
  status: "applied" | "rejected" | "unresolved";
  code?: string;
}

export interface HostedRoomInstance {
  roomId: string;
  matchId: string;
  matchSeq: number;
  tick: number;
  startedAtMs: number;
  gameOverAtMs?: number;
  scope: { gameId: string; environment: string; versionId: string };
  state: any;
  playerViews?: Record<string, any>;
  broadcasts: any[];
  gameResult: any;
  matchStatsByPlayer: Record<string, Record<string, number>>;
  sockets: Set<{ socket: Duplex; playerId: string; lastSeenMs: number }>;
  playerJoinedAt: Map<string, number>;
  observationGenerations: Map<string, number>;
  nextGenerationSeq: number;
  generationToPlayer: Map<number, ResolvedLocalMockPlayer>;
  lastMatchedPlayer?: ResolvedLocalMockPlayer;
  recentActionReceipts: LocalActionReceipt[];
  lastJoinAttemptId?: string;
  lastJoinAttemptAtMs?: number;
}

export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function encodeWsControlFrame(
  opcode: number,
  payload: Buffer = Buffer.alloc(0)
): Buffer {
  const body = payload.length > 125 ? payload.subarray(0, 125) : payload;
  const header = Buffer.allocUnsafe(2);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = body.length;
  return body.length > 0 ? Buffer.concat([header, body]) : header;
}

export function buildRoomSnapshotFrame(
  inst: HostedRoomInstance,
  actionReceipts?: LocalActionReceipt[],
  viewerPlayerId?: string
) {
  const playerIds: string[] = Array.isArray(inst.state?.players) ? inst.state.players : [];
  const ownerSet = new Set<string>(
    Array.isArray(inst.state?.ownerPlayerIds) ? inst.state.ownerPlayerIds : []
  );
  const players = playerIds.slice(0, 100).map((pid) => {
    const displayName =
      typeof inst.state?.playerNames?.[pid] === "string" && inst.state.playerNames[pid].trim()
        ? inst.state.playerNames[pid].trim()
        : undefined;
    const avatarUrl =
      typeof inst.state?.playerAvatars?.[pid] === "string" &&
      inst.state.playerAvatars[pid].trim()
        ? inst.state.playerAvatars[pid].trim()
        : undefined;
    return {
      playerId: pid,
      joinedAt: inst.playerJoinedAt.get(pid) ?? inst.startedAtMs,
      ...(displayName ? { displayName } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      isGameCreator: ownerSet.has(pid),
    };
  });

  const authoritativePlayerView =
    viewerPlayerId && inst.playerViews && inst.playerViews[viewerPlayerId]
      ? inst.playerViews[viewerPlayerId]
      : null;
  const statePayload = authoritativePlayerView
    ? authoritativePlayerView
    : (() => {
        const projection = projectBlackjackRoomState(inst.state);
        return viewerPlayerId
          ? {
              ...(projection.publicState as Record<string, unknown>),
              self: {
                playerId: viewerPlayerId,
                privateState: projection.privateStates[viewerPlayerId] || null,
              },
            }
          : projection.publicState;
      })();

  const effectiveReceipts =
    actionReceipts && actionReceipts.length > 0
      ? actionReceipts
      : viewerPlayerId && inst.recentActionReceipts.length > 0
      ? inst.recentActionReceipts.filter((r) => r.playerId === viewerPlayerId).slice(-16)
      : undefined;

  return {
    type: "snapshot" as const,
    scope: inst.scope,
    matchId: inst.matchId,
    matchSeq: inst.matchSeq,
    tick: inst.tick,
    players,
    state: statePayload,
    broadcasts: inst.broadcasts || [],
    gameResult: inst.gameResult || { over: false },
    ...(effectiveReceipts && effectiveReceipts.length > 0
      ? { actionReceipts: effectiveReceipts }
      : {}),
  };
}

export function broadcastRoomSnapshot(
  inst: HostedRoomInstance,
  actionReceipts?: LocalActionReceipt[]
): void {
  if (actionReceipts && actionReceipts.length > 0) {
    for (const r of actionReceipts) {
      if (!inst.recentActionReceipts.some((existing) => existing.actionId === r.actionId)) {
        inst.recentActionReceipts.push(r);
      }
    }
    if (inst.recentActionReceipts.length > 48) {
      inst.recentActionReceipts = inst.recentActionReceipts.slice(-48);
    }
  }
  for (const client of [...inst.sockets]) {
    if (client.socket.destroyed || !client.socket.writable) {
      inst.sockets.delete(client);
      continue;
    }
    const playerReceipts = inst.recentActionReceipts
      .filter((r) => r.playerId === client.playerId)
      .slice(-16);
    const frame = buildRoomSnapshotFrame(
      inst,
      playerReceipts.length > 0 ? playerReceipts : undefined,
      client.playerId
    );
    client.socket.write(encodeWsTextFrame(JSON.stringify(frame)));
  }
}
