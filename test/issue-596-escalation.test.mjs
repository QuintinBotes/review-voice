/**
 * Issue 596: when the approval cap (ADRs 0012, 0020) holds a change for a
 * person, the verdict names who, by rule only. `review.human_review.route`
 * matches paths, signals, labels or fired lenses, first match in file order;
 * `route_fallback: codeowners` names the CODEOWNERS owners at the base of the
 * files that tripped the cap. With `writes.request_reviewers_enabled`, a
 * confirmed post also requests them, users and teams split.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';
import { reportText, runReview } from '../plugins/review-voice/src/review/driver.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { ReviewWriter, WriteViolation } from '../plugins/review-voice/src/github/writer.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';

const REPO = 'acme/api';
const PR = 21;
const NO_BASELINE = join(tmpdir(), 'rv-no-such-baseline.yaml');
delete process.env.REVIEW_VOICE_CONFIG;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const MIGRATION = 'db/migrations/002_add_refunds.sql';
const APP_BASE = 'export function refund(user) {\n  if (!user.isAdmin) throw new Error("denied");\n  return 1;\n}\n';
// Removes the admin check: a removed-controls signal on a file no sensitive path names.
const APP_HEAD = 'export function refund(user) {\n  return 1;\n}\n';
const CODEOWNERS = '* @acme/web\n/db/ @acme/data @dba-lead @an-author @other/ops dba@example.com\n';

const LENS = [
  '---',
  'id: authz-checks',
  'version: 1',
  'category: security',
  'triggers:',
  "  paths: ['db/**']",
  '---',
  'Does the change widen who may refund?',
  '',
].join('\n');

const config = (human, writes = '') =>
  ['writes:', '  github_posting_enabled: true', ...(writes === '' ? [] : [`  ${writes}`]), 'review:', '  human_review:', ...human.map((line) => `    ${line}`), ''].join('\n');

/** A clone whose base holds `baseFiles` and whose head applies `change`, with the patches GitHub would serve. Ends on main. */
function repository(t, change, baseFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-596-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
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
  write({ 'src/app.ts': APP_BASE, ...baseFiles });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', '-b', 'feature');
  write(change);
  git('add', '-A');
  git('commit', '-q', '-m', 'head');
  const head = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', 'main');
  const files = Object.keys(change).map((path) => {
    const patch = git('diff', base, head, '--', path);
    const body = patch.slice(patch.indexOf('@@'));
    const additions = body.split('\n').filter((line) => line.startsWith('+')).length;
    const deletions = body.split('\n').filter((line) => line.startsWith('-')).length;
    const status = path === 'src/app.ts' ? 'modified' : 'added';
    return {
      filename: path,
      status,
      additions,
      deletions,
      changes: additions + deletions,
      patch: body,
      contents_url: `https://api.github.com/repos/${REPO}/contents/${path}?ref=${head}`,
    };
  });
  return { dir, base, head, files };
}

