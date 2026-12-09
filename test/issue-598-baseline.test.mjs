/**
 * Review Voice against another bot reviewer (#598). `evaluate --baseline
 * <login>` reads the bot's inline comments at the head each posted review was
 * made on, pairs them with the posted findings within the agreement tolerance
 * and reports four counts: only Review Voice, only the baseline, both, and a
 * reviewer's strong fix neither raised (#550). Each pair carries its strong
 * outcome, and the table breaks down by a finding's lens when it has one.
 * `review.baseline_as_evidence` adds the bot's comments as untrusted
 * candidates for the verifier, never as findings. GitHub is stubbed with the
 * payload shapes the #550 test uses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { recordAudit } from '../plugins/review-voice/src/store/audit.ts';
import { recordRun } from '../plugins/review-voice/src/store/runs.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { checkOutcomes, isBaselineLogin } from '../plugins/review-voice/src/store/outcomes.ts';
import { baselineCandidates } from '../plugins/review-voice/src/cli/check-candidates.ts';
import { compareBaseline, formatBaselineText, lensReader } from '../plugins/review-voice/src/evaluate/baseline.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';
import { ReviewWriter } from '../plugins/review-voice/src/github/writer.ts';
import { postReview } from '../plugins/review-voice/src/publish/post.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
const REPO = 'acme/web';
const PR = 7;
const OLD_HEAD = 'c'.repeat(40);
const HEAD = 'a'.repeat(40);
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
  start_line: null,
  original_start_line: null,
  commit_id: NEW_HEAD,
  original_commit_id: HEAD,
  body: 'This drops the error.',
  created_at: later(),
  user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
  pull_request_review_id: 1000 + id,
  ...extra,
});

function fakeGitHub() {
  // Review Voice's two posted comments, under the owner's credential (docs/adr/0002).
  const own = [
    comment(301, 'owner', 'src/z.ts', 1, { body: '**minor** - Posted from here.', pull_request_review_id: 900 }),
    comment(302, 'owner', 'src/c.ts', 10, { body: '**minor** - The second one.', pull_request_review_id: 900 }),
  ];
  const all = [
    ...own,
    comment(701, BOT, 'src/z.ts', 3), // within three lines of 301: both
    comment(702, BOT, 'src/b.ts', 40, { created_at: '2000-01-01T00:00:00Z' }), // before the run, at its head: only the baseline, open
    comment(703, BOT, 'src/b.ts', 5), // only the baseline; the author agreed and changed it
    comment(704, BOT, 'src/b.ts', 5, { original_commit_id: OLD_HEAD }), // another head: not compared
    comment(705, 'dependabot[bot]', 'src/c.ts', 10), // another bot: not the baseline
    comment(501, 'teammate', 'src/a.ts', 21), // a reviewer's fix neither bot raised
    { id: 601, in_reply_to_id: 703, path: 'src/b.ts', line: 5, original_line: 5, original_commit_id: HEAD, body: 'Good catch, fixed in the next commit.', created_at: later(), user: { login: 'author' }, pull_request_review_id: 1601 },
  ];
  const resolved = new Set([301, 501]);
  const calls = [];
  const impl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    calls.push({ method: init.method ?? 'GET', path });
    if (path === '/graphql') {
      const nodes = all.filter((c) => c.in_reply_to_id == null).map((c) => ({ isResolved: resolved.has(c.id), isOutdated: false, comments: { nodes: [{ databaseId: c.id }] } }));
      return json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } } });
    }
    if (path === `/repos/${REPO}/pulls/${PR}`) return json({ head: { sha: NEW_HEAD } });
    if (path === `/repos/${REPO}/pulls/${PR}/comments`) return json(all);
    if (path === `/repos/${REPO}/pulls/${PR}/reviews/900/comments`) return json(own.map(({ line, original_line, ...rest }) => ({ ...rest, position: 3 })));
    if (path.includes('/compare/')) {
      const touch = (filename, at) => ({ filename, patch: `@@ -${at - 2},5 +${at - 2},5 @@\n x\n x\n-old\n+new\n x\n x` });
      // Changed after the review: src/z.ts:1, src/a.ts:21 and src/b.ts:5. Not src/c.ts or src/b.ts:40.
      return json({ files: [{ filename: 'src/z.ts', patch: '@@ -1,2 +1,2 @@\n-old\n+new\n x' }, touch('src/a.ts', 21), touch('src/b.ts', 5)] });
    }
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

const client = (impl) => new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: impl, sleep: async () => {} });

function withDb(body) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-'));
  const db = openDatabase(join(dir, 'review-voice.db'));
  return Promise.resolve()
    .then(() => body(db))
    .finally(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

/** A run at HEAD that posted two findings as review 900 and held a candidate at src/a.ts:20. */
function recordReviewedRun(db) {
  const { reviewRunId } = recordRun(db, {
    repository: REPO,
    baseRef: null,
    headRef: HEAD,
    pullNumber: PR,
    diff: 'd',
    output: '[minor] `src/z.ts:1` - Posted from here.\n\n[minor] `src/c.ts:10` - The second one.',
    held: [{ path: 'src/a.ts', line: 20, verdict: 'below-gate', source: 'score', reason: 'below the confidence floor', candidateId: 'c1' }],
    scores: [{ candidateId: 'c1', lane: 'security', path: 'src/a.ts', line: 20, eligible: false, gate: 'confidence' }],
  });
  const subject = { type: 'pull_request', id: `${REPO}#${PR}` };
  const attempt = recordAudit(db, 'review_post_attempted', subject, { run: reviewRunId });
  recordAudit(db, 'review_post_sent', subject, { attempt, head: HEAD, reviewId: 900 });
  return reviewRunId;
}

