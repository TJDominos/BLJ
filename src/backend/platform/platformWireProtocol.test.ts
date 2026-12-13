import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { createGameServer } from "@randseed/server-sdk";
import { projectBlackjackRoomState } from "../platformContract";
import { royalBlackjackGameServer } from "./gameServer";
import { registerLocalLedgerPersistenceAdapter } from "./platformLedgerStore";
import type { RoyalBlackjackRoomState } from "./types";

function sendWsAndWait(ws: WebSocket, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket response timeout")), 4000);
    ws.once("message", (raw) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.send(JSON.stringify(payload));
  });
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

describe("RandSeed platform wire protocol & /stream regression suite", () => {
  const prevEnv = {
    RANDSEED_GAME_ID: process.env.RANDSEED_GAME_ID,
    GAME_ID: process.env.GAME_ID,
  };
  let server: ReturnType<typeof createGameServer>;
  let baseUrl = "";
  let wsUrl = "";

  before(async () => {
    registerLocalLedgerPersistenceAdapter({
      load: () => null,
      save: () => {},
    });
    delete process.env.RANDSEED_GAME_ID;
    delete process.env.GAME_ID;
    server = createGameServer(royalBlackjackGameServer, 0);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/stream`;
  });

  after(async () => {
    registerLocalLedgerPersistenceAdapter(null);
    if (prevEnv.RANDSEED_GAME_ID === undefined) delete process.env.RANDSEED_GAME_ID;
    else process.env.RANDSEED_GAME_ID = prevEnv.RANDSEED_GAME_ID;
    if (prevEnv.GAME_ID === undefined) delete process.env.GAME_ID;
    else process.env.GAME_ID = prevEnv.GAME_ID;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("GET /health returns 503 when RANDSEED_GAME_ID is unset and 200 with exact ID when configured at startup", async () => {
    const missingRes = await fetch(`${baseUrl}/health`);
    assert.equal(missingRes.status, 503);

    process.env.RANDSEED_GAME_ID = "local-game";
    const configuredServer = createGameServer(royalBlackjackGameServer, 0);
    await new Promise<void>((resolve) => {
      if (configuredServer.listening) resolve();
      else configuredServer.once("listening", () => resolve());
    });
    try {
      const addr = configuredServer.address() as AddressInfo;
      const okRes = await fetch(`http://127.0.0.1:${addr.port}/health`);
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { status: string; gameId: string };
      assert.equal(body.status, "ok");
      assert.equal(body.gameId, "local-game");
    } finally {
      delete process.env.RANDSEED_GAME_ID;
      await new Promise<void>((resolve) => configuredServer.close(() => resolve()));
    }
  });

  it("GET /manifest exposes session-v1 stream headers, private playerViewMode, and activeRosterVersion: 1", async () => {
    const res = await fetch(`${baseUrl}/manifest`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-randseed-stream-protocol"), "session-v1");
    assert.equal(res.headers.get("x-randseed-stream-durability"), "checkpoint");
    const manifest = (await res.json()) as Record<string, unknown>;
    assert.equal(manifest.playerViewMode, "private");
    assert.equal(manifest.playerViewSchemaVersion, 1);
    assert.equal(manifest.activeRosterVersion, 1);
    assert.equal(manifest.persistentTable, true);
  });

  it("POST /init, /tick, /onPlayerJoin, /onPlayerLeave enforce private active roster fail-closed", async () => {
    const res1 = await fetch(`${baseUrl}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        matchId: "m_init_1",
        gameId: "local-game",
        players: ["p1"],
        matchSeq: 1,
      }),
    });
    assert.equal(res1.status, 200);
    const init1 = (await res1.json()) as { state: RoyalBlackjackRoomState; playerViews: Record<string, unknown> };
    assert.deepEqual(Object.keys(init1.playerViews), ["p1"]);

    const res2 = await fetch(`${baseUrl}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        matchId: "m_init_2",
        gameId: "local-game",
        players: ["p1", "p2"],
        matchSeq: 1,
        options: {},
      }),
    });
    assert.equal(res2.status, 200);
    const init2 = (await res2.json()) as { state: RoyalBlackjackRoomState; playerViews: Record<string, unknown> };
    assert.deepEqual(Object.keys(init2.playerViews).sort(), ["p1", "p2"]);

    // Missing or null players on private /tick must fail closed with 400 WRONG_ROSTER
    const nullRosterTick = await fetch(`${baseUrl}/tick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ctx: { tick: 1, inputs: [], elapsedSeconds: 1 },
        state: init2.state,
        players: null,
      }),
    });
    assert.equal(nullRosterTick.status, 400);
    assert.equal(((await nullRosterTick.json()) as { code: string }).code, "WRONG_ROSTER");

    const omittedRosterTick = await fetch(`${baseUrl}/tick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ctx: { tick: 1, inputs: [], elapsedSeconds: 1 },
        state: init2.state,
      }),
    });
    assert.equal(omittedRosterTick.status, 400);
    assert.equal(((await omittedRosterTick.json()) as { code: string }).code, "WRONG_ROSTER");

    // Valid private /tick with explicit active roster succeeds
    const validTick = await fetch(`${baseUrl}/tick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ctx: { tick: 1, inputs: [], elapsedSeconds: 1 },
        state: init2.state,
        players: ["p1", "p2"],
      }),
    });
    assert.equal(validTick.status, 200);

    // /onPlayerLeave must reject if leaving player is still in players
    const badLeave = await fetch(`${baseUrl}/onPlayerLeave`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playerId: "p2",
        state: init2.state,
        players: ["p1", "p2"],
      }),
    });
    assert.equal(badLeave.status, 400);
    assert.equal(((await badLeave.json()) as { code: string }).code, "WRONG_ROSTER");

    // Valid /onPlayerLeave removes p2 and projects only remaining active roster
    const leaveRes = await fetch(`${baseUrl}/onPlayerLeave`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playerId: "p2",
        state: init2.state,
        players: ["p1"],
      }),
    });
    assert.equal(leaveRes.status, 200);
    const leaveBody = (await leaveRes.json()) as {
      state: RoyalBlackjackRoomState;
      playerViews: Record<string, unknown>;
    };
    assert.deepEqual(leaveBody.state.players, ["p1"]);
    assert.deepEqual(Object.keys(leaveBody.playerViews), ["p1"]);
  });

  it("WS /stream hydrate, step join/leave, and empty private roster work with official SDK", async () => {
    const initRes = await fetch(`${baseUrl}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        matchId: "m_stream_1",
        gameId: "local-game",
        players: ["p1"],
        matchSeq: 1,
        options: { initialWalletCoins: { p1: 5000 } },
      }),
    });
    assert.equal(initRes.status, 200);
    const initBody = (await initRes.json()) as {
      state: RoyalBlackjackRoomState;
      playerViews: Record<string, unknown>;
    };

    const ws = await openWs(wsUrl);
    try {
      const hydrated = await sendWsAndWait(ws, {
        type: "hydrate",
        matchId: "m_stream_1",
        tickRateHz: 1,
        tick: 0,
        state: initBody.state,
        players: ["p1"],
        playerViews: initBody.playerViews,
      });
      assert.equal(hydrated.type, "hydrated");
      assert.equal(hydrated.tick, 0);
      assert.ok((hydrated.playerViews as Record<string, unknown>)?.p1);

      const step1 = await sendWsAndWait(ws, {
        type: "step",
        tick: 1,
        events: [{ type: "join", playerId: "p2" }],
        inputs: [
          {
            playerId: "p1",
            data: { action: "sit", tableId: "table_1", seatIndex: 0 },
          },
        ],
      });
      assert.equal(step1.type, "stepResult");
      assert.equal(step1.tick, 1);
      assert.deepEqual(Object.keys(step1.playerViews as Record<string, unknown>).sort(), [
        "p1",
        "p2",
      ]);

      const step2 = await sendWsAndWait(ws, {
        type: "step",
        tick: 2,
        events: [{ type: "leave", playerId: "p2" }],
        inputs: [],
      });
      assert.equal(step2.type, "stepResult");
      assert.deepEqual(Object.keys(step2.playerViews as Record<string, unknown>), ["p1"]);

      const step3 = await sendWsAndWait(ws, {
        type: "step",
        tick: 3,
        events: [{ type: "leave", playerId: "p1" }],
        inputs: [],
      });
      assert.equal(step3.type, "stepResult");
      assert.deepEqual(step3.playerViews, {});
    } finally {
      ws.close();
    }
  });

  it("WS /stream hydrate handles empty private roster checkpoint", async () => {
    const initRes = await fetch(`${baseUrl}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        matchId: "m_stream_empty",
        gameId: "local-game",
        players: ["p1"],
        matchSeq: 1,
      }),
    });
    const initBody = (await initRes.json()) as { state: RoyalBlackjackRoomState };
    const ws = await openWs(wsUrl);
    try {
      const hydrated = await sendWsAndWait(ws, {
        type: "hydrate",
        matchId: "m_stream_empty",
        tickRateHz: 1,
        tick: 0,
        state: { ...initBody.state, players: [] },
        players: [],
        playerViews: {},
      });
      assert.equal(hydrated.type, "hydrated");
      assert.deepEqual(hydrated.playerViews, {});
    } finally {
      ws.close();
    }
  });

  it("projectBlackjackRoomState safely projects partial checkpoint state", () => {
    const partial = {
      matchId: "m_partial",
      matchSeq: 1,
      mode: "regular",
      winningRule: "standard",
      order: "sequential",
      minBet: 10,
      maxBet: 500,
      actionTimeLimitSec: 20,
      phase: "betting",
      currentTurnSeatIndex: -1,
      turnOrder: [],
      roundsPlayed: 0,
      players: ["p1"],
      dealerHand: null,
    } as unknown as RoyalBlackjackRoomState;
    const projected = projectBlackjackRoomState(partial);
    const pub = projected.publicState as Record<string, unknown>;
    assert.equal(pub.deckRemainingCount, 0);
    assert.deepEqual(pub.seats, []);
    assert.ok((projected.privateStates as Record<string, unknown>).p1);
  });

  it("package.json and package-lock.json pin @randseed/server-sdk to RandSeedOrg/RandseedSDK at matching full SHA and expose randseed-room CLI", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    const lock = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package-lock.json"), "utf8")
    );
    const pkgSpec = String(pkg.dependencies?.["@randseed/server-sdk"] ?? "");
    const lockSpec = String(lock.packages?.[""]?.dependencies?.["@randseed/server-sdk"] ?? "");
    const lockResolved = String(
      lock.packages?.["node_modules/@randseed/server-sdk"]?.resolved ?? ""
    );

    const pkgMatch = pkgSpec.match(/RandSeedOrg\/RandseedSDK(?:\.git)?#([0-9a-f]{40})$/i);
    const lockResolvedMatch = lockResolved.match(
      /RandSeedOrg\/RandseedSDK(?:\.git)?#([0-9a-f]{40})$/i
    );
    assert.ok(pkgMatch, `Expected full 40-char SHA for @randseed/server-sdk in package.json, got: ${pkgSpec}`);
    assert.equal(lockSpec, pkgSpec);
    assert.ok(
      lockResolvedMatch,
      `Expected full 40-char SHA in package-lock.json resolved URL, got: ${lockResolved}`
    );
    assert.equal(lockResolvedMatch[1], pkgMatch[1]);

    const cliTarget = fs.readlinkSync(
      path.resolve(process.cwd(), "node_modules/.bin/randseed-room")
    );
    assert.ok(cliTarget.endsWith("@randseed/server-sdk/node/bin/room-check.mjs"));
  });
});
