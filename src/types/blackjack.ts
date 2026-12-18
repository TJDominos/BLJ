export const DEFAULT_GAME_COINS = 1000;
export const DEFAULT_TOURNAMENT_STARTING_CHIPS = 5000;

export type User = {
  id: string;
  name: string;
  avatar?: string;
  balance: number;
  bonusBalance?: number;
  role: 'player' | 'creator' | 'publisher';
  isCreator?: boolean;
};

export type CardSuit = 'hearts' | 'diamonds' | 'clubs' | 'spades';
export type CardValue = '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K' | 'A';

export interface PlayingCard {
  suit: CardSuit;
  value: CardValue;
  isHidden?: boolean;
}

export interface SideBets {
  pair: number;
  twentyOnePlusThree: number;
}

export type HandStatus = 'playing' | 'stood' | 'busted' | 'blackjack' | 'won' | 'lost' | 'push';

export type SeatActionKind =
  | 'bet'
  | 'hit'
  | 'stand'
  | 'double'
  | 'split'
  | 'insurance'
  | 'timeout_stand';

export interface SeatActionEvent {
  kind: SeatActionKind;
  seq: number;
  amount?: number;
  sideBetTotal?: number;
}

export interface Hand {
  cards: PlayingCard[];
  bet: number;
  insuranceBet?: number;
  sideBets?: SideBets;
  sideBetPairWon?: number;
  sideBetPlus3Won?: number;
  isDoubled?: boolean;
  status: HandStatus;
  score: number;
}

export interface PlayerSeat {
  userId: string | null;
  name?: string;
  avatar?: string;
  isReady: boolean;
  isAgentSeat?: boolean;
  hand: Hand | null;
  isSplitHand?: boolean;
  originalSeatIndex?: number;
  lastAction?: SeatActionEvent | null;
}

export type WinningRule = 'standard' | 'dealer_wins_ties';

export type TableMode = 'regular' | 'tournament';

export interface TournamentSettings {
  ticketPrice: number;
  startingChips: number;
  hostFeePct: number;
  platformFeePct: number;
  minBetChips: number;
  minSideBetChips?: number;
  isForcedAnte?: boolean;
  isScheduledEscalation?: boolean;
  antePct?: number;
  escalationRounds?: number;
  isSurvivorCap?: boolean;
  targetSurvivors?: number;
  isHardCapRounds?: boolean;
  maxRounds?: number;
  prizeDistribution: 'survivorPaytable' | 'splitByChips';
  minSeats?: number;
  autoCloseAndRefundTimeHours?: number;
}

export interface TournamentRecord {
  id: string;
  timestamp: number;
  rounds: number;
  seatsFilled: number;
  maxSeats: number;
  ticketPrice: number;
  prizePool: number;
  reason: string;
  winners: {
    userId: string;
    name: string;
    chips: number;
    prizeCoins: number;
  }[];
}

export interface TableSettings {
  name?: string;
  description?: string;
  mode?: TableMode;
  tournament?: TournamentSettings;
  minBet: number;
  maxBet: number;
  minBuyIn: number;
  secretBets: boolean;
  actionTimeLimit: number;
  isPublic: boolean;
  tableCode?: string;
  tableCodeHash?: string;
  hasTableCode?: boolean;
  maxSeats: number;
  winningRule: WinningRule;
  order: 'seat' | 'random';
}

export interface PrivateSessionSettlement {
  id: string;
  tableId: string;
  tableName: string;
  role: 'player' | 'host';
  buyIn: number;
  cashOut: number;
  net: number;
  reason: 'leave_table' | 'table_closed' | 'timeout' | 'disconnect_timeout';
  timestamp: number;
}

export interface SeatResult {
  seatIndex: number;
  originalSeatIndex?: number;
  userId?: string;
  playerName?: string;
  playerAvatar?: string;
  bet: number;
  sideBet?: number;
  sideBetWin?: number;
  pairBet?: number;
  pairWin?: number;
  plus3Bet?: number;
  plus3Win?: number;
  insuranceBet?: number;
  insuranceWin?: number;
  isSplit?: boolean;
  isDouble?: boolean;
  win?: number;
  net: number;
  action: string;
  score?: number;
}

export interface Table {
  id: string;
  name: string;
  description?: string;
  houseId: string;
  houseName?: string;
  houseAvatar?: string;
  createdAt: number;
  visits: number;
  liquidity: number;
  initialLiquidity: number;
  stakedFromWallet?: number;
  safeAccountAddress: string;
  settings: TableSettings;
  seats: PlayerSeat[];
  userBalances: Record<string, { balance: number; initialBuyIn: number; currency?: 'Gcoin' | 'Bonus' }>;
  buyInsByPlayer?: Record<string, number>;
  inviteLink: string;
  status: 'waiting' | 'playing' | 'paused' | 'closed' | 'closing';
  dealerHand: Hand | null;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  discardedCards: PlayingCard[];
  currentTurnIndex: number;
  turnOrder?: number[];
  serverTimeMs?: number | null;
  turnDeadlineMs?: number | null;
  betDeadlineMs?: number | null;
  roundsPlayed: number;
  tournamentHistory?: TournamentRecord[];
  emptySince?: number | null;
  maxHostingTimeMs?: number;
  expiresAt?: number | null;
  lastRoundSummary?: {
    roundId: string;
    timestamp: number;
    winnings: Record<string, number>;
    seatResults: SeatResult[];
    dealerScore: number;
  };
  roundHistory?: Array<{
    roundId: string;
    timestamp: number;
    winnings: Record<string, number>;
    seatResults: SeatResult[];
    dealerScore: number;
  }>;
}

export interface GameRecord {
  id: string;
  tableId: string;
  tableMode?: TableMode;
  tableName?: string;
  tableMinBet?: number;
  result: 'win' | 'lose' | 'push' | 'blackjack';
  amountWon: number;
  timestamp: number;
  seatResults: SeatResult[];
  dealerScore?: number;
  currency?: 'Gcoin' | 'Bonus';
}

export interface PersonalArchiveLegacyAggregates {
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
  bestSingleWin: number;
}

export interface PersonalArchiveData {
  records: GameRecord[];
  legacyAggregates: PersonalArchiveLegacyAggregates;
  tournamentsEntered: number;
  tournamentsWon: number;
  tournamentPrizeCoinsWon: number;
  totalArchivedMatches: number;
}

export interface OnlinePlayerEntry {
  userId: string;
  name: string;
  avatar?: string;
  isGameCreator?: boolean;
  joinedAt?: number;
  tableId?: string;
  tableName?: string;
  isPlaying?: boolean;
  isDisconnected?: boolean;
}
