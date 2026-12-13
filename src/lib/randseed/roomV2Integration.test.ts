import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import { RoomClient, type RoomConnectionStatus } from "@randseed/game-sdk";
import { encodeWsTextFrame, issueLocalObservationGrant } from "../../backend/localMock/localWsCodec";
import { resolveRoomBaseUrl } from "./roomSnapshotHelpers";
import { RoomLifecycleTracker } from "./roomLifecycleState";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TEST_SCOPE = { gameId: "royal-blackjack", environment: "test", versionId: "v2" };
const PROOF_SECRET = crypto.randomBytes(32);

function signClaims(claims: Record<string, unknown>): string {
  return crypto
    .createHmac("sha256", PROOF_SECRET)
    .update(JSON.stringify(claims))
    .digest("hex");
}

function buildSnapshotPayload(
  roomId: string,
  playerId: string,
  tick: number,
  gameOver: boolean
) {
  return {
    type: "snapshot" as const,
    scope: TEST_SCOPE,
    matchId: `${roomId}_m1`,
    matchSeq: 1,
    tick,
    players: [{ playerId, joinedAt: 1 }],
    state: { roomTag: roomId, viewRev: tick, phase: "betting" },
    broadcasts: [],
    gameResult: gameOver ? { over: true } : { over: false },
  };
}

