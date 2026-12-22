import { isSubTable } from "./deckAndScoring";
import type { RoyalBlackjackRoomState, TableExecutionTarget } from "./types";

export function isPrivateBankrollRegularTable(target: TableExecutionTarget): boolean {
  return (
    isSubTable(target) &&
    target.mode === "regular" &&
    target.houseId !== "system" &&
    Boolean(target.hasTableCode || target.tableCode)
  );
}

export function isInHandWagerLockedPhase(phase: string | undefined): boolean {
  return phase === "betting" || phase === "playing" || phase === "dealer_turn";
}

export function sumActiveSeatWagersForPlayer(
  seats: RoyalBlackjackRoomState["seats"] | undefined,
  playerId: string
): number {
  if (!Array.isArray(seats)) return 0;
  let total = 0;
  for (const s of seats) {
    if (s && s.playerId === playerId && s.hand) {
      total +=
        (Number(s.hand.bet) || 0) +
        (Number(s.hand.sideBets?.pair) || 0) +
        (Number(s.hand.sideBets?.twentyOnePlusThree) || 0) +
        (Number(s.hand.insuranceBet) || 0);
    }
  }
  return total;
}

export function sumAllActiveSeatWagers(
  seats: RoyalBlackjackRoomState["seats"] | undefined
): number {
  if (!Array.isArray(seats)) return 0;
  let total = 0;
  for (const s of seats) {
    if (s && s.playerId && s.hand) {
      total +=
        (Number(s.hand.bet) || 0) +
        (Number(s.hand.sideBets?.pair) || 0) +
        (Number(s.hand.sideBets?.twentyOnePlusThree) || 0) +
        (Number(s.hand.insuranceBet) || 0);
    }
  }
  return total;
}

/**
 * Computes locked chips/wagers/liquidity belonging to `playerId` inside this room
 * (excluding liquid `state.walletCoins[playerId]`).
 * Unsettled table wagers are subtracted from custom-table liquidity so mid-hand bets
 * are never double-counted into both player locked wagers and host equity.
 */
export function computePlayerLockedCoinsInRoom(
  state: RoyalBlackjackRoomState,
  playerId: string
): number {
  let locked = 0;
  if (state.mode === "regular" && isInHandWagerLockedPhase(state.phase)) {
    locked += sumActiveSeatWagersForPlayer(state.seats, playerId);
  }

  if (state.customTables && typeof state.customTables === "object") {
    for (const ct of Object.values(state.customTables)) {
      if (!ct || ct.status === "closed") continue;
      if (isPrivateBankrollRegularTable(ct)) {
        const stack = Number(ct.balances?.[playerId]) || 0;
        if (stack > 0) locked += stack;
      }
      if (ct.mode === "regular" && isInHandWagerLockedPhase(ct.phase)) {
        locked += sumActiveSeatWagersForPlayer(ct.seats, playerId);
      }
      if (ct.houseId === playerId && ct.liquidity > 0) {
        const unsettledTableWagers =
          ct.mode === "regular" && isInHandWagerLockedPhase(ct.phase)
            ? sumAllActiveSeatWagers(ct.seats)
            : 0;
        const settledLiquidity = Math.max(0, ct.liquidity - unsettledTableWagers);
        const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
        locked += Math.max(0, settledLiquidity - unbackedBase);
      }
      if (
        ct.mode === "tournament" &&
        ct.roundsPlayed === 0 &&
        ct.prizePoolCoins > 0 &&
        ct.balances &&
        typeof ct.balances[playerId] === "number"
      ) {
        locked += Number(ct.tournament?.ticketPrice) || 0;
      }
    }
  }

  return Math.max(0, Math.round(locked));
}

export function hasActiveRoomFinancialStake(
  state: RoyalBlackjackRoomState,
  playerId: string
): boolean {
  return computePlayerLockedCoinsInRoom(state, playerId) > 0;
}

export function computePlayerTotalAccountCoinsInRoom(
  state: RoyalBlackjackRoomState,
  playerId: string
): number {
  const liquid =
    typeof state.walletCoins?.[playerId] === "number"
      ? state.walletCoins[playerId]
      : typeof state.balances?.[playerId] === "number"
      ? state.balances[playerId]
      : 0;

  const locked = computePlayerLockedCoinsInRoom(state, playerId);
  return Math.max(0, Math.round(liquid + locked));
}

/**
 * Collects only players who should be evaluated during routine `persistRoomWalletsToDurableStore(state)`:
 * active roster players, players with locked in-room stakes/seats, newly created players,
 * or players whose total in-room coins actually diverged from this room's persisted baseline.
 * Prevents stale offline entries in `state.walletCoins` from fighting with other rooms or cloud state.
 */
