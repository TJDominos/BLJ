import React, { useState, useMemo } from 'react';
import { BarChart3, User } from 'lucide-react';
import { useGameStore } from '@/store/gameStore';
import { CoinBalanceDropdown } from '@/components/CoinBalanceDropdown';
import { RankWidget } from '@/components/blackjack/RankWidget';
import { RoyalBlackjackLogo } from '@/components/blackjack/DealerAreaUI';
import { LobbyShowcaseAndInfoPanel, type LobbyOnlinePlayerItem } from './home/LobbyShowcaseAndInfoPanel';
import { LobbyRoomsList, type RoomFilter } from './home/LobbyRoomsList';
import { LobbyCreateRoomModal } from './home/LobbyCreateRoomModal';
import { LobbyOwnerReportModal } from './home/LobbyOwnerReportModal';

interface HomeViewProps {
  onSelectTable: (tableId: string) => void;
  onNavigate: (view: 'lobby' | 'table' | 'host_table' | 'manage_tables', tableId?: string) => void;
}

export function HomeView({ onSelectTable, onNavigate }: HomeViewProps) {
  const {
    tables,
    currentUser,
    isGameOwner,
    onlinePlayers,
    unlockedTableIds,
    createTable,
    refreshOwnerReport,
    roomStatus,
    roomError,
    reconnectRoom,
  } = useGameStore();

  const [roomFilter, setRoomFilter] = useState<RoomFilter>('regular');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showMyStatsModal, setShowMyStatsModal] = useState(false);
  const [showStatsModal, setShowStatsModal] = useState(false);

  const userHostedTables = useMemo(
    () => Object.values(tables).filter(t => t.houseId === currentUser?.id && t.status !== 'closed'),
    [tables, currentUser?.id]
  );

  // Real online players list enriched with current table info & SDK profile fields
  const realOnlineList = useMemo(() => {
    const map = new Map<string, LobbyOnlinePlayerItem>();

    for (const p of onlinePlayers) {
      if (!p.userId || p.userId === 'connecting_player') continue;
      const isMe = p.userId === currentUser?.id;
      map.set(p.userId, {
        userId: p.userId,
        name: isMe ? (currentUser.name || p.name) : p.name,
        avatar: isMe ? (currentUser.avatar || p.avatar) : p.avatar,
        isGameCreator: isMe ? Boolean(isGameOwner || p.isGameCreator) : Boolean(p.isGameCreator),
        tableId: p.tableId,
        tableName: p.tableName,
        isPlaying: p.isPlaying,
      });
    }

    for (const t of Object.values(tables)) {
      if (t.status === 'closed' || t.status === 'closing') continue;
      for (const s of t.seats) {
        if (!s.userId || s.userId.startsWith('bot_') || s.userId === 'connecting_player') continue;
        const existing = map.get(s.userId);
        if (!existing && onlinePlayers.length > 0) continue;
        const isMe = s.userId === currentUser?.id;
        map.set(s.userId, {
          userId: s.userId,
          name: isMe ? (currentUser?.name || s.name || 'Player') : (existing?.name || s.name || s.userId.substring(0, 12)),
          avatar: isMe ? (currentUser?.avatar || s.avatar) : (existing?.avatar || s.avatar),
          isGameCreator: isMe ? Boolean(isGameOwner || existing?.isGameCreator) : Boolean(existing?.isGameCreator),
          tableId: t.id,
          tableName: t.name,
          isPlaying: Boolean(s.hand) || t.status === 'playing',
        });
      }
    }

    if (
      currentUser &&
      (currentUser.id !== 'connecting_player' || map.size === 0) &&
      !map.has(currentUser.id)
    ) {
      map.set(currentUser.id, {
        userId: currentUser.id,
        name: currentUser.name || 'Player',
        avatar: currentUser.avatar,
        isGameCreator: Boolean(isGameOwner),
        isPlaying: false,
      });
    }

    return Array.from(map.values());
  }, [onlinePlayers, tables, currentUser, isGameOwner]);

  const filteredRooms = useMemo(() => {
    let list = Object.values(tables).filter(t => t.status !== 'closed' && t.status !== 'closing');

    if (roomFilter === 'regular') {
      list = list.filter(t => t.settings.mode !== 'tournament');
    } else if (roomFilter === 'tournament') {
      list = list.filter(t => t.settings.mode === 'tournament');
    }

    list.sort((a, b) => {
      if (a.houseId === 'system' && b.houseId !== 'system') return -1;
      if (b.houseId === 'system' && a.houseId !== 'system') return 1;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

    return list;
  }, [tables, roomFilter]);

  const isCreator = Boolean(isGameOwner);

  return (
    <div className="w-full h-full max-w-[1280px] mx-auto flex flex-col bg-[#070b09] text-slate-100 select-none overflow-hidden relative">
      {/* Ambient Felt Radial Lighting */}
      <div
        className="absolute inset-0 pointer-events-none z-0"
        style={{
          background:
            'radial-gradient(circle at 22% 20%, rgba(16, 78, 48, 0.38) 0%, transparent 55%), radial-gradient(circle at 80% 15%, rgba(198, 163, 100, 0.14) 0%, transparent 50%)',
        }}
      />

      {/* Iframe Max-Size Container (1280x720) */}
      <div className="relative z-10 w-full h-full flex flex-col overflow-hidden">
        {/* Top Header Bar: Global left/right padding 16px (px-4) */}
        <header className="w-full h-14 sm:h-16 shrink-0 bg-[#111613]/95 border-b border-[#c6a364]/20 px-4 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-2 sm:gap-3 shrink-0 min-w-0">
            <RoyalBlackjackLogo className="w-7 h-7 sm:w-8 sm:h-8 rounded-full shadow-md shrink-0" />
            <span className="text-sm sm:text-lg md:text-2xl font-bold tracking-wider text-[#f5e6c8] whitespace-nowrap truncate">
              <span className="hidden sm:inline">ROYAL </span>BLACKJACK
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0 min-w-0">
            {currentUser && (
              <CoinBalanceDropdown displayBalance={currentUser.balance} showLabel />
            )}

            {currentUser && (
              <button
                type="button"
                onClick={() => setShowMyStatsModal(true)}
                title="My Stats"
                className="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3.5 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold text-[#ffd86b] bg-[#d4af37]/12 hover:bg-[#d4af37]/20 border border-[#d4af37]/35 hover:border-[#d4af37]/55 transition-colors whitespace-nowrap cursor-pointer min-h-[36px]"
              >
                <User className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-[#ffd86b] shrink-0" />
                <span className="hidden sm:inline">My Stats</span>
                <span className="sm:hidden">Stats</span>
              </button>
            )}

            {isCreator && (
              <button
                type="button"
                onClick={() => setShowStatsModal(true)}
                title="Creator Report"
                className="flex items-center gap-1 sm:gap-2 px-2.5 sm:px-3.5 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 transition-colors whitespace-nowrap cursor-pointer min-h-[36px]"
              >
                <BarChart3 className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-emerald-400 shrink-0" />
                <span>Report</span>
              </button>
            )}
          </div>
        </header>

        {/* Main Workspace */}
        <style>{`.hide-scrollbar-custom::-webkit-scrollbar { display: none; } .hide-scrollbar-custom { -ms-overflow-style: none; scrollbar-width: none; }`}</style>
        <main className="flex-1 min-h-0 w-full p-4 pb-6 lg:pb-4 flex flex-col lg:grid lg:grid-cols-12 gap-3 sm:gap-4 overflow-y-auto lg:overflow-hidden hide-scrollbar-custom">
          <LobbyShowcaseAndInfoPanel
            realOnlineList={realOnlineList}
            currentUserId={currentUser?.id}
            onSelectTable={onSelectTable}
          />

          <LobbyRoomsList
            tables={tables}
            filteredRooms={filteredRooms}
            roomFilter={roomFilter}
            onChangeFilter={setRoomFilter}
            userHostedTablesCount={userHostedTables.length}
            currentUserId={currentUser?.id}
            unlockedTableIds={unlockedTableIds}
            roomStatus={roomStatus}
            roomError={roomError}
            onReconnectRoom={reconnectRoom}
            onSelectTable={onSelectTable}
            onOpenCreateModal={() => setShowCreateModal(true)}
            onNavigateManageTables={() => onNavigate('manage_tables')}
          />
        </main>
      </div>

      <LobbyCreateRoomModal
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        currentUserName={currentUser?.name}
        currentUserBalance={currentUser?.balance || 0}
        onCreateTable={createTable}
        onSelectTable={onSelectTable}
      />

      <LobbyOwnerReportModal
        open={showStatsModal}
        onClose={() => setShowStatsModal(false)}
        tables={tables}
        refreshOwnerReport={refreshOwnerReport}
      />

      <RankWidget
        externalOpen={showMyStatsModal}
        onExternalClose={() => setShowMyStatsModal(false)}
        hideFloatingTrigger
      />
    </div>
  );
}
