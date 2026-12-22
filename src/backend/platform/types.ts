import type { ChaCha20State } from "@randseed/server-sdk";
import type {
  PlayingCard,
  HandStatus,
  SideBets,
  SeatActionEvent,
  SeatResult,
  TableSettings,
  TournamentSettings,
  TournamentRecord,
  PrivateSessionSettlement,
} from "../../types/blackjack";
export type { PrivateSessionSettlement };
export type {
  PlayerStandingSummary,
  PlayerCareerAggregates,
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerCoinSummary,
  PlayerHistoryPageResponse,
} from "./playerCareerTypes";
import type {
  PlayerCareerSnapshot,
  PlayerCoinSummary,
  PlayerHistoryPageResponse,
} from "./playerCareerTypes";

export type ParticipantOutcome =
  | "win"
  | "loss"
  | "push"
  | "ranked"
  | "completed"
  | "eliminated";

export interface SettlementParticipantResult {
  playerId: string;
  outcome: ParticipantOutcome;
  rank?: number;
  metrics: Record<string, number>;
}

export interface LedgerTransferEntry {
  playerId: string;
  assetCode: "GAME_COIN" | "GCOIN" | "TOURNAMENT_CHIP";
  direction: "DEBIT" | "CREDIT" | "LOCK" | "UNLOCK";
  amountMinor: string;
  reason:
    | "bet_wager"
    | "hand_payout"
    | "blackjack_payout"
    | "insurance_payout"
    | "sidebet_payout"
    | "tournament_ticket"
    | "tournament_prize"
    | "system_refill";
}

export interface LedgerSettlementReceipt {
  idempotencyKey: string;
  settlementUnitId: string;
  entries: LedgerTransferEntry[];
}

export interface SettlementUnitEnvelope {
  gameId: string;
  roomId: string;
  matchId: string;
  settlementUnitId: string;
  unitSeq: number;
  unitType: "hand" | "round" | "tournament_final";
  rulesVersion: string;
  timestampMs: number;
  durationMs: number;
  participants: SettlementParticipantResult[];
  ledgerReceipt?: LedgerSettlementReceipt;
}

/**
 * 玩家操作输入类型（支持所有在线牌桌与自建桌，通过 tableId 路由到对应在线实例）
 */
export type BlackjackPlayerInput =
  | {
      action: "join_seat";
      tableId?: string;
      seatIndex: number;
      playerName?: string;
      playerAvatar?: string;
      tableCode?: string;
      buyInAmount?: number;
      seatRole?: "human" | "agent";
      actionGuard?: string;
    }
  | { action: "table_buy_in"; tableId: string; amount: number }
  | { action: "leave_seat"; tableId?: string; seatIndex?: number; seatIndices?: number[]; actionGuard?: string }
  | {
      action: "place_bet";
      tableId?: string;
      seatIndex?: number;
      seatIndices?: number[];
      amount: number;
      sideBets?: SideBets;
      pairBet?: number;
      plus3Bet?: number;
      seatRole?: "human" | "agent";
      actionGuard?: string;
    }
  | {
      action: "place_bets";
      tableId?: string;
      seatIndices: number[];
      amount: number;
      sideBets?: SideBets;
      pairBet?: number;
      plus3Bet?: number;
      seatRole?: "human" | "agent";
      actionGuard?: string;
    }
  | { action: "start_game"; tableId?: string }
  | { action: "hit"; tableId?: string; seatIndex: number; actionGuard?: string }
  | { action: "stand"; tableId?: string; seatIndex: number; actionGuard?: string }
  | { action: "double_down"; tableId?: string; seatIndex: number; actionGuard?: string }
  | { action: "split"; tableId?: string; seatIndex: number; actionGuard?: string }
  | { action: "buy_insurance"; tableId?: string; seatIndex: number; actionGuard?: string }
  | { action: "claim_refill"; tableId?: string; claimDay?: string; actionGuard?: string }
  | { action: "buy_coins"; itemId: string; requestId?: string; actionGuard?: string }
  | { action: "ready_next"; tableId?: string }
  | {
      action: "sync_profile";
      name?: string;
      avatar?: string;
      restoredWalletCoins?: number;
      restoredLastDailyClaimDay?: string;
    }
  | {
      action: "create_table";
      tableId?: string;
      settings: TableSettings;
      liquidity: number;
      playerName?: string;
      playerAvatar?: string;
    }
  | { action: "verify_table_code"; tableId: string; tableCode: string }
  | { action: "update_table_settings"; tableId: string; settings: Partial<TableSettings> }
  | { action: "deposit_liquidity"; tableId: string; amount: number }
  | { action: "withdraw_liquidity"; tableId: string; amount: number }
  | { action: "pause_table"; tableId: string }
  | { action: "resume_table"; tableId: string }
  | { action: "close_table"; tableId: string }
  | { action: "unlock_table_balance"; tableId: string }
  | { action: "record_visit"; tableId: string }
  | { action: "refresh_owner_report" }
  | { action: "refresh_purchase_history" }
  | {
      action: "load_history_page";
      historyType: "rounds" | "coins";
      cursor?: string | null;
      pageSize?: number;
    };

