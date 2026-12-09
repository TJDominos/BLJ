import { COIN_PACK_CATALOG, type CoinPackSpec } from "./coinPackCatalog";
import type { RoyalBlackjackRoomState } from "./types";
import { fnv1aHex, isValidActionGuardFormat } from "./actionGuardTurnTokens";

export interface PlayerPrivateActionGuards {
  /** Purchase guard tokens keyed by `String(pack.usd)` when wallet is verified. */
  buyCoins: Record<string, string>;
  /** Daily refill guard token bound to player's current `lastDailyClaimDay` when wallet is verified. */
  claimRefill: string | null;
}

export function computePlayerGuardTag(playerId: string): string {
  return fnv1aHex(`p:${playerId}`);
}

export function computeCoinPackQuoteTag(pack: CoinPackSpec): string {
  return fnv1aHex(
    `${pack.itemId}:${pack.usd}:${pack.gcoin}:${pack.amountAtomic}:${pack.coins}:gcoin`
  );
}

export function computeDailyClaimTag(claimDay?: string | null): string {
  return typeof claimDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(claimDay.trim())
    ? claimDay.trim()
    : "none";
}

/**
 * Builds player-scoped private guards for the two non-table guarded human actions:
 * - `buy_coins`: bound strictly to purchase conditions (room match, player, itemId,
 *   exact price/coin quote, and verified wallet state) — independent of round phase.
 * - `claim_refill`: bound to player's current `lastDailyClaimDay` and verified wallet.
 */
export function buildPlayerPrivateActionGuards(
  state: RoyalBlackjackRoomState,
  playerId: string
): PlayerPrivateActionGuards {
  const matchTag = fnv1aHex(`${state.matchId}:${state.matchSeq}`);
  const playerTag = computePlayerGuardTag(playerId);
  const walletVerified = state.walletSyncStateByPlayer?.[playerId] !== "unverified";

  const buyCoins: Record<string, string> = {};
  if (walletVerified) {
    for (const pack of Object.values(COIN_PACK_CATALOG)) {
      const quoteTag = computeCoinPackQuoteTag(pack);
      buyCoins[String(pack.usd)] = `bc:${matchTag}:${playerTag}:${pack.itemId}:${quoteTag}:v`;
    }
  }

  const claimTag = computeDailyClaimTag(state.lastDailyClaimDayByPlayer?.[playerId]);
  const claimRefill = walletVerified
    ? `cr:${matchTag}:${playerTag}:${claimTag}:v`
    : null;

  return { buyCoins, claimRefill };
}

export interface ParsedBuyCoinsGuard {
  matchTag: string;
  playerTag: string;
  itemId: string;
  quoteTag: string;
  walletTag: string;
}

export function parseBuyCoinsGuardToken(token: string): ParsedBuyCoinsGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts.length !== 6 || parts[0] !== "bc") return null;
  const [, matchTag, playerTag, itemId, quoteTag, walletTag] = parts;
  if (!matchTag || !playerTag || !itemId || !quoteTag || !walletTag) return null;
  return { matchTag, playerTag, itemId, quoteTag, walletTag };
}

export interface ParsedClaimRefillGuard {
  matchTag: string;
  playerTag: string;
  claimTag: string;
  walletTag: string;
}

export function parseClaimRefillGuardToken(token: string): ParsedClaimRefillGuard | null {
  if (!isValidActionGuardFormat(token)) return null;
  const parts = token.split(":");
  if (parts.length !== 5 || parts[0] !== "cr") return null;
  const [, matchTag, playerTag, claimTag, walletTag] = parts;
  if (!matchTag || !playerTag || !claimTag || !walletTag) return null;
  return { matchTag, playerTag, claimTag, walletTag };
}
