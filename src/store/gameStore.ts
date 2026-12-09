import { create } from 'zustand';
import {
  getRandseedCurrentPlayerProfile,
  getRandseedOnlinePlayers,
  getRandseedRoomError,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  isHostedRandseedPlatform,
  isRandseedRoomConnected,
  markRandseedGameReady,
  matchRandseedRoom,
  readyRandseedRoom,
  sendRandseedRoomAction,
  type RoomPlayer,
} from '../lib/randseedRuntime';
import { isSnapshotGameOver } from '../lib/randseed/actionConcurrency';
import type { RoomSnapshot } from '@randseed/game-sdk';
import {
  invalidateRandseedAgentObservation,
  registerAgentStoreAccessor,
} from '../lib/randseedAgentBridge';
import {
  DEFAULT_GAME_COINS,
  type PrivateSessionSettlement,
  type User,
} from '../types/blackjack';
import { createEmptyPersonalArchive } from './game/archiveParsers';
import { createGameplayActions } from './game/gameplayActions';
import { createHostAndSessionActions } from './game/hostAndSessionActions';
import {
  getClientPersistedAccount,
  getLastClientPersistedAccount,
  saveClientPersistedAccount,
} from './game/localPreviewAccountCache';
import {
  buildOnlinePlayersList,
  computeRuntimeGameStatsFromState,
  setLatestOnlineRoomState,
} from './game/onlineRosterAndStats';
import { resolvePreferredPlayerName } from './game/playerNameResolver';
import {
  buildRoomPlayersStatePatch,
  syncLocalPreviewProfileIfNeeded,
} from './game/roomPlayersUpdater';
import {
  appendMatchSettledRoundsIfNew,
  appendRoundRecordIfNew,
} from './game/roundRecordMergers';
import {
  createInitialBootstrapTable1,
  mapAllRoomTablesFromSnapshot,
  unwrapOnlineRoomState,
} from './game/snapshotMappers';
import {
  canSubmitRoomAction,
  isPrivateSessionRegularTable,
  isPrivateTableLockedForUser,
  type ActionOutcome,
  type GameStore,
  type PurchaseFeedbackNotice,
} from './game/storeTypes';

export * from '../types/blackjack';
export {
  canSubmitRoomAction,
  isPrivateSessionRegularTable,
  isPrivateTableLockedForUser,
  type ActionOutcome,
  type GameStore,
};

let archiveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let archiveWarmupTimer: ReturnType<typeof setTimeout> | null = null;
const seenSettledRoundIdsForArchive = new Set<string>();

export function getRuntimeGameStats() {
  return computeRuntimeGameStatsFromState(useGameStore.getState());
}

