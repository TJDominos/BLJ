import {
  PlatformClient,
  PlatformPurchaseError,
} from "@randseed/server-sdk";
import {
  defaultPurchaseErrorMessage,
  defaultPurchaseResultMessage,
} from "../../lib/randseed/purchaseMessages";
import {
  COIN_PACK_CATALOG,
  GCOIN_PER_USD,
  getCoinPackByItemId,
  isPurchaseFulfillmentCommand,
  type CoinPackSpec,
} from "./coinPackCatalog";
import { deterministicTimestampMs } from "./constantsAndTime";
import { recordOwnerAnalyticsDelta } from "./platformOwnerAnalytics";
import { recordPlayerCoinPurchase } from "./platformPurchaseHistoryLedger";
import { persistRoomWalletsToDurableStore } from "./platformWalletLedger";
import { syncPlayerRegularBalanceAcrossTables } from "./tableAndBankrollHelpers";
import type { PurchaseFeedbackEntry, RoyalBlackjackRoomState } from "./types";

export { COIN_PACK_CATALOG, GCOIN_PER_USD, isPurchaseFulfillmentCommand, type CoinPackSpec };

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURCHASE_HTTP_TIMEOUT_MS = 15_000;
const MAX_TRACKED_FULFILLED_IDS = 128;
const MAX_PRIVATE_PURCHASE_FEEDBACK = 10;
const FULFILLED_PURCHASE_MESSAGE = "Payment confirmed and Game Coins delivered to your wallet.";

let localPaymentsFetchInterceptor: typeof fetch | null = null;

/**
 * Optional local-preview hook ONLY registered by `src/backend/localMock/*`.
 * In RandSeed production containers (`build/room-server.mjs`), this stays `null`
 * so `PlatformClient.purchase` calls `http://platform.payments/purchase` directly.
 */
export function registerLocalPaymentsFetchInterceptor(fn: typeof fetch | null): void {
  localPaymentsFetchInterceptor = fn;
}

const platformPaymentsClient = new PlatformClient({
  fetch: (input, init) => {
    if (localPaymentsFetchInterceptor) {
      return localPaymentsFetchInterceptor(input, init);
    }
    const signal = init?.signal ?? AbortSignal.timeout(PURCHASE_HTTP_TIMEOUT_MS);
    return globalThis.fetch(input, { ...init, signal });
  },
});

export interface PurchaseExecutionOutcome {
  status: "applied" | "rejected";
  code?: string;
  userMessage: string;
  purchaseStatus: string;
  requestId: string;
  retryable: boolean;
  coinsAdded?: number;
}

function recordPrivatePurchaseFeedback(
  state: RoyalBlackjackRoomState,
  playerId: string,
  entry: PurchaseFeedbackEntry
): void {
  if (!state.recentPurchaseFeedback) state.recentPurchaseFeedback = {};
  const existing = (state.recentPurchaseFeedback[playerId] || []).filter(
    (item) => item.requestId !== entry.requestId
  );
  state.recentPurchaseFeedback[playerId] = [entry, ...existing].slice(0, MAX_PRIVATE_PURCHASE_FEEDBACK);
}

function relayPrivatePurchaseFeedbackBestEffort(
  playerId: string,
  feedback: PurchaseFeedbackEntry
): void {
  if (localPaymentsFetchInterceptor) return;
  void platformPaymentsClient
    .send(playerId, {
      type: "purchase.feedback",
      requestId: feedback.requestId,
      status: feedback.status,
      ...(feedback.code ? { code: feedback.code } : {}),
      userMessage: feedback.userMessage,
    })
    .catch(() => {});
}

