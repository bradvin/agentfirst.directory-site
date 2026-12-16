// Exercise the actual built Worker scheduled handler in workerd with fake upstream only.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';
import { fakeSourceEnv, edgeRaw, edgeRow, sourceResponse } from '../test/fixtures/edge-stats.mjs';
import { completePeriod, projectCloudflare } from '../src/lib/public-stats.ts';
const now = new Date();
const period = completePeriod(now);
const raw = edgeRaw([edgeRow(period.end)]);
const priorMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1)).toISOString().slice(0, 10);
let calls = 0;
let fail = false;
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
  name: 'edge-stats-local-test',
  modules: ['entry.mjs', ...readdirSync('dist/server', { recursive: true }).filter(p => p !== 'entry.mjs' && /\.(mjs|js)$/.test(p))].map(p => ({ type: 'ESModule', path: resolve('dist/server', p), contents: readFileSync(resolve('dist/server', p), 'utf8') })),
  modulesRoot: resolve('dist/server'),
  compatibilityDate: '2026-03-17', compatibilityFlags: ['nodejs_compat'],
  bindings: fakeSourceEnv, d1Databases: ['DB'],
  assets: { directory: resolve('dist/client'), binding: 'ASSETS' },
  outboundService: async request => {
    calls++;
    assert.equal(request.url, 'https://api.cloudflare.com/client/v4/graphql');
    assert.equal(request.headers.get('Authorization'), `Bearer ${fakeSourceEnv.STATS_CF_API_TOKEN}`);
    const body = await request.json();
    assert.equal(body.variables.zoneTag, fakeSourceEnv.STATS_CF_ZONE_ID);
    if (fail) return Response.json({ errors: [{ message: 'PRIVATE upstream failure' }] });
    if (body.query.includes('EdgeRequestHistory')) {
      assert.equal(body.variables.to, period.start);
      assert.ok(body.variables.from <= priorMonth);
      assert.match(body.query, /dimensions \{ date \} sum \{ requests \}/);
      return Response.json({ data: { viewer: { zones: [{ daily: [
        { dimensions: { date: priorMonth }, sum: { requests: 314159 } },
      ] }] } } });
    }
    return Response.json(sourceResponse(calls, raw));
  },
}], log: new Log(LogLevel.ERROR) }));
try {
  const bindings = await mf.getBindings('edge-stats-local-test');
  for (const [key, value] of Object.entries(fakeSourceEnv)) assert.equal(bindings[key], value);
  const db = await mf.getD1Database('DB');
  for (const migration of ['0006_public_stats.sql', '0007_public_request_history.sql']) {
    await db.exec(readFileSync('migrations/' + migration, 'utf8').split('\n').filter(line => !line.trim().startsWith('--')).join(' '));
  }
  const worker = await mf.getWorker();
  await worker.scheduled({ scheduledTime: now.getTime(), cron: '15 3 * * *' });
  assert.equal(calls, 4);
  const history = await db.prepare('SELECT date, requests FROM public_request_history ORDER BY date').all();
  assert.deepEqual(history.results, [{ date: priorMonth, requests: 314159 }, { date: period.end, requests: 42 }]);
  const html = await (await worker.fetch('http://localhost/stats')).text();
  assert.ok(html.indexOf('id="monthly-heading"') < html.indexOf('id="daily-heading"'));
  assert.match(html, /314,159/);
  const stored = JSON.parse((await db.prepare('SELECT snapshot FROM public_stats WHERE id=1').first()).snapshot);
  assert.deepEqual(stored.totals, projectCloudflare(raw, completePeriod(now), now).totals);
  assert.equal(stored.schemaVersion, '2'); assert.equal(stored.status, 'fresh');
  const json = await worker.fetch('http://localhost/stats.json', { redirect: 'manual' });
  assert.equal(json.status, 200); assert.equal(json.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(await json.json(), stored);
  fail = true;
  await worker.scheduled({ scheduledTime: now.getTime(), cron: '15 3 * * *' });
  const stale = await (await worker.fetch('http://localhost/stats.json', { redirect: 'manual' })).json();
  assert.equal(stale.status, 'stale'); assert.deepEqual(stale.totals, stored.totals);
  assert.equal(stale.refreshedAt, stored.refreshedAt);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM public_stats').first()).n, 1);
  assert.deepEqual((await db.prepare('SELECT date, requests FROM public_request_history ORDER BY date').all()).results, history.results);
  assert.doesNotMatch(JSON.stringify(stale), /PRIVATE|FAKE|accountTag|zoneTag|token/);
  console.log('PASS: actual built workerd scheduled refresh populates the daily snapshot and monthly request history. Failed refresh preserves both.');
} finally { await mf.dispose(); }
