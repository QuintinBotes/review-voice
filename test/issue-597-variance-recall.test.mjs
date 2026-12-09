/**
 * Issue 597: run-to-run variance and recall (docs/adr/0047). A driver run is
 * keyed on its inputs, and the same inputs return the recorded result with a
 * `cached` note unless --fresh; `evaluate` always runs fresh. Thorough runs
 * the diff lane review.samples times and verifies the union, each candidate
 * with sample_agreement. A lens precheck with promote: true raises a
 * `source: precheck` candidate that still goes through verification.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';
import { resultCacheKey, runReview } from '../plugins/review-voice/src/review/driver.ts';
import { mergeSamples, precheckCandidates } from '../plugins/review-voice/src/review/sampling.ts';
import { resolvePlan } from '../plugins/review-voice/src/review/plan.ts';
import { parseLens } from '../plugins/review-voice/src/lenses/lenses.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { runRecall } from '../plugins/review-voice/src/evaluate/recall.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { approvePolicy, proposePolicy } from '../plugins/review-voice/src/policy/versions.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = 'acme/api';
const PR = 12;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
delete process.env.REVIEW_VOICE_CONFIG;

const APP_BASE = ['export function total(items) {', '  let sum = 0;', '  for (const item of items) sum += item.price;', '  return sum;', '}', ''].join('\n');
const APP_HEAD = ['export function total(items) {', '  let sum = 0;', '  for (const item of items) sum += item.price * item.qty;', '  return sum;', '}', ''].join('\n');

const scratch = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A clone whose base holds `base` and whose `feature` branch adds `change`; checked out on feature, which a branch review reads. */
function repository(t, change = { 'src/app.ts': APP_HEAD }, base = {}) {
  const dir = scratch(t, 'rv-597-repo-');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  write({ 'src/app.ts': APP_BASE, ...base });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  write(change);
  git('add', '-A');
  git('commit', '-q', '-m', 'head');
  const head = git('rev-parse', 'HEAD');
  const files = Object.keys(change).map((path) => {
    const patch = git('diff', baseSha, head, '--', path);
    const body = patch.slice(patch.indexOf('@@'));
    const additions = body.split('\n').filter((line) => line.startsWith('+')).length;
    const deletions = body.split('\n').filter((line) => line.startsWith('-')).length;
    return { filename: path, status: 'modified', additions, deletions, changes: additions + deletions, patch: body };
  });
  return { dir, base: baseSha, head, files, git, write };
}

function fakeGitHub(repo) {
  return async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    if (method === 'POST' && parsed.pathname === '/graphql') {
      return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
    }
    if (method === 'POST') return json({ id: 9, html_url: 'https://github.com/x', state: 'COMMENTED' });
    if (parsed.pathname === `/repos/${REPO}/pulls/${PR}`) {
      return json({ number: PR, title: 'Count quantities', body: '', user: { login: 'an-author' }, head: { sha: repo.head, ref: 'feature' }, base: { sha: repo.base, ref: 'main' }, changed_files: 1, commits: 1, additions: 1, deletions: 1 });
    }
    if (parsed.pathname === `/repos/${REPO}/pulls/${PR}/files`) return json(repo.files);
    if (parsed.pathname === '/user') return json({ login: 'your-github-login' });
    if (parsed.pathname.endsWith('/check-runs')) return json({ total_count: 1, check_runs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2026-10-01T10:00:00Z' }] });
    if (parsed.pathname.endsWith('/status')) return json({ state: 'success', total_count: 0, statuses: [] });
    if (/\/(comments|reviews|events)$/.test(parsed.pathname)) return json([]);
    return new Response('not found', { status: 404 });
  };
}

/** Canned agent outputs, `{ agent: [answer1, answer2] }`, in the fake backend's layout. */
function fakes(t, outputs = {}) {
  const dir = scratch(t, 'rv-597-fakes-');
  for (const [agent, answers] of Object.entries(outputs)) {
    answers.forEach((answer, index) => writeFileSync(join(dir, `${agent}.${index + 1}.json`), JSON.stringify({ output: answer })));
  }
  return dir;
}

const callsOf = (fakeDir, agent) => {
  const calls = join(fakeDir, '.calls');
  return existsSync(calls) ? readdirSync(calls).filter((name) => name.startsWith(`${agent}.`) && name.endsWith('.prompt.txt')).length : 0;
};

/** The driver in the clone, on a given store; `options` beat a pull request review of PR 12. */
async function drive(repo, fakeDir, data, options = {}) {
  const github = fakeGitHub(repo);
  const saved = { cwd: process.cwd(), env: { ...process.env } };
  process.chdir(repo.dir);
  Object.assign(process.env, { REVIEW_VOICE_DATA_DIR: data, REVIEW_VOICE_FAKE_AGENTS: fakeDir, GITHUB_TOKEN: 't' });
  try {
    return await runReview(
      { repository: REPO, pullNumber: PR, post: false, out: null, since: null, full: false, ...options },
      {
        command: (argv, stdin) => runInProcess(argv, { stdin, fetchImpl: github }),
        client: new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: github, sleep: async () => {} }),
      },
    );
  } finally {
    process.chdir(saved.cwd);
    for (const key of ['REVIEW_VOICE_DATA_DIR', 'REVIEW_VOICE_FAKE_AGENTS', 'GITHUB_TOKEN']) {
      if (saved.env[key] === undefined) delete process.env[key];
      else process.env[key] = saved.env[key];
    }
  }
}