/** GitHub as the commands read it, CODEOWNERS served only at the base commit; every request is kept with its body. */
function fakeGitHub(repo, labels = []) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    calls.push({ method, path: parsed.pathname, ref: parsed.searchParams.get('ref'), body: init.body === undefined ? null : JSON.parse(init.body) });
    if (method === 'POST' && parsed.pathname === '/graphql') {
      return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
    }
    if (method === 'POST' && parsed.pathname.endsWith('/requested_reviewers')) return json({ number: PR });
    if (method === 'POST') return json({ id: 9, html_url: `https://github.com/${REPO}/pull/${PR}#pullrequestreview-9`, state: 'COMMENTED' });
    if (parsed.pathname === `/repos/${REPO}/pulls/${PR}`) {
      return json({
        number: PR,
        title: 'Add refunds',
        body: '',
        user: { login: 'an-author' },
        labels: labels.map((name) => ({ id: 1, name })),
        head: { sha: repo.head, ref: 'feature' },
        base: { sha: repo.base, ref: 'main' },
        changed_files: repo.files.length,
        commits: 1,
        additions: 1,
        deletions: 1,
      });
    }
    if (parsed.pathname === `/repos/${REPO}/pulls/${PR}/files`) return json(repo.files);
    if (parsed.pathname === `/repos/${REPO}/contents/.github/CODEOWNERS` && parsed.searchParams.get('ref') === repo.base && repo.codeowners !== undefined) {
      return json({ type: 'file', encoding: 'base64', content: Buffer.from(repo.codeowners).toString('base64') });
    }
    if (parsed.pathname === '/user') return json({ login: 'your-github-login' });
    if (parsed.pathname.endsWith('/check-runs')) {
      return json({ total_count: 1, check_runs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2026-10-01T10:00:00Z' }] });
    }
    if (parsed.pathname.endsWith('/status')) return json({ state: 'success', total_count: 0, statuses: [] });
    if (/\/(comments|reviews|events)$/.test(parsed.pathname)) return json([]);
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

/** One review through the driver in the clone, with its own data directory and fake agents; returns the report, calls and audit rows. */
async function reviewed(t, { human, writes = '', change = { [MIGRATION]: 'CREATE TABLE refunds (id int);\n' }, base = {}, labels = [], post = false, analyst = { candidates: [] } }) {
  const repo = repository(t, change, { '.review-voice/config.yaml': config(human, writes), ...base });
  repo.codeowners = base['.github/CODEOWNERS'];
  const github = fakeGitHub(repo, labels);
  const fakeDir = mkdtempSync(join(tmpdir(), 'rv-596-fakes-'));
  const data = mkdtempSync(join(tmpdir(), 'rv-596-data-'));
  t.after(() => rmSync(fakeDir, { recursive: true, force: true }));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeFileSync(join(fakeDir, 'diff-analyst.1.json'), JSON.stringify({ output: analyst }));
  const saved = { cwd: process.cwd(), env: { ...process.env } };
  process.chdir(repo.dir);
  Object.assign(process.env, { REVIEW_VOICE_DATA_DIR: data, REVIEW_VOICE_FAKE_AGENTS: fakeDir, GITHUB_TOKEN: 't' });
  try {
    const report = await runReview(
      { repository: REPO, pullNumber: PR, post, out: null, since: null, full: false },
      {
        command: (argv, stdin) => runInProcess(argv, { stdin, fetchImpl: github }),
        client: new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: github, sleep: async () => {} }),
      },
    );
    const db = openDatabase(join(data, 'review-voice.db'));
    try {
      const audit = db.prepare("SELECT action, metadata_json FROM audit_events WHERE action LIKE 'review_post_reviewers_%'").all();
      return { repo, report, calls: github.calls, audit };
    } finally {
      db.close();
    }
  } finally {
    process.chdir(saved.cwd);
    for (const key of ['REVIEW_VOICE_DATA_DIR', 'REVIEW_VOICE_FAKE_AGENTS', 'GITHUB_TOKEN']) {
      if (saved.env[key] === undefined) delete process.env[key];
      else process.env[key] = saved.env[key];
    }
  }
}

const capped = (report) => {
  assert.equal(report.verdict?.complexity?.level, 'high', JSON.stringify(report.verdict ?? report.error));
  assert.equal(report.verdict.event, 'COMMENT', 'the cap held the approval');
};

test('a paths route names its owners and rule in the verdict JSON, and the report prints them', async (t) => {
  const { report } = await reviewed(t, { human: ["route: [{ paths: ['**/migrations/**'], owners: ['@acme/data-team'] }]"] });
  capped(report);
  assert.deepEqual(report.verdict.escalation, { owners: ['acme/data-team'], rule: 'review.human_review.route[0] (paths)' });
  assert.match(reportText(report), /^Escalated to acme\/data-team by review\.human_review\.route\[0\] \(paths\)$/m);
});

test('a signals route matches a removed control, after a route that does not match', async (t) => {
  const { report } = await reviewed(t, {
    human: ["route: [{ paths: ['billing/**'], owners: [acme/billing] }, { signals: [removed-controls], owners: [security-lead] }]"],
    change: { [MIGRATION]: 'CREATE TABLE refunds (id int);\n', 'src/app.ts': APP_HEAD },
  });
  capped(report);
  assert.deepEqual(report.verdict.escalation, { owners: ['security-lead'], rule: 'review.human_review.route[1] (signals)' });
});

test('a labels route matches a pull request label, ignoring case', async (t) => {
  const { report } = await reviewed(t, { human: ["route: [{ labels: ['risk:high'], owners: [acme/release] }]"], labels: ['Risk:High'] });
  capped(report);
  assert.deepEqual(report.verdict.escalation, { owners: ['acme/release'], rule: 'review.human_review.route[0] (labels)' });
});

