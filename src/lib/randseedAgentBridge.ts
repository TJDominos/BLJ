import {
  AgentGameBridge,
  getRandseedGameId,
  type AgentActionResult,
  type AgentCapabilities,
  type AgentGameAdapter,
  type JsonValue,
} from "@randseed/game-sdk";
import {
  buildRoyalBlackjackAgentObservation,
  getRegisteredAgentStore,
  registerAgentStoreAccessor,
  resolveObservedTable,
} from "./randseed/agentObservationBuilder";
import { resolveRandseedShellOrigin } from "./randseedRuntime";

export {
  buildRoyalBlackjackAgentObservation,
  registerAgentStoreAccessor,
} from "./randseed/agentObservationBuilder";

export const ROYAL_BLACKJACK_AGENT_ACTION_SCHEMA = "royal-blackjack.action.v1";

export const ROYAL_BLACKJACK_AGENT_CAPABILITIES: AgentCapabilities = {
  protocolVersion: 1,
  actionSchema: ROYAL_BLACKJACK_AGENT_ACTION_SCHEMA,
  maxDecisionHz: 2,
  supportsCopilot: true,
  supportsAutoplay: true,
  supportsFollow: true,
};

let agentBridgeInstance: AgentGameBridge | null = null;
let agentBridgeStarted = false;
let isApplyingFromAgentBridge = false;

function isPlainRecord(value: JsonValue): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyRoyalBlackjackAgentAction(action: JsonValue): AgentActionResult {
  if (!isPlainRecord(action) || typeof action.action !== "string") {
    return { accepted: false, reason: "Action must be an object with a string 'action' field." };
  }

  const store = getRegisteredAgentStore();
  const playerId = store?.currentUser?.id;
  if (!store || !playerId || playerId === "connecting_player") {
    return { accepted: false, reason: "Player session is not connected yet." };
  }

  const requestedTableId = typeof action.tableId === "string" ? action.tableId : undefined;
  const table =
    (requestedTableId ? store.tables[requestedTableId] : null) || resolveObservedTable();
  if (!table || table.status === "closed") {
    return { accepted: false, reason: "No active table is available." };
  }

  const actionName = action.action;
  const myAgentSeatIndex = table.seats.findIndex(
    (s) => s.userId === playerId && !s.isSplitHand && s.isAgentSeat === true
  );
  const mySeatIndexDefault =
    myAgentSeatIndex >= 0
      ? myAgentSeatIndex
      : table.seats.findIndex((s) => s.userId === playerId && !s.isSplitHand);
  const explicitSeatIndex =
    typeof action.seatIndex === "number" && Number.isInteger(action.seatIndex)
      ? action.seatIndex
      : undefined;

  const runStoreCall = (fn: () => Promise<unknown>) => {
    isApplyingFromAgentBridge = true;
    try {
      void fn().catch(() => {});
    } finally {
      isApplyingFromAgentBridge = false;
    }
  };

  if (actionName === "join_seat") {
    const hasAnyNonSplitSeat = table.seats.some((s) => s.userId === playerId && !s.isSplitHand);
    if (table.settings.mode === "tournament" && hasAnyNonSplitSeat) {
      return {
        accepted: false,
        reason: "Already seated at this tournament table (limit: 1 seat per participant).",
      };
    }
    if (myAgentSeatIndex >= 0) {
      return {
        accepted: false,
        reason: "Your Agent already occupies a seat at this table (limit: 1 seat per Agent).",
      };
    }
    const seatIdx =
      explicitSeatIndex !== undefined
        ? explicitSeatIndex
        : table.seats.findIndex((s) => s.userId === null);
    if (seatIdx < 0 || seatIdx >= table.seats.length || table.seats[seatIdx]?.userId !== null) {
      return { accepted: false, reason: "Requested seat is unavailable." };
    }
    const buyIn =
      typeof action.buyInAmount === "number" &&
      Number.isFinite(action.buyInAmount) &&
      action.buyInAmount > 0
        ? Math.round(action.buyInAmount)
        : undefined;
    runStoreCall(() => store.joinTable(table.id, seatIdx, "Gcoin", buyIn, "agent"));
    return { accepted: true };
  }

  if (actionName === "leave_seat") {
    if (table.settings.mode === "tournament") {
      return { accepted: false, reason: "Cannot leave a tournament seat once seated." };
    }
    if (table.status === "playing") {
      return { accepted: false, reason: "Cannot leave seat during an active hand." };
    }
    const leaveTarget =
      explicitSeatIndex !== undefined
        ? explicitSeatIndex
        : myAgentSeatIndex >= 0
        ? myAgentSeatIndex
        : undefined;
    runStoreCall(() => store.leaveTable(table.id, leaveTarget));
    return { accepted: true };
  }

  if (actionName === "place_bet") {
    if (table.status === "playing") {
      return { accepted: false, reason: "Cannot place bets while a hand is in progress." };
    }
    const seatIdx = explicitSeatIndex !== undefined ? explicitSeatIndex : mySeatIndexDefault;
    if (seatIdx < 0 || seatIdx >= table.seats.length) {
      return { accepted: false, reason: "Player must occupy or specify a valid seat." };
    }
    const targetSeat = table.seats[seatIdx];
    if (targetSeat?.userId === null) {
      if (table.settings.mode === "tournament") {
        return { accepted: false, reason: "Must join a tournament seat before placing a bet." };
      }
      if (myAgentSeatIndex >= 0) {
        return {
          accepted: false,
          reason: "Your Agent already occupies a seat at this table (limit: 1 seat per Agent).",
        };
      }
    }
    const amount =
      typeof action.amount === "number" && Number.isFinite(action.amount)
        ? Math.round(action.amount)
        : table.settings.minBet;
    if (amount < table.settings.minBet || amount > table.settings.maxBet) {
      return { accepted: false, reason: "Bet amount is outside table limits." };
    }
    const pairBet =
      typeof action.pairBet === "number" && Number.isFinite(action.pairBet)
        ? Math.max(0, Math.round(action.pairBet))
        : 0;
    const plus3Bet =
      typeof action.plus3Bet === "number" && Number.isFinite(action.plus3Bet)
        ? Math.max(0, Math.round(action.plus3Bet))
        : 0;
    runStoreCall(() =>
      store.placeBet(
        table.id,
        seatIdx,
        amount,
        { pair: pairBet, twentyOnePlusThree: plus3Bet },
        "agent"
      )
    );
    return { accepted: true };
  }

  if (actionName === "start_game") {
    if (table.status === "playing") {
      return { accepted: false, reason: "Hand is already in progress." };
    }
    runStoreCall(() => store.startGame(table.id));
    return { accepted: true };
  }

  if (actionName === "table_buy_in") {
    const amount =
      typeof action.amount === "number" && Number.isFinite(action.amount)
        ? Math.round(action.amount)
        : 0;
    if (amount < table.settings.minBet) {
      return { accepted: false, reason: "Buy-in amount must be at least minBet." };
    }
    runStoreCall(() => store.buyInTableChips(table.id, amount));
    return { accepted: true };
  }

  if (actionName === "ready_next") {
    runStoreCall(() => store.dealerPlay(table.id));
    return { accepted: true };
  }

  if (
    actionName === "hit" ||
    actionName === "stand" ||
    actionName === "double_down" ||
    actionName === "split" ||
    actionName === "buy_insurance"
  ) {
    if (table.status !== "playing") {
      return { accepted: false, reason: "Table is not currently in the playing phase." };
    }
    const seatIdx =
      explicitSeatIndex !== undefined ? explicitSeatIndex : table.currentTurnIndex;
    const seat = seatIdx >= 0 ? table.seats[seatIdx] : null;
    if (!seat || seat.userId !== playerId || seatIdx !== table.currentTurnIndex) {
      return { accepted: false, reason: "It is not currently this player's turn." };
    }
    if (actionName === "hit") {
      runStoreCall(() => store.hit(table.id, seatIdx));
    } else if (actionName === "stand") {
      runStoreCall(() => store.stand(table.id, seatIdx));
    } else if (actionName === "double_down") {
      runStoreCall(() => store.doubleDown(table.id, seatIdx));
    } else if (actionName === "split") {
      runStoreCall(() => store.split(table.id, seatIdx));
    } else {
      runStoreCall(() => store.buyInsurance(table.id, seatIdx));
    }
    return { accepted: true };
  }

  return { accepted: false, reason: `Unsupported action '${actionName}'.` };
}

