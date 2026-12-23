import {
  disconnectRandseedRoom,
  fetchAllRandseedMatchHistory,
  getRandseedCurrentPlayerProfile,
  getRandseedOnlinePlayersOrNull,
  getRandseedRoomAllocation,
  getRandseedRoomError,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  initRandseedRuntime,
  isHostedRandseedPlatform,
  isRandseedRoomConnected,
  isRandseedRoomIdlePaused,
  onRandseedRoomReplaced,
  onRandseedRoomStatusChange,
  refreshRandseedRoomSnapshot,
  sendRandseedRoomAction,
  sendRandseedRoomActionConfirmed,
  type RoomPlayer,
  type RoomReplacementEvent,
} from '../../lib/randseedRuntime';
import type { RoomSnapshot } from '@randseed/game-sdk';
import type { TableSettings } from '../../types/blackjack';
import { buildPersonalArchiveFromEntries } from './archiveParsers';
import { fetchLocalPreviewOwnerStatus } from './localPreviewAccountCache';
import { getLatestOnlineRoomState } from './onlineRosterAndStats';
import { isSendableRealPlayerName } from './playerNameResolver';
import type { ActionOutcome, GameStore } from './storeTypes';

type SetFn = (
  partial: Partial<GameStore> | ((state: GameStore) => Partial<GameStore>)
) => void;
type GetFn = () => GameStore;

let roomListenersRegistered = false;
let loginInFlight: Promise<void> | null = null;
let ownerStatusInFlight: Promise<boolean> | null = null;
let archiveFetchInFlight: Promise<void> | null = null;

