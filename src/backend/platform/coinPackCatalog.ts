export const COINS_PER_USD = 10_000;
export const GCOIN_PER_USD = 10;

export interface CoinPackSpec {
  usd: number;
  gcoin: number;
  amountAtomic: string;
  coins: number;
  itemId: string;
  name: string;
  tag: "Starter" | "Popular" | "Pro" | "VIP";
}

export const COIN_PACK_CATALOG: Readonly<Record<number, CoinPackSpec>> = Object.freeze({
  1: {
    usd: 1,
    gcoin: 10,
    amountAtomic: "10000000",
    coins: 1 * COINS_PER_USD,
    itemId: "coins_pack_1",
    name: "Starter Pack - 10,000 Coins",
    tag: "Starter",
  },
  5: {
    usd: 5,
    gcoin: 50,
    amountAtomic: "50000000",
    coins: 5 * COINS_PER_USD,
    itemId: "coins_pack_5",
    name: "Popular Pack - 50,000 Coins",
    tag: "Popular",
  },
  10: {
    usd: 10,
    gcoin: 100,
    amountAtomic: "100000000",
    coins: 10 * COINS_PER_USD,
    itemId: "coins_pack_10",
    name: "Pro Pack - 100,000 Coins",
    tag: "Pro",
  },
  50: {
    usd: 50,
    gcoin: 500,
    amountAtomic: "500000000",
    coins: 50 * COINS_PER_USD,
    itemId: "coins_pack_50",
    name: "VIP Pack - 500,000 Coins",
    tag: "VIP",
  },
});

const COIN_PACK_BY_ITEM_ID = new Map<string, CoinPackSpec>(
  Object.values(COIN_PACK_CATALOG).map((pack) => [pack.itemId, pack])
);

export function getCoinPackByItemId(itemId: string): CoinPackSpec | undefined {
  return COIN_PACK_BY_ITEM_ID.get(itemId);
}

const PURCHASE_FULFILLMENT_CMD_TYPES = new Set<string>([
  "purchase.fulfilled",
  "purchase_fulfilled",
  "payment.fulfilled",
  "payment_fulfilled",
  "in_game_purchase.fulfilled",
  "fulfill_purchase",
]);

export const WELCOME_BONUS_ITEM_ID = "welcome_bonus";
export const WELCOME_BONUS_COINS = 1000;
export const WELCOME_BONUS_PACK_NAME = "Welcome Bonus - 1,000 Coins";

export const DAILY_FREE_CLAIM_ITEM_ID = "daily_free_claim";
export const DAILY_FREE_CLAIM_COINS = 1000;
export const DAILY_FREE_CLAIM_PACK_NAME = "Daily Free Coins - 1,000 Coins";

export function isWelcomeBonusRecord(record: {
  itemId?: string;
  requestId?: string;
}): boolean {
  const itemId = typeof record.itemId === "string" ? record.itemId.trim() : "";
  const requestId = typeof record.requestId === "string" ? record.requestId.trim() : "";
  return (
    itemId === WELCOME_BONUS_ITEM_ID ||
    requestId.startsWith("welcome_") ||
    requestId.startsWith("welcome:")
  );
}

export function isDailyClaimRecord(record: {
  itemId?: string;
  status?: string;
  requestId?: string;
}): boolean {
  if (isWelcomeBonusRecord(record)) return false;
  const itemId = typeof record.itemId === "string" ? record.itemId.trim() : "";
  const status = typeof record.status === "string" ? record.status.trim().toUpperCase() : "";
  const requestId = typeof record.requestId === "string" ? record.requestId.trim() : "";
  return (
    itemId === DAILY_FREE_CLAIM_ITEM_ID ||
    status === "CLAIMED" ||
    requestId.startsWith("claim_") ||
    requestId.startsWith("claim:")
  );
}

export function isClaimOrBonusRecord(record: {
  itemId?: string;
  status?: string;
  requestId?: string;
}): boolean {
  return isWelcomeBonusRecord(record) || isDailyClaimRecord(record);
}

export function buildWelcomeBonusRequestId(playerId: string): string {
  const safePlayer = (playerId || "player")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 56);
  return `welcome_${safePlayer}`;
}

export function buildDailyClaimRequestId(playerId: string, claimDay: string): string {
  const safePlayer = (playerId || "player")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 48);
  const safeDay = (claimDay || "").trim().replace(/[^0-9-]/g, "");
  return `claim_${safeDay}_${safePlayer}`;
}

export function isPurchaseFulfillmentCommand(
  cmdType: unknown,
  cmdData: unknown
): boolean {
  if (typeof cmdType === "string" && PURCHASE_FULFILLMENT_CMD_TYPES.has(cmdType.trim())) {
    return true;
  }
  if (cmdData && typeof cmdData === "object" && !Array.isArray(cmdData)) {
    const action = (cmdData as Record<string, unknown>).action;
    if (typeof action === "string" && PURCHASE_FULFILLMENT_CMD_TYPES.has(action.trim())) {
      return true;
    }
  }
  return false;
}
