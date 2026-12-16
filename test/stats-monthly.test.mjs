import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTrafficMonths } from '../src/lib/stats-monthly.ts';

test('six UTC months include leap days, retain reported zeros, and separate missing and partial coverage', async () => {
  const now = new Date('2024-03-02T00:05:00Z');
  const archive = [
    { date: '2023-09-30', requests: 1000 },
    { date: '2023-10-01', requests: 0 },
    { date: '2024-02-27', requests: 14 },
    { date: '2024-02-28', requests: 7 },
    { date: '2024-02-29', requests: 1 },
    { date: '2024-03-02', requests: 1000 },
  ];
  const db = {
    prepare: () => ({
      bind: (from, to) => ({
        all: async () => ({ results: archive.filter(({ date }) => date >= from && date < to) }),
      }),
    }),
  };
  const months = await readTrafficMonths(db, [
    { date: '2024-02-27', requests: null },
    { date: '2024-02-29', requests: 9 },
    { date: '2024-03-01', requests: 12 },
  ], now);
  assert.deepEqual(months.map(({ month, requests, reportedDays, elapsedDays }) => [month, requests, reportedDays, elapsedDays]), [
    ['2023-10', 0, 1, 31],
    ['2023-11', null, 0, 30],
    ['2023-12', null, 0, 31],
    ['2024-01', null, 0, 31],
    ['2024-02', 30, 3, 29],
    ['2024-03', 12, 1, 1],
  ]);
  assert.equal(months.filter(month => month.current).length, 1);
  assert.equal(months.at(-1).current, true);
});

test('available snapshot days still display before the history migration or the first backfill', async () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const db = { prepare() { throw new Error('unavailable'); } };
  const months = await readTrafficMonths(db, [{ date: '2026-12-31', requests: 18 }], now);
  assert.equal(months[0].month, '2026-08');
  assert.equal(months[4].requests, 18);
  assert.deepEqual(months[5], { month: '2027-01', requests: null, reportedDays: 0, elapsedDays: 0, current: true });
});