const compare = async (db, impl, extra = {}) => {
  const result = await checkOutcomes({ db, client: client(impl), allowlist: [REPO], since: SINCE, ownerReviewer: 'owner', reviewers: ['owner', 'teammate'], baseline: BOT, ...extra });
  return { result, comparison: compareBaseline({ ...result, baseline: BOT, windowDays: 30, lensOf: lensReader(db) }) };
};

test('#598: a baseline fixture produces the four-way table, PR by PR, and each pair carries its strong outcome', async () => {
  await withDb(async (db) => {
    const runId = recordReviewedRun(db);
    const impl = fakeGitHub();
    const { result, comparison } = await compare(db, impl);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.baselineFindings.map((b) => b.commentId).sort(), [701, 702, 703], 'another head and another bot are not the baseline');
    const counts = { only_review_voice: 1, only_baseline: 2, both: 1, neither_but_fixed: 1 };
    assert.deepEqual(comparison.totals, counts);
    assert.deepEqual(comparison.by_pull, [{ repository: REPO, pull: PR, ...counts }]);
    const pairs = Object.fromEntries(comparison.pairs.map((p) => [`${p.kind} ${p.path}:${p.line}`, p]));
    assert.deepEqual(Object.keys(pairs).sort(), ['both src/z.ts:1', 'neither_but_fixed src/a.ts:21', 'only_baseline src/b.ts:40', 'only_baseline src/b.ts:5', 'only_review_voice src/c.ts:10']);
    const both = pairs['both src/z.ts:1'];
    assert.equal(both.run, runId);
    assert.deepEqual(both.review_voice, { finding: 'rv_01', outcome: 'fixed', strength: 'strong' });
    assert.equal(both.baseline.comment, 701);
    assert.equal(both.outcome, 'fixed');
    assert.equal(pairs['only_baseline src/b.ts:5'].outcome, 'fixed', "the baseline comment's own strong outcome");
    assert.equal(pairs['only_baseline src/b.ts:5'].baseline.strength, 'strong');
    assert.equal(pairs['only_baseline src/b.ts:40'].outcome, null, 'a weak outcome is no strong outcome');
    assert.equal(pairs['only_review_voice src/c.ts:10'].outcome, null);
    assert.deepEqual(pairs['neither_but_fixed src/a.ts:21'].reviewer, { author: 'teammate', comment: 501, outcome: 'fixed', strength: 'strong' });
    assert.deepEqual(comparison.by_lens, { none: counts }, 'with no lenses every row is in none');
    assert.ok(impl.calls.every((call) => call.method === 'GET' || call.path === '/graphql'), 'nothing is written to GitHub');
    // The baseline is followed, never stored: only the teammate's comment is a reviewer finding.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reviewer_findings').get().n, 1);

    const text = formatBaselineText(comparison);
    assert.equal(text[0], `baseline ${BOT} against Review Voice, last 30 day(s)`);
    assert.match(text[1], /acme\/web#7\s+only Review Voice 1, only baseline 2, both 1, neither but fixed 1$/);
    assert.ok(text.includes('acme/web#7 both src/z.ts:1 fixed'));
  });
});

