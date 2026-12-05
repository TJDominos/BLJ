import {
  formatOpaquePlayerId,
  getRandseedRoomAllocation,
  isHostedRandseedPlatform,
  isRandseedRoomConnected,
  sendRandseedRoomAction,
  type RoomPlayer,
} from '../../lib/randseedRuntime';
import type { Table, User } from '../../types/blackjack';
import { buildOnlinePlayersList, getLatestOnlineRoomState } from './onlineRosterAndStats';
import { resolvePreferredPlayerName } from './playerNameResolver';
import type { GameStore } from './storeTypes';

export function buildRoomPlayersStatePatch(state: GameStore, players: RoomPlayer[]) {
  const profileMap = new Map<string, RoomPlayer>();
  for (const rp of players) {
    if (rp && typeof rp.playerId === 'string' && rp.playerId.trim()) {
      profileMap.set(rp.playerId.trim(), rp);
    }
  }

  let nextUser = state.currentUser;
  let nextOwner = state.isGameOwner;
  const allocPlayerId =
    getRandseedRoomAllocation()?.playerId ||
    (players.length === 1 && typeof players[0]?.playerId === 'string'
      ? players[0].playerId.trim()
      : undefined);

  if (nextUser) {
    if (nextUser.id === 'connecting_player' && allocPlayerId) {
      nextUser = { ...nextUser, id: allocPlayerId };
    }
    const me = profileMap.get(nextUser.id);
    if (me) {
      const sdkName = resolvePreferredPlayerName({
        playerId: nextUser.id,
        sdkName: me.displayName,
        cachedSelfName: nextUser.name,
      });
      const sdkAvatar =
        typeof me.avatarUrl === 'string' && me.avatarUrl.trim()
          ? me.avatarUrl.trim()
          : nextUser.avatar;
      if (me.isGameCreator === true) {
        nextOwner = true;
      }
      nextUser = {
        ...nextUser,
        name: sdkName,
        avatar: sdkAvatar,
        role: nextOwner ? 'creator' : 'player',
        isCreator: nextOwner,
      };
    }
  }

  const updatedTables: Record<string, Table> = {};
  for (const [tid, t] of Object.entries(state.tables)) {
    const hostEntry =
      t.houseId && t.houseId !== 'system' ? profileMap.get(t.houseId) : undefined;
    const nextHouseName =
      t.houseId && t.houseId !== 'system'
        ? resolvePreferredPlayerName({
            playerId: t.houseId,
            sdkName: hostEntry?.displayName,
            seatName: t.houseName,
          })
        : t.houseName;
    const nextHouseAvatar =
      (typeof hostEntry?.avatarUrl === 'string' && hostEntry.avatarUrl.trim()) ||
      t.houseAvatar;
    const nextSeats = t.seats.map((s) => {
      if (!s.userId) return s;
      const pEntry = profileMap.get(s.userId);
      const sName = resolvePreferredPlayerName({
        playerId: s.userId,
        sdkName: pEntry?.displayName,
        seatName: s.name,
      });
      const sAvatar =
        (typeof pEntry?.avatarUrl === 'string' && pEntry.avatarUrl.trim()) || s.avatar;
      return sName !== s.name || sAvatar !== s.avatar
        ? { ...s, name: sName, avatar: sAvatar }
        : s;
    });
    updatedTables[tid] = {
      ...t,
      houseName: nextHouseName,
      houseAvatar: nextHouseAvatar,
      seats: nextSeats,
    };
  }

  return {
    currentUser: nextUser,
    isGameOwner: nextOwner,
    tables: updatedTables,
    onlinePlayers: buildOnlinePlayersList(
      updatedTables,
      nextUser,
      players,
      getLatestOnlineRoomState()
    ),
  };
}

export function syncLocalPreviewProfileIfNeeded(
  syncedSelf: User | null,
  fallbackName: string,
  fallbackAvatar?: string
) {
  if (
    isHostedRandseedPlatform() ||
    !syncedSelf?.id ||
    syncedSelf.id === 'connecting_player' ||
    !isRandseedRoomConnected()
  ) {
    return;
  }

  const latestState = getLatestOnlineRoomState();
  const hasCustomFallbackName = Boolean(fallbackName && fallbackName !== 'Player');
  const serverKnownName = latestState?.playerNames?.[syncedSelf.id];
  const desiredName =
    (syncedSelf.name && syncedSelf.name !== 'Player' ? syncedSelf.name : '') ||
    (hasCustomFallbackName ? fallbackName : '');
  const desiredAvatar = syncedSelf.avatar || fallbackAvatar;
  const serverKnownAvatar = latestState?.playerAvatars?.[syncedSelf.id];
  const needsProfileSync =
    (desiredName &&
      desiredName !== serverKnownName &&
      desiredName !== formatOpaquePlayerId(syncedSelf.id)) ||
    Boolean(desiredAvatar && desiredAvatar.length <= 4096 && desiredAvatar !== serverKnownAvatar);

  if (needsProfileSync) {
    void sendRandseedRoomAction({
      action: 'sync_profile',
      name: desiredName || syncedSelf.name || 'Player',
      ...(desiredAvatar && desiredAvatar.length <= 4096 ? { avatar: desiredAvatar } : {}),
    }).catch(() => false);
  }
}