function buildSnapshotV2(params: {
  roomId: string;
  playerId: string;
  generation: number;
  expiresAtMs: number;
  tick: number;
  authority: "open" | "terminal";
}) {
  const snapshot = buildSnapshotPayload(
    params.roomId,
    params.playerId,
    params.tick,
    params.authority === "terminal"
  );
  const payload = JSON.stringify(snapshot);
  const payloadSha256 = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  const claims = {
    scope: TEST_SCOPE,
    playerId: params.playerId,
    roomId: params.roomId,
    matchId: snapshot.matchId,
    admissionRevision: params.generation,
    observationGeneration: params.generation,
    expiresAtMs: params.expiresAtMs,
    tick: snapshot.tick,
    payloadSha256,
    authority: params.authority,
  };
  return {
    type: "snapshotV2" as const,
    payload,
    proof: { claims, signature: signClaims(claims) },
  };
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

async function waitFor(check: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

interface MockRoomV2Harness {
  baseUrl: string;
  matchRequests: Array<{ query: string; body: Record<string, unknown> }>;
  observedAcks: Array<Record<string, unknown>>;
  barrierRequests: string[];
  wsUpgrades: Array<{ roomId: string; params: URLSearchParams }>;
  dropAllSockets: () => void;
  setNextMatchMode: (mode: "normal" | "resume" | "replace" | "terminal") => void;
  close: () => Promise<void>;
}

async function startMockRoomV2Server(): Promise<MockRoomV2Harness> {
  const matchRequests: Array<{ query: string; body: Record<string, unknown> }> = [];
  const observedAcks: Array<Record<string, unknown>> = [];
  const barrierRequests: string[] = [];
  const wsUpgrades: Array<{ roomId: string; params: URLSearchParams }> = [];
  const openSockets = new Set<Duplex>();

  let mode: "normal" | "resume" | "replace" | "terminal" = "normal";
  let genSeq = 0;
  const latestEnvelopeByGrant = new Map<
    string,
    ReturnType<typeof buildSnapshotV2>
  >();
  const playerId = "player_v2_test";

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    if (req.method === "POST" && url.pathname === "/api/match") {
      const body = await readJsonBody(req);
      matchRequests.push({ query: url.search, body });
      genSeq += 1;
      const expiresAtMs = Date.now() + 60_000;
      const expectedRoomId = url.searchParams.get("expectedRoomId");

      if (mode === "resume" && expectedRoomId === "room_a") {
        sendJson(res, 200, {
          success: true,
          data: {
            roomId: "room_a",
            playerId,
            ready: true,
            status: "ready",
            scope: TEST_SCOPE,
            observationProtocol: 2,
            observationGeneration: genSeq,
            observationResumeGrant: issueLocalObservationGrant(expiresAtMs),
          },
        });
        return;
      }

      if (mode === "replace" && expectedRoomId === "room_a") {
        const observationGrant = issueLocalObservationGrant(expiresAtMs);
        latestEnvelopeByGrant.set(
          observationGrant,
          buildSnapshotV2({
            roomId: "room_b",
            playerId,
            generation: genSeq,
            expiresAtMs,
            tick: 1,
            authority: "open",
          })
        );
        sendJson(res, 200, {
          success: true,
          data: {
            roomId: "room_b",
            playerId,
            ready: true,
            status: "ready",
            scope: TEST_SCOPE,
            observationProtocol: 2,
            observationGeneration: genSeq,
            observationGrant,
            faultRoomReplacement: { oldRoomId: "room_a", replacementRoomId: "room_b" },
          },
        });
        return;
      }

      const roomId = mode === "terminal" ? "room_terminal" : "room_a";
      const observationGrant = issueLocalObservationGrant(expiresAtMs);
      latestEnvelopeByGrant.set(
        observationGrant,
        buildSnapshotV2({
          roomId,
          playerId,
          generation: genSeq,
          expiresAtMs,
          tick: mode === "terminal" ? 5 : 1,
          authority: mode === "terminal" ? "terminal" : "open",
        })
      );
      sendJson(res, 200, {
        success: true,
        data: {
          roomId,
          playerId,
          ready: true,
          status: "ready",
          scope: TEST_SCOPE,
          observationProtocol: 2,
          observationGeneration: genSeq,
          observationGrant,
        },
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/match/observed") {
      observedAcks.push(await readJsonBody(req));
      sendJson(res, 200, {
        success: true,
        data: {
          acknowledged: true,
          roomClosed: mode === "terminal",
          terminalProjectionAuthorized: mode === "terminal",
        },
      });
      return;
    }

    const stateMatch = url.pathname.match(/^\/api\/room\/([^/]+)\/state$/);
    if (req.method === "GET" && stateMatch) {
      barrierRequests.push(url.pathname + url.search);
      const env = latestEnvelopeByGrant.get(url.searchParams.get("observationGrant") || "");
      if (!env) {
        sendJson(res, 404, { success: false, code: "GRANT_NOT_FOUND" });
        return;
      }
      sendJson(res, 200, {
        success: true,
        data:
          env.proof.claims.authority === "terminal"
            ? { authority: "terminal", proof: env.proof }
            : { authority: "open", snapshot: env },
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const match = url.pathname.match(/^\/ws\/room\/([^/]+)$/);
    const key = req.headers["sec-websocket-key"];
    if (!match || typeof key !== "string") {
      socket.destroy();
      return;
    }
    const roomId = decodeURIComponent(match[1]);
    wsUpgrades.push({ roomId, params: url.searchParams });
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
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    socket.on("error", () => openSockets.delete(socket));

    const resumeGrant = url.searchParams.get("observationResumeGrant");
    const obsGrant = url.searchParams.get("observationGrant");
    const obsGen = Number(url.searchParams.get("observationGeneration") || "1");
    if (resumeGrant) {
      const resumeFrame = {
        type: "snapshotResumeV2",
        observationGeneration: obsGen,
        roomId,
        playerId,
        snapshot: buildSnapshotPayload(roomId, playerId, 2, false),
      };
      socket.write(encodeWsTextFrame(JSON.stringify(resumeFrame)));
    } else if (obsGrant && latestEnvelopeByGrant.has(obsGrant)) {
      socket.write(encodeWsTextFrame(JSON.stringify(latestEnvelopeByGrant.get(obsGrant))));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/`,
    matchRequests,
    observedAcks,
    barrierRequests,
    wsUpgrades,
    dropAllSockets: () => {
      for (const s of [...openSockets]) {
        s.destroy();
      }
    },
    setNextMatchMode: (next) => {
      mode = next;
    },
    close: async () => {
      for (const s of [...openSockets]) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("resolveRoomBaseUrl preserves multi-segment RandSeed Preview/Play/Sandbox prefixes", () => {
  assert.equal(
    resolveRoomBaseUrl({
      origin: "https://x-abc-dev.randseedplay.com",
      pathname: "/preview/game-1/dep-2/",
      href: "https://x-abc-dev.randseedplay.com/preview/game-1/dep-2/",
    }),
    "https://x-abc-dev.randseedplay.com/preview/game-1/dep-2/"
  );
  assert.equal(
    resolveRoomBaseUrl({
      origin: "https://play.randseed.com",
      pathname: "/play/game-1/v3/index.html",
      href: "https://play.randseed.com/play/game-1/v3/index.html?foo=1",
    }),
    "https://play.randseed.com/play/game-1/v3/"
  );
  assert.equal(
    resolveRoomBaseUrl({
      origin: "https://sandbox.randseedplay.com",
      pathname: "/sandbox/game-1/rev-9/",
      href: "https://sandbox.randseedplay.com/sandbox/game-1/rev-9/",
    }),
    "https://sandbox.randseedplay.com/sandbox/game-1/rev-9/"
  );
  assert.equal(
    resolveRoomBaseUrl({
      origin: "http://localhost:3000",
      pathname: "/t/table_1",
      href: "http://localhost:3000/t/table_1",
    }),
    "http://localhost:3000/"
  );
});

async function withMockBrowserEnv(
  baseUrl: string,
  fn: () => Promise<void>
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevLocation = g.location;
  const prevDocument = g.document;
  const parsedBase = new URL(baseUrl);
  g.location = { href: baseUrl, origin: parsedBase.origin, pathname: parsedBase.pathname };
  g.document = {
    querySelector: (selector: string) =>
      selector === 'meta[name="randseed-game-id"]'
        ? { content: TEST_SCOPE.gameId }
        : null,
  };
  try {
    await fn();
  } finally {
    if (prevLocation === undefined) delete g.location;
    else g.location = prevLocation;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
  }
}

test("RoomClient observationProtocol: 2 completes initial handoff, resume, and fault room replacement end-to-end", async () => {
  const harness = await startMockRoomV2Server();
  let client: RoomClient | null = null;
  try {
    await withMockBrowserEnv(harness.baseUrl, async () => {
      const tracker = new RoomLifecycleTracker();
      const statuses: RoomConnectionStatus[] = [];
      const replacements: Array<{ previousRoomId: string; nextRoomId: string }> = [];

      client = new RoomClient({
        baseUrl: harness.baseUrl,
        observationProtocol: 2,
        onStatusChange: (s) => {
          if (client?.allocation?.roomId) {
            const rep = tracker.detectRoomReplacement(client.allocation.roomId);
            if (rep) replacements.push(rep);
          }
          tracker.handleStatusTransition(s);
          statuses.push(s);
        },
        onSnapshot: () => {
          const { replacement, roomEpoch } = tracker.beginAuthoritativeSnapshot(
            client?.allocation?.roomId
          );
          if (replacement) replacements.push(replacement);
          tracker.markAuthoritativeSnapshotApplied(roomEpoch);
        },
      });

      // 1. Initial v2 join: match -> snapshotV2 -> barrier -> connected
      const initialSnap = await client.connect();
      assert.equal(client.status, "connected");
      assert.equal(client.allocation?.roomId, "room_a");
      assert.equal(harness.matchRequests[0]?.body.observationProtocol, 2);
      assert.ok(harness.barrierRequests.some((p) => p.includes("observationProtocol=2")));
      assert.equal((initialSnap.state as Record<string, unknown>).roomTag, "room_a");
      assert.equal(tracker.canDispatchAction(client.status, Boolean(client.snapshot)), true);
      const epochA = tracker.getRoomEpoch();

      // 2. Mid-session drop -> reconnecting -> observationResumeGrant -> snapshotResumeV2
      harness.setNextMatchMode("resume");
      harness.dropAllSockets();
      await waitFor(() => statuses.includes("reconnecting"));
      await waitFor(() => client?.status === "connected" && client?.snapshot?.tick === 2);
      assert.ok(
        harness.wsUpgrades.some((u) => u.params.has("observationResumeGrant")),
        "reconnect should upgrade WS using observationResumeGrant"
      );
      assert.equal(tracker.getRoomEpoch(), epochA);
      assert.equal(tracker.canDispatchAction(client.status, Boolean(client.snapshot)), true);

      // 3. Fault room replacement -> old room retired, new room_b joined, epoch bumped
      harness.setNextMatchMode("replace");
      harness.dropAllSockets();
      await waitFor(
        () =>
          client?.status === "connected" &&
          client?.allocation?.roomId === "room_b" &&
          (client?.snapshot?.state as Record<string, unknown>)?.roomTag === "room_b"
      );
      assert.equal(replacements.length, 1);
      assert.equal(replacements[0]?.previousRoomId, "room_a");
      assert.equal(replacements[0]?.nextRoomId, "room_b");
      assert.ok(tracker.getRoomEpoch() > epochA);
      assert.equal(
        tracker.isActionEpochCurrent(epochA, "room_a", client.allocation?.roomId),
        false
      );
      assert.equal(tracker.canDispatchAction(client.status, Boolean(client.snapshot)), true);
    });
  } finally {
    client?.disconnect();
    await harness.close();
  }
});

test("RoomClient observationProtocol: 2 handles terminal closed startup while keeping input blocked", async () => {
  const harness = await startMockRoomV2Server();
  harness.setNextMatchMode("terminal");
  let client: RoomClient | null = null;
  try {
    await withMockBrowserEnv(harness.baseUrl, async () => {
      const tracker = new RoomLifecycleTracker();
      client = new RoomClient({
        baseUrl: harness.baseUrl,
        observationProtocol: 2,
        onStatusChange: (s) => {
          tracker.handleStatusTransition(s);
        },
        onSnapshot: () => {
          const { roomEpoch } = tracker.beginAuthoritativeSnapshot(client?.allocation?.roomId);
          tracker.markAuthoritativeSnapshotApplied(roomEpoch);
        },
      });

      const snap = await client.connect();
      assert.equal(client.status, "closed");
      assert.equal((snap.gameResult as { over?: boolean } | undefined)?.over, true);
      assert.equal(tracker.canDispatchAction(client.status, Boolean(client.snapshot)), false);
    });
  } finally {
    client?.disconnect();
    await harness.close();
  }
});
