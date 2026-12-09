import type { RoyalBlackjackRoomState } from "./types";

export const DEFAULT_GAME_COINS = 1000;
export const DAILY_FREE_COINS = 1000;
export { COINS_PER_USD } from "./coinPackCatalog";
export const ALLOWED_COIN_PACK_USD = new Set<number>([1, 5, 10, 50]);
export const DEFAULT_TOURNAMENT_STARTING_CHIPS = 5000;
export const DEFAULT_ROOM_MAX_PLAYERS = 50;
export const MAX_ACTIVE_CUSTOM_TABLES_PER_ROOM = 15;
export const MAX_ACTIVE_CUSTOM_TABLES_PER_HOST = 3;
export const DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS = 5 * 60 * 1000;
export const DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC = 10;

export function formatUtcDayKey(date: Date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(
    date.getUTCDate()
  ).padStart(2, "0")}`;
}

export function normalizeClaimDayKey(candidate?: unknown): string {
  const now = new Date();
  const utcToday = formatUtcDayKey(now);
  if (typeof candidate !== "string") return utcToday;
  const trimmed = candidate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return utcToday;
  const parsedMs = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs)) return utcToday;
  // Allow +/- 1 day from UTC today so the player's local calendar day matches their midnight countdown
  const utcTodayMs = Date.parse(`${utcToday}T00:00:00.000Z`);
  const diffDays = Math.abs(parsedMs - utcTodayMs) / (24 * 60 * 60 * 1000);
  return diffDays <= 1 ? trimmed : utcToday;
}

export function dayKeyToNum(dayKey?: string | null): number {
  if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return 0;
  const n = Number(dayKey.replace(/-/g, ""));
  return Number.isSafeInteger(n) && n >= 20000101 ? n : 0;
}

export function numToDayKey(num?: number | null): string | undefined {
  if (typeof num !== "number" || !Number.isFinite(num) || num < 20000101) return undefined;
  const s = String(Math.trunc(num));
  if (s.length !== 8) return undefined;
  const formatted = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(formatted) ? formatted : undefined;
}

const DETERMINISTIC_EPOCH_BASE_MS = 1_700_000_000_000;

export function deterministicTimestampMs(state: RoyalBlackjackRoomState, seqOffset = 0): number {
  const matchPart = Math.max(1, Math.trunc(Number(state.matchSeq) || 1)) * 10_000_000;
  const elapsedPart = Math.max(0, Math.round((Number(state.elapsedSeconds) || 0) * 1000));
  const roundPart = Math.max(0, Math.trunc(Number(state.roundsPlayed) || 0)) * 10;
  return DETERMINISTIC_EPOCH_BASE_MS + matchPart + elapsedPart + roundPart + seqOffset;
}

export function resolveRoomMaxPlayers(): number {
  const envMax = Number(process.env.RANDSEED_MAX_PLAYERS || process.env.MAX_PLAYERS);
  if (Number.isFinite(envMax) && envMax >= 1) {
    return Math.min(100, Math.trunc(envMax));
  }
  return DEFAULT_ROOM_MAX_PLAYERS;
}

export function formatDefaultOpaquePlayerName(playerId: string): string {
  const trimmed = (playerId || "").trim();
  if (!trimmed) return "Player";
  if (trimmed.startsWith("bot_")) return trimmed;
  if (trimmed.length <= 12 && !/^[0-9a-f-]{10,}$/i.test(trimmed)) {
    return trimmed;
  }
  return `Player #${trimmed.slice(-4).toUpperCase()}`;
}

const SERVER_OPAQUE_FALLBACK_RE = /^Player #[0-9A-Fa-f]{4,}$/;
const SERVER_GUEST_ALIAS_RE = /^Guest(?:[-_\s#].+)?$/i;

export function isDegradedServerPlayerName(rawName: unknown, playerId?: string): boolean {
  if (typeof rawName !== "string") return true;
  const name = rawName.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!name) return true;
  if (name.toLowerCase() === "player") return true;
  if (SERVER_OPAQUE_FALLBACK_RE.test(name)) return true;
  if (SERVER_GUEST_ALIAS_RE.test(name)) return true;
  const pid = typeof playerId === "string" ? playerId.trim() : "";
  if (pid && name === pid) return true;
  if (pid && name === formatDefaultOpaquePlayerName(pid)) return true;
  return false;
}

export function shouldAcceptServerPlayerName(
  existingRaw: unknown,
  candidateRaw: unknown,
  playerId?: string
): boolean {
  if (typeof candidateRaw !== "string") return false;
  const candidate = candidateRaw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!candidate) return false;
  const existing =
    typeof existingRaw === "string"
      ? existingRaw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()
      : "";
  if (existing === candidate) return false;

  const candidateDegraded = isDegradedServerPlayerName(candidate, playerId);
  if (!candidateDegraded) return true;

  // Never downgrade an already-known real name to a fallback or Guest alias.
  if (existing && !isDegradedServerPlayerName(existing, playerId)) {
    return false;
  }

  // Among degraded names, only upgrade from empty/generic placeholder toward a more specific alias.
  if (!existing) return true;
  const pid = typeof playerId === "string" ? playerId.trim() : "";
  const existingIsGeneric =
    existing.toLowerCase() === "player" ||
    existing === pid ||
    SERVER_OPAQUE_FALLBACK_RE.test(existing);
  return existingIsGeneric && SERVER_GUEST_ALIAS_RE.test(candidate);
}

export function computeRoomJoinable(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[]
): boolean {
  const activeCount = (rosterPlayers ?? state.players ?? []).length;
  return !state.forceClose && activeCount < resolveRoomMaxPlayers();
}

export function resolveConfiguredOwnerPlayerIds(
  opts?: Record<string, unknown>,
  carryoverOwners?: string[]
): string[] {
  const set = new Set<string>();
  const addRaw = (raw: unknown) => {
    if (typeof raw === "string") {
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed && trimmed.length <= 256) set.add(trimmed);
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim() && item.trim().length <= 256) {
          set.add(item.trim());
        }
      }
    }
  };

  if (typeof process !== "undefined" && process.env) {
    addRaw(process.env.RANDSEED_GAME_OWNER_ID);
    addRaw(process.env.GAME_OWNER_PLAYER_IDS);
    addRaw(process.env.CREATOR_PLAYER_IDS);
    addRaw(process.env.PUBLISHER_PLAYER_IDS);
  }
  if (opts) {
    addRaw(opts.gameOwnerId);
    addRaw(opts.gameOwnerIds);
    addRaw(opts.ownerPlayerId);
    addRaw(opts.ownerPlayerIds);
    addRaw(opts.creatorPlayerId);
  }
  addRaw(carryoverOwners);
  return Array.from(set);
}

export function cleanJsonInPlace(value: unknown, seen?: Set<object>): unknown {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") {
    const n = value as number;
    if (!Number.isFinite(n)) return null;
    return Object.is(n, -0) ? 0 : n;
  }
  if (t !== "object") return null;

  const tracker = seen || new Set<object>();
  const obj = value as object;
  if (tracker.has(obj)) return null;
  tracker.add(obj);

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      obj[i] = obj[i] === undefined ? null : cleanJsonInPlace(obj[i], tracker);
    }
    tracker.delete(obj);
    return obj;
  }

  const rec = obj as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const v = rec[key];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") {
      delete rec[key];
    } else {
      rec[key] = cleanJsonInPlace(v, tracker);
    }
  }
  tracker.delete(obj);
  return rec;
}

export function sanitizeJson<T>(value: T): T {
  return cleanJsonInPlace(value) as T;
}

export function sanitizeAvatarForState(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}
