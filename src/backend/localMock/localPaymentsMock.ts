import {
  registerLocalPaymentsFetchInterceptor,
  royalBlackjackGameServer,
} from "../royalBlackjackRoomServer";
import { LOCAL_PREVIEW_GAME_ID } from "./localAuthHelpers";
import { syncRoomWalletsToPersistentStore } from "./localDiskPersistence";
import { broadcastRoomSnapshot, hostedRoomInstances } from "./localRoomCoordinator";

/**
 * Local Preview Mock for `http://platform.payments/purchase`.
 * Strictly isolated inside `src/backend/localMock/` and NEVER bundled into
 * production RandSeed Room containers (`build/room-server.mjs`).
 *
 * Exercises the real `PlatformClient.purchase()` request validation, response
 * envelope parser, `PlatformPurchaseError`, and SDK default messages end-to-end.
 */

const DEFAULT_LOCAL_MOCK_GCOIN_ATOMIC = 1_000_000_000n; // 1,000 GCoin ($100 at $1 = 10 GCoin)

interface MockOrderRecord {
  fingerprint: string;
  status: number;
  body: Record<string, unknown>;
}

const mockGcoinBalancesByPlayer = new Map<string, bigint>();
const mockOrdersByRequestId = new Map<string, MockOrderRecord>();
let mockTxSeq = 1000;

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getMockGcoinAtomic(playerId: string): bigint {
  let bal = mockGcoinBalancesByPlayer.get(playerId);
  if (bal === undefined) {
    bal = DEFAULT_LOCAL_MOCK_GCOIN_ATOMIC;
    mockGcoinBalancesByPlayer.set(playerId, bal);
  }
  return bal;
}

export function installLocalMockPaymentsHandler(): void {
  registerLocalPaymentsFetchInterceptor(async (input, init) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;

    if (!urlStr.startsWith("http://platform.payments/purchase")) {
      return globalThis.fetch(input, init);
    }

    if ((init?.method || "GET").toUpperCase() !== "POST") {
      return jsonResponse(405, { success: false, code: "METHOD_NOT_ALLOWED" });
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    } catch {
      return jsonResponse(400, { success: false, code: "INVALID_INPUT" });
    }

    const requestId = typeof parsed.requestId === "string" ? parsed.requestId : "";
    const playerId = typeof parsed.playerId === "string" ? parsed.playerId : "";
    const itemId = typeof parsed.itemId === "string" ? parsed.itemId : "";
    const name = typeof parsed.name === "string" ? parsed.name : "";
    const currency = typeof parsed.currency === "string" ? parsed.currency : "";
    const amountAtomicStr = typeof parsed.amountAtomic === "string" ? parsed.amountAtomic : "";

    if (!requestId || !playerId || !itemId || !name || currency !== "gcoin" || !/^[1-9][0-9]*$/.test(amountAtomicStr)) {
      return jsonResponse(400, { success: false, code: "INVALID_INPUT" });
    }

    const fingerprint = `${playerId}|${itemId}|${name}|${currency}|${amountAtomicStr}`;
    const existing = mockOrdersByRequestId.get(requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return jsonResponse(409, { success: false, code: "ORDER_CONFLICT" });
      }
      return jsonResponse(existing.status, existing.body);
    }

    const amountAtomic = BigInt(amountAtomicStr);
    const currentAtomic = getMockGcoinAtomic(playerId);
    if (currentAtomic < amountAtomic) {
      const declinedBody = {
        success: true,
        data: {
          requestId,
          status: "DECLINED_NO_DEBIT",
          code: "INSUFFICIENT_BALANCE",
        },
      };
      mockOrdersByRequestId.set(requestId, { fingerprint, status: 200, body: declinedBody });
      return jsonResponse(200, declinedBody);
    }

    mockGcoinBalancesByPlayer.set(playerId, currentAtomic - amountAtomic);
    mockTxSeq += 1;
    const feeAtomic = amountAtomic / 20n; // 5% platform fee example
    const netAtomic = amountAtomic - feeAtomic;

    const postedBody = {
      success: true,
      data: {
        requestId,
        status: "POSTED",
        gameId: LOCAL_PREVIEW_GAME_ID,
        transactionId: `local_tx_${mockTxSeq}`,
        currency: "gcoin",
        grossAtomic: amountAtomic.toString(),
        feeAtomic: feeAtomic.toString(),
        netAtomic: netAtomic.toString(),
        createdAtMs: Date.now(),
      },
    };
    mockOrdersByRequestId.set(requestId, { fingerprint, status: 200, body: postedBody });
    const eventId = `local_evt_${mockTxSeq}`;
    setTimeout(() => {
      for (const inst of hostedRoomInstances.values()) {
        const joinedPlayers = Array.from(inst.playerJoinedAt.keys());
        const statePlayers: string[] = Array.isArray(inst.state?.players) ? inst.state.players : [];
        const roomPlayers = Array.from(new Set([...joinedPlayers, ...statePlayers]));
        if (!roomPlayers.includes(playerId)) continue;
        try {
          const cmdRes = royalBlackjackGameServer.onCommand?.(
            {
              type: "purchase.fulfilled",
              data: { action: "fulfill_purchase", eventId, requestId, playerId, itemId, fulfilledAtMs: Date.now() },
            },
            inst.state,
            roomPlayers
          );
          if (cmdRes && !(cmdRes instanceof Promise)) {
            inst.state = cmdRes.state;
            if (cmdRes.playerViews) inst.playerViews = cmdRes.playerViews as Record<string, any>;
            syncRoomWalletsToPersistentStore(inst.state);
            broadcastRoomSnapshot(inst);
          }
        } catch {
          // Ignore local preview mock delivery errors
        }
      }
    }, 450);
    return jsonResponse(200, postedBody);
  });
}
