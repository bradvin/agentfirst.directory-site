import { DAY_MS, type StatsDay } from "./public-stats.ts";

export type RequestDay = { date: string; requests: number };
type TrafficMonth = {
  month: string;
  requests: number | null;
  reportedDays: number;
  elapsedDays: number;
  current: boolean;
};

export function monthStart(now: Date, offset = 0): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
}

export function reportedRequests(daily: StatsDay[]): RequestDay[] {
  return daily.flatMap(({ date, requests }) => requests === null ? [] : [{ date, requests }]);
}

export async function saveRequestHistory(db: D1Database, daily: RequestDay[], now: Date) {
  if (!daily.length) return;
  await db.prepare(`
    INSERT INTO public_request_history (date, requests, captured_at)
    SELECT value ->> '$.date', value ->> '$.requests', ?2 FROM json_each(?1)
    WHERE true
    ON CONFLICT(date) DO UPDATE SET requests = excluded.requests, captured_at = excluded.captured_at
    WHERE excluded.captured_at >= public_request_history.captured_at
  `).bind(JSON.stringify(daily), now.toISOString()).run();
}

export async function readTrafficMonths(db: D1Database, daily: StatsDay[], now = new Date()): Promise<TrafficMonth[]> {
  const today = now.toISOString().slice(0, 10);
  const first = monthStart(now, -5).toISOString().slice(0, 10);
  const requestsByDate = new Map<string, number>();
  try {
    const history = await db.prepare(
      "SELECT date, requests FROM public_request_history WHERE date >= ? AND date < ?",
    ).bind(first, today).all<RequestDay>();
    for (const { date, requests } of history.results) requestsByDate.set(date, requests);
  } catch {
    // The current snapshot still provides coverage if the archive is unavailable.
  }
  for (const { date, requests } of reportedRequests(daily)) requestsByDate.set(date, requests);

  return Array.from({ length: 6 }, (_, index) => {
    const offset = index - 5;
    const start = monthStart(now, offset);
    const current = offset === 0;
    const elapsedDays = current ? now.getUTCDate() - 1 : (monthStart(now, offset + 1).getTime() - start.getTime()) / DAY_MS;
    let reportedDays = 0;
    let requests = 0;
    for (let day = 0; day < elapsedDays; day++) {
      const date = new Date(start.getTime() + day * DAY_MS).toISOString().slice(0, 10);
      const value = requestsByDate.get(date);
      if (value === undefined) continue;
      reportedDays++;
      requests += value;
    }
    return {
      month: start.toISOString().slice(0, 7),
      requests: reportedDays && Number.isSafeInteger(requests) ? requests : null,
      reportedDays,
      elapsedDays,
      current,
    };
  });
}
