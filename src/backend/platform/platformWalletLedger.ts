import { PlatformDataError } from "@randseed/server-sdk";
import { DEFAULT_GAME_COINS } from "./constantsAndTime";
import { isSubTable } from "./deckAndScoring";
import {
  getConfirmedClaimDayKey,
  queuePlayerDailyClaimFlush,
  readPlayerDailyClaimFromCloud,
} from "./platformDailyClaimLedger";
import {
  type DurableAccountSnapshot,
  cleanPositiveInt,
  cleanSignedInt,
  ensureLocalAdapterHydrated,
  inMemoryPlayerAccountLedger,
  notifyLocalAdapterSaved,
  persistedPrimaryRoundHistory,
  persistedRecentSettledRounds,
  setPersistedPrimaryRoundHistory,
  setPersistedRecentSettledRounds,
} from "./platformLedgerStore";
import {
  type BlackjackDurablePlayerStanding,
  PLATFORM_DATA_READ_TIMEOUT_MS,
  PLATFORM_READ_TIMEOUT,
  PLAYER_STANDINGS_COLLECTION,
  ensureBlackjackGameDataSchema,
  isStandingsCollectionDisabled,
  markGameDataDisabled,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import {
  confirmedCloudStandingByPlayer,
  flushPlayerStandingToPlatformDataAsync,
  mergePendingStandingDelta,
} from "./platformStandingCloudSync";
import type {
  ArchivedRoundPayload,
  PlayerStandingSummary,
  RoomRoundSummary,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export { flushPlayerStandingToPlatformDataAsync } from "./platformStandingCloudSync";

export function isPrivateBankrollRegularTable(target: TableExecutionTarget): boolean {
  return (
    isSubTable(target) &&
    target.mode === "regular" &&
    target.houseId !== "system" &&
    Boolean(target.hasTableCode || target.tableCode)
  );
}

function sumActiveSeatWagersForPlayer(
  seats: RoyalBlackjackRoomState["seats"] | undefined,
  playerId: string
): number {
  if (!Array.isArray(seats)) return 0;
  let total = 0;
  for (const s of seats) {
    if (s && s.playerId === playerId && s.hand) {
      total +=
        (Number(s.hand.bet) || 0) +
        (Number(s.hand.sideBets?.pair) || 0) +
        (Number(s.hand.sideBets?.twentyOnePlusThree) || 0) +
        (Number(s.hand.insuranceBet) || 0);
    }
  }
  return total;
}

function isInHandWagerLockedPhase(phase: string | undefined): boolean {
  return phase === "betting" || phase === "playing" || phase === "dealer_turn";
}

export function computePlayerTotalAccountCoinsInRoom(
  state: RoyalBlackjackRoomState,
  playerId: string
): number {
  const liquid =
    typeof state.walletCoins?.[playerId] === "number"
      ? state.walletCoins[playerId]
      : typeof state.balances?.[playerId] === "number"
      ? state.balances[playerId]
      : 0;

  let locked = 0;
  if (state.mode === "regular" && isInHandWagerLockedPhase(state.phase)) {
    locked += sumActiveSeatWagersForPlayer(state.seats, playerId);
  }

  if (state.customTables && typeof state.customTables === "object") {
    for (const ct of Object.values(state.customTables)) {
      if (!ct || ct.status === "closed") continue;
      if (isPrivateBankrollRegularTable(ct)) {
        const stack = Number(ct.balances?.[playerId]) || 0;
        if (stack > 0) locked += stack;
      }
      if (ct.mode === "regular" && isInHandWagerLockedPhase(ct.phase)) {
        locked += sumActiveSeatWagersForPlayer(ct.seats, playerId);
      }
      if (ct.houseId === playerId && ct.liquidity > 0) {
        const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
        locked += Math.max(0, ct.liquidity - unbackedBase);
      }
      if (
        ct.mode === "tournament" &&
        ct.roundsPlayed === 0 &&
        ct.prizePoolCoins > 0 &&
        ct.balances &&
        typeof ct.balances[playerId] === "number"
      ) {
        locked += Number(ct.tournament?.ticketPrice) || 0;
      }
    }
  }

  return Math.max(0, Math.round(liquid + locked));
}

export type DurableWalletLoadStatus = "found" | "confirmed_new" | "read_failed";

export interface DurableWalletLoadResult {
  status: DurableWalletLoadStatus;
  walletCoins: number;
  found: boolean;
  lastDailyClaimDay: string | null;
  revision: number;
  standingStats?: PlayerStandingSummary;
}

export const lastUnverifiedHydrationRetryMsByPlayer = new Map<string, number>();
export const countedStandingRoundIdsByPlayer = new Map<string, Set<string>>();
export const countedStandingTournamentKeysByPlayer = new Map<string, Set<string>>();

const toStandingSummary = (snap: { handsPlayed: number; handsWon: number; blackjacks: number; netProfit: number }): PlayerStandingSummary => ({
  handsPlayed: cleanPositiveInt(snap.handsPlayed),
  handsWon: cleanPositiveInt(snap.handsWon),
  blackjacks: cleanPositiveInt(snap.blackjacks),
  netProfit: cleanSignedInt(snap.netProfit),
});

export function getSynchronousDurableWallet(
  playerId: string,
  currentMatchId?: string
): DurableWalletLoadResult {
  ensureLocalAdapterHydrated();
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) {
    return { status: "confirmed_new", walletCoins: DEFAULT_GAME_COINS, found: false, lastDailyClaimDay: null, revision: 0 };
  }
  const local = inMemoryPlayerAccountLedger.get(cleanId);
  if (!local || typeof local.walletCoins !== "number" || !Number.isFinite(local.walletCoins) || local.walletCoins < 0) {
    const disabled = isStandingsCollectionDisabled();
    return { status: disabled ? "confirmed_new" : "read_failed", walletCoins: disabled ? DEFAULT_GAME_COINS : 0, found: false, lastDailyClaimDay: null, revision: 0 };
  }
  const resolvedCoins =
    currentMatchId && local.activeMatchId === currentMatchId && typeof local.liquidWalletCoins === "number" && local.liquidWalletCoins >= 0
      ? local.liquidWalletCoins
      : local.walletCoins;
  return {
    status: "found",
    walletCoins: resolvedCoins,
    found: true,
    lastDailyClaimDay: local.lastDailyClaimDay || null,
    revision: local.revision || 0,
    standingStats: toStandingSummary(local),
  };
}

export async function loadDurablePlayerWallet(
  playerId: string,
  currentMatchId?: string,
  budgetMs = PLATFORM_DATA_READ_TIMEOUT_MS
): Promise<DurableWalletLoadResult> {
  ensureLocalAdapterHydrated();
  const cleanId = (playerId || "").trim();
  if (!cleanId || cleanId.startsWith("bot_")) {
    return { status: "confirmed_new", walletCoins: DEFAULT_GAME_COINS, found: false, lastDailyClaimDay: null, revision: 0 };
  }

  let bestSnap = inMemoryPlayerAccountLedger.get(cleanId) || null;
  let cloudReadSucceeded = false;
  let cloudConfirmedAbsent = false;
  let cloudAbsentRevision = 0;
  const effectiveBudgetMs = Math.max(200, budgetMs);
  const deadlineMs = Date.now() + effectiveBudgetMs;

  const standingsReadTask = (async () => {
    if (isStandingsCollectionDisabled()) return;
    try {
      const schemaOk = await readWithTimeout(
        ensureBlackjackGameDataSchema(),
        Math.max(1, deadlineMs - Date.now())
      );
      const remainingMs = deadlineMs - Date.now();
      if (schemaOk === true && remainingMs > 20) {
        const remoteRec = await readWithTimeout(
          randseedPlatformClient.data.get<BlackjackDurablePlayerStanding>(
            PLAYER_STANDINGS_COLLECTION,
            cleanId
          ),
          remainingMs
        );

        if (remoteRec !== PLATFORM_READ_TIMEOUT) {
          cloudReadSucceeded = true;
          if (
            remoteRec &&
            !remoteRec.deleted &&
            remoteRec.value &&
            typeof remoteRec.value.walletCoins === "number" &&
            Number.isFinite(remoteRec.value.walletCoins) &&
            remoteRec.value.walletCoins >= 0
          ) {
            const remoteCoins = Math.max(0, Math.round(remoteRec.value.walletCoins));
            const remoteUpdated = Number(remoteRec.value.updatedAtMs) || 0;
            const remoteRev = typeof remoteRec.revision === "number" ? remoteRec.revision : 0;
            const normalizedRemoteValue: BlackjackDurablePlayerStanding = {
              season: cleanSignedInt(remoteRec.value.season) || 1,
              netProfit: cleanSignedInt(remoteRec.value.netProfit),
              handsPlayed: cleanPositiveInt(remoteRec.value.handsPlayed),
              handsWon: cleanPositiveInt(remoteRec.value.handsWon),
              blackjacks: cleanPositiveInt(remoteRec.value.blackjacks),
              walletCoins: remoteCoins,
              updatedAtMs: remoteUpdated || Date.now(),
            };
            confirmedCloudStandingByPlayer.set(cleanId, {
              value: normalizedRemoteValue,
              revision: remoteRev,
              deleted: false,
            });
            const sameMatchLiquid =
              currentMatchId &&
              bestSnap?.activeMatchId === currentMatchId &&
              typeof bestSnap.liquidWalletCoins === "number" &&
              bestSnap.liquidWalletCoins >= 0
                ? Math.min(remoteCoins, bestSnap.liquidWalletCoins)
                : remoteCoins;
            bestSnap = {
              walletCoins: remoteCoins,
              liquidWalletCoins: sameMatchLiquid,
              lastDailyClaimDay: bestSnap?.lastDailyClaimDay,
              activeMatchId:
                currentMatchId && bestSnap?.activeMatchId === currentMatchId
                  ? bestSnap.activeMatchId
                  : undefined,
              netProfit: normalizedRemoteValue.netProfit,
              handsPlayed: normalizedRemoteValue.handsPlayed,
              handsWon: normalizedRemoteValue.handsWon,
              blackjacks: normalizedRemoteValue.blackjacks,
              revision: remoteRev,
              updatedAtMs: normalizedRemoteValue.updatedAtMs,
            };
            inMemoryPlayerAccountLedger.set(cleanId, bestSnap);
            notifyLocalAdapterSaved();
          } else if (remoteRec === null || remoteRec.deleted) {
            cloudConfirmedAbsent = true;
            cloudAbsentRevision = typeof remoteRec?.revision === "number" ? remoteRec.revision : 0;
            bestSnap = null;
            confirmedCloudStandingByPlayer.set(cleanId, {
              value: null,
              revision: cloudAbsentRevision,
              deleted: Boolean(remoteRec?.deleted),
            });
          }
        }
      }
    } catch (err) {
      if (err instanceof PlatformDataError && err.code === "GAME_DATA_DISABLED") {
        markGameDataDisabled();
      }
    }
  })();

  await Promise.all([
    standingsReadTask,
    readPlayerDailyClaimFromCloud(cleanId, Math.min(effectiveBudgetMs, 1200)),
  ]);

  const syncedClaimDayKey = getConfirmedClaimDayKey(cleanId);
  if (
    syncedClaimDayKey &&
    bestSnap &&
    (!bestSnap.lastDailyClaimDay || syncedClaimDayKey > bestSnap.lastDailyClaimDay)
  ) {
    bestSnap = { ...bestSnap, lastDailyClaimDay: syncedClaimDayKey };
    inMemoryPlayerAccountLedger.set(cleanId, bestSnap);
    notifyLocalAdapterSaved();
  }

  const resolvedClaimDay =
    syncedClaimDayKey && (!bestSnap?.lastDailyClaimDay || syncedClaimDayKey > bestSnap.lastDailyClaimDay)
      ? syncedClaimDayKey
      : bestSnap?.lastDailyClaimDay || syncedClaimDayKey || null;

  const cloudEnabled = !isStandingsCollectionDisabled();
  if (cloudEnabled && !cloudReadSucceeded) {
    return { status: "read_failed", walletCoins: 0, found: false, lastDailyClaimDay: resolvedClaimDay, revision: 0 };
  }

  if (bestSnap && typeof bestSnap.walletCoins === "number" && Number.isFinite(bestSnap.walletCoins) && bestSnap.walletCoins >= 0) {
    const resolvedCoins =
      currentMatchId && bestSnap.activeMatchId === currentMatchId && typeof bestSnap.liquidWalletCoins === "number" && bestSnap.liquidWalletCoins >= 0
        ? bestSnap.liquidWalletCoins
        : bestSnap.walletCoins;
    return {
      status: "found",
      walletCoins: resolvedCoins,
      found: true,
      lastDailyClaimDay: resolvedClaimDay,
      revision: bestSnap.revision || 0,
      standingStats: toStandingSummary(bestSnap),
    };
  }

  if (!cloudEnabled || (cloudReadSucceeded && cloudConfirmedAbsent)) {
    return { status: "confirmed_new", walletCoins: DEFAULT_GAME_COINS, found: false, lastDailyClaimDay: resolvedClaimDay, revision: cloudAbsentRevision };
  }
  return { status: "read_failed", walletCoins: 0, found: false, lastDailyClaimDay: resolvedClaimDay, revision: 0 };
}

export function persistRoomWalletsToDurableStore(
  state: RoyalBlackjackRoomState,
  onlyPlayerIds?: string[]
): void {
  ensureLocalAdapterHydrated();
  if (Array.isArray(state.roundHistory) && state.roundHistory.length > 0) {
    const seen = new Set<string>();
    const merged: RoomRoundSummary[] = [];
    for (const r of [...state.roundHistory, ...persistedPrimaryRoundHistory]) {
      if (!r || !r.roundId || seen.has(r.roundId)) continue;
      seen.add(r.roundId);
      merged.push(r);
    }
    setPersistedPrimaryRoundHistory(merged.slice(0, 50));
  }
  if (Array.isArray(state.matchSettledRounds) && state.matchSettledRounds.length > 0) {
    const seen = new Set<string>();
    const merged: ArchivedRoundPayload[] = [];
    for (const r of [...persistedRecentSettledRounds, ...state.matchSettledRounds]) {
      if (!r || !r.roundId || seen.has(r.roundId)) continue;
      seen.add(r.roundId);
      merged.push(r);
    }
    setPersistedRecentSettledRounds(merged.slice(-100));
  }

  const candidateIds =
    onlyPlayerIds && onlyPlayerIds.length > 0
      ? onlyPlayerIds
      : Array.from(
          new Set([...(state.players || []), ...Object.keys(state.walletCoins || {})])
        );

  let changedAny = false;
  const nowMs = Date.now();

  for (const rawPid of candidateIds) {
    const pid = (rawPid || "").trim();
    if (!pid || pid.startsWith("bot_")) continue;
    if (state.walletSyncStateByPlayer?.[pid] === "unverified") continue;
    if (typeof state.walletCoins?.[pid] !== "number") continue;

    const totalAccountCoins = computePlayerTotalAccountCoinsInRoom(state, pid);
    const liquidCoins = Math.max(0, Math.round(state.walletCoins[pid]));
    if (totalAccountCoins < 0) continue;

    const prev = inMemoryPlayerAccountLedger.get(pid);
    const stateClaimDay = state.lastDailyClaimDayByPlayer?.[pid];
    const nextClaimDay =
      stateClaimDay && (!prev?.lastDailyClaimDay || stateClaimDay > prev.lastDailyClaimDay)
        ? stateClaimDay
        : prev?.lastDailyClaimDay;

    let countedRounds = countedStandingRoundIdsByPlayer.get(pid);
    if (!countedRounds) {
      countedRounds = new Set<string>();
      countedStandingRoundIdsByPlayer.set(pid, countedRounds);
    }
    let deltaHandsPlayed = 0;
    let deltaHandsWon = 0;
    let deltaBlackjacks = 0;
    let deltaNetProfit = 0;
    for (const r of persistedRecentSettledRounds) {
      if (!r?.roundId || countedRounds.has(r.roundId)) continue;
      let participated = false;
      for (const sr of r.seatResults || []) {
        if (sr.userId !== pid) continue;
        participated = true;
        deltaHandsPlayed += 1;
        const act = String(sr.action || "").toLowerCase();
        if (act.includes("won") || act.includes("blackjack") || (sr.net || 0) > 0) deltaHandsWon += 1;
        if (act.includes("blackjack")) deltaBlackjacks += 1;
        if (r.tableMode !== "tournament") {
          deltaNetProfit += cleanSignedInt(sr.net);
        }
      }
      if (participated) countedRounds.add(r.roundId);
    }

    if (Array.isArray(state.matchTournamentResults) && state.matchTournamentResults.length > 0) {
      let countedTournaments = countedStandingTournamentKeysByPlayer.get(pid);
      if (!countedTournaments) {
        countedTournaments = new Set<string>();
        countedStandingTournamentKeysByPlayer.set(pid, countedTournaments);
      }
      for (const tr of state.matchTournamentResults) {
        const rec = tr?.record;
        if (!rec) continue;
        const tKey = `${tr.tableId}:${rec.id}:${rec.timestamp}`;
        if (countedTournaments.has(tKey)) continue;
        const winners = Array.isArray(rec.winners) ? rec.winners : [];
        const participated =
          (Array.isArray(tr.participantIds) && tr.participantIds.includes(pid)) ||
          winners.some((w) => w?.userId === pid);
        if (!participated) continue;
        countedTournaments.add(tKey);
        const ticketPrice = cleanPositiveInt(rec.ticketPrice);
        const winnerEntry = winners.find((w) => w?.userId === pid);
        const prizeCoins = winnerEntry ? cleanPositiveInt(winnerEntry.prizeCoins) : 0;
        deltaNetProfit += cleanSignedInt(prizeCoins - ticketPrice);
      }
    }

    const nextHandsPlayed = (prev?.handsPlayed || 0) + deltaHandsPlayed;
    const nextHandsWon = (prev?.handsWon || 0) + deltaHandsWon;
    const nextBlackjacks = (prev?.blackjacks || 0) + deltaBlackjacks;
    const nextNetProfit = (prev?.netProfit || 0) + deltaNetProfit;

    const walletChanged =
      !prev ||
      prev.walletCoins !== totalAccountCoins ||
      prev.liquidWalletCoins !== liquidCoins ||
      prev.lastDailyClaimDay !== nextClaimDay ||
      prev.activeMatchId !== state.matchId ||
      prev.handsPlayed !== nextHandsPlayed ||
      prev.netProfit !== nextNetProfit;

    if (!walletChanged) continue;

    const confirmedCloud = confirmedCloudStandingByPlayer.get(pid);
    const nextSnap: DurableAccountSnapshot = {
      walletCoins: totalAccountCoins,
      liquidWalletCoins: liquidCoins,
      ...(nextClaimDay ? { lastDailyClaimDay: nextClaimDay } : {}),
      activeMatchId: state.matchId,
      netProfit: nextNetProfit,
      handsPlayed: nextHandsPlayed,
      handsWon: nextHandsWon,
      blackjacks: nextBlackjacks,
      revision: confirmedCloud?.revision ?? prev?.revision ?? 0,
      updatedAtMs: nowMs,
    };
    inMemoryPlayerAccountLedger.set(pid, nextSnap);
    changedAny = true;

    const isInitialCreate = !prev && (!confirmedCloud || confirmedCloud.value === null);
    const walletDelta = prev ? totalAccountCoins - prev.walletCoins : totalAccountCoins - DEFAULT_GAME_COINS;
    const handsPlayedDelta = Math.max(0, nextHandsPlayed - (prev?.handsPlayed || 0));
    const handsWonDelta = Math.max(0, nextHandsWon - (prev?.handsWon || 0));
    const blackjacksDelta = Math.max(0, nextBlackjacks - (prev?.blackjacks || 0));
    const netProfitDelta = deltaNetProfit;

    if (
      isInitialCreate ||
      walletDelta !== 0 ||
      handsPlayedDelta > 0 ||
      handsWonDelta > 0 ||
      blackjacksDelta > 0 ||
      netProfitDelta !== 0
    ) {
      mergePendingStandingDelta(pid, {
        walletDelta: isInitialCreate ? totalAccountCoins - DEFAULT_GAME_COINS : walletDelta,
        handsPlayedDelta,
        handsWonDelta,
        blackjacksDelta,
        netProfitDelta,
        isInitialCreate,
        baseCoinsIfCreate: DEFAULT_GAME_COINS,
        updatedAtMs: nowMs,
      });
      void flushPlayerStandingToPlatformDataAsync(pid);
    }

    if (nextClaimDay && nextClaimDay !== prev?.lastDailyClaimDay) {
      queuePlayerDailyClaimFlush(pid, nextClaimDay);
    }
  }

  if (changedAny) {
    notifyLocalAdapterSaved();
  }
}
