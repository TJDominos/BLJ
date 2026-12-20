import { useMemo } from 'react';
import {
  type GameRecord,
  type PersonalArchiveData,
  type PlayerCareerRoundRecord,
  type PlayerCareerSnapshot,
  type Table,
  type User,
} from '@/store/gameStore';
import {
  aggregateRankStats,
  mergeRankPlayerRecords,
  type RankAggregatedStats,
} from './rankStatsAggregator';

export type { RankAggregatedStats };

export function useRankStats(
  tables: Record<string, Table>,
  gameRecords: GameRecord[],
  personalArchive: PersonalArchiveData,
  currentUser: User | null,
  activeTab: 'all' | 'regular' | 'tournament',
  playerCareer?: PlayerCareerSnapshot | null,
  loadedCareerRounds?: readonly PlayerCareerRoundRecord[]
) {
  const playerRecords = useMemo(
    () =>
      mergeRankPlayerRecords(
        tables,
        gameRecords,
        personalArchive,
        playerCareer,
        currentUser?.id,
        loadedCareerRounds
      ),
    [tables, gameRecords, personalArchive, playerCareer, currentUser?.id, loadedCareerRounds]
  );

  const stats = useMemo<RankAggregatedStats>(
    () =>
      aggregateRankStats(
        tables,
        playerRecords,
        personalArchive,
        playerCareer,
        currentUser?.id
      ),
    [tables, playerRecords, personalArchive, playerCareer, currentUser?.id]
  );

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
