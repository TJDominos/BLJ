import React, { useState, useMemo, useEffect } from 'react';
import { useGameStore } from '@/store/gameStore';
import { Plus, XCircle, Loader2, Play, Settings, Share2 } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from '@/lib/utils';
import { HeaderUI } from '@/components/blackjack/HeaderUI';
import { ConfirmModal } from '@/components/blackjack/ConfirmModal';
import { ManageTablesDataPanel, type ManagedPlayerStat, type ManageSortField } from './ManageTablesDataPanel';

export function ManageTablesView({
  onNavigate,
  onToggleSidebar,
  initialTableId,
}: {
  onNavigate: (view: 'lobby' | 'create' | 'table' | 'host_table' | 'manage_tables', editId?: string) => boolean | void;
  onToggleSidebar?: () => void;
  initialTableId?: string | null;
}) {
  const { tables, currentUser, gameRecords, closeTable, roomStatus, hasAuthoritativeSnapshot, roomEpoch } = useGameStore();
  const canSubmitRoomAction = roomStatus === 'connected' && hasAuthoritativeSnapshot;
  const [selectedTableId, setSelectedTableId] = useState<string | 'all'>(initialTableId || 'all');
  const [activeTab, setActiveTab] = useState<'players' | 'rounds'>('players');
  const [sortField, setSortField] = useState<ManageSortField>('profit');
  const [sortAsc, setSortAsc] = useState<boolean>(false);
  const [page, setPage] = useState<number>(0);
  const [roundsPage, setRoundsPage] = useState<number>(0);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    title?: string;
    message: string | React.ReactNode;
    confirmText?: string;
    cancelText?: string;
    onConfirm: () => void;
    onCancel?: () => void;
  } | null>(null);

  const [showWithdrawPopup, setShowWithdrawPopup] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [isWithdrawing, setIsWithdrawing] = useState(false);

  useEffect(() => {
    setConfirmAction(null);
    setShowWithdrawPopup(false);
    setIsWithdrawing(false);
  }, [roomEpoch]);

  const rowsPerPage = 50;

  const myTables = Object.values(tables)
    .filter(t => t.houseId === currentUser?.id)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  const selectedTables = useMemo(() => {
    if (selectedTableId === 'all') return myTables;
    return myTables.filter(t => t.id === selectedTableId);
  }, [myTables, selectedTableId]);

  const selectedTableIds = useMemo(() => selectedTables.map(t => t.id), [selectedTables]);

  const relevantRecords = useMemo(
    () => gameRecords.filter(r => selectedTableIds.includes(r.tableId)).sort((a, b) => b.timestamp - a.timestamp),
    [gameRecords, selectedTableIds]
  );

  const playerStats = useMemo(() => {
    const stats: Record<string, ManagedPlayerStat> = {};
    relevantRecords.forEach(record => {
      const isTournament = tables[record.tableId]?.settings.mode === 'tournament';
      const usersInRecord = new Set<string>();
      record.seatResults.forEach(sr => {
        if (sr.userId && !sr.userId.startsWith('bot_')) {
          if (!stats[sr.userId]) {
            stats[sr.userId] = {
              userId: sr.userId,
              name: sr.userId,
              firstSeen: record.timestamp,
              totalRounds: 0,
              wager: 0,
              win: 0,
              profit: 0,
              tournaments: new Set<string>(),
            };
          }
          const p = stats[sr.userId];
          if (!usersInRecord.has(sr.userId)) {
            p.totalRounds++;
            usersInRecord.add(sr.userId);
          }
          p.wager += sr.bet;
          const winAmount = sr.bet + sr.net;
          p.win += winAmount > 0 ? winAmount : 0;
          if (!isTournament) {
            p.profit -= sr.net;
          } else {
            p.tournaments.add(record.tableId);
          }
          if (record.timestamp < p.firstSeen) p.firstSeen = record.timestamp;
        }
      });
    });
    return Object.values(stats);
  }, [relevantRecords, tables]);

  const sortedPlayerStats = useMemo(() => {
    return [...playerStats].sort((a, b) => {
      let diff = 0;
      switch (sortField) {
        case 'time': diff = a.firstSeen - b.firstSeen; break;
        case 'rounds': diff = a.totalRounds - b.totalRounds; break;
        case 'tournaments': diff = a.tournaments.size - b.tournaments.size; break;
        case 'wager': diff = a.wager - b.wager; break;
        case 'win': diff = a.win - b.win; break;
        case 'profit': diff = a.profit - b.profit; break;
      }
      return sortAsc ? diff : -diff;
    });
  }, [playerStats, sortField, sortAsc]);

  const handleSort = (field: ManageSortField) => {
    setSortField(field);
    setSortAsc(prev => (sortField === field ? !prev : false));
  };

  const handleCloseTable = async (tableId: string) => {
    setConfirmAction({
      title: 'Close Table',
      message: "Are you sure you want to close this table? Remaining liquidity will be available for withdrawal, and players' locked funds will be returned.",
      confirmText: 'Close Table',
      onConfirm: async () => {
        setConfirmAction(null);
        await closeTable(tableId);
        if (myTables.length === 1) {
          onNavigate('table');
        }
      },
      onCancel: () => setConfirmAction(null),
    });
  };

  const totalProfitAll = playerStats.reduce((sum, p) => sum + p.profit, 0);
  const selectedTable = selectedTables[0];

  return (
    <div className="w-full h-full flex flex-col bg-[#0f1118]">
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: -50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -50 }}
            className="fixed top-20 left-1/2 -translate-x-1/2 bg-[#1a1c23] border border-red-500/50 shadow-[0_0_20px_rgba(239,68,68,0.2)] text-white px-6 py-3 rounded-full z-[100] font-bold"
          >
            {toastMessage}
          </motion.div>
        )}

        {showWithdrawPopup && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-[#1a1c23] border border-white/10 rounded-3xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-4"
            >
              <h2 className="text-xl font-bold text-white uppercase tracking-wider">Return Liquidity to Balance</h2>
              <div className="bg-white/5 rounded-xl p-4 text-center">
                <div className="text-white/50 text-xs uppercase font-bold tracking-wider mb-1">Available Liquidity</div>
                <div className="text-2xl font-mono text-[#2ebaba]">{Number(withdrawAmount).toLocaleString()} Gcoin</div>
              </div>

              <div className="flex gap-3 mt-2">
                <button
                  className="flex-1 bg-white/5 py-3 rounded-xl text-white font-bold hover:bg-white/10 transition-colors"
                  onClick={() => setShowWithdrawPopup(false)}
                >
                  CANCEL
                </button>
                <button
                  disabled={!canSubmitRoomAction || isWithdrawing}
                  className={cn(
                    "flex-1 py-3 rounded-xl text-white font-bold transition-colors flex items-center justify-center gap-2",
                    !canSubmitRoomAction || isWithdrawing
                      ? "bg-white/10 text-white/40 cursor-not-allowed"
                      : "bg-[#20a37c] hover:bg-[#1b8c6a]"
                  )}
                  onClick={() => {
                    if (!canSubmitRoomAction) return;
                    const startEpoch = useGameStore.getState().roomEpoch;
                    setIsWithdrawing(true);
                    setTimeout(() => {
                      const latest = useGameStore.getState();
                      if (latest.roomEpoch !== startEpoch || latest.roomStatus !== 'connected' || !latest.hasAuthoritativeSnapshot) {
                        setIsWithdrawing(false);
                        return;
                      }
                      latest.withdrawLiquidity(selectedTableId, Number(withdrawAmount));
                      setIsWithdrawing(false);
                      setShowWithdrawPopup(false);
                      setToastMessage('Liquidity returned to your Game Coins balance.');
                      setTimeout(() => setToastMessage(null), 3000);
                    }, 500);
                  }}
                >
                  {isWithdrawing ? <Loader2 className="w-5 h-5 animate-spin" /> : 'CONFIRM RETURN'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <HeaderUI
        onLeave={() => onNavigate('table', selectedTableId !== 'all' ? selectedTableId : (initialTableId || undefined))}
        onToggleSidebar={onToggleSidebar}
        isMuted={false}
        setIsMuted={() => {}}
      />

      <main className="flex-1 overflow-y-auto px-4 py-8">
        <div className="max-w-[1024px] mx-auto space-y-6">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl sm:text-3xl font-black uppercase text-white drop-shadow-md flex items-center gap-2">
                Manage Tables
              </h1>
              <p className="text-emerald-400 text-sm mt-1">Manage your tables and view player statistics</p>
            </div>
            <div className="flex flex-wrap gap-2 w-full sm:w-auto">
              <button
                onClick={() => onToggleSidebar && onToggleSidebar()}
                className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-purple-500/20 text-purple-400 hover:bg-purple-500/30 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border border-purple-500/30"
              >
                View Lobby
              </button>
              <button
                onClick={() => onNavigate('host_table')}
                className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border border-emerald-500/30"
              >
                <Plus className="w-4 h-4" /> Host New Table
              </button>
            </div>
          </div>

          <div className="flex gap-2 overflow-x-auto pb-2 snap-x">
            <button
              onClick={() => setSelectedTableId('all')}
              className={cn(
                'px-5 py-2.5 rounded-full text-sm font-bold whitespace-nowrap transition-all border border-white/10 shrink-0 snap-start',
                selectedTableId === 'all'
                  ? 'bg-[#126b6f] text-white shadow-lg border-[#28a19b]/50'
                  : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
              )}
            >
              All My Tables
            </button>
            {myTables.map(table => (
              <button
                key={table.id}
                onClick={() => setSelectedTableId(table.id)}
                className={cn(
                  'px-5 py-2.5 rounded-full text-sm font-bold whitespace-nowrap transition-all border border-white/10 shrink-0 snap-start flex items-center gap-2',
                  selectedTableId === table.id
                    ? 'bg-[#126b6f] text-white shadow-lg border-[#28a19b]/50'
                    : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                )}
              >
                {table.settings.mode === 'tournament' && (
                  <span className="text-yellow-400 text-xs px-1.5 py-0.5 rounded border border-yellow-400/30 bg-yellow-400/10 mr-1">T</span>
                )}
                {table.name}
                <div
                  className={cn(
                    'w-2 h-2 rounded-full',
                    table.status === 'playing' ? 'bg-emerald-400' : (table.status === 'closed' || table.status === 'closing') ? 'bg-red-500' : 'bg-yellow-400'
                  )}
                />
              </button>
            ))}
          </div>

          {selectedTableId === 'all' && myTables.length > 0 && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1 text-center">Total Visits</span>
                <span className="text-white font-mono font-bold text-lg">{myTables.reduce((sum, t) => sum + (t.visits || 0), 0)}</span>
              </div>
              <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1 text-center">Total Players</span>
                <span className="text-white font-mono font-bold text-lg">{playerStats.length}</span>
              </div>
              <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1 text-center">Total Profit</span>
                <span className={cn('font-mono font-bold text-lg', totalProfitAll > 0 ? 'text-emerald-400' : totalProfitAll < 0 ? 'text-red-400' : 'text-white')}>
                  {totalProfitAll < 0 ? '-' : ''}{Math.abs(totalProfitAll).toLocaleString()}
                </span>
              </div>
              <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1 text-center">Total Fees</span>
                <span className="text-yellow-400 font-mono font-bold text-lg">
                  {myTables.filter(t => t.settings.mode === 'tournament').reduce((sum, t) => sum + (t.liquidity || 0), 0).toLocaleString()}
                </span>
              </div>
            </div>
          )}

          {selectedTable && selectedTableId !== 'all' && (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-2 md:grid-cols-6 gap-4">
                <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                  <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1">Mode</span>
                  <span className={cn('font-mono text-sm uppercase tracking-wider', selectedTable.settings.mode === 'tournament' ? 'text-yellow-400' : 'text-blue-400')}>
                    {selectedTable.settings.mode || 'REGULAR'}
                  </span>
                </div>
                <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                  <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1">Status</span>
                  <span className="text-white font-mono">{selectedTable.status.toUpperCase()}</span>
                </div>
                <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                  <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1">
                    {selectedTable.settings.mode === 'tournament' ? 'Fees' : 'Liquidity'}
                  </span>
                  <span className="text-yellow-400 font-mono font-bold">${selectedTable.liquidity.toLocaleString()}</span>
                </div>
                <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                  <span className="text-white/40 text-[10px] sm:text-xs font-bold uppercase tracking-wider mb-1 text-center truncate">
                    {selectedTable.settings.mode === 'tournament' ? 'Ticket Rev/Chips' : 'Min/Max Bet'}
                  </span>
                  <span className="text-white font-mono text-sm max-w-full text-center">
                    {selectedTable.settings.mode === 'tournament'
                      ? `$${(selectedTable.settings.tournament?.ticketPrice || 0) * playerStats.length} / ${Object.values(selectedTable.userBalances).reduce((sum: number, ub: any) => sum + ub.balance, 0)}`
                      : `$${selectedTable.settings.minBet} / $${selectedTable.settings.maxBet}`}
                  </span>
                </div>
                <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                  <span className="text-white/40 text-xs font-bold uppercase tracking-wider mb-1">Players</span>
                  <span className="text-white font-mono">
                    {selectedTable.seats.filter(s => s.userId).length} / {selectedTable.settings.maxSeats}
                  </span>
                </div>
                <div className="bg-[#1a1c23] border border-white/5 rounded-xl p-4 flex flex-col items-center justify-center">
                  <span className="text-white/40 text-[10px] sm:text-xs font-bold uppercase tracking-wider mb-1">Total Visits</span>
                  <span className="text-white font-mono">{selectedTable.visits || 0}</span>
                </div>
              </div>

              <div className="flex flex-wrap gap-2 w-full">
                <button
                  onClick={() => onNavigate('host_table', selectedTableId)}
                  disabled={selectedTable.settings.mode === 'tournament' && selectedTable.status !== 'waiting'}
                  className={cn(
                    'flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border',
                    selectedTable.settings.mode === 'tournament' && selectedTable.status !== 'waiting'
                      ? 'bg-white/5 text-white/30 border-white/10'
                      : 'bg-blue-500/20 text-blue-400 hover:bg-blue-500/30 border-blue-500/30'
                  )}
                >
                  <Settings className="w-4 h-4" /> Edit
                </button>

                {selectedTable.settings.mode === 'tournament' ? (
                  <>
                    <button
                      onClick={() => onNavigate('host_table')}
                      className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border border-emerald-500/30"
                    >
                      <Plus className="w-4 h-4" /> New Tournament
                    </button>
                    {(selectedTable.status === 'waiting' || selectedTable.status === 'closed' || selectedTable.status === 'closing') && (
                      <button
                        onClick={() => canSubmitRoomAction && handleCloseTable(selectedTableId)}
                        disabled={!canSubmitRoomAction || selectedTable.status === 'closed' || selectedTable.status === 'closing'}
                        className={cn(
                          'flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border',
                          !canSubmitRoomAction || selectedTable.status === 'closed' || selectedTable.status === 'closing'
                            ? 'bg-white/5 text-white/30 border-white/10'
                            : 'bg-red-500/20 text-red-400 hover:bg-red-500/30 border-red-500/30'
                        )}
                      >
                        <XCircle className="w-4 h-4" /> {selectedTable.status === 'closed' ? 'Closed' : selectedTable.status === 'closing' ? 'Closing...' : 'Close'}
                      </button>
                    )}
                  </>
                ) : selectedTable.status === 'closed' ? (
                  <button
                    onClick={() => canSubmitRoomAction && useGameStore.getState().resumeTable(selectedTableId)}
                    disabled={!canSubmitRoomAction}
                    className={cn(
                      "flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border",
                      !canSubmitRoomAction
                        ? "bg-white/5 text-white/30 border-white/10"
                        : "bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 border-emerald-500/30"
                    )}
                  >
                    <Play className="w-4 h-4" /> Start
                  </button>
                ) : (
                  <button
                    onClick={() => canSubmitRoomAction && handleCloseTable(selectedTableId)}
                    disabled={!canSubmitRoomAction || selectedTable.status === 'closing'}
                    className={cn(
                      'flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border',
                      !canSubmitRoomAction || selectedTable.status === 'closing'
                        ? 'bg-white/5 text-white/30 border-white/10'
                        : 'bg-red-500/20 text-red-400 hover:bg-red-500/30 border-red-500/30'
                    )}
                  >
                    <XCircle className="w-4 h-4" /> {selectedTable.status === 'closing' ? 'Closing...' : 'Close'}
                  </button>
                )}

                <button
                  onClick={() => {
                    setToastMessage(`Table route: /t/${selectedTableId}`);
                    setTimeout(() => setToastMessage(null), 3000);
                  }}
                  disabled={selectedTable.status === 'closed' || selectedTable.status === 'closing'}
                  className={cn(
                    'flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border',
                    selectedTable.status === 'closed' || selectedTable.status === 'closing'
                      ? 'bg-white/5 text-white/30 border-white/10'
                      : 'bg-orange-500/20 text-orange-400 hover:bg-orange-500/30 border-orange-500/30'
                  )}
                >
                  <Share2 className="w-4 h-4" /> Copy Link
                </button>

                <button
                  onClick={() => onNavigate('table', selectedTableId)}
                  disabled={selectedTable.status === 'closed' || selectedTable.status === 'closing'}
                  className={cn(
                    'flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border',
                    selectedTable.status === 'closed' || selectedTable.status === 'closing'
                      ? 'bg-white/5 text-white/30 border-white/10'
                      : 'bg-purple-500/20 text-purple-400 hover:bg-purple-500/30 border-purple-500/30'
                  )}
                >
                  <Play className="w-4 h-4" /> Enter Table
                </button>

                <button
                  onClick={() => {
                    if (selectedTable.status !== 'closed') {
                      setToastMessage('Close the table before withdrawing.');
                      setTimeout(() => setToastMessage(null), 3000);
                      return;
                    }
                    setWithdrawAmount(selectedTable.liquidity.toString());
                    setShowWithdrawPopup(true);
                  }}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-indigo-500/20 text-indigo-400 hover:bg-indigo-500/30 rounded-lg font-bold uppercase text-xs tracking-wider transition-colors border border-indigo-500/30"
                >
                  {selectedTable.settings.mode === 'tournament' ? 'Withdraw Fees' : 'Withdraw Liquidity'}
                </button>
              </div>
            </div>
          )}

          <ManageTablesDataPanel
            selectedTableId={selectedTableId}
            selectedTable={selectedTable}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            sortField={sortField}
            sortAsc={sortAsc}
            onSort={handleSort}
            sortedPlayerStats={sortedPlayerStats}
            playerStats={playerStats}
            relevantRecords={relevantRecords}
            page={page}
            setPage={setPage}
            roundsPage={roundsPage}
            setRoundsPage={setRoundsPage}
            rowsPerPage={rowsPerPage}
          />
        </div>
      </main>

      {confirmAction && (
        <ConfirmModal action={confirmAction} onClose={() => setConfirmAction(null)} />
      )}
    </div>
  );
}