export function collectRoomWalletPersistenceCandidates(
  state: RoyalBlackjackRoomState,
  onlyPlayerIds?: string[]
): string[] {
  if (onlyPlayerIds && onlyPlayerIds.length > 0) {
    return Array.from(new Set(onlyPlayerIds));
  }

  const candidates = new Set<string>(state.players || []);
  for (const s of state.seats || []) {
    if (s?.playerId && !s.playerId.startsWith("bot_")) candidates.add(s.playerId);
  }
  if (state.customTables && typeof state.customTables === "object") {
    for (const ct of Object.values(state.customTables)) {
      if (!ct || ct.status === "closed") continue;
      if (ct.houseId && ct.houseId !== "system") candidates.add(ct.houseId);
      for (const s of ct.seats || []) {
        if (s?.playerId && !s.playerId.startsWith("bot_")) candidates.add(s.playerId);
      }
      if (isPrivateBankrollRegularTable(ct) && ct.balances) {
        for (const [pid, bal] of Object.entries(ct.balances)) {
          if (pid && !pid.startsWith("bot_") && Number(bal) > 0) candidates.add(pid);
        }
      }
    }
  }
  for (const [pid, isNew] of Object.entries(state.walletNewlyCreatedByPlayer || {})) {
    if (isNew && pid && !pid.startsWith("bot_")) candidates.add(pid);
  }
  const baselines = state.lastPersistedWalletCoinsByPlayer;
  if (baselines && typeof baselines === "object") {
    for (const [pid, baselineVal] of Object.entries(baselines)) {
      if (!pid || pid.startsWith("bot_") || typeof baselineVal !== "number") continue;
      if (typeof state.walletCoins?.[pid] !== "number") continue;
      if (computePlayerTotalAccountCoinsInRoom(state, pid) !== baselineVal) {
        candidates.add(pid);
      }
    }
  }
  return Array.from(candidates);
}

export interface StandingStatDeltas {
  deltaHandsPlayed: number;
  deltaHandsWon: number;
  deltaBlackjacks: number;
  deltaNetProfit: number;
}

export function computeStandingStatDeltasForPlayer(
  state: RoyalBlackjackRoomState,
  pid: string,
  settledRounds: readonly RoyalBlackjackRoomState["matchSettledRounds"][number][],
  countedRounds: Set<string>,
  countedTournamentsByPlayer: Map<string, Set<string>>
): StandingStatDeltas {
  let deltaHandsPlayed = 0;
  let deltaHandsWon = 0;
  let deltaBlackjacks = 0;
  let deltaNetProfit = 0;

  for (const r of settledRounds) {
    if (!r?.roundId || countedRounds.has(r.roundId)) continue;
    let participated = false;
    for (const sr of r.seatResults || []) {
      if (sr.userId !== pid) continue;
      participated = true;
      deltaHandsPlayed += 1;
      const act = String(sr.action || "").toLowerCase();
      if (act.includes("won") || act.includes("blackjack") || (sr.net || 0) > 0) deltaHandsWon += 1;
      if (act.includes("blackjack")) deltaBlackjacks += 1;
      if (r.tableMode !== "tournament") {
        const net = Number(sr.net);
        deltaNetProfit += Number.isFinite(net) ? Math.round(net) : 0;
      }
    }
    if (participated) countedRounds.add(r.roundId);
  }

  if (Array.isArray(state.matchTournamentResults) && state.matchTournamentResults.length > 0) {
    let countedTournaments = countedTournamentsByPlayer.get(pid);
    if (!countedTournaments) {
      countedTournaments = new Set<string>();
      countedTournamentsByPlayer.set(pid, countedTournaments);
    }
    for (const tr of state.matchTournamentResults) {
      const rec = tr?.record;
      if (!rec) continue;
      const tKey = `${tr.tableId}:${rec.id}:${rec.timestamp}`;
      if (countedTournaments.has(tKey)) continue;
      const winners = Array.isArray(rec.winners) ? rec.winners : [];
      const participated =
        (Array.isArray(tr.participantIds) && tr.participantIds.includes(pid)) ||
        winners.some((w) => w?.userId === pid);
      if (!participated) continue;
      countedTournaments.add(tKey);
      const rawTicket = Number(rec.ticketPrice);
      const ticketPrice = Number.isFinite(rawTicket) ? Math.max(0, Math.round(rawTicket)) : 0;
      const winnerEntry = winners.find((w) => w?.userId === pid);
      const rawPrize = winnerEntry ? Number(winnerEntry.prizeCoins) : 0;
      const prizeCoins = Number.isFinite(rawPrize) ? Math.max(0, Math.round(rawPrize)) : 0;
      deltaNetProfit += Math.round(prizeCoins - ticketPrice);
    }
  }

  return { deltaHandsPlayed, deltaHandsWon, deltaBlackjacks, deltaNetProfit };
}

