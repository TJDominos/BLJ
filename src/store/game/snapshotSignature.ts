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
  return `${roomId ?? ''}:${roomState.matchId ?? ''}:${roomState.matchSeq ?? 0}:${viewRev}:${rolloverPending ? '1' : '0'}:${resolvedId}:${confirmedOwner ? '1' : '0'}:${ownerAnalyticsSig}:${claimDaySig}:${purchaseFeedbackSig}:${rosterSig}:${disconnectedSig}`;
}
