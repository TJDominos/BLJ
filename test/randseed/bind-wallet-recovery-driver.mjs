import {
  PLAYER_STANDINGS_COLLECTION,
  confirmedCloudStandingByPlayer,
  flushPlayerStandingToPlatformDataAsync,
  hasPendingStandingSync,
  lastUnverifiedHydrationRetryMsByPlayer,
  mergePendingStandingDelta,
  persistRoomWalletsToDurableStore,
  registerLocalPlatformDataFetchInterceptor,
  royalBlackjackGameServer,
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
 * Drives actual `royalBlackjackGameServer`, `platformWalletLedger`, and
 * `platformStandingCloudSync` against a controllable offline storage double.
 */
export function createWalletRecoveryDriver() {
  const pid = "seat_wallet_recovery";
  const claimDay = "2026-12-22";
  const records = new Map();
  let getMode = "fresh"; // "fresh" | "unavailable" | "stale" | "budget-exhausted"
  let staleSnapshot = null;
  let putGate = null;
  let roomState = null;
  let latestPlayerView = null;
  let tickSeq = 0;
  let unrelatedEffects = 0;
  const claimAttempts = [];
  const appliedClaims = [];
  let persistedAdjustments = [];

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
        await new Promise((r) => setTimeout(r, 1500));
        return Response.json({ success: true, data: null });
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

  const ensureRoomJoined = async () => {
    if (roomState) return;
    resetAllInMemoryLedgers();
    registerLocalPlatformDataFetchInterceptor(interceptor);
    const initRes = await royalBlackjackGameServer.init({
      gameId: "local-game",
      matchId: "room_wallet_recovery",
      matchSeq: 1,
      players: [],
      options: { randomSeed: "7".repeat(64) },
    });
    const joinRes = await royalBlackjackGameServer.onPlayerJoin(pid, initRes.state, [pid]);
    roomState = joinRes.state;
    latestPlayerView = joinRes.playerViews?.[pid] ?? null;
  };

  const runRecoveryTick = async (inputs = []) => {
    tickSeq += 1;
    lastUnverifiedHydrationRetryMsByPlayer.delete(pid);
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
    latestPlayerView = res.playerViews?.[pid] ?? null;
    return res;
  };

  return {
    async run(step) {
      if (step.type === "refresh") {
        getMode = step.outcome;
        if (!roomState) {
          await ensureRoomJoined();
          return;
        }
        await runRecoveryTick([]);
        return;
      }

      if (step.type === "claim") {
        claimAttempts.push(step.requestId);
        const claimGuard = latestPlayerView?.self?.privateState?.actionGuards?.claimRefill;
        const tickRes = await runRecoveryTick([
          {
            playerId: pid,
            actionId: step.requestId,
            ...(claimGuard ? {} : { actionSchemaId: "royal-blackjack.action.v1" }),
            data: {
              action: "claim_refill",
              claimDay,
              ...(claimGuard ? { actionGuard: claimGuard } : {}),
            },
          },
        ]);
        const receipt = (tickRes.actionResults || []).find((r) => r.actionId === step.requestId);
        if (receipt?.status === "applied") {
          appliedClaims.push(step.requestId);
        }
        return { status: receipt?.status ?? "rejected" };
      }

      if (step.type === "unrelated") {
        const visitsBefore = Number(roomState?.visits ?? 0);
        const tickRes = await runRecoveryTick([
          {
            playerId: pid,
            actionId: `unrelated_${tickSeq + 1}`,
            data: { action: "record_visit", tableId: "table_1" },
          },
        ]);
        const receipt = (tickRes.actionResults || []).find((r) => r.actionId === `unrelated_${tickSeq}`);
        if (receipt?.status === "applied" && Number(roomState?.visits ?? 0) > visitsBefore) {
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
  };
}
