import crypto from "node:crypto";
import type { Duplex } from "node:stream";
import { projectBlackjackRoomState } from "../platformContract";
import type { ResolvedLocalMockPlayer } from "./localAuthHelpers";

const LOCAL_OBSERVATION_PROOF_SECRET = crypto.randomBytes(32);

export interface LocalActionReceipt {
  actionId: string;
  playerId: string;
  expectedTick: number;
  committedTick: number;
  status: "applied" | "rejected" | "unresolved";
  code?: string;
}

export interface LocalObservationGrantRecord {
  playerId: string;
  observationGeneration: number;
  admissionRevision: number;
  expiresAtMs: number;
}

export interface HostedRoomSocketClient {
  socket: Duplex;
  playerId: string;
  lastSeenMs: number;
  observationProtocol?: number;
  observationGeneration?: number;
  observationGrant?: string;
  observationAcked?: boolean;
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
  sockets: Set<HostedRoomSocketClient>;
  playerJoinedAt: Map<string, number>;
  observationGenerations: Map<string, number>;
  observationGrants: Map<string, LocalObservationGrantRecord>;
  observedPlayers: Set<string>;
  nextGenerationSeq: number;
  generationToPlayer: Map<number, ResolvedLocalMockPlayer>;
  lastMatchedPlayer?: ResolvedLocalMockPlayer;
  recentActionReceipts: LocalActionReceipt[];
  lastJoinAttemptId?: string;
  lastJoinAttemptAtMs?: number;
}

export function issueLocalObservationGrant(expiresAtMs: number): string {
  const safeExpiresAtMs = Math.max(1, Math.floor(expiresAtMs));
  const nonce = crypto.randomBytes(16).toString("hex");
  const signature = crypto
    .createHmac("sha256", LOCAL_OBSERVATION_PROOF_SECRET)
    .update(`${safeExpiresAtMs}.${nonce}`)
    .digest("hex");
  return `${safeExpiresAtMs}.${nonce}.${signature}`;
}

export function resolveLocalObservationGrantRecord(
  inst: HostedRoomInstance,
  grant: string,
  fallbackPlayerId: string,
  fallbackGeneration?: number
): LocalObservationGrantRecord {
  const existing = inst.observationGrants.get(grant);
  if (existing) return existing;
  const parsedExpiry = Number(grant.split(".")[0]);
  const expiresAtMs =
    Number.isSafeInteger(parsedExpiry) && parsedExpiry > 0
      ? parsedExpiry
      : Date.now() + 60_000;
  const observationGeneration =
    typeof fallbackGeneration === "number" &&
    Number.isSafeInteger(fallbackGeneration) &&
    fallbackGeneration >= 1
      ? fallbackGeneration
      : Math.max(1, inst.observationGenerations.get(fallbackPlayerId) ?? 1);
  const record: LocalObservationGrantRecord = {
    playerId: fallbackPlayerId,
    observationGeneration,
    admissionRevision: Math.max(1, observationGeneration),
    expiresAtMs,
  };
  inst.observationGrants.set(grant, record);
  return record;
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

export function buildLocalRoomObservationProof(
  inst: HostedRoomInstance,
  playerId: string,
  observationGeneration: number
) {
  const claims = {
    scope: {
      gameId: inst.scope.gameId,
      environment: inst.scope.environment,
      versionId: inst.scope.versionId,
    },
    playerId,
    roomId: inst.roomId,
    matchId: inst.matchId,
    admissionRevision: Math.max(1, observationGeneration),
    observationGeneration,
    expiresAtMs: Date.now() + 60_000,
    tick: inst.tick,
  };
  const signature = crypto
    .createHmac("sha256", LOCAL_OBSERVATION_PROOF_SECRET)
    .update(JSON.stringify(claims))
    .digest("hex");
  return { claims, signature };
}

export function buildRoomSnapshotFrame(
  inst: HostedRoomInstance,
  actionReceipts?: LocalActionReceipt[],
  viewerPlayerId?: string,
  observationGeneration?: number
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

  const hasValidObservationGen =
    Boolean(viewerPlayerId) &&
    typeof observationGeneration === "number" &&
    Number.isSafeInteger(observationGeneration) &&
    observationGeneration >= 1;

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
    ...(hasValidObservationGen
      ? {
          roomObservationProof: buildLocalRoomObservationProof(
            inst,
            viewerPlayerId!,
            observationGeneration!
          ),
        }
      : {}),
  };
}

export function buildRoomSnapshotEnvelopeV2(
  inst: HostedRoomInstance,
  grantRecord: LocalObservationGrantRecord,
  actionReceipts?: LocalActionReceipt[]
) {
  const snapshot = buildRoomSnapshotFrame(inst, actionReceipts, grantRecord.playerId);
  const payload = JSON.stringify(snapshot);
  const payloadSha256 = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  const claims = {
    scope: {
      gameId: inst.scope.gameId,
      environment: inst.scope.environment,
      versionId: inst.scope.versionId,
    },
    playerId: grantRecord.playerId,
    roomId: inst.roomId,
    matchId: snapshot.matchId,
    admissionRevision: grantRecord.admissionRevision,
    observationGeneration: grantRecord.observationGeneration,
    expiresAtMs: grantRecord.expiresAtMs,
    tick: snapshot.tick,
    payloadSha256,
    authority: "open" as const,
  };
  const signature = crypto
    .createHmac("sha256", LOCAL_OBSERVATION_PROOF_SECRET)
    .update(JSON.stringify(claims))
    .digest("hex");
  return {
    type: "snapshotV2" as const,
    payload,
    proof: { claims, signature },
  };
}

export function buildRoomResumeEnvelopeV2(
  inst: HostedRoomInstance,
  playerId: string,
  observationGeneration: number,
  actionReceipts?: LocalActionReceipt[]
) {
  const snapshot = buildRoomSnapshotFrame(inst, actionReceipts, playerId);
  return {
    type: "snapshotResumeV2" as const,
    observationGeneration,
    roomId: inst.roomId,
    playerId,
    snapshot,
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
    const receiptsArg = playerReceipts.length > 0 ? playerReceipts : undefined;
    const frame =
      client.observationProtocol === 2 && !client.observationAcked && client.observationGrant
        ? buildRoomSnapshotEnvelopeV2(
            inst,
            resolveLocalObservationGrantRecord(
              inst,
              client.observationGrant,
              client.playerId,
              client.observationGeneration
            ),
            receiptsArg
          )
        : buildRoomSnapshotFrame(inst, receiptsArg, client.playerId);
    client.socket.write(encodeWsTextFrame(JSON.stringify(frame)));
  }
}