/**
 * 平台或房主可信管理指令（POST /onCommand）
 */
export type BlackjackHostCommand =
  | { action: "force_deal"; tableId?: string }
  | { action: "update_stakes"; tableId?: string; minBet: number; maxBet: number }
  | { action: "close_table"; tableId?: string }
  | {
      action: "fulfill_purchase";
      eventId?: string;
      requestId: string;
      playerId?: string;
      itemId?: string;
      fulfilledAtMs?: number;
    };

export interface PendingCoinPurchaseRecord {
  requestId: string;
  playerId: string;
  itemId: string;
  usdAmount: number;
  gcoinAmount: number;
  coins: number;
  status: string;
  createdAtMs: number;
}

export interface PurchaseFeedbackEntry {
  requestId: string;
  itemId?: string;
  packName?: string;
  status: string;
  code?: string;
  userMessage: string;
  usdAmount: number;
  gcoinAmount: number;
  coinsAdded: number;
  retryable: boolean;
  timestamp: number;
}

export interface CoinPurchaseRecord {
  requestId: string;
  itemId: string;
  packName: string;
  usdAmount: number;
  gcoinAmount: number;
  coinsAdded: number;
  status: string;
  code?: string;
  timestamp: number;
}

export interface RoomHandState {
  cards: PlayingCard[];
  bet: number;
  insuranceBet: number;
  sideBets: SideBets;
  sideBetPairWon: number;
  sideBetPlus3Won: number;
  isDoubled?: boolean;
  status: HandStatus;
  score: number;
}

export interface RoomSeatState {
  seatIndex: number;
  playerId: string | null;
  isReady: boolean;
  isAgentSeat?: boolean;
  seatedAtElapsedSec?: number;
  betDeadlineMs?: number | null;
  hand: RoomHandState | null;
  isSplitHand?: boolean;
  originalSeatIndex?: number;
  lastAction?: SeatActionEvent | null;
}

export interface RoomRoundSummary {
  roundId: string;
  timestamp: number;
  winnings: Record<string, number>;
  seatResults: SeatResult[];
  dealerScore: number;
}

/**
 * 联机子房间实例状态（包括玩家创建的 Custom Table 与自动扩容的系统桌）
 */
export interface ArchivedRoundPayload {
  roundId: string;
  tableId: string;
  tableName: string;
  tableMode: "regular" | "tournament";
  tableMinBet: number;
  timestamp: number;
  dealerScore: number;
  winnings: Record<string, number>;
  seatResults: Array<SeatResult & { isDouble?: boolean }>;
  settlementUnit?: SettlementUnitEnvelope | null;
}

export interface ArchivedTournamentPayload {
  tableId: string;
  tableName: string;
  record: TournamentRecord;
  participantIds: string[];
}

export interface OnlineSubTableState {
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
  status: "waiting" | "playing" | "paused" | "closed" | "closing";
  tableCode?: string;
  hasTableCode?: boolean;
  isPublic: boolean;
  emptySince?: number | null;
  maxHostingTimeMs?: number;
  expiresAt?: number | null;
  rngState: ChaCha20State;
  mode: "regular" | "tournament";
  winningRule: "standard" | "dealer_wins_ties";
  order: "sequential" | "random";
  minBet: number;
  maxBet: number;
  actionTimeLimitSec: number;
  phase: "betting" | "playing" | "dealer_turn" | "settled";
  balances: Record<string, number>;
  buyInsByPlayer?: Record<string, number>;
  prizePoolCoins: number;
  tournament?: TournamentSettings;
  tournamentParticipants?: string[];
  tournamentHistory: TournamentRecord[];
  seats: RoomSeatState[];
  dealerHand: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  turnOrder: number[];
  currentTurnSeatIndex: number;
  phaseStartElapsedSec: number;
  turnDeadlineMs?: number | null;
  betDeadlineMs?: number | null;
  roundsPlayed: number;
  lastSettlementUnit: SettlementUnitEnvelope | null;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
}

/**
 * 跨局结转状态 (Carryover)
 */
export interface BlackjackCarryover {
  balances: Record<string, number>;
  walletCoins: Record<string, number>;
  lastDailyClaimDayByPlayer?: Record<string, string>;
  roundsPlayed: number;
  prizePoolCoins: number;
  tournamentHistory: TournamentRecord[];
  deck: PlayingCard[];
  discardCount: number;
  seatedPlayers?: Array<string | null>;
  playerNames?: Record<string, string>;
  playerAvatars?: Record<string, string>;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  customTables?: Record<string, OnlineSubTableState>;
  unlockedTablesByPlayer?: Record<string, string[]>;
  visits?: number;
  totalTokensIssued?: number;
  totalTokensClaimed?: number;
  totalTokensPurchased?: number;
  totalTokensPaidOut?: number;
  totalRefillsCount?: number;
  settledPhase?: "betting" | "settled";
  settledDealerHand?: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  settledSeats?: RoomSeatState[];
  ownerPlayerIds?: string[];
  ownerAnalytics?: OwnerAnalyticsSnapshot;
  pendingPurchases?: Record<string, PendingCoinPurchaseRecord>;
  fulfilledPurchaseRequestIds?: Record<string, boolean>;
  purchaseHistoryByPlayer?: Record<string, CoinPurchaseRecord[]>;
  coinSummaryByPlayer?: Record<string, PlayerCoinSummary>;
  playerCareerByPlayer?: Record<string, PlayerCareerSnapshot>;
}

