/**
 * Queue rules of #593 (docs/adr/0026 and 0038, amended): waiting for another
 * reviewer's review at the head (queue.wait_for_reviews_from), skipping what a
 * listed login or team member already reviewed at the head
 * (queue.skip.reviewed_at_head_by, with approved_at_head_by as its APPROVED
 * alias), and the ownership spread `queue --report` totals. Uses the fake
 * GitHub patterns of test/queue.test.mjs and test/issue-483-queue-relevance.test.mjs,
 * extended with the commit and team members reads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { ReviewWriter } from '../plugins/review-voice/src/github/writer.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { defaultQueueConfig, defaultRelevanceConfig } from '../plugins/review-voice/src/queue/config.ts';
import { buildQueue } from '../plugins/review-voice/src/queue/queue.ts';
import { queueCommand, renderQueue } from '../plugins/review-voice/src/queue/command.ts';
import { DEFAULT_VERDICT_POLICY } from '../plugins/review-voice/src/publish/verdict.ts';
import { defaultWatchConfig } from '../plugins/review-voice/src/watch/config.ts';
import { watchCommand } from '../plugins/review-voice/src/watch/command.ts';

const ME = 'your-github-login';
const BOT = 'some-review-bot[bot]';
const NOW = new Date('2026-10-25T12:00:00Z');
const sha = (c) => c.repeat(40);
const minutesAgo = (minutes) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const item = (repository, number) => ({ number, repository_url: `https://api.github.com/repos/${repository}`, pull_request: {} });

/**
 * A fake GitHub. `search` maps a source name (requested, team) to result
 * items; `pulls`, `files` and `reviews` are keyed `owner/repo#n`; `commits`
 * maps a head sha to its committer date; `members` maps `org/slug` to logins;
 * `codeowners` maps a repository to its CODEOWNERS text.
 */
