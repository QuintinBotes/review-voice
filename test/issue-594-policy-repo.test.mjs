/**
 * A team policy repository (#594 parts b and c, docs/adr/0049):
 * `identity.policy_source` names a repository whose `policies/` and `lenses/`
 * are fetched read-only at a pinned commit, taken only when a maintainer
 * approved the merged pull request that introduced it, and recorded with the
 * run. Fetched lenses reach every reviewer on their next run; fetched
 * suppressions layer as approved policies do, and never reach the exempt
 * categories. `policy export --pr` opens a proposal there with one pull
 * request. GitHub is faked; the lens selection runs the built CLI.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { ReviewWriter, WriteViolation } from '../plugins/review-voice/src/github/writer.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { fetchPolicySource, readSnapshot } from '../plugins/review-voice/src/policy/source.ts';
import { policyExportCommand } from '../plugins/review-voice/src/cli/policy.ts';
import { proposePolicy } from '../plugins/review-voice/src/policy/versions.ts';
import { matchingSuppression } from '../plugins/review-voice/src/scoring/score.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
const POLICY_REPO = 'acme/review-policies';
const S0 = '0'.repeat(40);
const S1 = '1'.repeat(40);
const S2 = '2'.repeat(40);
/** The final head commit of pull request `n`, the one a maintainer approves. */
const HEAD = (n) => String(n % 10).repeat(39) + 'a';
/** A pull request merged as `sha` into `base`, its last head `HEAD(number)`. */
const merged = (number, sha, author, base = 'main') => ({ number, merged_at: '2026-12-01T00:00:00Z', merge_commit_sha: sha, base: { ref: base }, head: { sha: HEAD(number) }, user: { login: author } });
const approve = (login, number) => ({ user: { login }, state: 'APPROVED', commit_id: HEAD(number) });
const NOW = new Date('2026-12-09T12:00:00Z');
delete process.env.REVIEW_VOICE_CONFIG;
delete process.env.REVIEW_VOICE_CONFIG_SOURCE;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const LENS = [
  '---',
  'id: migration-locks',
  'version: 1',
  'owners: [acme/data]',
  'category: performance',
  'triggers:',
  "  paths: ['db/migrations/**']",
  '---',
  'Does the migration take a lock on a large table?',
  '',
].join('\n');

const GLOBAL_POLICY = [
  'policy_version: 3',
  'scope:',
  '  type: global',
  '  key: owner',
  'suppressed_patterns: []',
  'suppressions:',
  '  - rule_id: "style:diff"',
  '    glob: null',
  '    reason: "the team agreed"',
  '  - rule_id: "security:diff"',
  '    glob: null',
  '    reason: "quiet please"',
  '  - rule_id: "authz:diff"',
  '    glob: null',
  '    reason: "an alias of authorization"',
  '',
].join('\n');

/**
 * The policy repository. `trees` maps a commit to its files; `pulls` maps a
 * commit to the merged pull request that introduced it, `reviews` a pull
 * request number to its reviews and `commits` to its commits' authors and
 * committers. `main` is the default branch's head and its only branch.
 */
