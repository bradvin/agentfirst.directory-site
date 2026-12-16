import { DAY_MS, completePeriod, projectCloudflare, savePublicStats, zoneResult, exactKeys } from "./public-stats.ts";
import { monthStart, reportedRequests, saveRequestHistory, type RequestDay } from "./stats-monthly.ts";

export interface StatsCollectorEnv { DB: D1Database; STATS_CF_ACCOUNT_ID?: string; STATS_CF_ZONE_ID?: string; STATS_CF_API_TOKEN?: string }
export const SETTINGS_QUERY = `query EdgeSettings($zoneTag: string) {
  viewer { zones(filter: {zoneTag: $zoneTag}) { settings {
    httpRequests1dGroups { enabled availableFields maxDuration maxPageSize notOlderThan }
  } } }
}`;
// One whole-window query, no dimensions. Never sum daily unique visitors.
export const STATS_QUERY = `query EdgeTotals($zoneTag: string, $from: Date, $to: Date) {
  viewer { zones(filter: {zoneTag: $zoneTag}) {
    totals: httpRequests1dGroups(limit: 1, filter: {date_geq: $from, date_lt: $to}) {
      sum { requests } uniq { uniques }
    }
  } }
}`;
export const DAILY_QUERY = `query EdgeDaily($zoneTag: string, $from: Date, $to: Date) {
  viewer { zones(filter: {zoneTag: $zoneTag}) {
    daily: httpRequests1dGroups(limit: 31, filter: {date_geq: $from, date_lt: $to}, orderBy: [date_ASC]) {
      dimensions { date } sum { requests } uniq { uniques } avg { sampleInterval }
    }
  } }
}`;
const HISTORY_QUERY = `query EdgeRequestHistory($zoneTag: string, $from: Date, $to: Date, $limit: uint64!) {
  viewer { zones(filter: {zoneTag: $zoneTag}) {
    daily: httpRequests1dGroups(limit: $limit, filter: {date_geq: $from, date_lt: $to}, orderBy: [date_ASC]) {
      dimensions { date } sum { requests }
    }
  } }
}`;
export function statsVariables(zoneTag: string, now = new Date()) {
  const period = completePeriod(now);
  const to = new Date(Date.parse(period.end + "T00:00:00Z") + DAY_MS).toISOString().slice(0, 10);
  return { zoneTag, from: period.start, to };
}
export function validateSettings(payload: unknown) {
  const zone = zoneResult(payload, ["settings"]); exactKeys(zone.settings, ["httpRequests1dGroups"]);
  const s = zone.settings.httpRequests1dGroups;
  exactKeys(s, ["enabled", "availableFields", "maxDuration", "notOlderThan", "maxPageSize"]);
  const fields = ["sum_requests", "uniq_uniques", "avg_sampleInterval", "dimensions_date"];
  if (s.enabled !== true || !Array.isArray(s.availableFields) || !s.availableFields.every((f: unknown) => typeof f === "string") || !fields.every(f => s.availableFields.includes(f)) ||
      !Number.isFinite(s.maxDuration) || s.maxDuration < 30 * DAY_MS / 1000 ||
      !Number.isFinite(s.notOlderThan) || s.notOlderThan < 30 * DAY_MS / 1000 ||
      !Number.isFinite(s.maxPageSize) || s.maxPageSize < 31) throw new Error("Required analytics coverage unavailable");
  return { maxDuration: Number(s.maxDuration), notOlderThan: Number(s.notOlderThan), maxPageSize: Number(s.maxPageSize) };
}
async function graphql(token: string, query: string, variables: unknown, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    // workerd does not support redirect:"error". Manual never forwards credentials;
    // all redirects fail the success-status gate below in Node and Workers alike.
    body: JSON.stringify({ query, variables }), redirect: "manual", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Analytics HTTP failure");
  return response.json();
}
// Analytics access alone does not prove zone ownership. Deployment separately pins source
// account equality to the unchanged Worker account; never escalate Zone Read permissions.
type SourceEnv = Pick<StatsCollectorEnv, "STATS_CF_ACCOUNT_ID" | "STATS_CF_ZONE_ID" | "STATS_CF_API_TOKEN">;

