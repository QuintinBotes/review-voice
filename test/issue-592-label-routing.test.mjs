/**
 * Issue 592: routing by pull request label and CODEOWNERS, with no model
 * call. `diff --pr` keeps the labels from the pull request read it already
 * makes; `review.mode_by_label` chooses the mode (`--mode` still wins); a
 * lane's `when.labels` and a lens's `triggers.labels` and `triggers.owners`
 * fire from them; `review.label_rules` suggests a missing label, which a
 * confirmed post adds only under `writes.labels_enabled` (docs/adr/0046).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';
import { runReview } from '../plugins/review-voice/src/review/driver.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { ReviewWriter, WriteViolation } from '../plugins/review-voice/src/github/writer.ts';
import { DIFF_LANE, eligibleLanes } from '../plugins/review-voice/src/review/lanes.ts';
import { parseLens, selectLenses } from '../plugins/review-voice/src/lenses/lenses.ts';
import { parseCodeowners } from '../plugins/review-voice/src/queue/relevance.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';

const REPO = 'acme/api';
const PR = 12;
const NO_BASELINE = join(tmpdir(), 'rv-no-such-baseline.yaml');
delete process.env.REVIEW_VOICE_CONFIG;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const config = ({ labelsEnabled = false, mode } = {}) =>
  [
    'writes:',
    '  github_posting_enabled: true',
    `  labels_enabled: ${labelsEnabled}`,
    'review:',
    ...(mode === undefined ? [] : [`  mode: ${mode}`]),
    "  mode_by_label: { 'risk:high': thorough, 'docs-only': fast }",
    "  label_rules: [{ paths: ['**/migrations/**'], label: 'area:database' }]",
    '  lanes:',
    '    - name: risky',
    '      agent: security-analyst',
    '      prefix: sec_',
    "      when: { labels: ['Risk:High'] }",
    '',
  ].join('\n');

const LENS = [
  '---',
  'id: data-owners',
  'version: 1',
  'category: correctness',
  'triggers:',
  "  labels: ['AREA:DATABASE']",
  '  owners: [acme/data]',
  '---',
  'Is the migration reversible?',
  '',
].join('\n');

const APP_BASE = 'export const total = (items) => items.length;\n';
const APP_HEAD = 'export const total = (items) => items.reduce((sum, item) => sum + item.qty, 0);\n';
const MIGRATION = 'db/migrations/001_add_orders.sql';

/** A clone whose base holds `baseFiles` and whose head adds `change`, with the patches GitHub would serve. Ends on main. */
function repository(t, change, baseFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-592-'));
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
  write({ 'src/app.ts': APP_BASE, 'README.md': '# Api\n', ...baseFiles });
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
    return { filename: path, status, additions, deletions, changes: additions + deletions, patch: body };
  });
  return { dir, base, head, files };
}