function policyRepo() {
  const state = {
    main: S0,
    trees: { [S0]: { 'policies/global.yaml': GLOBAL_POLICY }, [S1]: { 'policies/global.yaml': GLOBAL_POLICY, 'lenses/migration-locks.md': LENS }, [S2]: { 'lenses/migration-locks.md': LENS.replace('version: 1', 'version: 2') } },
    pulls: { [S0]: merged(6, S0, 'author'), [S1]: merged(7, S1, 'author') },
    reviews: { 6: [approve('maint', 6)], 7: [approve('other', 7), approve('maint', 7)] },
    commits: {},
  };
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method, path: parsed.pathname, search: parsed.search, body });
    const path = parsed.pathname;
    const base = `/repos/${POLICY_REPO}`;
    if (method === 'POST' && path === `${base}/git/refs`) return json({ ref: body.ref }, 201);
    if (method === 'PUT' && path.startsWith(`${base}/contents/`)) return json({ content: {} }, 201);
    if (method === 'POST' && path === `${base}/pulls`) return json({ number: 12, html_url: 'https://github.com/acme/review-policies/pull/12' }, 201);
    if (method !== 'GET') return new Response('no', { status: 405 });
    if (path === base) return json({ default_branch: 'main' });
    if (path === '/orgs/acme/teams/policy/members') return json([{ login: 'maint' }]);
    const commitPulls = new RegExp(`^${base}/commits/([0-9a-f]{40})/pulls$`).exec(path);
    if (commitPulls) return json(state.pulls[commitPulls[1]] === undefined ? [] : [state.pulls[commitPulls[1]]]);
    const commit = new RegExp(`^${base}/commits/(.+)$`).exec(path);
    if (commit) {
      const ref = decodeURIComponent(commit[1]);
      return json({ sha: ref === 'main' ? state.main : ref });
    }
    const reviews = new RegExp(`^${base}/pulls/(\\d+)/reviews$`).exec(path);
    if (reviews) return json(state.reviews[reviews[1]] ?? []);
    const pullCommits = new RegExp(`^${base}/pulls/(\\d+)/commits$`).exec(path);
    if (pullCommits) return json(state.commits[pullCommits[1]] ?? [{ author: { login: 'author' }, committer: { login: 'web-flow' } }]);
    if (path === `${base}/git/ref/heads/main`) return json({ ref: 'refs/heads/main' });
    const contents = new RegExp(`^${base}/contents/(.+)$`).exec(path);
    if (contents) {
      const target = decodeURIComponent(contents[1]);
      const ref = parsed.searchParams.get('ref');
      const tree = state.trees[ref === 'main' ? state.main : ref] ?? {};
      if (tree[target] !== undefined) return json({ type: 'file', encoding: 'base64', content: b64(tree[target]), sha: 'f'.repeat(40) });
      const entries = Object.keys(tree).filter((file) => file.startsWith(`${target}/`));
      if (entries.length === 0) return new Response('not found', { status: 404 });
      return json(entries.map((file) => ({ name: file.slice(target.length + 1), path: file, type: 'file', size: tree[file].length })));
    }
    return new Response('not found', { status: 404 });
  };
  return { state, calls, impl };
}

const client = (impl) => new GitHubClient({ allowlist: [POLICY_REPO], token: 't', fetchImpl: impl, sleep: async () => {} });

