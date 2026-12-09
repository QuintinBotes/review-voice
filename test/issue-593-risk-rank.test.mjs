/**
 * Queue risk ranking of #593 part c (docs/adr/0038 amendment): with
 * `queue.rank`, what a pass would review is ordered by a deterministic risk
 * score from the pull request's file list and patches, each entry printed with
 * the score's parts, the mode a review would plan and the lenses it would
 * select, read through GitHub only, with no model call. Without the block the
 * queue stays oldest first (test/queue.test.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { DEFAULT_RISK_WEIGHTS, defaultQueueConfig } from '../plugins/review-voice/src/queue/config.ts';
import { buildQueue } from '../plugins/review-voice/src/queue/queue.ts';
import { queueCommand, renderQueue } from '../plugins/review-voice/src/queue/command.ts';
import { riskScore } from '../plugins/review-voice/src/queue/rank.ts';

const ME = 'your-github-login';
const NOW = new Date('2026-10-25T12:00:00Z');
const sha = (c) => c.repeat(40);
const daysAgo = (days) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
delete process.env.REVIEW_VOICE_CONFIG;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const item = (repository, number) => ({ number, repository_url: `https://api.github.com/repos/${repository}`, pull_request: {} });
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const AUTHZ_LENS = [
  '---',
  'id: authz-checks',
  'version: 1',
  'owners: [acme/security]',
  'category: authorization',
  'triggers:',
  "  paths: ['src/auth/**']",
  '---',
  'Does every entry point still check who is calling?',
  '',
].join('\n');

/** A fake GitHub: `pulls` and `files` keyed `owner/repo#n`, `lenses` keyed `owner/repo` to { name: text } at the base branch. */
function fakeGitHub({ pulls = {}, files = {}, lenses = {} } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    calls.push(`${method} ${parsed.pathname}${parsed.search}`);
    if (parsed.pathname === '/user') return json({ login: ME });
    if (parsed.pathname === '/search/issues') {
      const items = Object.keys(pulls).map((key) => item(key.split('#')[0], Number(key.split('#')[1])));
      return json({ total_count: items.length, incomplete_results: false, items });
    }
    const dir = /^\/repos\/([^/]+\/[^/]+)\/contents\/\.review-voice\/lenses$/.exec(parsed.pathname);
    if (dir) {
      const held = lenses[dir[1]];
      if (held === undefined) return new Response('not found', { status: 404 });
      return json(Object.keys(held).map((name) => ({ name, path: `.review-voice/lenses/${name}`, type: 'file', size: held[name].length })));
    }
    const file = /^\/repos\/([^/]+\/[^/]+)\/contents\/\.review-voice\/lenses\/(.+)$/.exec(parsed.pathname);
    if (file) {
      const text = lenses[file[1]]?.[decodeURIComponent(file[2])];
      return text === undefined ? new Response('not found', { status: 404 }) : json({ type: 'file', encoding: 'base64', content: b64(text) });
    }
    const filesMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files$/.exec(parsed.pathname);
    if (filesMatch) return json(files[`${filesMatch[1]}#${filesMatch[2]}`] ?? []);
    if (parsed.pathname.endsWith('/reviews')) return json([]);
    const pullMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(parsed.pathname);
    if (pullMatch) {
      const found = pulls[`${pullMatch[1]}#${pullMatch[2]}`];
      return found === undefined ? new Response('not found', { status: 404 }) : json(found);
    }
    if (parsed.pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

const pull = (created, labels = []) => ({
  state: 'open',
  draft: false,
  created_at: created,
  head: { sha: sha('a') },
  base: { sha: sha('b'), ref: 'main' },
  user: { login: 'alice', type: 'User' },
  assignees: [],
  labels: labels.map((name) => ({ name })),
});

const added = (count) => Array.from({ length: count }, (_, i) => `+export const v${i} = ${i};`).join('\n');
const SMALL = [{ filename: 'src/util/format.ts', status: 'modified', additions: 10, deletions: 0, patch: `@@ -1,1 +1,11 @@\n export {};\n${added(10)}` }];
const RISKY = [
  {
    filename: 'src/auth/session.ts',
    status: 'modified',
    additions: 180,
    deletions: 2,
    patch: [
      '@@ -1,6 +1,184 @@',
      ' export function check(user) {',
      "-  if (!user) throw new Error('no user');",
      '-  if (!user.admin) return false;',
      '+  if (user.locked) return false;',
      '   return true;',
      ' }',
      added(180),
    ].join('\n'),
  },
];
const TESTS_ONLY = [{ filename: 'test/format.test.ts', status: 'modified', additions: 40, deletions: 0, patch: `@@ -1,1 +1,41 @@\n export {};\n${added(40)}` }];

const FIXTURE = {
  pulls: {
    'acme/api#1': pull(daysAgo(2)),
    'acme/api#2': pull(daysAgo(1)),
    'acme/api#3': pull(daysAgo(1)),
    'acme/web#4': pull(daysAgo(5)),
    'acme/api#9': pull(daysAgo(5)),
  },
  files: { 'acme/api#1': SMALL, 'acme/api#2': RISKY, 'acme/api#3': TESTS_ONLY, 'acme/web#4': SMALL, 'acme/api#9': SMALL },
  lenses: { 'acme/api': { 'authz-checks.md': AUTHZ_LENS } },
};

const client = (impl) => new GitHubClient({ allowlist: ['acme/*'], allowGlobs: true, token: 't', fetchImpl: impl, sleep: async () => {} });
const config = (rank = { weights: { ...DEFAULT_RISK_WEIGHTS } }) => ({ ...defaultQueueConfig(), sources: ['requested'], ...(rank === null ? {} : { rank }) });

async function withDb(body) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-593-rank-'));
  const db = openDatabase(join(dir, 'review-voice.db'));
  try {
    return await body(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const order = (result) => result.entries.map((entry) => `${entry.repository}#${entry.pull}`);

test('ranked, the riskiest pull request comes first; equal scores fall to repository and number', async () => {
  const impl = fakeGitHub(FIXTURE);
  await withDb(async (db) => {
    const result = await buildQueue({ client: client(impl), db, config: config(), me: ME, now: NOW });
    assert.deepEqual(order(result), ['acme/api#2', 'acme/api#9', 'acme/web#4', 'acme/api#1', 'acme/api#3']);
    const byKey = Object.fromEntries(result.entries.map((entry) => [`${entry.repository}#${entry.pull}`, entry.risk]));
    assert.equal(byKey['acme/api#9'].score, byKey['acme/web#4'].score, 'the tie the order breaks by repository');
    const risky = byKey['acme/api#2'];
    assert.deepEqual(
      risky.parts.map((part) => [part.figure, part.value]),
      [['lines', 182], ['decision_points', 1], ['sensitive_paths', 1], ['removed_controls', 1], ['age_days', 1]],
    );
    assert.equal(risky.score, Math.round(risky.parts.reduce((sum, part) => sum + part.points, 0) * 100) / 100, 'the parts add up to the score');
  });
});

test('each ranked entry carries the mode a review would plan and the lenses it would select', async () => {
  const impl = fakeGitHub(FIXTURE);
  await withDb(async (db) => {
    const result = await buildQueue({ client: client(impl), db, config: config(), me: ME, now: NOW });
    const byKey = Object.fromEntries(result.entries.map((entry) => [`${entry.repository}#${entry.pull}`, entry.risk]));
    assert.equal(byKey['acme/api#2'].mode, 'thorough');
    assert.deepEqual(byKey['acme/api#2'].lenses, ['authz-checks']);
    assert.equal(byKey['acme/api#1'].mode, 'standard');
    assert.deepEqual(byKey['acme/api#1'].lenses, []);
    assert.equal(byKey['acme/api#3'].mode, 'fast');
    // The lens directory is read once per repository and base branch, not once per entry.
    assert.equal(impl.calls.filter((call) => call.startsWith('GET /repos/acme/api/contents/.review-voice/lenses?')).length, 1);
  });
});

test('ranking reads GitHub only and calls no agent: every request is a GET to the API', async () => {
  const impl = fakeGitHub(FIXTURE);
  await withDb(async (db) => {
    await buildQueue({ client: client(impl), db, config: config(), me: ME, now: NOW });
  });
  assert.ok(impl.calls.length > 0);
  assert.deepEqual(impl.calls.filter((call) => !call.startsWith('GET ')), []);
  // One file-list read per entry it ranks, and nothing a model would need.
  assert.equal(impl.calls.filter((call) => /\/pulls\/\d+\/files\?/.test(call)).length, 5);
});

test('queue prints each ranked entry with its score, mode and lenses, and the parts on the next line', async () => {
  const impl = fakeGitHub(FIXTURE);
  await withDb(async (db) => {
    const out = [];
    const err = [];
    const deps = {
      config: { allowlist: ['acme/*'], queue: config(), warnings: [] },
      client: () => client(impl),
      openDb: () => ({ prepare: (...args) => db.prepare(...args), close: () => {} }),
      now: NOW,
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    };
    assert.equal(await queueCommand([], deps), 0, err.join('\n'));
    const lines = out.join('\n').split('\n');
    assert.match(lines[0], /^REVIEW acme\/api#2 aaaaaaa @alice \[requested\] risk 0\.\d\d thorough lenses: authz-checks$/);
    assert.match(lines[1], /^ {2}182 production lines \+0\.\d\d, 1 decision points \+0\.\d\d, 1 sensitive paths \+0\.\d\d, 1 removed controls \+0\.\d\d, 1 days old \+0\.\d\d$/);
    assert.match(out.join('\n'), /^REVIEW acme\/api#3 .* risk 0\.\d\d fast lenses: none$/m);
  });
});

test('queue.rank.weights override the defaults: weighing only age puts the oldest first', async () => {
  const impl = fakeGitHub(FIXTURE);
  await withDb(async (db) => {
    const weights = { lines: 0, decision_points: 0, sensitive_paths: 0, removed_controls: 0, age_days: 1 };
    const result = await buildQueue({ client: client(impl), db, config: config({ weights }), me: ME, now: NOW });
    assert.deepEqual(order(result), ['acme/api#9', 'acme/web#4', 'acme/api#1', 'acme/api#2', 'acme/api#3']);
    assert.match(renderQueue(result), /1 days old \+0\.07/);
  });
});

test('without queue.rank the queue is oldest first and reads no file list', async () => {
  const impl = fakeGitHub(FIXTURE);
  await withDb(async (db) => {
    const result = await buildQueue({ client: client(impl), db, config: config(null), me: ME, now: NOW });
    assert.deepEqual(order(result), ['acme/api#9', 'acme/web#4', 'acme/api#1', 'acme/api#2', 'acme/api#3']);
    assert.ok(result.entries.every((entry) => entry.risk === undefined));
    assert.ok(!impl.calls.some((call) => call.includes('/files')));
  });
});

test('a file list that cannot be read ranks above every scored entry and says so; ties fall to repository and number', async () => {
  const impl = fakeGitHub(FIXTURE);
  const unread = ['/repos/acme/api/pulls/3/files', '/repos/acme/api/pulls/1/files'];
  const failing = async (url, init) => (unread.includes(new URL(String(url)).pathname) ? new Response('boom', { status: 500 }) : impl(url, init));
  await withDb(async (db) => {
    const result = await buildQueue({ client: client(failing), db, config: config(), me: ME, now: NOW });
    // Its risk is unknown, so it fails toward review: before the risky #2.
    assert.deepEqual(result.entries.slice(0, 3).map((entry) => `${entry.repository}#${entry.pull}`), ['acme/api#1', 'acme/api#3', 'acme/api#2']);
    for (const entry of result.entries.slice(0, 2)) {
      assert.equal(entry.risk.note, 'files not read');
      assert.equal(entry.risk.mode, null);
      assert.deepEqual(entry.risk.parts.map((part) => part.figure), ['age_days']);
    }
    assert.ok(result.entries[0].risk.score < result.entries[2].risk.score, 'ranked first by the read failure, not by its score');
  });
});

test('a figure that is missing does not keep its weight in the total', () => {
  assert.deepEqual(riskScore({ age_days: 14 }, DEFAULT_RISK_WEIGHTS, 40), { score: 1, parts: [{ figure: 'age_days', value: 14, points: 1 }] });
  const all = riskScore({ lines: 150, decision_points: 0, sensitive_paths: 0, removed_controls: 0 }, DEFAULT_RISK_WEIGHTS, 40);
  assert.equal(all.score, 0.17, 'lines weigh 1 of the 6 the four present figures weigh');
});

function withRepo(text, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-593-rank-config-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(join(dir, '.review-voice', 'config.yaml'), text);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('queue.rank is read with default weights, a valid override is kept, and invalid weights warn and are ignored', () => {
  withRepo('queue:\n  rank: {}\n', (dir) => {
    const { queue, warnings } = loadConfig(dir);
    assert.deepEqual(queue.rank, { weights: DEFAULT_RISK_WEIGHTS });
    assert.deepEqual(warnings, []);
  });
  withRepo('queue:\n  rank:\n    weights: { removed_controls: 5 }\n', (dir) => {
    assert.equal(loadConfig(dir).queue.rank.weights.removed_controls, 5);
  });
  withRepo('queue:\n  rank:\n    weights: { lines: -1, age_days: fast, reach: 3 }\n', (dir) => {
    const { queue, warnings } = loadConfig(dir);
    assert.deepEqual(queue.rank.weights, DEFAULT_RISK_WEIGHTS);
    assert.ok(warnings.includes('queue.rank.weights.lines must be a number of zero or more; using 1.'), warnings.join('\n'));
    assert.ok(warnings.includes('queue.rank.weights.age_days must be a number of zero or more; using 0.5.'), warnings.join('\n'));
    assert.ok(warnings.includes('queue.rank.weights.reach is not a setting Review Voice reads; ignoring it.'), warnings.join('\n'));
  });
  withRepo('queue:\n  rank:\n    weights: { lines: 0, decision_points: 0, sensitive_paths: 0, removed_controls: 0, age_days: 0 }\n', (dir) => {
    const { queue, warnings } = loadConfig(dir);
    assert.deepEqual(queue.rank.weights, DEFAULT_RISK_WEIGHTS);
    assert.ok(warnings.includes('queue.rank.weights are all zero; using the default weights.'));
  });
  withRepo('queue:\n  rank: true\n', (dir) => {
    const { queue, warnings } = loadConfig(dir);
    assert.equal(queue.rank, undefined);
    assert.ok(warnings.includes('queue.rank must be a mapping; ignoring it, so the queue stays oldest first.'));
  });
});
