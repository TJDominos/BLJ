import type { GameResultDefinition, GameResultEvent } from "@randseed/server-sdk";
import type { TournamentRecord } from "../../types/blackjack";
import { ROYAL_BLACKJACK_RULES_VERSION } from "../platformContract";
import { deterministicTimestampMs } from "./constantsAndTime";
import { getTargetTableId, isSubTable } from "./deckAndScoring";
import { syncPlayerRegularBalanceAcrossTables } from "./tableAndBankrollHelpers";
import { recordTournamentFinishToPlayerCareer } from "./platformCareerHistoryLedger";
import type { RoyalBlackjackRoomState, TableExecutionTarget } from "./types";

export function evaluateAndSettleTournamentElimination(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget
): void {
  if (target.mode !== "tournament" || !target.tournament) return;
  const t = target.tournament;

  if (
    t.isScheduledEscalation &&
    target.roundsPlayed % Math.max(1, t.escalationRounds || 5) === 0
  ) {
    target.minBet *= 2;
    t.minBetChips = (t.minBetChips || 50) * 2;
  }

  for (const seat of target.seats) {
    if (seat.playerId && (target.balances[seat.playerId] || 0) <= 0) {
      seat.playerId = null;
      seat.hand = null;
      seat.isReady = false;
      delete seat.isAgentSeat;
      delete seat.seatedAtElapsedSec;
    }
  }

  const activeSurvivors = Array.from(
    new Set(
      target.seats
        .filter((s) => s.playerId !== null && (target.balances[s.playerId!] || 0) > 0)
        .map((s) => s.playerId as string)
    )
  );

  const targetSurvivors = Math.max(1, t.targetSurvivors || 1);
  const hitSurvivorCap = Boolean(t.isSurvivorCap && activeSurvivors.length <= targetSurvivors);
  const hitRoundCap = Boolean(t.isHardCapRounds && target.roundsPlayed >= (t.maxRounds || 20));

  if (!hitSurvivorCap && !hitRoundCap && activeSurvivors.length > 0) {
    return;
  }

  const grossPool = target.prizePoolCoins;
  const hostFeePct = Math.max(0, t.hostFeePct ?? 3);
  const platformFeePct = Math.max(0, t.platformFeePct ?? 2);
  const feePct = hostFeePct + platformFeePct;
  const netPrizePool = Math.max(0, Math.round(grossPool * (1 - feePct / 100)));
  const hostReward = Math.max(0, Math.round((grossPool * hostFeePct) / 100));

  if (isSubTable(target) && target.houseId !== "system" && hostReward > 0) {
    const nextHostCoins = (rootState.walletCoins[target.houseId] || 0) + hostReward;
    syncPlayerRegularBalanceAcrossTables(rootState, target.houseId, nextHostCoins);
  }

  const ranked = [...activeSurvivors].sort(
    (a, b) => (target.balances[b] || 0) - (target.balances[a] || 0)
  );
  const winners: { userId: string; name: string; chips: number; prizeCoins: number }[] = [];

  if (ranked.length > 0 && netPrizePool > 0) {
    if (t.prizeDistribution === "splitByChips" || !t.isSurvivorCap) {
      const totalChips = ranked.reduce(
        (sum, id) => sum + Math.max(1, target.balances[id] || 1),
        0
      );
      for (const uid of ranked) {
        const prizeCoins = Math.round(
          (netPrizePool * Math.max(1, target.balances[uid] || 1)) / totalChips
        );
        const nextWinnerCoins = (rootState.walletCoins[uid] || 0) + prizeCoins;
        syncPlayerRegularBalanceAcrossTables(rootState, uid, nextWinnerCoins);
        winners.push({
          userId: uid,
          name: rootState.playerNames?.[uid] || uid,
          chips: target.balances[uid] || 0,
          prizeCoins,
        });
      }
    } else {
      const topWinners = ranked.slice(0, Math.min(ranked.length, targetSurvivors));
      const paytableMap: Record<number, number[]> = {
        1: [1.0],
        2: [0.7, 0.3],
        3: [0.5, 0.3, 0.2],
        4: [0.4, 0.3, 0.2, 0.1],
        5: [0.35, 0.25, 0.2, 0.15, 0.05],
      };
      const weights = paytableMap[topWinners.length] || paytableMap[5];
      const weightSum = weights.slice(0, topWinners.length).reduce((a, b) => a + b, 0) || 1;
      topWinners.forEach((uid, idx) => {
        const prizeCoins = Math.round((netPrizePool * (weights[idx] || 0)) / weightSum);
        const nextWinnerCoins = (rootState.walletCoins[uid] || 0) + prizeCoins;
        syncPlayerRegularBalanceAcrossTables(rootState, uid, nextWinnerCoins);
        winners.push({
          userId: uid,
          name: rootState.playerNames?.[uid] || uid,
          chips: target.balances[uid] || 0,
          prizeCoins,
        });
      });
    }
  }

  const tournamentRecord: TournamentRecord = {
    id: `T-${String(target.tournamentHistory.length + 1).padStart(4, "0")}`,
    timestamp: deterministicTimestampMs(rootState, 1),
    rounds: target.roundsPlayed,
    seatsFilled: Math.max(winners.length, activeSurvivors.length),
    maxSeats: target.seats.length,
    ticketPrice: t.ticketPrice || 100,
    prizePool: netPrizePool,
    reason: hitSurvivorCap
      ? "Survivor Cap Reached"
      : hitRoundCap
      ? "Round Cap Reached"
      : "Knockout Finish",
    winners,
  };
  target.tournamentHistory.unshift(tournamentRecord);

  const participantSet = new Set<string>([
    ...(target.tournamentParticipants || []),
    ...Object.keys(target.balances || {}),
    ...winners.map((w) => w.userId),
  ]);
  if (!Array.isArray(rootState.matchTournamentResults)) {
    rootState.matchTournamentResults = [];
  }
  const archivedTournamentPayload = {
    tableId: getTargetTableId(target),
    tableName: isSubTable(target) ? target.name : "Table #1",
    record: tournamentRecord,
    participantIds: Array.from(participantSet),
  };
  rootState.matchTournamentResults = [
    ...rootState.matchTournamentResults,
    archivedTournamentPayload,
  ].slice(-20);
  recordTournamentFinishToPlayerCareer(rootState, archivedTournamentPayload);

  target.tournamentParticipants = [];
  target.prizePoolCoins = 0;
  target.roundsPlayed = 0;
  target.balances = {};
  target.seats = target.seats.map((s) => ({
    ...s,
    playerId: null,
    hand: null,
    isReady: false,
  }));
}

