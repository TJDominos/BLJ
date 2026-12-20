import type { GameRecord, PersonalArchiveData, Table } from '@/types/blackjack';
import type {
  PlayerCareerRoundRecord,
  PlayerCareerSnapshot,
} from '@/backend/platform/playerCareerTypes';

export interface RankAggregatedStats {
  totalRounds: number;
  totalWins: number;
  overallWinRate: number;
  totalNet: number;
  bestSingleWin: number;
  sideBets: {
    hands: number;
    wins: number;
    net: number;
    grossWin: number;
    pairWins: number;
    plus3Wins: number;
  };
  regular: {
    rounds: number;
    wins: number;
    winRate: number;
    net: number;
    blackjacks: number;
    doubles: number;
    splits: number;
    sideBetHands: number;
    sideBetWins: number;
    sideBetNet: number;
    sideBetGrossWin: number;
    pairWins: number;
    plus3Wins: number;
  };
  tournament: {
    entered: number;
    topFinishes: number;
    rounds: number;
    wins: number;
    winRate: number;
    net: number;
    blackjacks: number;
    sideBetHands: number;
    sideBetWins: number;
    sideBetNet: number;
    sideBetGrossWin: number;
    pairWins: number;
    plus3Wins: number;
  };
}

export function mergeRankPlayerRecords(
  tables: Record<string, Table>,
  gameRecords: GameRecord[],
  personalArchive: PersonalArchiveData,
  playerCareer: PlayerCareerSnapshot | null | undefined,
  currentUserId?: string | null,
  loadedCareerRounds?: readonly PlayerCareerRoundRecord[]
): GameRecord[] {
  const recordMap = new Map<string, GameRecord>();
  const myId = currentUserId || undefined;

  // 1. Live table roundHistory across all active tables in the room
  for (const table of Object.values(tables)) {
    const history = Array.isArray(table.roundHistory) ? table.roundHistory : [];
    for (const summary of history) {
      if (!summary || !summary.roundId || !Array.isArray(summary.seatResults)) continue;
      const mySeats = myId
        ? summary.seatResults.filter((sr) => sr.userId === myId || sr.userId === 'me')
        : summary.seatResults;
      if (mySeats.length === 0) continue;

      const totalNet = mySeats.reduce((sum, sr) => sum + (sr.net || 0), 0);
      const amountWon =
        myId && typeof summary.winnings?.[myId] === 'number'
          ? summary.winnings[myId]
          : totalNet;
      const hasBlackjack = mySeats.some((sr) =>
        String(sr.action || '').toLowerCase().includes('blackjack')
      );
      const resType: 'win' | 'lose' | 'push' | 'blackjack' = hasBlackjack
        ? 'blackjack'
        : totalNet > 0
        ? 'win'
        : totalNet < 0
        ? 'lose'
        : 'push';

      recordMap.set(summary.roundId, {
        id: summary.roundId,
        tableId: table.id,
        tableName: table.name,
        tableMode: table.settings.mode,
        tableMinBet: table.settings.minBet,
        result: resType,
        amountWon,
        timestamp: summary.timestamp || Date.now(),
        seatResults: mySeats,
        dealerScore: summary.dealerScore,
        currency: 'Gcoin',
      });
    }
  }

  // 2. Durable cross-room & cross-release rounds from server platform.data (recent + paginated pages)
  const careerRoundSources: Array<readonly PlayerCareerRoundRecord[] | undefined> = [
    playerCareer?.recentRounds,
    loadedCareerRounds,
  ];
  for (const roundList of careerRoundSources) {
    if (!Array.isArray(roundList)) continue;
    for (const rec of roundList) {
      if (!rec || !rec.id) continue;
      const key = rec.id.replace(/^rec_/, '');
      if (recordMap.has(key)) continue;
      const mySeats = (rec.seatResults || []).filter((sr) =>
        myId ? sr.userId === myId || sr.userId === 'me' : true
      );
      if (mySeats.length === 0) continue;
      recordMap.set(key, {
        ...rec,
        id: key,
        tableName: rec.tableName || tables[rec.tableId]?.name || 'Table #1',
        tableMode: rec.tableMode || tables[rec.tableId]?.settings.mode || 'regular',
        tableMinBet: rec.tableMinBet || tables[rec.tableId]?.settings.minBet || 10,
        seatResults: mySeats,
      });
    }
  }

  // 3. Live session gameRecords captured in store
  for (const rec of gameRecords) {
    if (!rec || !rec.id || rec.id.startsWith('archive_')) continue;
    const key = rec.id.replace(/^rec_/, '');
    if (recordMap.has(key)) continue;
    const mySeats = (rec.seatResults || []).filter((sr) =>
      myId ? sr.userId === myId || sr.userId === 'me' : true
    );
    if (mySeats.length === 0) continue;
    const liveTable = tables[rec.tableId];
    recordMap.set(key, {
      ...rec,
      id: key,
      tableName: rec.tableName || liveTable?.name || 'Table #1',
      tableMode: rec.tableMode || liveTable?.settings.mode || 'regular',
      tableMinBet: rec.tableMinBet || liveTable?.settings.minBet || 10,
      seatResults: mySeats,
    });
  }

  // 4. Detailed cross-match persisted records from personalArchive
  for (const rec of personalArchive.records) {
    if (!rec || !rec.id || rec.id.startsWith('archive_')) continue;
    const key = rec.id.replace(/^rec_/, '');
    if (recordMap.has(key)) continue;
    const mySeats = (rec.seatResults || []).filter((sr) =>
      myId ? sr.userId === myId || sr.userId === 'me' : sr.userId === 'me'
    );
    if (mySeats.length === 0) continue;
    recordMap.set(key, {
      ...rec,
      id: key,
      seatResults: mySeats,
    });
  }

  if (recordMap.size === 0) {
    for (const rec of personalArchive.records) {
      if (!rec || !rec.id) continue;
      recordMap.set(rec.id, rec);
    }
  }

  return Array.from(recordMap.values()).sort(
    (a, b) => (b.timestamp || 0) - (a.timestamp || 0)
  );
}

