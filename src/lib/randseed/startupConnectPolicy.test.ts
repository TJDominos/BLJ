import test from "node:test";
import assert from "node:assert/strict";
import { RoomClientError } from "@randseed/game-sdk";
import {
  FAST_STARTUP_RETRY_WINDOW_MS,
  isRetryableStartupConnectError,
  MAX_STARTUP_CONNECT_ATTEMPTS,
} from "./roomConnectRetryPolicy";

test("startup connect retry policy never retries timeouts, disconnects, permanent 4xx, or slow failures", () => {
  assert.equal(MAX_STARTUP_CONNECT_ATTEMPTS, 2);

  const nonRetryableCodes = [
    "ROOM_START_TIMEOUT",
    "ROOM_AUTH_REFRESH_TIMEOUT",
    "ROOM_TIMEOUT",
    "DISCONNECTED",
    "GAME_ID_UNAVAILABLE",
    "GAME_SCOPE_MISMATCH",
    "ROOM_SDK_UPGRADE_REQUIRED",
    "INVALID_ROOM_RESPONSE",
    "ROOM_RECOVERY_OPEN",
    "ROOM_START_FAILED",
    "INVALID_GAME_STATE",
    "SECURE_RANDOM_UNAVAILABLE",
    "CAPABILITY_UNAVAILABLE",
  ];
  for (const code of nonRetryableCodes) {
    const err = new RoomClientError(code, `failed: ${code}`, 504);
    assert.equal(
      isRetryableStartupConnectError(err, 100),
      false,
      `must not retry ${code}`
    );
  }

  // Permanent 4xx errors must not retry
  assert.equal(
    isRetryableStartupConnectError(new RoomClientError("FORBIDDEN", "Forbidden", 403), 100),
    false
  );
  assert.equal(
    isRetryableStartupConnectError(new RoomClientError("NOT_FOUND", "Not found", 404), 100),
    false
  );

  // Slow transient failures (>= 15s) must not stack another outer retry on top of SDK polling
  assert.equal(
    isRetryableStartupConnectError(
      new RoomClientError("ROOM_CONNECTION_FAILED", "Service unavailable", 503),
      FAST_STARTUP_RETRY_WINDOW_MS
    ),
    false
  );
  assert.equal(
    isRetryableStartupConnectError(new Error("Failed to fetch"), FAST_STARTUP_RETRY_WINDOW_MS),
    false
  );
});

test("startup connect retry policy allows single bounded retry only for ROOM_SCOPE_CHANGED or fast transient errors", () => {
  assert.equal(
    isRetryableStartupConnectError(
      new RoomClientError("ROOM_SCOPE_CHANGED", "Scope changed", 409),
      30_000
    ),
    true
  );
  assert.equal(
    isRetryableStartupConnectError(
      new RoomClientError("ROOM_CONNECTION_FAILED", "Cold start", 503),
      1_200
    ),
    true
  );
  assert.equal(
    isRetryableStartupConnectError(
      new RoomClientError("INTERNAL_ERROR", "Upstream 502", 502),
      900
    ),
    true
  );
  assert.equal(
    isRetryableStartupConnectError(
      new RoomClientError("UNAUTHORIZED", "Session expired", 401),
      800
    ),
    true
  );
  assert.equal(
    isRetryableStartupConnectError(new Error("Failed to fetch"), 500),
    true
  );
});
