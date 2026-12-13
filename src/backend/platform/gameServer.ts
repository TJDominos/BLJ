import type {
  AgentGameCapabilities,
  AgentPlayerContract,
  AgentPlayerViewProjection,
  AgentPlayerViewRequest,
  CommandResult,
  GameActionResult,
  GameCommand,
  GameManifest,
  GameResult,
  GameResultEvent,
  GameServer,
  InitResult,
  MatchConfig,
  PlayerEventResult,
  TickContext,
  TickResult,
} from "@randseed/server-sdk";

const VALID_ACTION_CODE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
function isValidActionCode(value: unknown): value is string {
  return typeof value === "string" && VALID_ACTION_CODE_RE.test(value);
}
import {
  ACTION_PRECONDITION_FAILED_CODE,
  GUARDED_HUMAN_ACTIONS,
  validateGuardedHumanAction,
} from "./actionGuards";
import { buildCompactServerAgentPlayerViewProjection } from "./agentObservation";
import {
  DEFAULT_GAME_COINS,
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  computeRoomJoinable,
  resolveConfiguredOwnerPlayerIds,
  resolveRoomMaxPlayers,
  sanitizeJson,
} from "./constantsAndTime";
import { dealInitialCards, reconcileOnlineRoomTables } from "./dealAndTurnFlow";
import { isSubTable, resolveTableTarget } from "./deckAndScoring";
import { applyAuthoritativePlayerInput } from "./inputTurnAndWalletHandlers";
import { cachedOwnerAnalytics } from "./platformLedgerStore";
import {
  hydrateOwnerAnalyticsFromPlatform,
  recordOwnerAnalyticsDelta,
} from "./platformOwnerAnalytics";
import {
  shouldRetryPlatformProfileSync,
  syncPlatformPlayerProfilesIntoState,
} from "./platformSchemasAndProfiles";
import {
  lastUnverifiedHydrationRetryMsByPlayer,
  loadDurablePlayerWallet,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";
import {
  applyAuthoritativePurchaseFulfillment,
  executeAuthoritativeCoinPurchase,
  isPurchaseFulfillmentCommand,
} from "./platformPurchaseService";
import { hydratePlayerPurchaseHistoryIntoState } from "./platformPurchaseHistoryLedger";
import { hydratePlayerCareerHistoryIntoState } from "./platformCareerHistoryLedger";
import { initializeRoyalBlackjackRoomState } from "./roomInitHelpers";
import {
  evaluateRoyalBlackjackGameOver,
  handleRoyalBlackjackCommand,
  handleRoyalBlackjackPlayerJoin,
  handleRoyalBlackjackPlayerLeave,
} from "./roomLifecycleHandlers";
import {
  canFastPathIdleTick,
  processTimeoutAndDisconnectEvictions,
} from "./roomTickTimeoutHelpers";
import {
  ROYAL_BLACKJACK_RESULT_DEFINITION,
  buildResultUnitEventsFromSettlement,
} from "./roundSettlement";
import {
  prepareNextBettingPhaseIfSettled,
  syncPlayerRegularBalanceAcrossTables,
} from "./tableAndBankrollHelpers";
import type {
  BlackjackHostCommand,
  BlackjackPlayerInput,
  RoyalBlackjackRoomState,
} from "./types";
import { buildCachedRoomPlayerViews } from "./viewProjection";

/**
 * Royal BlackJack 标准 RandSeed 房间服务端实现（Node.js / TypeScript，严格遵循 RandSeed Server SDK 契约）
 */
export const royalBlackjackGameServer: GameServer<
  RoyalBlackjackRoomState,
  BlackjackPlayerInput,
  BlackjackHostCommand
> = {
  durability: "checkpoint",

  manifest(): GameManifest {
    const maxPlayers = resolveRoomMaxPlayers();
    return {
      title: "Royal BlackJack",
      version: "1.2.0",
      minPlayers: 1,
      maxPlayers,
      tickRateHz: 1,
      persistentTable: true,
      playerViewMode: "private",
      playerViewSchemaVersion: 1,
      activeRosterVersion: 1,
      guardedHumanActions: [...GUARDED_HUMAN_ACTIONS],
      resultDefinition: ROYAL_BLACKJACK_RESULT_DEFINITION,
      optionsSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["regular", "tournament"] },
          minBet: { type: "number" },
          maxBet: { type: "number" },
          maxSeats: { type: "number" },
          actionTimeLimitSec: { type: "number" },
          disconnectGraceSec: { type: "number" },
          lagGraceSec: { type: "number" },
          winningRule: { type: "string", enum: ["standard", "dealer_wins_ties"] },
          order: { type: "string", enum: ["sequential", "random"] },
          initialWalletCoins: { type: "object" },
        },
      },
    } as GameManifest;
  },

  agentCapabilities(): AgentGameCapabilities {
    return {
      observationProtocolVersion: 1,
      actionProtocolVersion: 1,
      modes: ["copilot", "autoplay", "follow"],
      maxDecisionHz: 2,
      backgroundAutoplay: false,
    };
  },

  agentPlayerContract(): AgentPlayerContract {
    return {
      playerViewProtocolVersion: 1,
      actionProtocolVersion: 1,
      playerViewSchemaId: "royal-blackjack.player-view.v1",
      actionSchemaId: "royal-blackjack.action.v1",
      modes: ["follow", "autoplay"],
      maxDecisionHz: 2,
      independentSeats: true,
      backgroundAutoplay: false,
    };
  },

  projectAgentPlayerView(request: AgentPlayerViewRequest): AgentPlayerViewProjection {
    return buildCompactServerAgentPlayerViewProjection(request);
  },

  async init(config: MatchConfig): Promise<InitResult<RoyalBlackjackRoomState>> {
    return initializeRoyalBlackjackRoomState(config);
  },

  async tick(
    ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): Promise<TickResult<RoyalBlackjackRoomState>> {
    const allInputsRejectedByPrecondition =
      ctx.inputs.length > 0 &&
      (ctx.commands?.length ?? 0) === 0 &&
      ctx.inputs.every(
        (inp) =>
          validateGuardedHumanAction(prevState, inp.playerId, inp.data, inp.actionSchemaId) !== null
      );

    if (
      canFastPathIdleTick(
        allInputsRejectedByPrecondition ? { ...ctx, inputs: [] } : ctx,
        allInputsRejectedByPrecondition
          ? { ...prevState, viewRev: Math.max(1, prevState.viewRev || 0) }
          : prevState,
        players
      )
    ) {
      const idleState: RoyalBlackjackRoomState = {
        ...prevState,
        elapsedSeconds: ctx.elapsedSeconds,
      };
      const rejectedResults: GameActionResult[] = [];
      if (allInputsRejectedByPrecondition) {
        const seenIds = new Set<string>();
        for (const inp of ctx.inputs) {
          const aid = typeof inp.actionId === "string" ? inp.actionId.trim() : "";
          if (aid && !seenIds.has(aid)) {
            seenIds.add(aid);
            rejectedResults.push({
              actionId: aid,
              status: "rejected",
              code: ACTION_PRECONDITION_FAILED_CODE,
            });
          }
        }
      }
      const targetRoster = players !== undefined ? players : idleState.players;
      return {
        state: idleState,
        joinable: computeRoomJoinable(idleState, targetRoster),
        playerViews: buildCachedRoomPlayerViews(idleState, targetRoster) as any,
        broadcasts: [],
        persist: ctx.tick % 10 === 0,
        ...(rejectedResults.length > 0 ? { actionResults: rejectedResults } : {}),
      };
    }

    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    state.elapsedSeconds = ctx.elapsedSeconds;
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    if (!state.customTables) state.customTables = {};
    if (!state.unlockedTablesByPlayer) state.unlockedTablesByPlayer = {};
    if (!state.disconnectedAtElapsedSec) state.disconnectedAtElapsedSec = {};
    if (!state.disconnectedSeatEvictedByPlayer) state.disconnectedSeatEvictedByPlayer = {};
    if (!state.recentClientActionOutcomes) state.recentClientActionOutcomes = {};
    if (!Array.isArray(state.ownerPlayerIds)) {
      state.ownerPlayerIds = resolveConfiguredOwnerPlayerIds();
    }
    if (typeof state.disconnectGraceSec !== "number") {
      state.disconnectGraceSec = DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    }
    if (typeof state.lagGraceSec !== "number") {
      state.lagGraceSec = DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    }
    const broadcasts: unknown[] = [];
    const actionResults: GameActionResult[] = [];

    const prevSettlementIdByTable = new Map<string, string>();
    prevSettlementIdByTable.set("table_1", state.lastSettlementUnit?.settlementUnitId || "");
    for (const [tid, ct] of Object.entries(state.customTables)) {
      prevSettlementIdByTable.set(tid, ct.lastSettlementUnit?.settlementUnitId || "");
    }

    if (ctx.commands && ctx.commands.length > 0) {
      for (const cmd of ctx.commands) {
        if (isPurchaseFulfillmentCommand(cmd.type, cmd.data)) {
          applyAuthoritativePurchaseFulfillment(state, cmd.data ?? cmd);
          continue;
        }
        const cmdTableId =
          cmd.data && "tableId" in cmd.data ? cmd.data.tableId : undefined;
        const target = resolveTableTarget(state, cmdTableId);
        if (cmd.data?.action === "close_table") {
          if (target && isSubTable(target)) {
            target.status = "closed";
          } else {
            state.forceClose = true;
          }
        } else if (cmd.data?.action === "force_deal" && target) {
          prepareNextBettingPhaseIfSettled(state, target);
          if (target.phase === "betting") {
            dealInitialCards(state, target, broadcasts);
          }
        }
      }
    }

    const wantsOwnerReportRefresh = ctx.inputs.some(
      (inp) => (inp.data as { action?: string } | undefined)?.action === "refresh_owner_report"
    );
    if (wantsOwnerReportRefresh || shouldRetryPlatformProfileSync(state)) {
      await syncPlatformPlayerProfilesIntoState(state, wantsOwnerReportRefresh ? 1500 : 900);
    }
    const purchaseRefreshPids = Array.from(
      new Set(
        ctx.inputs
          .filter((inp) => (inp.data as { action?: string } | undefined)?.action === "refresh_purchase_history")
          .map((inp) => inp.playerId)
          .filter(Boolean)
      )
    );
    if (purchaseRefreshPids.length > 0) {
      await Promise.all(purchaseRefreshPids.flatMap((pid) => [hydratePlayerPurchaseHistoryIntoState(state, pid, 1500), hydratePlayerCareerHistoryIntoState(state, pid, undefined, 1200)]));
    }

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
          recordOwnerAnalyticsDelta(state, { users: 1, tokensIssued: DEFAULT_GAME_COINS, tokensClaimed: DEFAULT_GAME_COINS });
          persistRoomWalletsToDurableStore(state, [pid]);
        }
      }
    }

    const emittedActionIds = new Set<string>();
    for (const input of ctx.inputs) {
      const rawData =
        input.data && typeof input.data === "object" && !Array.isArray(input.data)
          ? (input.data as unknown as Record<string, unknown>)
          : null;
      const authoritativeActionId =
        typeof input.actionId === "string" && input.actionId.trim().length > 0
          ? input.actionId.trim()
          : "";
      const legacyClientReqId =
        rawData && typeof rawData.clientReqId === "string"
          ? rawData.clientReqId.trim().slice(0, 96)
          : "";
      const dedupeKey = authoritativeActionId || legacyClientReqId;

      const playerHistory = state.recentClientActionOutcomes[input.playerId] || [];
      const duplicateOutcome = dedupeKey
        ? playerHistory.find((entry) => entry.reqId === dedupeKey)
        : undefined;

      const outcome: {
        status: "applied" | "rejected";
        code?: string;
        userMessage?: string;
        purchaseStatus?: string;
        requestId?: string;
        retryable?: boolean;
        coinsAdded?: number;
      } = duplicateOutcome
        ? {
            status: duplicateOutcome.status,
            code: duplicateOutcome.code,
            userMessage: duplicateOutcome.userMessage,
            purchaseStatus: duplicateOutcome.purchaseStatus,
            requestId: duplicateOutcome.requestId,
            retryable: duplicateOutcome.retryable,
            coinsAdded: duplicateOutcome.coinsAdded,
          }
        : rawData?.action === "buy_coins"
        ? validateGuardedHumanAction(state, input.playerId, input.data, input.actionSchemaId)
          ? {
              status: "rejected",
              code: ACTION_PRECONDITION_FAILED_CODE,
              purchaseStatus: "ERROR",
              retryable: false,
              ...(typeof rawData.requestId === "string" && rawData.requestId.trim() ? { requestId: rawData.requestId.trim() } : {}),
            }
          : await executeAuthoritativeCoinPurchase(state, input.playerId, rawData)
        : applyAuthoritativePlayerInput(
            state,
            ctx,
            input.playerId,
            input.data,
            broadcasts,
            input.actionSchemaId
          );

      if (
        dedupeKey &&
        !duplicateOutcome &&
        outcome.code !== ACTION_PRECONDITION_FAILED_CODE
      ) {
        const nextHistory = [
          ...playerHistory,
          {
            reqId: dedupeKey,
            status: outcome.status,
            ...(outcome.code ? { code: outcome.code } : {}),
            ...(outcome.userMessage ? { userMessage: outcome.userMessage } : {}),
            ...(outcome.purchaseStatus ? { purchaseStatus: outcome.purchaseStatus } : {}),
            ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
            ...(typeof outcome.retryable === "boolean" ? { retryable: outcome.retryable } : {}),
            ...(typeof outcome.coinsAdded === "number" ? { coinsAdded: outcome.coinsAdded } : {}),
          },
        ];
        state.recentClientActionOutcomes[input.playerId] =
          nextHistory.length > 32 ? nextHistory.slice(nextHistory.length - 32) : nextHistory;
      }

      if (authoritativeActionId && !emittedActionIds.has(authoritativeActionId)) {
        emittedActionIds.add(authoritativeActionId);
        let safeRejectCode: string | undefined;
        if (outcome.status === "rejected" && typeof outcome.code === "string" && outcome.code) {
          const rawCode = outcome.code;
          if (isValidActionCode(rawCode as unknown)) {
            safeRejectCode = rawCode;
          } else {
            const normalized = rawCode
              .replace(/[^A-Za-z0-9._:-]+/g, "_")
              .slice(0, 128);
            safeRejectCode = isValidActionCode(normalized as unknown)
              ? normalized
              : "ACTION_REJECTED";
          }
        }
        actionResults.push(
          outcome.status === "applied"
            ? { actionId: authoritativeActionId, status: "applied" }
            : {
                actionId: authoritativeActionId,
                status: "rejected",
                ...(safeRejectCode ? { code: safeRejectCode } : {}),
              }
        );
      }
    }

    processTimeoutAndDisconnectEvictions(state, ctx.elapsedSeconds, broadcasts);
    reconcileOnlineRoomTables(state);

    const resultUnits: GameResultEvent[] = [];
    const curPrimaryUnitId = state.lastSettlementUnit?.settlementUnitId || "";
    if (
      curPrimaryUnitId &&
      curPrimaryUnitId !== (prevSettlementIdByTable.get("table_1") ?? "")
    ) {
      resultUnits.push(...buildResultUnitEventsFromSettlement(state, state.matchId));
    }
    for (const [tid, ct] of Object.entries(state.customTables)) {
      const curSubUnitId = ct.lastSettlementUnit?.settlementUnitId || "";
      if (curSubUnitId && curSubUnitId !== (prevSettlementIdByTable.get(tid) ?? "")) {
        resultUnits.push(...buildResultUnitEventsFromSettlement(ct, state.matchId));
      }
    }

    if (players !== undefined) {
      state.players = [...players];
    }

    if (wantsOwnerReportRefresh) {
      await hydrateOwnerAnalyticsFromPlatform(state, true);
    } else if (!state.ownerAnalytics) {
      state.ownerAnalytics = { ...cachedOwnerAnalytics };
    }

    persistRoomWalletsToDurableStore(state);

    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    const targetRoster = players !== undefined ? players : sanitizedState.players;
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, targetRoster),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, targetRoster) as any,
      broadcasts: sanitizeJson(broadcasts),
      persist: true,
      ...(resultUnits.length > 0 ? { resultUnits: sanitizeJson(resultUnits) } : {}),
      ...(actionResults.length > 0 ? { actionResults: sanitizeJson(actionResults) } : {}),
    };
  },

  onPlayerJoin: (playerId, prevState, players) =>
    handleRoyalBlackjackPlayerJoin(playerId, prevState, players),
  onPlayerLeave: (playerId, prevState, players) =>
    handleRoyalBlackjackPlayerLeave(playerId, prevState, players),
  isGameOver: (state) => evaluateRoyalBlackjackGameOver(state),
  onCommand: (cmd, prevState, players) =>
    handleRoyalBlackjackCommand(cmd, prevState, players),
};
