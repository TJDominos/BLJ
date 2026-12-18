import { RoomClientError, type RoomClient, type RoomSnapshot } from "@randseed/game-sdk";

const FAST_RETRYABLE_STARTUP_ERROR_CODES = new Set([
  "ROOM_SCOPE_CHANGED",
  "ROOM_CONNECTION_FAILED",
  "ROOM_NETWORK_ERROR",
  "ROOM_UNAVAILABLE",
  "ROOM_NOT_READY",
  "ROOM_DISCONNECTED",
  "SESSION_EXPIRED",
  "UNAUTHORIZED",
  "ROOM_AUTH_EXPIRED",
]);

const NON_RETRYABLE_STARTUP_ERROR_CODES = new Set([
  "DISCONNECTED",
  "NOT_CONNECTED",
  "GAME_ID_UNAVAILABLE",
  "GAME_SCOPE_MISMATCH",
  "ROOM_ACCESS_CHANGED",
  "ROOM_RELEASE_CHANGED",
  "ROOM_SDK_UPGRADE_REQUIRED",
  "INVALID_ROOM_RESPONSE",
  "ROOM_RECOVERY_OPEN",
  "ROOM_START_FAILED",
  "ROOM_START_TIMEOUT",
  "ROOM_AUTH_REFRESH_TIMEOUT",
  "ROOM_TIMEOUT",
  "INVALID_GAME_STATE",
  "SECURE_RANDOM_UNAVAILABLE",
  "CAPABILITY_UNAVAILABLE",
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
 * bounded game-level retry. Never retries Room v2 protocol/fatal errors
 * (`ROOM_SDK_UPGRADE_REQUIRED`, `GAME_SCOPE_MISMATCH`, `INVALID_ROOM_RESPONSE`,
 * `ROOM_RECOVERY_OPEN`, `ROOM_START_FAILED`), timeouts, disconnects, permanent
 * 4xx, or slow failures (`elapsedMs >= 15s`).
 */
export function isRetryableStartupConnectError(
  err: unknown,
  elapsedMs = 0
): boolean {
  if (err instanceof RoomClientError) {
    if (err.code === "ROOM_SCOPE_CHANGED") return true;
    if (NON_RETRYABLE_STARTUP_ERROR_CODES.has(err.code)) {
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

export async function connectRoomWithStartupRetries(params: {
  client: RoomClient;
  isAborted: () => boolean;
  setSuppressTransientError: (suppress: boolean) => void;
  resetBeforeRetry: () => void;
  refreshAuthSession: () => Promise<boolean>;
  notifyMatching: () => void;
}): Promise<RoomSnapshot | null> {
  let attemptedAuthRefresh = false;
  for (let attempt = 0; attempt < MAX_STARTUP_CONNECT_ATTEMPTS; attempt++) {
    if (params.isAborted()) return null;
    const hasRetriesRemaining = attempt < MAX_STARTUP_CONNECT_ATTEMPTS - 1;
    params.setSuppressTransientError(hasRetriesRemaining);
    if (attempt > 0) {
      params.resetBeforeRetry();
      params.notifyMatching();
    }
    const attemptStartedAt = Date.now();
    try {
      const snapshot = await params.client.connect();
      params.setSuppressTransientError(false);
      return snapshot;
    } catch (connectErr: unknown) {
      params.setSuppressTransientError(false);
      const elapsedMs = Math.max(0, Date.now() - attemptStartedAt);
      if (!hasRetriesRemaining || !isRetryableStartupConnectError(connectErr, elapsedMs)) {
        throw connectErr;
      }
      if (isAuthStartupConnectError(connectErr) && !attemptedAuthRefresh) {
        attemptedAuthRefresh = true;
        await params.refreshAuthSession();
      }
      const isScopeChanged =
        connectErr instanceof RoomClientError && connectErr.code === "ROOM_SCOPE_CHANGED";
      const delayMs = isScopeChanged ? 300 : 1200;
      try {
        console.warn("[room-connect-retry]", {
          attempt: attempt + 1,
          code: connectErr instanceof RoomClientError ? connectErr.code : "UNKNOWN",
          status: connectErr instanceof RoomClientError ? connectErr.status : 0,
          elapsedMs,
          delayMs,
        });
      } catch {
        // Ignore console errors
      }
      params.notifyMatching();
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}
