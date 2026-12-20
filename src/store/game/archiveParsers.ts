import type { ArchiveHistoryEntry } from '../../lib/randseedRuntime';
import type {
  GameRecord,
  PersonalArchiveData,
  PersonalArchiveLegacyAggregates,
  SeatResult,
} from '../../types/blackjack';

export function createEmptyLegacyAggregates(): PersonalArchiveLegacyAggregates {
  return {
    regularRounds: 0,
    regularWins: 0,
    regularNet: 0,
    regularBlackjacks: 0,
    regularDoubles: 0,
    regularSplits: 0,
    regularSideBetHands: 0,
    regularSideBetWins: 0,
    regularSideBetNet: 0,
    regularSideBetGrossWin: 0,
    regularPairWins: 0,
    regularPlus3Wins: 0,
    tournamentRounds: 0,
    tournamentWins: 0,
    tournamentNet: 0,
    tournamentBlackjacks: 0,
    tournamentSideBetHands: 0,
    tournamentSideBetWins: 0,
    tournamentSideBetNet: 0,
    tournamentSideBetGrossWin: 0,
    tournamentPairWins: 0,
    tournamentPlus3Wins: 0,
    bestSingleWin: 0,
  };
}

export function createEmptyPersonalArchive(): PersonalArchiveData {
  return {
    records: [],
    legacyAggregates: createEmptyLegacyAggregates(),
    tournamentsEntered: 0,
    tournamentsWon: 0,
    tournamentPrizeCoinsWon: 0,
    totalArchivedMatches: 0,
  };
}

function resolveSelfIdWithinArchiveEntry(
  entry: ArchiveHistoryEntry,
  currentUserId: string | undefined,
  candidateIds: string[]
): string | undefined {
  const nonBotCandidates = candidateIds.filter((id) => id && !id.startsWith('bot_'));
  if (currentUserId && nonBotCandidates.includes(currentUserId)) {
    return currentUserId;
  }

  const summaryObj =
    entry.summary && typeof entry.summary === 'object' && !Array.isArray(entry.summary)
      ? (entry.summary as Record<string, any>)
      : {};
  const scoresObj =
    summaryObj.scores && typeof summaryObj.scores === 'object' && !Array.isArray(summaryObj.scores)
      ? (summaryObj.scores as Record<string, unknown>)
      : null;

  if (typeof entry.score === 'number' && Number.isFinite(entry.score) && scoresObj) {
    const matchingScoreIds = Object.entries(scoresObj)
      .filter(([pid, sc]) => !pid.startsWith('bot_') && typeof sc === 'number' && sc === entry.score)
      .map(([pid]) => pid);
    if (matchingScoreIds.length === 1) {
      return matchingScoreIds[0];
    }
    const candidateMatch = matchingScoreIds.find((pid) => nonBotCandidates.includes(pid));
    if (candidateMatch) return candidateMatch;
  }

  if (typeof entry.rank === 'number' && entry.rank >= 1 && scoresObj) {
    const rankedIds = Object.entries(scoresObj)
      .filter(([pid, sc]) => !pid.startsWith('bot_') && typeof sc === 'number')
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([pid]) => pid);
    if (rankedIds[entry.rank - 1]) {
      return rankedIds[entry.rank - 1];
    }
  }

  if (nonBotCandidates.length === 1) {
    return nonBotCandidates[0];
  }

  return currentUserId;
}

