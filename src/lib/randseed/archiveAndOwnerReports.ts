import {
  RuntimeClientError,
  fetchMatchReplay,
  fetchPlayerMatchHistory,
  isOwnerReportPage,
  type ArchiveHistoryEntry,
  type ArchiveHistoryPage,
  type MatchReplayResult,
  type OwnerReportAverage,
  type OwnerReportDecimal,
  type OwnerReportDimensionValue,
  type OwnerReportEnvironment,
  type OwnerReportMetric,
  type OwnerReportPage,
  type OwnerReportPageRequest,
  type OwnerReportReleaseChannel,
  type OwnerReportRow,
} from "@randseed/game-sdk";
import { safeGetRandseedGameId } from "./environment";
import { getRandseedRoomAllocation } from "./roomSessionClient";
import { getRuntimeClientInstance, initRandseedRuntime } from "./runtimeShell";
import { ensureNetworkUrlStringNormalizers } from "../networkUrlNormalizer";

export interface PersonalArchiveFetchResult {
  items: ArchiveHistoryEntry[];
  total: number;
  error: string | null;
}

export async function fetchAllRandseedMatchHistory(options?: {
  pageSize?: number;
  maxPages?: number;
}): Promise<PersonalArchiveFetchResult> {
  const gameId = safeGetRandseedGameId() || getRandseedRoomAllocation()?.scope.gameId;
  if (!gameId) {
    return {
      items: [],
      total: 0,
      error: "Game ID is unavailable until the room session connects.",
    };
  }

  ensureNetworkUrlStringNormalizers();
  const pageSize = Math.min(100, Math.max(1, Math.trunc(options?.pageSize ?? 100)));
  const maxPages = Math.max(1, Math.trunc(options?.maxPages ?? 10));
  const baseUrl = new URL("./", window.location.href).href;
  const allItems: ArchiveHistoryEntry[] = [];
  let total = 0;

  try {
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const offset = pageIndex * pageSize;
      const page = await fetchPlayerMatchHistory({
        gameId,
        playerId: "me",
        baseUrl,
        limit: pageSize,
        offset,
      });
      total = page.pagination?.total ?? allItems.length + page.items.length;
      if (page.items.length > 0) {
        allItems.push(...page.items);
      }
      if (page.items.length < pageSize || allItems.length >= total) {
        break;
      }
    }
    return {
      items: allItems,
      total: Math.max(total, allItems.length),
      error: null,
    };
  } catch (err: unknown) {
    return {
      items: allItems,
      total: allItems.length,
      error:
        err instanceof Error && err.message
          ? err.message
          : "Failed to load persistent player archive.",
    };
  }
}

export async function fetchRandseedMatchHistory(options?: {
  limit?: number;
  offset?: number;
}): Promise<ArchiveHistoryPage | null> {
  const gameId = safeGetRandseedGameId() || getRandseedRoomAllocation()?.scope.gameId;
  if (!gameId) return null;
  try {
    return await fetchPlayerMatchHistory({
      gameId,
      baseUrl: new URL("./", window.location.href).href,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.offset !== undefined ? { offset: options.offset } : {}),
    });
  } catch {
    return null;
  }
}

export async function fetchRandseedMatchReplay(
  matchId: string
): Promise<MatchReplayResult | null> {
  const gameId = safeGetRandseedGameId() || getRandseedRoomAllocation()?.scope.gameId;
  if (!gameId || !matchId) return null;
  try {
    return await fetchMatchReplay({
      gameId,
      matchId,
      baseUrl: new URL("./", window.location.href).href,
    });
  } catch {
    return null;
  }
}

function addIntegerSeparators(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatOwnerReportDecimal(decimal: OwnerReportDecimal): string {
  const raw = String(decimal.coefficient ?? "0").trim();
  const isNegative = raw.startsWith("-");
  const digits = (isNegative ? raw.slice(1) : raw).replace(/^0+(?=\d)/, "") || "0";
  const scale = Math.max(0, Math.min(9, Math.trunc(Number(decimal.scale) || 0)));

  if (scale === 0) {
    return `${isNegative && digits !== "0" ? "-" : ""}${addIntegerSeparators(digits)}`;
  }

  const padded = digits.padStart(scale + 1, "0");
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale).replace(/0+$/, "");
  const sign = isNegative && (intPart !== "0" || fracPart.length > 0) ? "-" : "";
  return fracPart
    ? `${sign}${addIntegerSeparators(intPart)}.${fracPart}`
    : `${sign}${addIntegerSeparators(intPart)}`;
}

export function formatOwnerReportAverage(avg: OwnerReportAverage): string {
  try {
    const sum = BigInt(avg.sumCoefficient);
    const count = BigInt(avg.count);
    if (count <= 0n) return "—";
    const scale = Math.max(0, Math.min(9, Math.trunc(Number(avg.scale) || 0)));
    const displayFracDigits = 4;
    const isNeg = sum < 0n;
    const absSum = isNeg ? -sum : sum;
    const mul = 10n ** BigInt(displayFracDigits);
    const div = count * 10n ** BigInt(scale);
    const rounded = (absSum * mul + div / 2n) / div;
    const str = rounded.toString().padStart(displayFracDigits + 1, "0");
    const intPart = str.slice(0, str.length - displayFracDigits);
    const fracPart = str.slice(str.length - displayFracDigits).replace(/0+$/, "");
    const sign = isNeg && (intPart !== "0" || fracPart.length > 0) ? "-" : "";
    return fracPart
      ? `${sign}${addIntegerSeparators(intPart)}.${fracPart}`
      : `${sign}${addIntegerSeparators(intPart)}`;
  } catch {
    return `${avg.sumCoefficient}/${avg.count}`;
  }
}

