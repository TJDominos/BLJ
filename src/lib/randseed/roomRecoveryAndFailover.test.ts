import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { RoomClientError } from "@randseed/game-sdk";
import { RoomLifecycleTracker } from "./roomLifecycleState";
import { isRetryableStartupConnectError } from "./roomConnectRetryPolicy";
import { decorateBuyCoinsFailure } from "./roomActionFormatting";
import {
  buildRoomResumeEnvelopeV2,
  buildRoomSnapshotEnvelopeV2,
  issueLocalObservationGrant,
  resolveLocalObservationGrantRecord,
  type HostedRoomInstance,
} from "../../backend/localMock/localWsCodec";
import {
  parseObservationBarrierV2,
  parseRoomObservationEnvelopeV2,
  parseRoomResumeEnvelope,
  selectObservationPublicationV2,
} from "../../../node_modules/@randseed/game-sdk/dist/roomClient/initialHandoff.js";

function createMockHostedRoomInstance(): HostedRoomInstance {
  return {
    roomId: "room-v2-alpha",
    matchId: "match-1",
    matchSeq: 1,
    tick: 12,
    startedAtMs: Date.now() - 5_000,
    scope: {
      gameId: "blj-test",
      environment: "local",
      versionId: "dev",
    },
    state: {
      players: ["player-1"],
      ownerPlayerIds: ["player-1"],
      playerNames: { "player-1": "Alice" },
      playerAvatars: {},
      tables: {},
      users: {},
      gameRecords: [],
    },
    playerViews: {
      "player-1": {
        tables: {},
        users: {},
        gameRecords: [],
        self: {
          playerId: "player-1",
          privateState: null,
        },
      },
    },
    broadcasts: [],
    gameResult: { over: false },
    matchStatsByPlayer: {},
    sockets: new Set(),
    playerJoinedAt: new Map([["player-1", Date.now() - 4_000]]),
    observationGenerations: new Map([["player-1", 1]]),
    observationGrants: new Map(),
    observedPlayers: new Set(),
    nextGenerationSeq: 1,
    generationToPlayer: new Map(),
    recentActionReceipts: [],
  };
}

test("initial entry blocks actions until first authoritative snapshot is applied and connected", () => {
  const tracker = new RoomLifecycleTracker();

  assert.equal(tracker.canDispatchAction("matching", false), false);
  assert.equal(tracker.canDispatchAction("connecting", false), false);
  // Even if SDK reports connected early, input stays closed without authoritative snapshot.
  tracker.handleStatusTransition("connected");
  assert.equal(tracker.canDispatchAction("connected", true), false);

  const begun = tracker.beginAuthoritativeSnapshot("room-a");
  assert.equal(begun.replacement, null);
  assert.equal(tracker.getActiveRoomId(), "room-a");
  // Still closed while UI is applying snapshot.
  assert.equal(tracker.canDispatchAction("connected", true), false);

  tracker.markAuthoritativeSnapshotApplied(begun.roomEpoch);
  assert.equal(tracker.canDispatchAction("connected", true), true);
  assert.equal(tracker.canDispatchAction("connected", false), false);
});

test("reconnecting pauses input immediately and only re-opens after recovery snapshot is applied", () => {
  const tracker = new RoomLifecycleTracker();
  const initial = tracker.beginAuthoritativeSnapshot("room-a");
  tracker.markAuthoritativeSnapshotApplied(initial.roomEpoch);
  tracker.handleStatusTransition("connected");
  assert.equal(tracker.canDispatchAction("connected", true), true);

  // Mid-session disconnect -> reconnecting pauses input immediately.
  const pause = tracker.handleStatusTransition("reconnecting");
  assert.equal(pause.inputPaused, true);
  assert.equal(tracker.hasAuthoritativeSnapshotForConnection(), false);
  assert.equal(tracker.canDispatchAction("reconnecting", true), false);

  // Reconnect status before fresh snapshot still blocks input.
  const preSnap = tracker.handleStatusTransition("connected");
  assert.equal(preSnap.inputPaused, true);
  assert.equal(tracker.canDispatchAction("connected", true), false);

  // Authoritative recovery snapshot arrives and updates UI first, then enables input.
  const recovered = tracker.beginAuthoritativeSnapshot("room-a");
  assert.equal(recovered.replacement, null);
  assert.equal(recovered.roomEpoch, initial.roomEpoch);
  tracker.markAuthoritativeSnapshotApplied(recovered.roomEpoch);
  assert.equal(tracker.canDispatchAction("connected", true), true);
});

