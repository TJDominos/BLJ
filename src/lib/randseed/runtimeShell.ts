import { RuntimeClient } from "@randseed/game-sdk";
import { soundManager } from "@/lib/sounds";
import { useUIStore } from "@/store/uiStore";
import {
  DEFAULT_RUNTIME_VIEWPORT,
  getExplicitMetaHostOrigin,
  isEmbeddedInIframe,
  resolveRandseedShellOrigin,
} from "./environment";

const RUNTIME_CLIENT_TIMEOUT_MS = 10_000;
const INITIAL_RUNTIME_READY_WAIT_MS = 2500;

let runtimeClientInstance: RuntimeClient | null = null;
let runtimeInitPromise: Promise<RuntimeClient | null> | null = null;
let firstAuthoritativeSnapshotReady = false;
let runtimeReadyMarked = false;

export function getRuntimeClientInstance(): RuntimeClient | null {
  return runtimeClientInstance;
}

/**
 * Signals to the RandSeed Player Shell (`readinessMode: "game"`) that the game
 * has finished connecting to the Room and received its first usable authoritative
 * snapshot. Idempotent and safe if called before or after `RuntimeClient.connect()`.
 */
export function markRandseedGameReady(): void {
  firstAuthoritativeSnapshotReady = true;
  if (runtimeReadyMarked || !runtimeClientInstance) return;
  try {
    runtimeClientInstance.markReady();
    runtimeReadyMarked = true;
  } catch {
    // Ignore shell readiness errors outside Player Shell
  }
}

/**
 * Initialize RandSeed RuntimeClient (@randseed/game-sdk@0.16.6) for responsive shell viewport,
 * Shell-coordinated room session renewal, authenticated owner reports, fullscreen & audio mute bridging.
 */
export async function initRandseedRuntime(): Promise<RuntimeClient | null> {
  if (typeof window === "undefined") return null;
  if (runtimeClientInstance) return runtimeClientInstance;
  if (runtimeInitPromise) return runtimeInitPromise;

  const explicitMetaHostOrigin = getExplicitMetaHostOrigin();
  const shellOrigin = resolveRandseedShellOrigin();

  if (!shellOrigin || (!isEmbeddedInIframe() && !explicitMetaHostOrigin)) {
    return null;
  }

  runtimeInitPromise = (async () => {
    let client: RuntimeClient | null = null;
    try {
      client = new RuntimeClient({
        hostOrigin: explicitMetaHostOrigin || shellOrigin,
        viewport: DEFAULT_RUNTIME_VIEWPORT,
        readinessMode: "game",
        timeoutMs: RUNTIME_CLIENT_TIMEOUT_MS,
      });

      client.onStateChanged((nextState) => {
        const muted = !!nextState?.sound?.muted;
        useUIStore.getState().setIsMuted(muted);
        soundManager.setMuted(muted);
      });

      const initialState = await client.connect();
      runtimeClientInstance = client;

      if (initialState?.sound) {
        const muted = !!initialState.sound.muted;
        useUIStore.getState().setIsMuted(muted);
        soundManager.setMuted(muted);
      }

      if (firstAuthoritativeSnapshotReady && !runtimeReadyMarked) {
        try {
          client.markReady();
          runtimeReadyMarked = true;
        } catch {
          // Ignore shell readiness errors outside Player Shell
        }
      }
      return client;
    } catch {
      if (client) {
        try {
          client.disconnect();
        } catch {
          // Ignore cleanup errors
        }
      }
      if (runtimeClientInstance === client) {
        runtimeClientInstance = null;
      }
      return null;
    } finally {
      runtimeInitPromise = null;
    }
  })();

  return runtimeInitPromise;
}

export async function waitForRuntimeHandshakeBeforeMatch(
  maxWaitMs = INITIAL_RUNTIME_READY_WAIT_MS
): Promise<void> {
  if (typeof window === "undefined") return;
  if (runtimeClientInstance) return;
  const explicitMetaHostOrigin = getExplicitMetaHostOrigin();
  const shellOrigin = resolveRandseedShellOrigin();
  if (!shellOrigin || (!isEmbeddedInIframe() && !explicitMetaHostOrigin)) {
    return;
  }

  const initTask = initRandseedRuntime();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      initTask.then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function tryRefreshRuntimeRoomSession(): Promise<boolean> {
  const client = runtimeClientInstance ?? (await initRandseedRuntime());
  if (!client) return false;
  const caps = client.getCapabilities();
  if (caps.length > 0 && !caps.includes("room.refreshSession")) {
    return false;
  }
  try {
    const res = await client.refreshRoomSession();
    return Boolean(res?.renewed);
  } catch {
    return false;
  }
}

export async function requestRandseedFullscreen(): Promise<boolean> {
  const client = runtimeClientInstance ?? (await initRandseedRuntime());
  if (!client) return false;
  const caps = client.getCapabilities();
  if (caps.length > 0 && !caps.includes("display.requestFullscreen")) {
    return false;
  }
  try {
    return await client.display.requestFullscreen();
  } catch {
    return false;
  }
}

export async function setRandseedMuted(muted: boolean): Promise<void> {
  useUIStore.getState().setIsMuted(muted);
  soundManager.setMuted(muted);
  if (!runtimeClientInstance) return;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("sound.setMuted")) return;
  try {
    await runtimeClientInstance.request("sound.setMuted", { muted });
  } catch {
    // Ignore when outside RandSeed Player Shell
  }
}

export async function readRandseedProgress<
  T = Record<string, unknown>
>(): Promise<T | null> {
  if (!runtimeClientInstance) return null;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("storage.getProgress")) return null;
  try {
    const progress = await runtimeClientInstance.storage.getProgress();
    return (progress?.data as T) ?? null;
  } catch {
    return null;
  }
}

export async function saveRandseedProgress(
  data: Record<string, string | number | boolean | null>
): Promise<void> {
  if (!runtimeClientInstance) return;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("storage.saveProgress")) return;
  try {
    runtimeClientInstance.storage.onSyncStatusChanged(() => {});
    await runtimeClientInstance.storage.saveProgress({
      schemaVersion: 1,
      summary: {
        level: 1,
        score: 0,
        playTimeSec: 0,
        milestones: [],
        leaderboards: [],
      },
      data,
    });
    await runtimeClientInstance.storage.flush();
  } catch {
    // Ignore when outside RandSeed Player Shell
  }
}
