import type { RoomPlayer } from '../../lib/randseedRuntime';

export function buildAppliedRoomSnapshotSignature(params: {
  roomState: Record<string, any>;
  viewRev: number;
  rolloverPending: boolean;
  resolvedId: string;
  confirmedOwner: boolean;
  roomId?: string;
  sdkPlayers?: RoomPlayer[];
}): string {
  const { roomState, viewRev, rolloverPending, resolvedId, confirmedOwner, roomId, sdkPlayers } = params;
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
  const rawPurchaseHistory = Array.isArray(roomState._privateState?.purchaseHistory)
    ? (roomState._privateState.purchaseHistory as Array<{
        requestId?: string;
        status?: string;
        coinsAdded?: number;
        timestamp?: number;
      }>)
    : [];
  const purchaseHistorySig = `${rawPurchaseHistory.length}:${rawPurchaseHistory
    .slice(0, 3)
    .map((p) => `${p.requestId ?? ''}:${p.status ?? ''}:${p.coinsAdded ?? 0}:${p.timestamp ?? 0}`)
    .join(',')}`;
  const pc = roomState._privateState?.playerCareer;
  const playerCareerSig = pc
    ? `${Number(pc.updatedAtMs || 0)}:${Number(pc.aggregates?.regularRounds || 0)}:${Number(pc.aggregates?.tournamentRounds || 0)}:${Number(pc.aggregates?.bestSingleWin || 0)}:${Number(pc.totalRecordedRoundsCount || 0)}:${Array.isArray(pc.recentRounds) ? pc.recentRounds.length : 0}:${Number(pc.standingFallback?.handsPlayed || 0)}`
    : '';
  const cs = roomState._privateState?.coinSummary;
  const coinSummarySig = cs
    ? `${Number(cs.updatedAtMs || 0)}:${Number(cs.totalAcquiredCoins || 0)}:${Number(cs.totalClaimedCoins || 0)}:${Number(cs.totalPurchasedCoins || 0)}:${Number(cs.totalRecordsCount || 0)}`
    : '';
  const hp = roomState._privateState?.historyPageResponse;
  const hr = roomState._privateState?.historyRefreshInFlight ? '1' : '0';
  const historyPageSig = `${hp ? `${hp.historyType ?? ''}:${Number(hp.pageSeq || 0)}` : ''}:${hr}`;
  const deadlineSig = `${Number(roomState.betDeadlineMs || 0)}:${Number(roomState.turnDeadlineMs || 0)}`;
  const walletSyncSig = `${String(roomState._privateState?.walletSyncState || '')}:${typeof roomState._privateState?.walletBalance === 'number' ? roomState._privateState.walletBalance : ''}:${String(roomState._privateState?.actionGuards?.claimRefill || '')}`;
  return `${roomId ?? ''}:${roomState.matchId ?? ''}:${roomState.matchSeq ?? 0}:${viewRev}:${rolloverPending ? '1' : '0'}:${resolvedId}:${confirmedOwner ? '1' : '0'}:${walletSyncSig}:${deadlineSig}:${ownerAnalyticsSig}:${claimDaySig}:${purchaseFeedbackSig}:${purchaseHistorySig}:${playerCareerSig}:${coinSummarySig}:${historyPageSig}:${rosterSig}:${disconnectedSig}`;
}
