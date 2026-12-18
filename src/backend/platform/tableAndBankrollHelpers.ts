import {
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  deterministicTimestampMs,
} from "./constantsAndTime";
import type {
  OnlineSubTableState,
  PrivateSessionSettlement,
  RoomSeatState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";
import {
  isPrivateBankrollRegularTable,
  persistRoomWalletsToDurableStore,
} from "./platformWalletLedger";

export { isPrivateBankrollRegularTable };

export function syncPlayerRegularBalanceAcrossTables(
  state: RoyalBlackjackRoomState,
  playerId: string,
  newBalance: number
): void {
  const clamped = Math.max(0, Math.round(newBalance * 100) / 100);
  state.walletCoins[playerId] = clamped;
  if (state.mode === "regular") {
    state.balances[playerId] = clamped;
  }
  if (state.customTables) {
    for (const ct of Object.values(state.customTables)) {
      if (ct.mode === "regular" && !isPrivateBankrollRegularTable(ct)) {
        const hasJoinedTable =
          ct.houseId === playerId ||
          Object.prototype.hasOwnProperty.call(ct.balances, playerId) ||
          ct.seats.some((s) => s.playerId === playerId);
        if (hasJoinedTable) {
          ct.balances[playerId] = clamped;
        }
      }
    }
  }
}

export function recordPrivateSettlement(
  state: RoyalBlackjackRoomState,
  playerId: string,
  settlement: PrivateSessionSettlement,
  broadcasts?: unknown[]
): void {
  if (!state.recentPrivateSettlements) {
    state.recentPrivateSettlements = {};
  }
  const existing = state.recentPrivateSettlements[playerId] || [];
  const next = [settlement, ...existing].slice(0, 10);
  state.recentPrivateSettlements[playerId] = next;
  if (broadcasts) {
    broadcasts.push({
      type: "table:session_settled",
      playerId,
      settlement,
    });
  }
}

export function settleAndCashOutPrivatePlayer(
  state: RoyalBlackjackRoomState,
  target: OnlineSubTableState,
  playerId: string,
  broadcasts?: unknown[],
  reason: PrivateSessionSettlement["reason"] = "leave_table",
  forceEvenIfSeated = false
): PrivateSessionSettlement | null {
  if (!isPrivateBankrollRegularTable(target)) return null;
  if (!forceEvenIfSeated && target.seats.some((s) => s.playerId === playerId)) {
    return null;
  }
  const hasBalanceEntry = Object.prototype.hasOwnProperty.call(target.balances, playerId);
  const remainingChips = Math.max(0, Math.round((target.balances[playerId] || 0) * 100) / 100);
  const totalBuyIn = Math.max(
    0,
    Math.round((target.buyInsByPlayer?.[playerId] || 0) * 100) / 100
  );
  if (!hasBalanceEntry && remainingChips === 0 && totalBuyIn === 0) {
    return null;
  }

  delete target.balances[playerId];
  if (target.buyInsByPlayer) {
    delete target.buyInsByPlayer[playerId];
  }

  if (remainingChips > 0) {
    const nextWallet = (state.walletCoins[playerId] ?? 0) + remainingChips;
    syncPlayerRegularBalanceAcrossTables(state, playerId, nextWallet);
  }

  const net = Math.round((remainingChips - totalBuyIn) * 100) / 100;
  const settlement: PrivateSessionSettlement = {
    id: `ps_${target.id}_${playerId}_${state.matchSeq}_${Math.round(state.elapsedSeconds * 1000)}`,
    tableId: target.id,
    tableName: target.name,
    role: "player",
    buyIn: totalBuyIn,
    cashOut: remainingChips,
    net,
    reason,
    timestamp: deterministicTimestampMs(state),
  };
  recordPrivateSettlement(state, playerId, settlement, broadcasts);
  persistRoomWalletsToDurableStore(state, [playerId]);
  return settlement;
}

export function settleAndClosePrivateRegularTable(
  state: RoyalBlackjackRoomState,
  ct: OnlineSubTableState,
  broadcasts?: unknown[],
  reason: PrivateSessionSettlement["reason"] = "table_closed"
): void {
  const affectedPlayers = new Set<string>();
  if (ct.houseId && ct.houseId !== "system") {
    affectedPlayers.add(ct.houseId);
  }

  if (ct.phase === "betting") {
    for (const seat of ct.seats) {
      if (seat.playerId && seat.hand && seat.hand.bet > 0) {
        const refund =
          seat.hand.bet +
          (seat.hand.sideBets?.pair || 0) +
          (seat.hand.sideBets?.twentyOnePlusThree || 0);
        ct.balances[seat.playerId] = (ct.balances[seat.playerId] || 0) + refund;
        ct.liquidity = Math.max(0, ct.liquidity - refund);
      }
    }
  }

  ct.seats = ct.seats.map((s) => ({
    ...s,
    playerId: null,
    hand: null,
    isReady: false,
  }));

  const participantIds = Array.from(
    new Set<string>([
      ...Object.keys(ct.balances || {}),
      ...Object.keys(ct.buyInsByPlayer || {}),
    ])
  );
  for (const pid of participantIds) {
    affectedPlayers.add(pid);
    settleAndCashOutPrivatePlayer(state, ct, pid, broadcasts, reason, true);
  }

  if (ct.houseId && ct.houseId !== "system") {
    const staked = Math.max(0, Math.round((ct.stakedFromWallet || 0) * 100) / 100);
    const unbackedBase = Math.max(0, ct.initialLiquidity - staked);
    const redeemable = Math.max(0, Math.round((ct.liquidity - unbackedBase) * 100) / 100);
    ct.liquidity = 0;
    ct.stakedFromWallet = 0;
    if (redeemable > 0) {
      syncPlayerRegularBalanceAcrossTables(
        state,
        ct.houseId,
        (state.walletCoins[ct.houseId] || 0) + redeemable
      );
    }
    if (staked > 0 || redeemable > 0) {
      const hostSettlement: PrivateSessionSettlement = {
        id: `hs_${ct.id}_${ct.houseId}_${state.matchSeq}_${Math.round(state.elapsedSeconds * 1000)}`,
        tableId: ct.id,
        tableName: ct.name,
        role: "host",
        buyIn: staked,
        cashOut: redeemable,
        net: Math.round((redeemable - staked) * 100) / 100,
        reason,
        timestamp: deterministicTimestampMs(state),
      };
      recordPrivateSettlement(state, ct.houseId, hostSettlement, broadcasts);
    }
  }

  ct.balances = {};
  ct.buyInsByPlayer = {};
  ct.deck = [];
  ct.roundHistory = [];
  ct.status = "closed";
  if (affectedPlayers.size > 0) {
    persistRoomWalletsToDurableStore(state, Array.from(affectedPlayers));
  }
}

export function mapSeatIndexBeforePreparingSettledTable(
  target: TableExecutionTarget,
  rawIdx: number
): number {
  const idx = Math.trunc(Number(rawIdx));
  if (!Number.isSafeInteger(idx) || idx < 0) return -1;
  if (target.phase !== "settled" || !target.seats.some((s) => s.isSplitHand)) {
    return idx;
  }
  const seatObj = target.seats[idx];
  if (!seatObj) return idx;
  if (!seatObj.isSplitHand) {
    return target.seats.slice(0, idx).filter((s) => !s.isSplitHand).length;
  }
  for (let i = idx - 1; i >= 0; i--) {
    const prev = target.seats[i];
    if (prev && !prev.isSplitHand && prev.playerId === seatObj.playerId) {
      return target.seats.slice(0, i).filter((s) => !s.isSplitHand).length;
    }
  }
  return -1;
}

export function prepareNextBettingPhaseIfSettled(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget
): void {
  if (target.phase !== "settled") return;
  target.phase = "betting";
  target.dealerHand = null;
  target.currentTurnSeatIndex = -1;
  target.phaseStartElapsedSec = rootState.elapsedSeconds;
  target.turnDeadlineMs = null;
  target.seats = target.seats
    .filter((s) => !s.isSplitHand)
    .map((seat, idx) => {
      const nextSeat: RoomSeatState = {
        ...seat,
        seatIndex: idx,
        isReady: false,
        hand: null,
      };
      if (nextSeat.playerId) {
        nextSeat.seatedAtElapsedSec = rootState.elapsedSeconds;
      } else {
        delete nextSeat.seatedAtElapsedSec;
        delete nextSeat.betDeadlineMs;
      }
      delete nextSeat.isSplitHand;
      delete nextSeat.originalSeatIndex;
      delete nextSeat.lastAction;
      return nextSeat;
    });
  target.turnOrder = target.seats.map((_, i) => target.seats.length - 1 - i);
}

export function countActiveCustomTables(
  state: RoyalBlackjackRoomState,
  hostPlayerId?: string
): number {
  let count = 0;
  for (const ct of Object.values(state.customTables || {})) {
    if (!ct || ct.houseId === "system" || ct.status === "closed") continue;
    if (hostPlayerId && ct.houseId !== hostPlayerId) continue;
    count++;
  }
  return count;
}

export function extendActiveTurnGraceForPlayer(
  state: RoyalBlackjackRoomState,
  playerId: string
): void {
  const lagGraceSec = Math.max(
    1,
    typeof state.lagGraceSec === "number"
      ? state.lagGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC
  );
  const elapsed = state.elapsedSeconds || 0;
  const targets: TableExecutionTarget[] = [
    state,
    ...Object.values(state.customTables || {}).filter((ct) => ct && ct.status !== "closed"),
  ];
  for (const target of targets) {
    if (target.phase === "betting") {
      for (const seat of target.seats) {
        if (seat.playerId === playerId && !seat.isReady) {
          seat.seatedAtElapsedSec = elapsed;
        }
      }
      continue;
    }
    if (target.phase !== "playing" || target.currentTurnSeatIndex < 0) continue;
    const activeSeat = target.seats[target.currentTurnSeatIndex];
    if (activeSeat?.playerId === playerId && activeSeat.hand?.status === "playing") {
      const actionLimitSec = Math.max(1, target.actionTimeLimitSec || 20);
      const grantedGraceSec = Math.min(actionLimitSec, lagGraceSec);
      const minStartForGrace = Math.max(0, elapsed - (actionLimitSec - grantedGraceSec));
      if (target.phaseStartElapsedSec < minStartForGrace) {
        target.phaseStartElapsedSec = minStartForGrace;
      }
      if (
        typeof state.lastServerTimeMs === "number" &&
        typeof target.turnDeadlineMs === "number"
      ) {
        const minDeadline = state.lastServerTimeMs + grantedGraceSec * 1000;
        if (target.turnDeadlineMs < minDeadline) {
          target.turnDeadlineMs = minDeadline;
        }
      }
    }
  }
}