export function initRandseedAgentBridge(): AgentGameBridge | null {
  if (typeof window === "undefined") return null;
  if (agentBridgeInstance && agentBridgeStarted) return agentBridgeInstance;

  let gameId: string | undefined;
  try {
    gameId = getRandseedGameId();
  } catch {
    gameId = undefined;
  }
  const shellOrigin = resolveRandseedShellOrigin() || undefined;
  if (!gameId || !shellOrigin) return null;

  try {
    const adapter: AgentGameAdapter = {
      capabilities: ROYAL_BLACKJACK_AGENT_CAPABILITIES,
      observe: () => buildRoyalBlackjackAgentObservation(),
      applyAction: (action) => applyRoyalBlackjackAgentAction(action),
      onError: (err) => {
        console.warn("[RandSeed AgentGameBridge]", err);
      },
    };
    const bridge = new AgentGameBridge(gameId, shellOrigin, adapter);
    bridge.start();
    agentBridgeInstance = bridge;
    agentBridgeStarted = true;
    return bridge;
  } catch (err) {
    console.warn("[RandSeed AgentGameBridge] Initialization skipped:", err);
    agentBridgeInstance = null;
    agentBridgeStarted = false;
    return null;
  }
}

export function stopRandseedAgentBridge(): void {
  if (agentBridgeInstance) {
    try {
      agentBridgeInstance.stop();
    } catch {
      // Ignore cleanup errors
    }
  }
  agentBridgeInstance = null;
  agentBridgeStarted = false;
}

export function invalidateRandseedAgentObservation(): void {
  try {
    agentBridgeInstance?.invalidateObservation();
  } catch {
    // Ignore
  }
}

export function revokeRandseedAgentControl(): void {
  try {
    agentBridgeInstance?.revokeControl();
  } catch {
    // Ignore
  }
}

export function recordHumanBlackjackAction(action: Record<string, JsonValue>): void {
  if (!agentBridgeInstance || isApplyingFromAgentBridge) return;
  try {
    isApplyingFromAgentBridge = true;
    agentBridgeInstance.invalidateObservation();
    const bridgeAny = agentBridgeInstance as unknown as {
      sessionId?: string | null;
      mode?: string;
    };
    if (bridgeAny.sessionId && bridgeAny.mode !== "follow") {
      agentBridgeInstance.revokeControl();
    } else if (bridgeAny.sessionId && bridgeAny.mode === "follow") {
      const prevAdapterApply = (
        agentBridgeInstance as unknown as { adapter?: AgentGameAdapter }
      ).adapter;
      if (prevAdapterApply) {
        const originalApply = prevAdapterApply.applyAction;
        prevAdapterApply.applyAction = () => ({ accepted: true });
        try {
          agentBridgeInstance.performHumanAction(action);
        } finally {
          prevAdapterApply.applyAction = originalApply;
        }
      }
    }
  } catch {
    // Human play must never be blocked by recording errors
  } finally {
    isApplyingFromAgentBridge = false;
  }
}
