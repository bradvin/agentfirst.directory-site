import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { monthWindows, readTrafficMonths, saveVisitorMonths } from '../src/lib/stats-monthly.ts';
import { collectPublicationStats, STATS_QUERY } from '../src/lib/stats-collector.ts';
import { edgeRaw, edgeRow, fakeSourceEnv, sourceResponse, aggregateResponse } from './fixtures/edge-stats.mjs';

const registry = readFileSync(new URL('../migrations/0008_public_monthly_visitors.sql', import.meta.url), 'utf8');
const now = new Date('2024-03-16T03:15:00Z');
const month = (from, to, uniqueVisitors) => ({ month: from.slice(0, 7), from, to, uniqueVisitors });

test('rolling UTC windows span six months, including leap day and the last full UTC day', () => {
  const windows = monthWindows(now);
  assert.deepEqual(windows.map(({ month }) => month), ['2023-10', '2023-11', '2023-12', '2024-01', '2024-02', '2024-03']);
  assert.deepEqual(windows[4], { month: '2024-02', from: '2024-02-01', to: '2024-03-01', current: false });
  assert.deepEqual(windows[5], { month: '2024-03', from: '2024-03-01', to: '2024-03-16', current: true });
  const january = monthWindows(new Date('2027-01-01T00:00:00Z'));
  assert.equal(january[0].month, '2026-08');
  assert.equal(january[5].from, january[5].to);
});

test('read and update preserve the widest range, distinguish zero, and leave missing months empty', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(registry);
  const db = {
    prepare: sql => ({ bind: (...params) => ({
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => sqlite.prepare(sql).run(...params),
    }) }),
  };
  try {
    await saveVisitorMonths(db, [
      month('2023-11-01', '2023-12-01', 0),
      month('2024-02-01', '2024-03-01', 8100),
      month('2024-03-01', '2024-03-10', 2200),
    ], now);
    await saveVisitorMonths(db, [
      month('2024-02-05', '2024-03-01', 7000),
      month('2024-03-01', '2024-03-16', 3900),
    ], new Date(now.getTime() + 1000));
    await saveVisitorMonths(db, [month('2024-03-01', '2024-03-16', 3800)], new Date(now.getTime() - 1000));
    const displayed = await readTrafficMonths(db, now);
    assert.deepEqual(displayed.map(({ uniqueVisitors }) => uniqueVisitors), [null, 0, null, null, 8100, 3900]);
    assert.deepEqual(displayed[4], {
      month: '2024-02', uniqueVisitors: 8100, from: '2024-02-01', through: '2024-02-29', current: false, partial: false,
    });
    assert.equal(displayed[5].partial, true);
  } finally {
    sqlite.close();
  }
});

async function collect({ duration, retention, failMonth } = {}) {
  const stats = edgeRaw([edgeRow('2024-03-04', 42, 5)], 42, 9);
  const monthlyQueries = [];
  let calls = 0;
  const result = await collectPublicationStats(fakeSourceEnv, now, async (_url, init) => {
    if (++calls <= 3) {
      const body = sourceResponse(calls, stats);
      if (calls === 1) {
        const settings = body.data.viewer.zones[0].settings.httpRequests1dGroups;
        if (duration) settings.maxDuration = duration * 86400;
        if (retention) settings.notOlderThan = retention * 86400;
      }
      return Response.json(body);
    }
    const { query, variables } = JSON.parse(init.body);
    assert.equal(query, STATS_QUERY);
    const { from, to } = variables;
    monthlyQueries.push({ from, to });
    if (from.startsWith(failMonth)) return Response.json({ errors: [{}] });
    return Response.json(aggregateResponse(edgeRaw([], 100, Number(from.slice(5, 7)) * 1000)));
  });
  return { ...result, monthlyQueries };
}

test('publication queries one whole-range visitor estimate per month and keeps successful historical months', async () => {
  const { snapshot, months, monthlyQueries } = await collect({ failMonth: '2023-10' });
  assert.equal(snapshot.totals.uniqueVisitors, 9);
  assert.equal(monthlyQueries.length, 6);
  assert.equal(months.length, 5);
  assert.deepEqual(months.at(-1), month('2024-03-01', '2024-03-16', 3000));
});

test('retention and query-duration limits clip one interval per month without summing visitor estimates', async () => {
  const limitedRetention = await collect({ retention: 31 });
  assert.deepEqual(limitedRetention.monthlyQueries, [
    { from: '2024-02-15', to: '2024-03-01' },
    { from: '2024-03-01', to: '2024-03-16' },
  ]);
  const limitedDuration = await collect({ duration: 30 });
  assert.deepEqual(limitedDuration.monthlyQueries[0], { from: '2023-10-01', to: '2023-10-31' });
});
