import type { GameDataSchema } from "@randseed/server-sdk";
import { cleanPositiveInt, cleanSignedInt } from "./platformLedgerStore";
import type {
  PlayerCareerAggregates,
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerStandingSummary,
} from "./playerCareerTypes";

export const PLAYER_CAREER_HISTORY_COLLECTION = "playerCareerHistory";
export const MAX_STORED_CAREER_RECENT_ROUNDS = 30;
const MAX_RECENT_ROUNDS_JSON_BYTES = 24 * 1024;

export const PLAYER_CAREER_HISTORY_SCHEMA: GameDataSchema = {
  version: 1,
  fields: {
    regularRounds: "number",
    regularWins: "number",
    regularNet: "number",
    regularBlackjacks: "number",
    regularDoubles: "number",
    regularSplits: "number",
    regularSideBetHands: "number",
    regularSideBetWins: "number",
    regularSideBetNet: "number",
    regularSideBetGrossWin: "number",
    regularPairWins: "number",
    regularPlus3Wins: "number",
    bestSingleWin: "number",
    tournamentRounds: "number",
    tournamentWins: "number",
    tournamentNet: "number",
    tournamentBlackjacks: "number",
    tournamentSideBetHands: "number",
    tournamentSideBetWins: "number",
    tournamentSideBetNet: "number",
    tournamentSideBetGrossWin: "number",
    tournamentPairWins: "number",
    tournamentPlus3Wins: "number",
    tournamentsEntered: "number",
    tournamentsWon: "number",
    tournamentPrizeCoinsWon: "number",
    firstRecordedRoundTs: "number",
    recentRoundsJson: "string",
    updatedAtMs: "number",
  },
  indexes: ["updatedAtMs"],
};

export interface DurablePlayerCareerDoc {
  [key: string]: string | number;
  regularRounds: number;
  regularWins: number;
  regularNet: number;
  regularBlackjacks: number;
  regularDoubles: number;
  regularSplits: number;
  regularSideBetHands: number;
  regularSideBetWins: number;
  regularSideBetNet: number;
  regularSideBetGrossWin: number;
  regularPairWins: number;
  regularPlus3Wins: number;
  bestSingleWin: number;
  tournamentRounds: number;
  tournamentWins: number;
  tournamentNet: number;
  tournamentBlackjacks: number;
  tournamentSideBetHands: number;
  tournamentSideBetWins: number;
  tournamentSideBetNet: number;
  tournamentSideBetGrossWin: number;
  tournamentPairWins: number;
  tournamentPlus3Wins: number;
  tournamentsEntered: number;
  tournamentsWon: number;
  tournamentPrizeCoinsWon: number;
  firstRecordedRoundTs: number;
  recentRoundsJson: string;
  updatedAtMs: number;
}

export function createEmptyPlayerCareerAggregates(): PlayerCareerAggregates {
  return {
    regularRounds: 0,
    regularWins: 0,
    regularNet: 0,
    regularBlackjacks: 0,
    regularDoubles: 0,
    regularSplits: 0,
    regularSideBetHands: 0,
    regularSideBetWins: 0,
    regularSideBetNet: 0,
    regularSideBetGrossWin: 0,
    regularPairWins: 0,
    regularPlus3Wins: 0,
    bestSingleWin: 0,
    tournamentRounds: 0,
    tournamentWins: 0,
    tournamentNet: 0,
    tournamentBlackjacks: 0,
    tournamentSideBetHands: 0,
    tournamentSideBetWins: 0,
    tournamentSideBetNet: 0,
    tournamentSideBetGrossWin: 0,
    tournamentPairWins: 0,
    tournamentPlus3Wins: 0,
    tournamentsEntered: 0,
    tournamentsWon: 0,
    tournamentPrizeCoinsWon: 0,
  };
}