test("fault room replacement bumps roomEpoch and fences off all old-room operations", () => {
  const tracker = new RoomLifecycleTracker();
  const initial = tracker.beginAuthoritativeSnapshot("room-old");
  tracker.markAuthoritativeSnapshotApplied(initial.roomEpoch);
  tracker.handleStatusTransition("connected");

  const capturedEpoch = tracker.getRoomEpoch();
  const capturedRoomId = tracker.getActiveRoomId()!;
  assert.equal(tracker.isActionEpochCurrent(capturedEpoch, capturedRoomId, "room-old"), true);

  // Platform approves fault replacement to room-new.
  const next = tracker.beginAuthoritativeSnapshot("room-new");
  assert.ok(next.replacement);
  assert.equal(next.replacement.previousRoomId, "room-old");
  assert.equal(next.replacement.nextRoomId, "room-new");
  assert.equal(next.roomEpoch, capturedEpoch + 1);
  assert.equal(tracker.hasAuthoritativeSnapshotForConnection(), false);

  // Old-room operations (queued, in-flight, or retrying) are permanently fenced off.
  assert.equal(tracker.isActionEpochCurrent(capturedEpoch, capturedRoomId, "room-new"), false);
  assert.equal(tracker.isActionEpochCurrent(capturedEpoch, capturedRoomId, "room-old"), false);

  // Stale epoch cannot re-enable snapshot readiness.
  tracker.markAuthoritativeSnapshotApplied(capturedEpoch);
  assert.equal(tracker.hasAuthoritativeSnapshotForConnection(), false);

  // Only after applying room-new authoritative snapshot do new-room operations open.
  tracker.markAuthoritativeSnapshotApplied(next.roomEpoch);
  assert.equal(tracker.canDispatchAction("connected", true), true);
  assert.equal(tracker.isActionEpochCurrent(next.roomEpoch, "room-new", "room-new"), true);
});

test("terminal closed/error status prevents snapshot from reopening input", () => {
  const tracker = new RoomLifecycleTracker();
  const begun = tracker.beginAuthoritativeSnapshot("room-a");
  tracker.handleStatusTransition("closed");
  tracker.markAuthoritativeSnapshotApplied(begun.roomEpoch);
  assert.equal(tracker.hasAuthoritativeSnapshotForConnection(), false);
  assert.equal(tracker.canDispatchAction("closed", true), false);
});

test("buy_coins ROOM_REPLACED failure preserves non-retryable state and maps user message", () => {
  const decorated = decorateBuyCoinsFailure(
    { action: "buy_coins", requestId: "req-123" },
    { ok: false, code: "ROOM_REPLACED", retryable: false }
  );
  assert.equal(decorated.ok, false);
  assert.equal(decorated.retryable, false);
  assert.equal(decorated.requestId, "req-123");
  assert.ok(typeof decorated.userMessage === "string" && decorated.userMessage.length > 0);
});

