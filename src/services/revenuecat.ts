import { env } from "../env";

// RevenueCat "overview metrics" (the numbers on RevenueCat's own Overview page): active
// subscriptions, MRR, revenue and active customers over the last 28 days, trials, new customers.
// API v2: GET /v2/projects/{project_id}/metrics/overview, secret key with
// charts_metrics:overview:read. That API allows 25 requests/minute per key, and RevenueCat itself
// refreshes these numbers periodically, so results are cached here and the browser never calls
// RevenueCat (or sees the key).

const BASE_URL = "https://api.revenuecat.com/v2";
const CACHE_MS = 5 * 60 * 1000;
// "Muat ulang" may skip the cache, but never more often than this.
const MIN_FETCH_GAP_MS = 30 * 1000;
const TIMEOUT_MS = 10 * 1000;

const CURRENCIES = new Set([
  "USD", "EUR", "GBP", "AUD", "CAD", "JPY", "BRL", "KRW", "CNY", "MXN", "SEK", "PLN", "NZD", "CHF",
  "DKK", "HKD", "IDR", "INR", "KES", "MYR", "NOK", "PKR", "SGD", "TRY", "TWD", "ZAR",
]);

export type RcMetric = {
  id: string;
  name: string;
  description: string | null;
  unit: string;
  period: string;
  value: number;
  lastUpdatedAt: string | null;
};

export type RcTotalRevenue = {
  /** Gross revenue (same definition as the overview's 28-day revenue) from `since` to `until`, inclusive. */
  value: number;
  since: string;
  until: string;
};

export type RcOverview = {
  enabled: true;
  currency: string;
  metrics: RcMetric[];
  /** Null when only this call failed; the overview numbers still show. */
  totalRevenue: RcTotalRevenue | null;
  totalRevenueError: string | null;
  fetchedAt: string;
  /** True when RevenueCat could not be reached and these are the last good numbers. */
  stale: boolean;
  error: string | null;
};

export type RcResult = RcOverview | { enabled: false } | { enabled: true; error: string; metrics: null };

export const isRevenueCatEnabled = () => Boolean(env.REVENUECAT_API_KEY && env.REVENUECAT_PROJECT_ID);

const currency = () => {
  const c = env.REVENUECAT_CURRENCY;
  return c && CURRENCIES.has(c) ? c : "IDR";
};

// Start of the all-time revenue range. Any date before the first purchase gives the same total.
const revenueSince = () => {
  const d = env.REVENUECAT_REVENUE_SINCE;
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "2020-01-01";
};
// Today in WIB, the timezone every other number on the dashboard uses.
const todayWib = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);

let cache: { at: number; value: RcOverview } | null = null;
/** Last good all-time total, kept when a later call for it fails. */
let lastTotal: RcTotalRevenue | null = null;
let lastFetchAt = 0;
let inflight: Promise<RcOverview> | null = null;
/** Code of the last failed call, cleared by the next success. */
let lastError: string | null = null;

const errorCode = (status: number) => {
  if (status === 401) return "RC_INVALID_KEY";
  if (status === 403) return "RC_FORBIDDEN";
  if (status === 404) return "RC_PROJECT_NOT_FOUND";
  if (status === 429) return "RC_RATE_LIMITED";
  return `RC_HTTP_${status}`;
};

const toErrorCode = (e: unknown) => {
  if (!(e instanceof Error)) return "RC_ERROR";
  if (e.name === "TimeoutError") return "RC_TIMEOUT";
  if (e.message.startsWith("RC_")) return e.message;
  // fetch() rejects with a TypeError when DNS/TLS/connection fails; anything else (bad JSON) is generic.
  if (e instanceof TypeError) return "RC_UNREACHABLE";
  console.error(JSON.stringify({ event: "revenuecat.overview.error", message: e.message }));
  return "RC_ERROR";
};

const rcGet = async (path: string, event: string): Promise<any> => {
  const url = `${BASE_URL}/projects/${encodeURIComponent(env.REVENUECAT_PROJECT_ID!)}${path}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${env.REVENUECAT_API_KEY}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(JSON.stringify({ event, status: res.status, body: body.slice(0, 300) }));
    throw new Error(errorCode(res.status));
  }
  return res.json();
};

// GET /metrics/revenue: total for an inclusive date range, same permission and rate limit as the
// overview. Fetched alongside it, so one refresh costs two of the 25 requests per minute.
const fetchTotalRevenue = async (): Promise<RcTotalRevenue> => {
  const since = revenueSince();
  const until = todayWib();
  const body = await rcGet(
    `/metrics/revenue?start_date=${since}&end_date=${until}&currency=${currency()}&revenue_type=revenue`,
    "revenuecat.revenue.failed",
  );
  const value = Number(body?.value);
  if (!Number.isFinite(value)) throw new Error("RC_BAD_RESPONSE");
  return { value, since: String(body?.start_date ?? since), until: String(body?.end_date ?? until) };
};

const fetchOverview = async (): Promise<RcOverview> => {
  lastFetchAt = Date.now();
  const [overview, total] = await Promise.allSettled([
    rcGet(`/metrics/overview?currency=${currency()}`, "revenuecat.overview.failed"),
    fetchTotalRevenue(),
  ]);
  if (overview.status === "rejected") throw overview.reason;
  let totalRevenueError: string | null = null;
  if (total.status === "fulfilled") lastTotal = total.value;
  else totalRevenueError = toErrorCode(total.reason);
  const body = overview.value;
  const metrics: RcMetric[] = Array.isArray(body?.metrics)
    ? body.metrics.map((m: any) => ({
        id: String(m.id),
        name: String(m.name ?? m.id),
        description: m.description ?? null,
        unit: String(m.unit ?? ""),
        period: String(m.period ?? ""),
        value: Number(m.value ?? 0),
        lastUpdatedAt: m.last_updated_at ? new Date(Number(m.last_updated_at)).toISOString() : null,
      }))
    : [];
  return {
    enabled: true,
    currency: String(body?.currency ?? currency()),
    metrics,
    totalRevenue: lastTotal,
    totalRevenueError,
    fetchedAt: new Date().toISOString(),
    stale: false,
    error: null,
  };
};

/** Never throws. On failure it returns the last good numbers (stale) if there are any. */
export const getRevenueCatOverview = async (fresh = false): Promise<RcResult> => {
  if (!isRevenueCatEnabled()) return { enabled: false };
  const now = Date.now();
  const cacheValid = cache && now - cache.at < CACHE_MS;
  const mayFetch = now - lastFetchAt >= MIN_FETCH_GAP_MS;
  if (cache && (cacheValid || !mayFetch) && !(fresh && mayFetch)) {
    return lastError ? { ...cache.value, stale: true, error: lastError } : cache.value;
  }
  // Too soon after a failed first attempt: repeat that failure instead of calling again.
  if (!cache && !mayFetch && !inflight) {
    return { enabled: true, error: lastError ?? "RC_RATE_LIMITED", metrics: null };
  }
  try {
    inflight ??= fetchOverview().finally(() => {
      inflight = null;
    });
    const value = await inflight;
    cache = { at: Date.now(), value };
    lastError = null;
    return value;
  } catch (e) {
    lastError = toErrorCode(e);
    if (cache) return { ...cache.value, stale: true, error: lastError };
    return { enabled: true, error: lastError, metrics: null };
  }
};