export const useGameStore = create<GameStore>((set, get) => {
  let lastAppliedRoomSnapshotSig = '';
  let lastSentWalletRestoreKey = '';
  const isHostedRandseedEnv = isHostedRandseedPlatform();

  const applyOnlineRoomSnapshot = (
    rawRoomState: Record<string, any>,
    allocation?: { roomId: string; playerId: string },
    roomPlayers?: RoomPlayer[],
    snapshot?: RoomSnapshot
  ) => {
    const roomState = unwrapOnlineRoomState(rawRoomState);
    if (!roomState || !Array.isArray(roomState.seats)) {
      return;
    }

    const sdkPlayers = roomPlayers ?? getRandseedOnlinePlayers();
    const rawServerPlayerNames: Record<string, string> =
      roomState.playerNames && typeof roomState.playerNames === 'object'
        ? { ...roomState.playerNames }
        : {};
    roomState.playerNames = { ...rawServerPlayerNames };
    roomState.playerAvatars =
      roomState.playerAvatars && typeof roomState.playerAvatars === 'object'
        ? { ...roomState.playerAvatars }
        : {};

    const sdkRosterById = new Map<string, RoomPlayer>();
    if (Array.isArray(sdkPlayers)) {
      for (const rp of sdkPlayers) {
        if (!rp || typeof rp.playerId !== 'string' || !rp.playerId.trim()) continue;
        const pid = rp.playerId.trim();
        sdkRosterById.set(pid, rp);
        roomState.playerNames[pid] = resolvePreferredPlayerName({
          playerId: pid,
          sdkName: rp.displayName,
          serverName: rawServerPlayerNames[pid],
        });
        if (typeof rp.avatarUrl === 'string' && rp.avatarUrl.trim()) {
          roomState.playerAvatars[pid] = rp.avatarUrl.trim();
        }
      }
    }
    for (const pid of Object.keys(rawServerPlayerNames)) {
      if (sdkRosterById.has(pid)) continue;
      roomState.playerNames[pid] = resolvePreferredPlayerName({
        playerId: pid,
        serverName: rawServerPlayerNames[pid],
      });
    }

    setLatestOnlineRoomState(roomState);

    const current = get().currentUser;
    const resolvedId =
      allocation?.playerId ||
      (typeof roomState._privateState?.playerId === 'string' && roomState._privateState.playerId) ||
      (typeof roomState.self?.playerId === 'string' && roomState.self.playerId) ||
      current?.id ||
      '';
    if (!resolvedId) {
      return;
    }

    const isSameIdentity = Boolean(
      current?.id && current.id !== 'connecting_player' && current.id === resolvedId
    );
    const sameIdentityUser = isSameIdentity ? current : null;

    const myRosterProfile =
      sdkRosterById.get(resolvedId) || getRandseedCurrentPlayerProfile(resolvedId);
    const confirmedOwner = Boolean(
      (isSameIdentity && get().isGameOwner) ||
        myRosterProfile?.isGameCreator === true ||
        roomState._privateState?.isGameOwner === true
    );

    const rolloverPending = isSnapshotGameOver(snapshot ?? getRandseedRoomSnapshot());
    if (rolloverPending) {
      void readyRandseedRoom().catch(() => {});
    }

    const viewRev = Number(roomState.viewRev || 0);
    if (viewRev > 0 && get().roomStatus === 'connected' && isSameIdentity) {
      const rosterSig = Array.isArray(sdkPlayers)
        ? sdkPlayers
            .map(
              (rp) =>
                `${rp.playerId}:${rp.displayName ?? ''}:${rp.avatarUrl ?? ''}:${
                  rp.isGameCreator === true ? '1' : '0'
                }`
            )
            .join(',')
        : '';
      const disconnectedSig = Array.isArray(roomState.disconnectedPlayerIds)
        ? roomState.disconnectedPlayerIds.join(',')
        : '';
      const oa = roomState._privateState?.ownerAnalytics;
      const ownerAnalyticsSig = `${Number(oa?.syncedAtMs || 0)}:${Number(oa?.totalTokensClaimed || 0)}:${Number(oa?.totalTokensPurchased || 0)}`;
      const claimDaySig = String(roomState._privateState?.lastDailyClaimDay || '');
      const purchaseFeedbackSig = Array.isArray(roomState._privateState?.recentPurchaseFeedback)
        ? (
            roomState._privateState.recentPurchaseFeedback as Array<{
              requestId?: string;
              status?: string;
              timestamp?: number;
            }>
          )
            .slice(0, 4)
            .map((f) => `${f.requestId ?? ''}:${f.status ?? ''}:${f.timestamp ?? 0}`)
            .join(',')
        : '';
      const snapSig = `${roomState.matchId ?? ''}:${roomState.matchSeq ?? 0}:${viewRev}:${rolloverPending ? '1' : '0'}:${resolvedId}:${confirmedOwner ? '1' : '0'}:${ownerAnalyticsSig}:${claimDaySig}:${purchaseFeedbackSig}:${rosterSig}:${disconnectedSig}`;
      if (snapSig === lastAppliedRoomSnapshotSig) {
        return;
      }
      lastAppliedRoomSnapshotSig = snapSig;
    } else {
      lastAppliedRoomSnapshotSig = '';
    }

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
    const previousSameUserClaimDay = isSameIdentity ? get().lastDailyClaimDay : null;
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
      persistedClientAcct &&
      typeof persistedClientAcct.balance === 'number' &&
      persistedClientAcct.balance >= 0 &&
      persistedClientAcct.balance !== DEFAULT_GAME_COINS;

    const effectiveBalance = walletSyncUnverified
      ? typeof persistedClientAcct?.balance === 'number' && persistedClientAcct.balance >= 0
        ? persistedClientAcct.balance
        : sameIdentityUser?.balance ?? 0
      : shouldRestoreFromClientCache
      ? persistedClientAcct!.balance
      : serverBalance;

    if (
      !isHostedRandseedEnv &&
      !walletSyncUnverified &&
      (shouldRestoreFromClientCache || (cachedLastDailyClaimDay && !serverLastDailyClaimDay))
    ) {
      const restoreKey = `${roomState.matchId || 'room'}:${resolvedId}:${shouldRestoreFromClientCache ? persistedClientAcct!.balance : 'bal'}:${cachedLastDailyClaimDay || ''}`;
      if (lastSentWalletRestoreKey !== restoreKey) {
        lastSentWalletRestoreKey = restoreKey;
        setTimeout(() => {
          if (!isRandseedRoomConnected()) return;
          void sendRandseedRoomAction({
            action: 'sync_profile',
            name: resolvedName,
            ...(resolvedAvatar && resolvedAvatar.length <= 4096 ? { avatar: resolvedAvatar } : {}),
            ...(shouldRestoreFromClientCache
              ? { restoredWalletCoins: persistedClientAcct!.balance }
              : {}),
            ...(cachedLastDailyClaimDay && !serverLastDailyClaimDay
              ? { restoredLastDailyClaimDay: cachedLastDailyClaimDay }
              : {}),
          }).catch(() => false);
        }, 50);
      }
    }

    const syncedUser: User = {
      id: resolvedId,
      name: resolvedName,
      avatar: resolvedAvatar,
      balance: effectiveBalance,
      bonusBalance: sameIdentityUser?.bonusBalance ?? 0,
      role: confirmedOwner ? 'creator' : 'player',
      isCreator: confirmedOwner,
    };

    const nextTables = mapAllRoomTablesFromSnapshot(roomState, get().tables);

    let updatedRecords = isSameIdentity ? get().gameRecords : [];
    if (persistedClientAcct?.records && persistedClientAcct.records.length > 0) {
      const existingIds = new Set(updatedRecords.map((r) => r.id));
      for (const cachedRec of persistedClientAcct.records) {
        if (cachedRec?.id && !existingIds.has(cachedRec.id)) {
          existingIds.add(cachedRec.id);
          updatedRecords = [...updatedRecords, cachedRec];
        }
      }
    }
    for (const t of Object.values(nextTables)) {
      updatedRecords = appendRoundRecordIfNew(updatedRecords, t, resolvedId);
    }
    updatedRecords = appendMatchSettledRoundsIfNew(
      updatedRecords,
      roomState.matchSettledRounds,
      resolvedId
    );

    if (!walletSyncUnverified) {
      saveClientPersistedAccount(syncedUser, updatedRecords, resolvedLastDailyClaimDay);
    }

    const hasAuthoritativeUnlocks = Array.isArray(roomState._privateState?.unlockedTableIds);
    const nextUnlocked: Record<string, boolean> = hasAuthoritativeUnlocks
      ? {}
      : { ...get().unlockedTableIds };
    if (hasAuthoritativeUnlocks) {
      for (const tid of roomState._privateState.unlockedTableIds as string[]) {
        if (typeof tid === 'string' && tid) {
          nextUnlocked[tid] = true;
        }
      }
    }
    for (const t of Object.values(nextTables)) {
      if (t.houseId === resolvedId) {
        nextUnlocked[t.id] = true;
      }
    }

    const onlinePlayers = buildOnlinePlayersList(nextTables, syncedUser, sdkPlayers, roomState);
    const curActive = get().activeTableId;
    const nextActiveId =
      curActive && (!nextTables[curActive] || nextTables[curActive].status === 'closed')
        ? null
        : curActive;

    const disconnectedPlayerIds: string[] = Array.isArray(roomState.disconnectedPlayerIds)
      ? roomState.disconnectedPlayerIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];

    let detectedNewSettledRound = false;
    for (const t of Object.values(nextTables)) {
      const roundId = t.lastRoundSummary?.roundId;
      if (roundId && !seenSettledRoundIdsForArchive.has(roundId)) {
        seenSettledRoundIdsForArchive.add(roundId);
        if (get().personalArchiveLastFetchedAt !== null) {
          detectedNewSettledRound = true;
        }
      }
    }

    const recentPrivateSettlements: PrivateSessionSettlement[] = Array.isArray(
      roomState._privateState?.recentPrivateSettlements
    )
      ? (roomState._privateState.recentPrivateSettlements as PrivateSessionSettlement[])
      : get().recentPrivateSettlements;
    const recentPurchaseFeedback: PurchaseFeedbackNotice[] = Array.isArray(
      roomState._privateState?.recentPurchaseFeedback
    )
      ? (roomState._privateState.recentPurchaseFeedback as PurchaseFeedbackNotice[])
      : get().recentPurchaseFeedback;

    set({
      currentUser: syncedUser,
      lastDailyClaimDay: resolvedLastDailyClaimDay,
      isGameOwner: confirmedOwner,
      tables: nextTables,
      gameRecords: updatedRecords,
      onlinePlayers,
      disconnectedPlayerIds,
      unlockedTableIds: nextUnlocked,
      recentPrivateSettlements,
      recentPurchaseFeedback,
      activeTableId: nextActiveId,
      roomStatus: 'connected',
      roomError: null,
      hasAuthoritativeSnapshot: true,
      isMatchRolloverPending: rolloverPending,
    });
    markRandseedGameReady();
    invalidateRandseedAgentObservation();

    if (get().personalArchiveStatus === 'idle') {
      if (!archiveWarmupTimer) {
        archiveWarmupTimer = setTimeout(() => {
          archiveWarmupTimer = null;
          if (get().personalArchiveStatus === 'idle') {
            get().fetchPersonalArchive().catch(() => {});
          }
        }, 1000);
      }
    } else if (detectedNewSettledRound) {
      if (archiveRefreshTimer) clearTimeout(archiveRefreshTimer);
      archiveRefreshTimer = setTimeout(() => {
        archiveRefreshTimer = null;
        get().fetchPersonalArchive(true).catch(() => {});
      }, 600);
    }
  };

  const connectAndSyncRoom = async (fallbackName = 'Player', fallbackAvatar?: string) => {
    const res = await matchRandseedRoom(
      (roomState, allocation, snapshot, players) => {
        applyOnlineRoomSnapshot(roomState, allocation, players, snapshot);
      },
      (players) => {
        set((state) => buildRoomPlayersStatePatch(state, players));
      }
    );

    if (!res) return;

    if (
      res.snapshot?.state &&
      typeof res.snapshot.state === 'object' &&
      !Array.isArray(res.snapshot.state)
    ) {
      applyOnlineRoomSnapshot(
        res.snapshot.state as Record<string, any>,
        res.allocation,
        res.players,
        res.snapshot
      );
    }

    syncLocalPreviewProfileIfNeeded(get().currentUser, fallbackName, fallbackAvatar);
  };

  const lastCachedAccount = getLastClientPersistedAccount();
  const initialBootstrapUser: User = {
    id: lastCachedAccount?.userId || 'connecting_player',
    name: lastCachedAccount?.name || 'Player',
    avatar: lastCachedAccount?.avatar,
    balance:
      typeof lastCachedAccount?.balance === 'number' && lastCachedAccount.balance >= 0
        ? lastCachedAccount.balance
        : DEFAULT_GAME_COINS,
    bonusBalance: 0,
    role: lastCachedAccount?.isCreator ? 'creator' : 'player',
    isCreator: Boolean(lastCachedAccount?.isCreator),
  };

  return {
    currentUser: initialBootstrapUser,
    lastDailyClaimDay: lastCachedAccount?.lastDailyClaimDay ?? null,
    isGameOwner: Boolean(lastCachedAccount?.isCreator),
    tables: { table_1: createInitialBootstrapTable1() },
    activeTableId: null,
    gameRecords: lastCachedAccount?.records || [],
    onlinePlayers: [],
    disconnectedPlayerIds: [],
    unlockedTableIds: {},
    recentPrivateSettlements: [],
    recentPurchaseFeedback: [],
    roomStatus: getRandseedRoomStatus(),
    roomError: getRandseedRoomError(),
    hasAuthoritativeSnapshot: false,
    isMatchRolloverPending: false,
    personalArchive: createEmptyPersonalArchive(),
    personalArchiveStatus: 'idle',
    personalArchiveError: null,
    personalArchiveLastFetchedAt: null,
    ...createHostAndSessionActions(set, get, { applyOnlineRoomSnapshot, connectAndSyncRoom }),
    ...createGameplayActions(set, get),
  };
});

registerAgentStoreAccessor(() => useGameStore.getState());

if (typeof window !== 'undefined') {
  queueMicrotask(() => {
    useGameStore.getState().login('Player').catch(() => {});
  });
}
