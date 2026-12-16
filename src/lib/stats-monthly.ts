import { DAY_MS } from "./public-stats.ts";

export type VisitorMonth = {
  month: string;
  from: string;
  to: string;
  uniqueVisitors: number;
};

export function utcDate(date: number): string {
  return new Date(date).toISOString().slice(0, 10);
}

export function monthWindows(now: Date) {
  const monthStart = (offset: number) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1);
  return Array.from({ length: 6 }, (_, index) => {
    const from = utcDate(monthStart(index - 5));
    const current = index === 5;
    return { month: from.slice(0, 7), from, to: current ? utcDate(now.getTime()) : utcDate(monthStart(index - 4)), current };
  });
}

// Keep the widest single measured interval for a month. A new capture for
// that interval can correct earlier estimates without losing older coverage.
export const UPSERT_VISITOR_MONTHS = `
  INSERT INTO public_monthly_visitors (month, period_start, period_end, unique_visitors, captured_at)
  SELECT value ->> '$.month', value ->> '$.from', value ->> '$.to',
    value ->> '$.uniqueVisitors', value ->> '$.capturedAt'
  FROM json_each(?) WHERE true
  ON CONFLICT(month) DO UPDATE SET
    period_start = excluded.period_start, period_end = excluded.period_end,
    unique_visitors = excluded.unique_visitors, captured_at = excluded.captured_at
  WHERE julianday(excluded.period_end) - julianday(excluded.period_start) >
        julianday(public_monthly_visitors.period_end) - julianday(public_monthly_visitors.period_start)
    OR (excluded.period_start = public_monthly_visitors.period_start
        AND excluded.period_end = public_monthly_visitors.period_end
        AND excluded.captured_at >= public_monthly_visitors.captured_at)
`;

export function encodeVisitorMonths(months: VisitorMonth[], now: Date): string {
  const capturedAt = now.toISOString();
  return JSON.stringify(months.map(({ month, from, to, uniqueVisitors }) => ({ month, from, to, uniqueVisitors, capturedAt })));
}

export async function saveVisitorMonths(db: D1Database, months: VisitorMonth[], now: Date) {
  if (!months.length) return;
  await db.prepare(UPSERT_VISITOR_MONTHS).bind(encodeVisitorMonths(months, now)).run();
}

export async function readTrafficMonths(db: D1Database, now = new Date()) {
  const windows = monthWindows(now);
  const byMonth = new Map<string, VisitorMonth>();
  try {
    const { results } = await db.prepare(
      'SELECT month, period_start AS "from", period_end AS "to", unique_visitors AS uniqueVisitors FROM public_monthly_visitors WHERE month BETWEEN ? AND ?',
    ).bind(windows[0].month, windows[5].month).all<VisitorMonth>();
    for (const row of results) byMonth.set(row.month, row);
  } catch {
    // The daily stats page still renders if the monthly table cannot be read.
  }
  return windows.map(window => {
    const row = byMonth.get(window.month);
    const valid = row && row.from >= window.from && row.from < row.to && row.to <= window.to
      && Number.isSafeInteger(row.uniqueVisitors) && row.uniqueVisitors >= 0;
    return {
      month: window.month,
      current: window.current,
      partial: window.current || Boolean(valid && (row.from !== window.from || row.to !== window.to)),
      uniqueVisitors: valid ? row.uniqueVisitors : null,
      from: valid ? row.from : null,
      through: valid ? utcDate(Date.parse(row.to) - DAY_MS) : null,
    };
  });
}
