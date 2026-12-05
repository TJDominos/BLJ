import fs from "node:fs";
import path from "path";
import {
  type LocalLedgerSnapshotPayload,
  registerLocalLedgerPersistenceAdapter,
} from "../royalBlackjackRoomServer";

const ARCHIVE_DIR = path.join(process.cwd(), ".data");
const ARCHIVE_FILE = path.join(ARCHIVE_DIR, "randseed-archive.json");
const WALLETS_FILE = path.join(ARCHIVE_DIR, "randseed-wallets.json");
const DAILY_CLAIMS_FILE = path.join(ARCHIVE_DIR, "randseed-daily-claims.json");
const LEDGER_FILE = path.join(ARCHIVE_DIR, "randseed-ledger.json");

export interface PersistedMatchArchiveEntry {
  matchId: string;
  gameId: string;
  roomId: string;
  startTime: number;
  endTime: number;
  durationSeconds: number;
  playerIds: string[];
  winnerPlayerId: string | null;
  scores: Record<string, number>;
  summary: Record<string, any>;
  statsByPlayer: Record<string, Record<string, number>>;
}

export const persistedPlayerWallets: Record<string, number> = (() => {
  try {
    if (fs.existsSync(WALLETS_FILE)) {
      const raw = fs.readFileSync(WALLETS_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
            out[k] = v;
          }
        }
        return out;
      }
    }
  } catch {
    // Ignore corrupt or missing wallet file
  }
  return {};
})();

export const persistedPlayerDailyClaims: Record<string, string> = (() => {
  try {
    if (fs.existsSync(DAILY_CLAIMS_FILE)) {
      const raw = fs.readFileSync(DAILY_CLAIMS_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
            out[k] = v;
          }
        }
        return out;
      }
    }
  } catch {
    // Ignore corrupt or missing daily claims file
  }
  return {};
})();