function emitPurchaseFeedback(
  state: RoyalBlackjackRoomState,
  playerId: string,
  params: {
    requestId: string; status: string; code?: string; userMessage: string;
    pack: CoinPackSpec; coinsAdded: number; retryable: boolean; timestamp: number;
  },
  relay = true
): void {
  const feedback: PurchaseFeedbackEntry = {
    requestId: params.requestId,
    itemId: params.pack.itemId,
    packName: params.pack.name,
    status: params.status,
    ...(params.code ? { code: params.code } : {}),
    userMessage: params.userMessage,
    usdAmount: params.pack.usd,
    gcoinAmount: params.pack.gcoin,
    coinsAdded: params.coinsAdded,
    retryable: params.retryable,
    timestamp: params.timestamp,
  };
  recordPrivatePurchaseFeedback(state, playerId, feedback);
  recordPlayerCoinPurchase(state, playerId, {
    requestId: params.requestId,
    itemId: params.pack.itemId,
    packName: params.pack.name,
    usdAmount: params.pack.usd,
    gcoinAmount: params.pack.gcoin,
    coinsAdded: params.coinsAdded,
    status: params.status,
    ...(params.code ? { code: params.code } : {}),
    timestamp: params.timestamp,
  });
  if (relay) relayPrivatePurchaseFeedbackBestEffort(playerId, feedback);
}

function rememberFulfilledId(
  state: RoyalBlackjackRoomState,
  requestId: string,
  eventId?: string
): void {
  if (!state.fulfilledPurchaseRequestIds) state.fulfilledPurchaseRequestIds = {};
  state.fulfilledPurchaseRequestIds[requestId] = true;
  if (eventId) {
    state.fulfilledPurchaseRequestIds[`evt:${eventId}`] = true;
  }
  const keys = Object.keys(state.fulfilledPurchaseRequestIds);
  if (keys.length > MAX_TRACKED_FULFILLED_IDS) {
    for (const staleKey of keys.slice(0, keys.length - MAX_TRACKED_FULFILLED_IDS)) {
      delete state.fulfilledPurchaseRequestIds[staleKey];
    }
  }
}

function creditPurchasedCoinsIdempotently(
  state: RoyalBlackjackRoomState,
  playerId: string,
  pack: CoinPackSpec,
  requestId: string,
  eventId?: string
): boolean {
  if (
    state.fulfilledPurchaseRequestIds?.[requestId] ||
    (eventId && state.fulfilledPurchaseRequestIds?.[`evt:${eventId}`])
  ) {
    return false;
  }
  const currentWallet = Math.max(0, Math.round(state.walletCoins[playerId] ?? 0));
  const nextWallet = currentWallet + pack.coins;
  syncPlayerRegularBalanceAcrossTables(state, playerId, nextWallet);
  if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
  state.durableWalletLoadedByPlayer[playerId] = true;
  state.totalTokensIssued = (state.totalTokensIssued || 0) + pack.coins;
  state.totalTokensPurchased = (state.totalTokensPurchased || 0) + pack.coins;
  recordOwnerAnalyticsDelta(state, { tokensIssued: pack.coins, tokensPurchased: pack.coins });
  persistRoomWalletsToDurableStore(state, [playerId]);
  rememberFulfilledId(state, requestId, eventId);
  if (state.pendingPurchases?.[requestId]) {
    delete state.pendingPurchases[requestId];
  }
  return true;
}

function savePendingPackPurchase(
  state: RoyalBlackjackRoomState,
  requestId: string,
  playerId: string,
  pack: CoinPackSpec,
  status: string,
  createdAtMs: number
): void {
  if (!state.pendingPurchases) state.pendingPurchases = {};
  state.pendingPurchases[requestId] = {
    requestId,
    playerId,
    itemId: pack.itemId,
    usdAmount: pack.usd,
    gcoinAmount: pack.gcoin,
    coins: pack.coins,
    status,
    createdAtMs,
  };
  const keys = Object.keys(state.pendingPurchases);
  if (keys.length > 64) {
    for (const staleKey of keys.slice(0, keys.length - 64)) {
      delete state.pendingPurchases[staleKey];
    }
  }
}

