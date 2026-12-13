import type { SeatResult } from "../../types/blackjack";

export interface PlayerStandingSummary {
  handsPlayed: number;
  handsWon: number;
  blackjacks: number;
  netProfit: number;
}

export interface PlayerCareerAggregates {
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
}

export interface PlayerCareerRoundRecord {
  id: string;
  tableId: string;
  tableName?: string;
  tableMode: "regular" | "tournament";
  tableMinBet?: number;
  result: "win" | "lose" | "push" | "blackjack";
  amountWon: number;
  timestamp: number;
  dealerScore?: number;
  seatResults: Array<SeatResult & { isDouble?: boolean }>;
  currency: "Gcoin";
}

export interface PlayerCareerSnapshot {
  aggregates: PlayerCareerAggregates;
  recentRounds: PlayerCareerRoundRecord[];
  standingFallback?: PlayerStandingSummary;
  firstRecordedRoundTs?: number;
  updatedAtMs: number;
}