export const ROYAL_BLACKJACK_RESULT_DEFINITION: GameResultDefinition = {
  version: "1.1.0",
  unitTypes: ["hand"],
  metrics: [
    { id: "hands_played", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "hands_won", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "hands_lost", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "hands_pushed", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "blackjack_count", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "double_count", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "split_count", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_hands", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_wins", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_net", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "sum" },
    { id: "side_bet_gross_win", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "sum" },
    { id: "pair_wins", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "plus3_wins", scope: "participant", unit: "count", unitTypes: ["hand"], aggregation: "sum" },
    { id: "best_single_win", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "max" },
    { id: "net_coins_delta", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "sum" },
    { id: "ending_balance", scope: "participant", unit: "coins", unitTypes: ["hand"], aggregation: "max" },
  ],
};

export function buildResultUnitEventsFromSettlement(
  target: TableExecutionTarget,
  matchId: string
): GameResultEvent[] {
  const unit = target.lastSettlementUnit;
  if (!unit || !Array.isArray(unit.participants) || unit.participants.length === 0) {
    return [];
  }
  return [
    {
      schemaVersion: 1,
      eventId: `evt_${unit.settlementUnitId}`,
      matchId,
      unitId: unit.settlementUnitId,
      unitType: "hand",
      rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
      definitionVersion: ROYAL_BLACKJACK_RESULT_DEFINITION.version,
      occurredAt: Math.max(0, unit.timestampMs || 0),
      participants: unit.participants.map((p) => ({
        playerId: p.playerId,
        outcome: p.outcome === "win" || p.outcome === "loss" || p.outcome === "push" ? p.outcome : "push",
        metrics: {
          hands_played: Number(p.metrics.hands_played) || 0,
          hands_won: Number(p.metrics.hands_won) || 0,
          hands_lost: Number(p.metrics.hands_lost) || 0,
          hands_pushed: Number(p.metrics.hands_pushed) || 0,
          blackjack_count: Number(p.metrics.blackjack_count) || 0,
          double_count: Number(p.metrics.double_count) || 0,
          split_count: Number(p.metrics.split_count) || 0,
          side_bet_hands: Number(p.metrics.side_bet_hands) || 0,
          side_bet_wins: Number(p.metrics.side_bet_wins) || 0,
          side_bet_net: Number(p.metrics.side_bet_net) || 0,
          side_bet_gross_win: Number(p.metrics.side_bet_gross_win) || 0,
          pair_wins: Number(p.metrics.pair_wins) || 0,
          plus3_wins: Number(p.metrics.plus3_wins) || 0,
          best_single_win: Number(p.metrics.best_single_win) || 0,
          net_coins_delta: Number(p.metrics.net_coins_delta) || 0,
          ending_balance: Number(p.metrics.ending_balance) || 0,
        },
      })),
    },
  ];
}