test('#598: the by-lens breakdown groups on a finding\'s lensId when present, and none when absent', async () => {
  await withDb(async (db) => {
    recordReviewedRun(db);
    // As a run recorded with lenses keeps it (#591): the finding carries lensId.
    db.prepare(`UPDATE review_runs SET output_json = json_set(output_json, '$.findings[1].lensId', 'auth-checks')`).run();
    const { comparison } = await compare(db, fakeGitHub());
    assert.deepEqual(comparison.by_lens, {
      'auth-checks': { only_review_voice: 1, only_baseline: 0, both: 0, neither_but_fixed: 0 },
      none: { only_review_voice: 0, only_baseline: 2, both: 1, neither_but_fixed: 1 },
    });
    assert.ok(formatBaselineText(comparison).includes('by lens'));
  });
});

test('#598: without a baseline nothing is followed as one', async () => {
  await withDb(async (db) => {
    recordReviewedRun(db);
    const result = await checkOutcomes({ db, client: client(fakeGitHub()), allowlist: [REPO], since: SINCE, ownerReviewer: 'owner', reviewers: ['teammate'] });
    assert.deepEqual(result.baselineFindings, []);
  });
});

test('#598: evaluate --baseline prints the table and --json the comparison, and refuses a bad invocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-cli-'));
  const saved = { data: process.env.REVIEW_VOICE_DATA_DIR, config: process.env.REVIEW_VOICE_CONFIG, token: process.env.GITHUB_TOKEN };
  try {
    process.env.REVIEW_VOICE_DATA_DIR = dir;
    process.env.GITHUB_TOKEN = 'test-token';
    const config = join(dir, 'config.yaml');
    writeFileSync(config, `identity:\n  reviewers:\n    - owner\n    - teammate\nrepositories:\n  include:\n    - ${REPO}\n`);
    process.env.REVIEW_VOICE_CONFIG = config;
    const db = openDatabase();
    try {
      recordReviewedRun(db);
    } finally {
      db.close();
    }
    const text = await runInProcess(['evaluate', '--baseline', BOT], { fetchImpl: fakeGitHub() });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /total\s+only Review Voice 1, only baseline 2, both 1, neither but fixed 1/);
    const out = await runInProcess(['evaluate', '--baseline', 'coderabbitai', '--json'], { fetchImpl: fakeGitHub() });
    assert.equal(out.code, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout).totals, { only_review_voice: 1, only_baseline: 2, both: 1, neither_but_fixed: 1 }, 'the login matches with or without [bot]');
    for (const argv of [['--baseline'], ['--baseline', 'a b'], ['--baseline', BOT, '--html']]) {
      const refused = await runInProcess(['evaluate', ...argv]);
      assert.equal(refused.code, 2, argv.join(' '));
    }
  } finally {
    for (const [name, value] of [['REVIEW_VOICE_DATA_DIR', saved.data], ['REVIEW_VOICE_CONFIG', saved.config], ['GITHUB_TOKEN', saved.token]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function loadReview(yaml) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-config-'));
  const saved = process.env.REVIEW_VOICE_CONFIG;
  try {
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(join(dir, '.review-voice', 'config.yaml'), `review:\n  mode: auto\n${yaml}`);
    delete process.env.REVIEW_VOICE_CONFIG;
    return loadConfig(dir);
  } finally {
    if (saved !== undefined) process.env.REVIEW_VOICE_CONFIG = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#598: review.baseline_as_evidence reads true or false, and any other value warns and is ignored', () => {
  for (const [value, expected, warns] of [[undefined, false, false], ['true', true, false], ['false', false, false], ['"yes"', false, true], ['1', false, true]]) {
    const loaded = loadReview(value === undefined ? '' : `  baseline_as_evidence: ${value}\n`);
    assert.equal(loaded.baselineAsEvidence, expected, String(value));
    assert.equal(loaded.warnings.some((w) => w.includes('review.baseline_as_evidence must be true or false')), warns, String(value));
  }
});

test('#598: review.baseline_login takes a login with or without [bot], and anything else warns and is ignored', () => {
  for (const [value, expected, warns] of [[undefined, null, false], ['coderabbitai', 'coderabbitai', false], ['"coderabbitai[bot]"', 'coderabbitai[bot]', false], ['"two words"', null, true], ['42', null, true], ['[a]', null, true]]) {
    const loaded = loadReview(value === undefined ? '' : `  baseline_login: ${value}\n`);
    assert.equal(loaded.baselineLogin, expected, String(value));
    assert.equal(loaded.warnings.some((w) => w.includes('review.baseline_login must be a GitHub login')), warns, String(value));
  }
});

/** A git repository with one changed file, a thread holding the baseline's comments, and the config given. */
function withRepo(config, fn, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  try {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(join(dir, 'src/queue.ts'), Array.from({ length: 30 }, (_, i) => `export const value${i} = ${i};`).join('\n') + '\n');
    writeFileSync(join(dir, '.review-voice/config.yaml'), config);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base');
    const added = Array.from({ length: 10 }, (_, i) => `+export const added${i} = ${i};`);
    writeFileSync(join(dir, 'diff.patch'), ['diff --git a/src/queue.ts b/src/queue.ts', '--- a/src/queue.ts', '+++ b/src/queue.ts', '@@ -10,0 +11,10 @@', ...added, ''].join('\n'));
    const bot = (id, line, body, extra = {}) => ({ id, path: 'src/queue.ts', line, author: BOT, body, kind: 'review-comment', ...extra });
    writeFileSync(
      join(dir, 'thread.json'),
      JSON.stringify({
        comments: [
          bot(801, 12, 'The drain loop reads the length once, so items pushed during the drain wait for the next tick.'),
          bot(802, 3, 'An unchanged line: no inline comment could be posted here.'),
          bot(803, 14, 'Resolved already.', { resolved: true }),
          bot(804, 15, 'A reply under another comment.', { inReplyTo: 801 }),
          { id: 805, path: 'src/queue.ts', line: 16, author: 'otherbot[bot]', body: 'Another bot, not the baseline.', kind: 'review-comment' },
          { id: 806, path: 'src/queue.ts', line: 17, author: 'teammate', body: 'A person, not a bot.', kind: 'review-comment' },
          ...extra,
        ],
      }),
    );
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const RAW = {
  candidate_id: 'cand_001',
  path: 'src/queue.ts',
  line: 18,
  category: 'correctness',
  severity: 'minor',
  claim: 'The exported constant shadows a global and confuses readers of the module.',
  failure_mode: 'A reader picks the wrong value.',
  evidence: ['src/queue.ts:18 declares it.'],
  technical_confidence: 0.9,
};

function run(dir, args, input) {
  const r = spawnSync(process.execPath, [bundle, ...args], { cwd: dir, encoding: 'utf8', input, env: { ...process.env, REVIEW_VOICE_DATA_DIR: join(dir, 'data'), REVIEW_VOICE_CONFIG: '' } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { out: JSON.parse(r.stdout), stderr: r.stderr };
}
const cli = (dir, args, input) => run(dir, args, input).out;

const checkArgs = (dir) => ['check-candidates', '--diff-file', join(dir, 'diff.patch'), '--thread', join(dir, 'thread.json')];
const checkCandidates = (dir) => cli(dir, checkArgs(dir), JSON.stringify({ candidates: [RAW] }));
const ON = `review:\n  baseline_as_evidence: true\n  baseline_login: coderabbitai\n`;

/** Scores the kept candidates against the thread, with the baseline candidate confirmed by the verifier or not. */
function scoreKept(dir, kept, confirmed) {
  const results = [{ candidate_id: 'cand_001', verified: true, technical_confidence: 0.9 }];
  if (confirmed) results.push({ candidate_id: 'cand_baseline_801', verified: true, technical_confidence: 0.9 });
  writeFileSync(join(dir, 'verification.json'), JSON.stringify({ results }));
  const scored = cli(dir, ['score', '--verification', join(dir, 'verification.json'), '--min-score', '0', '--thread', join(dir, 'thread.json')], JSON.stringify({ candidates: kept }));
  return scored.scores.find((s) => s.candidateId === 'cand_baseline_801');
}

test('#598: with baseline_as_evidence off no baseline candidate is added', () =>
  withRepo('review:\n  mode: auto\n', (dir) => {
    const out = checkCandidates(dir);
    assert.deepEqual(out.kept.map((c) => c.candidate_id), ['cand_001']);
  }));

test('#598: with baseline_as_evidence on but no baseline_login nothing is added, and it warns once', () =>
  withRepo('review:\n  baseline_as_evidence: true\n', (dir) => {
    const { out, stderr } = run(dir, checkArgs(dir), JSON.stringify({ candidates: [RAW] }));
    assert.deepEqual(out.kept.map((c) => c.candidate_id), ['cand_001']);
    assert.equal(stderr.match(/review\.baseline_login names no login/g)?.length, 1);
  }));

test('#598: with baseline_as_evidence on only the named login\'s open comment on a changed line joins as an untrusted candidate', () =>
  withRepo(ON, (dir) => {
    const out = checkCandidates(dir);
    assert.deepEqual(out.kept.map((c) => c.candidate_id), ['cand_001', 'cand_baseline_801'], 'an unchanged line, a resolved thread, a reply, another bot and a person are left out');
    const added = out.kept[1];
    assert.equal(added.source, 'baseline');
    assert.deepEqual(added.baseline_comment, { author: BOT, id: 801 });
    assert.equal(added.technical_confidence, 0, 'no confidence of its own');
    assert.equal(added.possibleRepeatOf, undefined, 'not a repeat of its own comment');
    assert.deepEqual(out.droppedAsRepeat, []);
  }));

test('#598: an analyst cannot claim a baseline source for its own candidate', () =>
  withRepo(ON, (dir) => {
    const out = cli(dir, checkArgs(dir), JSON.stringify({ candidates: [{ ...RAW, source: 'baseline', baseline_comment: { author: BOT, id: 806 } }] }));
    assert.equal(out.kept[0].source, undefined);
    assert.equal(out.kept[0].baseline_comment, undefined);
  }));

test('#598: a confirmed baseline claim is eligible and not held as an echo of its own comment', () =>
  withRepo(ON, (dir) => {
    const score = scoreKept(dir, checkCandidates(dir).kept, true);
    assert.equal(score.eligible, true, score.rejectedBecause ?? '');
    assert.equal(score.gate, null);
  }));

test('#598: an unconfirmed baseline claim does not post', () =>
  withRepo(ON, (dir) => {
    const score = scoreKept(dir, checkCandidates(dir).kept, false);
    assert.equal(score.eligible, false);
  }));

test('#598: the same claim made by another comment on the thread is still held as an echo', () => {
  const claim = 'The drain loop reads the length once, so items pushed during the drain wait for the next tick.';
  withRepo(
    ON,
    (dir) => {
      const out = checkCandidates(dir);
      // check-candidates already drops it as a repeat of the teammate's comment...
      assert.deepEqual(out.droppedAsRepeat.map((d) => d.candidateId), ['cand_baseline_801']);
      // ...and score, given it anyway, holds it as an echo of that comment, not of its own.
      const kept = [...out.kept, { ...JSON.parse(JSON.stringify(RAW)), candidate_id: 'cand_baseline_801', line: 12, claim, failure_mode: '', technical_confidence: 0, source: 'baseline', baseline_comment: { author: BOT, id: 801 } }];
      const score = scoreKept(dir, kept, true);
      assert.equal(score.eligible, false);
      assert.equal(score.gate, 'echo');
      assert.match(score.rejectedBecause, /already said on this pull request by teammate/);
    },
    [{ id: 807, path: 'src/queue.ts', line: 13, author: 'teammate', body: claim, kind: 'review-comment' }],
  );
});

/** `post --recheck-thread` over a run whose one finding came from the baseline's comment 900, as issue-488's post tests stub it. */
async function postBaselineFinding(inline) {
  const PROSE = 'The cartTotal skips the discount. A discounted cart is overcharged.';
  const review = `[minor] \`src/cart.ts:12\` - ${PROSE}`;
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-post-'));
  const previous = process.env.REVIEW_VOICE_DATA_DIR;
  process.env.REVIEW_VOICE_DATA_DIR = dir;
  const db = openDatabase(join(dir, 'review-voice.db'));
  try {
    recordRun(db, {
      repository: REPO,
      baseRef: null,
      headRef: HEAD,
      pullNumber: PR,
      diff: 'diff',
      output: review,
      scores: [{ candidateId: 'cand_baseline_900', path: 'src/cart.ts', line: 12, severity: { severity: 'minor' }, confidenceSource: 'verifier', eligible: true }],
      candidates: [{ candidate_id: 'cand_baseline_900', path: 'src/cart.ts', line: 12, category: 'correctness', claim: PROSE, technical_confidence: 0, source: 'baseline', baseline_comment: { author: BOT, id: 900 } }],
    });
    const calls = [];
    const impl = async (url, init = {}) => {
      const parsed = new URL(String(url));
      const method = init.method ?? 'GET';
      calls.push({ method, path: parsed.pathname });
      if (parsed.pathname.endsWith('/graphql')) return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      if (method === 'POST') return json({ id: 101, html_url: `https://github.com/${REPO}/pull/${PR}#pullrequestreview-101`, state: 'COMMENT' });
      if (parsed.pathname === '/user') return json({ login: 'the-owner' });
      if (/\/pulls\/\d+$/.test(parsed.pathname)) return json({ head: { sha: HEAD } });
      if (/\/pulls\/\d+\/comments$/.test(parsed.pathname)) return json(inline(PROSE));
      if (parsed.pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
      if (parsed.pathname.endsWith('/status')) return json({ state: 'success', total_count: 0, statuses: [] });
      return json([]);
    };
    const { exitCode, output } = await postReview({
      db,
      client: client(impl),
      writerFor: (allowlist) => new ReviewWriter({ allowlist, token: 't', fetchImpl: impl }),
      repository: REPO,
      pullNumber: PR,
      head: HEAD,
      review,
      owner: 'the-owner',
      confirm: true,
      event: 'COMMENT',
      postingEnabled: true,
      recheckThread: true,
      policy: { ciRed: 'annotate' },
    });
    return { exitCode, output, posts: calls.filter((c) => c.method === 'POST' && c.path.endsWith('/reviews')).length };
  } finally {
    db.close();
    if (previous === undefined) delete process.env.REVIEW_VOICE_DATA_DIR;
    else process.env.REVIEW_VOICE_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const inlineBy = (id, login) => (body) => ({ id, user: { login }, path: 'src/cart.ts', line: 12, body, created_at: '2099-01-01T00:00:00Z', html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r${id}` });

test('#598: post --recheck-thread skips the baseline claim\'s own comment, and still refuses on another saying it', async () => {
  const own = await postBaselineFinding((body) => [inlineBy(900, BOT)(body)]);
  assert.equal(own.exitCode, 0, JSON.stringify(own.output));
  assert.equal(own.posts, 1);
  const other = await postBaselineFinding((body) => [inlineBy(900, BOT)(body), inlineBy(901, 'a-colleague')(body)]);
  assert.equal(other.exitCode, 8, JSON.stringify(other.output));
  assert.deepEqual(other.output.findings.map((f) => f.raisedBy), ['a-colleague']);
  assert.equal(other.posts, 0);
});

test('#598: a baseline login ending in [bot] matches only that bot, and one without the suffix matches either form', async () => {
  assert.equal(isBaselineLogin('coderabbitai[bot]', 'CodeRabbitAI[bot]'), true);
  assert.equal(isBaselineLogin('coderabbitai', 'coderabbitai[bot]'), false, 'a person named foo is not foo[bot]');
  assert.equal(isBaselineLogin('coderabbitai[bot]', 'coderabbitai'), true);
  assert.equal(isBaselineLogin('CodeRabbitAI', 'coderabbitai'), true);
  assert.equal(isBaselineLogin('coderabbitai-x[bot]', 'coderabbitai'), false);

  const thread = [
    { id: 1, path: 'src/a.ts', line: 3, author: 'coderabbitai[bot]', body: 'The bot.', kind: 'review-comment' },
    { id: 2, path: 'src/a.ts', line: 4, author: 'coderabbitai', body: 'A person with the bot name.', kind: 'review-comment' },
  ];
  assert.deepEqual(baselineCandidates(thread, 'coderabbitai[bot]').map((c) => c.baseline_comment.id), [1]);
  assert.deepEqual(baselineCandidates(thread, 'coderabbitai').map((c) => c.baseline_comment.id), [1, 2]);

  // evaluate --baseline reads the same way: a person's comment is not the bot's.
  await withDb(async (db) => {
    recordReviewedRun(db);
    const base = fakeGitHub();
    const impl = async (url, init) => {
      const response = await base(url, init);
      if (new URL(String(url)).pathname !== `/repos/${REPO}/pulls/${PR}/comments`) return response;
      const all = await response.json();
      return json([...all, comment(709, 'coderabbitai', 'src/q.ts', 9)]);
    };
    const followed = (login) => checkOutcomes({ db, client: client(impl), allowlist: [REPO], since: SINCE, baseline: login, store: false }).then((r) => r.baselineFindings.map((b) => b.commentId).sort());
    assert.deepEqual(await followed('coderabbitai[bot]'), [701, 702, 703]);
    assert.deepEqual(await followed('coderabbitai'), [701, 702, 703, 709]);
  });
});
