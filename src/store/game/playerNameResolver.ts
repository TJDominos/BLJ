import { formatOpaquePlayerId } from '../../lib/randseedRuntime';

const MAX_CACHED_PLAYER_NAMES = 500;
const knownRealDisplayNames = new Map<string, string>();

const OPAQUE_PLAYER_FALLBACK_RE = /^Player #[0-9A-Fa-f]{4,}$/;
const GUEST_ALIAS_RE = /^Guest(?:[-_\s#].+)?$/i;

function normalizeCandidateName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}

export function isGuestAliasName(name: string): boolean {
  const trimmed = normalizeCandidateName(name);
  return Boolean(trimmed && GUEST_ALIAS_RE.test(trimmed));
}

export function isDegradedPlayerName(rawName: unknown, playerId?: string): boolean {
  const name = normalizeCandidateName(rawName);
  if (!name) return true;
  if (name.toLowerCase() === 'player') return true;
  if (OPAQUE_PLAYER_FALLBACK_RE.test(name)) return true;
  if (GUEST_ALIAS_RE.test(name)) return true;
  const pid = typeof playerId === 'string' ? playerId.trim() : '';
  if (pid && name === pid) return true;
  if (pid && name === formatOpaquePlayerId(pid)) return true;
  return false;
}

export function isSendableRealPlayerName(rawName: unknown, playerId?: string): boolean {
  const name = normalizeCandidateName(rawName);
  return Boolean(name && !isDegradedPlayerName(name, playerId));
}

export function rememberKnownRealDisplayName(playerId: string, rawName: unknown): void {
  const pid = (playerId || '').trim();
  const name = normalizeCandidateName(rawName);
  if (!pid || !name || isDegradedPlayerName(name, pid)) return;
  if (!knownRealDisplayNames.has(pid) && knownRealDisplayNames.size >= MAX_CACHED_PLAYER_NAMES) {
    const oldestKey = knownRealDisplayNames.keys().next().value;
    if (oldestKey !== undefined) {
      knownRealDisplayNames.delete(oldestKey);
    }
  }
  knownRealDisplayNames.set(pid, name);
}

export function getKnownRealDisplayName(playerId: string): string {
  const pid = (playerId || '').trim();
  if (!pid) return '';
  return knownRealDisplayNames.get(pid) || '';
}

export function clearKnownRealDisplayNames(): void {
  knownRealDisplayNames.clear();
}

export interface ResolvePlayerNameParams {
  playerId: string;
  sdkName?: unknown;
  cachedSelfName?: unknown;
  serverName?: unknown;
  seatName?: unknown;
}

/**
 * Resolves the best display name for a player while preventing SDK wholesale
 * `players` list replacement or stale backend snapshots from downgrading a
 * known real display name to a placeholder (`Player`, `Player #XXXX`, raw ID)
 * or `Guest-...` alias.
 */
export function resolvePreferredPlayerName({
  playerId,
  sdkName,
  cachedSelfName,
  serverName,
  seatName,
}: ResolvePlayerNameParams): string {
  const pid = (playerId || '').trim();
  const cleanSdk = normalizeCandidateName(sdkName);
  const cleanSelf = normalizeCandidateName(cachedSelfName);
  const cleanServer = normalizeCandidateName(serverName);
  const cleanSeat = normalizeCandidateName(seatName);

  // Record any real name we observe from authoritative sources (SDK first).
  if (cleanSdk && !isDegradedPlayerName(cleanSdk, pid)) {
    rememberKnownRealDisplayName(pid, cleanSdk);
    return cleanSdk;
  }

  const cachedReal = getKnownRealDisplayName(pid);
  if (cachedReal) {
    return cachedReal;
  }

  if (cleanSelf && !isDegradedPlayerName(cleanSelf, pid)) {
    rememberKnownRealDisplayName(pid, cleanSelf);
    return cleanSelf;
  }

  if (cleanServer && !isDegradedPlayerName(cleanServer, pid)) {
    rememberKnownRealDisplayName(pid, cleanServer);
    return cleanServer;
  }

  if (cleanSeat && !isDegradedPlayerName(cleanSeat, pid)) {
    rememberKnownRealDisplayName(pid, cleanSeat);
    return cleanSeat;
  }

  // No real name has ever been observed for this player; choose the most informative fallback.
  if (cleanSdk) return cleanSdk;
  if (cleanSelf && cleanSelf.toLowerCase() !== 'player' && cleanSelf !== pid) return cleanSelf;
  if (cleanServer && cleanServer.toLowerCase() !== 'player' && cleanServer !== pid) {
    return cleanServer;
  }
  if (cleanSeat && cleanSeat.toLowerCase() !== 'player' && cleanSeat !== pid) return cleanSeat;
  return formatOpaquePlayerId(pid);
}
