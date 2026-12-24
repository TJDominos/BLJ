import {
  isDegradedServerPlayerName,
  shouldAcceptServerPlayerName,
} from "./constantsAndTime";
import { hasPersistenceAdapterRegistered } from "./platformLedgerStore";
import {
  PLATFORM_READ_TIMEOUT,
  randseedPlatformClient,
  readWithTimeout,
} from "./platformSchemasAndProfiles";
import type { RoyalBlackjackRoomState } from "./types";

const PLATFORM_PLAYERS_RETRY_INTERVAL_MS = 5000;
const PLATFORM_PLAYERS_FAILURE_BACKOFF_MS = 15000;

let platformPlayersBackoffUntilMs = 0;
let lastPlatformPlayersSyncAttemptMs = 0;

export interface PlatformRosterProfileEntry {
  playerId?: string;
  displayName?: string;
  avatarUrl?: string;
  isGameCreator?: boolean;
}

export function shouldRetryPlatformProfileSync(state: RoyalBlackjackRoomState): boolean {
  if (hasPersistenceAdapterRegistered()) {
    return false;
  }
  const now = Date.now();
  if (now < platformPlayersBackoffUntilMs) {
    return false;
  }
  if (now - lastPlatformPlayersSyncAttemptMs < PLATFORM_PLAYERS_RETRY_INTERVAL_MS) {
    return false;
  }
  const activePlayers = Array.isArray(state.players) ? state.players : [];
  for (const pid of activePlayers) {
    if (!pid || pid.startsWith("bot_")) continue;
    if (isDegradedServerPlayerName(state.playerNames?.[pid], pid)) {
      return true;
    }
  }
  return false;
}

export async function fetchPlatformPlayerRoster(
  timeoutMs = 1500
): Promise<PlatformRosterProfileEntry[] | null> {
  if (hasPersistenceAdapterRegistered()) {
    return null;
  }
  const now = Date.now();
  if (now < platformPlayersBackoffUntilMs) {
    return null;
  }
  lastPlatformPlayersSyncAttemptMs = now;
  try {
    const roster = await readWithTimeout(
      randseedPlatformClient.getPlayers(),
      Math.max(150, timeoutMs)
    );
    if (roster === PLATFORM_READ_TIMEOUT || !Array.isArray(roster)) {
      platformPlayersBackoffUntilMs = Date.now() + PLATFORM_PLAYERS_FAILURE_BACKOFF_MS;
      return null;
    }
    return roster as PlatformRosterProfileEntry[];
  } catch {
    platformPlayersBackoffUntilMs = Date.now() + PLATFORM_PLAYERS_FAILURE_BACKOFF_MS;
    return null;
  }
}

export function applyPlatformPlayerRosterToState(
  state: RoyalBlackjackRoomState,
  roster: readonly PlatformRosterProfileEntry[] | null
): boolean {
  if (!Array.isArray(roster) || roster.length === 0) {
    return false;
  }
  if (!state.playerNames) state.playerNames = {};
  if (!state.playerAvatars) state.playerAvatars = {};
  const ownerSet = new Set<string>(
    Array.isArray(state.ownerPlayerIds) ? state.ownerPlayerIds : []
  );
  let mutated = false;

  for (const p of roster) {
    if (!p || typeof p.playerId !== "string" || !p.playerId.trim()) continue;
    const pid = p.playerId.trim();

    if (typeof p.displayName === "string" && p.displayName.trim().length > 0) {
      const strippedName = p.displayName.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
      const cleanName = Array.from(strippedName).slice(0, 60).join("").trim();
      if (cleanName && shouldAcceptServerPlayerName(state.playerNames[pid], cleanName, pid)) {
        state.playerNames[pid] = cleanName;
        mutated = true;
      }
      const effectiveName = state.playerNames[pid];
      if (effectiveName && state.customTables) {
        for (const ct of Object.values(state.customTables)) {
          if (
            ct &&
            ct.houseId === pid &&
            shouldAcceptServerPlayerName(ct.houseName, effectiveName, pid)
          ) {
            ct.houseName = effectiveName;
            mutated = true;
          }
        }
      }
    }

    if (typeof p.avatarUrl === "string" && p.avatarUrl.trim().length > 0) {
      const trimmedAvatar = p.avatarUrl.trim();
      const isSafeAvatar =
        trimmedAvatar.length <= 4096 &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(trimmedAvatar) &&
        (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmedAvatar) ||
          (() => {
            try {
              const parsed = new URL(trimmedAvatar);
              return (
                parsed.protocol === "https:" &&
                !parsed.username &&
                !parsed.password &&
                !parsed.hash
              );
            } catch {
              return false;
            }
          })());
      if (isSafeAvatar && state.playerAvatars[pid] !== trimmedAvatar) {
        state.playerAvatars[pid] = trimmedAvatar;
        mutated = true;
      }
      if (isSafeAvatar && state.customTables) {
        for (const ct of Object.values(state.customTables)) {
          if (ct && ct.houseId === pid && ct.houseAvatar !== trimmedAvatar) {
            ct.houseAvatar = trimmedAvatar;
            mutated = true;
          }
        }
      }
    }

    if (p.isGameCreator === true && !ownerSet.has(pid)) {
      ownerSet.add(pid);
      mutated = true;
    }
  }

  state.ownerPlayerIds = Array.from(ownerSet);
  return mutated;
}

export async function syncPlatformPlayerProfilesIntoState(
  state: RoyalBlackjackRoomState,
  timeoutMs = 1500
): Promise<boolean> {
  const roster = await fetchPlatformPlayerRoster(timeoutMs);
  return applyPlatformPlayerRosterToState(state, roster);
}