const BRANCH = { pullNumber: null, base: 'main' };
const CLEAN = { 'diff-analyst': [{ candidates: [] }] };
const ok = (report) => assert.equal(report.exitCode, 0, `${report.error} ${JSON.stringify(report.notes)}`);
const cachedNote = (report) => report.notes.find((note) => note.startsWith('cached:'));

function rows(data) {
  const db = openDatabase(join(data, 'review-voice.db'));
  try {
    return db.prepare("SELECT review_run_id AS id, json_extract(provenance_json, '$.cacheKey') AS key FROM review_runs ORDER BY rowid").all();
  } finally {
    db.close();
  }
}

const CANDIDATE = {
  candidate_id: 'cand_001',
  path: 'src/app.ts',
  line: 3,
  category: 'correctness',
  severity: 'minor',
  claim: 'The total now multiplies by qty, which is undefined for items created before qty existed.',
  failure_mode: 'Old cart items produce NaN totals.',
  evidence: ['src/app.ts:3 multiplies by item.qty without a default.'],
  technical_confidence: 0.9,
};
const verdict = (id, verified) => ({ candidate_id: id, verified, evidence_quality: verified ? 'high' : 'low', technical_confidence: verified ? 0.95 : 0.2, reason: verified ? 'qty is optional in the item type.' : 'not borne out at the head.' });
const FINDING_RUN = {
  'diff-analyst': [{ candidates: [CANDIDATE] }],
  'evidence-verifier': [{ verifications: [verdict('cand_001', true)] }],
  challenger: [{ verdicts: [{ candidate_id: 'cand_001', verdict: 'confirmed', line_ok: true, decisive_evidence: ['src/app.ts:3'], reason: '' }] }],
  'concise-editor': [{ text: '[minor] `src/app.ts:3` - The total multiplies by qty, which is undefined for items created before qty existed.' }],
};

// ---- 7a: the result cache ---------------------------------------------------

test('two cached runs of one pull request head return the recorded result, identical output and verdict, and call no agent', async (t) => {
  const repo = repository(t);
  const data = scratch(t, 'rv-597-data-');
  const first = await drive(repo, fakes(t, FINDING_RUN), data);
  ok(first);
  assert.equal(first.findings.length, 1);
  assert.equal(cachedNote(first), undefined, 'the first run reviews');

  // --full, so the unchanged scope is not carried: the same inputs reach the cache.
  const reports = [];
  for (const _ of [1, 2]) {
    const none = fakes(t);
    const report = await drive(repo, none, data, { full: true });
    ok(report);
    assert.equal(callsOf(none, 'diff-analyst') + callsOf(none, 'evidence-verifier') + callsOf(none, 'challenger'), 0, 'no agent ran');
    assert.match(cachedNote(report), new RegExp(`run ${first.runId} for the same inputs; pass --fresh`));
    reports.push(report);
  }
  for (const report of reports) {
    assert.equal(report.runId, first.runId);
    assert.deepEqual(report.findings, first.findings);
    assert.deepEqual(report.held, first.held);
    assert.equal(report.verdict.event, first.verdict.event);
    assert.equal(readFileSync(join(report.runDir, 'review.txt'), 'utf8'), readFileSync(join(first.runDir, 'review.txt'), 'utf8'));
  }
  assert.equal(rows(data).length, 1, 'a cache hit records no run');
});