async function collectStats(env: SourceEnv, now: Date, fetcher: typeof fetch) {
  if (typeof env.STATS_CF_API_TOKEN !== "string" || !env.STATS_CF_API_TOKEN || /[\x00-\x20\x7f]/.test(env.STATS_CF_API_TOKEN) ||
      typeof env.STATS_CF_ACCOUNT_ID !== "string" || !/^[a-f0-9]{32}$/.test(env.STATS_CF_ACCOUNT_ID) ||
      typeof env.STATS_CF_ZONE_ID !== "string" || !/^[a-f0-9]{32}$/.test(env.STATS_CF_ZONE_ID)) throw new Error("Analytics credentials unavailable");
  const settings = validateSettings(await graphql(env.STATS_CF_API_TOKEN, SETTINGS_QUERY, { zoneTag: env.STATS_CF_ZONE_ID }, fetcher));
  const variables = statsVariables(env.STATS_CF_ZONE_ID, now);
  const aggregate = zoneResult(await graphql(env.STATS_CF_API_TOKEN, STATS_QUERY, variables, fetcher), ["totals"]);
  const detail = zoneResult(await graphql(env.STATS_CF_API_TOKEN, DAILY_QUERY, variables, fetcher), ["daily"]);
  const snapshot = projectCloudflare({ data: { viewer: { zones: [{ totals: aggregate.totals, daily: detail.daily }] } } }, completePeriod(now), now);
  return { snapshot, settings, token: env.STATS_CF_API_TOKEN, variables };
}

export async function collectPublicStats(env: SourceEnv, now = new Date(), fetcher: typeof fetch = fetch) {
  return (await collectStats(env, now, fetcher)).snapshot;
}

function projectRequestHistory(payload: unknown, from: string, to: string, limit: number): RequestDay[] {
  const { daily } = zoneResult(payload, ["daily"]);
  if (!Array.isArray(daily) || daily.length >= limit) throw new Error("Invalid history size");

  const seen = new Set<string>();
  return daily.map(row => {
    exactKeys(row, ["dimensions", "sum"]);
    exactKeys(row.dimensions, ["date"]);
    exactKeys(row.sum, ["requests"]);
    const { date } = row.dimensions;
    const { requests } = row.sum;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date >= to ||
        new Date(date).toISOString().slice(0, 10) !== date || seen.has(date) ||
        !Number.isSafeInteger(requests) || requests < 0) throw new Error("Invalid history row");
    seen.add(date);
    return { date, requests };
  });
}

async function collectRequestHistory(stats: Awaited<ReturnType<typeof collectStats>>, now: Date, fetcher: typeof fetch) {
  // The 30-day daily query already covers recent dates. Backfill only older dates
  // still within the provider's retention window, with one spare row per query.
  const { snapshot, settings, token, variables } = stats;
  const firstRetained = Math.ceil((now.getTime() - settings.notOlderThan * 1000) / DAY_MS) * DAY_MS;
  const first = Math.max(monthStart(now, -5).getTime(), firstRetained);
  const end = Date.parse(snapshot.period.start);
  const chunkDays = Math.min(Math.floor(settings.maxDuration * 1000 / DAY_MS), Math.floor(settings.maxPageSize) - 1);
  const queries = [];
  for (let start = first; start < end; start += chunkDays * DAY_MS) {
    const stop = Math.min(end, start + chunkDays * DAY_MS);
    const from = new Date(start).toISOString().slice(0, 10);
    const to = new Date(stop).toISOString().slice(0, 10);
    const limit = (stop - start) / DAY_MS + 1;
    queries.push(graphql(token, HISTORY_QUERY, { zoneTag: variables.zoneTag, from, to, limit }, fetcher)
      .then(result => projectRequestHistory(result, from, to, limit)));
  }

  const history = await Promise.allSettled(queries);
  if (history.some(result => result.status === "rejected")) console.warn("Some public request history could not be refreshed.");
  return [...reportedRequests(snapshot.daily), ...history.flatMap(result => result.status === "fulfilled" ? result.value : [])];
}
export async function refreshPublicStats(env: StatsCollectorEnv, now = new Date(), fetcher: typeof fetch = fetch): Promise<boolean> {
  let stats: Awaited<ReturnType<typeof collectStats>>;
  try {
    stats = await collectStats(env, now, fetcher);
    await savePublicStats(env.DB, stats.snapshot, now);
  } catch {
    // Do not log upstream errors, tokens, variables or raw payloads. Preserve all last-good values.
    await env.DB.prepare("UPDATE public_stats SET snapshot = json_set(snapshot, '$.status', 'stale') WHERE id = 1").run().catch(() => undefined);
    console.warn("Public stats refresh failed; last successful snapshot retained if present.");
    return false;
  }
  try {
    await saveRequestHistory(env.DB, await collectRequestHistory(stats, now, fetcher), now);
  } catch {
    console.warn("Public request history could not be saved.");
  }
  return true;
}
