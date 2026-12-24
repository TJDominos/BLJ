import {
  peekRoomSnapshotState,
  type JsonValue,
  type RoomPlayer,
  type RoomSnapshot,
} from "@randseed/game-sdk";

export function resolveRoomBaseUrl(
  locationLike?: Pick<Location, "origin" | "pathname" | "href">
): string {
  const loc =
    locationLike ??
    (typeof window !== "undefined" && window.location
      ? window.location
      : {
          origin: "https://play.randseed.org",
          pathname: "/p/royal-blackjack/v1/",
          href: "https://play.randseed.org/p/royal-blackjack/v1/",
        });
  const pathname = loc.pathname || "/";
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

export function extractSnapshotState(snapshot: RoomSnapshot): Record<string, unknown> | null {
  const validated = peekRoomSnapshotState<Record<string, JsonValue>>(
    snapshot,
    (val: JsonValue): val is Record<string, JsonValue> =>
      Boolean(val && typeof val === "object" && !Array.isArray(val))
  );
  return validated as Record<string, unknown>;
}

export function isTerminalClosedSnapshot(snapshot: RoomSnapshot): boolean {
  const result = snapshot.gameResult;
  if (
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    (result as Record<string, unknown>).over === true
  ) {
    return true;
  }
  const state = extractSnapshotState(snapshot);
  return state?.phase === "ended";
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