test('a branch review is cached on its inputs; --fresh reviews again, and the fresh run is the one reused next', async (t) => {
  const repo = repository(t);
  const data = scratch(t, 'rv-597-data-');
  const first = await drive(repo, fakes(t, CLEAN), data, BRANCH);
  ok(first);
  const again = await drive(repo, fakes(t), data, BRANCH);
  ok(again);
  assert.equal(again.runId, first.runId);
  assert.ok(cachedNote(again));

  const freshFakes = fakes(t, CLEAN);
  const fresh = await drive(repo, freshFakes, data, { ...BRANCH, fresh: true });
  ok(fresh);
  assert.equal(callsOf(freshFakes, 'diff-analyst'), 1, '--fresh calls the analyst');
  assert.notEqual(fresh.runId, first.runId);
  assert.equal(cachedNote(fresh), undefined);
  const [a, b] = rows(data);
  assert.equal(a.key, b.key, 'the fresh run stores the same key');

  const next = await drive(repo, fakes(t), data, BRANCH);
  assert.equal(next.runId, fresh.runId, 'the newest run with the key is returned');
});

test('changing the diff, the mode and models, the config, an approved policy or a lens version is a cache miss', async (t) => {
  const data = scratch(t, 'rv-597-data-');
  const repo = repository(t);
  ok(await drive(repo, fakes(t, CLEAN), data, BRANCH));
  const miss = async (label, target, options = {}, outputs = CLEAN) => {
    const dir = fakes(t, outputs);
    const report = await drive(target, dir, data, { ...BRANCH, ...options });
    ok(report);
    assert.equal(cachedNote(report), undefined, `${label} misses`);
    assert.ok(callsOf(dir, 'diff-analyst') >= 1, `${label} reviews again`);
    return report;
  };

  // Mode, and with it the model per stage and the sample count.
  await miss('thorough mode', repo, { mode: 'thorough' }, { 'diff-analyst': [{ candidates: [] }, { candidates: [] }] });

  // The configuration the run read.
  const config = join(scratch(t, 'rv-597-config-'), 'config.yaml');
  writeFileSync(config, 'review:\n  max_findings: 5\n');
  await miss('a config', repo, { config });
  writeFileSync(config, 'review:\n  max_findings: 6\n');
  await miss('a changed config', repo, { config });

  // An approved policy version.
  const db = openDatabase(join(data, 'review-voice.db'));
  try {
    const stored = proposePolicy(db, [{
      scope: { type: 'global', key: 'owner' }, kind: 'suppress', category: 'style', ruleId: 'style:diff',
      rule: 'Suppress style findings.',
      evidence: { keeps: 0, dismissals: 3, rewrites: 0, ownerSignals: 3, contradictingSignals: 0, mostRecentAt: '2026-10-01T00:00:00Z', eventIds: [] },
      confidence: 0.9, activatable: true, blockedBecause: null,
    }]);
    assert.equal(approvePolicy(db, stored.policyId).ok, true);
  } finally {
    db.close();
  }
  await miss('an approved policy', repo);
  assert.ok(cachedNote(await drive(repo, fakes(t), data, BRANCH)), 'the same inputs again hit');

  // The diff.
  repo.write({ 'src/app.ts': APP_HEAD.replace('return sum;', 'return sum || 0;') });
  repo.git('commit', '-q', '-am', 'more');
  await miss('a new diff', repo);

  // A lens version: the same files in another clone, its lens at version 2 instead of 1.
  const lensAt = (version) => ({
    '.review-voice/lenses/qty.md': ['---', 'id: qty', `version: ${version}`, 'category: correctness', 'triggers:', "  paths: ['src/**']", '---', 'Is every new field defaulted for old records?', ''].join('\n'),
  });
  const answered = { 'diff-analyst': [{ candidates: [], lens_checks: [{ lens_id: 'qty', status: 'clear', line: 'qty has no default, but no old record reaches total.' }] }] };
  const one = repository(t, { 'src/app.ts': APP_HEAD }, lensAt(1));
  await miss('a selected lens', one, {}, answered);
  assert.ok(cachedNote(await drive(one, fakes(t), data, BRANCH)), 'the same lens version hits');
  await miss('a lens at a new version', repository(t, { 'src/app.ts': APP_HEAD }, lensAt(2)), {}, answered);
});