/** GitHub as the commands read it, with the pull request carrying `labels`; every request is kept with its body. */
function fakeGitHub(repo, labels) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    calls.push({ method, path: parsed.pathname, body: init.body === undefined ? null : JSON.parse(init.body) });
    if (method === 'POST' && parsed.pathname === '/graphql') {
      return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
    }
    if (method === 'POST' && parsed.pathname.endsWith('/labels')) return json([]);
    if (method === 'POST') return json({ id: 9, html_url: `https://github.com/${REPO}/pull/${PR}#pullrequestreview-9`, state: 'COMMENTED' });
    if (parsed.pathname === `/repos/${REPO}/pulls/${PR}`) {
      return json({
        number: PR,
        title: 'Add orders',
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

/** Runs `fn` inside the clone with its own data directory and fake agents, restoring the process after. */
async function inRepo(t, repo, fakeDir, fn) {
  const data = mkdtempSync(join(tmpdir(), 'rv-592-data-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const saved = { cwd: process.cwd(), env: { ...process.env } };
  process.chdir(repo.dir);
  Object.assign(process.env, { REVIEW_VOICE_DATA_DIR: data, REVIEW_VOICE_FAKE_AGENTS: fakeDir, GITHUB_TOKEN: 't' });
  try {
    return await fn(data);
  } finally {
    process.chdir(saved.cwd);
    for (const key of ['REVIEW_VOICE_DATA_DIR', 'REVIEW_VOICE_FAKE_AGENTS', 'GITHUB_TOKEN']) {
      if (saved.env[key] === undefined) delete process.env[key];
      else process.env[key] = saved.env[key];
    }
  }
}

/** The fake agent backend's canned answers, `{ agent: [output, ...] }`. */
function fakes(t, outputs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-592-fakes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [agent, answers] of Object.entries(outputs)) {
    answers.forEach((answer, index) => writeFileSync(join(dir, `${agent}.${index + 1}.json`), JSON.stringify({ output: answer })));
  }
  return dir;
}

/** `diff --pr --out`, then the routing commands, all in process; returns their parsed outputs. */
async function route(repo, github, out, extra = {}) {
  const run = (argv) => runInProcess(argv, { fetchImpl: github });
  const diff = await run(['diff', '--pr', String(PR), '--repository', REPO, '--out', out]);
  assert.equal(diff.code, 0, diff.stderr);
  const input = ['--files', join(out, 'files.json'), '--diff-file', join(out, 'diff.patch')];
  const plan = await run(['plan', ...input, ...(extra.mode === undefined ? [] : ['--mode', extra.mode])]);
  assert.equal(plan.code, 0, plan.stderr);
  const lanes = await run(['lanes', ...input]);
  assert.equal(lanes.code, 0, lanes.stderr);
  const lenses = await run(['lenses', ...input, '--ref', repo.base]);
  assert.equal(lenses.code, 0, lenses.stderr);
  return {
    summary: JSON.parse(diff.stdout).summary,
    manifest: JSON.parse(readFileSync(join(out, 'files.json'), 'utf8')),
    plan: JSON.parse(plan.stdout),
    lanes: JSON.parse(lanes.stdout),
    lenses: JSON.parse(lenses.stdout),
  };
}

test('a pull request labelled risk:high plans thorough with the label as the reason, wakes its lane, and --mode still wins', async (t) => {
  const repo = repository(t, { 'src/app.ts': APP_HEAD }, { '.review-voice/config.yaml': config() });
  const github = fakeGitHub(repo, ['risk:high']);
  await inRepo(t, repo, fakes(t), async (data) => {
    const routed = await route(repo, github, join(data, 'out'));
    assert.deepEqual(routed.manifest.labels, ['risk:high']);
    assert.equal(routed.plan.mode, 'thorough');
    assert.equal(routed.plan.reason, "label risk:high raises auto's standard to thorough (review.mode_by_label)");
    const risky = routed.lanes.find((entry) => entry.lane.name === 'risky');
    assert.equal(risky.eligible, true);
    assert.equal(risky.reason, 'label Risk:High');
    // The labels came from the pull request read diff already makes: one GET of the pull request, no more.
    assert.equal(github.calls.filter((call) => call.method === 'GET' && call.path === `/repos/${REPO}/pulls/${PR}`).length, 1);

    const forced = await route(repo, github, join(data, 'forced'), { mode: 'standard' });
    assert.equal(forced.plan.mode, 'standard');
    assert.equal(forced.plan.reason, 'mode set to standard');
  });
});

test('under auto a label never lowers the mode: docs-only on a sensitive-path change stays at auto\'s thorough', async (t) => {
  const repo = repository(t, { 'src/auth/session.ts': 'export const ttl = 60;\n' }, { '.review-voice/config.yaml': config() });
  await inRepo(t, repo, fakes(t), async (data) => {
    const routed = await route(repo, fakeGitHub(repo, ['docs-only']), join(data, 'out'));
    assert.deepEqual(routed.manifest.labels, ['docs-only']);
    assert.equal(routed.manifest.complexity.level, 'high', JSON.stringify(routed.manifest.complexity));
    assert.equal(routed.plan.mode, 'thorough');
    assert.equal(routed.plan.reason, 'auto: complexity is high', 'the label changed nothing, so it is not named');
  });
});

test('a configured review.mode wins over every label, so a label can neither lower nor raise a chosen mode', async (t) => {
  for (const [mode, label] of [['thorough', 'docs-only'], ['standard', 'risk:high']]) {
    const repo = repository(t, { 'src/app.ts': APP_HEAD }, { '.review-voice/config.yaml': config({ mode }) });
    await inRepo(t, repo, fakes(t), async (data) => {
      const routed = await route(repo, fakeGitHub(repo, [label]), join(data, 'out'));
      assert.deepEqual(routed.manifest.labels, [label]);
      assert.equal(routed.plan.mode, mode, `${label} under review.mode: ${mode}`);
      assert.equal(routed.plan.reason, `mode set to ${mode}`);
    });
  }
});

test('an unlabelled migration pull request gets the area:database suggestion with zero agent calls before intent', async (t) => {
  const repo = repository(t, { [MIGRATION]: 'CREATE TABLE orders (id int);\n' }, {
    '.review-voice/config.yaml': config(),
    '.review-voice/lenses/data-owners.md': LENS,
    '.github/CODEOWNERS': '* @acme/web\n/db/ @acme/data\n',
  });
  const github = fakeGitHub(repo, []);
  const fakeDir = fakes(t);
  await inRepo(t, repo, fakeDir, async (data) => {
    const routed = await route(repo, github, join(data, 'out'));
    assert.deepEqual(routed.manifest.labels, []);
    assert.deepEqual(routed.manifest.labelSuggestions, [{ label: 'area:database', files: [MIGRATION] }]);
    assert.equal(routed.summary.labelNote, `Suggested label (review.label_rules): area:database for ${MIGRATION}.`);
    // No label, so auto chooses, and the label-only lane sleeps.
    assert.match(routed.plan.reason, /^auto: /);
    assert.equal(routed.lanes.find((entry) => entry.lane.name === 'risky').eligible, false);
    // The owners trigger fires from CODEOWNERS at the base; the label trigger does not, as the label is missing.
    assert.deepEqual(routed.lenses.lenses.map((lens) => lens.triggers), [[{ kind: 'owners', value: 'acme/data', files: [MIGRATION] }]]);
  });
  assert.equal(existsSync(join(fakeDir, '.calls')), false, 'diff, plan, lanes and lenses called no agent');
});

/** One review of the unlabelled migration through the driver, posting; returns the report, the GitHub calls and the audit actions. */
async function postedReview(t, labelsEnabled) {
  const repo = repository(t, { [MIGRATION]: 'CREATE TABLE orders (id int);\n', 'src/app.ts': APP_HEAD }, {
    '.review-voice/config.yaml': config({ labelsEnabled }),
  });
  const github = fakeGitHub(repo, ['risk:low']);
  const fakeDir = fakes(t, {
    'diff-analyst': [{ candidates: [] }],
  });
  return await inRepo(t, repo, fakeDir, async (data) => {
    const report = await runReview(
      { repository: REPO, pullNumber: PR, post: true, out: null, since: null, full: false },
      {
        command: (argv, stdin) => runInProcess(argv, { stdin, fetchImpl: github }),
        client: new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: github, sleep: async () => {} }),
      },
    );
    const db = openDatabase(join(data, 'review-voice.db'));
    try {
      const actions = db.prepare("SELECT action, metadata_json FROM audit_events WHERE action LIKE 'review_post_labels_%'").all();
      return { report, calls: github.calls, actions };
    } finally {
      db.close();
    }
  });
}

test('the report lists the suggestion, and with writes.labels_enabled false the post writes no label', async (t) => {
  const { report, calls, actions } = await postedReview(t, false);
  assert.equal(report.posted, true, `${report.error} ${JSON.stringify(report.notes)}`);
  assert.ok(report.notes.includes(`Suggested label (review.label_rules): area:database for ${MIGRATION}.`), JSON.stringify(report.notes));
  assert.equal(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/reviews')).length, 1);
  assert.deepEqual(calls.filter((call) => call.path.endsWith('/labels')), []);
  assert.deepEqual(actions, []);
});

test('with writes.labels_enabled true the confirmed post adds the suggested label after the review, and audits it', async (t) => {
  const { report, calls, actions } = await postedReview(t, true);
  assert.equal(report.posted, true, `${report.error} ${JSON.stringify(report.notes)}`);
  const writes = calls.filter((call) => call.method === 'POST' && call.path !== '/graphql').map((call) => call.path);
  // The claim's check run comes first, as review --pr --post makes it before the first stage (#594).
  assert.deepEqual(writes, [`/repos/${REPO}/check-runs`, `/repos/${REPO}/pulls/${PR}/reviews`, `/repos/${REPO}/issues/${PR}/labels`]);
  assert.deepEqual(calls.find((call) => call.path.endsWith('/labels')).body, { labels: ['area:database'] });
  assert.deepEqual(actions.map((row) => [row.action, JSON.parse(row.metadata_json).labels]), [['review_post_labels_added', ['area:database']]]);
});

test('the writer adds labels only as { labels } with label names, to an issues/<n>/labels path', async () => {
  const sent = [];
  const writer = new ReviewWriter({ allowlist: [REPO], token: 't', fetchImpl: async (url, init) => (sent.push([String(url), init.body]), json([])) });
  for (const body of [{ labels: [] }, { labels: ['x'], extra: 1 }, { labels: [1] }, { labels: ['x'.repeat(51)] }, { body: 'x' }]) {
    await assert.rejects(() => writer.request('POST', `/repos/${REPO}/issues/${PR}/labels`, body), WriteViolation, JSON.stringify(body));
  }
  for (const path of [`/repos/${REPO}/issues/${PR}/labels/x`, `/repos/${REPO}/issues/0/labels`, `/repos/${REPO}/labels`]) {
    await assert.rejects(() => writer.request('POST', path, { labels: ['x'] }), WriteViolation, path);
  }
  await assert.rejects(() => writer.request('DELETE', `/repos/${REPO}/issues/${PR}/labels`, { labels: ['x'] }), WriteViolation);
  assert.equal(sent.length, 0);
  await writer.addLabels(REPO, PR, ['area:database']);
  assert.deepEqual(sent, [[`https://api.github.com/repos/${REPO}/issues/${PR}/labels`, JSON.stringify({ labels: ['area:database'] })]]);
});

test('a lane with when.labels wakes on a label in any case, and sleeps without one', () => {
  const lane = { name: 'risky', agent: 'security-analyst', prefix: 'sec_', when: { labels: ['risk:high'] }, severity: {} };
  const files = [{ path: 'README.md', status: 'modified', class: 'documentation', additions: 1, deletions: 0, reviewed: true }];
  const [, woken] = eligibleLanes([DIFF_LANE, lane], files, '', { labels: ['RISK:HIGH'] });
  assert.deepEqual([woken.eligible, woken.reason], [true, 'label risk:high']);
  const [, asleep] = eligibleLanes([DIFF_LANE, lane], files, '', { labels: ['risk:low'] });
  assert.deepEqual([asleep.eligible, asleep.reason], [false, 'none of label risk:high fired, and no line minimum is set']);
});

test('a lens label trigger matches exactly, ignoring case; an owners trigger matches the team that owns a reviewed file', () => {
  const lens = parseLens('.review-voice/lenses/data-owners.md', LENS);
  assert.equal(typeof lens, 'object', lens);
  const manifest = (labels) => ({ files: [{ path: MIGRATION, reviewed: true }, { path: 'src/app.ts', reviewed: true }], labels });
  const owners = parseCodeowners('* @acme/web\n/db/ @ACME/Data\n');
  const kinds = (selected) => selected.flatMap((entry) => entry.triggers.map((trigger) => [trigger.kind, trigger.value, trigger.files]));
  assert.deepEqual(kinds(selectLenses([lens], manifest(['area:database']), '', [])), [['labels', 'AREA:DATABASE', [MIGRATION, 'src/app.ts']]]);
  assert.deepEqual(kinds(selectLenses([lens], manifest(['area:databases']), '', [])), [], 'a near label is no label');
  assert.deepEqual(kinds(selectLenses([lens], manifest([]), '', owners)), [['owners', 'acme/data', [MIGRATION]]]);
  assert.deepEqual(kinds(selectLenses([lens], { files: [{ path: 'src/app.ts', reviewed: true }] }, '', owners)), [], 'another team owns it');
});

test('invalid routing settings warn and are ignored; valid ones beside them still load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-592-config-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(
      join(dir, '.review-voice', 'config.yaml'),
      [
        'writes: { labels_enabled: "yes" }',
        'review:',
        "  mode_by_label: { 'risk:high': thorough, 'docs-only': auto, slow: glacial }",
        "  label_rules: [{ paths: ['**/migrations/**'], label: 'area:database' }, { paths: 'db', label: x }, { paths: [db], label: '' }, { paths: [db], label: y, bogus: 1 }]",
        '  lanes:',
        '    - { name: risky, agent: security-analyst, prefix: sec_, when: { labels: risk } }',
        '',
      ].join('\n'),
    );
    const loaded = loadConfig(dir, NO_BASELINE);
    assert.deepEqual(loaded.warnings.sort(), [
      'review.label_rules[1]: paths must be a list of globs; dropping the rule.',
      'review.label_rules[2]: label must be a label name; dropping the rule.',
      'review.label_rules[3].bogus is not a setting Review Voice reads; ignoring it.',
      'review.lanes[0]: when.labels must be a list of label names; dropping the lane.',
      'review.mode_by_label.docs-only must be one of fast, standard, thorough; ignoring it.',
      'review.mode_by_label.slow must be one of fast, standard, thorough; ignoring it.',
      'writes.labels_enabled must be true or false; using false.',
    ].sort());
    assert.deepEqual(loaded.modeByLabel, [{ label: 'risk:high', mode: 'thorough' }]);
    assert.deepEqual(loaded.labelRules, [{ paths: ['**/migrations/**'], label: 'area:database' }, { paths: ['db'], label: 'y' }]);
    assert.equal(loaded.labelsEnabled, false);
    assert.deepEqual(loaded.lanes.map((lane) => lane.name), ['diff']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