test("local mock observationProtocol: 2 grant, snapshotV2, barrier, and resume frames pass SDK validators", async () => {
  const inst = createMockHostedRoomInstance();
  const grant = issueLocalObservationGrant(Date.now() + 60_000);
  assert.match(grant, /^([1-9][0-9]{0,15})\.[a-f0-9]{32}\.[a-f0-9]{64}$/);

  const grantRecord = resolveLocalObservationGrantRecord(inst, grant, "player-1", 1);
  const wsEnvelope = buildRoomSnapshotEnvelopeV2(inst, grantRecord);
  const barrierEnvelope = buildRoomSnapshotEnvelopeV2(inst, grantRecord);

  const assignment = {
    roomId: inst.roomId,
    playerId: "player-1",
    scope: inst.scope,
    observationGeneration: grantRecord.observationGeneration,
  };

  const validatedWs = await parseRoomObservationEnvelopeV2(wsEnvelope, assignment);
  assert.ok(validatedWs, "WS snapshotV2 frame must pass SDK parseRoomObservationEnvelopeV2");

  const validatedBarrier = await parseObservationBarrierV2(
    { authority: "open", snapshot: barrierEnvelope },
    assignment
  );
  assert.ok(validatedBarrier, "HTTP barrier snapshotV2 must pass SDK parseObservationBarrierV2");

  const publication = selectObservationPublicationV2(
    validatedBarrier,
    validatedWs,
    undefined,
    true
  );
  assert.equal(publication.decision, "publish-connected");

  const resumeFrame = buildRoomResumeEnvelopeV2(inst, "player-1", 1);
  const parsedResume = parseRoomResumeEnvelope(resumeFrame, assignment);
  assert.ok(parsedResume, "WS snapshotResumeV2 frame must pass SDK parseRoomResumeEnvelope");
});

test("RoomSessionClient configures observationProtocol: 2, omits custom refreshSession for 0.17.0 Shell coordination, and keeps join probes opt-in", () => {
  const sourcePath = path.resolve(process.cwd(), "src/lib/randseed/roomSessionClient.ts");
  const source = fs.readFileSync(sourcePath, "utf8");
  assert.match(source, /observationProtocol:\s*2\b/);
  assert.doesNotMatch(
    source,
    /refreshSession\s*:/,
    "RoomClient must omit custom refreshSession so @randseed/game-sdk@0.17.0 Shell-coordinated session lease/renewal runs"
  );
  assert.match(
    source,
    /\.\.\.\(joinDiagnosticSink\s*\?\s*\{\s*onJoinDiagnosticError:\s*joinDiagnosticSink\s*\}\s*:\s*\{\}\)/,
    "onJoinDiagnosticError must be opt-in so production clients do not enable Dev Preview join probes"
  );

  const diagPath = path.resolve(process.cwd(), "src/lib/randseed/localDiagnosticsClient.ts");
  const diagSource = fs.readFileSync(diagPath, "utf8");
  assert.doesNotMatch(
    diagSource,
    /^registerJoinDiagnosticSink\(recordJoinDiagnosticError\);$/m,
    "localDiagnosticsClient.ts must not register join diagnostics unconditionally at module import time"
  );
});

test("0.17.0 negotiated idle pause blocks input until resumed with fresh authoritative snapshot and rejects terminal/paused startup codes", () => {
  const tracker = new RoomLifecycleTracker();
  const initial = tracker.beginAuthoritativeSnapshot("room-idle-1");
  tracker.markAuthoritativeSnapshotApplied(initial.roomEpoch);
  tracker.handleStatusTransition("connected");
  assert.equal(tracker.canDispatchAction("connected", true), true);

  const parked = tracker.handleStatusTransition("idle");
  assert.equal(parked.inputPaused, true);
  assert.equal(tracker.getActiveRoomId(), "room-idle-1");
  assert.equal(tracker.hasAuthoritativeSnapshotForConnection(), false);
  assert.equal(tracker.canDispatchAction("idle", true), false);

  const resumedSnap = tracker.beginAuthoritativeSnapshot("room-idle-1");
  assert.equal(resumedSnap.replacement, null);
  tracker.handleStatusTransition("connected");
  assert.equal(tracker.canDispatchAction("connected", true), false);
  tracker.markAuthoritativeSnapshotApplied(resumedSnap.roomEpoch);
  assert.equal(tracker.canDispatchAction("connected", true), true);

  for (const code of ["NOT_CONNECTED", "ROOM_ACCESS_CHANGED", "ROOM_RELEASE_CHANGED"]) {
    assert.equal(
      isRetryableStartupConnectError(new RoomClientError(code, `Test ${code}`, 409), 100),
      false,
      `${code} must not be retried by game-level startup retry`
    );
  }
});