export function formatOwnerReportMetric(metric: OwnerReportMetric): string {
  if (metric === null || metric === undefined) return "—";
  if (typeof metric === "string") {
    return /^-?\d+$/.test(metric.trim())
      ? `${
          metric.trim().startsWith("-") ? "-" : ""
        }${addIntegerSeparators(metric.trim().replace(/^-/, ""))}`
      : metric;
  }
  if ("sumCoefficient" in metric) {
    return formatOwnerReportAverage(metric);
  }
  return formatOwnerReportDecimal(metric);
}

export function formatOwnerReportDimension(value: OwnerReportDimensionValue): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value;
  return formatOwnerReportDecimal(value);
}

export interface OwnerReportsReadResult {
  status: "loaded" | "unavailable" | "error" | "aborted";
  pages: OwnerReportPage[];
  rows: OwnerReportRow[];
  revision: number | null;
  environment: OwnerReportEnvironment | null;
  releaseChannel: OwnerReportReleaseChannel | null;
  publishedAt: number | null;
  health: OwnerReportPage["health"] | null;
  coverage: OwnerReportPage["coverage"] | null;
  hasMore: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export async function fetchRandseedOwnerReports(options?: {
  limit?: number;
  maxPages?: number;
  signal?: AbortSignal;
}): Promise<OwnerReportsReadResult> {
  const emptyBase = {
    pages: [] as OwnerReportPage[],
    rows: [] as OwnerReportRow[],
    revision: null,
    environment: null,
    releaseChannel: null,
    publishedAt: null,
    health: null,
    coverage: null,
    hasMore: false,
  };

  let client = getRuntimeClientInstance();
  if (!client) {
    client = await initRandseedRuntime();
  }
  if (!client) {
    return {
      ...emptyBase,
      status: "unavailable",
      errorCode: "RUNTIME_NOT_CONNECTED",
      errorMessage:
        "Launch inside the RandSeed Player Shell to query authenticated platform owner reports.",
    };
  }

  const caps = client.getCapabilities();
  if (caps.length > 0 && !caps.includes("ownerReports.getPage")) {
    return {
      ...emptyBase,
      status: "unavailable",
      errorCode: "CAPABILITY_UNAVAILABLE",
      errorMessage:
        "Platform ownerReports.getPage capability is not enabled on this Player Shell environment.",
    };
  }

  const limit = Math.min(100, Math.max(1, Math.trunc(options?.limit ?? 50)));
  const maxPages = Math.max(1, Math.min(10, Math.trunc(options?.maxPages ?? 4)));
  const signal = options?.signal;

  const pages: OwnerReportPage[] = [];
  const rows: OwnerReportRow[] = [];
  let pinnedRevision: number | null = null;
  let nextCursor: string | null = null;

  try {
    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      if (signal?.aborted) return { ...emptyBase, status: "aborted" };

      const req: OwnerReportPageRequest =
        pageIdx === 0
          ? { limit, ...(signal ? { signal } : {}) }
          : {
              limit,
              cursor: nextCursor!,
              revision: pinnedRevision!,
              ...(signal ? { signal } : {}),
            };

      const page = await client.ownerReports.getPage(req);
      if (!isOwnerReportPage(page)) {
        return {
          ...emptyBase,
          status: "error",
          errorCode: "INVALID_OWNER_REPORT_PAGE",
          errorMessage:
            "Received an invalid owner report page envelope from the Player Shell.",
        };
      }

      if (pinnedRevision === null) {
        pinnedRevision = page.revision;
      } else if (page.revision !== pinnedRevision) {
        return {
          ...emptyBase,
          status: "error",
          errorCode: "REVISION_MISMATCH",
          errorMessage: `Owner report publication revision changed mid-pagination (${pinnedRevision} -> ${page.revision}). Please refresh.`,
        };
      }

      pages.push(page);
      rows.push(...page.rows);
      nextCursor = page.nextCursor;
      if (!nextCursor) break;
    }

    const first = pages[0];
    return {
      status: "loaded",
      pages,
      rows,
      revision: first?.revision ?? null,
      environment: first?.environment ?? null,
      releaseChannel: first?.releaseChannel ?? null,
      publishedAt: first?.publishedAt ?? null,
      health: first?.health ?? null,
      coverage: first?.coverage ?? null,
      hasMore: Boolean(nextCursor),
    };
  } catch (err: unknown) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ...emptyBase, status: "aborted" };
    }
    if (err instanceof RuntimeClientError) {
      return {
        ...emptyBase,
        status: "error",
        errorCode: err.code,
        errorMessage: err.message || `Platform owner reports rejected (${err.code}).`,
      };
    }
    return {
      ...emptyBase,
      status: "error",
      errorCode: "OWNER_REPORTS_FAILED",
      errorMessage:
        err instanceof Error && err.message
          ? err.message
          : "Failed to load platform owner reports.",
    };
  }
}
