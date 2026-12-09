/**
 * #594 (a, d), docs/adr/0048: a review claims its head with a `review-voice`
 * check run, a teammate's queue reads it, and `sync --team` pools the team's
 * posted reviews and their outcomes. GitHub is one fake that every simulated
 * reviewer shares, so a check run one creates is what the other reads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { ReviewWriter, WriteViolation } from '../plugins/review-voice/src/github/writer.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { defaultQueueConfig } from '../plugins/review-voice/src/queue/config.ts';
import { buildQueue } from '../plugins/review-voice/src/queue/queue.ts';
import { renderQueue } from '../plugins/review-voice/src/queue/command.ts';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';

const REPO = 'acme/web';
const PR = 7;
const NOW = new Date('2026-12-09T12:00:00Z');
const sha = (c) => c.repeat(40);
const HEAD = sha('a');
const OLD_HEAD = sha('b');
const minutesAgo = (minutes) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * One GitHub for the whole team. `checkRuns` maps a head to its check runs and
 * grows when a reviewer creates one; `as(login)` is that reviewer's view, which
 * differs only in who `/user` is. `failChecks` makes every check-runs read fail.
 * `refuseChecks` refuses creating one, as GitHub does for a personal token;
 * `labels` and `timeline` are the pull request's labels and their events, which
 * a label write and removal update; `failTimeline` makes the timeline read fail.
 */
function sharedGitHub({ checkRuns = {}, failChecks = false, refuseChecks = false, labels = [], timeline = [], failTimeline = false } = {}) {
  const calls = [];
  let nextId = 500;
  const pulls = { [PR]: { state: 'open', draft: false, created_at: '2026-12-01T00:00:00Z', title: 'A change', body: '', head: { sha: HEAD }, base: { sha: sha('f') }, user: { login: 'an-author', type: 'User' }, assignees: [], labels } };
  const as = (login) => {
    const impl = async (url, init = {}) => {
      const parsed = new URL(String(url));
      const method = init.method ?? 'GET';
      calls.push({ login, method, path: parsed.pathname, query: parsed.search, body: init.body === undefined ? undefined : JSON.parse(init.body) });
      if (parsed.pathname === '/user') return json({ login });
      if (method === 'POST' && parsed.pathname === `/repos/${REPO}/check-runs`) {
        if (refuseChecks) return json({ message: 'Resource not accessible by personal access token' }, 403);
        const body = JSON.parse(init.body);
        const run = { id: nextId++, name: body.name, status: body.status, conclusion: null, started_at: NOW.toISOString(), output: body.output };
        (checkRuns[body.head_sha] ??= []).push(run);
        return json(run, 201);
      }
      const patch = new RegExp(`^/repos/${REPO}/check-runs/(\\d+)$`).exec(parsed.pathname);
      if (method === 'PATCH' && patch) {
        const run = Object.values(checkRuns).flat().find((r) => r.id === Number(patch[1]));
        Object.assign(run, JSON.parse(init.body));
        return json(run);
      }
      if (method === 'POST' && parsed.pathname === `/repos/${REPO}/issues/${PR}/labels`) {
        for (const name of JSON.parse(init.body).labels) {
          labels.push({ name });
          timeline.push({ event: 'labeled', created_at: NOW.toISOString(), label: { name } });
        }
        return json(labels);
      }
      const removal = new RegExp(`^/repos/${REPO}/issues/${PR}/labels/(.+)$`).exec(parsed.pathname);
      if (method === 'DELETE' && removal) {
        const name = decodeURIComponent(removal[1]);
        const at = labels.findIndex((label) => label.name === name);
        if (at < 0) return json({ message: 'Label does not exist' }, 404);
        labels.splice(at, 1);
        return new Response(null, { status: 204 });
      }
      if (parsed.pathname === `/repos/${REPO}/issues/${PR}/timeline`) return failTimeline ? json({ message: 'Server Error' }, 500) : json(timeline);
      if (parsed.pathname === '/search/issues') {
        const q = parsed.searchParams.get('q');
        const items = q.includes('user-review-requested:@me') ? [{ number: PR, repository_url: `https://api.github.com/repos/${REPO}`, pull_request: {} }] : [];
        return json({ total_count: items.length, incomplete_results: false, items });
      }
      const checks = new RegExp(`^/repos/${REPO}/commits/([0-9a-f]{40})/check-runs$`).exec(parsed.pathname);
      if (checks) {
        if (failChecks) return json({ message: 'Server Error' }, 500);
        const named = (checkRuns[checks[1]] ?? []).filter((run) => run.name === parsed.searchParams.get('check_name'));
        return json({ total_count: named.length, check_runs: named });
      }
      if (parsed.pathname === `/repos/${REPO}/pulls/${PR}`) return json(pulls[PR]);
      if (parsed.pathname.endsWith('/reviews')) return json([]);
      return new Response('not found', { status: 404 });
    };
    return impl;
  };
  return { as, calls, checkRuns, labels, timeline };
}

