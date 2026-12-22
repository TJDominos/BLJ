import type {
  CoinPurchaseRecord,
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
  PlayerCoinSummary,
  PlayerHistoryPageResponse,
} from './storeTypes';

export function mergeUniqueRoundPages(
  ...lists: Array<readonly PlayerCareerRoundRecord[] | undefined>
): PlayerCareerRoundRecord[] {
  const byId = new Map<string, PlayerCareerRoundRecord>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const rec of list) {
      if (!rec || typeof rec.id !== 'string' || !rec.id.trim()) continue;
      const key = rec.id.trim().replace(/^rec_/, '');
      const prev = byId.get(key);
      if (!prev || (rec.timestamp || 0) >= (prev.timestamp || 0)) {
        byId.set(key, { ...rec, id: key });
      }
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => (b.timestamp || 0) - (a.timestamp || 0) || b.id.localeCompare(a.id)
  );
}

export function mergeUniqueCoinPages(
  ...lists: Array<readonly CoinPurchaseRecord[] | undefined>
): CoinPurchaseRecord[] {
  const byReq = new Map<string, CoinPurchaseRecord>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const rec of list) {
      if (!rec || typeof rec.requestId !== 'string' || !rec.requestId.trim()) continue;
      const reqId = rec.requestId.trim();
      const prev = byReq.get(reqId);
      if (
        !prev ||
        (rec.status === 'FULFILLED' && prev.status !== 'FULFILLED') ||
        (rec.coinsAdded || 0) > (prev.coinsAdded || 0) ||
        (rec.timestamp || 0) > (prev.timestamp || 0)
      ) {
        byReq.set(reqId, { ...rec, requestId: reqId });
      }
    }
  }
  return Array.from(byReq.values()).sort(
    (a, b) => (b.timestamp || 0) - (a.timestamp || 0) || b.requestId.localeCompare(a.requestId)
  );
}

export interface HistoryPaginationStateSlice {
  coinPurchaseHistory: CoinPurchaseRecord[];
  playerCoinSummary: PlayerCoinSummary | null;
  playerCareer: PlayerCareerSnapshot | null;
  loadedCareerRounds: PlayerCareerRoundRecord[];
  roundsHistoryNextCursor: string | null;
  roundsHistoryHasMore: boolean;
  roundsHistoryTotalCount: number;
  loadedCoinRecords: CoinPurchaseRecord[];
  coinsHistoryNextCursor: string | null;
  coinsHistoryHasMore: boolean;
  coinsHistoryTotalCount: number;
  lastHistoryPageSeq: number;
  historyRefreshInFlight: boolean;
}

export function createEmptyHistoryPaginationSlice(): HistoryPaginationStateSlice {
  return {
    coinPurchaseHistory: [],
    playerCoinSummary: null,
    playerCareer: null,
    loadedCareerRounds: [],
    roundsHistoryNextCursor: null,
    roundsHistoryHasMore: false,
    roundsHistoryTotalCount: 0,
    loadedCoinRecords: [],
    coinsHistoryNextCursor: null,
    coinsHistoryHasMore: false,
    coinsHistoryTotalCount: 0,
    lastHistoryPageSeq: 0,
    historyRefreshInFlight: false,
  };
}

