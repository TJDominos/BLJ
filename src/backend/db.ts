import { Table, User } from '../store/gameStore';
import { systemConfig } from '../config/systemConfig';

export const DEFAULT_GAME_COINS = 1000;
export const DAILY_FREE_COINS = 1000;
export const COINS_PER_USD = 10_000;
export const DEFAULT_TOURNAMENT_STARTING_CHIPS = 5000;
export const ALLOWED_COIN_PACK_USD = new Set<number>([1, 5, 10, 50]);
export const DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS = 5 * 60 * 1000; // 5 minutes default max idle hosting time

export function createSystemTable(tableNumber: number): Table {
  const id = `table_${tableNumber}`;
  const name = `Table #${tableNumber}`;
  return {
    id,
    name,
    description: '',
    houseId: 'system',
    createdAt: Date.now(),
    visits: 0,
    roundsPlayed: 0,
    liquidity: 100000,
    initialLiquidity: 100000,
    safeAccountAddress: '',
    settings: {
      name,
      description: '',
      mode: 'regular',
      minBet: 10,
      maxBet: 500,
      minBuyIn: 1000,
      secretBets: false,
      actionTimeLimit: systemConfig.actionTimeLimit.normal,
      isPublic: true,
      maxSeats: 7,
      winningRule: 'standard',
      order: 'seat'
    },
    seats: Array.from({ length: 7 }, () => ({
      userId: null,
      isReady: false,
      hand: null
    })),
    userBalances: {},
    inviteLink: `/t/${id}`,
    status: 'waiting',
    dealerHand: null,
    deck: [],
    discardCount: 0,
    discardedCards: [],
    currentTurnIndex: -1
  };
}

// Authoritative Server-Side Game Room Store
export const tablesDb: Record<string, Table> = {
  table_1: createSystemTable(1)
};

// Authoritative Server-Side House Token & User Statistics Tracker
export interface HouseTokenStats {
  totalTokensIssuedByHouse: number;
  totalTokensPaidOutToPlayers: number;
  totalRefillsCount: number;
}

// Authoritative Server-Side User & Game Coin Wallet Store (only real authenticated/active users)
export const usersDb: Record<string, User> = {};
export const userDailyClaimDayDb: Record<string, string> = {};

export const houseStats: HouseTokenStats = {
  totalTokensIssuedByHouse: 0,
  totalTokensPaidOutToPlayers: 0,
  totalRefillsCount: 0,
};

/**
 * Backend-only user creation and lookup.
 * New users are granted DEFAULT_GAME_COINS (5,000) strictly by the backend.
 */
export function getOrCreateUser(
  userId: string,
  name: string = 'Player',
  isCreatorOrPublisher: boolean = false,
  avatar?: string
): User {
  if (!usersDb[userId]) {
    usersDb[userId] = {
      id: userId,
      name: name || 'Player',
      avatar,
      balance: DEFAULT_GAME_COINS,
      bonusBalance: 0,
      role: isCreatorOrPublisher ? 'creator' : 'player',
      isCreator: isCreatorOrPublisher
    };
    houseStats.totalTokensIssuedByHouse += DEFAULT_GAME_COINS;
  } else {
    if (name && name !== 'Player') {
      usersDb[userId].name = name;
    }
    if (avatar) {
      usersDb[userId].avatar = avatar;
    }
    if (isCreatorOrPublisher) {
      usersDb[userId].role = 'creator';
      usersDb[userId].isCreator = true;
    }
    // Sync updated name & avatar to any seats or hosted tables owned by this user
    for (const table of Object.values(tablesDb)) {
      if (table.houseId === userId) {
        table.houseName = usersDb[userId].name;
        if (usersDb[userId].avatar) {
          table.houseAvatar = usersDb[userId].avatar;
        }
      }
      for (const seat of table.seats) {
        if (seat.userId === userId) {
          seat.name = usersDb[userId].name;
          if (usersDb[userId].avatar) {
            seat.avatar = usersDb[userId].avatar;
          }
        }
      }
    }
  }
  return JSON.parse(JSON.stringify(usersDb[userId]));
}

