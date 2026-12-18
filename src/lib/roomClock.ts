export interface RoomClockAnchor {
  serverTimeMs: number;
  capturedPerfMs: number;
}

function defaultPerfNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export function isValidServerTimeMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function captureRoomClockAnchor(
  serverTimeMs: unknown,
  perfNowMs: number = defaultPerfNowMs()
): RoomClockAnchor | null {
  if (!isValidServerTimeMs(serverTimeMs) || !Number.isFinite(perfNowMs)) {
    return null;
  }
  return {
    serverTimeMs,
    capturedPerfMs: perfNowMs,
  };
}

/**
 * Estimates the current authoritative room server time in epoch ms using
 * the last trusted host sample plus monotonic elapsed time since capture.
 * Never depends on browser wall clock (`Date.now()`), and remains accurate
 * across background-tab throttling because `performance.now()` continues advancing.
 */
export function estimateRoomServerNowMs(
  anchor: RoomClockAnchor | null,
  perfNowMs: number = defaultPerfNowMs()
): number | null {
  if (!anchor || !isValidServerTimeMs(anchor.serverTimeMs) || !Number.isFinite(perfNowMs)) {
    return null;
  }
  const deltaMs = Math.max(0, perfNowMs - anchor.capturedPerfMs);
  return anchor.serverTimeMs + deltaMs;
}

export function computeRemainingDeadlineSeconds(
  deadlineMs: number | null | undefined,
  anchor: RoomClockAnchor | null,
  perfNowMs: number = defaultPerfNowMs()
): number | null {
  if (!isValidServerTimeMs(deadlineMs)) {
    return null;
  }
  const estimatedNowMs = estimateRoomServerNowMs(anchor, perfNowMs);
  if (estimatedNowMs === null) {
    return null;
  }
  const remainingMs = deadlineMs - estimatedNowMs;
  if (remainingMs <= 0) {
    return 0;
  }
  return Math.ceil(remainingMs / 1000);
}

/**
 * Computes the user-visible countdown seconds anchored to the room standard clock,
 * clamping any server animation buffer (such as reshuffle or settlement reveal padding)
 * to `maxDisplaySec` so the countdown starts cleanly at the configured turn limit once
 * the animation finishes.
 */
export function computeDisplayedCountdownSeconds(
  deadlineMs: number | null | undefined,
  anchor: RoomClockAnchor | null,
  maxDisplaySec?: number | null,
  perfNowMs: number = defaultPerfNowMs()
): number | null {
  const remaining = computeRemainingDeadlineSeconds(deadlineMs, anchor, perfNowMs);
  if (remaining === null) {
    return null;
  }
  if (typeof maxDisplaySec === "number" && Number.isFinite(maxDisplaySec) && maxDisplaySec > 0) {
    return Math.min(Math.round(maxDisplaySec), remaining);
  }
  return remaining;
}

let globalRoomClockAnchor: RoomClockAnchor | null = null;

export function updateGlobalRoomClockAnchor(
  serverTimeMs: unknown,
  perfNowMs: number = defaultPerfNowMs()
): RoomClockAnchor | null {
  const next = captureRoomClockAnchor(serverTimeMs, perfNowMs);
  if (!next) {
    return globalRoomClockAnchor;
  }
  // Never regress the estimated room clock backward on out-of-order replay frames
  // within the same session unless a fresh serverTimeMs sample is genuinely newer.
  if (
    !globalRoomClockAnchor ||
    next.serverTimeMs >= globalRoomClockAnchor.serverTimeMs
  ) {
    globalRoomClockAnchor = next;
  }
  return globalRoomClockAnchor;
}

export function getGlobalRoomClockAnchor(): RoomClockAnchor | null {
  return globalRoomClockAnchor;
}

export function resetGlobalRoomClockAnchor(): void {
  globalRoomClockAnchor = null;
}
