import {
  PLAYER_STANDINGS_COLLECTION,
  confirmedCloudStandingByPlayer,
  disconnectRandseedRoom,
  flushPlayerStandingToPlatformDataAsync,
  hasPendingStandingSync,
  matchRandseedRoom,
  mergePendingStandingDelta,
  persistRoomWalletsToDurableStore,
  registerLocalPlatformDataFetchInterceptor,
  royalBlackjackGameServer,
  sendRandseedRoomActionConfirmed,
  setRoomClientFactoryForTests,
} from "../../build/game-quality-exports.mjs";
import { clearTestInterceptors, resetAllInMemoryLedgers } from "./cloudMock.mjs";

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Game-bound driver for RandSeed's official `verifyWalletRecovery` helper.
 * Drives the actual browser action executor (`sendRandseedRoomActionConfirmed`),
 * real `roomSessionClient`, real `royalBlackjackGameServer`, `platformWalletLedger`,
 * and `platformStandingCloudSync` over local transport and storage doubles with
 * controlled time progression (never clearing production retry state or omitting guards).
 */
export function createWalletRecoveryDriver() {
  const pid = "seat_wallet_recovery";
  const claimDay = "2026-12-22";
  const matchId = "room_wallet_recovery";
  const records = new Map();
  const realDateNow = Date.now;
  let clockOffsetMs = 0;
  let getMode = "fresh"; // "fresh" | "unavailable" | "stale" | "budget-exhausted"
  let staleSnapshot = null;
  let putGate = null;
  let delayedReadGate = null;
  let roomState = null;
  let transport = null;
  let tickSeq = 0;
  let nextActionIdOverride = null;
  let receiptOverrideMode = "normal"; // "normal" | "http-202-missing" | "unrelated-id"
  let unrelatedEffects = 0;
  const claimAttempts = [];
  const appliedClaims = [];
  let persistedAdjustments = [];

  Date.now = () => realDateNow() + clockOffsetMs;

  const seedStanding = (balance, revision = 5) => {
    records.set(`${PLAYER_STANDINGS_COLLECTION}:${pid}`, {
      revision,
      deleted: false,
      value: {
        season: 1,
        walletCoins: balance,
        handsPlayed: 4,
        handsWon: 2,
        blackjacks: 0,
        netProfit: 0,
        updatedAtMs: 1_750_000_000_000,
      },
    });
  };

  seedStanding(10_000, 5);

  const buildAuthoritativeSnapshot = (playerView, actionReceipts = []) => ({
    scope: { gameId: "royal-blackjack", releaseId: "local" },
    matchId,
    matchSeq: 1,
    tick: tickSeq,
    gameResult: { over: false },
    state: structuredClone(playerView || {}),
    actionReceipts: structuredClone(actionReceipts),
  });

  const deliverServerViewToTransport = (playerView, actionReceipts = []) => {
    if (!transport) return;
    const snap = buildAuthoritativeSnapshot(playerView, actionReceipts);
    transport.snapshot = snap;
    transport.options.onSnapshot?.(snap);
  };

  const runServerTick = async (inputs = []) => {
    tickSeq += 1;
    const res = await royalBlackjackGameServer.tick(
      {
        tick: tickSeq,
        elapsedSeconds: tickSeq,
        serverTimeMs: 1_766_400_000_000 + tickSeq * 1000,
        inputs,
      },
      roomState,
      [pid]
    );
    roomState = res.state;
    const playerView = res.playerViews?.[pid] ?? null;
    const receipts = Array.isArray(res.actionResults) ? res.actionResults : [];
    return { tickRes: res, playerView, receipts };
  };

  const interceptor = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const operation = new URL(urlStr).pathname.replace(/^\/+/, "");
    const envelope = init?.body ? JSON.parse(String(init.body)) : {};
    const req = envelope.request || {};

    if (operation === "schema") {
      return Response.json({ success: true, data: { registered: true } });
    }
    if (operation === "get") {
      if (getMode === "unavailable") {
        return Response.json(
          { success: false, error: { code: "STORAGE_UNAVAILABLE", retryable: true } },
          { status: 503 }
        );
      }
      if (getMode === "budget-exhausted") {
        if (delayedReadGate) {
          await delayedReadGate.promise;
        } else {
          await new Promise((r) => setTimeout(r, 1950));
        }
      }
      const key = `${req.collection}:${req.id}`;
      const rec =
        getMode === "stale" && req.collection === PLAYER_STANDINGS_COLLECTION && staleSnapshot
          ? staleSnapshot
          : records.get(key);
      if (!rec) return Response.json({ success: true, data: null });
      return Response.json({
        success: true,
        data: {
          id: req.id,
          revision: rec.revision,
          deleted: rec.deleted,
          updatedAt: Date.now(),
          value: structuredClone(rec.value),
        },
      });
    }
    if (operation === "query") {
      return Response.json({ success: true, data: { items: [], nextCursor: null } });
    }
    if (operation === "mutate") {
      const muts = Array.isArray(req.mutations) ? req.mutations : [];
      if (putGate && muts.some((m) => m.collection === PLAYER_STANDINGS_COLLECTION)) {
        const gate = putGate;
        await gate.promise;
      }
      const items = [];
      for (const m of muts) {
        const key = `${m.collection}:${m.id}`;
        const existing = records.get(key);
        const curRev = existing ? existing.revision : 0;
        const expectedRev = Number(m.expectedRevision ?? 0);
        if (expectedRev !== curRev) {
          return Response.json(
            { success: false, error: { code: "DATA_REVISION_CONFLICT", retryable: false } },
            { status: 409 }
          );
        }
        const prevBalance = Number(existing?.value?.walletCoins ?? 0);
        const nextBalance = Number(m.value?.walletCoins ?? 0);
        const nextRev = curRev + 1;
        records.set(key, {
          revision: nextRev,
          deleted: m.op === "delete",
          value: structuredClone(m.value || {}),
        });
        if (m.collection === PLAYER_STANDINGS_COLLECTION && existing) {
          persistedAdjustments.push(nextBalance - prevBalance);
        }
        items.push({ collection: m.collection, id: m.id, revision: nextRev, deleted: m.op === "delete" });
      }
      return Response.json({ success: true, data: { idempotencyKey: req.idempotencyKey || "k", items } });
    }
    return Response.json({ success: true, data: null });
  };

  const ensureRoomConnected = async () => {
    if (roomState) return;
    disconnectRandseedRoom();
    resetAllInMemoryLedgers();
    registerLocalPlatformDataFetchInterceptor(interceptor);

    const initRes = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId,
      matchSeq: 1,
      players: [],
      options: { randomSeed: "7".repeat(64) },
    });
    const joinRes = await royalBlackjackGameServer.onPlayerJoin(pid, initRes.state, [pid]);
    roomState = joinRes.state;
    const initialView = joinRes.playerViews?.[pid] ?? null;

    setRoomClientFactoryForTests((options) => {
      const clientDouble = {
        options,
        status: "idle",
        allocation: { roomId: matchId, playerId: pid, joinToken: "local-test-token" },
        snapshot: undefined,
        _players: [{ playerId: pid }],
        async connect() {
          this.status = "connecting";
          this.options.onStatusChange?.("connecting");
          return null;
        },
        disconnect() {
          this.status = "closed";
        },
        getPlayers() {
          return this._players;
        },
        async sendAction(payload) {
          const submittedActionId = nextActionIdOverride || `act_${tickSeq + 1}`;
          nextActionIdOverride = null;

          if (receiptOverrideMode === "http-202-missing") {
            return { actionId: submittedActionId, status: "unresolved", code: "ACTION_RECEIPT_TIMEOUT" };
          }
          if (receiptOverrideMode === "unrelated-id") {
            deliverServerViewToTransport(this.snapshot?.state, [
              { actionId: "unrelated_other_action", status: "applied" },
            ]);
            return { actionId: submittedActionId, status: "unresolved", code: "ACTION_RECEIPT_MISSING" };
          }

          const { playerView, receipts } = await runServerTick([
            { playerId: pid, actionId: submittedActionId, data: payload },
          ]);
          deliverServerViewToTransport(playerView, receipts);
          const matched = receipts.find((r) => r.actionId === submittedActionId);
          if (!matched) {
            return { actionId: submittedActionId, status: "unresolved", code: "ACTION_RECEIPT_MISSING" };
          }
          return {
            actionId: matched.actionId,
            status: matched.status,
            ...(matched.code ? { code: matched.code } : {}),
          };
        },
        async readyForNextMatch() {
          return undefined;
        },
      };
      transport = clientDouble;
      return clientDouble;
    });

    await matchRandseedRoom(() => {});
    transport.status = "connected";
    transport.options.onStatusChange?.("connected");
    deliverServerViewToTransport(initialView, []);
  };

  const cleanup = () => {
    Date.now = realDateNow;
    disconnectRandseedRoom();
    setRoomClientFactoryForTests(null);
    transport = null;
    if (delayedReadGate) {
      delayedReadGate.resolve();
      delayedReadGate = null;
    }
    if (putGate) {
      putGate.resolve();
      putGate = null;
    }
  };

  return {
    async run(step) {
      if (step.type === "refresh") {
        getMode = step.outcome;
        if (!roomState) {
          await ensureRoomConnected();
          return;
        }
        clockOffsetMs += 2000;
        const { playerView, receipts } = await runServerTick([]);
        deliverServerViewToTransport(playerView, receipts);
        return;
      }

      if (step.type === "claim") {
        claimAttempts.push(step.requestId);
        nextActionIdOverride = step.requestId;
        const execResult = await sendRandseedRoomActionConfirmed({
          action: "claim_refill",
          claimDay,
        });
        nextActionIdOverride = null;
        if (execResult.ok) {
          appliedClaims.push(step.requestId);
          return { status: "applied" };
        }
        if (execResult.indeterminate) {
          return { status: "unresolved" };
        }
        return { status: "rejected" };
      }

      if (step.type === "unrelated") {
        const visitsBefore = Number(roomState?.visits ?? 0);
        const execResult = await sendRandseedRoomActionConfirmed({
          action: "record_visit",
          tableId: "table_1",
        });
        if (execResult.ok && Number(roomState?.visits ?? 0) > visitsBefore) {
          unrelatedEffects += 1;
        }
        return;
      }

      if (step.type === "hold-write") {
        const cur = records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`);
        staleSnapshot = cur ? structuredClone(cur) : null;
        putGate = createDeferred();
        const syntheticRoom = structuredClone(roomState);
        syntheticRoom.walletSyncStateByPlayer[pid] = "verified";
        syntheticRoom.walletCoins[pid] = 10_500;
        syntheticRoom.balances[pid] = 10_500;
        syntheticRoom.lastPersistedWalletCoinsByPlayer[pid] = 10_000;
        persistRoomWalletsToDurableStore(syntheticRoom, [pid]);
        await new Promise((r) => setTimeout(r, 15));
        return;
      }

      if (step.type === "acknowledge-write") {
        const gate = putGate;
        putGate = null;
        if (gate) gate.resolve();
        await flushPlayerStandingToPlatformDataAsync(pid);
        return;
      }

      if (step.type === "reset-adjustments") {
        await flushPlayerStandingToPlatformDataAsync(pid);
        clearTestInterceptors();
        resetAllInMemoryLedgers();
        records.clear();
        getMode = "fresh";
        putGate = null;
        persistedAdjustments = [];
        seedStanding(step.balance, 5);
        confirmedCloudStandingByPlayer.set(pid, {
          revision: 5,
          deleted: false,
          value: structuredClone(records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`).value),
        });
        registerLocalPlatformDataFetchInterceptor(interceptor);
        return;
      }

      if (step.type === "adjust") {
        mergePendingStandingDelta(pid, {
          walletDelta: step.delta,
          handsPlayedDelta: 0,
          handsWonDelta: 0,
          blackjacksDelta: 0,
          netProfitDelta: 0,
          isInitialCreate: false,
          baseCoinsIfCreate: 100,
          updatedAtMs: Date.now(),
        });
        return;
      }

      if (step.type === "flush") {
        await flushPlayerStandingToPlatformDataAsync(pid);
        return;
      }

      if (step.type === "set-receipt-mode") {
        receiptOverrideMode = step.mode;
        return;
      }

      if (step.type === "start-delayed-read") {
        delayedReadGate = createDeferred();
        return;
      }

      if (step.type === "release-delayed-read") {
        const gate = delayedReadGate;
        delayedReadGate = null;
        if (gate) gate.resolve();
        await new Promise((r) => setTimeout(r, 20));
      }
    },

    observe() {
      return {
        verified: roomState?.walletSyncStateByPlayer?.[pid] === "verified",
        claimAttempts: [...claimAttempts],
        appliedClaims: [...appliedClaims],
        unrelatedEffects,
        writeLane: hasPendingStandingSync(pid) ? "busy" : "idle",
        durableBalance: Number(records.get(`${PLAYER_STANDINGS_COLLECTION}:${pid}`)?.value?.walletCoins ?? 0),
        persistedAdjustments: [...persistedAdjustments],
      };
    },

    cleanup,
  };
}
