import { create } from 'zustand';
import {
  getCurrentRoomEpoch,
  getRandseedCurrentPlayerProfile,
  getRandseedOnlinePlayersOrNull,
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
  type RoomReplacementEvent,
} from '../lib/randseedRuntime';
import { useUIStore } from './uiStore';
import { isSnapshotGameOver } from '../lib/randseed/actionConcurrency';
import { resetGlobalRoomClockAnchor, updateGlobalRoomClockAnchor } from '../lib/roomClock';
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
import { buildAppliedRoomSnapshotSignature } from './game/snapshotSignature';
import { resolveSnapshotUserAndWallet } from './game/snapshotUserResolver';
import {
  computeHistoryPaginationPatch,
  createEmptyHistoryPaginationSlice,
} from './game/historyPaginationHelpers';
import {
  canSubmitRoomAction,
  isPrivateSessionRegularTable,
  isPrivateTableLockedForUser,
  type ActionOutcome,
  type CoinPurchaseRecord,
  type GameStore,
  type PlayerCareerRoundRecord,
  type PlayerCareerSnapshot,
  type PlayerCoinSummary,
  type PurchaseFeedbackNotice,
} from './game/storeTypes';

export * from '../types/blackjack';
export { canSubmitRoomAction, isPrivateSessionRegularTable, isPrivateTableLockedForUser };
export type {
  ActionOutcome, CoinPurchaseRecord, GameStore,
  PlayerCareerRoundRecord, PlayerCareerSnapshot, PlayerCoinSummary,
};

let archiveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let archiveWarmupTimer: ReturnType<typeof setTimeout> | null = null;
const seenSettledRoundIdsForArchive = new Set<string>();

