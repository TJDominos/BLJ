import crypto from "node:crypto";
import type http from "node:http";
import { royalBlackjackGameServer } from "../royalBlackjackRoomServer";
import {
  getFirstHeader,
  resolveAuthenticatedLocalPlayer,
  resolveServerGameId,
} from "./localAuthHelpers";
import {
  broadcastRoomSnapshot,
  buildRoomResumeEnvelopeV2,
  buildRoomSnapshotEnvelopeV2,
  buildRoomSnapshotFrame,
  encodeWsControlFrame,
  encodeWsTextFrame,
  getElapsedSeconds,
  getOrCreateHostedRoom,
  hostedRoomInstances,
  processRoomTickOutcome,
  resolveLocalObservationGrantRecord,
  rolloverToNextMatchIfNeeded,
} from "./localRoomCoordinator";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function attachLocalMockRoomWsUpgrade(httpServer: http.Server): void {
  httpServer.on("upgrade", async (req, socket, head) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const match = url.pathname.match(/^\/ws\/room\/([^/]+)$/);
      if (!match) return;

      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string" || !key.trim()) {
        socket.destroy();
        return;
      }

      const roomId = decodeURIComponent(match[1]);
      const gameId =
        resolveServerGameId(req) || hostedRoomInstances.get(roomId)?.scope.gameId || "";
      if (!gameId) {
        socket.destroy();
        return;
      }
      const resolved = resolveAuthenticatedLocalPlayer(
        req,
        (id) => hostedRoomInstances.get(id),
        roomId
      );
      const playerId = resolved.playerId;
      const inst = await getOrCreateHostedRoom(
        roomId,
        playerId,
        gameId,
        resolved.name,
        resolved.avatar,
        true
      );
      const wsJoinAttemptId =
        url.searchParams.get("joinAttemptId") ||
        getFirstHeader(req.headers, "x-randseed-join-attempt");
      if (wsJoinAttemptId && /^[A-Za-z0-9_-]{4,128}$/.test(wsJoinAttemptId)) {
        inst.lastJoinAttemptId = wsJoinAttemptId;
        inst.lastJoinAttemptAtMs = Date.now();
      }

      const accept = crypto
        .createHash("sha1")
        .update(key.trim() + WS_GUID)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n")
      );

      const rawWsObsGen = url.searchParams.get("observationGeneration");
      const parsedWsObsGen = rawWsObsGen !== null ? Number(rawWsObsGen) : NaN;
      const wsObservationGeneration =
        Number.isSafeInteger(parsedWsObsGen) && parsedWsObsGen >= 1
          ? parsedWsObsGen
          : inst.observationGenerations.get(playerId);
      const wsObservationProtocol =
        url.searchParams.get("observationProtocol") === "2" ? 2 : 1;
      const wsObservationGrant = url.searchParams.get("observationGrant") || undefined;
      const wsObservationResumeGrant =
        url.searchParams.get("observationResumeGrant") || undefined;

      const clientEntry = {
        socket,
        playerId,
        lastSeenMs: Date.now(),
        observationProtocol: wsObservationProtocol,
        observationGeneration: wsObservationGeneration,
        observationGrant: wsObservationGrant,
        observationAcked: Boolean(wsObservationResumeGrant) || inst.observedPlayers.has(playerId),
      };
      inst.sockets.add(clientEntry);

      let disconnected = false;
      const handleWsDisconnect = async () => {
        if (disconnected) return;
        disconnected = true;
        inst.sockets.delete(clientEntry);
        const stillHasOpenSocket = [...inst.sockets].some(
          (c) => c.playerId === playerId && !c.socket.destroyed && c.socket.writable
        );
        if (!stillHasOpenSocket) {
          try {
            inst.state.elapsedSeconds = getElapsedSeconds(inst);
            const remainingRoster = (
              Array.isArray(inst.state?.players) ? inst.state.players : []
            ).filter((p: string) => p !== playerId);
            const leaveRes = await royalBlackjackGameServer.onPlayerLeave(
              playerId,
              inst.state,
              remainingRoster
            );
            inst.state = leaveRes.state;
            inst.playerViews = leaveRes.playerViews as Record<string, any> | undefined;
            inst.broadcasts = leaveRes.broadcasts || [];
            broadcastRoomSnapshot(inst);
          } catch {
            // Ignore leave handling error
          }
        }
      };

      const initialFrame =
        wsObservationProtocol === 2 && wsObservationResumeGrant && wsObservationGeneration
          ? buildRoomResumeEnvelopeV2(inst, playerId, wsObservationGeneration)
          : wsObservationProtocol === 2 && wsObservationGrant
          ? buildRoomSnapshotEnvelopeV2(
              inst,
              resolveLocalObservationGrantRecord(
                inst,
                wsObservationGrant,
                playerId,
                wsObservationGeneration
              )
            )
          : buildRoomSnapshotFrame(inst, undefined, playerId, wsObservationGeneration);

      socket.write(encodeWsTextFrame(JSON.stringify(initialFrame)));

      let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

      const processBuffer = async () => {
        while (buffer.length >= 2) {
          const firstByte = buffer[0];
          const secondByte = buffer[1];
          const opcode = firstByte & 0x0f;
          const isMasked = (secondByte & 0x80) !== 0;
          let payloadLen = secondByte & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buffer.length < 4) return;
            payloadLen = buffer.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buffer.length < 10) return;
            payloadLen = Number(buffer.readBigUInt64BE(2));
            offset = 10;
          }

          const maskLen = isMasked ? 4 : 0;
          if (buffer.length < offset + maskLen + payloadLen) return;

          const mask = isMasked ? buffer.subarray(offset, offset + 4) : null;
          offset += maskLen;
          const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
          buffer = buffer.subarray(offset + payloadLen);

          if (mask) {
            for (let i = 0; i < payload.length; i++) {
              payload[i] ^= mask[i & 3];
            }
          }

          clientEntry.lastSeenMs = Date.now();

          if (opcode === 0x08) {
            socket.end();
            await handleWsDisconnect();
            return;
          }
          if (opcode === 0x09) {
            if (!socket.destroyed && socket.writable) {
              socket.write(encodeWsControlFrame(0x0a, payload));
            }
            continue;
          }
          if (opcode === 0x0a) continue;

          if (opcode === 0x01) {
            try {
              const msg = JSON.parse(payload.toString("utf8"));
              if (msg?.type === "input" && msg.data !== undefined) {
                if (
                  typeof msg.matchId === "string" &&
                  msg.matchId &&
                  msg.matchId !== inst.matchId
                ) {
                  if (!socket.destroyed && socket.writable) {
                    socket.write(
                      encodeWsTextFrame(
                        JSON.stringify({ type: "error", code: "ROOM_CONFLICT" })
                      )
                    );
                  }
                  continue;
                }
                const wsExpectedTick =
                  typeof msg.expectedTick === "number" &&
                  Number.isSafeInteger(msg.expectedTick) &&
                  msg.expectedTick >= 0
                    ? msg.expectedTick
                    : inst.tick;
                const wsActionId =
                  typeof msg.actionId === "string" ? msg.actionId : undefined;
                inst.tick = Math.max(inst.tick + 1, wsExpectedTick + 1);
                const activeRoster: string[] = Array.isArray(inst.state?.players)
                  ? inst.state.players
                  : [];
                const tickRes = await royalBlackjackGameServer.tick(
                  {
                    tick: inst.tick,
                    elapsedSeconds: getElapsedSeconds(inst),
                    serverTimeMs: Date.now(),
                    inputs: [
                      {
                        playerId,
                        data: msg.data,
                        ...(wsActionId ? { actionId: wsActionId } : {}),
                      },
                    ],
                  },
                  inst.state,
                  activeRoster
                );
                await processRoomTickOutcome(inst, tickRes);
                const receipts =
                  wsActionId && tickRes.actionResults
                    ? tickRes.actionResults.map((r) => ({
                        actionId: r.actionId,
                        playerId,
                        expectedTick: wsExpectedTick,
                        committedTick: inst.tick,
                        status: r.status,
                        ...(r.code ? { code: r.code } : {}),
                      }))
                    : undefined;
                if (msg.ack !== false && !socket.destroyed && socket.writable) {
                  socket.write(
                    encodeWsTextFrame(
                      JSON.stringify({ type: "inputAccepted", applied: true })
                    )
                  );
                }
                broadcastRoomSnapshot(inst, receipts);
                if (
                  inst.gameResult?.over &&
                  inst.gameResult?.nextMatchPolicy?.mode === "auto_next_match" &&
                  Number(inst.gameResult?.nextMatchPolicy?.timeoutMs ?? 0) <= 0
                ) {
                  const rolled = await rolloverToNextMatchIfNeeded(inst);
                  if (rolled) broadcastRoomSnapshot(inst);
                }
              } else if (msg?.type === "ping") {
                socket.write(encodeWsTextFrame(JSON.stringify({ type: "pong" })));
              }
            } catch {
              // Ignore malformed client WS frame
            }
          }
        }
      };

      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        void processBuffer();
      });
      socket.on("close", () => {
        void handleWsDisconnect();
      });
      socket.on("error", () => {
        void handleWsDisconnect();
      });
    } catch {
      socket.destroy();
    }
  });
}