test('the key changes with every part, the plugin version included', () => {
  const inputs = { diff: 'd', lenses: [['a', 1]], policies: [], models: { mode: 'standard' }, plugin: '1.0.0', config: 'c', commands: true };
  const key = resultCacheKey(inputs);
  assert.equal(resultCacheKey({ ...inputs }), key);
  for (const [part, value] of Object.entries({ diff: 'e', lenses: [['a', 2]], policies: [{ version: 2 }], models: { mode: 'thorough' }, plugin: '1.0.1', config: 'd', commands: false })) {
    assert.notEqual(resultCacheKey({ ...inputs, [part]: value }), key, part);
  }
});

test('evaluate recall runs fresh: two fixtures with the same diff in one store are each reviewed and keyed alike', async (t) => {
  const canned = join(root, 'test/fixtures-recall');
  const fixtures = scratch(t, 'rv-597-recall-');
  for (const name of ['a', 'b']) cpSync(join(canned, 'positive/hit'), join(fixtures, `positive/${name}`), { recursive: true });
  const run = await runRecall(
    { fixtures, classes: ['positive'], runner: 'fake', only: null, keep: true },
    { commandWith: (fetchImpl) => (args, stdin) => runInProcess(args, { stdin, fetchImpl }) },
  );
  t.after(() => rmSync(dirname(run.dataDir), { recursive: true, force: true }));
  assert.deepEqual(run.results.fixtures.map((fixture) => fixture.exitCode), [0, 0]);
  const stored = rows(run.dataDir);
  assert.equal(stored.length, 2, 'the second fixture was reviewed, not read from the cache');
  assert.ok(stored.every((row) => row.key !== null));
  assert.equal(new Set(stored.map((row) => row.key)).size, 1, 'the same inputs, so only --fresh (and the head) keep the second from the first');
});

// ---- 7b: sampled candidates ---------------------------------------------------

const TWO_PLACES_BASE = [...APP_BASE.split('\n').slice(0, 5), '', 'export function count(items) {', '  let n = 0;', '  for (const item of items) n += 1;', '  return n;', '}', '', 'export const unit = 1;', ''].join('\n');
const TWO_PLACES_HEAD = TWO_PLACES_BASE
  .replace('  for (const item of items) sum += item.price;', '  for (const item of items) sum += item.price * item.qty;')
  .replace('  return sum;', '  return Math.round(sum);')
  .replace('export const unit = 1;', 'export const unit = 0;');

test('mergeSamples keeps two candidates of one sample apart, merges a later sample within 3 lines, and counts agreement', () => {
  const at = (id, line) => ({ candidate_id: id, path: 'src/app.ts', line });
  const merged = mergeSamples([
    [at('cand_001', 3), at('cand_002', 4)],
    [at('cand_001', 4), at('cand_002', 13), { ...at('cand_003', 3), path: 'src/other.ts' }],
  ]);
  assert.deepEqual(
    merged.map((c) => [c.candidate_id, c.path, c.line, c.sample_agreement]),
    [['cand_001', 'src/app.ts', 3, 2], ['cand_002', 'src/app.ts', 4, 1], ['cand_003', 'src/app.ts', 13, 1], ['cand_004', 'src/other.ts', 3, 1]],
  );
  assert.deepEqual(mergeSamples([[at('cand_001', 3)], [at('cand_001', 7)]]).map((c) => c.line), [3, 7], '4 lines apart is another candidate');
});