test('a lenses route matches a lens the run selected', async (t) => {
  const { report } = await reviewed(t, {
    human: ['route: [{ lenses: [authz-checks], owners: [acme/security] }]'],
    base: { '.review-voice/lenses/authz-checks.md': LENS },
    analyst: { candidates: [], lens_checks: [{ lens_id: 'authz-checks', status: 'clear', line: 'No refund path is widened.' }] },
  });
  capped(report);
  assert.deepEqual(report.verdict.escalation, { owners: ['acme/security'], rule: 'review.human_review.route[0] (lenses)' });
});

test('with no route matching, the CODEOWNERS fallback names the base owners of the files that tripped the cap', async (t) => {
  const { report, calls, repo } = await reviewed(t, {
    human: ["route: [{ labels: ['risk:high'], owners: [acme/release] }]", 'route_fallback: codeowners'],
    change: { [MIGRATION]: 'CREATE TABLE refunds (id int);\n', 'src/app.ts': 'export function refund(user) {\n  if (!user.isAdmin) throw new Error("denied");\n  return 2;\n}\n' },
    base: { '.github/CODEOWNERS': CODEOWNERS },
  });
  capped(report);
  // The migration tripped the cap, so /db/'s owners are named, not src/app.ts's @acme/web; the email is no owner GitHub can ask.
  assert.deepEqual(report.verdict.escalation, { owners: ['acme/data', 'dba-lead', 'an-author', 'other/ops'], rule: 'review.human_review.route_fallback (codeowners)' });
  assert.ok(calls.some((call) => call.path === `/repos/${REPO}/contents/.github/CODEOWNERS` && call.ref === repo.base), 'read at the base commit');
});

test('with no route and no fallback, nobody is named and nothing extra is read', async (t) => {
  const { report, calls } = await reviewed(t, { human: ['cap_approval: true'] });
  capped(report);
  assert.equal(report.verdict.escalation, null);
  assert.deepEqual(calls.filter((call) => call.path.includes('/contents/')), []);
});

const FALLBACK = {
  human: ['route_fallback: codeowners'],
  base: { '.github/CODEOWNERS': CODEOWNERS },
  post: true,
};

test('with writes.request_reviewers_enabled off, the post requests nobody and the body names the rule with no mention', async (t) => {
  const { report, calls, audit } = await reviewed(t, FALLBACK);
  assert.equal(report.posted, true, `${report.error} ${JSON.stringify(report.notes)}`);
  assert.deepEqual(calls.filter((call) => call.path.endsWith('/requested_reviewers')), []);
  assert.deepEqual(audit, []);
  const body = calls.find((call) => call.method === 'POST' && call.path.endsWith('/reviews')).body.body;
  assert.match(body, /Escalated to `acme\/data`, `dba-lead`, `an-author`, `other\/ops` by `review\.human_review\.route_fallback \(codeowners\)`\./);
  assert.doesNotMatch(body, /@|migrations/, 'no owner is mentioned and no path is named');
});

test('with writes.request_reviewers_enabled on, the post makes one requested_reviewers call, users and teams split, and audits it', async (t) => {
  const { report, calls, audit } = await reviewed(t, { ...FALLBACK, writes: 'request_reviewers_enabled: true' });
  assert.equal(report.posted, true, `${report.error} ${JSON.stringify(report.notes)}`);
  const writes = calls.filter((call) => call.method === 'POST' && call.path !== '/graphql');
  assert.deepEqual(
    writes.map((call) => call.path),
    // The claim's check run comes first, as review --pr --post makes it before the first stage (#594).
    [`/repos/${REPO}/check-runs`, `/repos/${REPO}/pulls/${PR}/reviews`, `/repos/${REPO}/pulls/${PR}/requested_reviewers`],
  );
  // Another organisation's team is left out, as a slug alone would name acme's team of that name, and so is the
  // author, whom GitHub refuses the whole request for.
  assert.deepEqual(writes[2].body, { reviewers: ['dba-lead'], team_reviewers: ['data'] });
  assert.deepEqual(
    audit.map((row) => [row.action, JSON.parse(row.metadata_json)]),
    [['review_post_reviewers_requested', { reviewers: ['dba-lead'], team_reviewers: ['data'], rule: 'review.human_review.route_fallback (codeowners)', leftOut: ['other/ops', 'an-author'] }]],
  );
});

