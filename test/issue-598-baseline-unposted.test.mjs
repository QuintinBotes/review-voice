/**
 * `evaluate --baseline <login> --unposted` (#598): a team that reviews on
 * demand and posts nothing still compares Review Voice with another bot. Runs
 * recorded for a pull request but never posted are paired with the baseline's
 * comments at their head, marked local, with the owner's label and no GitHub
 * outcome; a run at a head the baseline never reviewed is not comparable.
 * GitHub is stubbed with the payload shapes issue-598-baseline uses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { recordAudit } from '../plugins/review-voice/src/store/audit.ts';
import { recordRun } from '../plugins/review-voice/src/store/runs.ts';
import { recordFeedback } from '../plugins/review-voice/src/store/feedback.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { checkOutcomes } from '../plugins/review-voice/src/store/outcomes.ts';
import { compareBaseline, formatBaselineText, lensReader } from '../plugins/review-voice/src/evaluate/baseline.ts';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';

const REPO = 'acme/web';
const PR = 7;
const HEAD = 'a'.repeat(40);
const CLEAN = 'd'.repeat(40); // the baseline reviewed it and left no comment
const UNSEEN = 'e'.repeat(40); // the baseline never reviewed it
const NEW_HEAD = 'b'.repeat(40);
const SINCE = '2026-11-01T00:00:00.000Z';
const BOT = 'coderabbitai[bot]';

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const later = () => new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const comment = (id, login, path, line, extra = {}) => ({
  id,
  path,
  line,
  original_line: line,
  commit_id: NEW_HEAD,
  original_commit_id: HEAD,
  body: 'This drops the error.',
  created_at: later(),
  user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
  pull_request_review_id: 1000 + id,
  ...extra,
});

function fakeGitHub({ own = [] } = {}) {
  const all = [
    ...own,
    comment(701, BOT, 'src/z.ts', 3), // near the finding at src/z.ts:1: both
    comment(702, BOT, 'src/b.ts', 40), // only the baseline
    comment(501, 'teammate', 'src/a.ts', 21), // a reviewer's fix neither bot raised
  ];
  const calls = [];
  const impl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    calls.push({ method: init.method ?? 'GET', path });
    if (path === '/graphql') {
      const nodes = all.map((c) => ({ isResolved: c.id === 501, isOutdated: false, comments: { nodes: [{ databaseId: c.id }] } }));
      return json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } } });
    }
    if (path === `/repos/${REPO}/pulls/${PR}`) return json({ head: { sha: NEW_HEAD } });
    if (path === `/repos/${REPO}/pulls/${PR}/comments`) return json(all);
    if (path === `/repos/${REPO}/pulls/${PR}/reviews`) {
      return json([
        { id: 1, user: { login: BOT }, commit_id: HEAD },
        { id: 2, user: { login: BOT }, commit_id: CLEAN },
        { id: 3, user: { login: 'teammate' }, commit_id: UNSEEN }, // a person's review does not make a head comparable
      ]);
    }
    if (path === `/repos/${REPO}/pulls/${PR}/reviews/900/comments`) return json(own.map(({ line, original_line, ...rest }) => ({ ...rest, position: 3 })));
    if (path.includes('/compare/')) {
      return json({ files: [{ filename: 'src/z.ts', patch: '@@ -1,2 +1,2 @@\n-old\n+new\n x' }, { filename: 'src/a.ts', patch: '@@ -19,5 +19,5 @@\n x\n x\n-old\n+new\n x\n x' }] });
    }
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

const client = (impl) => new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: impl, sleep: async () => {} });

function withDb(body) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-unposted-'));
  const db = openDatabase(join(dir, 'review-voice.db'));
  return Promise.resolve()
    .then(() => body(db))
    .finally(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

/** A run recorded for the pull request and never posted. */
const localRun = (db, head) =>
  recordRun(db, {
    repository: REPO,
    baseRef: null,
    headRef: head,
    pullNumber: PR,
    diff: 'd',
    output: '[minor] `src/z.ts:1` - Drops the error.\n\n[minor] `src/c.ts:10` - The second one.',
    // The run read src/a.ts, so a teammate's fix there is one it missed.
    held: [{ path: 'src/a.ts', line: 20, verdict: 'below-gate', source: 'score', reason: 'below the confidence floor', candidateId: 'c1' }],
    scores: [{ candidateId: 'c1', lane: 'security', path: 'src/a.ts', line: 20, eligible: false, gate: 'confidence' }],
  }).reviewRunId;

const compare = async (db, impl, extra = {}) => {
  const result = await checkOutcomes({ db, client: client(impl), allowlist: [REPO], since: SINCE, ownerReviewer: 'owner', reviewers: ['owner', 'teammate'], baseline: BOT, store: false, unposted: true, ...extra });
  return { result, comparison: compareBaseline({ ...result, baseline: BOT, windowDays: 30, lensOf: lensReader(db) }) };
};

const byKey = (comparison) => Object.fromEntries(comparison.pairs.map((p) => [`${p.kind} ${p.path}:${p.line}`, p]));