export function aggregateRankStats(
  tables: Record<string, Table>,
  playerRecords: GameRecord[],
  personalArchive: PersonalArchiveData,
  playerCareer: PlayerCareerSnapshot | null | undefined,
  currentUserId?: string | null
): RankAggregatedStats {
  const myId = currentUserId || undefined;
  const legacy = personalArchive.legacyAggregates;
  const careerAgg = playerCareer?.aggregates;
  const careerHasRounds = Boolean(
    careerAgg &&
      (careerAgg.regularRounds > 0 ||
        careerAgg.tournamentRounds > 0 ||
        careerAgg.tournamentsEntered > 0)
  );

  const careerRecentIds = new Set<string>(
    (playerCareer?.recentRounds || []).map((r) => r.id.replace(/^rec_/, ''))
  );
  const archiveOnlyIds = new Set<string>();
  const liveIds = new Set<string>();
  for (const t of Object.values(tables)) {
    for (const s of t.roundHistory || []) {
      if (s?.roundId) liveIds.add(s.roundId.replace(/^rec_/, ''));
    }
  }
  for (const rec of personalArchive.records) {
    if (rec?.id && !rec.id.startsWith('archive_')) {
      const k = rec.id.replace(/^rec_/, '');
      if (!liveIds.has(k) && !careerRecentIds.has(k)) {
        archiveOnlyIds.add(k);
      }
    }
  }

  // Always preserve personalArchive.legacyAggregates (disjoint from detailed records in archiveParsers.ts)
  let regularRounds = legacy.regularRounds + (careerHasRounds ? careerAgg!.regularRounds : 0);
  let regularWins = legacy.regularWins + (careerHasRounds ? careerAgg!.regularWins : 0);
  let regularNet = legacy.regularNet + (careerHasRounds ? careerAgg!.regularNet : 0);
  let regularBlackjacks =
    legacy.regularBlackjacks + (careerHasRounds ? careerAgg!.regularBlackjacks : 0);
  let regularDoubles = legacy.regularDoubles + (careerHasRounds ? careerAgg!.regularDoubles : 0);
  let regularSplits = legacy.regularSplits + (careerHasRounds ? careerAgg!.regularSplits : 0);
  let regularSideBetHands =
    legacy.regularSideBetHands + (careerHasRounds ? careerAgg!.regularSideBetHands : 0);
  let regularSideBetWins =
    legacy.regularSideBetWins + (careerHasRounds ? careerAgg!.regularSideBetWins : 0);
  let regularSideBetNet =
    legacy.regularSideBetNet + (careerHasRounds ? careerAgg!.regularSideBetNet : 0);
  let regularSideBetGrossWin =
    legacy.regularSideBetGrossWin + (careerHasRounds ? careerAgg!.regularSideBetGrossWin : 0);
  let regularPairWins = legacy.regularPairWins + (careerHasRounds ? careerAgg!.regularPairWins : 0);
  let regularPlus3Wins =
    legacy.regularPlus3Wins + (careerHasRounds ? careerAgg!.regularPlus3Wins : 0);
  let bestSingleWin = Math.max(
    legacy.bestSingleWin,
    careerHasRounds ? careerAgg!.bestSingleWin : 0
  );

  let tournamentRounds =
    legacy.tournamentRounds + (careerHasRounds ? careerAgg!.tournamentRounds : 0);
  let tournamentWins = legacy.tournamentWins + (careerHasRounds ? careerAgg!.tournamentWins : 0);
  let tournamentNet = legacy.tournamentNet + (careerHasRounds ? careerAgg!.tournamentNet : 0);
  let tournamentBlackjacks =
    legacy.tournamentBlackjacks + (careerHasRounds ? careerAgg!.tournamentBlackjacks : 0);
  let tournamentSideBetHands =
    legacy.tournamentSideBetHands + (careerHasRounds ? careerAgg!.tournamentSideBetHands : 0);
  let tournamentSideBetWins =
    legacy.tournamentSideBetWins + (careerHasRounds ? careerAgg!.tournamentSideBetWins : 0);
  let tournamentSideBetNet =
    legacy.tournamentSideBetNet + (careerHasRounds ? careerAgg!.tournamentSideBetNet : 0);
  let tournamentSideBetGrossWin =
    legacy.tournamentSideBetGrossWin + (careerHasRounds ? careerAgg!.tournamentSideBetGrossWin : 0);
  let tournamentPairWins =
    legacy.tournamentPairWins + (careerHasRounds ? careerAgg!.tournamentPairWins : 0);
  let tournamentPlus3Wins =
    legacy.tournamentPlus3Wins + (careerHasRounds ? careerAgg!.tournamentPlus3Wins : 0);

  const firstCareerTs = playerCareer?.firstRecordedRoundTs || 0;
  const careerUpdatedAt = playerCareer?.updatedAtMs || 0;
  const obs = { regDoubles: 0, regSplits: 0, regSb: [0, 0, 0, 0, 0, 0], trnSb: [0, 0, 0, 0, 0, 0] };

  for (const record of playerRecords) {
    if (record.id.startsWith('archive_')) continue;
    const isTournament = record.tableMode === 'tournament';
    const minBetRef = record.tableMinBet || 10;
    const mySeats = (record.seatResults || []).filter((sr) =>
      myId ? sr.userId === myId || sr.userId === 'me' : sr.userId === 'me'
    );

    // Always scan bestSingleWin & side-bet/double/split floors across all known detailed records (idempotent)
    for (const seat of mySeats) {
      const seatNet = Number(seat.net || 0);
      if (seatNet > bestSingleWin) bestSingleWin = seatNet;
      const actionLower = String(seat.action || '').toLowerCase();
      const sbWager = Number(seat.sideBet || 0);
      const sbWin = Number(seat.sideBetWin || 0);
      const bucket = isTournament ? obs.trnSb : obs.regSb;
      if (!isTournament) {
        if (seat.isDouble || actionLower.includes('double') || seat.bet > minBetRef * 1.5) obs.regDoubles += 1;
        if (seat.isSplit) obs.regSplits += 1;
      }
      if (sbWager > 0 || sbWin > 0) {
        bucket[0] += 1;
        if (sbWin > 0) bucket[1] += 1;
        bucket[2] += sbWin - sbWager;
        bucket[3] += sbWin;
      }
      if (Number(seat.pairWin || 0) > 0) bucket[4] += 1;
      if (Number(seat.plus3Win || 0) > 0) bucket[5] += 1;
    }

    const normId = record.id.replace(/^rec_/, '');
    if (careerHasRounds) {
      if (careerRecentIds.has(normId)) continue;
      if (archiveOnlyIds.has(normId)) {
        if (firstCareerTs > 0 && (record.timestamp || 0) >= firstCareerTs) continue;
      } else if (careerUpdatedAt > 0 && (record.timestamp || 0) <= careerUpdatedAt) {
        continue;
      }
    }

    for (const seat of mySeats) {
      const net = Number(seat.net || 0);
      const actionLower = String(seat.action || '').toLowerCase();
      const isWin = actionLower.includes('won') || actionLower.includes('blackjack') || net > 0;
      const isBJ = actionLower.includes('blackjack');
      const sbWager = Number(seat.sideBet || 0);
      const sbWin = Number(seat.sideBetWin || 0);
      const hasSb = sbWager > 0 || sbWin > 0;
      const pWin = Number(seat.pairWin || 0);
      const p3Win = Number(seat.plus3Win || 0);
      if (net > bestSingleWin) bestSingleWin = net;

      if (isTournament) {
        tournamentRounds += 1;
        if (isWin) tournamentWins += 1;
        if (isBJ) tournamentBlackjacks += 1;
        tournamentNet += net;
        if (hasSb) {
          tournamentSideBetHands += 1;
          if (sbWin > 0) tournamentSideBetWins += 1;
          tournamentSideBetGrossWin += sbWin;
          tournamentSideBetNet += sbWin - sbWager;
        }
        if (pWin > 0) tournamentPairWins += 1;
        if (p3Win > 0) tournamentPlus3Wins += 1;
      } else {
        regularRounds += 1;
        if (isWin) regularWins += 1;
        if (isBJ) regularBlackjacks += 1;
        if (seat.isDouble || actionLower.includes('double') || seat.bet > minBetRef * 1.5) regularDoubles += 1;
        if (seat.isSplit) regularSplits += 1;
        regularNet += net;
        if (hasSb) {
          regularSideBetHands += 1;
          if (sbWin > 0) regularSideBetWins += 1;
          regularSideBetGrossWin += sbWin;
          regularSideBetNet += sbWin - sbWager;
        }
        if (pWin > 0) regularPairWins += 1;
        if (p3Win > 0) regularPlus3Wins += 1;
      }
    }
  }

  if (regularSideBetHands === 0 && obs.regSb[0] > 0) {
    [regularSideBetHands, regularSideBetWins, regularSideBetNet, regularSideBetGrossWin, regularPairWins, regularPlus3Wins] = obs.regSb;
  }
  if (tournamentSideBetHands === 0 && obs.trnSb[0] > 0) {
    [tournamentSideBetHands, tournamentSideBetWins, tournamentSideBetNet, tournamentSideBetGrossWin, tournamentPairWins, tournamentPlus3Wins] = obs.trnSb;
  }
  regularDoubles = Math.max(regularDoubles, obs.regDoubles);
  regularSplits = Math.max(regularSplits, obs.regSplits);

  // Legacy playerStandings uplift for hands played in earlier releases before playerCareerHistory existed
  const standing = playerCareer?.standingFallback;
  const computedRoundsBeforeStanding = regularRounds + tournamentRounds;
  const computedWinsBeforeStanding = regularWins + tournamentWins;
  const computedBlackjacksBeforeStanding = regularBlackjacks + tournamentBlackjacks;
  if (standing && standing.handsPlayed > computedRoundsBeforeStanding) {
    const extraHands = standing.handsPlayed - computedRoundsBeforeStanding;
    const extraWins = Math.min(extraHands, Math.max(0, standing.handsWon - computedWinsBeforeStanding));
    const extraBlackjacks = Math.min(
      extraWins,
      Math.max(0, standing.blackjacks - computedBlackjacksBeforeStanding)
    );
    regularRounds += extraHands;
    regularWins += extraWins;
    regularBlackjacks += extraBlackjacks;
    if (
      personalArchive.records.length === 0 &&
      legacy.regularRounds === 0 &&
      legacy.tournamentRounds === 0
    ) {
      const currentGameplayNet = regularNet + tournamentNet;
      regularNet += standing.netProfit - currentGameplayNet;
    }
  }

  const seenTournamentIds = new Set<string>();
  let liveTournamentsEntered = 0;
  let liveTournamentsWon = 0;
  let liveTournamentPrizeCoinsWon = 0;

  for (const table of Object.values(tables)) {
    for (const tr of table.tournamentHistory || []) {
      if (!tr || !tr.id || seenTournamentIds.has(tr.id)) continue;
      const myWinnerIdx = Array.isArray(tr.winners)
        ? tr.winners.findIndex((w) => w.userId === myId)
        : -1;
      if (myWinnerIdx >= 0) {
        seenTournamentIds.add(tr.id);
        liveTournamentsEntered += 1;
        const myEntry = tr.winners[myWinnerIdx];
        const prize = Number(myEntry?.prizeCoins) || 0;
        if (myWinnerIdx === 0 || prize > 0) liveTournamentsWon += 1;
        liveTournamentPrizeCoinsWon += prize - (Number(tr.ticketPrice) || 0);
      }
    }
  }

  const careerTournamentsEntered = careerHasRounds ? careerAgg!.tournamentsEntered : 0;
  const careerTournamentsWon = careerHasRounds ? careerAgg!.tournamentsWon : 0;
  const careerTournamentPrize = careerHasRounds ? careerAgg!.tournamentPrizeCoinsWon : 0;

  let tournamentsEntered = Math.max(
    careerTournamentsEntered,
    liveTournamentsEntered,
    personalArchive.tournamentsEntered
  );
  let tournamentsWon = Math.max(
    careerTournamentsWon,
    liveTournamentsWon,
    personalArchive.tournamentsWon
  );
  let tournamentPrizeCoinsWon =
    careerTournamentsEntered >= liveTournamentsEntered &&
    careerTournamentsEntered >= personalArchive.tournamentsEntered &&
    careerTournamentsEntered > 0
      ? careerTournamentPrize
      : liveTournamentsEntered >= personalArchive.tournamentsEntered && liveTournamentsEntered > 0
      ? liveTournamentPrizeCoinsWon
      : personalArchive.tournamentPrizeCoinsWon;

  const totalRounds = regularRounds + tournamentRounds;
  const totalWins = regularWins + tournamentWins;
  const totalNet = regularNet + tournamentNet + tournamentPrizeCoinsWon;

  return {
    totalRounds,
    totalWins,
    overallWinRate: totalRounds > 0 ? Math.round((totalWins / totalRounds) * 100) : 0,
    totalNet,
    bestSingleWin,
    sideBets: {
      hands: regularSideBetHands + tournamentSideBetHands,
      wins: regularSideBetWins + tournamentSideBetWins,
      net: regularSideBetNet + tournamentSideBetNet,
      grossWin: regularSideBetGrossWin + tournamentSideBetGrossWin,
      pairWins: regularPairWins + tournamentPairWins,
      plus3Wins: regularPlus3Wins + tournamentPlus3Wins,
    },
    regular: {
      rounds: regularRounds,
      wins: regularWins,
      winRate: regularRounds > 0 ? Math.round((regularWins / regularRounds) * 100) : 0,
      net: regularNet,
      blackjacks: regularBlackjacks,
      doubles: regularDoubles,
      splits: regularSplits,
      sideBetHands: regularSideBetHands,
      sideBetWins: regularSideBetWins,
      sideBetNet: regularSideBetNet,
      sideBetGrossWin: regularSideBetGrossWin,
      pairWins: regularPairWins,
      plus3Wins: regularPlus3Wins,
    },
    tournament: {
      entered: tournamentsEntered,
      topFinishes: tournamentsWon,
      rounds: tournamentRounds,
      wins: tournamentWins,
      winRate: tournamentRounds > 0 ? Math.round((tournamentWins / tournamentRounds) * 100) : 0,
      net: tournamentNet + tournamentPrizeCoinsWon,
      blackjacks: tournamentBlackjacks,
      sideBetHands: tournamentSideBetHands,
      sideBetWins: tournamentSideBetWins,
      sideBetNet: tournamentSideBetNet,
      sideBetGrossWin: tournamentSideBetGrossWin,
      pairWins: tournamentPairWins,
      plus3Wins: tournamentPlus3Wins,
    },
  };
}