const client = (impl) => new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: impl, sleep: async () => {} });
const queueConfig = (overrides = {}) => ({ ...defaultQueueConfig(), sources: ['requested'], ...overrides });

async function queueAs(github, login, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-594-q-'));
  const db = openDatabase(join(dir, 'review-voice.db'));
  try {
    return await buildQueue({ client: client(github.as(login)), db, config: queueConfig(overrides), me: login, now: NOW });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const actions = (result) => result.entries.map((e) => `${e.action.kind}${e.action.login ? ` ${e.action.login}` : ''}${e.action.note ? ` (${e.action.note})` : ''}`);

/** Runs a command in this process with its own store, config and GitHub view, restoring the environment after. */
async function cli(argv, { fetchImpl, data, config }) {
  const saved = { REVIEW_VOICE_DATA_DIR: process.env.REVIEW_VOICE_DATA_DIR, REVIEW_VOICE_CONFIG: process.env.REVIEW_VOICE_CONFIG, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  Object.assign(process.env, { REVIEW_VOICE_DATA_DIR: data, REVIEW_VOICE_CONFIG: config, GITHUB_TOKEN: 't' });
  try {
    return await runInProcess(argv, { fetchImpl });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function machine(t, configText) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-594-m-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.yaml');
  writeFileSync(config, configText);
  mkdirSync(join(dir, 'data'));
  return { config, data: join(dir, 'data') };
}

// --- 4a: claims ---

test('#594: two reviewers queue the same pull request; the second sees the first one\'s claim, and its own claim holds nobody back', async (t) => {
  const github = sharedGitHub();
  // Both see it as a review before anyone claims it.
  assert.deepEqual(actions(await queueAs(github, 'alice')), ['review']);
  assert.deepEqual(actions(await queueAs(github, 'bob')), ['review']);

  // Alice starts `review --pr --post`: its first step is `claim` on her machine.
  const alice = machine(t, 'writes:\n  github_posting_enabled: true\n');
  const claimed = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--head', HEAD], { fetchImpl: github.as('alice'), ...alice });
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.deepEqual(JSON.parse(claimed.stdout), { status: 'claimed', id: 500, login: 'alice' });
  const [run] = github.checkRuns[HEAD];
  assert.deepEqual([run.name, run.status, run.output.title], ['review-voice', 'in_progress', 'claimed by alice']);

  const bobs = await queueAs(github, 'bob');
  assert.deepEqual(actions(bobs), ['claimed alice']);
  assert.match(renderQueue(bobs), /^CLAIMED acme\/web#7 aaaaaaa @an-author \[requested\] \(claimed-by alice\)$/m);
  assert.deepEqual(bobs.notReached, [], 'a claimed entry takes no max_per_pass slot');
  assert.deepEqual(actions(await queueAs(github, 'alice')), ['review'], "alice's own claim is not a skip for her");
  // One check-runs read per entry the pass would review, at its head.
  const reads = github.calls.filter((c) => c.login === 'bob' && c.path.endsWith('/check-runs'));
  assert.deepEqual(reads.map((c) => [c.path, new URLSearchParams(c.query).get('check_name')]).slice(-1), [[`/repos/${REPO}/commits/${HEAD}/check-runs`, 'review-voice']]);

  // The review ends: the run is completed and still claims the head.
  const ended = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--end', '500', '--login', 'alice', '--conclusion', 'neutral'], { fetchImpl: github.as('alice'), ...alice });
  assert.equal(ended.code, 0, ended.stderr);
  assert.deepEqual([run.status, run.conclusion, run.output.title], ['completed', 'neutral', 'claimed by alice']);
  assert.deepEqual(actions(await queueAs(github, 'bob')), ['claimed alice']);
});

test('#594: --include-claimed lists the claimed pull request for review, with the claim as its note', async () => {
  const github = sharedGitHub({ checkRuns: { [HEAD]: [{ id: 1, name: 'review-voice', status: 'in_progress', conclusion: null, started_at: minutesAgo(5), output: { title: 'claimed by alice' } }] } });
  assert.deepEqual(actions(await queueAs(github, 'bob', { includeClaimed: true })), ['review (claimed-by alice)']);
  const result = await queueAs(github, 'bob', { includeClaimed: true, maxPerPass: 1 });
  assert.equal(result.entries[0].action.kind, 'review', 'listed as a review, so it counts toward max_per_pass');
});

test('#594: a claim in progress past queue.claim_ttl_minutes, and a cancelled one, are ignored', async () => {
  const inProgress = (minutes) => ({ id: 1, name: 'review-voice', status: 'in_progress', conclusion: null, started_at: minutesAgo(minutes), output: { title: 'claimed by alice' } });
  assert.deepEqual(actions(await queueAs(sharedGitHub({ checkRuns: { [HEAD]: [inProgress(61)] } }), 'bob')), ['review'], 'default ttl 60');
  assert.deepEqual(actions(await queueAs(sharedGitHub({ checkRuns: { [HEAD]: [inProgress(59)] } }), 'bob')), ['claimed alice']);
  assert.deepEqual(actions(await queueAs(sharedGitHub({ checkRuns: { [HEAD]: [inProgress(59)] } }), 'bob', { claimTtlMinutes: 30 })), ['review']);
  // A review that stopped before recording anything cancels its claim; one that finished long ago still claims.
  const cancelled = { ...inProgress(5), status: 'completed', conclusion: 'cancelled' };
  const finished = { ...inProgress(600), status: 'completed', conclusion: 'neutral' };
  assert.deepEqual(actions(await queueAs(sharedGitHub({ checkRuns: { [HEAD]: [cancelled] } }), 'bob')), ['review']);
  assert.deepEqual(actions(await queueAs(sharedGitHub({ checkRuns: { [HEAD]: [finished] } }), 'bob')), ['claimed alice']);
  // Another app's check run of another name, or a title that names no login, claims nothing.
  const other = { ...finished, name: 'build', output: { title: 'claimed by alice' } };
  const untitled = { ...finished, output: { title: 'Review Voice' } };
  assert.deepEqual(actions(await queueAs(sharedGitHub({ checkRuns: { [HEAD]: [other, untitled] } }), 'bob')), ['review']);
});

test('#594: a completed claim at an older head is not a claim on the current head', async () => {
  const github = sharedGitHub({ checkRuns: { [OLD_HEAD]: [{ id: 1, name: 'review-voice', status: 'completed', conclusion: 'neutral', started_at: minutesAgo(5), output: { title: 'claimed by alice' } }] } });
  assert.deepEqual(actions(await queueAs(github, 'bob')), ['review']);
  assert.ok(!github.calls.some((c) => c.path.includes(OLD_HEAD)), 'only the current head is read');
});

test('#594: a check-runs read that fails does not abort the pass; the entry is a review, noted', async () => {
  const github = sharedGitHub({ failChecks: true });
  const result = await queueAs(github, 'bob');
  assert.deepEqual(actions(result), ['review (claims not read)']);
  assert.match(renderQueue(result), /^REVIEW acme\/web#7 .* \(claims not read\)$/m);
});

test('#594: claim writes nothing with posting off, and the writer admits only the claim\'s exact check-run requests', async (t) => {
  const github = sharedGitHub();
  const off = machine(t, 'writes:\n  github_posting_enabled: false\n');
  const skipped = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--head', HEAD], { fetchImpl: github.as('alice'), ...off });
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.equal(JSON.parse(skipped.stdout).status, 'skipped');
  assert.ok(!github.calls.some((c) => c.method !== 'GET'));

  const writer = new ReviewWriter({ allowlist: [REPO], token: 't', fetchImpl: github.as('alice') });
  const good = { name: 'review-voice', head_sha: HEAD, status: 'in_progress', output: { title: 'claimed by alice', summary: 's' } };
  for (const [method, path, body] of [
    ['POST', `/repos/${REPO}/check-runs`, { ...good, name: 'build' }],
    ['POST', `/repos/${REPO}/check-runs`, { ...good, status: 'completed', conclusion: 'success' }],
    ['POST', `/repos/${REPO}/check-runs`, { ...good, head_sha: 'abc' }],
    ['POST', `/repos/${REPO}/check-runs`, { ...good, output: { title: 'Looks good', summary: 's' } }],
    ['POST', `/repos/${REPO}/check-runs/5`, good],
    ['PATCH', `/repos/${REPO}/check-runs/5`, { status: 'completed', conclusion: 'success', output: good.output }],
    ['PATCH', `/repos/${REPO}/check-runs/5`, { status: 'completed', conclusion: 'neutral', output: good.output, name: 'build' }],
    ['PATCH', `/repos/${REPO}/check-runs`, { status: 'completed', conclusion: 'neutral', output: good.output }],
    ['PATCH', `/repos/${REPO}/pulls/${PR}/reviews`, { status: 'completed', conclusion: 'neutral', output: good.output }],
    ['PATCH', `/repos/${REPO}/check-runs/5/rerequest`, { status: 'completed', conclusion: 'neutral', output: good.output }],
    ['PUT', `/repos/${REPO}/check-runs/5`, { status: 'completed', conclusion: 'neutral', output: good.output }],
  ]) {
    await assert.rejects(() => writer.request(method, path, body), WriteViolation, `${method} ${path} ${JSON.stringify(body)}`);
  }
  assert.ok(!github.calls.some((c) => c.method !== 'GET'), 'nothing refused reached the network');
});

test('#594: a refused check run falls back to a claim label a teammate\'s queue sees, removed when the review ends', async (t) => {
  const github = sharedGitHub({ refuseChecks: true });
  assert.deepEqual(actions(await queueAs(github, 'bob')), ['review']);
  assert.ok(!github.calls.some((c) => c.path.endsWith('/timeline')), 'no claim label, so no timeline read');

  const alice = machine(t, 'writes:\n  github_posting_enabled: true\n');
  const claimed = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--head', HEAD], { fetchImpl: github.as('alice'), ...alice });
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.deepEqual(JSON.parse(claimed.stdout), { status: 'claimed', label: 'review-voice:claimed-by:alice', login: 'alice' });
  const writes = () => github.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.path, c.body]);
  assert.deepEqual(writes(), [
    ['POST', `/repos/${REPO}/check-runs`, { name: 'review-voice', head_sha: HEAD, status: 'in_progress', output: { title: 'claimed by alice', summary: `Review Voice is reviewing #${PR} at this head for alice.` } }],
    ['POST', `/repos/${REPO}/issues/${PR}/labels`, { labels: ['review-voice:claimed-by:alice'] }],
  ]);

  const bobs = await queueAs(github, 'bob');
  assert.deepEqual(actions(bobs), ['claimed alice']);
  assert.match(renderQueue(bobs), /^CLAIMED acme\/web#7 .*\(claimed-by alice\)$/m);
  assert.deepEqual(actions(await queueAs(github, 'alice')), ['review'], "alice's own label is not a skip for her");

  const ended = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--end-label', '--login', 'alice'], { fetchImpl: github.as('alice'), ...alice });
  assert.equal(ended.code, 0, ended.stderr);
  assert.deepEqual(writes().at(-1), ['DELETE', `/repos/${REPO}/issues/${PR}/labels/review-voice%3Aclaimed-by%3Aalice`, undefined]);
  assert.deepEqual(github.labels, []);
  assert.deepEqual(actions(await queueAs(github, 'bob')), ['review']);
  // Removed already, by hand: nothing left to complete, and no error.
  const again = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--end-label', '--login', 'alice'], { fetchImpl: github.as('alice'), ...alice });
  assert.equal(again.code, 0, again.stderr);

  // Posting off: neither the check run nor the label is written.
  const quiet = sharedGitHub({ refuseChecks: true });
  const off = machine(t, 'writes:\n  github_posting_enabled: false\n');
  const skipped = await cli(['claim', '--repository', REPO, '--pr', String(PR), '--head', HEAD], { fetchImpl: quiet.as('alice'), ...off });
  assert.equal(JSON.parse(skipped.stdout).status, 'skipped');
  assert.ok(!quiet.calls.some((c) => c.method !== 'GET'));
});

test('#594: a claim label is a claim only inside queue.claim_ttl_minutes of its labeled event, by another login, with a readable timeline', async () => {
  const label = (login, minutes) => ({
    labels: [{ name: `review-voice:claimed-by:${login}` }],
    timeline: [{ event: 'labeled', created_at: minutesAgo(minutes), label: { name: `review-voice:claimed-by:${login}` } }, { event: 'commented', created_at: minutesAgo(1) }],
  });
  assert.deepEqual(actions(await queueAs(sharedGitHub(label('alice', 59)), 'bob')), ['claimed alice']);
  assert.deepEqual(actions(await queueAs(sharedGitHub(label('alice', 61)), 'bob')), ['review'], 'default ttl 60');
  assert.deepEqual(actions(await queueAs(sharedGitHub(label('alice', 59)), 'bob', { claimTtlMinutes: 30 })), ['review']);
  assert.deepEqual(actions(await queueAs(sharedGitHub(label('alice', 59)), 'bob', { includeClaimed: true })), ['review (claimed-by alice)']);
  // Re-added later: the latest labeled event counts.
  const relabelled = label('alice', 200);
  relabelled.timeline.push({ event: 'labeled', created_at: minutesAgo(10), label: { name: 'review-voice:claimed-by:alice' } });
  assert.deepEqual(actions(await queueAs(sharedGitHub(relabelled), 'bob')), ['claimed alice']);
  // Bob's own label, or a label with no labeled event, claims nothing; bob's own is not even timed.
  const own = sharedGitHub(label('bob', 5));
  assert.deepEqual(actions(await queueAs(own, 'bob')), ['review']);
  assert.ok(!own.calls.some((c) => c.path.endsWith('/timeline')));
  assert.deepEqual(actions(await queueAs(sharedGitHub({ ...label('alice', 5), timeline: [] }), 'bob')), ['review']);
  // An unreadable timeline is no claim, noted.
  const failed = await queueAs(sharedGitHub({ ...label('alice', 5), failTimeline: true }), 'bob');
  assert.deepEqual(actions(failed), ['review (claim labels not read)']);
});

test('#594: the writer removes only its own claim label, with no body', async () => {
  const github = sharedGitHub();
  const writer = new ReviewWriter({ allowlist: [REPO], token: 't', fetchImpl: github.as('alice') });
  for (const [method, path, body] of [
    ['DELETE', `/repos/${REPO}/issues/${PR}/labels/bug`, undefined],
    ['DELETE', `/repos/${REPO}/issues/${PR}/labels`, undefined],
    ['DELETE', `/repos/${REPO}/issues/${PR}/labels/review-voice%3Aclaimed-by%3Aalice`, { labels: [] }],
    ['DELETE', `/repos/${REPO}/issues/${PR}/labels/review-voice%3Aclaimed-by%3Aalice%2Fx`, undefined],
    ['DELETE', `/repos/${REPO}/pulls/${PR}/reviews`, undefined],
    ['DELETE', `/repos/${REPO}/check-runs/5`, undefined],
  ]) {
    await assert.rejects(() => writer.request(method, path, body), WriteViolation, `${method} ${path}`);
  }
  assert.ok(!github.calls.some((c) => c.method !== 'GET'), 'nothing refused reached the network');
});

// --- 4d: sync --team ---

const finding = (id, login, review, path, line, text) => ({ id, path, line, original_line: line, body: `**minor** - ${text}`, user: { login }, pull_request_review_id: review });

/** Alice's and bob's posted reviews on one pull request, with the author's answers, as GitHub keeps them. */
function teamGitHub() {
  const fromAlice = finding(301, 'alice', 900, 'src/a.ts', 5, 'The total ignores the discount for carts.');
  const fromBob = finding(302, 'bob', 901, 'src/b.ts', 9, 'The cache key leaves out the locale.');
  const fromCarol = finding(303, 'carol', 902, 'src/c.ts', 2, 'Not on the team list.');
  const replies = [
    { id: 401, in_reply_to_id: 301, user: { login: 'an-author' }, body: 'Agreed, fixed in the next commit.', created_at: '2026-12-08T10:00:00Z' },
    { id: 402, in_reply_to_id: 302, user: { login: 'an-author' }, body: 'Not a bug: the locale is in the path already.', created_at: '2026-12-08T10:05:00Z' },
  ];
  return async (url) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    if (path === '/graphql') {
      const nodes = [fromAlice, fromBob].map((c) => ({ isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: c.id }] } }));
      return json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } } });
    }
    if (path === `/repos/${REPO}/pulls`) return json([{ number: PR, updated_at: new Date().toISOString() }]);
    if (path === `/repos/${REPO}/pulls/${PR}`) return json({ head: { sha: sha('c') } });
    if (path === `/repos/${REPO}/pulls/${PR}/reviews`) {
      return json([
        { id: 900, state: 'COMMENTED', commit_id: HEAD, user: { login: 'alice' } },
        { id: 901, state: 'COMMENTED', commit_id: HEAD, user: { login: 'bob' } },
        { id: 902, state: 'COMMENTED', commit_id: HEAD, user: { login: 'carol' } },
      ]);
    }
    if (path === `/repos/${REPO}/pulls/${PR}/comments`) return json([fromAlice, fromBob, fromCarol, ...replies]);
    const perReview = /\/reviews\/(\d+)\/comments$/.exec(path);
    if (perReview) return json([fromAlice, fromBob, fromCarol].filter((c) => c.pull_request_review_id === Number(perReview[1])));
    if (path.includes('/compare/')) return json({ files: [{ filename: 'src/a.ts', patch: '@@ -3,5 +3,5 @@\n x\n x\n-old\n+new\n x\n x' }] });
    if (path === '/user') return json({ login: 'someone' });
    return new Response('not found', { status: 404 });
  };
}

