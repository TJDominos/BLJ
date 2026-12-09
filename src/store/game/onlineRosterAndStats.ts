import { ROYAL_BLACKJACK_RULES_VERSION } from '../../backend/platformContract';
import {
  GAME_SLUG,
  RANDSEED_GAME_ID,
  getRandseedOnlinePlayers,
  type RoomPlayer,
} from '../../lib/randseedRuntime';
import {
  DEFAULT_GAME_COINS,
  type OnlinePlayerEntry,
  type Table,
  type User,
} from '../../types/blackjack';
import { resolvePreferredPlayerName } from './playerNameResolver';
import { sessionStartedAtMs } from './snapshotMappers';

let latestOnlineRoomState: Record<string, any> | null = null;

export function getLatestOnlineRoomState(): Record<string, any> | null {
  return latestOnlineRoomState;
}

export function setLatestOnlineRoomState(next: Record<string, any> | null): void {
  latestOnlineRoomState = next;
}

export function buildOnlinePlayersList(
  tables: Record<string, Table>,
  currentUser: User | null,
  roomPlayers?: RoomPlayer[],
  roomState?: Record<string, any> | null
): OnlinePlayerEntry[] {
  const map = new Map<string, OnlinePlayerEntry>();
  const sdkPlayers = roomPlayers ?? getRandseedOnlinePlayers();
  const stateNames: Record<string, string> =
    roomState?.playerNames && typeof roomState.playerNames === 'object'
      ? roomState.playerNames
      : {};
  const stateAvatars: Record<string, string> =
    roomState?.playerAvatars && typeof roomState.playerAvatars === 'object'
      ? roomState.playerAvatars
      : {};

  const findPlayerTableInfo = (uid: string) => {
    for (const t of Object.values(tables)) {
      if (t.status === 'closed' || t.status === 'closing') continue;
      const seat = t.seats.find((s) => s.userId === uid);
      if (seat) {
        return {
          tableId: t.id,
          tableName: t.name,
          isPlaying: Boolean(seat.hand && t.status === 'playing'),
          seatName: seat.name,
          seatAvatar: seat.avatar,
        };
      }
    }
    return null;
  };

  const disconnectedSet = new Set<string>(
    Array.isArray(roomState?.disconnectedPlayerIds)
      ? roomState.disconnectedPlayerIds.filter((id: unknown): id is string => typeof id === 'string')
      : []
  );

  for (const rp of sdkPlayers) {
    if (!rp || typeof rp.playerId !== 'string') continue;
    const uid = rp.playerId.trim();
    if (!uid || uid.startsWith('bot_')) continue;
    const isMe = currentUser?.id === uid;
    const tableInfo = findPlayerTableInfo(uid);
    const sdkDisplayName =
      typeof rp.displayName === 'string' && rp.displayName.trim() ? rp.displayName.trim() : '';
    const sdkAvatarUrl =
      typeof rp.avatarUrl === 'string' && rp.avatarUrl.trim() ? rp.avatarUrl.trim() : '';
    const resolvedName = resolvePreferredPlayerName({
      playerId: uid,
      sdkName: sdkDisplayName,
      cachedSelfName: isMe ? currentUser?.name : undefined,
      serverName: stateNames[uid],
      seatName: tableInfo?.seatName,
    });
    const resolvedAvatar =
      sdkAvatarUrl ||
      (isMe ? currentUser?.avatar : undefined) ||
      stateAvatars[uid] ||
      tableInfo?.seatAvatar ||
      undefined;

    map.set(uid, {
      userId: uid,
      name: resolvedName,
      avatar: resolvedAvatar,
      isGameCreator: rp.isGameCreator === true,
      joinedAt: rp.joinedAt,
      tableId: tableInfo?.tableId,
      tableName: tableInfo?.tableName,
      isPlaying: tableInfo?.isPlaying ?? false,
      isDisconnected: disconnectedSet.has(uid),
    });
  }

  const hasLiveSdkRoster = Array.isArray(sdkPlayers) && sdkPlayers.length > 0;
  if (!hasLiveSdkRoster) {
    const statePlayerIds: string[] = Array.isArray(roomState?.players) ? roomState.players : [];
    for (const rawId of statePlayerIds) {
      if (typeof rawId !== 'string') continue;
      const uid = rawId.trim();
      if (!uid || uid.startsWith('bot_') || map.has(uid)) continue;
      const isMe = currentUser?.id === uid;
      const tableInfo = findPlayerTableInfo(uid);
      const resolvedName = resolvePreferredPlayerName({
        playerId: uid,
        cachedSelfName: isMe ? currentUser?.name : undefined,
        serverName: stateNames[uid],
        seatName: tableInfo?.seatName,
      });
      const resolvedAvatar =
        (isMe ? currentUser?.avatar : undefined) ||
        stateAvatars[uid] ||
        tableInfo?.seatAvatar ||
        undefined;

      map.set(uid, {
        userId: uid,
        name: resolvedName,
        avatar: resolvedAvatar,
        tableId: tableInfo?.tableId,
        tableName: tableInfo?.tableName,
        isPlaying: tableInfo?.isPlaying ?? false,
        isDisconnected: disconnectedSet.has(uid),
      });
    }
  }

  for (const t of Object.values(tables)) {
    if (t.status === 'closed' || t.status === 'closing') continue;
    for (const s of t.seats) {
      if (!s.userId || s.userId.startsWith('bot_')) continue;
      const uid = s.userId;
      if (map.has(uid)) {
        const existing = map.get(uid)!;
        if (!existing.tableId) {
          existing.tableId = t.id;
          existing.tableName = t.name;
          existing.isPlaying = Boolean(s.hand && t.status === 'playing');
        }
        continue;
      }
      if (hasLiveSdkRoster && !disconnectedSet.has(uid)) {
        continue;
      }
      const isMe = currentUser?.id === uid;
      const resolvedName = resolvePreferredPlayerName({
        playerId: uid,
        cachedSelfName: isMe ? currentUser?.name : undefined,
        serverName: stateNames[uid],
        seatName: s.name,
      });
      const resolvedAvatar =
        (isMe ? currentUser?.avatar : undefined) ||
        s.avatar ||
        stateAvatars[uid] ||
        undefined;

      map.set(uid, {
        userId: uid,
        name: resolvedName,
        avatar: resolvedAvatar,
        tableId: t.id,
        tableName: t.name,
        isPlaying: Boolean(s.hand && t.status === 'playing'),
        isDisconnected: disconnectedSet.has(uid),
      });
    }
  }

  if (
    currentUser?.id &&
    (currentUser.id !== 'connecting_player' || map.size === 0) &&
    !map.has(currentUser.id)
  ) {
    const tableInfo = findPlayerTableInfo(currentUser.id);
    map.set(currentUser.id, {
      userId: currentUser.id,
      name: currentUser.name || 'Player',
      avatar: currentUser.avatar,
      isGameCreator: Boolean(currentUser.isCreator),
      tableId: tableInfo?.tableId,
      tableName: tableInfo?.tableName,
      isPlaying: tableInfo?.isPlaying ?? false,
      isDisconnected: disconnectedSet.has(currentUser.id),
    });
  }

  return Array.from(map.values());
}

