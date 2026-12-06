import { RoomClientError } from "@randseed/game-sdk";

const FAST_RETRYABLE_STARTUP_ERROR_CODES = new Set([
  "ROOM_SCOPE_CHANGED",
  "ROOM_START_FAILED",
  "ROOM_CONNECTION_FAILED",
  "ROOM_NETWORK_ERROR",
  "ROOM_UNAVAILABLE",
  "ROOM_NOT_READY",
  "ROOM_DISCONNECTED",
  "INVALID_ROOM_RESPONSE",
  "SESSION_EXPIRED",
  "UNAUTHORIZED",
  "ROOM_AUTH_EXPIRED",
]);

export const FAST_STARTUP_RETRY_WINDOW_MS = 15_000;
export const MAX_STARTUP_CONNECT_ATTEMPTS = 2;

export function isAuthStartupConnectError(err: unknown): boolean {
  if (!(err instanceof RoomClientError)) return false;
  return (
    err.status === 401 ||
    err.code === "SESSION_EXPIRED" ||
    err.code === "UNAUTHORIZED" ||
    err.code === "ROOM_AUTH_EXPIRED"
  );
}

/**
 * Determines whether a failed `RoomClient.connect()` call may perform a single
 * bounded game-level retry. Never retries `ROOM_START_TIMEOUT` (SDK already
 * polled `/api/match` for 120s), `ROOM_AUTH_REFRESH_TIMEOUT`, `ROOM_TIMEOUT`,
 * `DISCONNECTED`, permanent 4xx, or slow failures (`elapsedMs >= 15s`).
 */
export function isRetryableStartupConnectError(
  err: unknown,
  elapsedMs = 0
): boolean {
  if (err instanceof RoomClientError) {
    if (err.code === "ROOM_SCOPE_CHANGED") return true;
    if (
      err.code === "DISCONNECTED" ||
      err.code === "GAME_ID_UNAVAILABLE" ||
      err.code === "ROOM_START_TIMEOUT" ||
      err.code === "ROOM_AUTH_REFRESH_TIMEOUT" ||
      err.code === "ROOM_TIMEOUT"
    ) {
      return false;
    }
    if (elapsedMs >= FAST_STARTUP_RETRY_WINDOW_MS) return false;
    if (FAST_RETRYABLE_STARTUP_ERROR_CODES.has(err.code)) return true;
    if (err.status === 401 || err.status === 408 || err.status === 429) return true;
    if (err.status >= 500 && err.status < 600) return true;
    return false;
  }
  if (elapsedMs < FAST_STARTUP_RETRY_WINDOW_MS && err instanceof Error) {
    return /network|failed to fetch|load failed|socket/i.test(err.message);
  }
  return false;
}