test('thorough runs the diff lane review.samples times, merges within 3 lines, and verifies the union with sample_agreement', async (t) => {
  const repo = repository(t, { 'src/app.ts': TWO_PLACES_HEAD }, { 'src/app.ts': TWO_PLACES_BASE });
  const data = scratch(t, 'rv-597-data-');
  const candidate = (id, line, claim) => ({ ...CANDIDATE, candidate_id: id, line, claim });
  const dir = fakes(t, {
    'diff-analyst': [
      { candidates: [candidate('cand_001', 3, 'qty is undefined for old items.'), candidate('cand_002', 4, 'Rounding hides cents.')] },
      { candidates: [candidate('cand_001', 4, 'Old items have no qty, so the total is NaN.'), candidate('cand_002', 13, 'unit is now zero.')] },
    ],
    'evidence-verifier': [{ verifications: ['cand_001', 'cand_002', 'cand_003'].map((id) => verdict(id, false)) }],
  });
  const config = join(scratch(t, 'rv-597-config-'), 'config.yaml');
  writeFileSync(config, 'review:\n  samples: 2\n');
  const report = await drive(repo, dir, data, { ...BRANCH, mode: 'thorough', config });
  ok(report);
  assert.equal(report.plan.samples, 2);
  assert.equal(callsOf(dir, 'diff-analyst'), 2, 'two samples');
  const kept = JSON.parse(readFileSync(join(report.runDir, 'checked.json'), 'utf8')).kept;
  assert.deepEqual(kept.map((c) => [c.candidate_id, c.line, c.sample_agreement]), [['cand_001', 3, 2], ['cand_002', 4, 1], ['cand_003', 13, 1]]);
  assert.equal(callsOf(dir, 'evidence-verifier'), 1, 'the union goes to verification');
  assert.deepEqual(report.findings, [], 'agreement is never a score: unverified candidates are not posted');
});

test('only thorough samples, review.samples sets k, the default does not sample, and a bad value warns and keeps it', (t) => {
  const input = { productionSourceChanged: true, productionLinesChanged: 10, complexity: 'normal', secondPassConfigured: false };
  assert.equal(resolvePlan({ ...input, requested: 'standard', samples: 3 }).samples, 1);
  assert.equal(resolvePlan({ ...input, requested: 'fast', samples: 3 }).samples, 1);
  assert.equal(resolvePlan({ ...input, requested: 'thorough' }).samples, 1);
  assert.equal(resolvePlan({ ...input, requested: 'thorough', samples: 3 }).samples, 3);
  const dir = scratch(t, 'rv-597-cfg-');
  mkdirSync(join(dir, '.review-voice'));
  const load = (text) => {
    writeFileSync(join(dir, '.review-voice/config.yaml'), text);
    return loadConfig(dir);
  };
  assert.equal(load('review:\n  samples: 3\n').samples, 3);
  const bad = load('review:\n  samples: 0\n');
  assert.equal(bad.samples, 1);
  assert.ok(bad.warnings.some((w) => w.startsWith('review.samples must be a whole number from 1 to 5')), JSON.stringify(bad.warnings));
});

test('review.sample_above makes any mode sample once the change\'s risk score reaches it; --samples still wins; a bad value warns', async (t) => {
  const dir = scratch(t, 'rv-597-sample-above-');
  const change = (path, lines) => {
    const out = join(dir, path.replace(/\W/g, '-'));
    mkdirSync(out);
    const added = Array.from({ length: lines }, (_, i) => `+  if (a${i}) return ${i};`);
    writeFileSync(join(out, 'files.json'), JSON.stringify({ files: [{ path, status: 'changed', class: 'source', language: 'typescript', additions: lines, deletions: 0, reviewed: true }] }));
    writeFileSync(join(out, 'diff.patch'), `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${lines + 1} @@\n export function f(a) {\n${added.join('\n')}\n`);
    return ['--files', join(out, 'files.json'), '--diff-file', join(out, 'diff.patch')];
  };
  const risky = change('src/auth/session.ts', 160);
  const small = change('src/util/format.ts', 5);
  const config = join(dir, 'config.yaml');
  const saved = process.env.REVIEW_VOICE_CONFIG;
  process.env.REVIEW_VOICE_CONFIG = config;
  t.after(() => (saved === undefined ? delete process.env.REVIEW_VOICE_CONFIG : (process.env.REVIEW_VOICE_CONFIG = saved)));
  const plan = async (text, input, ...extra) => {
    writeFileSync(config, text);
    const result = await runInProcess(['plan', ...input, '--mode', 'standard', ...extra]);
    assert.equal(result.code, 0, result.stderr);
    return { ...JSON.parse(result.stdout), stderr: result.stderr };
  };

  // 160 production lines (+0.17), 160 decision points (+0.17) and one sensitive path (+0.11), age left out.
  const sampled = await plan('review:\n  sample_above: 0.4\n', risky);
  assert.deepEqual([sampled.mode, sampled.samples, sampled.sampledByRisk], ['standard', 2, { score: 0.45, sample_above: 0.4 }]);
  assert.equal((await plan('review:\n  sample_above: 0.4\n  samples: 3\n', risky)).samples, 3);
  assert.equal((await plan('review:\n  sample_above: 0.4\n', risky, '--samples', '1')).samples, 1, '--samples wins');
  const below = await plan('review:\n  sample_above: 0.4\n', small);
  assert.deepEqual([below.samples, below.sampledByRisk], [1, undefined]);
  const unset = await plan('review: {}\n', risky);
  assert.deepEqual([unset.samples, unset.sampledByRisk], [1, undefined], 'unset, only thorough samples');
  // The queue's weights apply: weighing only lines puts the small change under the threshold and the risky one at 1.
  assert.equal((await plan('review:\n  sample_above: 0.9\nqueue:\n  rank:\n    weights: { lines: 1, decision_points: 0, sensitive_paths: 0, removed_controls: 0, age_days: 0 }\n', risky)).sampledByRisk.score, 1);

  for (const value of ['0', '1.5', "'high'"]) {
    const bad = await plan(`review:\n  sample_above: ${value}\n`, risky);
    assert.equal(bad.sampledByRisk, undefined, value);
    assert.match(bad.stderr, /review\.sample_above must be a risk score above 0 and at most 1; ignoring it/, value);
  }
});