export function computeRuntimeGameStatsFromState(storeState: {
  tables: Record<string, Table>;
  onlinePlayers: OnlinePlayerEntry[];
  isGameOwner: boolean;
}) {
  const allTables = Object.values(storeState.tables);
  const activeRooms = allTables.filter((t) => t.status !== 'closed');
  const liveRoundsPlayed = allTables.reduce((sum, t) => sum + (t.roundsPlayed || 0), 0);
  const liveVisits = allTables.reduce((sum, t) => sum + (t.visits || 0), 0);
  const seatedPlayers = activeRooms.reduce(
    (sum, t) => sum + t.seats.filter((s) => s.userId !== null).length,
    0
  );

  const onlinePlayersCount = storeState.onlinePlayers.length;
  const durable = latestOnlineRoomState?._privateState?.ownerAnalytics as
    | {
        totalUsersCount?: number;
        totalTokensIssued?: number;
        totalTokensClaimed?: number;
        totalTokensPurchased?: number;
        totalTokensPaidOut?: number;
        totalRefillsCount?: number;
        totalRoundsPlayed?: number;
        totalVisits?: number;
        totalTablesCreated?: number;
        syncedAtMs?: number;
        source?: 'platform_data' | 'durable_ledger';
      }
    | undefined;

  const liveTokensIssued =
    Number(latestOnlineRoomState?.totalTokensIssued) || onlinePlayersCount * DEFAULT_GAME_COINS;
  const liveTokensPurchased = Number(latestOnlineRoomState?.totalTokensPurchased) || 0;
  const liveTokensClaimed =
    typeof latestOnlineRoomState?.totalTokensClaimed === 'number'
      ? Number(latestOnlineRoomState.totalTokensClaimed)
      : Math.max(0, liveTokensIssued - liveTokensPurchased);
  const liveTokensPaidOut = Number(latestOnlineRoomState?.totalTokensPaidOut) || 0;
  const liveRefillsCount = Number(latestOnlineRoomState?.totalRefillsCount) || 0;

  const totalUsersCount = Math.max(Number(durable?.totalUsersCount) || 0, onlinePlayersCount);
  const tokensPurchased = Math.max(Number(durable?.totalTokensPurchased) || 0, liveTokensPurchased);
  const durableClaimed =
    typeof durable?.totalTokensClaimed === 'number'
      ? Number(durable.totalTokensClaimed)
      : Math.max(0, (Number(durable?.totalTokensIssued) || 0) - tokensPurchased);
  const tokensClaimed = Math.max(durableClaimed, liveTokensClaimed);
  const tokensIssued = Math.max(
    Number(durable?.totalTokensIssued) || 0,
    liveTokensIssued,
    tokensClaimed + tokensPurchased
  );
  const tokensPaidOut = Math.max(Number(durable?.totalTokensPaidOut) || 0, liveTokensPaidOut);
  const totalRefillsCount = Math.max(Number(durable?.totalRefillsCount) || 0, liveRefillsCount);
  const totalRoundsPlayed = Math.max(Number(durable?.totalRoundsPlayed) || 0, liveRoundsPlayed);
  const totalVisits = Math.max(Number(durable?.totalVisits) || 0, liveVisits);
  const totalTablesCreated = Number(durable?.totalTablesCreated) || 0;
  const houseDistributedTokens = tokensIssued + tokensPaidOut;

  return {
    gameId: RANDSEED_GAME_ID,
    slug: GAME_SLUG,
    rulesVersion: ROYAL_BLACKJACK_RULES_VERSION,
    uptimeSeconds: Math.max(1, Math.floor((Date.now() - sessionStartedAtMs) / 1000)),
    activeRoomsCount: activeRooms.length,
    seatedPlayersCount: seatedPlayers,
    totalRoundsPlayed,
    totalVisits,
    totalUsersCount,
    totalTablesCreated,
    houseDistributedTokens,
    tokensIssued,
    tokensClaimed,
    tokensPurchased,
    tokensPaidOut,
    totalRefillsCount,
    analyticsSource: durable?.source || 'durable_ledger',
    analyticsSyncedAtMs: Number(durable?.syncedAtMs) || 0,
    isCreator: Boolean(storeState.isGameOwner),
    isGameOwner: Boolean(storeState.isGameOwner),
    rooms: activeRooms.map((r) => ({
      id: r.id,
      name: r.name,
      mode: r.settings.mode || 'regular',
      status: r.status,
      roundsPlayed: r.roundsPlayed,
      visits: r.visits,
      seatedPlayers: r.seats.filter((s) => s.userId !== null).length,
      maxSeats: r.settings.maxSeats,
    })),
  };
}