test('#598 --unposted: a never-posted run is paired with the baseline at its head, marked local, with the label as its outcome', async () => {
  await withDb(async (db) => {
    const run = localRun(db, HEAD);
    assert.equal(recordFeedback(db, { findingRef: `${run}:rv_01`, action: 'keep', actor: 'owner' }).ok, true);
    const impl = fakeGitHub();
    const { result, comparison } = await compare(db, impl);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.outcomes, [], 'a local run has no GitHub outcome');
    assert.deepEqual(comparison.totals, { only_review_voice: 1, only_baseline: 1, both: 1, neither_but_fixed: 1 });
    const pairs = byKey(comparison);
    assert.deepEqual(Object.keys(pairs).sort(), ['both src/z.ts:1', 'neither_but_fixed src/a.ts:21', 'only_baseline src/b.ts:40', 'only_review_voice src/c.ts:10']);
    assert.ok(comparison.pairs.every((p) => p.origin === 'local' && p.run === run));
    assert.deepEqual(pairs['both src/z.ts:1'].review_voice, { finding: 'rv_01', label: 'keep', outcome: 'unknown', strength: 'weak' });
    assert.equal(pairs['only_review_voice src/c.ts:10'].review_voice.label, null, 'unlabelled');
    assert.equal(pairs['only_review_voice src/c.ts:10'].outcome, null, 'a label is never a strong outcome');
    assert.deepEqual(comparison.not_comparable, []);
    const text = formatBaselineText(comparison);
    assert.ok(text.includes('acme/web#7 both local src/z.ts:1 no strong outcome label keep'), text.join('\n'));
    assert.ok(text.includes('acme/web#7 only_review_voice local src/c.ts:10 no strong outcome label none'));
    assert.ok(impl.calls.every((call) => call.method === 'GET' || call.path === '/graphql'), 'nothing is written to GitHub');
  });
});

test('#598 --unposted: a run at a head the baseline never reviewed is not comparable, and one it reviewed cleanly is', async () => {
  await withDb(async (db) => {
    const unseen = localRun(db, UNSEEN);
    const clean = localRun(db, CLEAN);
    const { comparison } = await compare(db, fakeGitHub());
    assert.deepEqual(comparison.not_comparable, [{ repository: REPO, pull: PR, run: unseen, head: UNSEEN }]);
    assert.ok(comparison.pairs.every((p) => p.run === clean), 'the unseen run is counted nowhere');
    assert.deepEqual(comparison.totals, { only_review_voice: 2, only_baseline: 0, both: 0, neither_but_fixed: 0 }, 'a clean baseline review: both findings are only Review Voice');
    assert.ok(formatBaselineText(comparison).some((line) => line.startsWith(`acme/web#7 not comparable: the baseline did not review ${UNSEEN.slice(0, 12)}`)));
  });
});

test('#598 --unposted: posted and local runs are compared side by side, each pair with its origin', async () => {
  await withDb(async (db) => {
    const own = [comment(301, 'owner', 'src/z.ts', 1, { body: '**minor** - Posted from here.', pull_request_review_id: 900 })];
    const posted = recordRun(db, { repository: REPO, baseRef: null, headRef: HEAD, pullNumber: PR, diff: 'd', output: '[minor] `src/z.ts:1` - Posted from here.' }).reviewRunId;
    const subject = { type: 'pull_request', id: `${REPO}#${PR}` };
    const attempt = recordAudit(db, 'review_post_attempted', subject, { run: posted });
    recordAudit(db, 'review_post_sent', subject, { attempt, head: HEAD, reviewId: 900 });
    const local = localRun(db, CLEAN);
    const { comparison } = await compare(db, fakeGitHub({ own }));
    const origins = new Map(comparison.pairs.map((p) => [p.run, p.origin]));
    assert.equal(origins.get(posted), 'posted');
    assert.equal(origins.get(local), 'local');
    const postedBoth = comparison.pairs.find((p) => p.run === posted && p.kind === 'both');
    assert.equal(postedBoth.review_voice.label, undefined, 'a posted finding carries its GitHub outcome, not a label');

    // Without --unposted the local run is not read at all.
    const { comparison: postedOnly } = await compare(db, fakeGitHub({ own }), { unposted: false });
    assert.ok(postedOnly.pairs.every((p) => p.run === posted && p.origin === 'posted'));
  });
});

test('#598 --unposted needs --baseline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-unposted-cli-'));
  const saved = process.env.REVIEW_VOICE_DATA_DIR;
  try {
    process.env.REVIEW_VOICE_DATA_DIR = dir;
    writeFileSync(join(dir, '.keep'), '');
    const result = await runInProcess(['evaluate', '--unposted']);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--unposted needs --baseline/);
    assert.match((await runInProcess(['help', 'evaluate'])).stdout, /--unposted/);
  } finally {
    if (saved === undefined) delete process.env.REVIEW_VOICE_DATA_DIR;
    else process.env.REVIEW_VOICE_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#598 --unposted: a never-posted run with no findings is still local, so its baseline-only pairs say local', async () => {
  await withDb(async (db) => {
    const quiet = recordRun(db, { repository: REPO, baseRef: null, headRef: HEAD, pullNumber: PR, diff: 'd', output: 'No findings.' }).reviewRunId;
    const { comparison } = await compare(db, fakeGitHub());
    const ours = comparison.pairs.filter((p) => p.run === quiet);
    assert.ok(ours.length > 0, 'the baseline comments at that head are paired with the quiet run');
    assert.ok(ours.every((p) => p.kind !== 'only_review_voice' && p.origin === 'local'), JSON.stringify(ours.map((p) => [p.kind, p.origin])));
  });
});