// ---- 7c: precheck candidates ----------------------------------------------------

const promoteLens = (promote) =>
  ['---', 'id: qty-default', 'version: 1', 'category: correctness', 'triggers:', "  paths: ['src/**']", 'precheck:', "  grep: 'item.qty'", ...(promote ? ['  promote: true'] : []), 'min_tier: minor', '---', 'Does every new field have a default for records created before it?', ''].join('\n');

test('a lens precheck parses promote only as a boolean beside grep or semgrep', () => {
  const path = '.review-voice/lenses/qty-default.md';
  assert.deepEqual(parseLens(path, promoteLens(true)).precheck, { grep: 'item.qty', promote: true });
  assert.deepEqual(parseLens(path, promoteLens(false)).precheck, { grep: 'item.qty' });
  assert.equal(parseLens(path, promoteLens(true).replace('promote: true', "promote: 'yes'")), 'precheck.promote must be true or false');
  assert.match(String(parseLens(path, promoteLens(false).replace("  grep: 'item.qty'", '  promote: true'))), /exactly one of semgrep or grep/);
});

test('precheckCandidates promotes only an opted-in lens, skips a hit its lens already raised there, and numbers past the analyst', () => {
  const signal = (line) => ({ kind: 'lens_signal', path: 'src/app.ts', line, claim: 'Lens qty precheck: the added line contains "item.qty".', evidence: ['sum += item.price * item.qty;'], confidence: 1, tool: 'lens:qty' });
  const lens = { id: 'qty', category: 'correctness', min_tier: 'important', precheck: { grep: 'item.qty', promote: true } };
  const raised = [{ ...CANDIDATE, line: 20 }];
  const promoted = precheckCandidates([lens], [signal(3), signal(4)], raised);
  assert.deepEqual(promoted.map((c) => [c.candidate_id, c.line, c.source, c.lens_id, c.severity, c.category]), [['cand_002', 3, 'precheck', 'qty', 'important', 'correctness']], 'line 4 is the same hit again');
  assert.deepEqual(precheckCandidates([{ ...lens, precheck: { grep: 'item.qty' } }], [signal(3)], raised), [], 'no opt-in, no candidate');
  assert.deepEqual(precheckCandidates([lens], [signal(3)], [{ ...CANDIDATE, lens_id: 'qty' }]), [], 'the analyst already raised it under the lens');
});

for (const promote of [true, false]) {
  test(`a precheck hit ${promote ? 'with' : 'without'} promote: true ${promote ? 'is a source: precheck candidate that still goes through verification' : 'stays evidence only'}`, async (t) => {
    const repo = repository(t, { 'src/app.ts': APP_HEAD }, { '.review-voice/lenses/qty-default.md': promoteLens(promote) });
    const data = scratch(t, 'rv-597-data-');
    const dir = fakes(t, {
      'diff-analyst': [{ candidates: [], lens_checks: [{ lens_id: 'qty-default', status: 'clear', line: 'Nothing found by reading.' }] }],
      'evidence-verifier': [{ verifications: [verdict('cand_001', false)] }],
    });
    const report = await drive(repo, dir, data, BRANCH);
    ok(report);
    const kept = JSON.parse(readFileSync(join(report.runDir, 'checked.json'), 'utf8')).kept;
    if (!promote) {
      assert.deepEqual(kept, []);
      assert.equal(callsOf(dir, 'evidence-verifier'), 0);
      return;
    }
    assert.deepEqual(kept.map((c) => [c.candidate_id, c.path, c.line, c.source, c.lens_id]), [['cand_001', 'src/app.ts', 3, 'precheck', 'qty-default']]);
    assert.equal(callsOf(dir, 'evidence-verifier'), 1, 'verified like any candidate');
    assert.deepEqual(report.findings, [], 'the verifier rejected it, so nothing posts');
  });
}