export function addCareerAggregates(
  base: PlayerCareerAggregates,
  delta: PlayerCareerAggregates
): PlayerCareerAggregates {
  return {
    regularRounds: cleanPositiveInt(base.regularRounds + delta.regularRounds),
    regularWins: cleanPositiveInt(base.regularWins + delta.regularWins),
    regularNet: cleanSignedInt(base.regularNet + delta.regularNet),
    regularBlackjacks: cleanPositiveInt(base.regularBlackjacks + delta.regularBlackjacks),
    regularDoubles: cleanPositiveInt(base.regularDoubles + delta.regularDoubles),
    regularSplits: cleanPositiveInt(base.regularSplits + delta.regularSplits),
    regularSideBetHands: cleanPositiveInt(base.regularSideBetHands + delta.regularSideBetHands),
    regularSideBetWins: cleanPositiveInt(base.regularSideBetWins + delta.regularSideBetWins),
    regularSideBetNet: cleanSignedInt(base.regularSideBetNet + delta.regularSideBetNet),
    regularSideBetGrossWin: cleanPositiveInt(base.regularSideBetGrossWin + delta.regularSideBetGrossWin),
    regularPairWins: cleanPositiveInt(base.regularPairWins + delta.regularPairWins),
    regularPlus3Wins: cleanPositiveInt(base.regularPlus3Wins + delta.regularPlus3Wins),
    bestSingleWin: Math.max(cleanSignedInt(base.bestSingleWin), cleanSignedInt(delta.bestSingleWin)),
    tournamentRounds: cleanPositiveInt(base.tournamentRounds + delta.tournamentRounds),
    tournamentWins: cleanPositiveInt(base.tournamentWins + delta.tournamentWins),
    tournamentNet: cleanSignedInt(base.tournamentNet + delta.tournamentNet),
    tournamentBlackjacks: cleanPositiveInt(base.tournamentBlackjacks + delta.tournamentBlackjacks),
    tournamentSideBetHands: cleanPositiveInt(base.tournamentSideBetHands + delta.tournamentSideBetHands),
    tournamentSideBetWins: cleanPositiveInt(base.tournamentSideBetWins + delta.tournamentSideBetWins),
    tournamentSideBetNet: cleanSignedInt(base.tournamentSideBetNet + delta.tournamentSideBetNet),
    tournamentSideBetGrossWin: cleanPositiveInt(
      base.tournamentSideBetGrossWin + delta.tournamentSideBetGrossWin
    ),
    tournamentPairWins: cleanPositiveInt(base.tournamentPairWins + delta.tournamentPairWins),
    tournamentPlus3Wins: cleanPositiveInt(base.tournamentPlus3Wins + delta.tournamentPlus3Wins),
    tournamentsEntered: cleanPositiveInt(base.tournamentsEntered + delta.tournamentsEntered),
    tournamentsWon: cleanPositiveInt(base.tournamentsWon + delta.tournamentsWon),
    tournamentPrizeCoinsWon: cleanSignedInt(
      base.tournamentPrizeCoinsWon + delta.tournamentPrizeCoinsWon
    ),
  };
}

