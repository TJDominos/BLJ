import type { TickContext } from "@randseed/server-sdk";
import { validateGuardedHumanAction } from "./actionGuards";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import { recordOwnerAnalyticsDelta } from "./platformOwnerAnalytics";
import { hydratePlayerCareerHistoryIntoState } from "./platformCareerHistoryLedger";
import {
  ensureWelcomeBonusRecordedInHistory,
  hydratePlayerPurchaseHistoryIntoState,
  loadPlayerCoinHistoryPage,
} from "./platformPurchaseHistoryLedger";
import { loadPlayerRoundHistoryPage } from "./platformRoundHistoryLedger";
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

export async function hydrateHistoryRefreshAndPaginationInputs(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>
): Promise<void> {
  const refreshPids = Array.from(
    new Set(
      ctx.inputs
        .filter((inp) => (inp.data as { action?: string } | undefined)?.action === "refresh_purchase_history")
        .map((inp) => inp.playerId)
        .filter(Boolean)
    )
  );
  if (refreshPids.length > 0) {
    await Promise.all(
      refreshPids.map(async (pid) => {
        const [walletRes] = await Promise.all([
          loadDurablePlayerWallet(pid, state.matchId, 1200),
          hydratePlayerPurchaseHistoryIntoState(state, pid, 1500),
        ]);
        await hydratePlayerCareerHistoryIntoState(
          state,
          pid,
          walletRes?.standingStats ?? state.playerCareerByPlayer?.[pid]?.standingFallback,
          1500
        );
      })
    );
  }

  const pageInputs = ctx.inputs.filter(
    (inp) => (inp.data as { action?: string } | undefined)?.action === "load_history_page"
  );
  if (pageInputs.length > 0) {
    if (!state.historyPageResponseByPlayer) state.historyPageResponseByPlayer = {};
    await Promise.all(
      pageInputs.map(async (inp) => {
        const pid = (inp.playerId || "").trim();
        if (!pid) return;
        const payload = inp.data as {
          historyType?: string;
          cursor?: string | null;
          pageSize?: number;
        };
        const historyType = payload.historyType === "coins" ? "coins" : "rounds";
        const requestedCursor =
          typeof payload.cursor === "string" && payload.cursor.trim()
            ? payload.cursor.trim()
            : null;
        const pageSize =
          typeof payload.pageSize === "number" && Number.isFinite(payload.pageSize)
            ? Math.min(50, Math.max(5, Math.round(payload.pageSize)))
            : 20;
        const prevSeq = state.historyPageResponseByPlayer?.[pid]?.pageSeq || 0;

        if (historyType === "coins") {
          const page = await loadPlayerCoinHistoryPage(pid, requestedCursor, pageSize, 1200);
          state.historyPageResponseByPlayer![pid] = {
            historyType: "coins",
            pageSeq: prevSeq + 1,
            requestedCursor,
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
            totalCount: page.totalCount,
            coinItems: page.items,
          };
        } else {
          const page = await loadPlayerRoundHistoryPage(pid, requestedCursor, pageSize, 1200);
          state.historyPageResponseByPlayer![pid] = {
            historyType: "rounds",
            pageSeq: prevSeq + 1,
            requestedCursor,
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
            totalCount: page.totalCount,
            roundItems: page.items,
          };
        }
      })
    );
  }
}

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
      await Promise.all([
        hydratePlayerCareerHistoryIntoState(state, pid, loaded.standingStats, 800),
        hydratePlayerPurchaseHistoryIntoState(state, pid, 800),
      ]);
      syncPlayerRegularBalanceAcrossTables(state, pid, loaded.walletCoins);
      if (loaded.status === "confirmed_new") {
        ensureWelcomeBonusRecordedInHistory(state, pid);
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