export async function executeAuthoritativeCoinPurchase(
  state: RoyalBlackjackRoomState,
  playerId: string,
  data: { itemId?: unknown; requestId?: unknown }
): Promise<PurchaseExecutionOutcome> {
  const rawRequestId = typeof data.requestId === "string" ? data.requestId.trim() : "";

  if (!playerId || !Array.isArray(state.players) || !state.players.includes(playerId)) {
    return {
      status: "rejected",
      code: "PLAYER_NOT_IN_ROOM",
      userMessage: defaultPurchaseErrorMessage("PLAYER_NOT_IN_ROOM", 403),
      purchaseStatus: "ERROR",
      requestId: UUID_REGEX.test(rawRequestId) ? rawRequestId : "",
      retryable: false,
    };
  }

  if (state.walletSyncStateByPlayer?.[playerId] === "unverified") {
    return {
      status: "rejected",
      code: "CREATOR_API_UNAVAILABLE",
      userMessage: defaultPurchaseErrorMessage("CREATOR_API_UNAVAILABLE", 503),
      purchaseStatus: "ERROR",
      requestId: UUID_REGEX.test(rawRequestId) ? rawRequestId : "",
      retryable: true,
    };
  }

  if (!rawRequestId || !UUID_REGEX.test(rawRequestId)) {
    return {
      status: "rejected",
      code: "INVALID_REQUEST_ID",
      userMessage: defaultPurchaseErrorMessage("INVALID_REQUEST_ID", 400),
      purchaseStatus: "ERROR",
      requestId: "",
      retryable: false,
    };
  }
  const requestId = rawRequestId;

  const itemId = typeof data.itemId === "string" ? data.itemId.trim() : "";
  const pack = itemId ? getCoinPackByItemId(itemId) : undefined;
  if (!pack) {
    return {
      status: "rejected",
      code: "INVALID_ITEM_ID",
      userMessage: defaultPurchaseErrorMessage("INVALID_ITEM_ID", 400),
      purchaseStatus: "ERROR",
      requestId,
      retryable: false,
    };
  }

  const nowTs = deterministicTimestampMs(state);

  if (state.fulfilledPurchaseRequestIds?.[requestId]) {
    return {
      status: "applied",
      purchaseStatus: "FULFILLED",
      requestId,
      retryable: false,
      coinsAdded: pack.coins,
      userMessage: FULFILLED_PURCHASE_MESSAGE,
    };
  }

  try {
    const receipt = await platformPaymentsClient.purchase({
      requestId,
      playerId,
      itemId: pack.itemId,
      name: pack.name,
      currency: "gcoin",
      amountAtomic: pack.amountAtomic,
    });

    const userMessage =
      receipt.userMessage ?? defaultPurchaseResultMessage(receipt.status, receipt.code);
    const receiptTs =
      typeof receipt.createdAtMs === "number" && Number.isFinite(receipt.createdAtMs) && receipt.createdAtMs > 0
        ? Math.round(receipt.createdAtMs)
        : nowTs;

    if (receipt.status === "POSTED") {
      // POSTED confirms payment only — Game Coins are credited idempotently ONLY when
      // the authoritative purchase fulfillment event arrives via `applyAuthoritativePurchaseFulfillment`.
      savePendingPackPurchase(state, requestId, playerId, pack, "POSTED", receiptTs);
      emitPurchaseFeedback(state, playerId, {
        requestId,
        status: "POSTED",
        code: receipt.code,
        userMessage,
        pack,
        coinsAdded: 0,
        retryable: false,
        timestamp: receiptTs,
      });
      return {
        status: "applied",
        ...(receipt.code ? { code: receipt.code } : {}),
        purchaseStatus: "POSTED",
        requestId,
        retryable: false,
        coinsAdded: 0,
        userMessage,
      };
    }

    if (receipt.status === "PROCESSING") {
      savePendingPackPurchase(state, requestId, playerId, pack, "PROCESSING", receiptTs);
      emitPurchaseFeedback(state, playerId, {
        requestId,
        status: "PROCESSING",
        code: receipt.code,
        userMessage,
        pack,
        coinsAdded: 0,
        retryable: true,
        timestamp: receiptTs,
      });
      return {
        status: "applied",
        ...(receipt.code ? { code: receipt.code } : {}),
        purchaseStatus: "PROCESSING",
        requestId,
        retryable: true,
        coinsAdded: 0,
        userMessage,
      };
    }

    const retryable =
      receipt.status === "TIMED_OUT" || receipt.status === "PAYMENT_RESULT_UNRESOLVED";
    if (retryable) {
      savePendingPackPurchase(state, requestId, playerId, pack, receipt.status, receiptTs);
    }
    emitPurchaseFeedback(state, playerId, {
      requestId,
      status: receipt.status,
      code: receipt.code,
      userMessage,
      pack,
      coinsAdded: 0,
      retryable,
      timestamp: receiptTs,
    });
    return {
      status: "rejected",
      code: receipt.code || receipt.status,
      purchaseStatus: receipt.status,
      requestId,
      retryable,
      userMessage,
    };
  } catch (err: unknown) {
    if (err instanceof PlatformPurchaseError) {
      if (err.retryable) {
        savePendingPackPurchase(state, requestId, playerId, pack, "PAYMENT_RESULT_UNRESOLVED", nowTs);
      }
      emitPurchaseFeedback(state, playerId, {
        requestId,
        status: "ERROR",
        code: err.code,
        userMessage: err.userMessage,
        pack,
        coinsAdded: 0,
        retryable: err.retryable,
        timestamp: nowTs,
      });
      return {
        status: "rejected",
        code: err.code || `HTTP_${err.httpStatus}`,
        purchaseStatus: "ERROR",
        requestId,
        retryable: err.retryable,
        userMessage: err.userMessage,
      };
    }

    const fallbackMessage = defaultPurchaseErrorMessage(undefined, 503);
    savePendingPackPurchase(state, requestId, playerId, pack, "PAYMENT_RESULT_UNRESOLVED", nowTs);
    emitPurchaseFeedback(
      state,
      playerId,
      {
        requestId,
        status: "ERROR",
        code: "CREATOR_API_UNAVAILABLE",
        userMessage: fallbackMessage,
        pack,
        coinsAdded: 0,
        retryable: true,
        timestamp: nowTs,
      },
      false
    );
    return {
      status: "rejected",
      code: "CREATOR_API_UNAVAILABLE",
      purchaseStatus: "ERROR",
      requestId,
      retryable: true,
      userMessage: fallbackMessage,
    };
  }
}