export function mergeCareerRoundLists(
  ...lists: Array<readonly PlayerCareerRoundRecord[] | undefined>
): PlayerCareerRoundRecord[] {
  const byId = new Map<string, PlayerCareerRoundRecord>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const rec of list) {
      if (!rec || typeof rec.id !== "string" || !rec.id.trim()) continue;
      const id = rec.id.trim();
      const prev = byId.get(id);
      if (!prev || (rec.timestamp || 0) >= (prev.timestamp || 0)) {
        byId.set(id, {
          id,
          tableId: typeof rec.tableId === "string" && rec.tableId ? rec.tableId : "table_1",
          ...(typeof rec.tableName === "string" && rec.tableName ? { tableName: rec.tableName } : {}),
          tableMode: rec.tableMode === "tournament" ? "tournament" : "regular",
          ...(typeof rec.tableMinBet === "number" ? { tableMinBet: rec.tableMinBet } : {}),
          result:
            rec.result === "blackjack" ||
            rec.result === "win" ||
            rec.result === "lose" ||
            rec.result === "push"
              ? rec.result
              : "push",
          amountWon: cleanSignedInt(rec.amountWon),
          timestamp: cleanPositiveInt(rec.timestamp),
          ...(typeof rec.dealerScore === "number" ? { dealerScore: rec.dealerScore } : {}),
          seatResults: Array.isArray(rec.seatResults)
            ? rec.seatResults.map((sr) => ({
                seatIndex: Number(sr.seatIndex) || 0,
                ...(typeof sr.originalSeatIndex === "number"
                  ? { originalSeatIndex: sr.originalSeatIndex }
                  : {}),
                userId: String(sr.userId || ""),
                bet: cleanPositiveInt(sr.bet),
                sideBet: cleanPositiveInt(sr.sideBet),
                sideBetWin: cleanPositiveInt(sr.sideBetWin),
                pairBet: cleanPositiveInt(sr.pairBet),
                pairWin: cleanPositiveInt(sr.pairWin),
                plus3Bet: cleanPositiveInt(sr.plus3Bet),
                plus3Win: cleanPositiveInt(sr.plus3Win),
                insuranceBet: cleanPositiveInt(sr.insuranceBet),
                insuranceWin: cleanPositiveInt(sr.insuranceWin),
                ...(sr.isSplit ? { isSplit: true } : {}),
                ...(sr.isDouble ? { isDouble: true } : {}),
                win: cleanPositiveInt(sr.win),
                net: cleanSignedInt(sr.net),
                action: String(sr.action || ""),
                ...(typeof sr.score === "number" ? { score: sr.score } : {}),
              }))
            : [],
          currency: "Gcoin",
        });
      }
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
    .slice(0, MAX_STORED_CAREER_RECENT_ROUNDS);
}

export function serializeRecentRoundsBounded(rounds: PlayerCareerRoundRecord[]): string {
  const list = rounds.slice(0, MAX_STORED_CAREER_RECENT_ROUNDS);
  for (let count = list.length; count >= 0; count--) {
    const json = JSON.stringify(list.slice(0, count));
    if (Buffer.byteLength(json, "utf8") <= MAX_RECENT_ROUNDS_JSON_BYTES) {
      return json;
    }
  }
  return "[]";
}

export function parseRecentRoundsJson(raw: unknown): PlayerCareerRoundRecord[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergeCareerRoundLists(parsed as PlayerCareerRoundRecord[]);
  } catch {
    return [];
  }
}

export function docToCareerSnapshot(doc: DurablePlayerCareerDoc): PlayerCareerSnapshot {
  const recentRounds = parseRecentRoundsJson(doc.recentRoundsJson);
  const firstTs = cleanPositiveInt(doc.firstRecordedRoundTs);
  return {
    aggregates: {
      regularRounds: cleanPositiveInt(doc.regularRounds),
      regularWins: cleanPositiveInt(doc.regularWins),
      regularNet: cleanSignedInt(doc.regularNet),
      regularBlackjacks: cleanPositiveInt(doc.regularBlackjacks),
      regularDoubles: cleanPositiveInt(doc.regularDoubles),
      regularSplits: cleanPositiveInt(doc.regularSplits),
      regularSideBetHands: cleanPositiveInt(doc.regularSideBetHands),
      regularSideBetWins: cleanPositiveInt(doc.regularSideBetWins),
      regularSideBetNet: cleanSignedInt(doc.regularSideBetNet),
      regularSideBetGrossWin: cleanPositiveInt(doc.regularSideBetGrossWin),
      regularPairWins: cleanPositiveInt(doc.regularPairWins),
      regularPlus3Wins: cleanPositiveInt(doc.regularPlus3Wins),
      bestSingleWin: cleanSignedInt(doc.bestSingleWin),
      tournamentRounds: cleanPositiveInt(doc.tournamentRounds),
      tournamentWins: cleanPositiveInt(doc.tournamentWins),
      tournamentNet: cleanSignedInt(doc.tournamentNet),
      tournamentBlackjacks: cleanPositiveInt(doc.tournamentBlackjacks),
      tournamentSideBetHands: cleanPositiveInt(doc.tournamentSideBetHands),
      tournamentSideBetWins: cleanPositiveInt(doc.tournamentSideBetWins),
      tournamentSideBetNet: cleanSignedInt(doc.tournamentSideBetNet),
      tournamentSideBetGrossWin: cleanPositiveInt(doc.tournamentSideBetGrossWin),
      tournamentPairWins: cleanPositiveInt(doc.tournamentPairWins),
      tournamentPlus3Wins: cleanPositiveInt(doc.tournamentPlus3Wins),
      tournamentsEntered: cleanPositiveInt(doc.tournamentsEntered),
      tournamentsWon: cleanPositiveInt(doc.tournamentsWon),
      tournamentPrizeCoinsWon: cleanSignedInt(doc.tournamentPrizeCoinsWon),
    },
    recentRounds,
    ...(firstTs > 0 ? { firstRecordedRoundTs: firstTs } : {}),
    updatedAtMs: cleanPositiveInt(doc.updatedAtMs),
  };
}