const teamConfig = (owner, team = '[alice, bob]') => `identity:\n  owner_reviewer: ${owner}\n  team_reviewers: ${team}\nrepositories:\n  include: [${REPO}]\n`;

function storeCounts(data) {
  const db = openDatabase(join(data, 'review-voice.db'));
  try {
    const n = (sql) => db.prepare(sql).get().n;
    return { runs: n('SELECT COUNT(*) AS n FROM review_runs'), outcomes: n('SELECT COUNT(*) AS n FROM finding_outcomes'), sent: n(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'review_post_sent'`) };
  } finally {
    db.close();
  }
}

test('#594: sync --team records every listed login\'s reviews and outcomes, so evaluate shows the same precision on both machines', async (t) => {
  // Run inside a git repository, as a person would; the config itself comes from REVIEW_VOICE_CONFIG.
  const repo = mkdtempSync(join(tmpdir(), 'rv-594-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const cwd = process.cwd();
  process.chdir(repo);
  t.after(() => process.chdir(cwd));

  const alice = machine(t, teamConfig('alice'));
  const bob = machine(t, teamConfig('bob'));
  const before = await cli(['evaluate', '--json'], { fetchImpl: teamGitHub(), ...alice });
  assert.equal(before.code, 0, before.stderr);

  for (const m of [alice, bob]) {
    const synced = await cli(['sync', '--team'], { fetchImpl: teamGitHub(), ...m });
    assert.equal(synced.code, 0, synced.stderr);
    const out = JSON.parse(synced.stdout);
    assert.deepEqual(out.team, ['alice', 'bob']);
    assert.deepEqual(out.recovered.map((r) => r.reviewId).sort(), [900, 901], "carol is not on the team, so her review is not recorded");
    assert.equal(out.outcomes, 2, synced.stderr);
  }
  assert.deepEqual(storeCounts(alice.data), { runs: 2, outcomes: 2, sent: 2 });
  assert.deepEqual(storeCounts(bob.data), storeCounts(alice.data));

  // A second sync records nothing twice.
  const again = await cli(['sync', '--team'], { fetchImpl: teamGitHub(), ...alice });
  assert.deepEqual(JSON.parse(again.stdout).recovered, []);
  assert.deepEqual(storeCounts(alice.data), { runs: 2, outcomes: 2, sent: 2 });

  const metrics = async (m) => {
    const result = await cli(['evaluate', '--json'], { fetchImpl: teamGitHub(), ...m });
    assert.equal(result.code, 0, result.stderr);
    return Object.fromEntries(JSON.parse(result.stdout).metrics.filter((x) => /^posted_|precision/.test(x.name)).map((x) => [x.name, x.value]));
  };
  const onAlice = await metrics(alice);
  assert.deepEqual(await metrics(bob), onAlice);
  assert.equal(onAlice.posted_fixed_rate, 0.5, JSON.stringify(onAlice));
  assert.equal(onAlice.posted_dismissed_rate, 0.5, JSON.stringify(onAlice));
  assert.notDeepEqual(
    Object.fromEntries(JSON.parse(before.stdout).metrics.filter((x) => /^posted_/.test(x.name)).map((x) => [x.name, x.value])),
    onAlice,
    'before the sync the store had none of it',
  );

  // purge --all removes the runs and outcomes the sync added, as it does any recovered run; audit rows stay for retention.
  const purged = await cli(['purge', '--all', '--confirm'], { fetchImpl: teamGitHub(), ...alice });
  assert.equal(purged.code, 0, purged.stderr);
  const { runs, outcomes } = storeCounts(alice.data);
  assert.deepEqual({ runs, outcomes }, { runs: 0, outcomes: 0 });
});

test('#594: sync --team needs identity.team_reviewers, and an invalid one warns and is ignored', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-594-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const cwd = process.cwd();
  process.chdir(repo);
  t.after(() => process.chdir(cwd));

  for (const team of ['oops', '[alice, 3]', '["not a login"]']) {
    const m = machine(t, teamConfig('alice', team));
    const saved = process.env.REVIEW_VOICE_CONFIG;
    process.env.REVIEW_VOICE_CONFIG = m.config;
    try {
      const config = loadConfig(repo);
      assert.deepEqual(config.teamReviewers, [], team);
      assert.ok(config.warnings.includes('identity.team_reviewers must be a list of GitHub logins; ignoring it.'), config.warnings.join('\n'));
    } finally {
      if (saved === undefined) delete process.env.REVIEW_VOICE_CONFIG;
      else process.env.REVIEW_VOICE_CONFIG = saved;
    }
    const result = await cli(['sync', '--team'], { fetchImpl: teamGitHub(), ...m });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /sync --team needs identity\.team_reviewers/);
  }
});