// ---- the weekly recall workflow: with and without sampling ----------------------

const reportScript = join(root, 'scripts/recall-sampling-report.mjs');

test('recall --samples reaches the plan of every fixture and is recorded in the results', async (t) => {
  const canned = join(root, 'test/fixtures-recall');
  const fixtures = scratch(t, 'rv-597-recall-');
  cpSync(join(canned, 'positive/hit'), join(fixtures, 'positive/hit'), { recursive: true });
  const run = await runRecall(
    { fixtures, classes: ['positive'], runner: 'fake', only: null, keep: true, mode: 'thorough', samples: 2 },
    { commandWith: (fetchImpl) => (args, stdin) => runInProcess(args, { stdin, fetchImpl }) },
  );
  t.after(() => rmSync(dirname(run.dataDir), { recursive: true, force: true }));
  assert.equal(run.results.samples, 2);
  assert.deepEqual(run.results.fixtures.map((fixture) => fixture.exitCode), [0]);
  const db = openDatabase(join(run.dataDir, 'review-voice.db'));
  try {
    const stages = JSON.parse(db.prepare('SELECT stages_json FROM review_runs').get().stages_json);
    assert.ok(stages.find((stage) => stage.name === 'analyst').models.length >= 2, 'the diff lane ran more than once');
  } finally {
    db.close();
  }
  assert.equal((await runInProcess(['recall', '--fixtures', fixtures, '--samples', '9'])).code, 2);
});

test('the sampling report puts both passes side by side and names the positives each alone hit', (t) => {
  const dir = scratch(t, 'rv-597-report-');
  const results = (samples, hitNames, keyBugRecall) => ({
    pluginVersion: '1.0.0',
    mode: 'auto',
    ...(samples === undefined ? {} : { samples }),
    runner: 'claude',
    fixtures: ['positive/a', 'positive/b', 'positive/c'].map((name) => ({ name, class: 'positive', hit: hitNames.includes(name) })),
    summary: { keyBugRecall, causalLineHit: 0.5, cleanSilence: null, completedPositives: 3, failedRuns: 0 },
  });
  writeFileSync(join(dir, 'without.json'), JSON.stringify(results(undefined, ['positive/a', 'positive/b'], 2 / 3)));
  writeFileSync(join(dir, 'with.json'), JSON.stringify(results(2, ['positive/b', 'positive/c'], 2 / 3)));
  const out = execFileSync(process.execPath, [reportScript, join(dir, 'without.json'), join(dir, 'with.json')], { encoding: 'utf8' });
  assert.match(out, /\| Figure \| Without sampling \| With sampling \(samples 2\) \|/);
  assert.match(out, /\| Key-bug recall \| 0\.67 \| 0\.67 \|/);
  assert.match(out, /\| Clean silence \| no data \| no data \|/);
  assert.match(out, /Hit only with sampling: positive\/c/);
  assert.match(out, /Hit only without sampling: positive\/a/);

  const missing = spawnSync(process.execPath, [reportScript, join(dir, 'without.json'), join(dir, 'absent.json')], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /absent\.json: no such file/);
});

test('the weekly workflow runs the sampled pass in its own scheduled or dispatched job, never on a pull request, and keeps both results', () => {
  const workflow = readFileSync(join(root, '.github/workflows/recall.yml'), 'utf8');
  assert.doesNotMatch(workflow, /pull_request/);
  assert.match(workflow, /recall --fixtures fixtures --runner claude --mode "\$MODE" --samples 2 --out recall-sampled\.json/);
  assert.match(workflow, /node scripts\/recall-sampling-report\.mjs recall\.json recall-sampled\.json/);
  assert.match(workflow, /^ {12}recall-sampled\.json$/m);
});