export function careerSnapshotToDoc(snap: PlayerCareerSnapshot): DurablePlayerCareerDoc {
  const agg = snap.aggregates;
  return {
    regularRounds: cleanPositiveInt(agg.regularRounds),
    regularWins: cleanPositiveInt(agg.regularWins),
    regularNet: cleanSignedInt(agg.regularNet),
    regularBlackjacks: cleanPositiveInt(agg.regularBlackjacks),
    regularDoubles: cleanPositiveInt(agg.regularDoubles),
    regularSplits: cleanPositiveInt(agg.regularSplits),
    regularSideBetHands: cleanPositiveInt(agg.regularSideBetHands),
    regularSideBetWins: cleanPositiveInt(agg.regularSideBetWins),
    regularSideBetNet: cleanSignedInt(agg.regularSideBetNet),
    regularSideBetGrossWin: cleanPositiveInt(agg.regularSideBetGrossWin),
    regularPairWins: cleanPositiveInt(agg.regularPairWins),
    regularPlus3Wins: cleanPositiveInt(agg.regularPlus3Wins),
    bestSingleWin: cleanSignedInt(agg.bestSingleWin),
    tournamentRounds: cleanPositiveInt(agg.tournamentRounds),
    tournamentWins: cleanPositiveInt(agg.tournamentWins),
    tournamentNet: cleanSignedInt(agg.tournamentNet),
    tournamentBlackjacks: cleanPositiveInt(agg.tournamentBlackjacks),
    tournamentSideBetHands: cleanPositiveInt(agg.tournamentSideBetHands),
    tournamentSideBetWins: cleanPositiveInt(agg.tournamentSideBetWins),
    tournamentSideBetNet: cleanSignedInt(agg.tournamentSideBetNet),
    tournamentSideBetGrossWin: cleanPositiveInt(agg.tournamentSideBetGrossWin),
    tournamentPairWins: cleanPositiveInt(agg.tournamentPairWins),
    tournamentPlus3Wins: cleanPositiveInt(agg.tournamentPlus3Wins),
    tournamentsEntered: cleanPositiveInt(agg.tournamentsEntered),
    tournamentsWon: cleanPositiveInt(agg.tournamentsWon),
    tournamentPrizeCoinsWon: cleanSignedInt(agg.tournamentPrizeCoinsWon),
    firstRecordedRoundTs: cleanPositiveInt(snap.firstRecordedRoundTs || 0),
    recentRoundsJson: serializeRecentRoundsBounded(snap.recentRounds),
    updatedAtMs: Math.max(Date.now(), cleanPositiveInt(snap.updatedAtMs)),
  };
}

export function resolveEarliestTimestamp(a?: number, b?: number): number | undefined {
  const validA = typeof a === "number" && a > 0 ? a : 0;
  const validB = typeof b === "number" && b > 0 ? b : 0;
  if (validA > 0 && validB > 0) return Math.min(validA, validB);
  return validA || validB || undefined;
}