/** A reviewer's machine: a repository with a migration change, its own data directory, and a trusted config. */
function reviewer(t, { identity = `policy_source: ${POLICY_REPO}\n  policy_maintainers: [acme/policy]`, source = 'base', posting = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-594-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.review-voice'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const config = join(dir, 'config.yaml');
  writeFileSync(config, `identity:\n  owner_reviewer: your-github-login\n  ${identity}\nwrites:\n  github_posting_enabled: ${posting}\n`);
  writeFileSync(join(dir, 'files.json'), JSON.stringify({ files: [{ path: 'db/migrations/001.sql', reviewed: true }] }));
  writeFileSync(join(dir, 'diff.patch'), 'diff --git a/db/migrations/001.sql b/db/migrations/001.sql\n--- a/db/migrations/001.sql\n+++ b/db/migrations/001.sql\n@@ -0,0 +1 @@\n+ALTER TABLE big ADD COLUMN x int;\n');
  const env = { REVIEW_VOICE_CONFIG: config, REVIEW_VOICE_CONFIG_SOURCE: source, REVIEW_VOICE_DATA_DIR: join(dir, 'data') };
  return { dir, repo, config, data: env.REVIEW_VOICE_DATA_DIR, env };
}

/** Runs `fn` with the reviewer's configuration and data directory in the environment. */
function as(machine, fn) {
  const saved = Object.fromEntries(Object.keys(machine.env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, machine.env);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const lensesRun = (machine) => {
  const run = spawnSync(process.execPath, [bundle, 'lenses', '--files', join(machine.dir, 'files.json'), '--diff-file', join(machine.dir, 'diff.patch')], {
    cwd: machine.repo,
    encoding: 'utf8',
    env: { ...process.env, ...machine.env },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout).lenses.map((lens) => `${lens.id}@${lens.version}`);
};

const source = (overrides = {}) => ({ repository: POLICY_REPO, ref: null, maintainers: ['acme/policy'], ...overrides });

test('a lens merged in the policy repository reaches two reviewers on their next run', async (t) => {
  const github = policyRepo();
  const alice = reviewer(t);
  const bob = reviewer(t);
  for (const machine of [alice, bob]) {
    const fetched = await fetchPolicySource(client(github.impl), source(), NOW, machine.data);
    assert.equal(fetched.snapshot.sha, S0);
    assert.deepEqual(lensesRun(machine), [], 'no lens before it is merged');
  }
  // The lens's pull request (#7) is merged with a maintainer's approval.
  github.state.main = S1;
  for (const machine of [alice, bob]) {
    const fetched = await fetchPolicySource(client(github.impl), source(), NOW, machine.data);
    assert.deepEqual([fetched.snapshot.sha, fetched.snapshot.pull, fetched.snapshot.approvedBy], [S1, 7, 'maint']);
    assert.deepEqual(lensesRun(machine), ['migration-locks@1']);
  }
});

test('a repository lens of the same id wins over the policy repository and the skip names why', async (t) => {
  const github = policyRepo();
  github.state.main = S1;
  const alice = reviewer(t);
  await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  mkdirSync(join(alice.repo, '.review-voice', 'lenses'));
  writeFileSync(join(alice.repo, '.review-voice', 'lenses', 'migration-locks.md'), LENS.replace('version: 1', 'version: 5'));
  const run = spawnSync(process.execPath, [bundle, 'lenses', '--files', join(alice.dir, 'files.json'), '--diff-file', join(alice.dir, 'diff.patch')], {
    cwd: alice.repo,
    encoding: 'utf8',
    env: { ...process.env, ...alice.env },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).lenses.map((lens) => `${lens.id}@${lens.version}`), ['migration-locks@5']);
  assert.match(run.stderr, /migration-locks\.md skipped: the repository's own lens migration-locks has the same id and wins/);
});

test('the pinned ref is resolved, recorded with the snapshot and with the run', async (t) => {
  const github = policyRepo();
  github.state.main = S1;
  const alice = reviewer(t, { identity: `policy_source: ${POLICY_REPO}\n  policy_ref: \"${S0}\"\n  policy_maintainers: [maint]` });
  const fetched = await fetchPolicySource(client(github.impl), source({ ref: S0, maintainers: ['maint'] }), NOW, alice.data);
  assert.deepEqual([fetched.snapshot.ref, fetched.snapshot.sha, fetched.snapshot.pull], [S0, S0, 6]);
  as(alice, () => {
    const db = openDatabase(join(alice.data, 'review-voice.db'));
    try {
      const config = loadConfig(alice.repo, undefined, undefined, db);
      assert.deepEqual(config.policySource, { repository: POLICY_REPO, ref: S0, maintainers: ['maint'] });
      assert.deepEqual(config.activePolicyVersions, [{ scopeType: 'policy_source', scopeKey: `${POLICY_REPO}@${S0}`, policyId: S0, version: 6 }]);
    } finally {
      db.close();
    }
  });
});

test('a commit no maintainer approved is not taken; the last approved snapshot stays', async (t) => {
  const github = policyRepo();
  const alice = reviewer(t);
  await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  github.state.main = S2; // pushed straight to main: no pull request
  const refused = await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  assert.match(refused.error, /is not the merge of a pull request into main.*keeping 0000000/);
  github.state.pulls[S2] = merged(8, S2, 'maint');
  github.state.reviews[8] = [approve('maint', 8), approve('other', 8)];
  const selfApproved = await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  assert.match(selfApproved.error, /no approving review of its merged head from identity\.policy_maintainers/, 'the author approving their own pull request is not a maintainer approval');
  assert.equal(readSnapshot(POLICY_REPO, alice.data).sha, S0);
});

test('a maintainer approval counts only on the merged head of a pull request merged as that commit into the ref', async (t) => {
  const github = policyRepo();
  const alice = reviewer(t);
  await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  github.state.main = S2;
  // Approved on an earlier head, then more was pushed and merged unreviewed.
  github.state.pulls[S2] = merged(8, S2, 'author');
  github.state.reviews[8] = [{ ...approve('maint', 8), commit_id: 'e'.repeat(40) }];
  const stale = await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  assert.match(stale.error, /#8 .*no approving review of its merged head/);
  // A pull request that contains the commit but merged as another one.
  github.state.reviews[8] = [approve('maint', 8)];
  github.state.pulls[S2] = { ...merged(8, S2, 'author'), merge_commit_sha: S1 };
  assert.match((await fetchPolicySource(client(github.impl), source(), NOW, alice.data)).error, /is not the merge of a pull request into main/);
  // Merged as this commit, but into another branch.
  github.state.pulls[S2] = merged(8, S2, 'author', 'staging');
  assert.match((await fetchPolicySource(client(github.impl), source(), NOW, alice.data)).error, /is not the merge of a pull request into main/);
  assert.equal(readSnapshot(POLICY_REPO, alice.data).sha, S0);
  // Merged into main, approved on its final head: taken.
  github.state.pulls[S2] = merged(8, S2, 'author');
  const taken = await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  assert.deepEqual([taken.snapshot?.sha, taken.snapshot?.pull, taken.snapshot?.approvedBy], [S2, 8, 'maint'], taken.error);
});

test('a maintainer who wrote or committed a commit of the pull request cannot approve it', async (t) => {
  const github = policyRepo();
  const alice = reviewer(t);
  github.state.main = S2;
  github.state.pulls[S2] = merged(8, S2, 'author');
  github.state.reviews[8] = [approve('maint', 8)];
  for (const commit of [{ author: { login: 'maint' }, committer: { login: 'web-flow' } }, { author: { login: 'author' }, committer: { login: 'Maint' } }]) {
    github.state.commits[8] = [{ author: { login: 'author' }, committer: { login: 'author' } }, commit];
    const refused = await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
    assert.match(refused.error, /no approving review of its merged head from identity\.policy_maintainers who did not write it/);
  }
  assert.equal(readSnapshot(POLICY_REPO, alice.data), null);
  github.state.commits[8] = [{ author: { login: 'author' }, committer: { login: 'web-flow' } }];
  assert.equal((await fetchPolicySource(client(github.impl), source(), NOW, alice.data)).snapshot?.approvedBy, 'maint');
});

test('a dot owner or repository is refused, a fetch past the file cap warns, and lenses ignore a snapshot at another ref', async (t) => {
  for (const name of ['./policies', 'acme/..', 'acme/.']) {
    const dotted = reviewer(t, { identity: `policy_source: "${name}"\n  policy_maintainers: [maint]` });
    as(dotted, () => {
      const config = loadConfig(dotted.repo);
      assert.equal(config.policySource, null, name);
      assert.ok(config.warnings.some((warning) => /identity\.policy_source must be owner\/repo/.test(warning)), config.warnings.join('\n'));
    });
  }

  const github = policyRepo();
  github.state.main = S1;
  for (let i = 0; i < 205; i += 1) github.state.trees[S1][`policies/p${String(i).padStart(3, '0')}.yaml`] = 'suppressions: []\n';
  const alice = reviewer(t);
  const fetched = await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  assert.equal(fetched.snapshot.files.length, 200);
  assert.match(fetched.warnings.join('\n'), /more than 200 files under policies\/ and lenses\/; only the first 200 were read/);

  github.state.trees[S1] = { 'lenses/migration-locks.md': LENS };
  const bob = reviewer(t);
  await fetchPolicySource(client(github.impl), source(), NOW, bob.data);
  assert.deepEqual(lensesRun(bob), ['migration-locks@1']);
  const pinned = { ...bob, env: { ...bob.env, REVIEW_VOICE_CONFIG: join(bob.dir, 'pinned.yaml') } };
  writeFileSync(pinned.env.REVIEW_VOICE_CONFIG, `identity:\n  owner_reviewer: your-github-login\n  policy_source: ${POLICY_REPO}\n  policy_ref: release\n  policy_maintainers: [maint]\n`);
  const run = spawnSync(process.execPath, [bundle, 'lenses', '--files', join(bob.dir, 'files.json'), '--diff-file', join(bob.dir, 'diff.patch')], { cwd: bob.repo, encoding: 'utf8', env: { ...process.env, ...pinned.env } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).lenses, []);
  assert.match(run.stderr, /fetched lenses of acme\/review-policies are at main, not identity\.policy_ref release/);
});

test('the policy repository cannot suppress an exempt category; other suppressions layer as approved ones do', async (t) => {
  const github = policyRepo();
  const alice = reviewer(t);
  await fetchPolicySource(client(github.impl), source(), NOW, alice.data);
  as(alice, () => {
    const db = openDatabase(join(alice.data, 'review-voice.db'));
    try {
      const config = loadConfig(alice.repo, undefined, undefined, db);
      assert.deepEqual(config.suppressions.map((suppression) => suppression.ruleId), ['style:diff']);
      assert.ok(config.warnings.some((warning) => /security:diff.*exempt/.test(warning)), config.warnings.join('\n'));
      assert.ok(config.warnings.some((warning) => /authz:diff.*exempt/.test(warning)), config.warnings.join('\n'));
      // And at scoring, whatever reaches it: an exempt category is never matched.
      const forced = [{ ruleId: 'security:diff', glob: null, reason: null, policyVersion: null }];
      assert.equal(matchingSuppression(forced, { category: 'security', lane: 'diff', path: 'a.ts' }), null);
      assert.notEqual(matchingSuppression(config.suppressions, { category: 'style', lane: 'diff', path: 'a.ts' }), null);
    } finally {
      db.close();
    }
  });
});

test('policy_source in the pull request head configuration is ignored with a warning', (t) => {
  const head = reviewer(t, { source: 'checkout' });
  as(head, () => {
    const config = loadConfig(head.repo);
    assert.equal(config.policySource, null);
    assert.ok(config.warnings.some((warning) => /identity\.policy_source is read only from a trusted configuration/.test(warning)), config.warnings.join('\n'));
  });
  // The same file as the checkout's own .review-voice/config.yaml.
  writeFileSync(join(head.repo, '.review-voice', 'config.yaml'), `identity:\n  policy_source: ${POLICY_REPO}\n  policy_maintainers: [maint]\n`);
  const plain = loadConfig(head.repo);
  assert.equal(plain.policySource, null);
  // From the base commit, --config or the Action's input it is honoured.
  for (const kind of ['base', 'flag', 'env']) {
    const trusted = reviewer(t, { source: kind });
    as(trusted, () => assert.equal(loadConfig(trusted.repo).policySource?.repository, POLICY_REPO, kind));
  }
});

/** Runs `policy export <id> --pr` against the fake with the reviewer's config. */
async function exportRun(machine, github, argv) {
  return as(machine, async () => {
    const db = openDatabase(join(machine.data, 'review-voice.db'));
    try {
      const proposal = proposePolicy(db, [{ kind: 'suppress', rule: 'Readable naming alternatives', category: 'style', ruleId: 'style:diff', evidence: { dismissals: 3, keeps: 0, rewrites: 0, ownerSignals: 3, mostRecentAt: null } }]);
      const out = [];
      const err = [];
      const code = await policyExportCommand([proposal.policyId, ...argv], {
        root: machine.repo,
        db,
        client: () => client(github.impl),
        writer: (allowlist) => new ReviewWriter({ allowlist, token: 't', fetchImpl: github.impl }),
        out: (text) => out.push(text),
        err: (text) => err.push(text),
      });
      return { code, out: out.join('\n'), err: err.join('\n'), audit: db.prepare("SELECT action FROM audit_events WHERE action = 'policy_export_pr_opened'").all() };
    } finally {
      db.close();
    }
  });
}

test('policy export --pr opens exactly one pull request in the policy repository, through the writer', async (t) => {
  const github = policyRepo();
  const alice = reviewer(t, { posting: true });
  const result = await exportRun(alice, github, ['--pr', '--confirm']);
  assert.equal(result.code, 0, result.err);
  const writes = github.calls.filter((call) => call.method !== 'GET');
  assert.deepEqual(writes.map((call) => `${call.method} ${call.path}`), [
    `POST /repos/${POLICY_REPO}/git/refs`,
    `PUT /repos/${POLICY_REPO}/contents/policies/global.yaml`,
    `POST /repos/${POLICY_REPO}/pulls`,
  ]);
  assert.equal(writes.filter((call) => call.path.endsWith('/pulls')).length, 1);
  assert.deepEqual(Object.keys(writes[2].body).sort(), ['base', 'body', 'head', 'title']);
  assert.equal(writes[2].body.base, 'main');
  assert.match(writes[2].body.head, /^review-voice\/policy-[0-9a-f]+$/);
  assert.doesNotMatch(writes[2].body.body, /@/, 'the body mentions nobody');
  assert.match(Buffer.from(writes[1].body.content, 'base64').toString('utf8'), /rule_id: "style:diff"/);
  assert.equal(writes[1].body.sha, 'f'.repeat(40), 'the existing file is replaced by its blob sha');
  assert.match(result.out, /pull\/12/);
  assert.equal(result.audit.length, 1);
});

test('policy export --pr writes nothing with posting off or without --confirm', async (t) => {
  const github = policyRepo();
  const off = await exportRun(reviewer(t, { posting: false }), github, ['--pr', '--confirm']);
  assert.equal(off.code, 2);
  assert.match(off.err, /writes\.github_posting_enabled/);
  const preview = await exportRun(reviewer(t, { posting: true }), github, ['--pr']);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /Nothing was written/);
  assert.deepEqual(github.calls.filter((call) => call.method !== 'GET'), []);
  assert.equal(off.audit.length + preview.audit.length, 0);
});

test('outside team mode policy export --pr refuses, and in team mode policy approve points at the export', async (t) => {
  const github = policyRepo();
  const solo = await exportRun(reviewer(t, { identity: 'reviewers: [me]', posting: true }), github, ['--pr', '--confirm']);
  assert.equal(solo.code, 2);
  assert.match(solo.err, /identity\.policy_source/);
  assert.deepEqual(github.calls, []);
  const team = reviewer(t);
  const approve = spawnSync(process.execPath, [bundle, 'policy', 'approve', 'some-id'], { cwd: team.repo, encoding: 'utf8', env: { ...process.env, ...team.env } });
  assert.equal(approve.status, 2, approve.stderr);
  assert.match(approve.stderr, /In team mode a policy is approved by merging it in acme\/review-policies/);
});

test('the writer refuses a policy write that is not exactly what an export sends', async () => {
  const github = policyRepo();
  const writer = new ReviewWriter({ allowlist: [POLICY_REPO], token: 't', fetchImpl: github.impl });
  const branch = 'review-voice/policy-abc123';
  const bad = [
    ['POST', `/repos/${POLICY_REPO}/git/refs`, { ref: 'refs/heads/main', sha: S0 }],
    ['POST', `/repos/${POLICY_REPO}/git/refs`, { ref: `refs/heads/${branch}`, sha: S0, force: true }],
    ['PATCH', `/repos/${POLICY_REPO}/git/refs/heads/main`, { sha: S0 }],
    ['PUT', `/repos/${POLICY_REPO}/contents/.github/workflows/ci.yml`, { message: 'm', content: 'eA==', branch }],
    ['PUT', `/repos/${POLICY_REPO}/contents/policies/global.yaml`, { message: 'm', content: 'eA==', branch: 'main' }],
    ['PUT', `/repos/${POLICY_REPO}/contents/policies/global.yaml`, { message: 'm', content: 'eA==', branch, committer: {} }],
    ['POST', `/repos/${POLICY_REPO}/pulls`, { title: 't', head: 'main', base: 'main', body: 'b' }],
    ['POST', `/repos/${POLICY_REPO}/pulls`, { title: 't', head: branch, base: 'main', body: 'b', maintainer_can_modify: true }],
    ['POST', `/repos/${POLICY_REPO}/pulls/3/merge`, {}],
  ];
  for (const [method, path, body] of bad) {
    await assert.rejects(() => writer.request(method, path, body), WriteViolation, `${method} ${path} ${JSON.stringify(body)}`);
  }
  assert.deepEqual(github.calls, []);
});
