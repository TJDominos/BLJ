import type { TickContext } from "@randseed/server-sdk";
import { validateGuardedHumanAction } from "./actionGuards";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import { recordOwnerAnalyticsDelta } from "./platformOwnerAnalytics";
import {
  hydratePlayerCareerHistoryIntoState,
} from "./platformCareerHistoryLedger";
import {
  lastUnverifiedHydrationRetryMsByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import { syncPlayerRegularBalanceAcrossTables } from "./tableAndBankrollHelpers";
import type {
  BlackjackHostCommand,
  BlackjackPlayerInput,
  RoyalBlackjackRoomState,
} from "./types";

export async function hydrateUnverifiedWalletsInTick(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>
): Promise<void> {
  if (!state.walletSyncStateByPlayer) state.walletSyncStateByPlayer = {};
  if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
  if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};

  const unverifiedCandidates = new Set<string>();
  for (const inp of ctx.inputs) {
    if (
      validateGuardedHumanAction(state, inp.playerId, inp.data, inp.actionSchemaId) !== null
    ) {
      continue;
    }
    if (
      state.walletSyncStateByPlayer[inp.playerId] === "unverified" ||
      typeof state.walletCoins[inp.playerId] !== "number"
    ) {
      unverifiedCandidates.add(inp.playerId);
    }
  }
  const nowHydrateMs = Date.now();
  for (const pid of state.players) {
    if (state.walletSyncStateByPlayer[pid] === "unverified") {
      const lastTry = lastUnverifiedHydrationRetryMsByPlayer.get(pid) || 0;
      if (nowHydrateMs - lastTry >= 1500) {
        unverifiedCandidates.add(pid);
      }
    }
  }
  for (const pid of unverifiedCandidates) {
    lastUnverifiedHydrationRetryMsByPlayer.set(pid, nowHydrateMs);
    const loaded = await loadDurablePlayerWallet(pid, state.matchId, 1200);
    if (loaded.status === "read_failed") {
      if (typeof state.walletCoins[pid] !== "number") {
        state.walletCoins[pid] = 0;
      }
      state.durableWalletLoadedByPlayer[pid] = false;
      state.walletSyncStateByPlayer[pid] = "unverified";
    } else {
      state.walletCoins[pid] = loaded.walletCoins;
      state.durableWalletLoadedByPlayer[pid] = true;
      state.walletSyncStateByPlayer[pid] = "verified";
      if (loaded.lastDailyClaimDay && !state.lastDailyClaimDayByPlayer[pid]) {
        state.lastDailyClaimDayByPlayer[pid] = loaded.lastDailyClaimDay;
      }
      if (loaded.standingStats) {
        await hydratePlayerCareerHistoryIntoState(state, pid, loaded.standingStats, 400);
      }
      syncPlayerRegularBalanceAcrossTables(state, pid, loaded.walletCoins);
      if (loaded.status === "confirmed_new") {
        state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
        state.totalTokensClaimed = (state.totalTokensClaimed || 0) + DEFAULT_GAME_COINS;
        recordOwnerAnalyticsDelta(state, {
          users: 1,
          tokensIssued: DEFAULT_GAME_COINS,
          tokensClaimed: DEFAULT_GAME_COINS,
        });
        persistRoomWalletsToDurableStore(state, [pid]);
      }
    }
  }
}