/**
 * Syncs a user's wallet balance with their regular table balance on the backend.
 */
export function syncRegularUserBalance(userId: string, newBalance: number): User {
  getOrCreateUser(userId);
  const clamped = Math.max(0, Math.round(newBalance * 100) / 100);
  usersDb[userId].balance = clamped;

  // Keep any active regular table balance in sync with the user's Game Coins wallet
  // (Tournament tables use an equal locked Tournament Allowance and are isolated)
  for (const table of Object.values(tablesDb)) {
    if (table.settings.mode !== 'tournament' && table.userBalances[userId]) {
      table.userBalances[userId].balance = clamped;
    }
  }
  return JSON.parse(JSON.stringify(usersDb[userId]));
}

function resolveLocalOrUtcClaimDay(claimDay?: string): string {
  const now = new Date();
  const utcToday = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;
  if (typeof claimDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(claimDay.trim())) {
    const parsedMs = Date.parse(`${claimDay.trim()}T00:00:00.000Z`);
    const utcMs = Date.parse(`${utcToday}T00:00:00.000Z`);
    if (Number.isFinite(parsedMs) && Math.abs(parsedMs - utcMs) <= 24 * 60 * 60 * 1000) {
      return claimDay.trim();
    }
  }
  return utcToday;
}

/**
 * Backend-authoritative Daily Free +1,000 Coins claim (1x per calendar day).
 * Credits the player's wallet and syncs regular tables without touching locked Tournament Allowance.
 */
export function claimServerRefill(
  userId: string,
  tableId?: string,
  claimDay?: string
): { user: User; table?: Table; lastDailyClaimDay: string } {
  getOrCreateUser(userId);
  const targetTable = tableId ? tablesDb[tableId] : undefined;
  const resolvedDay = resolveLocalOrUtcClaimDay(claimDay);

  const prevClaimDay = userDailyClaimDayDb[userId];
  if (prevClaimDay && prevClaimDay >= resolvedDay) {
    throw new Error("Today's free 1,000 Coins have already been claimed.");
  }

  const nextBalance = Math.max(0, Math.round(usersDb[userId].balance || 0)) + DAILY_FREE_COINS;
  usersDb[userId].balance = nextBalance;
  userDailyClaimDayDb[userId] = resolvedDay;
  houseStats.totalRefillsCount += 1;
  houseStats.totalTokensIssuedByHouse += DAILY_FREE_COINS;

  for (const t of Object.values(tablesDb)) {
    if (t.settings.mode !== 'tournament' && t.userBalances[userId]) {
      t.userBalances[userId].balance = nextBalance;
      t.userBalances[userId].initialBuyIn += DAILY_FREE_COINS;
    }
  }

  return {
    user: JSON.parse(JSON.stringify(usersDb[userId])),
    table: targetTable ? JSON.parse(JSON.stringify(targetTable)) : undefined,
    lastDailyClaimDay: resolvedDay,
  };
}

/**
 * Backend-authoritative Buy Coins ($1/$5/$10/$50 at $1 = 10,000 Coins).
 */
export function buyServerCoins(
  userId: string,
  usdAmount: number
): { user: User; addedCoins: number } {
  getOrCreateUser(userId);
  const tier = Number(usdAmount);
  if (!Number.isFinite(tier) || !ALLOWED_COIN_PACK_USD.has(tier)) {
    throw new Error('Please select a valid Coins pack ($1, $5, $10, or $50).');
  }
  const addedCoins = Math.round(tier * COINS_PER_USD);
  const nextBalance = Math.max(0, Math.round(usersDb[userId].balance || 0)) + addedCoins;
  usersDb[userId].balance = nextBalance;
  houseStats.totalTokensIssuedByHouse += addedCoins;

  for (const t of Object.values(tablesDb)) {
    if (t.settings.mode !== 'tournament' && t.userBalances[userId]) {
      t.userBalances[userId].balance = nextBalance;
      t.userBalances[userId].initialBuyIn += addedCoins;
    }
  }

  return {
    user: JSON.parse(JSON.stringify(usersDb[userId])),
    addedCoins,
  };
}

