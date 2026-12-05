import { isHostedRandseedPlatform } from '../../lib/randseedRuntime';
import type { GameRecord, User } from '../../types/blackjack';

/**
 * Local-preview-only account cache.
 * Explicitly disabled on the hosted RandSeed platform so local mock browser state
 * can never contaminate authoritative platform wallet or profile state.
 */
const CLIENT_ACCOUNT_STORAGE_KEY = 'rs_royal_bj_account_v1';

export interface ClientPersistedAccount {
  userId: string;
  name: string;
  avatar?: string;
  balance: number;
  initialized?: boolean;
  lastDailyClaimDay?: string | null;
  isCreator: boolean;
  records: GameRecord[];
  updatedAt: number;
}

function readClientAccountsMap(): Record<string, ClientPersistedAccount> {
  if (isHostedRandseedPlatform() || typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(CLIENT_ACCOUNT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, ClientPersistedAccount>;
    }
  } catch {
    // Ignore storage read error
  }
  return {};
}

export function getClientPersistedAccount(userId?: string): ClientPersistedAccount | null {
  if (isHostedRandseedPlatform() || !userId || userId === 'connecting_player') {
    return null;
  }
  const map = readClientAccountsMap();
  return map[userId] || null;
}

export function getLastClientPersistedAccount(): ClientPersistedAccount | null {
  if (isHostedRandseedPlatform()) {
    return null;
  }
  const map = readClientAccountsMap();
  let latest: ClientPersistedAccount | null = null;
  for (const entry of Object.values(map)) {
    if (
      entry &&
      typeof entry.userId === 'string' &&
      entry.userId !== 'connecting_player' &&
      typeof entry.balance === 'number' &&
      entry.balance >= 0
    ) {
      if (!latest || (entry.updatedAt || 0) > (latest.updatedAt || 0)) {
        latest = entry;
      }
    }
  }
  return latest;
}

export function saveClientPersistedAccount(
  user: User,
  records: GameRecord[],
  lastDailyClaimDay?: string | null
): void {
  if (
    isHostedRandseedPlatform() ||
    typeof window === 'undefined' ||
    !window.localStorage ||
    !user?.id ||
    user.id === 'connecting_player'
  ) {
    return;
  }
  try {
    const map = readClientAccountsMap();
    const prev = map[user.id];
    const resolvedClaimDay =
      lastDailyClaimDay !== undefined ? lastDailyClaimDay : prev?.lastDailyClaimDay ?? null;
    map[user.id] = {
      userId: user.id,
      name: user.name || 'Player',
      avatar: user.avatar,
      balance: Math.max(0, Math.round(Number(user.balance) || 0)),
      initialized: true,
      lastDailyClaimDay: resolvedClaimDay,
      isCreator: Boolean(user.isCreator),
      records: Array.isArray(records) ? records.slice(0, 100) : [],
      updatedAt: Date.now(),
    };
    window.localStorage.setItem(CLIENT_ACCOUNT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage write error
  }
}

export async function fetchLocalPreviewOwnerStatus(): Promise<boolean | null> {
  if (isHostedRandseedPlatform() || typeof window === 'undefined') {
    return null;
  }
  try {
    const statsUrl = new URL('./api/stats', window.location.href).href;
    const res = await fetch(statsUrl, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) return null;
    const data = await res.json();
    return Boolean(data && (data.isGameOwner === true || data.isCreator === true));
  } catch {
    return null;
  }
}
