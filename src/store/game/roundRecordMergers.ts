import type { GameRecord, SeatResult, Table } from '../../types/blackjack';

export function appendRoundRecordIfNew(
  currentRecords: GameRecord[],
  table: Table,
  userId?: string
): GameRecord[] {
  const summariesToProcess: Array<NonNullable<Table['lastRoundSummary']>> = [];
  if (Array.isArray(table.roundHistory) && table.roundHistory.length > 0) {
    for (let i = table.roundHistory.length - 1; i >= 0; i--) {
      const s = table.roundHistory[i];
      if (s && s.roundId) summariesToProcess.push(s);
    }
  } else if (table.lastRoundSummary && table.lastRoundSummary.roundId) {
    summariesToProcess.push(table.lastRoundSummary);
  }

  if (summariesToProcess.length === 0) return currentRecords;

  let nextRecords = currentRecords;
  const existingIds = new Set(currentRecords.map((r) => r.id));

  for (const summary of summariesToProcess) {
    if (!summary?.roundId || existingIds.has(summary.roundId)) continue;
    const allSeatResults = summary.seatResults || [];
    if (allSeatResults.length === 0) continue;

    const mySeatResults = userId
      ? allSeatResults.filter((sr) => sr.userId === userId)
      : allSeatResults;
    if (userId && mySeatResults.length === 0) continue;

    const totalNet = mySeatResults.reduce((sum, sr) => sum + (sr.net || 0), 0);
    const amountWon =
      userId && typeof summary.winnings?.[userId] === 'number'
        ? summary.winnings[userId]
        : totalNet;
    const hasBlackjack = mySeatResults.some((sr) => sr.action === 'blackjack');
    const resType: 'win' | 'lose' | 'push' | 'blackjack' = hasBlackjack
      ? 'blackjack'
      : totalNet > 0
      ? 'win'
      : totalNet < 0
      ? 'lose'
      : 'push';

    existingIds.add(summary.roundId);
    nextRecords = [
      {
        id: summary.roundId,
        tableId: table.id,
        tableName: table.name,
        tableMode: table.settings.mode,
        tableMinBet: table.settings.minBet,
        result: resType,
        amountWon,
        timestamp: summary.timestamp || Date.now(),
        seatResults: mySeatResults,
        dealerScore: summary.dealerScore,
        currency: 'Gcoin' as const,
      },
      ...nextRecords,
    ];
  }

  return nextRecords.slice(0, 100);
}

export function appendMatchSettledRoundsIfNew(
  currentRecords: GameRecord[],
  rawSettledRounds: unknown,
  userId?: string
): GameRecord[] {
  if (!Array.isArray(rawSettledRounds) || rawSettledRounds.length === 0) {
    return currentRecords;
  }
  let nextRecords = currentRecords;
  const existingIds = new Set(currentRecords.map((r) => r.id));

  for (const item of rawSettledRounds) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, any>;
    const roundId = typeof r.roundId === 'string' && r.roundId ? r.roundId : '';
    if (!roundId || existingIds.has(roundId)) continue;

    const allSeats: any[] = Array.isArray(r.seatResults) ? r.seatResults : [];
    const mySeats = userId ? allSeats.filter((sr) => sr?.userId === userId) : allSeats;
    if (mySeats.length === 0) continue;

    const seatResults: SeatResult[] = mySeats.map((sr: any) => ({
      seatIndex: Number(sr.seatIndex) || 0,
      ...(typeof sr.originalSeatIndex === 'number' ? { originalSeatIndex: sr.originalSeatIndex } : {}),
      userId: String(sr.userId || userId || ''),
      playerName: String(sr.playerName || 'Player'),
      bet: Number(sr.bet) || 0,
      sideBet: Number(sr.sideBet) || 0,
      sideBetWin: Number(sr.sideBetWin) || 0,
      pairBet: Number(sr.pairBet) || 0,
      pairWin: Number(sr.pairWin) || 0,
      plus3Bet: Number(sr.plus3Bet) || 0,
      plus3Win: Number(sr.plus3Win) || 0,
      insuranceBet: Number(sr.insuranceBet) || 0,
      insuranceWin: Number(sr.insuranceWin) || 0,
      isSplit: Boolean(sr.isSplit ?? sr.isSplitHand),
      isDouble: Boolean(sr.isDouble),
      win: Number(sr.win) || 0,
      net: Number(sr.net) || 0,
      action: String(sr.action || ''),
      score: typeof sr.score === 'number' ? sr.score : undefined,
    }));

    const totalNet = seatResults.reduce((sum, sr) => sum + (sr.net || 0), 0);
    const hasBlackjack = seatResults.some((sr) =>
      String(sr.action || '').toLowerCase().includes('blackjack')
    );
    const resType: 'win' | 'lose' | 'push' | 'blackjack' = hasBlackjack
      ? 'blackjack'
      : totalNet > 0
      ? 'win'
      : totalNet < 0
      ? 'lose'
      : 'push';

    existingIds.add(roundId);
    nextRecords = [
      {
        id: roundId,
        tableId: typeof r.tableId === 'string' ? r.tableId : 'table_1',
        tableName: typeof r.tableName === 'string' ? r.tableName : 'Table #1',
        tableMode: r.tableMode === 'tournament' ? 'tournament' : 'regular',
        tableMinBet: typeof r.tableMinBet === 'number' ? r.tableMinBet : 10,
        result: resType,
        amountWon: totalNet,
        timestamp: typeof r.timestamp === 'number' ? r.timestamp : Date.now(),
        seatResults,
        dealerScore: typeof r.dealerScore === 'number' ? r.dealerScore : undefined,
        currency: 'Gcoin' as const,
      },
      ...nextRecords,
    ];
  }

  return nextRecords.slice(0, 100);
}