/**
 * Room lifecycle reconciliation (following @randseed/server-sdk persistentTable room lifecycle):
 * 1. System tables auto-scale: always keep >= 1 open system table; open new table when all are full; close extra empty waiting system tables.
 * 2. Custom tables remain live when players leave so players can sit, leave, and return as long as the table is live.
 *    If there are remaining human players seated, emptySince/expiresAt are cleared.
 *    If there are no human players seated, track emptySince + maxHostingTimeMs; once maxHostingTimeMs expires with 0 players, close the custom table and refund any waiting tournament entries.
 */
export function reconcileSystemTables(): Record<string, Table> {
  const now = Date.now();

  // Reconcile custom table room lifecycle (max hosting time when no players are seated)
  for (const table of Object.values(tablesDb)) {
    if (table.houseId === 'system' || table.status === 'closed') continue;

    const hasSeatedHumanPlayer = table.seats.some(
      (s) => s.userId !== null && !s.userId.startsWith('bot_')
    );
    const maxHostingTimeMs =
      table.maxHostingTimeMs || DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS;

    table.maxHostingTimeMs = maxHostingTimeMs;

    if (hasSeatedHumanPlayer || table.status === 'playing') {
      table.emptySince = null;
      table.expiresAt = null;
    } else {
      if (!table.emptySince) {
        table.emptySince = now;
      }
      table.expiresAt = table.emptySince + maxHostingTimeMs;

      if (now >= table.expiresAt) {
        // Max hosting time with 0 players has ended -> close the room and refund any waiting tournament entries
        if (table.settings.mode === 'tournament' && (table.roundsPlayed || 0) === 0 && table.userBalances) {
          for (const [uId, bal] of Object.entries(table.userBalances)) {
            const refund = bal.initialBuyIn || table.settings.tournament?.ticketPrice || 0;
            if (refund > 0 && usersDb[uId]) {
              usersDb[uId].balance += refund;
            }
          }
          table.userBalances = {};
        }
        table.seats = table.seats.map((s) => ({ ...s, userId: null, hand: null, isReady: false }));
        table.status = 'closed';
      }
    }
  }

  const getSystemTables = () =>
    Object.values(tablesDb)
      .filter((t) => t.houseId === 'system' && t.status !== 'closed')
      .sort((a, b) => a.createdAt - b.createdAt);

  let sysTables = getSystemTables();

  // 1. Ensure at least 1 system table exists
  if (sysTables.length === 0) {
    tablesDb['table_1'] = createSystemTable(1);
    sysTables = getSystemTables();
  }

  // Ensure every system table has a valid seats array matching maxSeats (7)
  for (const t of sysTables) {
    const maxSeats = t.settings?.maxSeats || 7;
    if (!Array.isArray(t.seats) || t.seats.length === 0) {
      t.seats = Array.from({ length: maxSeats }, () => ({
        userId: null,
        isReady: false,
        hand: null,
      }));
    }
  }

  // 2. Close extra empty system tables (keep at least 1 system table)
  if (sysTables.length > 1) {
    const emptyWaitingTables = sysTables.filter(
      (t) => t.status === 'waiting' && t.seats.every((s) => !s?.userId)
    );

    const tablesToKeepCount = sysTables.length - emptyWaitingTables.length;
    const removableTables =
      tablesToKeepCount >= 1 ? emptyWaitingTables : emptyWaitingTables.slice(1);

    for (const emptyTable of removableTables) {
      delete tablesDb[emptyTable.id];
    }
    sysTables = getSystemTables();
  }

  // 3. If every active system table is full (0 empty seats), automatically open a new system table
  const hasAvailableSeat = sysTables.some(
    (t) => t.seats.length > 0 && t.seats.some((s) => !s?.userId)
  );

  if (!hasAvailableSeat) {
    let nextNum = 1;
    while (tablesDb[`table_${nextNum}`]) {
      nextNum++;
    }
    tablesDb[`table_${nextNum}`] = createSystemTable(nextNum);
  }

  return tablesDb;
}

export const userBalances: Record<string, number> = {};

export const delay = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

