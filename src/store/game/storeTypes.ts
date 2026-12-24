import type {
  GameRecord,
  OnlinePlayerEntry,
  PersonalArchiveData,
  PrivateSessionSettlement,
  SideBets,
  Table,
  TableSettings,
  User,
} from '../../types/blackjack';
import type { RoomConnectionStatus } from '../../lib/randseedRuntime';
import type {
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerCoinSummary,
  PlayerHistoryPageResponse,
} from '../../backend/platform/playerCareerTypes';
export type {
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerCoinSummary,
  PlayerHistoryPageResponse,
};

export interface ActionOutcome {
  ok: boolean;
  code?: string;
  error?: string;
  userMessage?: string;
  purchaseStatus?: string;
  requestId?: string;
  retryable?: boolean;
  coinsAdded?: number;
}

export interface PurchaseFeedbackNotice {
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

export function getLocalTodayDayKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate()
  ).padStart(2, '0')}`;
}

export function isPrivateTableLockedForUser(
  table: Table | null | undefined,
  currentUserId: string | null | undefined,
  unlockedTableIds: Record<string, boolean>
): boolean {
  if (!table) return false;
  const hasPin = Boolean(
    table.settings.hasTableCode ||
      (typeof table.settings.tableCode === 'string' &&
        table.settings.tableCode.trim().length > 0)
  );
  if (!hasPin) return false;
  if (currentUserId && table.houseId === currentUserId) return false;
  if (unlockedTableIds[table.id]) return false;
  if (currentUserId && table.seats.some((s) => s.userId === currentUserId)) return false;
  return true;
}

export function isPrivateSessionRegularTable(table: Table | null | undefined): boolean {
  if (!table) return false;
  return (
    table.houseId !== 'system' &&
    table.settings.mode === 'regular' &&
    Boolean(
      table.settings.hasTableCode ||
        (typeof table.settings.tableCode === 'string' &&
          table.settings.tableCode.trim().length > 0)
    )
  );
}

export function canSubmitRoomAction(
  state: Pick<GameStore, 'roomStatus' | 'hasAuthoritativeSnapshot' | 'isMatchRolloverPending'>
): boolean {
  return (
    state.roomStatus === 'connected' &&
    state.hasAuthoritativeSnapshot &&
    !state.isMatchRolloverPending
  );
}

export interface GameStore {
  currentUser: User | null;
  lastDailyClaimDay: string | null;
  walletSyncState: 'verified' | 'unverified';
  isGameOwner: boolean;
  tables: Record<string, Table>;
  activeTableId: string | null;
  gameRecords: GameRecord[];
  onlinePlayers: OnlinePlayerEntry[];
  onlinePlayersCount: number | null;
  disconnectedPlayerIds: string[];
  unlockedTableIds: Record<string, boolean>;
  recentPrivateSettlements: PrivateSessionSettlement[];
  recentPurchaseFeedback: PurchaseFeedbackNotice[];
  coinPurchaseHistory: CoinPurchaseRecord[];
  playerCoinSummary: PlayerCoinSummary | null;
  playerCareer: PlayerCareerSnapshot | null;
  loadedCareerRounds: PlayerCareerRoundRecord[];
  roundsHistoryNextCursor: string | null;
  roundsHistoryHasMore: boolean;
  roundsHistoryTotalCount: number;
  loadedCoinRecords: CoinPurchaseRecord[];
  coinsHistoryNextCursor: string | null;
  coinsHistoryHasMore: boolean;
  coinsHistoryTotalCount: number;
  lastHistoryPageSeq: number;
  historyRefreshInFlight: boolean;
  roomStatus: RoomConnectionStatus;
  roomError: string | null;
  activeRoomId: string | null;
  roomEpoch: number;
  hasAuthoritativeSnapshot: boolean;
  isMatchRolloverPending: boolean;
  personalArchive: PersonalArchiveData;
  personalArchiveStatus: 'idle' | 'loading' | 'loaded' | 'error';
  personalArchiveError: string | null;
  personalArchiveLastFetchedAt: number | null;

  fetchPersonalArchive: (force?: boolean) => Promise<void>;
  fetchGameOwnerStatus: () => Promise<boolean>;
  login: (name: string, overrideUserId?: string, avatar?: string, isCreator?: boolean) => Promise<void>;
  reconnectRoom: () => Promise<void>;
  disconnectRoom: () => void;
  syncStateFromServer: () => Promise<void>;
  setCreatorIdentity: (isCreator: boolean, creatorName?: string) => Promise<void>;
  verifyPublisher: () => Promise<boolean>;
  exitPublisherMode: () => void;
  createTable: (settings: TableSettings, liquidity: number) => Promise<string>;
  verifyTableCode: (tableId: string, tableCode: string) => Promise<boolean>;
  updateTableSettings: (tableId: string, settings: Partial<TableSettings>) => Promise<void>;
  depositLiquidity: (tableId: string, amount: number) => Promise<ActionOutcome>;
  pauseTable: (tableId: string) => Promise<void>;
  resumeTable: (tableId: string) => Promise<void>;
  withdrawLiquidity: (tableId: string, amount: number) => Promise<ActionOutcome>;
  joinTable: (
    tableId: string,
    seatIndex: number,
    currency?: 'Gcoin' | 'Bonus',
    buyInAmount?: number,
    seatRole?: 'human' | 'agent'
  ) => Promise<ActionOutcome>;
  buyInTableChips: (tableId: string, amount: number) => Promise<ActionOutcome>;
  observeTable: (tableId: string) => void;
  recordVisit: (tableId: string) => Promise<void>;
  refreshOwnerReport: () => Promise<ActionOutcome>;
  refreshPurchaseHistory: () => Promise<ActionOutcome>;
  loadHistoryPage: (
    historyType: 'rounds' | 'coins',
    cursor?: string | null,
    pageSize?: number
  ) => Promise<ActionOutcome>;
  leaveTable: (tableId: string, seatIndex?: number | number[], isTimeout?: boolean) => Promise<ActionOutcome>;
  unlockTableBalance: (tableId: string) => Promise<ActionOutcome>;
  refillGameCoins: (tableId?: string) => Promise<ActionOutcome>;
  buyGameCoins: (itemId: string, requestId?: string) => Promise<ActionOutcome>;
  placeBet: (
    tableId: string,
    seatIndex: number,
    amount: number,
    sideBets?: SideBets,
    seatRole?: 'human' | 'agent'
  ) => Promise<ActionOutcome>;
  placeBets: (
    tableId: string,
    seatIndices: number[],
    amount: number,
    sideBets?: SideBets,
    seatRole?: 'human' | 'agent'
  ) => Promise<ActionOutcome>;
  closeTable: (tableId: string) => Promise<void>;

  startGame: (tableId: string) => Promise<ActionOutcome>;
  hit: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  stand: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  doubleDown: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  split: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  buyInsurance: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  dealerPlay: (tableId: string) => Promise<ActionOutcome>;
  resolveGame: (tableId: string) => Promise<void>;
  addGameRecord: (record: GameRecord) => void;
}