function readMetricNumber(
  metricsSource: Record<string, unknown> | any[] | undefined,
  statsObj: Record<string, unknown> | null,
  key: string
): number {
  if (statsObj && typeof statsObj[key] === 'number' && Number.isFinite(statsObj[key] as number)) {
    return Number(statsObj[key]);
  }
  if (Array.isArray(metricsSource)) {
    const found = metricsSource.find((m) => m && m.key === key && typeof m.value === 'number');
    if (found) return Number(found.value);
  } else if (metricsSource && typeof metricsSource === 'object') {
    const val = metricsSource[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return 0;
}

export function buildPersonalArchiveFromEntries(
  entries: ArchiveHistoryEntry[],
  currentUserId?: string
): PersonalArchiveData {
  const legacyAggregates = createEmptyLegacyAggregates();
  const records: GameRecord[] = [];
  const seenRoundIds = new Set<string>();
  const seenTournamentKeys = new Set<string>();
  let tournamentsEntered = 0;
  let tournamentsWon = 0;
  let tournamentPrizeCoinsWon = 0;

  for (const entry of entries) {
    const summaryObj =
      entry.summary && typeof entry.summary === 'object' && !Array.isArray(entry.summary)
        ? (entry.summary as Record<string, any>)
        : {};
    const customMetrics =
      summaryObj.customMetrics &&
      typeof summaryObj.customMetrics === 'object' &&
      !Array.isArray(summaryObj.customMetrics)
        ? (summaryObj.customMetrics as Record<string, any>)
        : {};

    const settledRounds: any[] = Array.isArray(customMetrics.settledRounds)
      ? customMetrics.settledRounds
      : [];
    const tournamentResults: any[] = Array.isArray(customMetrics.tournamentResults)
      ? customMetrics.tournamentResults
      : [];
    const settlementUnit =
      customMetrics.settlementUnit &&
      typeof customMetrics.settlementUnit === 'object' &&
      !Array.isArray(customMetrics.settlementUnit)
        ? (customMetrics.settlementUnit as Record<string, any>)
        : null;

    const candidateSet = new Set<string>();
    for (const r of settledRounds) {
      if (Array.isArray(r?.seatResults)) {
        for (const sr of r.seatResults) {
          if (typeof sr?.userId === 'string' && sr.userId) candidateSet.add(sr.userId);
        }
      }
    }
    for (const tr of tournamentResults) {
      if (Array.isArray(tr?.participantIds)) {
        for (const pid of tr.participantIds) {
          if (typeof pid === 'string' && pid) candidateSet.add(pid);
        }
      }
      if (Array.isArray(tr?.record?.winners)) {
        for (const w of tr.record.winners) {
          if (typeof w?.userId === 'string' && w.userId) candidateSet.add(w.userId);
        }
      }
    }
    if (Array.isArray(settlementUnit?.participants)) {
      for (const p of settlementUnit.participants) {
        if (typeof p?.playerId === 'string' && p.playerId) candidateSet.add(p.playerId);
      }
    }
    if (summaryObj.scores && typeof summaryObj.scores === 'object' && !Array.isArray(summaryObj.scores)) {
      for (const pid of Object.keys(summaryObj.scores)) {
        candidateSet.add(pid);
      }
    }

    const selfEntryId = resolveSelfIdWithinArchiveEntry(
      entry,
      currentUserId,
      Array.from(candidateSet)
    );
    const normalizedSelfId = currentUserId || selfEntryId || 'me';

    for (const tr of tournamentResults) {
      const rec = tr?.record;
      if (!rec || typeof rec !== 'object') continue;
      const tKey = `${tr.tableId || 'table'}:${rec.id || rec.timestamp || entry.matchId}`;
      if (seenTournamentKeys.has(tKey)) continue;

      const participantIds: string[] = Array.isArray(tr.participantIds) ? tr.participantIds : [];
      const winners: any[] = Array.isArray(rec.winners) ? rec.winners : [];
      const inParticipants = Boolean(selfEntryId && participantIds.includes(selfEntryId));
      const winnerIdx = selfEntryId ? winners.findIndex((w) => w?.userId === selfEntryId) : -1;

      if (inParticipants || winnerIdx !== -1) {
        seenTournamentKeys.add(tKey);
        tournamentsEntered += 1;
        const ticketPrice = Number(rec.ticketPrice || 0);
        const prizeCoins = winnerIdx !== -1 ? Number(winners[winnerIdx]?.prizeCoins || 0) : 0;
        tournamentPrizeCoinsWon += prizeCoins - ticketPrice;
        if (winnerIdx === 0 || prizeCoins > 0) {
          tournamentsWon += 1;
        }
      }
    }

    let matchHadMyDetailedRounds = false;
    for (const sr of settledRounds) {
      if (!sr || typeof sr !== 'object') continue;
      const roundId = typeof sr.roundId === 'string' && sr.roundId ? sr.roundId : '';
      if (!roundId || seenRoundIds.has(roundId)) continue;

      const rawSeatResults: SeatResult[] = Array.isArray(sr.seatResults) ? sr.seatResults : [];
      if (rawSeatResults.length === 0) continue;

      const mySeats = selfEntryId
        ? rawSeatResults.filter((s) => s && s.userId === selfEntryId)
        : [];
      if (mySeats.length === 0) continue;

      seenRoundIds.add(roundId);
      matchHadMyDetailedRounds = true;

      const normalizedSeatResults: SeatResult[] = rawSeatResults.map((s) =>
        selfEntryId && s.userId === selfEntryId ? { ...s, userId: normalizedSelfId } : s
      );

      const amountWon =
        (selfEntryId && sr.winnings && typeof sr.winnings[selfEntryId] === 'number'
          ? sr.winnings[selfEntryId]
          : 0) || 0;
      const totalNet = mySeats.reduce((sum, s) => sum + (Number(s.net) || 0), 0);
      const hasBlackjack = mySeats.some((s) => (s.action || '').toLowerCase().includes('blackjack'));
      const resType: GameRecord['result'] = hasBlackjack
        ? 'blackjack'
        : totalNet > 0
        ? 'win'
        : totalNet < 0
        ? 'lose'
        : 'push';

      records.push({
        id: roundId,
        tableId: typeof sr.tableId === 'string' && sr.tableId ? sr.tableId : 'table_1',
        tableMode: sr.tableMode === 'tournament' ? 'tournament' : 'regular',
        tableName: typeof sr.tableName === 'string' && sr.tableName ? sr.tableName : undefined,
        tableMinBet: typeof sr.tableMinBet === 'number' ? sr.tableMinBet : undefined,
        result: resType,
        amountWon,
        timestamp: Number(sr.timestamp) || entry.endTime || entry.startTime || Date.now(),
        seatResults: normalizedSeatResults,
        dealerScore: typeof sr.dealerScore === 'number' ? sr.dealerScore : undefined,
        currency: 'Gcoin',
      });
    }

    if (!matchHadMyDetailedRounds && settledRounds.length === 0) {
      const statsObj =
        entry.stats && typeof entry.stats === 'object' && !Array.isArray(entry.stats)
          ? (entry.stats as Record<string, unknown>)
          : null;
      const participants: any[] = Array.isArray(settlementUnit?.participants)
        ? settlementUnit!.participants
        : [];
      const myParticipant = selfEntryId
        ? participants.find((p) => p && p.playerId === selfEntryId)
        : participants.length === 1
        ? participants[0]
        : undefined;
      const metricsSource: Record<string, unknown> | any[] | undefined =
        myParticipant?.metrics && typeof myParticipant.metrics === 'object'
          ? myParticipant.metrics
          : undefined;

      const handsPlayed = readMetricNumber(metricsSource, statsObj, 'hands_played');
      const handsWon = readMetricNumber(metricsSource, statsObj, 'hands_won');
      const blackjacks = readMetricNumber(metricsSource, statsObj, 'blackjack_count');
      const doubles = readMetricNumber(metricsSource, statsObj, 'double_count');
      const splits = readMetricNumber(metricsSource, statsObj, 'split_count');
      const sideBetHands = readMetricNumber(metricsSource, statsObj, 'side_bet_hands');
      const sideBetWins = readMetricNumber(metricsSource, statsObj, 'side_bet_wins');
      const sideBetNet = readMetricNumber(metricsSource, statsObj, 'side_bet_net');
      const sideBetGrossWin = readMetricNumber(metricsSource, statsObj, 'side_bet_gross_win');
      const pairWins = readMetricNumber(metricsSource, statsObj, 'pair_wins');
      const plus3Wins = readMetricNumber(metricsSource, statsObj, 'plus3_wins');
      const bestSingleWin = readMetricNumber(metricsSource, statsObj, 'best_single_win');
      const netDelta =
        readMetricNumber(metricsSource, statsObj, 'net_coins_delta') ||
        (typeof myParticipant?.score === 'number' ? Number(myParticipant.score) : 0);

      const hasAnyStats =
        handsPlayed > 0 ||
        netDelta !== 0 ||
        Boolean(myParticipant) ||
        (statsObj !== null && Object.keys(statsObj).length > 0);

      if (hasAnyStats) {
        const metaMode = settlementUnit?.metadata?.mode === 'tournament' ? 'tournament' : 'regular';
        const effectiveHands = handsPlayed > 0 ? handsPlayed : 1;
        const effectiveWins =
          handsPlayed > 0
            ? handsWon
            : myParticipant?.outcome === 'win' || netDelta > 0
            ? 1
            : 0;

        if (bestSingleWin > legacyAggregates.bestSingleWin) {
          legacyAggregates.bestSingleWin = bestSingleWin;
        } else if (netDelta > legacyAggregates.bestSingleWin) {
          legacyAggregates.bestSingleWin = netDelta;
        }

        if (metaMode === 'tournament') {
          legacyAggregates.tournamentRounds += effectiveHands;
          legacyAggregates.tournamentWins += effectiveWins;
          legacyAggregates.tournamentNet += netDelta;
          legacyAggregates.tournamentBlackjacks += blackjacks;
          legacyAggregates.tournamentSideBetHands += sideBetHands;
          legacyAggregates.tournamentSideBetWins += sideBetWins;
          legacyAggregates.tournamentSideBetNet += sideBetNet;
          legacyAggregates.tournamentSideBetGrossWin += sideBetGrossWin;
          legacyAggregates.tournamentPairWins += pairWins;
          legacyAggregates.tournamentPlus3Wins += plus3Wins;
        } else {
          legacyAggregates.regularRounds += effectiveHands;
          legacyAggregates.regularWins += effectiveWins;
          legacyAggregates.regularNet += netDelta;
          legacyAggregates.regularBlackjacks += blackjacks;
          legacyAggregates.regularDoubles += doubles;
          legacyAggregates.regularSplits += splits;
          legacyAggregates.regularSideBetHands += sideBetHands;
          legacyAggregates.regularSideBetWins += sideBetWins;
          legacyAggregates.regularSideBetNet += sideBetNet;
          legacyAggregates.regularSideBetGrossWin += sideBetGrossWin;
          legacyAggregates.regularPairWins += pairWins;
          legacyAggregates.regularPlus3Wins += plus3Wins;
        }

        const legacyId = `archive_${entry.matchId}`;
        if (!seenRoundIds.has(legacyId)) {
          seenRoundIds.add(legacyId);
          const actionLabel =
            blackjacks > 0
              ? 'blackjack'
              : effectiveWins > 0 || netDelta > 0
              ? 'won'
              : netDelta < 0
              ? 'lost'
              : 'push';
          records.push({
            id: legacyId,
            tableId:
              typeof settlementUnit?.metadata?.tableId === 'string' &&
              settlementUnit.metadata.tableId
                ? settlementUnit.metadata.tableId
                : 'table_1',
            tableMode: metaMode,
            tableName:
              typeof settlementUnit?.metadata?.tableName === 'string' &&
              settlementUnit.metadata.tableName
                ? settlementUnit.metadata.tableName
                : undefined,
            result:
              blackjacks > 0
                ? 'blackjack'
                : netDelta > 0
                ? 'win'
                : netDelta < 0
                ? 'lose'
                : 'push',
            amountWon: Math.max(0, netDelta),
            timestamp: entry.endTime || entry.startTime || Date.now(),
            seatResults: [
              {
                seatIndex: 0,
                userId: normalizedSelfId,
                bet: 0,
                sideBetWin: sideBetGrossWin,
                net: netDelta,
                action: actionLabel,
              },
            ],
            currency: 'Gcoin',
          });
        }
      }
    }
  }

  records.sort((a, b) => b.timestamp - a.timestamp);

  return {
    records,
    legacyAggregates,
    tournamentsEntered,
    tournamentsWon,
    tournamentPrizeCoinsWon,
    totalArchivedMatches: entries.length,
  };
}