export interface OwnerAnalyticsLedger {
  [key: string]: number;
  totalUsersCount: number;
  totalTokensIssued: number;
  totalTokensPaidOut: number;
  totalRefillsCount: number;
  totalRoundsPlayed: number;
  totalVisits: number;
  totalTablesCreated: number;
  updatedAtMs: number;
}

export interface CoinIssuanceLedger {
  [key: string]: number;
  claimedCoins: number;
  purchasedCoins: number;
  totalIssuedCoins: number;
  claimedEventsCount: number;
  purchasedEventsCount: number;
  updatedAtMs: number;
}

export interface OwnerAnalyticsSnapshot {
  totalUsersCount: number;
  totalTokensIssued: number;
  totalTokensClaimed: number;
  totalTokensPurchased: number;
  totalTokensPaidOut: number;
  totalRefillsCount: number;
  totalRoundsPlayed: number;
  totalVisits: number;
  totalTablesCreated: number;
  updatedAtMs: number;
  syncedAtMs: number;
  source: "platform_data" | "durable_ledger";
}

/**
 * 权威房间状态机（纯 JSON 可序列化，不含任何非确定性字段）
 */
export interface RoyalBlackjackRoomState {
  matchId: string;
  matchSeq: number;
  randomSeed: string;
  randomSeedIndex?: number;
  rngState: ChaCha20State;
  mode: "regular" | "tournament";
  winningRule: "standard" | "dealer_wins_ties";
  order: "sequential" | "random";
  minBet: number;
  maxBet: number;
  actionTimeLimitSec: number;
  disconnectGraceSec?: number;
  lagGraceSec?: number;
  disconnectedAtElapsedSec?: Record<string, number>;
  disconnectedAtServerTimeMs?: Record<string, number>;
  disconnectedSeatEvictedByPlayer?: Record<string, boolean>;
  phase: "betting" | "playing" | "dealer_turn" | "settled";
  players: string[];
  playerNames?: Record<string, string>;
  playerAvatars?: Record<string, string>;
  balances: Record<string, number>;
  walletCoins: Record<string, number>;
  lastDailyClaimDayByPlayer?: Record<string, string>;
  prizePoolCoins: number;
  tournament?: TournamentSettings;
  tournamentParticipants?: string[];
  tournamentHistory: TournamentRecord[];
  seats: RoomSeatState[];
  dealerHand: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  turnOrder: number[];
  currentTurnSeatIndex: number;
  phaseStartElapsedSec: number;
  turnDeadlineMs?: number | null;
  betDeadlineMs?: number | null;
  lastServerTimeMs?: number;
  elapsedSeconds: number;
  roundsPlayed: number;
  lastSettlementUnit: SettlementUnitEnvelope | null;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  matchSettledRounds?: ArchivedRoundPayload[];
  matchTournamentResults?: ArchivedTournamentPayload[];
  customTables?: Record<string, OnlineSubTableState>;
  unlockedTablesByPlayer?: Record<string, string[]>;
  visits?: number;
  totalTokensIssued?: number;
  totalTokensClaimed?: number;
  totalTokensPurchased?: number;
  totalTokensPaidOut?: number;
  totalRefillsCount?: number;
  ownerPlayerIds?: string[];
  ownerAnalytics?: OwnerAnalyticsSnapshot;
  recentClientActionOutcomes?: Record<
    string,
    Array<{
      reqId: string;
      status: "applied" | "rejected";
      code?: string;
      userMessage?: string;
      purchaseStatus?: string;
      requestId?: string;
      retryable?: boolean;
      coinsAdded?: number;
    }>
  >;
  recentPurchaseFeedback?: Record<string, PurchaseFeedbackEntry[]>;
  purchaseHistoryByPlayer?: Record<string, CoinPurchaseRecord[]>;
  coinSummaryByPlayer?: Record<string, PlayerCoinSummary>;
  playerCareerByPlayer?: Record<string, PlayerCareerSnapshot>;
  historyPageResponseByPlayer?: Record<string, PlayerHistoryPageResponse>;
  historyRefreshPendingByPlayer?: Record<string, boolean>;
  pendingPurchases?: Record<string, PendingCoinPurchaseRecord>;
  fulfilledPurchaseRequestIds?: Record<string, boolean>;
  recentPrivateSettlements?: Record<string, PrivateSessionSettlement[]>;
  durableWalletLoadedByPlayer?: Record<string, boolean>;
  walletSyncStateByPlayer?: Record<string, "verified" | "unverified">;
  lastPersistedWalletCoinsByPlayer?: Record<string, number>;
  walletNewlyCreatedByPlayer?: Record<string, boolean>;
  viewRev?: number;
  forceClose: boolean;
}

export type TableExecutionTarget = RoyalBlackjackRoomState | OnlineSubTableState;
