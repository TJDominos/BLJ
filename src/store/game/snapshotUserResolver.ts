import { DEFAULT_GAME_COINS, type User } from '../../types/blackjack';
import type { RoomPlayer } from '../../lib/randseedRuntime';
import { getClientPersistedAccount } from './localPreviewAccountCache';
import { resolvePreferredPlayerName } from './playerNameResolver';

export interface ResolvedSnapshotUserResult {
  syncedUser: User;
  resolvedLastDailyClaimDay: string | null;
  walletSyncUnverified: boolean;
  shouldRestoreFromClientCache: boolean;
  cachedLastDailyClaimDay: string | null;
  serverLastDailyClaimDay: string | null;
  persistedClientAcct: ReturnType<typeof getClientPersistedAccount>;
}

export function resolveSnapshotUserAndWallet(params: {
  roomState: Record<string, any>;
  rawServerPlayerNames: Record<string, string>;
  resolvedId: string;
  isSameIdentity: boolean;
  sameIdentityUser: User | null;
  previousClaimDay: string | null;
  confirmedOwner: boolean;
  myRosterProfile: RoomPlayer | null;
  isHostedRandseedEnv: boolean;
}): ResolvedSnapshotUserResult {
  const {
    roomState,
    rawServerPlayerNames,
    resolvedId,
    isSameIdentity,
    sameIdentityUser,
    previousClaimDay,
    confirmedOwner,
    myRosterProfile,
    isHostedRandseedEnv,
  } = params;

  const sdkMyName =
    typeof myRosterProfile?.displayName === 'string' && myRosterProfile.displayName.trim()
      ? myRosterProfile.displayName.trim()
      : '';
  const sdkMyAvatar =
    typeof myRosterProfile?.avatarUrl === 'string' && myRosterProfile.avatarUrl.trim()
      ? myRosterProfile.avatarUrl.trim()
      : '';

  const resolvedName = resolvePreferredPlayerName({
    playerId: resolvedId,
    sdkName: sdkMyName,
    cachedSelfName: sameIdentityUser?.name,
    serverName: rawServerPlayerNames[resolvedId],
  });

  const resolvedAvatar =
    sdkMyAvatar || roomState.playerAvatars?.[resolvedId] || sameIdentityUser?.avatar || undefined;

  roomState.playerNames[resolvedId] = resolvedName;
  if (resolvedAvatar) {
    roomState.playerAvatars[resolvedId] = resolvedAvatar;
  }

  const walletMap = (roomState.walletCoins || roomState.balances || {}) as Record<string, number>;
  const balMap = (roomState.balances || {}) as Record<string, number>;
  const serverBalance =
    typeof walletMap[resolvedId] === 'number'
      ? walletMap[resolvedId]
      : typeof balMap[resolvedId] === 'number'
      ? balMap[resolvedId]
      : sameIdentityUser?.balance ?? DEFAULT_GAME_COINS;

  const walletSyncUnverified = roomState._privateState?.walletSyncState === 'unverified';
  const durableLoaded = Boolean(roomState.durableWalletLoadedByPlayer?.[resolvedId]);
  const persistedClientAcct = getClientPersistedAccount(resolvedId);
  const serverLastDailyClaimDay =
    typeof roomState._privateState?.lastDailyClaimDay === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(roomState._privateState.lastDailyClaimDay)
      ? (roomState._privateState.lastDailyClaimDay as string)
      : null;
  const cachedLastDailyClaimDay =
    typeof persistedClientAcct?.lastDailyClaimDay === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(persistedClientAcct.lastDailyClaimDay)
      ? persistedClientAcct.lastDailyClaimDay
      : null;
  const previousSameUserClaimDay = isSameIdentity ? previousClaimDay : null;
  const resolvedLastDailyClaimDay =
    serverLastDailyClaimDay && cachedLastDailyClaimDay
      ? serverLastDailyClaimDay >= cachedLastDailyClaimDay
        ? serverLastDailyClaimDay
        : cachedLastDailyClaimDay
      : serverLastDailyClaimDay || cachedLastDailyClaimDay || previousSameUserClaimDay || null;

  const shouldRestoreFromClientCache =
    !isHostedRandseedEnv &&
    !walletSyncUnverified &&
    !durableLoaded &&
    serverBalance === DEFAULT_GAME_COINS &&
    Boolean(persistedClientAcct) &&
    typeof persistedClientAcct?.balance === 'number' &&
    persistedClientAcct.balance >= 0 &&
    persistedClientAcct.balance !== DEFAULT_GAME_COINS;

  const effectiveBalance = walletSyncUnverified
    ? typeof persistedClientAcct?.balance === 'number' && persistedClientAcct.balance >= 0
      ? persistedClientAcct.balance
      : sameIdentityUser?.balance ?? 0
    : shouldRestoreFromClientCache
    ? persistedClientAcct!.balance
    : serverBalance;

  const syncedUser: User = {
    id: resolvedId,
    name: resolvedName,
    avatar: resolvedAvatar,
    balance: effectiveBalance,
    bonusBalance: sameIdentityUser?.bonusBalance ?? 0,
    role: confirmedOwner ? 'creator' : 'player',
    isCreator: confirmedOwner,
  };

  return {
    syncedUser,
    resolvedLastDailyClaimDay,
    walletSyncUnverified,
    shouldRestoreFromClientCache,
    cachedLastDailyClaimDay,
    serverLastDailyClaimDay,
    persistedClientAcct,
  };
}
