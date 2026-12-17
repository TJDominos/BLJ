import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Users, X, BarChart3, RefreshCw, AlertCircle } from 'lucide-react';
import { getRuntimeGameStats, type Table } from '@/store/gameStore';
import { CurrencyIcon } from '@/components/CurrencyIcon';
import {
  RANDSEED_GAME_SDK_VERSION,
  isHostedRandseedPlatform,
  fetchRandseedOwnerReports,
  formatOwnerReportDimension,
  formatOwnerReportMetric,
  type OwnerReportDimensionValue,
  type OwnerReportMetric,
  type OwnerReportsReadResult,
} from '@/lib/randseedRuntime';
import { cn } from '@/lib/utils';
import { CoinIssuanceStatsCard } from './CoinIssuanceStatsCard';

interface LobbyOwnerReportModalProps {
  open: boolean;
  onClose: () => void;
  tables: Record<string, Table>;
  refreshOwnerReport: () => Promise<unknown>;
}

export function LobbyOwnerReportModal({
  open,
  onClose,
  tables,
  refreshOwnerReport,
}: LobbyOwnerReportModalProps) {
  const [serverStats, setServerStats] = useState<any>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);
  const [platformOwnerReport, setPlatformOwnerReport] = useState<OwnerReportsReadResult | null>(null);
  const ownerReportAbortRef = useRef<AbortController | null>(null);

  const loadRuntimeStats = useCallback(
    async (silentBackground = false) => {
      setStatsError(null);
      if (!silentBackground) {
        setIsLoadingStats(true);
      }
      try {
        setServerStats(getRuntimeGameStats());
      } catch {
        // Ignore initial cache read error
      }

      if (ownerReportAbortRef.current) {
        ownerReportAbortRef.current.abort();
      }
      const ownerReportController = new AbortController();
      ownerReportAbortRef.current = ownerReportController;

      const ownerReportsPromise = fetchRandseedOwnerReports({
        limit: 50,
        maxPages: 4,
        signal: ownerReportController.signal,
      }).then((res) => {
        if (res.status !== 'aborted' && !ownerReportController.signal.aborted) {
          setPlatformOwnerReport(res);
        }
        return res;
      });

      try {
        // 1. Trigger authoritative room-server refresh from RandSeed PlatformClient.data
        await refreshOwnerReport();
        const hydrated = getRuntimeGameStats();
        setServerStats(hydrated);

        // 2. Local preview ONLY: query Express gateway /api/stats (never called on hosted RandSeed platform)
        if (!isHostedRandseedPlatform()) {
          try {
            const statsUrl = new URL('./api/stats', window.location.href).href;
            const res = await fetch(statsUrl, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              signal: AbortSignal.timeout(1200),
            });
            if (res.ok) {
              const statsData = await res.json();
              if (statsData && typeof statsData === 'object') {
                setServerStats((prev: any) => {
                  const nextPurchased = Math.max(
                    Number(statsData.tokensPurchased) || 0,
                    Number(prev?.tokensPurchased) || 0
                  );
                  const nextClaimed = Math.max(
                    Number(statsData.tokensClaimed) || 0,
                    Number(prev?.tokensClaimed) || 0
                  );
                  const nextIssued = Math.max(
                    Number(statsData.tokensIssued) || 0,
                    Number(prev?.tokensIssued) || 0,
                    nextClaimed + nextPurchased
                  );
                  return {
                    ...statsData,
                    totalUsersCount: Math.max(Number(statsData.totalUsersCount) || 0, Number(prev?.totalUsersCount) || 0),
                    tokensIssued: nextIssued,
                    tokensClaimed: nextClaimed,
                    tokensPurchased: nextPurchased,
                    tokensPaidOut: Math.max(Number(statsData.tokensPaidOut) || 0, Number(prev?.tokensPaidOut) || 0),
                    houseDistributedTokens: Math.max(
                      Number(statsData.houseDistributedTokens) || 0,
                      Number(prev?.houseDistributedTokens) || 0
                    ),
                    totalRefillsCount: Math.max(Number(statsData.totalRefillsCount) || 0, Number(prev?.totalRefillsCount) || 0),
                    totalRoundsPlayed: Math.max(Number(statsData.totalRoundsPlayed) || 0, Number(prev?.totalRoundsPlayed) || 0),
                    totalVisits: Math.max(Number(statsData.totalVisits) || 0, Number(prev?.totalVisits) || 0),
                    totalTablesCreated: Math.max(Number(statsData.totalTablesCreated) || 0, Number(prev?.totalTablesCreated) || 0),
                    analyticsSource:
                      prev?.analyticsSource === 'platform_data' || statsData.analyticsSource === 'platform_data'
                        ? 'platform_data'
                        : 'durable_ledger',
                  };
                });
              }
            }
          } catch {
            // Local Express preview stats unavailable
          }
        }

        // 3. Await @randseed/game-sdk authenticated ownerReports.getPage() read
        await ownerReportsPromise;
      } catch {
        // Runtime snapshot stats already shown
      } finally {
        if (ownerReportAbortRef.current === ownerReportController) {
          ownerReportAbortRef.current = null;
        }
        setIsLoadingStats(false);
      }
    },
    [refreshOwnerReport]
  );

  useEffect(() => {
    if (open) {
      try {
        setServerStats(getRuntimeGameStats());
      } catch {
        // Ignore
      }
      void loadRuntimeStats(false);
    } else if (ownerReportAbortRef.current) {
      ownerReportAbortRef.current.abort();
      ownerReportAbortRef.current = null;
    }
    return () => {
      if (ownerReportAbortRef.current) {
        ownerReportAbortRef.current.abort();
        ownerReportAbortRef.current = null;
      }
    };
  }, [open, loadRuntimeStats]);

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.15 }}
            className="w-full max-w-2xl rounded-2xl bg-[#121915] border border-[#c6a364]/35 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
          >
            <div className="px-4 sm:px-6 py-3.5 sm:py-4 border-b border-white/10 flex items-center justify-between bg-black/30">
              <div className="flex items-center gap-2">
                <BarChart3 className="w-5 h-5 text-emerald-400 shrink-0" />
                <h3 className="text-sm sm:text-base font-bold text-white truncate">Game Statistics Overview</h3>
              </div>
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                <button
                  onClick={() => void loadRuntimeStats(false)}
                  disabled={isLoadingStats}
                  className="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold text-slate-300 hover:text-white bg-white/5 hover:bg-white/10 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RefreshCw className={cn('w-3.5 h-3.5 sm:w-4 sm:h-4', isLoadingStats && 'animate-spin')} />
                  <span className="hidden sm:inline">Refresh</span>
                </button>
                <button
                  onClick={onClose}
                  aria-label="Close report"
                  className="text-slate-400 hover:text-white p-1.5 rounded-lg transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden space-y-4 sm:space-y-5 text-sm">
              {statsError ? (
                <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300">
                  {statsError}
                </div>
              ) : (
                <>
                  {/* Primary Highlight: All-Time House Tokens Distributed & Total Users */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div className="rounded-xl bg-gradient-to-br from-[#1a2d21] to-[#111e16] border border-emerald-500/40 p-4 shadow-lg">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider text-emerald-300 flex items-center gap-1.5">
                          <CurrencyIcon currency="Chip" className="w-4 h-4" />
                          House Distributed Tokens
                        </span>
                        <span
                          className={cn(
                            'text-[10px] px-2 py-0.5 rounded-full border font-medium',
                            serverStats?.analyticsSource === 'platform_data'
                              ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/30'
                              : 'bg-amber-500/15 text-amber-200 border-amber-500/30'
                          )}
                        >
                          {serverStats?.analyticsSource === 'platform_data'
                            ? 'All-Time · platform.data'
                            : 'Local Ledger'}
                        </span>
                      </div>
                      <div className="text-2xl font-mono font-extrabold text-[#f5d97e] mt-2 flex items-baseline gap-2">
                        <span>{(serverStats?.houseDistributedTokens ?? 0).toLocaleString()}</span>
                        <span className="text-xs font-sans text-slate-400 font-normal">Game Coins</span>
                      </div>
                      <div className="mt-2 pt-2 border-t border-white/10 text-xs text-slate-300 flex justify-between">
                        <span>Total Issued: {(serverStats?.tokensIssued ?? 0).toLocaleString()}</span>
                        <span>Dealer Payouts: {(serverStats?.tokensPaidOut ?? 0).toLocaleString()}</span>
                      </div>
                    </div>

                    <div className="rounded-xl bg-gradient-to-br from-[#242116] to-[#17150e] border border-amber-500/40 p-4 shadow-lg">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                          <Users className="w-4 h-4" />
                          Total Registered Users
                        </span>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-200 border border-amber-500/30 font-medium">
                          All-Time
                        </span>
                      </div>
                      <div className="text-2xl font-mono font-extrabold text-white mt-2 flex items-baseline gap-2">
                        <span>{(serverStats?.totalUsersCount ?? 0).toLocaleString()}</span>
                        <span className="text-xs font-sans text-slate-400 font-normal">Players</span>
                      </div>
                      <div className="mt-2 pt-2 border-t border-white/10 text-xs text-slate-300 flex justify-between">
                        <span>Active Seated: {serverStats?.seatedPlayersCount ?? 0}</span>
                        <span>Refills Claimed: {(serverStats?.totalRefillsCount ?? 0).toLocaleString()}</span>
                      </div>
                    </div>
                  </div>

                  {/* Coin Issuance Breakdown (Claimed vs Purchased via platform.data) */}
                  <CoinIssuanceStatsCard
                    tokensIssued={serverStats?.tokensIssued ?? 0}
                    tokensClaimed={serverStats?.tokensClaimed ?? 0}
                    tokensPurchased={serverStats?.tokensPurchased ?? 0}
                    analyticsSource={serverStats?.analyticsSource}
                  />

                  {/* All-Time Cumulative & Live Room Statistics */}
                  <div className="rounded-xl bg-black/35 border border-white/10 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold uppercase tracking-wider text-emerald-400">
                        1. All-Time Totals &amp; Live Room Runtime
                      </span>
                      <span className="text-xs font-mono text-slate-400">
                        Uptime: {serverStats?.uptimeSeconds ?? 0}s
                      </span>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                      <div className="rounded-xl bg-white/5 p-3 border border-white/5">
                        <div className="text-xs text-slate-400">Active Tables</div>
                        <div className="text-lg font-mono font-bold text-white mt-1">
                          {serverStats?.activeRoomsCount ?? Object.values(tables).filter(t => t.status !== 'closed').length}
                        </div>
                      </div>
                      <div className="rounded-xl bg-white/5 p-3 border border-white/5">
                        <div className="text-xs text-slate-400">Seated Players</div>
                        <div className="text-lg font-mono font-bold text-emerald-400 mt-1">
                          {serverStats?.seatedPlayersCount ?? 0}
                        </div>
                      </div>
                      <div className="rounded-xl bg-white/5 p-3 border border-white/5">
                        <div className="text-xs text-slate-400">All-Time Rounds</div>
                        <div className="text-lg font-mono font-bold text-[#ffc53d] mt-1">
                          {(serverStats?.totalRoundsPlayed ?? 0).toLocaleString()}
                        </div>
                      </div>
                      <div className="rounded-xl bg-white/5 p-3 border border-white/5">
                        <div className="text-xs text-slate-400">All-Time Visits</div>
                        <div className="text-lg font-mono font-bold text-sky-400 mt-1">
                          {(serverStats?.totalVisits ?? 0).toLocaleString()}
                        </div>
                      </div>
                      <div className="rounded-xl bg-white/5 p-3 border border-white/5 col-span-2 sm:col-span-1">
                        <div className="text-xs text-slate-400">Tables Created</div>
                        <div className="text-lg font-mono font-bold text-amber-300 mt-1">
                          {(serverStats?.totalTablesCreated ?? 0).toLocaleString()}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Active Rooms Breakdown */}
                  <div className="rounded-xl bg-black/35 border border-white/10 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold uppercase tracking-wider text-[#f5d97e]">
                        2. Active Rooms Breakdown (@randseed/server-sdk)
                      </span>
                      <span className="text-xs font-mono px-2.5 py-0.5 rounded bg-white/5 text-slate-300">
                        Rules: {serverStats?.rulesVersion || 'blackjack-v1.2.0'}
                      </span>
                    </div>

                    <div className="space-y-2 max-h-44 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden pr-1">
                      {(serverStats?.rooms || []).map((room: any) => (
                        <div
                          key={room.id}
                          className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl bg-white/5 px-3.5 py-2.5 border border-white/5 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-bold text-white truncate">{room.name}</span>
                            <span
                              className={cn(
                                'px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase shrink-0',
                                room.mode === 'tournament'
                                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                                  : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                              )}
                            >
                              {room.mode}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 sm:gap-4 font-mono text-slate-300 shrink-0">
                            <span>
                              Seats: <strong className="text-white">{room.seatedPlayers}/{room.maxSeats}</strong>
                            </span>
                            <span>
                              Rounds: <strong className="text-[#ffc53d]">{room.roundsPlayed}</strong>
                            </span>
                            <span>
                              Visits: <strong className="text-sky-400">{room.visits}</strong>
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* 3. RandSeed SDK Authenticated Platform Owner Reports */}
                  <div className="rounded-xl bg-black/35 border border-white/10 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-bold uppercase tracking-wider text-sky-400">
                        3. Platform Reporter (SDK {RANDSEED_GAME_SDK_VERSION})
                      </span>
                      {platformOwnerReport?.status === 'loaded' ? (
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                          <span className="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                            Rev #{platformOwnerReport.revision}
                          </span>
                          {platformOwnerReport.environment && platformOwnerReport.releaseChannel && (
                            <span className="px-2 py-0.5 rounded bg-white/5 text-slate-300 border border-white/10 uppercase">
                              {platformOwnerReport.environment} · {platformOwnerReport.releaseChannel}
                            </span>
                          )}
                          {platformOwnerReport.health && (
                            <span
                              className={cn(
                                'px-2 py-0.5 rounded border uppercase',
                                platformOwnerReport.health.status === 'healthy'
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                  : platformOwnerReport.health.status === 'degraded'
                                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  : platformOwnerReport.health.status === 'failed'
                                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                  : 'bg-white/5 text-slate-300 border-white/10'
                              )}
                            >
                              Health: {platformOwnerReport.health.status}
                            </span>
                          )}
                          {platformOwnerReport.coverage && (
                            <span className="px-2 py-0.5 rounded bg-white/5 text-slate-300 border border-white/10 uppercase">
                              Coverage: {platformOwnerReport.coverage.status}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/5 text-slate-400">
                          ownerReports.getPage
                        </span>
                      )}
                    </div>

                    {platformOwnerReport?.status === 'loaded' ? (
                      platformOwnerReport.rows.length > 0 ? (
                        <div className="space-y-2 max-h-48 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                          {platformOwnerReport.rows.map((row, rowIdx) => {
                            const dimEntries = Object.entries(row.dimensions ?? {}) as Array<
                              [string, OwnerReportDimensionValue]
                            >;
                            const metricEntries = Object.entries(row.metrics ?? {}) as Array<
                              [string, OwnerReportMetric]
                            >;
                            return (
                              <div
                                key={`${row.definitionId}:${row.definitionVersion}:${row.projectionId}:${rowIdx}`}
                                className="rounded-xl bg-white/5 px-3.5 py-2.5 border border-white/10 space-y-2 text-xs"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-mono font-bold text-white">
                                    {row.definitionId} · {row.projectionId}
                                    <span className="text-slate-400 font-normal ml-1.5">({row.definitionVersion})</span>
                                  </span>
                                  {dimEntries.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {dimEntries.map(([dk, dv]) => (
                                        <span
                                          key={dk}
                                          className="px-2 py-0.5 rounded bg-black/40 border border-white/10 font-mono text-[10px] text-slate-300"
                                        >
                                          {dk}: {formatOwnerReportDimension(dv)}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                                {metricEntries.length > 0 && (
                                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 border-t border-white/5">
                                    {metricEntries.map(([mk, mv]) => (
                                      <div key={mk} className="flex items-baseline justify-between gap-2 bg-black/25 rounded-lg px-2.5 py-1.5">
                                        <span className="text-[11px] text-slate-400 truncate">{mk}</span>
                                        <span className="font-mono font-bold text-[#f5d97e] shrink-0">
                                          {formatOwnerReportMetric(mv)}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="rounded-xl bg-white/5 border border-white/5 px-3.5 py-2.5 text-xs text-slate-400">
                          Connected to authenticated Platform Reporter (Rev #{platformOwnerReport.revision}) — no published projection rows yet.
                        </div>
                      )
                    ) : platformOwnerReport?.status === 'error' ? (
                      <div className="rounded-xl bg-rose-500/10 border border-rose-500/25 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                        <div className="space-y-0.5">
                          <div className="font-mono font-semibold text-rose-300">
                            {platformOwnerReport.errorCode || 'OWNER_REPORTS_ERROR'}
                          </div>
                          <div className="text-rose-200/80">{platformOwnerReport.errorMessage}</div>
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-xl bg-white/5 border border-white/5 px-3.5 py-2.5 text-xs text-slate-400">
                        {platformOwnerReport?.errorMessage ||
                          (serverStats?.analyticsSource === 'platform_data'
                            ? 'Platform ownerReports.getPage is not enabled in this runtime; Sections 1 & 2 display live totals from PlatformClient.data.'
                            : 'Platform ownerReports.getPage is not enabled in this runtime; Sections 1 & 2 currently show local room ledger totals (platform.data not active on this host).')}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