test('the writer requests reviewers only as { reviewers, team_reviewers } with names, to a pulls/<n>/requested_reviewers path', async () => {
  const sent = [];
  const writer = new ReviewWriter({ allowlist: [REPO], token: 't', fetchImpl: async (url, init) => (sent.push([String(url), init.body]), json({})) });
  const path = `/repos/${REPO}/pulls/${PR}/requested_reviewers`;
  for (const body of [{}, { reviewers: [] }, { reviewers: ['a'], extra: 1 }, { reviewers: ['@a'] }, { team_reviewers: [1] }, { reviewers: Array.from({ length: 16 }, (_, i) => `u${i}`) }, []]) {
    await assert.rejects(() => writer.request('POST', path, body), WriteViolation, JSON.stringify(body));
  }
  for (const bad of [`${path}/x`, `/repos/${REPO}/pulls/0/requested_reviewers`, `/repos/${REPO}/requested_reviewers`]) {
    await assert.rejects(() => writer.request('POST', bad, { reviewers: ['a'] }), WriteViolation, bad);
  }
  await assert.rejects(() => writer.request('DELETE', path, { reviewers: ['a'] }), WriteViolation);
  assert.equal(sent.length, 0);
  await writer.requestReviewers(REPO, PR, { reviewers: ['dba-lead'], team_reviewers: ['data'] });
  assert.deepEqual(sent, [[`https://api.github.com${path}`, JSON.stringify({ reviewers: ['dba-lead'], team_reviewers: ['data'] })]]);
});

test('invalid escalation settings warn and are ignored; a valid route beside them still loads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-596-config-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(
      join(dir, '.review-voice', 'config.yaml'),
      [
        'writes: { request_reviewers_enabled: "yes" }',
        'review:',
        '  human_review:',
        '    route_fallback: teams',
        '    route:',
        "      - { paths: ['**/migrations/**'], owners: [acme/data] }",
        "      - { paths: [db], labels: [x], owners: [a] }",
        '      - { owners: [a] }',
        '      - { signals: [vibes], owners: [a] }',
        "      - { lenses: [authz], owners: ['someone@example.com'] }",
        '      - { labels: x, owners: [a] }',
        '      - { labels: [x], owners: [a], bogus: 1 }',
        '',
      ].join('\n'),
    );
    const loaded = loadConfig(dir, NO_BASELINE);
    assert.deepEqual(loaded.warnings.sort(), [
      'review.human_review.route[1] must name exactly one of paths, signals, labels, lenses; dropping the route.',
      'review.human_review.route[2] must name exactly one of paths, signals, labels, lenses; dropping the route.',
      'review.human_review.route[3].signals must name signals from removed-controls, risk-markers, type-escapes, branch-growth, size-crossing; dropping the route.',
      'review.human_review.route[4].owners must be a list of logins or org/team names; dropping the route.',
      'review.human_review.route[5].labels must be a list of names; dropping the route.',
      'review.human_review.route[6].bogus is not a setting Review Voice reads; ignoring it.',
      'review.human_review.route_fallback must be codeowners or none; using none.',
      'writes.request_reviewers_enabled must be true or false; using false.',
    ]);
    assert.deepEqual(loaded.escalation, {
      route: [
        { kind: 'paths', values: ['**/migrations/**'], owners: ['acme/data'] },
        { kind: 'labels', values: ['x'], owners: ['a'] },
      ],
      fallback: null,
    });
    assert.equal(loaded.requestReviewersEnabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Action job summary prints the escalation line, and nothing when there is none', () => {
  const action = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8'));
  const script = action.runs.steps.find((step) => step.id === 'review').run;
  const line = script.split('\n').find((entry) => entry.includes('Escalated to: '));
  const program = /jq -r '(.*)' "\$report"/.exec(line)[1];
  const summary = (report) => execFileSync('jq', ['-r', program], { input: JSON.stringify(report), encoding: 'utf8' });
  const escalation = { owners: ['acme/data', 'dba-lead'], rule: 'review.human_review.route_fallback (codeowners)' };
  assert.match(summary({ verdict: { event: 'COMMENT', escalation } }), /^Verdict: COMMENT\nEscalated to: acme\/data, dba-lead by review\.human_review\.route_fallback \(codeowners\)\nFindings:/);
  assert.doesNotMatch(summary({ verdict: { event: 'COMMENT', escalation: null } }), /Escalated/);
});