export let persistedMatchArchive: PersistedMatchArchiveEntry[] = (() => {
  try {
    if (fs.existsSync(ARCHIVE_FILE)) {
      const raw = fs.readFileSync(ARCHIVE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Ignore corrupt or missing local archive file
  }
  return [];
})();

let archiveDirReadyPromise: Promise<void> | null = null;
const ensureArchiveDirAsync = async () => {
  if (!archiveDirReadyPromise) {
    archiveDirReadyPromise = fs.promises
      .mkdir(ARCHIVE_DIR, { recursive: true })
      .then(() => {});
  }
  return archiveDirReadyPromise;
};

let ledgerPayloadPending: LocalLedgerSnapshotPayload | null = null;
let ledgerWriteInFlight = false;
const flushLocalLedgerFile = async () => {
  if (ledgerWriteInFlight) return;
  ledgerWriteInFlight = true;
  try {
    while (ledgerPayloadPending) {
      const next = ledgerPayloadPending;
      ledgerPayloadPending = null;
      await ensureArchiveDirAsync();
      await fs.promises.writeFile(LEDGER_FILE, JSON.stringify(next), "utf8");
    }
  } catch {
    // Ignore local disk write error
  } finally {
    ledgerWriteInFlight = false;
  }
};

export function installLocalMockLedgerPersistence(): void {
  registerLocalLedgerPersistenceAdapter({
    load() {
      try {
        if (!fs.existsSync(LEDGER_FILE)) return null;
        return JSON.parse(fs.readFileSync(LEDGER_FILE, "utf8"));
      } catch {
        return null;
      }
    },
    save(payload) {
      ledgerPayloadPending = payload;
      void flushLocalLedgerFile();
    },
  });
}

let walletWritePending = false;
let walletWriteInFlight = false;
const flushWalletsWrite = async () => {
  if (walletWriteInFlight) {
    walletWritePending = true;
    return;
  }
  walletWriteInFlight = true;
  try {
    do {
      walletWritePending = false;
      const payload = JSON.stringify(persistedPlayerWallets);
      const dailyPayload = JSON.stringify(persistedPlayerDailyClaims);
      await ensureArchiveDirAsync();
      await fs.promises.writeFile(WALLETS_FILE, payload, "utf8");
      await fs.promises.writeFile(DAILY_CLAIMS_FILE, dailyPayload, "utf8");
    } while (walletWritePending);
  } catch {
    // Ignore disk write failure in read-only environments
  } finally {
    walletWriteInFlight = false;
  }
};

export function syncRoomWalletsToPersistentStore(state: any): void {
  let changed = false;
  if (state?.walletCoins && typeof state.walletCoins === "object") {
    for (const [pid, coins] of Object.entries(state.walletCoins)) {
      if (pid.startsWith("bot_")) continue;
      if (typeof coins === "number" && Number.isFinite(coins) && coins >= 0) {
        if (persistedPlayerWallets[pid] !== coins) {
          persistedPlayerWallets[pid] = coins;
          changed = true;
        }
      }
    }
  }
  if (
    state?.lastDailyClaimDayByPlayer &&
    typeof state.lastDailyClaimDayByPlayer === "object"
  ) {
    for (const [pid, day] of Object.entries(state.lastDailyClaimDayByPlayer)) {
      if (pid.startsWith("bot_")) continue;
      if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        if (persistedPlayerDailyClaims[pid] !== day) {
          persistedPlayerDailyClaims[pid] = day;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    void flushWalletsWrite();
  }
}

let archiveWritePending = false;
let archiveWriteInFlight = false;
const flushArchiveWrite = async () => {
  if (archiveWriteInFlight) {
    archiveWritePending = true;
    return;
  }
  archiveWriteInFlight = true;
  try {
    do {
      archiveWritePending = false;
      const payload = JSON.stringify(persistedMatchArchive);
      await ensureArchiveDirAsync();
      await fs.promises.writeFile(ARCHIVE_FILE, payload, "utf8");
    } while (archiveWritePending);
  } catch {
    // Ignore disk write failure in read-only environments
  } finally {
    archiveWriteInFlight = false;
  }
};

const MAX_METRIC_KEYS = new Set(["best_single_win"]);
const LAST_METRIC_KEYS = new Set(["ending_balance"]);

export function accumulateResultUnitsIntoMatchStats(
  targetStats: Record<string, Record<string, number>>,
  resultUnits: any[] | undefined
): void {
  if (!Array.isArray(resultUnits) || resultUnits.length === 0) return;
  for (const unit of resultUnits) {
    const participants = Array.isArray(unit?.participants) ? unit.participants : [];
    for (const p of participants) {
      const pid = typeof p?.playerId === "string" ? p.playerId : "";
      if (!pid || pid.startsWith("bot_")) continue;
      if (!targetStats[pid]) targetStats[pid] = {};
      const rawMetrics = p?.metrics;
      const metricEntries: Array<[string, number]> = Array.isArray(rawMetrics)
        ? rawMetrics
            .filter(
              (m: any) =>
                m &&
                typeof m.key === "string" &&
                typeof m.value === "number" &&
                Number.isFinite(m.value)
            )
            .map((m: any) => [m.key, m.value])
        : rawMetrics && typeof rawMetrics === "object"
        ? Object.entries(rawMetrics).filter(
            (entry): entry is [string, number] =>
              typeof entry[0] === "string" &&
              typeof entry[1] === "number" &&
              Number.isFinite(entry[1])
          )
        : [];
      for (const [key, val] of metricEntries) {
        if (!key) continue;
        if (MAX_METRIC_KEYS.has(key)) {
          targetStats[pid][key] = Math.max(targetStats[pid][key] ?? 0, val);
        } else if (LAST_METRIC_KEYS.has(key)) {
          targetStats[pid][key] = val;
        } else {
          targetStats[pid][key] = (targetStats[pid][key] ?? 0) + val;
        }
      }
    }
  }
}

export function persistCompletedMatchArchive(
  inst: {
    roomId: string;
    matchId: string;
    startedAtMs: number;
    scope: { gameId: string };
    state: any;
    gameResult: any;
    matchStatsByPlayer: Record<string, Record<string, number>>;
  },
  allowIncremental = false
): void {
  const buildIncrementalSummary = (): Record<string, any> | null => {
    const state = inst.state;
    if (!state) return null;
    const settledRounds = Array.isArray(state.matchSettledRounds)
      ? state.matchSettledRounds
      : [];
    const tournamentResults = Array.isArray(state.matchTournamentResults)
      ? state.matchTournamentResults
      : [];
    if (settledRounds.length === 0 && tournamentResults.length === 0) return null;

    const matchNetByPlayer: Record<string, number> = {};
    for (const r of settledRounds) {
      for (const sr of r.seatResults || []) {
        if (!sr?.userId) continue;
        matchNetByPlayer[sr.userId] = (matchNetByPlayer[sr.userId] || 0) + (sr.net || 0);
      }
    }
    let winnerPlayerId: string | undefined;
    let bestMatchNet = 0;
    for (const [pid, net] of Object.entries(matchNetByPlayer)) {
      if (net > bestMatchNet) {
        bestMatchNet = net;
        winnerPlayerId = pid;
      }
    }
    return {
      ...(winnerPlayerId ? { winnerPlayerId } : {}),
      scores: state.balances || {},
      durationSeconds:
        state.elapsedSeconds ??
        Math.max(0, Math.round((Date.now() - inst.startedAtMs) / 1000)),
      customMetrics: {
        roundsPlayed: state.roundsPlayed || 0,
        ...(typeof state.randomSeedIndex === "number"
          ? { randomSeedIndex: state.randomSeedIndex }
          : {}),
        ...(state.lastSettlementUnit ? { settlementUnit: state.lastSettlementUnit } : {}),
        settledRounds,
        tournamentResults,
      },
    };
  };

  const summary =
    inst.gameResult?.over && inst.gameResult.summary
      ? (inst.gameResult.summary as Record<string, any>)
      : allowIncremental
      ? buildIncrementalSummary()
      : null;
  if (!summary) return;

  const customMetrics = (
    summary.customMetrics && typeof summary.customMetrics === "object"
      ? summary.customMetrics
      : {}
  ) as Record<string, any>;

  const playerSet = new Set<string>();
  const addPlayer = (pid: unknown) => {
    if (typeof pid === "string" && pid.trim() && !pid.startsWith("bot_")) {
      playerSet.add(pid.trim());
    }
  };

  if (Array.isArray(inst.state?.players)) inst.state.players.forEach(addPlayer);
  Object.keys(inst.matchStatsByPlayer || {}).forEach(addPlayer);
  if (Array.isArray(customMetrics.settledRounds)) {
    for (const r of customMetrics.settledRounds) {
      for (const sr of r?.seatResults || []) addPlayer(sr?.userId);
    }
  }
  if (Array.isArray(customMetrics.tournamentResults)) {
    for (const tr of customMetrics.tournamentResults) {
      if (Array.isArray(tr?.participantIds)) tr.participantIds.forEach(addPlayer);
      for (const w of tr?.record?.winners || []) addPlayer(w?.userId);
    }
  }

  const endTime = Date.now();
  const durationSeconds =
    typeof summary.durationSeconds === "number" && Number.isFinite(summary.durationSeconds)
      ? Math.max(0, Math.round(summary.durationSeconds))
      : Math.max(0, Math.round((endTime - inst.startedAtMs) / 1000));

  const entry: PersistedMatchArchiveEntry = {
    matchId: inst.matchId,
    gameId: inst.scope.gameId,
    roomId: inst.roomId,
    startTime: inst.startedAtMs,
    endTime,
    durationSeconds,
    playerIds: Array.from(playerSet),
    winnerPlayerId:
      typeof summary.winnerPlayerId === "string" && summary.winnerPlayerId
        ? summary.winnerPlayerId
        : null,
    scores:
      summary.scores && typeof summary.scores === "object" && !Array.isArray(summary.scores)
        ? { ...(summary.scores as Record<string, number>) }
        : {},
    summary: structuredClone(summary),
    statsByPlayer: structuredClone(inst.matchStatsByPlayer || {}),
  };

  const existingIdx = persistedMatchArchive.findIndex(
    (item) => item.gameId === entry.gameId && item.matchId === entry.matchId
  );
  if (existingIdx >= 0) {
    persistedMatchArchive[existingIdx] = entry;
  } else {
    persistedMatchArchive.unshift(entry);
    if (persistedMatchArchive.length > 5000) {
      persistedMatchArchive = persistedMatchArchive.slice(0, 5000);
    }
  }
  void flushArchiveWrite();
}
