import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { History, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { GameRecord, Table, User } from '@/store/gameStore';

interface TableHistoryModalProps {
  showHistory: boolean;
  onCloseHistory: () => void;
  gameRecords: GameRecord[];
  currentUser: User;
  showBonusBadge?: boolean;
  showDealerScore?: boolean;
}

export function TableHistoryModal({
  showHistory,
  onCloseHistory,
  gameRecords,
  currentUser,
  showBonusBadge = true,
  showDealerScore = true,
}: TableHistoryModalProps) {
  return (
    <>
      {showHistory && (
        <div
          className="fixed inset-0 z-50 pointer-events-auto bg-black/40 backdrop-blur-sm"
          onClick={onCloseHistory}
        />
      )}
      <AnimatePresence>
        {showHistory && (
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: '-40%', x: '-50%' }}
            animate={{ opacity: 1, scale: 1, y: '-50%', x: '-50%' }}
            exit={{ opacity: 0, scale: 0.95, y: '-40%', x: '-50%' }}
            style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
            className="fixed top-1/2 left-1/2 w-full max-w-[95%] sm:w-[400px] bg-[#1e2025]/95 backdrop-blur-md border border-white/10 rounded-2xl p-4 shadow-2xl max-h-[80vh] overflow-y-auto pointer-events-auto hide-scrollbar-custom z-[60] origin-center"
          >
            <style>{`.hide-scrollbar-custom::-webkit-scrollbar { display: none; }`}</style>
            <div className="flex justify-between items-center mb-3">
              <h3 className="text-white text-sm font-bold tracking-wider">My Record</h3>
              <button
                onClick={onCloseHistory}
                className="text-white/50 hover:text-white transition-colors"
              >
                ✕
              </button>
            </div>
            {gameRecords.length === 0 ? (
              <div className="text-white/40 text-xs text-center py-4">No records yet.</div>
            ) : (
              <div className="flex flex-col gap-3">
                {gameRecords
                  .filter((r) => (r.seatResults || []).some((sr) => sr.userId === currentUser.id))
                  .map((record) => {
                    const mySeatResults = (record.seatResults || []).filter(
                      (sr) => sr.userId === currentUser.id
                    );
                    const totalBet =
                      mySeatResults.reduce(
                        (sum, sr) =>
                          sum + (sr.bet || 0) + (sr.sideBet || 0) + (sr.insuranceBet || 0),
                        0
                      ) || 0;
                    const totalNet =
                      mySeatResults.length > 0
                        ? mySeatResults.reduce((sum, sr) => sum + (sr.net || 0), 0)
                        : record.amountWon - totalBet;

                    const ts = new Date(record.timestamp);
                    const dateStr = `${ts.getFullYear().toString().slice(-2)}${(ts.getMonth() + 1)
                      .toString()
                      .padStart(2, '0')}${ts.getDate().toString().padStart(2, '0')} ${ts
                      .getHours()
                      .toString()
                      .padStart(2, '0')}:${ts.getMinutes().toString().padStart(2, '0')}:${ts
                      .getSeconds()
                      .toString()
                      .padStart(2, '0')}`;
                    const isBonus = showBonusBadge && record.currency === 'Bonus';

                    return (
                      <div
                        key={record.id}
                        className="flex flex-col bg-[#2a2c33] rounded-xl p-3 border border-white/5"
                      >
                        <div className="flex justify-between items-center w-full">
                          <span className="text-white/60 text-xs font-mono">
                            {dateStr}
                            {showDealerScore && record.dealerScore ? (
                              <span className="ml-2 px-1 text-[10px] bg-white/10 rounded">
                                DLR: {record.dealerScore}
                              </span>
                            ) : null}
                          </span>
                          <div className="flex items-center gap-6">
                            <div className="flex flex-col items-end">
                              <span className="text-white/40 text-[10px] font-bold tracking-wider mb-1">
                                BET
                              </span>
                              <div className="flex items-center gap-1.5">
                                {isBonus ? (
                                  <div className="w-3.5 h-3.5 rounded-full bg-gradient-to-b from-[#818cf8] to-[#4338ca] border-[1px] border-[#312e81] shadow-[0_1px_2px_rgba(0,0,0,0.4)] relative overflow-hidden">
                                    <div className="absolute top-0 right-0 w-1.5 h-1.5 bg-white/60 rounded-full blur-[0.5px]" />
                                  </div>
                                ) : (
                                  <div className="w-3.5 h-3.5 rounded-full bg-[#ffc53d] border-[2px] border-[#eaaa08] relative overflow-hidden">
                                    <div className="absolute top-0 right-0 w-1.5 h-1.5 bg-white/40 rounded-full blur-[1px]" />
                                  </div>
                                )}
                                <span
                                  className={cn(
                                    'text-sm font-mono',
                                    isBonus ? 'text-indigo-300' : 'text-white'
                                  )}
                                >
                                  {totalBet}
                                </span>
                              </div>
                            </div>
                            <div className="flex flex-col items-end">
                              <span className="text-white/40 text-[10px] font-bold tracking-wider mb-1">
                                NET
                              </span>
                              <div className="flex items-center gap-1.5">
                                {isBonus ? (
                                  <div className="w-3.5 h-3.5 rounded-full bg-gradient-to-b from-[#818cf8] to-[#4338ca] border-[1px] border-[#312e81] shadow-[0_1px_2px_rgba(0,0,0,0.4)] relative overflow-hidden">
                                    <div className="absolute top-0 right-0 w-1.5 h-1.5 bg-white/60 rounded-full blur-[0.5px]" />
                                  </div>
                                ) : (
                                  <div className="w-3.5 h-3.5 rounded-full bg-[#ffc53d] border-[2px] border-[#eaaa08] relative overflow-hidden">
                                    <div className="absolute top-0 right-0 w-1.5 h-1.5 bg-white/40 rounded-full blur-[1px]" />
                                  </div>
                                )}
                                <span
                                  className={cn(
                                    'text-sm font-mono font-bold',
                                    totalNet >= 0 ? 'text-emerald-400' : 'text-[#ff6b6b]'
                                  )}
                                >
                                  {totalNet > 0 ? '+' : ''}
                                  {totalNet % 1 !== 0 ? totalNet.toFixed(2) : totalNet}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                        {mySeatResults.length > 0 && (
                          <div className="w-full mt-3 pt-3 border-t border-white/5 flex flex-col gap-2">
                            {mySeatResults.map((sr, idx) => (
                              <div
                                key={idx}
                                className="flex flex-col gap-1.5 border-b border-white/5 last:border-0 pb-2 last:pb-0"
                              >
                                <div className="flex justify-between items-center">
                                  <span className="text-white/60 text-[11px] uppercase tracking-wider font-bold">
                                    Seat {sr.seatIndex + 1}{' '}
                                    {sr.isSplit && (
                                      <span className="text-blue-400/80 ml-1">(Split Hand)</span>
                                    )}
                                  </span>
                                  <span
                                    className={cn(
                                      'text-[10px] uppercase font-bold py-0.5 px-2 rounded-full',
                                      sr.action.includes('won') || sr.action.includes('blackjack')
                                        ? 'bg-emerald-500/20 text-emerald-400'
                                        : sr.action.includes('lost')
                                        ? 'bg-red-500/20 text-red-400'
                                        : 'bg-slate-500/20 text-slate-400'
                                    )}
                                  >
                                    {sr.action}
                                  </span>
                                </div>
                                <div className="flex justify-between items-center bg-black/20 rounded-lg p-1.5 px-2 border border-white/5 shadow-inner">
                                  <div className="flex gap-4">
                                    {showDealerScore && (
                                      <div className="flex flex-col">
                                        <span className="text-white/30 text-[9px] font-bold">
                                          SCORE
                                        </span>
                                        <span className="text-white/80 text-[11px] font-mono">
                                          {sr.action === 'blackjack' ? 'BJ' : sr.score || '-'}
                                        </span>
                                      </div>
                                    )}
                                    <div className="flex flex-col">
                                      <span className="text-white/30 text-[9px] font-bold">BET</span>
                                      <span className="text-white/80 text-[11px] font-mono">
                                        {sr.bet}
                                      </span>
                                    </div>
                                    {!!sr.sideBet && sr.sideBet > 0 && (
                                      <div className="flex flex-col">
                                        <span className="text-white/30 text-[9px] font-bold">
                                          SIDE
                                        </span>
                                        <span className="text-white/80 text-[11px] font-mono">
                                          {sr.sideBet}{' '}
                                          {!!sr.sideBetWin && sr.sideBetWin > 0 ? (
                                            <span className="text-emerald-400 ml-1">
                                              (+{sr.sideBetWin}
                                              {(() => {
                                                const tags: string[] = [];
                                                if ((sr.pairWin || 0) > 0 && (sr.pairBet || 0) > 0) {
                                                  const m =
                                                    Math.round(
                                                      (sr.pairWin || 0) / (sr.pairBet || 1)
                                                    ) - 1;
                                                  tags.push(
                                                    m >= 25
                                                      ? 'Perfect Pair 25:1'
                                                      : m >= 12
                                                      ? 'Colored Pair 12:1'
                                                      : `Mixed Pair ${m}:1`
                                                  );
                                                }
                                                if (
                                                  (sr.plus3Win || 0) > 0 &&
                                                  (sr.plus3Bet || 0) > 0
                                                ) {
                                                  const m =
                                                    Math.round(
                                                      (sr.plus3Win || 0) / (sr.plus3Bet || 1)
                                                    ) - 1;
                                                  tags.push(
                                                    m >= 100
                                                      ? 'Suited Trips 100:1'
                                                      : m >= 40
                                                      ? 'Str. Flush 40:1'
                                                      : m >= 30
                                                      ? 'Trips 30:1'
                                                      : m >= 10
                                                      ? 'Straight 10:1'
                                                      : `Flush ${m}:1`
                                                  );
                                                }
                                                return tags.length > 0 ? ` · ${tags.join(', ')}` : '';
                                              })()}
                                              )
                                            </span>
                                          ) : (
                                            <span className="text-[#ff6b6b] ml-1">
                                              (-{sr.sideBet})
                                            </span>
                                          )}
                                        </span>
                                      </div>
                                    )}
                                    <div className="flex flex-col">
                                      <span className="text-white/30 text-[9px] font-bold">WIN</span>
                                      <span className="text-white/80 text-[11px] font-mono">
                                        {sr.win || 0}
                                      </span>
                                    </div>
                                  </div>
                                  <div className="flex flex-col items-end">
                                    <span className="text-white/30 text-[9px] font-bold">NET</span>
                                    <span
                                      className={cn(
                                        'text-[12px] font-mono font-bold drop-shadow-md',
                                        sr.net >= 0 ? 'text-emerald-400' : 'text-[#ff6b6b]'
                                      )}
                                    >
                                      {sr.net > 0 ? '+' : ''}
                                      {sr.net % 1 !== 0 ? sr.net.toFixed(2) : sr.net}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

export function TournamentHistoryModal({
  isOpen,
  onClose,
  table,
}: {
  isOpen: boolean;
  onClose: () => void;
  table: Table;
}) {
  if (!isOpen) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm pointer-events-auto"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-[#1e2025] border border-white/10 shadow-2xl rounded-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center p-4 border-b border-white/5 bg-black/20">
          <div className="flex items-center gap-2">
            <History className="w-5 h-5 text-yellow-400" />
            <h2 className="text-lg font-bold text-white tracking-wider uppercase">
              Tournament History
            </h2>
          </div>
          <button
            onClick={onClose}
            className="text-white/50 hover:text-white transition-colors p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto max-h-[60vh]">
          <div className="rounded-xl border border-white/10 bg-black/20 overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-black/40 text-white/50">
                <tr>
                  <th className="px-3 py-2 font-medium">Trn #</th>
                  <th className="px-3 py-2 font-medium">Seats</th>
                  <th className="px-3 py-2 font-medium">Rounds</th>
                  <th className="px-3 py-2 font-medium text-right">Entry</th>
                  <th className="px-3 py-2 font-medium text-right">Winner(s)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono text-white/80">
                {!table.tournamentHistory || table.tournamentHistory.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-3 py-6 text-center text-white/40 text-xs font-sans"
                    >
                      <History className="w-8 h-8 opacity-20 mx-auto mb-2" />
                      No historical tournament data yet
                    </td>
                  </tr>
                ) : (
                  table.tournamentHistory.map((item) => (
                    <tr key={item.id} className="hover:bg-white/5 transition-colors">
                      <td className="px-3 py-2 text-white/60">{item.id}</td>
                      <td className="px-3 py-2">
                        {item.seatsFilled}/{item.maxSeats}
                      </td>
                      <td className="px-3 py-2">{item.rounds}</td>
                      <td className="px-3 py-2 text-right text-yellow-400">
                        {item.ticketPrice} Game Coins
                      </td>
                      <td className="px-3 py-2 text-right text-emerald-400">
                        {item.winners.map((w) => `${w.name} (+${w.prizeCoins})`).join(', ')}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
