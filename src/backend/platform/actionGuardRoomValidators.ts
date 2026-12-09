import { getCoinPackByItemId } from "./coinPackCatalog";
import type { InputApplyOutcome } from "./inputHostTableHandlers";
import type { BlackjackPlayerInput, RoyalBlackjackRoomState } from "./types";
import {
  computeCoinPackQuoteTag,
  computeDailyClaimTag,
  computePlayerGuardTag,
  parseBuyCoinsGuardToken,
  parseClaimRefillGuardToken,
} from "./actionGuardRoomTokens";
import {
  ACTION_PRECONDITION_FAILED_CODE,
  computeMatchGuardTag,
  isValidActionGuardFormat,
} from "./actionGuardTokens";

function rejectPrecondition(): InputApplyOutcome {
  return { status: "rejected", code: ACTION_PRECONDITION_FAILED_CODE };
}

/**
 * Validates player-scoped guarded wallet/purchase actions (`buy_coins`, `claim_refill`)
 * strictly BEFORE any state mutation or external payment request.
 *
 * All other non-table/host/admin actions remain strict (`expectedTick`-enforced).
 */
export function validatePrivateWalletGuardedAction(
  state: RoyalBlackjackRoomState,
  playerId: string,
  data: BlackjackPlayerInput,
  isServerAgentInput: boolean
): InputApplyOutcome | null {
  const expectedMatchTag = computeMatchGuardTag(state);

  if (data.action === "buy_coins") {
    if (!isValidActionGuardFormat(data.actionGuard)) return rejectPrecondition();
    const parsed = parseBuyCoinsGuardToken(data.actionGuard);
    if (!parsed) return rejectPrecondition();

    // 1. Validate room & player membership (independent of blackjack table phase)
    if (
      parsed.matchTag !== expectedMatchTag ||
      parsed.playerTag !== computePlayerGuardTag(playerId) ||
      !Array.isArray(state.players) ||
      !state.players.includes(playerId)
    ) {
      return rejectPrecondition();
    }

    // 2. Validate player-confirmed catalog item & server quote (never trust client-supplied prices)
    const itemId = typeof data.itemId === "string" ? data.itemId.trim() : "";
    const pack = itemId ? getCoinPackByItemId(itemId) : undefined;
    if (
      !pack ||
      parsed.itemId !== pack.itemId ||
      parsed.quoteTag !== computeCoinPackQuoteTag(pack)
    ) {
      return rejectPrecondition();
    }

    // 3. Validate wallet state before allowing any payment request
    if (
      parsed.walletTag !== "v" ||
      state.walletSyncStateByPlayer?.[playerId] === "unverified"
    ) {
      return rejectPrecondition();
    }
    return null;
  }

  if (data.action === "claim_refill") {
    if (isServerAgentInput && data.actionGuard === undefined) return null;
    if (!isValidActionGuardFormat(data.actionGuard)) return rejectPrecondition();
    const parsed = parseClaimRefillGuardToken(data.actionGuard);
    if (!parsed) return rejectPrecondition();

    const currentClaimTag = computeDailyClaimTag(state.lastDailyClaimDayByPlayer?.[playerId]);
    if (
      parsed.matchTag !== expectedMatchTag ||
      parsed.playerTag !== computePlayerGuardTag(playerId) ||
      parsed.claimTag !== currentClaimTag ||
      parsed.walletTag !== "v" ||
      state.walletSyncStateByPlayer?.[playerId] === "unverified"
    ) {
      return rejectPrecondition();
    }
    return null;
  }

  return null;
}
