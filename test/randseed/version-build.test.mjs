import fs from "node:fs";
import path from "node:path";
import { RoomClientError } from "@randseed/game-sdk";
import {
  RoomLifecycleTracker,
  isRetryableStartupConnectError,
  resolveRoomBaseUrl,
} from "../../build/game-quality-exports.mjs";

export default async function versionBuild({ assert }) {
  const root = process.cwd();

  // 1. Multi-segment RandSeed Preview/Play/Sandbox URL prefix resolution
  assert.equal(
    resolveRoomBaseUrl(new URL("https://preview.randseedplay.com/p/game_123/v42/index.html")),
    "https://preview.randseedplay.com/p/game_123/v42/"
  );
  assert.equal(
    resolveRoomBaseUrl(new URL("https://play.randseed.org/sandbox/room-check/")),
    "https://play.randseed.org/sandbox/room-check/"
  );

  // 2. Bounded single retry on explicit ROOM_SCOPE_CHANGED; reject retry on timeout / 4xx / terminal codes
  assert.equal(
    isRetryableStartupConnectError(new RoomClientError("ROOM_SCOPE_CHANGED", "Scope changed", 409), 150),
    true
  );
  for (const code of ["TIMEOUT", "NOT_CONNECTED", "ROOM_ACCESS_CHANGED", "ROOM_RELEASE_CHANGED"]) {
    assert.equal(
      isRetryableStartupConnectError(new RoomClientError(code, `Test ${code}`, 409), 150),
      false
    );
  }

  // Reconnect retains assigned room identity without bumping replacement epoch
  const tracker = new RoomLifecycleTracker();
  const s1 = tracker.beginAuthoritativeSnapshot("room-assigned-v1");
  tracker.markAuthoritativeSnapshotApplied(s1.roomEpoch);
  tracker.handleStatusTransition("connected");
  tracker.handleStatusTransition("reconnecting");
  const s2 = tracker.beginAuthoritativeSnapshot("room-assigned-v1");
  assert.equal(s2.replacement, null);
  assert.equal(s2.roomEpoch, s1.roomEpoch);

  // 3. Verify package.json and package-lock.json exact SDK pins (no mixed bun.lock)
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const gameSdkVersion = pkg.dependencies["@randseed/game-sdk"];
  const serverSdkSpec = String(pkg.dependencies["@randseed/server-sdk"] || "");
  const shaMatch = serverSdkSpec.match(/#([0-9a-f]{40})$/i);
  assert.ok(Boolean(shaMatch));
  assert.equal(lock.packages[""].dependencies["@randseed/game-sdk"], gameSdkVersion);
  assert.equal(lock.packages["node_modules/@randseed/game-sdk"].version, gameSdkVersion);
  assert.equal(lock.packages[""].dependencies["@randseed/server-sdk"], serverSdkSpec);
  assert.ok(String(lock.packages["node_modules/@randseed/server-sdk"].resolved || "").includes(shaMatch[1]));
  assert.equal(lock.packages["node_modules/@randseed/server-sdk"].integrity, undefined);
  const gitignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
  assert.ok(/^\s*bun\.lock\s*$/m.test(gitignore));

  // 4. Workflow v19 final browser scan + Open Room entry/modulepreload membership transport verification
  const distDir = path.join(root, "dist");
  const distHtmlPath = path.join(distDir, "index.html");
  assert.equal(fs.existsSync(distHtmlPath), true);
  const distHtml = fs.readFileSync(distHtmlPath, "utf8");

  const entryAndPreloadRefs = new Set();
  for (const m of distHtml.matchAll(/<script\b[^>]*type=["']module["'][^>]*src=["']([^"']+)["'][^>]*>/gi)) {
    entryAndPreloadRefs.add(m[1]);
  }
  for (const m of distHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    entryAndPreloadRefs.add(m[1]);
  }
  assert.ok(entryAndPreloadRefs.size > 0);

  let combinedEntryAndPreloadJs = "";
  for (const ref of entryAndPreloadRefs) {
    const assetPath = path.resolve(distDir, ref.replace(/^\.\//, ""));
    assert.equal(fs.existsSync(assetPath), true);
    combinedEntryAndPreloadJs += "\n" + fs.readFileSync(assetPath, "utf8");
  }
  for (const marker of [
    "X-RandSeed-Room-Membership-V1",
    "membershipRevision",
    "observationProtocol",
    "room-idle-release",
    "RANDSEED_RUNTIME_ROOM_MATCH_READY",
    "snapshotV2",
  ]) {
    assert.equal(combinedEntryAndPreloadJs.includes(marker), true);
  }

  const blocked = ["window.top", "top.location", "parent.location", "window.parent"];
  let scannedFiles = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if ([".html", ".htm", ".js", ".mjs", ".cjs"].includes(path.extname(entry.name).toLowerCase())) {
        scannedFiles += 1;
        const lower = fs.readFileSync(fullPath, "utf8").toLowerCase();
        for (const pattern of blocked) {
          assert.equal(lower.includes(pattern), false);
        }
      }
    }
  };
  walk(distDir);
  assert.ok(scannedFiles > 0);
}