export function createHostAndSessionActions(
  set: SetFn,
  get: GetFn,
  deps: {
    applyOnlineRoomSnapshot: (
      rawRoomState: Record<string, any>,
      allocation?: { roomId: string; playerId: string },
      roomPlayers?: RoomPlayer[],
      snapshot?: RoomSnapshot
    ) => void;
    connectAndSyncRoom: (fallbackName?: string, fallbackAvatar?: string) => Promise<void>;
    handleRoomReplaced: (event: RoomReplacementEvent) => void;
    resetSnapshotSignature: () => void;
  }
) {
  const dispatchOnlineAction = async (actionData: Record<string, any>): Promise<boolean> =>
    isRandseedRoomConnected() ? sendRandseedRoomAction(actionData) : false;

  const dispatchConfirmedOnlineAction = (actionData: Record<string, any>): Promise<ActionOutcome> =>
    sendRandseedRoomActionConfirmed(actionData);

  const applyStatusPatch = (status: GameStore['roomStatus'], error: string | null) => {
    if (status !== 'connected') {
      deps.resetSnapshotSignature();
    }
    const clearProfile = status === 'error' || status === 'idle';
    set((state) => ({
      roomStatus: status,
      roomError: error,
      ...(status !== 'connected'
        ? {
            hasAuthoritativeSnapshot: false,
            isMatchRolloverPending: false,
            onlinePlayers: [],
            onlinePlayersCount: null,
          }
        : {}),
      ...(clearProfile && isHostedRandseedPlatform()
        ? {
            isGameOwner: false,
            currentUser: state.currentUser
              ? { ...state.currentUser, id: 'connecting_player', name: 'Player', avatar: undefined, role: 'player', isCreator: false }
              : null,
          }
        : {}),
    }));
  };

  return {
    fetchGameOwnerStatus: async (): Promise<boolean> => {
      if (ownerStatusInFlight) {
        return ownerStatusInFlight;
      }
      ownerStatusInFlight = (async () => {
        try {
          const metaOwner =
            typeof document !== 'undefined'
              ? (
                  document.querySelector('meta[name="randseed-game-owner"]')?.getAttribute('content') ||
                  document.querySelector('meta[name="randseed-is-owner"]')?.getAttribute('content') ||
                  ''
                )
                  .trim()
                  .toLowerCase()
              : '';
          if (metaOwner === 'true' || metaOwner === '1') {
            set((state) => ({
              isGameOwner: true,
              currentUser: state.currentUser
                ? { ...state.currentUser, role: 'creator', isCreator: true }
                : null,
            }));
            return true;
          }

          if (isHostedRandseedPlatform()) {
            const sdkSelf = getRandseedCurrentPlayerProfile(get().currentUser?.id);
            return Boolean(
              get().isGameOwner ||
                sdkSelf?.isGameCreator === true ||
                getLatestOnlineRoomState()?._privateState?.isGameOwner === true
            );
          }

          const localConfirmed = await fetchLocalPreviewOwnerStatus();
          if (localConfirmed === null) {
            return Boolean(get().isGameOwner);
          }
          set((state) => {
            const sdkSelf = getRandseedCurrentPlayerProfile(state.currentUser?.id);
            const nextOwner = Boolean(
              state.isGameOwner ||
                localConfirmed ||
                sdkSelf?.isGameCreator === true ||
                getLatestOnlineRoomState()?._privateState?.isGameOwner === true
            );
            return {
              isGameOwner: nextOwner,
              currentUser: state.currentUser
                ? {
                    ...state.currentUser,
                    role: nextOwner ? 'creator' : 'player',
                    isCreator: nextOwner,
                  }
                : null,
            };
          });
          return Boolean(get().isGameOwner);
        } catch {
          return Boolean(get().isGameOwner);
        } finally {
          ownerStatusInFlight = null;
        }
      })();
      return ownerStatusInFlight;
    },

    fetchPersonalArchive: async (force = false): Promise<void> => {
      const state = get();
      if (archiveFetchInFlight) {
        return archiveFetchInFlight;
      }
      if (
        !force &&
        state.personalArchiveStatus === 'loaded' &&
        state.personalArchiveLastFetchedAt &&
        Date.now() - state.personalArchiveLastFetchedAt < 5000
      ) {
        return;
      }

      archiveFetchInFlight = (async () => {
        set({
          personalArchiveStatus: 'loading',
          personalArchiveError: null,
        });
        const res = await fetchAllRandseedMatchHistory({
          pageSize: 100,
          maxPages: force ? 50 : 20,
        });
        if (res.error) {
          set({
            personalArchiveStatus: 'error',
            personalArchiveError: res.error,
          });
          return;
        }

        const currentUserId = get().currentUser?.id;
        const parsed = buildPersonalArchiveFromEntries(res.items, currentUserId);
        set({
          personalArchive: parsed,
          personalArchiveStatus: 'loaded',
          personalArchiveError: null,
          personalArchiveLastFetchedAt: Date.now(),
        });
      })().finally(() => {
        archiveFetchInFlight = null;
      });

      return archiveFetchInFlight;
    },

    login: async (
      name: string,
      _overrideUserId?: string,
      avatar?: string,
      _isCreator?: boolean
    ): Promise<void> => {
      if (loginInFlight) return loginInFlight;
      const liveStatus = getRandseedRoomStatus();
      if (liveStatus === 'connected' || liveStatus === 'connecting' || liveStatus === 'matching') {
        return;
      }

      const run = (async () => {
        if (!roomListenersRegistered) {
          roomListenersRegistered = true;
          onRandseedRoomStatusChange((status, error) => applyStatusPatch(status, error));
          onRandseedRoomReplaced((event) => deps.handleRoomReplaced(event));
        }

        void initRandseedRuntime().catch(() => null);
        void get().fetchGameOwnerStatus().catch(() => false);

        const effectiveName = (name && name !== 'Player' ? name : '') || 'Player';
        await deps.connectAndSyncRoom(effectiveName, avatar || undefined);
      })().finally(() => {
        if (loginInFlight === run) {
          loginInFlight = null;
        }
      });

      loginInFlight = run;
      return run;
    },

    disconnectRoom: (): void => {
      loginInFlight = null;
      disconnectRandseedRoom();
      applyStatusPatch('idle', null);
    },

    reconnectRoom: async (): Promise<void> => {
      const curStatus = getRandseedRoomStatus();
      if (
        curStatus === 'reconnecting' ||
        curStatus === 'connecting' ||
        curStatus === 'matching' ||
        (curStatus === 'idle' && isRandseedRoomIdlePaused())
      ) {
        return;
      }
      if (curStatus === 'closed') {
        disconnectRandseedRoom();
      }
      const cur = get().currentUser;
      await deps.connectAndSyncRoom(cur?.name || 'Player', cur?.avatar);
    },

    syncStateFromServer: async (): Promise<void> => {
      const status = getRandseedRoomStatus();
      const error = getRandseedRoomError();

      if (status !== get().roomStatus || error !== get().roomError) {
        applyStatusPatch(status, error);
      }

      if (status === 'reconnecting' || status === 'connecting' || status === 'matching') {
        return;
      }

      if (status === 'error' || status === 'closed') {
        return;
      }

      if (status === 'idle') {
        if (!loginInFlight && !isRandseedRoomIdlePaused()) {
          await get().reconnectRoom();
        }
        return;
      }

      if (status === 'connected') {
        const refreshRes = await refreshRandseedRoomSnapshot();
        if (refreshRes.disconnected) {
          const postStatus = getRandseedRoomStatus();
          if (postStatus === 'idle' && !loginInFlight && !isRandseedRoomIdlePaused()) {
            await get().reconnectRoom();
          }
          return;
        }
      }

      const allocation = getRandseedRoomAllocation();
      const snapshot = getRandseedRoomSnapshot();
      if (
        !isRandseedRoomConnected() ||
        !allocation?.roomId ||
        !allocation?.playerId ||
        !snapshot?.state ||
        typeof snapshot.state !== 'object' ||
        Array.isArray(snapshot.state)
      ) {
        return;
      }

      const players = getRandseedOnlinePlayersOrNull();
      deps.applyOnlineRoomSnapshot(
        snapshot.state as Record<string, any>,
        allocation,
        players ?? undefined,
        snapshot
      );
    },

    setCreatorIdentity: async (isCreator: boolean, creatorName?: string): Promise<void> => {
      const current = get().currentUser;
      if (!current) return;
      if (isCreator) {
        const isOwner = await get().fetchGameOwnerStatus();
        if (!isOwner) return;
        const nextName = creatorName || current.name || 'Creator';
        if (!isHostedRandseedPlatform()) {
          await dispatchOnlineAction({
            action: 'sync_profile',
            name: nextName,
            ...(current.avatar ? { avatar: current.avatar } : {}),
          });
        }
        set((state) => ({
          isGameOwner: true,
          currentUser: state.currentUser
            ? { ...state.currentUser, name: nextName, role: 'creator', isCreator: true }
            : null,
        }));
      } else {
        get().exitPublisherMode();
      }
    },

    verifyPublisher: async (): Promise<boolean> => {
      return get().fetchGameOwnerStatus();
    },

    exitPublisherMode: () => {
      set((state) => ({
        isGameOwner: false,
        currentUser: state.currentUser
          ? { ...state.currentUser, role: 'player', isCreator: false }
          : null,
      }));
    },

    createTable: async (settings: TableSettings, liquidity: number): Promise<string> => {
      const user = get().currentUser;
      if (!user) {
        throw new Error('Player session is not ready yet. Please wait a moment and try again.');
      }

      const newTableId = `table_${Math.random().toString(36).slice(2, 11)}`;
      const includeLocalHostProfile =
        !isHostedRandseedPlatform() && isSendableRealPlayerName(user.name, user.id);
      const safeName = includeLocalHostProfile ? user.name.trim().slice(0, 120) : undefined;
      const safeAvatar =
        includeLocalHostProfile &&
        typeof user.avatar === 'string' &&
        user.avatar.length > 0 &&
        user.avatar.length <= 4096
          ? user.avatar
          : undefined;
      const safeLiquidity = Number.isFinite(Number(liquidity))
        ? Math.max(0, Math.round(Number(liquidity)))
        : 0;
      const cleanSettings = JSON.parse(JSON.stringify(settings));

      const dispatchRes = await dispatchConfirmedOnlineAction({
        action: 'create_table',
        tableId: newTableId,
        settings: cleanSettings,
        liquidity: safeLiquidity,
        ...(safeName ? { playerName: safeName } : {}),
        ...(safeAvatar ? { playerAvatar: safeAvatar } : {}),
      });

      await get().syncStateFromServer();

      if (!dispatchRes.ok && !get().tables[newTableId]) {
        throw new Error(dispatchRes.error || 'Failed to create custom table.');
      }

      const waitStart = Date.now();
      while (Date.now() - waitStart < 6000) {
        if (get().tables[newTableId]) break;
        await get().syncStateFromServer();
        if (get().tables[newTableId]) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      if (!get().tables[newTableId]) {
        throw new Error(
          'Custom table was not confirmed by the room server in time. Please try again.'
        );
      }

      set((state) => ({
        activeTableId: newTableId,
        unlockedTableIds: { ...state.unlockedTableIds, [newTableId]: true },
      }));
      return newTableId;
    },

    verifyTableCode: async (tableId: string, tableCode: string): Promise<boolean> => {
      const table = get().tables[tableId];
      if (!table || table.status === 'closed') return false;

      const submitted = tableCode.trim();
      if (!/^\d{4}$/.test(submitted)) {
        return false;
      }

      const res = await dispatchConfirmedOnlineAction({
        action: 'verify_table_code',
        tableId,
        tableCode: submitted,
      });
      if (!res.ok) {
        return false;
      }

      set((state) => ({
        unlockedTableIds: { ...state.unlockedTableIds, [tableId]: true },
      }));
      return true;
    },

    updateTableSettings: async (
      tableId: string,
      settings: Partial<TableSettings>
    ): Promise<void> => {
      const res = await dispatchConfirmedOnlineAction({
        action: 'update_table_settings',
        tableId,
        settings: JSON.parse(JSON.stringify(settings)),
      });
      if (!res.ok) {
        throw new Error(res.error || 'Failed to update table settings.');
      }
    },

    depositLiquidity: (tableId: string, amount: number): Promise<ActionOutcome> =>
      dispatchConfirmedOnlineAction({
        action: 'deposit_liquidity',
        tableId,
        amount: Number.isFinite(Number(amount)) ? Math.max(0, Math.round(Number(amount))) : 0,
      }),
    pauseTable: async (tableId: string): Promise<void> => {
      await dispatchConfirmedOnlineAction({ action: 'pause_table', tableId });
    },
    resumeTable: async (tableId: string): Promise<void> => {
      await dispatchConfirmedOnlineAction({ action: 'resume_table', tableId });
    },
    withdrawLiquidity: async (tableId: string, amount: number): Promise<ActionOutcome> =>
      amount <= 0
        ? { ok: false, code: 'INVALID_AMOUNT', error: 'Amount must be greater than 0.' }
        : dispatchConfirmedOnlineAction({
            action: 'withdraw_liquidity',
            tableId,
            amount: Number.isFinite(Number(amount)) ? Math.max(0, Math.round(Number(amount))) : 0,
          }),
    recordVisit: async (tableId: string): Promise<void> => {
      await dispatchOnlineAction({ action: 'record_visit', tableId });
    },
    refreshOwnerReport: (): Promise<ActionOutcome> =>
      dispatchConfirmedOnlineAction({ action: 'refresh_owner_report' }),
    refreshPurchaseHistory: (): Promise<ActionOutcome> =>
      dispatchConfirmedOnlineAction({ action: 'refresh_purchase_history' }),
    loadHistoryPage: (
      historyType: 'rounds' | 'coins',
      cursor?: string | null,
      pageSize = 20
    ): Promise<ActionOutcome> =>
      dispatchConfirmedOnlineAction({
        action: 'load_history_page',
        historyType,
        cursor: cursor ?? null,
        pageSize,
      }),

    closeTable: async (tableId: string): Promise<void> => {
      const res = await dispatchConfirmedOnlineAction({ action: 'close_table', tableId });
      if (res.ok) {
        set((state) => ({
          activeTableId: state.activeTableId === tableId ? null : state.activeTableId,
        }));
      }
    },
  };
}