export const getRuntimeGameStats = () => computeRuntimeGameStatsFromState(useGameStore.getState());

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
    updateGlobalRoomClockAnchor(roomState.serverTimeMs);

    const sdkPlayers = roomPlayers !== undefined ? roomPlayers : getRandseedOnlinePlayersOrNull();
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
    if (
      viewRev > 0 &&
      get().roomStatus === 'connected' &&
      get().hasAuthoritativeSnapshot &&
      isSameIdentity
    ) {
      const snapSig = buildAppliedRoomSnapshotSignature({
        roomState,
        viewRev,
        rolloverPending,
        resolvedId,
        confirmedOwner,
        roomId: allocation?.roomId,
        sdkPlayers: sdkPlayers ?? undefined,
      });
      if (snapSig === lastAppliedRoomSnapshotSig) {
        return;
      }
      lastAppliedRoomSnapshotSig = snapSig;
    } else {
      lastAppliedRoomSnapshotSig = '';
    }

    const {
      syncedUser,
      resolvedLastDailyClaimDay,
      walletSyncUnverified,
      shouldRestoreFromClientCache,
      cachedLastDailyClaimDay,
      serverLastDailyClaimDay,
      persistedClientAcct,
    } = resolveSnapshotUserAndWallet({
      roomState,
      rawServerPlayerNames,
      resolvedId,
      isSameIdentity,
      sameIdentityUser,
      previousClaimDay: get().lastDailyClaimDay,
      confirmedOwner,
      myRosterProfile,
      isHostedRandseedEnv,
    });

    if (
      !isHostedRandseedEnv &&
      !walletSyncUnverified &&
      (shouldRestoreFromClientCache || (cachedLastDailyClaimDay && !serverLastDailyClaimDay))
    ) {
      const restoreKey = `${allocation?.roomId || 'room'}:${roomState.matchId || 'room'}:${resolvedId}:${shouldRestoreFromClientCache ? persistedClientAcct!.balance : 'bal'}:${cachedLastDailyClaimDay || ''}`;
      if (lastSentWalletRestoreKey !== restoreKey) {
        lastSentWalletRestoreKey = restoreKey;
        const restoreEpoch = getCurrentRoomEpoch();
        setTimeout(() => {
          if (getCurrentRoomEpoch() !== restoreEpoch || !isRandseedRoomConnected()) return;
          void sendRandseedRoomAction({
            action: 'sync_profile',
            name: syncedUser.name,
            ...(syncedUser.avatar && syncedUser.avatar.length <= 4096
              ? { avatar: syncedUser.avatar }
              : {}),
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

    const hasLiveRoster = Array.isArray(sdkPlayers);
    const onlinePlayers = hasLiveRoster ? buildOnlinePlayersList(nextTables, syncedUser, sdkPlayers, roomState) : [];
    const onlinePlayersCount = hasLiveRoster ? onlinePlayers.length : null;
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
      : isSameIdentity
      ? get().recentPurchaseFeedback
      : [];
    const historyPatch = computeHistoryPaginationPatch({
      prev: get(),
      privateState: roomState._privateState,
      isSameIdentity,
    });

    const liveStatus = getRandseedRoomStatus();
    const isTerminalStatus = liveStatus === 'closed' || liveStatus === 'error';
    set({
      currentUser: syncedUser,
      lastDailyClaimDay: resolvedLastDailyClaimDay,
      walletSyncState: walletSyncUnverified ? 'unverified' : 'verified',
      isGameOwner: confirmedOwner,
      tables: nextTables,
      gameRecords: updatedRecords,
      onlinePlayers,
      onlinePlayersCount,
      disconnectedPlayerIds,
      unlockedTableIds: nextUnlocked,
      recentPrivateSettlements,
      recentPurchaseFeedback,
      ...historyPatch,
      activeTableId: nextActiveId,
      activeRoomId: allocation?.roomId ?? get().activeRoomId,
      roomEpoch: getCurrentRoomEpoch(),
      roomStatus: liveStatus,
      roomError: isTerminalStatus ? get().roomError : null,
      hasAuthoritativeSnapshot: !isTerminalStatus,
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

  const resetSnapshotSignature = () => {
    lastAppliedRoomSnapshotSig = '';
  };

  const handleRoomReplaced = (event: RoomReplacementEvent) => {
    lastAppliedRoomSnapshotSig = '';
    lastSentWalletRestoreKey = '';
    resetGlobalRoomClockAnchor();
    seenSettledRoundIdsForArchive.clear();
    if (archiveRefreshTimer) {
      clearTimeout(archiveRefreshTimer);
      archiveRefreshTimer = null;
    }
    useUIStore.getState().resetTransientTableState();
    set((state) => ({
      activeRoomId: event.nextRoomId,
      roomEpoch: event.roomEpoch,
      tables: {},
      activeTableId: null,
      onlinePlayers: [],
      onlinePlayersCount: null,
      disconnectedPlayerIds: [],
      unlockedTableIds: {},
      recentPrivateSettlements: [],
      recentPurchaseFeedback: [],
      ...createEmptyHistoryPaginationSlice(),
      hasAuthoritativeSnapshot: false,
      isMatchRolloverPending: false,
      walletSyncState: 'verified',
      roomError: null,
      ...(isHostedRandseedEnv
        ? {
            isGameOwner: false,
            currentUser: state.currentUser
              ? { ...state.currentUser, id: 'connecting_player', name: 'Player', avatar: undefined, role: 'player', isCreator: false }
              : null,
          }
        : {}),
    }));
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

  const lastCachedAccount = isHostedRandseedEnv ? null : getLastClientPersistedAccount();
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
    walletSyncState: 'verified',
    isGameOwner: Boolean(lastCachedAccount?.isCreator),
    tables: { table_1: createInitialBootstrapTable1() },
    activeTableId: null,
    gameRecords: lastCachedAccount?.records || [],
    onlinePlayers: [],
    onlinePlayersCount: null,
    disconnectedPlayerIds: [],
    unlockedTableIds: {},
    recentPrivateSettlements: [],
    recentPurchaseFeedback: [],
    ...createEmptyHistoryPaginationSlice(),
    roomStatus: getRandseedRoomStatus(),
    roomError: getRandseedRoomError(),
    activeRoomId: null,
    roomEpoch: getCurrentRoomEpoch(),
    hasAuthoritativeSnapshot: false,
    isMatchRolloverPending: false,
    personalArchive: createEmptyPersonalArchive(),
    personalArchiveStatus: 'idle',
    personalArchiveError: null,
    personalArchiveLastFetchedAt: null,
    ...createHostAndSessionActions(set, get, {
      applyOnlineRoomSnapshot,
      connectAndSyncRoom,
      handleRoomReplaced,
      resetSnapshotSignature,
    }),
    ...createGameplayActions(set, get),
  };
});

registerAgentStoreAccessor(() => useGameStore.getState());

if (typeof window !== 'undefined') {
  queueMicrotask(() => {
    useGameStore.getState().login('Player').catch(() => {});
  });
}