export function computeHistoryPaginationPatch(params: {
  prev: HistoryPaginationStateSlice;
  privateState: Record<string, any> | undefined;
  isSameIdentity: boolean;
}): HistoryPaginationStateSlice {
  const { prev, privateState, isSameIdentity } = params;

  const snapshotCoinHistory: CoinPurchaseRecord[] = Array.isArray(privateState?.purchaseHistory)
    ? (privateState!.purchaseHistory as CoinPurchaseRecord[])
    : isSameIdentity
    ? prev.coinPurchaseHistory
    : [];

  const rawCoinSummary = privateState?.coinSummary;
  const playerCoinSummary: PlayerCoinSummary | null =
    rawCoinSummary && typeof rawCoinSummary === 'object' && typeof rawCoinSummary.totalAcquiredCoins === 'number'
      ? (rawCoinSummary as PlayerCoinSummary)
      : isSameIdentity
      ? prev.playerCoinSummary
      : null;

  const rawCareer = privateState?.playerCareer;
  const playerCareer: PlayerCareerSnapshot | null =
    rawCareer && typeof rawCareer === 'object' && rawCareer.aggregates && Array.isArray(rawCareer.recentRounds)
      ? (rawCareer as PlayerCareerSnapshot)
      : isSameIdentity
      ? prev.playerCareer
      : null;

  const rawPage = privateState?.historyPageResponse as PlayerHistoryPageResponse | null | undefined;
  let lastHistoryPageSeq = isSameIdentity ? prev.lastHistoryPageSeq : 0;
  let loadedCareerRounds = mergeUniqueRoundPages(
    isSameIdentity ? prev.loadedCareerRounds : [],
    playerCareer?.recentRounds
  );
  let loadedCoinRecords = mergeUniqueCoinPages(
    isSameIdentity ? prev.loadedCoinRecords : [],
    snapshotCoinHistory
  );

  let roundsHistoryNextCursor = isSameIdentity ? prev.roundsHistoryNextCursor : null;
  let roundsHistoryHasMore = isSameIdentity ? prev.roundsHistoryHasMore : false;
  let roundsHistoryTotalCount = Math.max(
    isSameIdentity ? prev.roundsHistoryTotalCount : 0,
    playerCareer?.totalRecordedRoundsCount || 0,
    loadedCareerRounds.length
  );

  let coinsHistoryNextCursor = isSameIdentity ? prev.coinsHistoryNextCursor : null;
  let coinsHistoryHasMore = isSameIdentity ? prev.coinsHistoryHasMore : false;
  let coinsHistoryTotalCount = Math.max(
    isSameIdentity ? prev.coinsHistoryTotalCount : 0,
    playerCoinSummary?.totalRecordsCount || 0,
    loadedCoinRecords.length
  );

  // Initialize first-page server cursors if we have not paginated deeper yet
  if (
    roundsHistoryNextCursor === null &&
    !roundsHistoryHasMore &&
    loadedCareerRounds.length < roundsHistoryTotalCount &&
    typeof playerCareer?.roundsNextCursor === 'string' &&
    playerCareer.roundsNextCursor
  ) {
    roundsHistoryNextCursor = playerCareer.roundsNextCursor;
    roundsHistoryHasMore = true;
  }
  if (
    coinsHistoryNextCursor === null &&
    !coinsHistoryHasMore &&
    loadedCoinRecords.length < coinsHistoryTotalCount &&
    typeof playerCoinSummary?.coinsNextCursor === 'string' &&
    playerCoinSummary.coinsNextCursor
  ) {
    coinsHistoryNextCursor = playerCoinSummary.coinsNextCursor;
    coinsHistoryHasMore = true;
  }

  if (
    rawPage &&
    typeof rawPage === 'object' &&
    typeof rawPage.pageSeq === 'number' &&
    rawPage.pageSeq > lastHistoryPageSeq
  ) {
    lastHistoryPageSeq = rawPage.pageSeq;
    if (rawPage.historyType === 'rounds') {
      loadedCareerRounds = mergeUniqueRoundPages(loadedCareerRounds, rawPage.roundItems);
      roundsHistoryNextCursor = rawPage.nextCursor ?? null;
      roundsHistoryHasMore = Boolean(rawPage.hasMore && rawPage.nextCursor);
      roundsHistoryTotalCount = Math.max(
        roundsHistoryTotalCount,
        Number(rawPage.totalCount || 0),
        loadedCareerRounds.length
      );
    } else if (rawPage.historyType === 'coins') {
      loadedCoinRecords = mergeUniqueCoinPages(loadedCoinRecords, rawPage.coinItems);
      coinsHistoryNextCursor = rawPage.nextCursor ?? null;
      coinsHistoryHasMore = Boolean(rawPage.hasMore && rawPage.nextCursor);
      coinsHistoryTotalCount = Math.max(
        coinsHistoryTotalCount,
        Number(rawPage.totalCount || 0),
        loadedCoinRecords.length
      );
    }
  }

  return {
    coinPurchaseHistory: snapshotCoinHistory,
    playerCoinSummary,
    playerCareer,
    loadedCareerRounds,
    roundsHistoryNextCursor,
    roundsHistoryHasMore,
    roundsHistoryTotalCount,
    loadedCoinRecords,
    coinsHistoryNextCursor,
    coinsHistoryHasMore,
    coinsHistoryTotalCount,
    lastHistoryPageSeq,
    historyRefreshInFlight: Boolean(privateState?.historyRefreshInFlight),
  };
}