function maxSeatNetFromRounds(rounds: readonly PlayerCareerRoundRecord[]): number {
  let maxWin = 0;
  for (const r of rounds) {
    if (!r || !Array.isArray(r.seatResults)) continue;
    for (const s of r.seatResults) {
      const n = cleanSignedInt(s?.net);
      if (n > maxWin) maxWin = n;
    }
  }
  return maxWin;
}

export function mergeCareerSnapshots(
  primary: PlayerCareerSnapshot | null | undefined,
  secondary: PlayerCareerSnapshot | null | undefined,
  standingFallback?: PlayerStandingSummary | null
): PlayerCareerSnapshot {
  const a = primary || null;
  const b = secondary || null;
  const totalRoundsA = a ? a.aggregates.regularRounds + a.aggregates.tournamentRounds : -1;
  const totalRoundsB = b ? b.aggregates.regularRounds + b.aggregates.tournamentRounds : -1;
  const preferredAgg =
    totalRoundsA > totalRoundsB
      ? a!.aggregates
      : totalRoundsB > totalRoundsA
      ? b!.aggregates
      : (a?.updatedAtMs || 0) >= (b?.updatedAtMs || 0)
      ? a?.aggregates || createEmptyPlayerCareerAggregates()
      : b?.aggregates || createEmptyPlayerCareerAggregates();

  const mergedRounds = mergeCareerRoundLists(a?.recentRounds, b?.recentRounds);
  const resolvedBestSingleWin = Math.max(
    cleanSignedInt(preferredAgg.bestSingleWin),
    cleanSignedInt(a?.aggregates.bestSingleWin),
    cleanSignedInt(b?.aggregates.bestSingleWin),
    maxSeatNetFromRounds(mergedRounds)
  );
  const resolvedTournamentsEntered = Math.max(
    cleanPositiveInt(a?.aggregates.tournamentsEntered),
    cleanPositiveInt(b?.aggregates.tournamentsEntered)
  );
  const resolvedTournamentsWon = Math.max(
    cleanPositiveInt(a?.aggregates.tournamentsWon),
    cleanPositiveInt(b?.aggregates.tournamentsWon)
  );
  const resolvedTournamentPrize =
    (a?.aggregates.tournamentsEntered || 0) >= (b?.aggregates.tournamentsEntered || 0)
      ? a?.aggregates.tournamentPrizeCoinsWon ?? b?.aggregates.tournamentPrizeCoinsWon ?? 0
      : b?.aggregates.tournamentPrizeCoinsWon ?? a?.aggregates.tournamentPrizeCoinsWon ?? 0;

  const resolvedStanding = standingFallback ?? a?.standingFallback ?? b?.standingFallback;
  const earliestTs = resolveEarliestTimestamp(a?.firstRecordedRoundTs, b?.firstRecordedRoundTs);
  const totalRecordedRoundsCount = Math.max(
    cleanPositiveInt(a?.totalRecordedRoundsCount),
    cleanPositiveInt(b?.totalRecordedRoundsCount),
    mergedRounds.length
  );
  const roundsNextCursor = a?.roundsNextCursor ?? b?.roundsNextCursor ?? null;

  return {
    aggregates: {
      ...preferredAgg,
      bestSingleWin: resolvedBestSingleWin,
      tournamentsEntered: resolvedTournamentsEntered,
      tournamentsWon: resolvedTournamentsWon,
      tournamentPrizeCoinsWon: cleanSignedInt(resolvedTournamentPrize),
    },
    recentRounds: mergedRounds,
    ...(resolvedStanding ? { standingFallback: { ...resolvedStanding } } : {}),
    ...(earliestTs ? { firstRecordedRoundTs: earliestTs } : {}),
    ...(totalRecordedRoundsCount > 0 ? { totalRecordedRoundsCount } : {}),
    ...(roundsNextCursor !== null ? { roundsNextCursor } : {}),
    updatedAtMs: Math.max(a?.updatedAtMs || 0, b?.updatedAtMs || 0),
  };
}

