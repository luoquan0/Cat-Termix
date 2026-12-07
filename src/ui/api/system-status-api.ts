import { authApi, handleApiError } from "@/main-axios";

// ============================================================================
// UPDATES & RELEASES
// ============================================================================

export interface ReleaseItem {
  id: number;
  title: string;
  description: string;
  link: string;
  pubDate: string;
  version: string;
  isPrerelease: boolean;
  isDraft: boolean;
  assets: Array<{
    name: string;
    size: number;
    download_count: number;
    download_url: string;
  }>;
}

export interface ReleasesRSSResponse {
  feed: { title: string; description: string; link: string; updated: string };
  items: ReleaseItem[];
  total_count: number;
  cached: boolean;
  cache_age?: number;
}

export async function getReleasesRSS(
  perPage: number = 100,
): Promise<ReleasesRSSResponse> {
  try {
    const response = await authApi.get(`/releases/rss?per_page=${perPage}`);
    return response.data;
  } catch (error) {
    handleApiError(error, "fetch releases RSS");
  }
}

export interface VersionInfo {
  /** Cat-Termix GHCR updater result; never inferred from upstream Termix releases. */
  status?: "up_to_date" | "requires_update" | "beta" | "unknown";
  /** Same value as remoteVersion; the endpoint sends both. */
  version?: string;
  localVersion?: string;
  buildId?: string | null;
  remoteVersion?: string;
  latest_release?: {
    tag_name?: string;
    name?: string;
    published_at?: string;
    html_url?: string;
    body?: string;
  };
  cached?: boolean;
  cache_age?: number;
  // Callers reach for fields beyond the ones above -- SystemOverviewWidget
  // reads `updateAvailable`, which this endpoint does not in fact return --
  // so keep the index signature the previous `Record<string, unknown>` gave
  // them. Typing those reads out of existence is a separate change.
  [key: string]: unknown;
}

// Legacy release metadata helper. The Cat-Termix update badge is intentionally
// non-clickable and its availability comes from the GHCR updater status.
export function releaseUrlFrom(info: VersionInfo | null | undefined): string {
  return info?.latest_release?.html_url ?? "";
}

export interface CatTermixUpdateAvailability {
  installed: boolean;
  status: "up_to_date" | "requires_update" | "unknown";
}

/**
 * The badge follows the Cat-Termix GHCR updater, not the upstream Termix
 * GitHub release feed. A missing/disabled helper is "unknown", never an
 * invented update.
 */
export async function getVersionInfo(
  checkRemote = false,
): Promise<VersionInfo> {
  try {
    const [versionResponse, updaterStatus] = await Promise.all([
      authApi.get(`/version${checkRemote ? "" : "?checkRemote=false"}`),
      authApi
        .get<CatTermixUpdateAvailability>("/plugin-api/ai/updates/status")
        .then(({ data }) => data.status)
        .catch(() => "unknown" as const),
    ]);
    return { ...versionResponse.data, status: updaterStatus };
  } catch (error) {
    handleApiError(error, "fetch version info");
  }
}

// ============================================================================
// DATABASE HEALTH
// ============================================================================

export async function getDatabaseHealth(): Promise<Record<string, unknown>> {
  try {
    const response = await authApi.get("/health");
    return response.data;
  } catch (error) {
    handleApiError(error, "check database health");
  }
}

// ============================================================================
