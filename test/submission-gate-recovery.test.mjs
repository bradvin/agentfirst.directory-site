// Site-only recovery coverage. Git topology is real; every PR/review/API is synthetic.
// These fixtures confer no approval on PR47 or on any real recovery candidate.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPublication } from '../scripts/submission-gate.mjs';

const repository = 'bradvin/agentfirst.directory-site';

test('one-time site recovery pins only the audited PR47 merge, not a moving main', async () => {
  const config = JSON.parse(await readFile(new URL('../.github/submission-gate.json', import.meta.url), 'utf8'));
  assert.deepEqual(config, { repository, baseline: '72bdf6c014918b384d42caa3d67ba9a850ab1ac3' });
});

test('recovery excludes only the audited merge; every later commit still requires reviewed squash provenance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentfirst-recovery-test-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid', GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[key];
  const git = (args, input) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  try {
    git(['init', '-b', 'main']);
    const tree = git(['mktree']).trim();
    const commit = (message, parents = [], contentTree = tree) => git(['commit-tree', contentTree, ...parents.flatMap(parent => ['-p', parent]), '-m', message]).trim();
    const oldBaseline = commit('synthetic original baseline');
    const reviewedHead = commit('synthetic PR47 head', [oldBaseline]);
    const auditedMerge = commit('synthetic two-parent PR47 merge', [oldBaseline, reviewedHead]);
    const recovery = commit('synthetic future recovery squash', [auditedMerge]);
    const head = commit('synthetic reviewed recovery branch head', [auditedMerge]);
    const differentTree = git(['mktree'], `160000 commit ${oldBaseline}\tsynthetic\n`).trim();
    assert.notEqual(differentTree, tree);
    const associated = { number: 999, state: 'closed', merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: recovery, user: { login: 'synthetic-contributor' }, head: { sha: head }, base: { ref: 'main', repo: { full_name: repository } }, changed_files: 1 };
    const approved = { id: 1, state: 'APPROVED', commit_id: head, user: { login: 'bradvin', type: 'User' }, body: 'Synthetic non-listing code review only' };
    function fixture(sha = recovery, baseline = auditedMerge) {
      git(['update-ref', 'refs/heads/main', sha]);
      const calls = [];
      const responses = {
        [`repos/${repository}/git/ref/heads/main`]: { object: { sha } },
        [`repos/${repository}/commits/${recovery}/pulls?per_page=100&page=1`]: [associated],
        [`repos/${repository}/pulls/999`]: structuredClone(associated),
        [`repos/${repository}/pulls/999/files?per_page=100&page=1`]: [{ filename: '.github/submission-gate.json' }],
        [`repos/${repository}/pulls/999/reviews?per_page=100&page=1`]: [structuredClone(approved)],
        [`repos/${repository}/git/commits/${head}`]: { tree: { sha: tree } },
      };
      const api = async (path, body) => {
        calls.push(path);
        assert.equal(body, undefined, 'Publication remains read-only');
        if (!(path in responses)) throw new Error(`Unexpected synthetic API ${path}`);
        return responses[path];
      };
      return { input: { api, repository, ref: 'refs/heads/main', sha, baseline, git }, responses, calls };
    }
    await t.test('old baseline reproduces non-squash refusal before PR review lookup', async () => {
      const f = fixture(auditedMerge, oldBaseline);
      await assert.rejects(checkPublication(f.input), /Only reviewed squash commits may publish/);
      assert.equal(f.calls.length, 1);
    });
    await t.test('new baseline alone is not a publishable empty-history exemption', async () => {
      await assert.rejects(checkPublication(fixture(auditedMerge).input), /Missing or excessive post-baseline history/);
    });
    await t.test('future reviewed recovery squash is audited, not skipped', async () => {
      const f = fixture();
      assert.deepEqual(await checkPublication(f.input), { approved: true, commits: 1 });
      assert.ok(f.calls.includes(`repos/${repository}/pulls/999/reviews?per_page=100&page=1`));
      assert.ok(!f.calls.some(path => path.includes(`/commits/${auditedMerge}/`)));
    });
    for (const [name, mutate, reason] of [
      ['missing native approval', f => { f.responses[`repos/${repository}/pulls/999/reviews?per_page=100&page=1`] = []; }, /trusted APPROVED review/],
      ['stale-head approval', f => { f.responses[`repos/${repository}/pulls/999/reviews?per_page=100&page=1`][0].commit_id = reviewedHead; }, /trusted APPROVED review/],
      ['untrusted approval', f => { f.responses[`repos/${repository}/pulls/999/reviews?per_page=100&page=1`][0].user.login = 'synthetic-bot'; }, /trusted APPROVED review/],
      ['wrong approved tree', f => { f.responses[`repos/${repository}/git/commits/${head}`].tree.sha = differentTree; }, /Approved head tree differs/],
      ['direct recovery commit', f => { f.responses[`repos/${repository}/commits/${recovery}/pulls?per_page=100&page=1`] = []; }, /provenance/],
    ]) {
      await t.test(name, async () => {
        const f = fixture(); mutate(f);
        await assert.rejects(checkPublication(f.input), reason);
      });
    }
    await t.test('later two-parent merge is still refused', async () => {
      const side = commit('synthetic later branch', [auditedMerge]);
      const merge = commit('synthetic later merge', [recovery, side]);
      await assert.rejects(checkPublication(fixture(merge).input), /Only reviewed squash commits may publish/);
    });
    await t.test('later direct commit is still refused', async () => {
      const direct = commit('synthetic later direct commit', [recovery]);
      const f = fixture(direct);
      f.responses[`repos/${repository}/commits/${direct}/pulls?per_page=100&page=1`] = [];
      await assert.rejects(checkPublication(f.input), /provenance/);
    });
    await t.test('approved later squash cannot launder an unapproved post-baseline commit', async () => {
      const early = commit('synthetic unapproved commit', [auditedMerge]);
      const later = commit('synthetic approved later squash', [early]);
      const f = fixture(later);
      f.responses[`repos/${repository}/commits/${early}/pulls?per_page=100&page=1`] = [];
      f.responses[`repos/${repository}/commits/${later}/pulls?per_page=100&page=1`] = [{ ...associated, merge_commit_sha: later }];
      f.responses[`repos/${repository}/pulls/999`].merge_commit_sha = later;
      await assert.rejects(checkPublication(f.input), /provenance/);
      assert.ok(!f.calls.some(path => path.includes(`/commits/${later}/pulls`)));
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