function fakeGitHub({ search = {}, pulls = {}, files = {}, reviews = {}, commits = {}, members = {}, codeowners = {} } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    calls.push(`${method} ${parsed.pathname}`);
    if (parsed.pathname.endsWith('/graphql')) return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    if (method === 'POST') return json({ id: 1, html_url: 'https://example.invalid/review/1', state: 'APPROVED' });
    if (parsed.pathname === '/user') return json({ login: ME });
    if (parsed.pathname === '/search/issues') {
      const q = parsed.searchParams.get('q');
      const source = q.includes('user-review-requested:@me') ? 'requested' : q.includes('team-review-requested:') ? 'team' : 'none';
      const items = search[source] ?? [];
      return json({ total_count: items.length, incomplete_results: false, items });
    }
    const team = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/members$/.exec(parsed.pathname);
    if (team) return json((members[`${team[1]}/${team[2]}`] ?? []).map((login) => ({ login })));
    const commit = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})$/.exec(parsed.pathname);
    if (commit) {
      const date = commits[commit[1]];
      return date === undefined ? new Response('not found', { status: 404 }) : json({ sha: commit[1], commit: { committer: { date } } });
    }
    const contents = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(parsed.pathname);
    if (contents) {
      const text = decodeURIComponent(contents[2]) === '.github/CODEOWNERS' ? codeowners[contents[1]] : undefined;
      return text === undefined
        ? new Response('not found', { status: 404 })
        : json({ type: 'file', encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') });
    }
    const filesMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files$/.exec(parsed.pathname);
    if (filesMatch) return json(files[`${filesMatch[1]}#${filesMatch[2]}`] ?? []);
    const reviewMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/.exec(parsed.pathname);
    if (reviewMatch) return json(reviews[`${reviewMatch[1]}#${reviewMatch[2]}`] ?? []);
    const pullMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(parsed.pathname);
    if (pullMatch) {
      const found = pulls[`${pullMatch[1]}#${pullMatch[2]}`];
      return found === undefined ? new Response('not found', { status: 404 }) : json(found);
    }
    if (/\/(pulls|issues)\/\d+\/comments$/.test(parsed.pathname)) return json([]);
    if (parsed.pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
    if (parsed.pathname.endsWith('/status')) return json({ state: 'success', total_count: 0, statuses: [] });
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

const client = (impl) => new GitHubClient({ allowlist: ['acme/*'], allowGlobs: true, token: 't', fetchImpl: impl, sleep: async () => {} });

const pull = ({ head = sha('a'), author = 'alice', created = '2026-10-01T00:00:00Z' } = {}) => ({
  state: 'open',
  draft: false,
  created_at: created,
  title: 'A change',
  body: '',
  head: { sha: head },
  base: { sha: sha('f') },
  user: { login: author, type: 'User' },
  assignees: [],
});

const review = (login, state, head) => ({ state, commit_id: head, user: { login } });

const config = (overrides = {}, skip = {}) => {
  const base = defaultQueueConfig();
  return { ...base, ...overrides, skip: { ...base.skip, ...skip } };
};

function withDb(body) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-593-'));
  const path = join(dir, 'review-voice.db');
  const db = openDatabase(path);
  return Promise.resolve()
    .then(() => body(db, path, dir))
    .finally(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

const queue = (impl, db, cfg) => buildQueue({ client: client(impl), db, config: cfg, me: ME, now: NOW });

const summary = (result) =>
  result.entries.map(
    (e) =>
      `${e.action.kind}${e.action.rule ? `:${e.action.rule}` : ''}${e.action.note ? `:${e.action.note}` : ''} ${e.repository}#${e.pull}`,
  );

// --- 3a: waiting for another reviewer ---

test('wait_for_reviews_from: waiting names the login, waited-out after the limit, a review at the head clears it, one at an older head does not', async () => {
  const [h1, h2, h3, h4] = [sha('1'), sha('2'), sha('3'), sha('4')];
  const impl = fakeGitHub({
    search: { requested: [1, 2, 3, 4, 5, 6, 7].map((n) => item('acme/web', n)) },
    pulls: {
      'acme/web#1': pull({ head: h1 }),
      'acme/web#2': pull({ head: h2 }),
      'acme/web#3': pull({ head: h3 }),
      'acme/web#4': pull({ head: h4 }),
      // Its head commit cannot be read: waited out, never waiting for ever.
      'acme/web#5': pull({ head: sha('5') }),
      // The author sets the committer date: far in the future reads as unreadable; within clock skew it still waits.
      'acme/web#6': pull({ head: sha('6') }),
      'acme/web#7': pull({ head: sha('7') }),
    },
    // A bot's plain comment review counts as its review; one at an older head does not.
    reviews: { 'acme/web#3': [review('Some-Review-Bot[bot]', 'COMMENTED', h3)], 'acme/web#4': [review(BOT, 'COMMENTED', sha('9'))] },
    commits: { [h1]: minutesAgo(60), [h2]: minutesAgo(180), [h3]: minutesAgo(10), [h4]: minutesAgo(30), [sha('6')]: '2099-01-01T00:00:00Z', [sha('7')]: minutesAgo(-2) },
  });
  await withDb(async (db) => {
    const result = await queue(impl, db, config({ sources: ['requested'], waitForReviewsFrom: { logins: [BOT], maxWaitMinutes: 90 } }));
    assert.deepEqual(summary(result), [
      'wait acme/web#1',
      'review:waited-out acme/web#2',
      'review acme/web#3',
      'wait acme/web#4',
      'review:waited-out acme/web#5',
      'review:waited-out acme/web#6',
      'wait acme/web#7',
    ]);
    assert.deepEqual(result.entries[0].action, { kind: 'wait', logins: [BOT] });
    const lines = renderQueue(result).split('\n');
    assert.equal(lines[0], `WAITING acme/web#1 1111111 @alice [requested] (for ${BOT})`);
    assert.equal(lines[1], 'REVIEW acme/web#2 2222222 @alice [requested] (waited-out)');
    assert.equal(lines[2], 'REVIEW acme/web#3 3333333 @alice [requested]');
    // The head commit is read only for a pull request still waiting (its claim check runs are read, docs/adr/0048).
    assert.ok(!impl.calls.some((call) => call.endsWith(`/commits/${h3}`)));
    // A waiting entry is not a review, so it takes no max_per_pass slot.
    const capped = await queue(impl, db, config({ sources: ['requested'], maxPerPass: 1, waitForReviewsFrom: { logins: [BOT], maxWaitMinutes: 90 } }));
    assert.deepEqual(summary(capped), ['wait acme/web#1', 'review:waited-out acme/web#2', 'wait acme/web#4', 'wait acme/web#7']);
  });
});

test('watch: a waiting pull request is printed, never recorded, and reviewed on a later pass once the awaited review is in', async () => {
  const head = sha('a');
  const reviews = { 'acme/web#7': [] };
  const impl = fakeGitHub({ search: { requested: [item('acme/web', 7)] }, pulls: { 'acme/web#7': pull({ head }) }, reviews, commits: { [head]: minutesAgo(5) } });
  await withDb(async (_db, dbPath, dir) => {
    const source = join(dir, 'source-config.yaml');
    writeFileSync(source, 'watch: {}\n');
    const base = defaultQueueConfig();
    const settings = {
      allowlist: ['acme/*'],
      queue: { ...base, sources: ['requested'], waitForReviewsFrom: { logins: [BOT], maxWaitMinutes: 90 } },
      watch: defaultWatchConfig(),
      warnings: [],
      postingEnabled: true,
      ciGateChecks: [],
      ciRules: {},
      ownerReviewer: ME,
      verdictPolicy: { ...DEFAULT_VERDICT_POLICY },
    };
    const reviewCalls = [];
    const out = [];
    const err = [];
    const pass = () =>
      watchCommand(['--once'], {
        configSource: source,
        loadSettings: () => structuredClone(settings),
        client: (allowlist) => new GitHubClient({ allowlist, allowGlobs: true, token: 't', fetchImpl: impl, sleep: async () => {} }),
        writerFor: (allowlist) => new ReviewWriter({ allowlist, token: 't', fetchImpl: impl }),
        openDb: () => openDatabase(dbPath),
        dataDir: dir,
        review: async (args) => {
          reviewCalls.push(args);
          return { exitCode: 0, runId: null, event: null, reviewUrl: null, detail: null };
        },
        stopReview: () => {},
        prepareClone: (_repository, _number, cloneDir) => {
          if (!existsSync(join(cloneDir, '.git'))) {
            mkdirSync(cloneDir, { recursive: true });
            execFileSync('git', ['init', '-q', cloneDir]);
          }
        },
        now: () => NOW,
        sleep: async () => {},
        out: (text) => out.push(text),
        err: (text) => err.push(text),
      });
    const heads = () => {
      const db = openDatabase(dbPath);
      try {
        return db.prepare('SELECT status FROM watch_heads').all().map((row) => row.status);
      } finally {
        db.close();
      }
    };

    assert.equal(await pass(), 0, err.join('\n'));
    assert.match(out.join('\n'), new RegExp(`acme/web#7: wait \\(for ${BOT.replace(/[[\]]/g, '\\$&')}\\)`));
    assert.match(out.join('\n'), /1 entry: 1 waiting;/);
    assert.equal(reviewCalls.length, 0);
    assert.deepEqual(heads(), [], 'a waiting head is not remembered as done');

    assert.equal(await pass(), 0, err.join('\n'));
    assert.equal(reviewCalls.length, 0, 'still waiting on the second pass');

    reviews['acme/web#7'].push(review(BOT, 'COMMENTED', head));
    out.length = 0;
    assert.equal(await pass(), 0, err.join('\n'));
    assert.equal(reviewCalls.length, 1, 'reviewed once the awaited review is at the head');
    assert.deepEqual(heads(), ['reviewed']);
  });
});

// --- 3b: reviewed_at_head_by ---

test('reviewed_at_head_by skips a review in each configured state at the head, and none at an older head', async () => {
  const head = sha('c');
  const impl = fakeGitHub({
    search: { team: [1, 2, 3, 4, 5].map((n) => item('acme/web', n)) },
    pulls: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`acme/web#${n}`, pull({ head })])),
    reviews: {
      'acme/web#1': [review('carol', 'APPROVED', head)],
      'acme/web#2': [review('carol', 'CHANGES_REQUESTED', head)],
      'acme/web#3': [review('carol', 'COMMENTED', head)],
      'acme/web#4': [review('carol', 'APPROVED', sha('d')), review('carol', 'COMMENTED', sha('d'))],
      // A later request for changes withdraws an approval at the same head.
      'acme/web#5': [review('carol', 'APPROVED', head), review('carol', 'CHANGES_REQUESTED', head)],
    },
  });
  const run = (states) =>
    withDb(async (db) =>
      summary(
        await queue(
          impl,
          db,
          config({ sources: ['team'], teams: ['acme/platform'] }, { reviewedAtHeadBy: { logins: ['Carol'], teams: [], states, sources: ['team'] } }),
        ),
      ),
    );
  const skipped = (list) => list.filter((line) => line.startsWith('skip')).map((line) => line.split(' ')[1]);
  assert.deepEqual(skipped(await run(['APPROVED'])), ['acme/web#1']);
  assert.deepEqual(skipped(await run(['CHANGES_REQUESTED'])), ['acme/web#2', 'acme/web#5']);
  assert.deepEqual(skipped(await run(['COMMENTED'])), ['acme/web#3']);
  const all = await run(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);
  assert.deepEqual(all, [
    'skip:reviewed_at_head_by acme/web#1',
    'skip:reviewed_at_head_by acme/web#2',
    'skip:reviewed_at_head_by acme/web#3',
    'review acme/web#4',
    'skip:reviewed_at_head_by acme/web#5',
  ]);
});

test('reviewed_at_head_by with a team: members count, the author and the owner do not, membership is read once per pass, sources apply', async () => {
  const head = sha('e');
  const impl = fakeGitHub({
    search: { team: [1, 2, 3].map((n) => item('acme/web', n)), requested: [item('acme/web', 4)] },
    pulls: Object.fromEntries([1, 2, 3, 4].map((n) => [`acme/web#${n}`, pull({ head })])),
    members: { 'acme/platform': ['dave', 'alice', ME] },
    reviews: {
      'acme/web#1': [review('Dave', 'COMMENTED', head)],
      // The author's reply to a thread is a COMMENTED review of their own.
      'acme/web#2': [review('alice', 'COMMENTED', head)],
      'acme/web#3': [review(ME, 'COMMENTED', head)],
      'acme/web#4': [review('dave', 'APPROVED', head)],
    },
  });
  const rule = (sources) => ({ logins: [], teams: ['acme/platform'], states: ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'], sources });
  await withDb(async (db) => {
    const result = await queue(impl, db, config({ sources: ['requested', 'team'], teams: ['acme/platform'] }, { reviewedAtHeadBy: rule(['team']) }));
    assert.deepEqual(summary(result), ['skip:reviewed_at_head_by acme/web#1', 'review acme/web#2', 'review acme/web#3', 'review acme/web#4']);
    assert.equal(impl.calls.filter((call) => call.includes('/teams/platform/members')).length, 1);

    const both = await queue(impl, db, config({ sources: ['requested', 'team'], teams: ['acme/platform'] }, { reviewedAtHeadBy: rule(['team', 'requested']) }));
    assert.deepEqual(summary(both).at(-1), 'skip:reviewed_at_head_by acme/web#4');
  });
});

test('the old approved_at_head_by key behaves as before, beside reviewed_at_head_by', async () => {
  const head = sha('c');
  const impl = fakeGitHub({
    search: { team: [1, 2, 3].map((n) => item('acme/web', n)) },
    pulls: Object.fromEntries([1, 2, 3].map((n) => [`acme/web#${n}`, pull({ head })])),
    reviews: {
      'acme/web#1': [review('release-bot', 'APPROVED', head), review('release-bot', 'COMMENTED', head)],
      'acme/web#2': [review('release-bot', 'CHANGES_REQUESTED', head)],
      'acme/web#3': [review('carol', 'COMMENTED', head)],
    },
  });
  await withDb(async (db) => {
    const approvedOnly = config({ sources: ['team'], teams: ['acme/platform'] }, { approvedAtHeadBy: { logins: ['release-bot'], sources: ['team'] } });
    assert.deepEqual(summary(await queue(impl, db, approvedOnly)), ['skip:approved_at_head_by acme/web#1', 'review acme/web#2', 'review acme/web#3']);
    const both = config(
      { sources: ['team'], teams: ['acme/platform'] },
      {
        approvedAtHeadBy: { logins: ['release-bot'], sources: ['team'] },
        reviewedAtHeadBy: { logins: ['carol'], teams: [], states: ['COMMENTED'], sources: ['team'] },
      },
    );
    assert.deepEqual(summary(await queue(impl, db, both)), [
      'skip:approved_at_head_by acme/web#1',
      'review acme/web#2',
      'skip:reviewed_at_head_by acme/web#3',
    ]);
  });
});

test('the order of existing output is unchanged when the new rules decide nothing', async () => {
  const head = sha('a');
  const impl = fakeGitHub({
    search: { requested: [item('acme/web', 3), item('acme/api', 2), item('acme/web', 1)] },
    pulls: {
      'acme/web#3': pull({ head, created: '2026-10-02T00:00:00Z' }),
      'acme/api#2': pull({ head, created: '2026-10-01T00:00:00Z' }),
      'acme/web#1': pull({ head, created: '2026-10-01T00:00:00Z' }),
    },
    reviews: Object.fromEntries(['acme/web#3', 'acme/api#2', 'acme/web#1'].map((key) => [key, [review(BOT, 'COMMENTED', head)]])),
  });
  await withDb(async (db) => {
    const before = renderQueue(await queue(impl, db, config({ sources: ['requested'] })));
    const after = renderQueue(
      await queue(
        impl,
        db,
        config(
          { sources: ['requested'], waitForReviewsFrom: { logins: [BOT], maxWaitMinutes: 90 } },
          { reviewedAtHeadBy: { logins: ['nobody'], teams: [], states: ['APPROVED'], sources: ['team'] } },
        ),
      ),
    );
    assert.equal(after, before);
    assert.deepEqual(before.split('\n').slice(0, 3).map((line) => line.split(' ')[1]), ['acme/api#2', 'acme/web#1', 'acme/web#3']);
  });
});

// --- 3d: ownership spread ---

test('queue --report totals, per repository, the team-requested pull requests that touch mostly unowned code', async () => {
  const head = sha('a');
  const file = (filename, changes) => ({ filename, additions: changes, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' });
  const impl = fakeGitHub({
    search: { team: [item('acme/web', 1), item('acme/web', 2), item('acme/web', 3), item('acme/api', 4)], requested: [item('acme/web', 3)] },
    pulls: Object.fromEntries(['acme/web#1', 'acme/web#2', 'acme/web#3', 'acme/api#4'].map((key) => [key, pull({ head })])),
    codeowners: { 'acme/web': '/billing/ @acme/platform\n' },
    files: {
      // Share 0.10: mostly unowned, and below min_owned_share, so skipped as not relevant.
      'acme/web#1': [file('billing/a.ts', 10), file('web/b.ts', 90)],
      // Share 0.80: mostly owned.
      'acme/web#2': [file('billing/a.ts', 80), file('web/b.ts', 20)],
      // Team and personally requested: the relevance check does not run.
      'acme/web#3': [file('web/b.ts', 5)],
      // No CODEOWNERS in acme/api: the share is unknown.
      'acme/api#4': [file('src/x.ts', 5)],
    },
  });
  await withDb(async (_db, dbPath) => {
    const run = async (argv, queueConfig) => {
      const out = [];
      const err = [];
      const code = await queueCommand(argv, {
        config: { allowlist: ['acme/*'], queue: queueConfig, warnings: [] },
        client: (allowlist) => new GitHubClient({ allowlist, allowGlobs: true, token: 't', fetchImpl: impl, sleep: async () => {} }),
        openDb: () => openDatabase(dbPath),
        now: NOW,
        out: (text) => out.push(text),
        err: (text) => err.push(text),
      });
      assert.equal(code, 0, err.join('\n'));
      return out.join('\n');
    };
    const withRelevance = config({ sources: ['requested'], teams: ['acme/platform'], relevance: defaultRelevanceConfig(['acme/platform']) });

    const text = (await run(['--report'], withRelevance)).split('\n');
    assert.deepEqual(text.slice(-3), [
      'Ownership spread (team-requested pull requests; mostly unowned means an owned share below 0.50):',
      'acme/api: 0 of 1 mostly unowned, 1 share unknown, 0 not measured',
      'acme/web: 1 of 3 mostly unowned, 0 share unknown, 1 not measured',
    ]);
    // Without --report the output is the queue as before.
    assert.ok(!(await run([], withRelevance)).includes('Ownership spread'));

    const parsed = JSON.parse(await run(['--report', '--json'], withRelevance));
    assert.deepEqual(parsed.ownership, [
      { repository: 'acme/api', teamRequested: 1, mostlyUnowned: 0, unknown: 1, notMeasured: 0 },
      { repository: 'acme/web', teamRequested: 3, mostlyUnowned: 1, unknown: 0, notMeasured: 1 },
    ]);
    assert.equal(parsed.entries.find((entry) => entry.pull === 1).ownedShare, 0.1);
    assert.deepEqual(Object.keys(JSON.parse(await run(['--json'], withRelevance))), ['entries', 'notReached', 'outsideAllowlist', 'truncated']);

    const off = await run(['--report'], config({ sources: ['requested'], teams: ['acme/platform'] }));
    assert.match(off, /Ownership spread: queue\.relevance is not configured, so no owned share was measured\.$/);
  });
});

// --- configuration ---

test('the new keys load, and invalid values warn and are ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-593-config-'));
  try {
    mkdirSync(join(dir, '.review-voice'));
    const write = (lines) => writeFileSync(join(dir, '.review-voice', 'config.yaml'), ['repositories:', '  include: [acme/web]', ...lines].join('\n'));

    write([
      'queue:',
      '  wait_for_reviews_from: { logins: ["some-review-bot[bot]"], max_wait_minutes: 30 }',
      '  skip:',
      '    approved_at_head_by: { logins: [release-bot] }',
      '    reviewed_at_head_by: { logins: [carol], teams: [acme/platform], states: [APPROVED, COMMENTED], sources: [team, requested] }',
    ]);
    let loaded = loadConfig(dir);
    assert.deepEqual(loaded.warnings, []);
    assert.deepEqual(loaded.queue.waitForReviewsFrom, { logins: [BOT], maxWaitMinutes: 30 });
    assert.deepEqual(loaded.queue.skip.approvedAtHeadBy, { logins: ['release-bot'], sources: ['team'] });
    assert.deepEqual(loaded.queue.skip.reviewedAtHeadBy, {
      logins: ['carol'],
      teams: ['acme/platform'],
      states: ['APPROVED', 'COMMENTED'],
      sources: ['team', 'requested'],
    });

    write(['queue:', '  wait_for_reviews_from: { logins: [bot] }', '  skip:', '    reviewed_at_head_by: { logins: [carol] }']);
    loaded = loadConfig(dir);
    assert.deepEqual(loaded.queue.waitForReviewsFrom, { logins: ['bot'], maxWaitMinutes: 90 });
    assert.deepEqual(loaded.queue.skip.reviewedAtHeadBy.states, ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);
    assert.deepEqual(loaded.queue.skip.reviewedAtHeadBy.sources, ['team']);

    write([
      'queue:',
      '  wait_for_reviews_from: { logins: [bot, 7], max_wait_minutes: -5, bogus: 1 }',
      '  skip:',
      '    reviewed_at_head_by: { logins: [carol], teams: [acme, acme/ok], states: [APPROVED, DISMISSED], sources: [team, everywhere], bogus: 1 }',
    ]);
    loaded = loadConfig(dir);
    assert.deepEqual(loaded.queue.waitForReviewsFrom, { logins: ['bot'], maxWaitMinutes: 90 });
    assert.deepEqual(loaded.queue.skip.reviewedAtHeadBy, { logins: ['carol'], teams: ['acme/ok'], states: ['APPROVED'], sources: ['team'] });
    const warnings = loaded.warnings.join('\n');
    for (const fragment of [
      'queue.wait_for_reviews_from.logins: 7',
      'queue.wait_for_reviews_from.max_wait_minutes',
      'queue.wait_for_reviews_from.bogus',
      'queue.skip.reviewed_at_head_by.teams: "acme"',
      'queue.skip.reviewed_at_head_by.states: "DISMISSED"',
      'queue.skip.reviewed_at_head_by.sources: "everywhere"',
      'queue.skip.reviewed_at_head_by.bogus',
    ]) {
      assert.ok(warnings.includes(fragment), `${fragment} warned:\n${warnings}`);
    }

    write(['queue:', '  wait_for_reviews_from: [bot]', '  skip:', '    reviewed_at_head_by: true']);
    loaded = loadConfig(dir);
    assert.equal(loaded.queue.waitForReviewsFrom, undefined);
    assert.equal(loaded.queue.skip.reviewedAtHeadBy, undefined);
    assert.match(loaded.warnings.join('\n'), /queue\.wait_for_reviews_from must be a mapping/);
    assert.match(loaded.warnings.join('\n'), /queue\.skip\.reviewed_at_head_by must be a mapping/);

    write(['queue:', '  wait_for_reviews_from: { logins: [] }']);
    loaded = loadConfig(dir);
    assert.equal(loaded.queue.waitForReviewsFrom, undefined);
    assert.match(loaded.warnings.join('\n'), /queue\.wait_for_reviews_from must be a mapping with at least one login/);

    write([]);
    assert.deepEqual(loadConfig(dir).queue, defaultQueueConfig());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
