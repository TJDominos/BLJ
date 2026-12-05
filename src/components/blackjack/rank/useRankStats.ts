import { useMemo } from 'react';
import { type GameRecord, type PersonalArchiveData, type Table, type User } from '@/store/gameStore';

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

export function useRankStats(
  tables: Record<string, Table>,
  gameRecords: GameRecord[],
  personalArchive: PersonalArchiveData,
  currentUser: User | null,
  activeTab: 'all' | 'regular' | 'tournament'
) {
  const playerRecords = useMemo(() => {
    const recordMap = new Map<string, GameRecord>();
    const myId = currentUser?.id;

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

    // 2. Live session gameRecords captured in store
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

    // 3. Detailed cross-match persisted records from personalArchive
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
  }, [tables, gameRecords, personalArchive.records, currentUser?.id]);

  const stats = useMemo<RankAggregatedStats>(() => {
    const hasDetailedRecords = playerRecords.some((r) => !r.id.startsWith('archive_'));
    const legacy = hasDetailedRecords
      ? {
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
          bestSingleWin: 0,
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
        }
      : personalArchive.legacyAggregates;

    let regularRounds = legacy.regularRounds;
    let regularWins = legacy.regularWins;
    let regularNet = legacy.regularNet;
    let regularBlackjacks = legacy.regularBlackjacks;
    let regularDoubles = legacy.regularDoubles;
    let regularSplits = legacy.regularSplits;
    let regularSideBetHands = legacy.regularSideBetHands;
    let regularSideBetWins = legacy.regularSideBetWins;
    let regularSideBetNet = legacy.regularSideBetNet;
    let regularSideBetGrossWin = legacy.regularSideBetGrossWin;
    let regularPairWins = legacy.regularPairWins;
    let regularPlus3Wins = legacy.regularPlus3Wins;
    let bestSingleWin = legacy.bestSingleWin;

    let tournamentRounds = legacy.tournamentRounds;
    let tournamentWins = legacy.tournamentWins;
    let tournamentNet = legacy.tournamentNet;
    let tournamentBlackjacks = legacy.tournamentBlackjacks;
    let tournamentSideBetHands = legacy.tournamentSideBetHands;
    let tournamentSideBetWins = legacy.tournamentSideBetWins;
    let tournamentSideBetNet = legacy.tournamentSideBetNet;
    let tournamentSideBetGrossWin = legacy.tournamentSideBetGrossWin;
    let tournamentPairWins = legacy.tournamentPairWins;
    let tournamentPlus3Wins = legacy.tournamentPlus3Wins;

    for (const record of playerRecords) {
      if (record.id.startsWith('archive_')) continue;

      const isTournament = record.tableMode === 'tournament';
      const minBetRef = record.tableMinBet || 10;
      const mySeats = (record.seatResults || []).filter((sr) =>
        currentUser?.id
          ? sr.userId === currentUser.id || sr.userId === 'me'
          : sr.userId === 'me'
      );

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
          if (seat.isDouble || actionLower.includes('double') || seat.bet > minBetRef * 1.5) {
            regularDoubles += 1;
          }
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

    const seenTournamentIds = new Set<string>();
    let tournamentsEntered = 0;
    let tournamentsWon = 0;
    let tournamentPrizeCoinsWon = 0;
    const myId = currentUser?.id;

    for (const table of Object.values(tables)) {
      for (const tr of table.tournamentHistory || []) {
        if (!tr || !tr.id || seenTournamentIds.has(tr.id)) continue;
        const myWinnerIdx = Array.isArray(tr.winners)
          ? tr.winners.findIndex((w) => w.userId === myId)
          : -1;
        if (myWinnerIdx >= 0) {
          seenTournamentIds.add(tr.id);
          tournamentsEntered += 1;
          const myEntry = tr.winners[myWinnerIdx];
          const prize = Number(myEntry?.prizeCoins) || 0;
          if (myWinnerIdx === 0 || prize > 0) tournamentsWon += 1;
          tournamentPrizeCoinsWon += prize - (Number(tr.ticketPrice) || 0);
        }
      }
    }
    if (seenTournamentIds.size === 0) {
      tournamentsEntered = personalArchive.tournamentsEntered;
      tournamentsWon = personalArchive.tournamentsWon;
      tournamentPrizeCoinsWon = personalArchive.tournamentPrizeCoinsWon;
    }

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
  }, [personalArchive, playerRecords, currentUser, tables]);

  const filteredRecords = useMemo(
    () =>
      playerRecords.filter((r) => {
        const isTournament = r.tableMode === 'tournament';
        if (activeTab === 'regular') return !isTournament;
        if (activeTab === 'tournament') return isTournament;
        return true;
      }),
    [playerRecords, activeTab]
  );

  return { playerRecords, stats, filteredRecords };
}