function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function applyAuthoritativePurchaseFulfillment(
  state: RoyalBlackjackRoomState,
  rawPayload: unknown
): boolean {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return false;
  }
  const outer = rawPayload as Record<string, unknown>;
  const nested =
    (outer.purchase && typeof outer.purchase === "object" && !Array.isArray(outer.purchase)
      ? (outer.purchase as Record<string, unknown>)
      : null) ||
    (outer.data && typeof outer.data === "object" && !Array.isArray(outer.data)
      ? (outer.data as Record<string, unknown>)
      : null);

  const requestId = readTrimmedString(outer.requestId) || readTrimmedString(nested?.requestId);
  if (!requestId || !UUID_REGEX.test(requestId)) return false;

  const eventId =
    readTrimmedString(outer.eventId) ||
    readTrimmedString(outer.outboxEventId) ||
    readTrimmedString(outer.id) ||
    readTrimmedString(nested?.eventId) ||
    readTrimmedString(nested?.id) ||
    undefined;

  const pending = state.pendingPurchases?.[requestId];
  const payloadPlayerId = readTrimmedString(outer.playerId) || readTrimmedString(nested?.playerId);
  const payloadItemId = readTrimmedString(outer.itemId) || readTrimmedString(nested?.itemId);

  if (pending?.playerId && payloadPlayerId && pending.playerId !== payloadPlayerId) {
    return false;
  }
  if (pending?.itemId && payloadItemId && pending.itemId !== payloadItemId) {
    return false;
  }

  const playerId = payloadPlayerId || pending?.playerId || "";
  const itemId = payloadItemId || pending?.itemId || "";
  const pack = getCoinPackByItemId(itemId);
  if (!playerId || !pack) return false;

  const credited = creditPurchasedCoinsIdempotently(state, playerId, pack, requestId, eventId);
  if (!credited) return false;

  const rawTs = [outer.fulfilledAtMs, outer.timestampMs, outer.createdAtMs, nested?.fulfilledAtMs, nested?.timestampMs, nested?.createdAtMs, pending?.createdAtMs]
    .find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  emitPurchaseFeedback(state, playerId, {
    requestId,
    status: "FULFILLED",
    userMessage: FULFILLED_PURCHASE_MESSAGE,
    pack,
    coinsAdded: pack.coins,
    retryable: false,
    timestamp: rawTs ? Math.round(rawTs) : deterministicTimestampMs(state),
  });
  return true;
}
