import {
  peekRoomSnapshotState,
  type JsonValue,
  type RoomMatch,
  type RoomPlayer,
  type RoomSnapshot,
} from "@randseed/game-sdk";

export function resolveRoomBaseUrl(): string {
  const loc = window.location;
  const pathname = loc.pathname || "/";
  const subpathMatch = pathname.match(/^(\/(?:preview|play)\/[^/]+\/)/);
  if (subpathMatch) {
    return `${loc.origin}${subpathMatch[1]}`;
  }
  if (
    pathname === "/" ||
    pathname === "/index.html" ||
    /^\/(?:t|lobby|create|host|manage|profile|history|rules)(?:\/|$)/.test(pathname)
  ) {
    return `${loc.origin}/`;
  }
  return new URL("./", loc.href).href;
}

export function getSnapshotViewRev(snap: RoomSnapshot | undefined): number {
  if (!snap?.state || typeof snap.state !== "object" || Array.isArray(snap.state)) return 0;
  const rev = (snap.state as Record<string, unknown>).viewRev;
  return typeof rev === "number" && Number.isFinite(rev) ? rev : 0;
}

export function isSnapshotOlderThan(
  candidate: RoomSnapshot,
  current: RoomSnapshot | undefined
): boolean {
  if (!current) return false;
  if (candidate.matchSeq !== current.matchSeq) return candidate.matchSeq < current.matchSeq;
  if (candidate.tick !== current.tick) return candidate.tick < current.tick;
  return getSnapshotViewRev(candidate) < getSnapshotViewRev(current);
}

export function extractSnapshotState(snapshot: RoomSnapshot): Record<string, unknown> | null {
  const validated = peekRoomSnapshotState<Record<string, JsonValue>>(
    snapshot,
    (val: JsonValue): val is Record<string, JsonValue> =>
      Boolean(val && typeof val === "object" && !Array.isArray(val))
  );
  return validated as Record<string, unknown>;
}

export function buildSnapshotKey(
  snapshot: RoomSnapshot,
  allocPlayerId: string,
  players?: RoomPlayer[]
): string {
  const rosterSig = Array.isArray(players)
    ? players
        .map(
          (p) =>
            `${p.playerId}:${p.displayName ?? ""}:${p.avatarUrl ?? ""}:${
              p.isGameCreator === true ? "1" : p.isGameCreator === false ? "0" : ""
            }`
        )
        .join(",")
    : "";
  const broadcastLen = Array.isArray(snapshot.broadcasts) ? snapshot.broadcasts.length : 0;
  const viewRev = getSnapshotViewRev(snapshot);
  const receiptsLen = Array.isArray(snapshot.actionReceipts)
    ? snapshot.actionReceipts.length
    : 0;
  return `${snapshot.scope.gameId}:${snapshot.matchId}:${snapshot.matchSeq}:${snapshot.tick}:${viewRev}:${receiptsLen}:${allocPlayerId}:${rosterSig}:${broadcastLen}`;
}

export async function fetchAuthoritativeRoomStateHttp(
  allocation: RoomMatch
): Promise<{
  ok: boolean;
  disconnected: boolean;
  snapshot?: RoomSnapshot;
}> {
  const stateUrl = new URL(
    `api/room/${encodeURIComponent(allocation.roomId)}/state`,
    resolveRoomBaseUrl()
  );
  const obsGen = (allocation as unknown as { observationGeneration?: unknown })
    .observationGeneration;
  if (typeof obsGen === "number" && Number.isSafeInteger(obsGen) && obsGen >= 1) {
    stateUrl.searchParams.set("observationGeneration", String(obsGen));
  }
  const res = await fetch(stateUrl.href, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
    return { ok: false, disconnected: true };
  }
  if (!res.ok) return { ok: false, disconnected: false };
  const body = (await res.json()) as {
    success?: boolean;
    data?: RoomSnapshot;
  } & Partial<RoomSnapshot>;
  const nextSnap = (
    body?.data && typeof body.data === "object" ? body.data : body
  ) as RoomSnapshot;
  if (!nextSnap || !nextSnap.state || typeof nextSnap.state !== "object") {
    return { ok: false, disconnected: false };
  }
  return { ok: true, disconnected: false, snapshot: nextSnap };
}