test("package-lock.json stays in sync with package.json for @randseed/game-sdk", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package-lock.json"), "utf8"));
  const declared = pkg.dependencies["@randseed/game-sdk"];
  assert.equal(lock.packages[""].dependencies["@randseed/game-sdk"], declared);
  assert.equal(lock.packages["node_modules/@randseed/game-sdk"].version, declared);
});

test("Open Room browser build bundles Room membership transport and passes workflow v19 full browser scan", () => {
  const viteConfig = fs.readFileSync(path.resolve(process.cwd(), "vite.config.ts"), "utf8");
  assert.doesNotMatch(viteConfig, /modulePreload\s*:\s*false\b/);

  const distDir = path.resolve(process.cwd(), "dist");
  const distHtmlPath = path.join(distDir, "index.html");
  assert.ok(fs.existsSync(distHtmlPath), "dist/index.html must exist after production build");
  const html = fs.readFileSync(distHtmlPath, "utf8");

  const entryAndPreloadRefs = new Set<string>();
  for (const match of html.matchAll(/<script\b[^>]*type=["']module["'][^>]*src=["']([^"']+)["'][^>]*>/gi)) {
    entryAndPreloadRefs.add(match[1]);
  }
  for (const match of html.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    entryAndPreloadRefs.add(match[1]);
  }

  assert.ok(entryAndPreloadRefs.size > 0, "dist/index.html must declare at least one module entry or modulepreload chunk");

  let combinedEntryAndPreloadJs = "";
  for (const ref of entryAndPreloadRefs) {
    const cleanRef = ref.replace(/^\.\//, "");
    const assetPath = path.resolve(distDir, cleanRef);
    assert.ok(fs.existsSync(assetPath), `Referenced chunk must exist in dist/: ${cleanRef}`);
    combinedEntryAndPreloadJs += "\n" + fs.readFileSync(assetPath, "utf8");
  }

  assert.match(
    combinedEntryAndPreloadJs,
    /X-RandSeed-Room-Membership-V1/,
    "Entry or modulepreload JS must include the Room membership transport header"
  );
  assert.match(
    combinedEntryAndPreloadJs,
    /membershipRevision/,
    "Entry or modulepreload JS must include Room membership revision handling"
  );
  assert.match(
    combinedEntryAndPreloadJs,
    /RANDSEED_RUNTIME_ROOM_MATCH_READY/,
    "Entry or modulepreload JS must include @randseed/game-sdk@0.17.0 match-ready runtime milestone"
  );
  assert.match(
    combinedEntryAndPreloadJs,
    /room-idle-release/,
    "Entry or modulepreload JS must include @randseed/game-sdk@0.17.0 negotiated idle window pause transport"
  );

  // Workflow v19 final browser scan across ALL entry, SDK, vendor, and lazy chunks in dist/
  const blockedShellEscapes = ["window.top", "top.location", "parent.location", "window.parent"];
  const scanDir = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath);
      } else if ([".html", ".htm", ".js", ".mjs", ".cjs"].includes(path.extname(entry.name).toLowerCase())) {
        const lower = fs.readFileSync(fullPath, "utf8").toLowerCase();
        for (const blocked of blockedShellEscapes) {
          assert.equal(
            lower.includes(blocked),
            false,
            `${path.relative(distDir, fullPath)} must not contain workflow v19 blocked pattern "${blocked}"`
          );
        }
      }
    }
  };
  scanDir(distDir);
});