export function buildSettledRoundCareerDelta(params: {
  playerId: string;
  roundId: string;
  tableId: string;
  tableName: string;
  tableMode: "regular" | "tournament";
  tableMinBet: number;
  timestamp: number;
  dealerScore: number;
  winnings: Record<string, number>;
  mySeats: Array<PlayerCareerRoundRecord["seatResults"][number]>;
}): { delta: PlayerCareerAggregates; careerRound: PlayerCareerRoundRecord } {
  const { playerId, roundId, tableId, tableName, tableMode, tableMinBet, timestamp, dealerScore, winnings, mySeats } = params;
  const isTournament = tableMode === "tournament";
  const minBetRef = tableMinBet || 10;
  const delta = createEmptyPlayerCareerAggregates();

  for (const seat of mySeats) {
    const net = cleanSignedInt(seat.net);
    const actionLower = String(seat.action || "").toLowerCase();
    const isWin = actionLower.includes("won") || actionLower.includes("blackjack") || net > 0;
    const isBJ = actionLower.includes("blackjack");
    const sbWager = cleanPositiveInt(seat.sideBet);
    const sbWin = cleanPositiveInt(seat.sideBetWin);
    const hasSb = sbWager > 0 || sbWin > 0;
    const pWin = cleanPositiveInt(seat.pairWin);
    const p3Win = cleanPositiveInt(seat.plus3Win);
    if (net > delta.bestSingleWin) delta.bestSingleWin = net;

    if (isTournament) {
      delta.tournamentRounds += 1;
      if (isWin) delta.tournamentWins += 1;
      if (isBJ) delta.tournamentBlackjacks += 1;
      delta.tournamentNet += net;
      if (hasSb) {
        delta.tournamentSideBetHands += 1;
        if (sbWin > 0) delta.tournamentSideBetWins += 1;
        delta.tournamentSideBetGrossWin += sbWin;
        delta.tournamentSideBetNet += sbWin - sbWager;
      }
      if (pWin > 0) delta.tournamentPairWins += 1;
      if (p3Win > 0) delta.tournamentPlus3Wins += 1;
    } else {
      delta.regularRounds += 1;
      if (isWin) delta.regularWins += 1;
      if (isBJ) delta.regularBlackjacks += 1;
      if (seat.isDouble || actionLower.includes("double") || seat.bet > minBetRef * 1.5) delta.regularDoubles += 1;
      if (seat.isSplit) delta.regularSplits += 1;
      delta.regularNet += net;
      if (hasSb) {
        delta.regularSideBetHands += 1;
        if (sbWin > 0) delta.regularSideBetWins += 1;
        delta.regularSideBetGrossWin += sbWin;
        delta.regularSideBetNet += sbWin - sbWager;
      }
      if (pWin > 0) delta.regularPairWins += 1;
      if (p3Win > 0) delta.regularPlus3Wins += 1;
    }
  }

  const totalNet = mySeats.reduce((sum, s) => sum + cleanSignedInt(s.net), 0);
  const hasBlackjack = mySeats.some((s) => String(s.action || "").toLowerCase().includes("blackjack"));
  const result: PlayerCareerRoundRecord["result"] = hasBlackjack
    ? "blackjack"
    : totalNet > 0
    ? "win"
    : totalNet < 0
    ? "lose"
    : "push";
  const amountWon =
    typeof winnings?.[playerId] === "number" ? cleanSignedInt(winnings[playerId]) : totalNet;
  const careerRound: PlayerCareerRoundRecord = {
    id: roundId,
    tableId: tableId || "table_1",
    tableName: tableName || "Table #1",
    tableMode: isTournament ? "tournament" : "regular",
    tableMinBet: tableMinBet || 10,
    result,
    amountWon,
    timestamp: cleanPositiveInt(timestamp),
    dealerScore,
    seatResults: mySeats.map(({ playerAvatar: _avatar, ...rest }) => rest),
    currency: "Gcoin",
  };
  return { delta, careerRound };
}
