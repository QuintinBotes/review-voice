/**
 * #603: a per-stage effort level. `review.efforts` is passed to `claude` as
 * `--effort <level>` only when set and recorded on the run's stage beside its
 * model; `plan` refuses a stage below `review.effort_floor`, or with no effort
 * while a floor is set, with exit 2 before any agent call, never raising it;
 * and `evaluate` flags recorded runs below the floor (docs/adr/0043).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';
import { runAgent } from '../plugins/review-voice/src/agents/runner.ts';
import { runReview } from '../plugins/review-voice/src/review/driver.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { openDatabaseReadOnly } from '../plugins/review-voice/src/store/db.ts';
import { cleanStages } from '../plugins/review-voice/src/store/effort.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
const CONFIG_FILE = '.review-voice/config.yaml';
const REPO = 'acme/api';
const PR = 12;
const yaml = (...lines) => `${lines.join('\n')}\n`;
/** Every stage a standard plan with no extra lanes runs; `lanes` stands in for `analyst`. */
const ALL_EFFORTS = '  efforts: { intent: high, lanes: max, verify: high, tie-break: high, challenge: xhigh, edit: medium }';

function temporary(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** `plan` from the bundle over one changed source file, `config` at an absolute REVIEW_VOICE_CONFIG or, with `checkout`, the checkout's file. */
function plan(t, config, { checkout = false } = {}) {
  const dir = temporary(t, 'rv-603-plan-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const env = { ...process.env, REVIEW_VOICE_DATA_DIR: dir };
  delete env.REVIEW_VOICE_CONFIG;
  delete env.REVIEW_VOICE_CONFIG_SOURCE;
  if (checkout) {
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(join(dir, CONFIG_FILE), config);
  } else {
    writeFileSync(join(dir, 'trusted.yaml'), config);
    env.REVIEW_VOICE_CONFIG = join(dir, 'trusted.yaml');
  }
  const files = [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, class: 'source' }];
  writeFileSync(join(dir, 'files.json'), JSON.stringify({ files, complexity: { level: 'normal' } }));
  writeFileSync(join(dir, 'diff.patch'), '');
  return spawnSync(process.execPath, [bundle, 'plan', '--files', join(dir, 'files.json'), '--diff-file', join(dir, 'diff.patch'), '--mode', 'standard'], {
    cwd: dir,
    encoding: 'utf8',
    env,
  });
}

test('plan refuses a stage whose effort is below the floor, naming only it, and prints no plan', (t) => {
  const run = plan(t, yaml('review:', ALL_EFFORTS.replace('verify: high', 'verify: low'), '  effort_floor: medium'));
  assert.equal(run.status, 2, run.stderr);
  assert.equal(run.stdout, '');
  assert.match(run.stderr.split('\n')[0], /^plan: refused, stage verify: effort low is below effort_floor medium\./);
  assert.doesNotMatch(run.stderr, /stage (intent|analyst|tie-break|challenge|edit)/);
});

test('plan refuses a stage with no effort while a floor is set: the runner default is not known', (t) => {
  const run = plan(t, yaml('review:', ALL_EFFORTS.replace(', edit: medium', ''), '  effort_floor: low'));
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /^plan: refused, stage edit: no effort set \(the runner default\), which effort_floor low cannot rank\./);
});

test('every stage at or above the effort floor passes, analyst falling back to lanes', (t) => {
  const run = plan(t, yaml('review:', ALL_EFFORTS, '  effort_floor: medium'));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const { efforts } = JSON.parse(run.stdout);
  assert.deepEqual(efforts, { intent: 'high', lanes: 'max', analyst: 'max', verify: 'high', 'tie-break': 'high', challenge: 'xhigh', edit: 'medium' });
});

test('review.efforts is honoured from a checkout, where effort_floor is not', (t) => {
  const run = plan(t, yaml('review:', '  efforts: { verify: high, bogus: low, edit: extreme }', '  effort_floor: max'), { checkout: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).efforts, { verify: 'high' });
  assert.match(run.stderr, /review\.effort_floor is read only from trusted configuration/);
  assert.match(run.stderr, /review\.efforts\.bogus is not a stage/);
  assert.match(run.stderr, /review\.efforts\.edit must be one of low, medium, high, xhigh, max; using the runner default\./);
});

/** A stand-in for `claude` that records the argv it was given and answers once. */
function writeStub(dir) {
  const path = join(dir, 'claude-stub.mjs');
  writeFileSync(
    path,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
readFileSync(0, 'utf8');
writeFileSync(process.env.STUB_RECORD, JSON.stringify(argv));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'done', structured_output: { answer: 'yes' }, total_cost_usd: 0 }));
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test('--effort reaches the claude argv only when the stage sets one, and nothing else changes', async (t) => {
  const dir = temporary(t, 'rv-603-argv-');
  const stub = writeStub(dir);
  const record = join(dir, 'argv.json');
  const env = { ...process.env, REVIEW_VOICE_CLAUDE_BIN: stub, STUB_RECORD: record };
  for (const name of ['REVIEW_VOICE_FAKE_AGENTS', 'REVIEW_VOICE_AGENT_RUNNER', 'ANTHROPIC_API_KEY']) delete env[name];
  const spec = { name: 'diff-analyst', model: 'sonnet', tools: ['Read', 'Grep', 'Glob'], schema: { type: 'object' } };
  const argvFor = async (extra) => {
    const result = await runAgent({ ...spec, ...extra }, 'p', dir, [], env);
    assert.equal(result.ok, true, result.error);
    return JSON.parse(readFileSync(record, 'utf8'));
  };
  const without = await argvFor({});
  assert.equal(without.includes('--effort'), false, 'no effort set, no flag');
  const withEffort = await argvFor({ effort: 'high' });
  const at = without.indexOf('--model') + 2;
  assert.deepEqual(withEffort, [...without.slice(0, at), '--effort', 'high', ...without.slice(at)]);
});

test('a stage record keeps a known effort level and drops anything else', () => {
  assert.deepEqual(cleanStages([{ name: 'verifier', model: 'opus', effort: 'high' }, { name: 'edit', model: 'sonnet', effort: 'extreme' }], null), [
    { name: 'verifier', model: 'opus', effort: 'high' },
    { name: 'edit', model: 'sonnet' },
  ]);
});

test('agent --effort below the floor, or none while one is set, is refused before any call', (t) => {
  const dir = temporary(t, 'rv-603-agent-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const fakes = join(dir, 'fakes');
  mkdirSync(fakes);
  writeFileSync(join(fakes, 'evidence-verifier.json'), JSON.stringify({ output: { verifications: [] } }));
  writeFileSync(join(dir, 'schema.json'), JSON.stringify({ type: 'object' }));
  writeFileSync(join(dir, 'trusted.yaml'), yaml('review:', '  effort_floor: high'));
  const agent = (...extra) => {
    const env = { ...process.env, REVIEW_VOICE_DATA_DIR: dir, REVIEW_VOICE_FAKE_AGENTS: fakes, REVIEW_VOICE_CONFIG: join(dir, 'trusted.yaml') };
    delete env.REVIEW_VOICE_CONFIG_SOURCE;
    const args = ['agent', '--name', 'evidence-verifier', '--model', 'sonnet', '--schema', join(dir, 'schema.json'), ...extra];
    return spawnSync(process.execPath, [bundle, ...args], { cwd: dir, encoding: 'utf8', env, input: 'prompt' });
  };
  const low = agent('--effort', 'medium');
  assert.equal(low.status, 2, low.stderr);
  assert.match(low.stderr, /^agent: refused, stage verify: effort medium is below effort_floor high\./);
  assert.match(agent().stderr, /^agent: refused, stage verify: no effort set/);
  assert.equal(agent('--effort', 'extreme').status, 2);
  assert.equal(existsSync(join(fakes, '.calls')), false, 'no agent was called');

  const met = agent('--effort', 'max');
  assert.equal(met.status, 0, met.stderr);
  assert.equal(JSON.parse(readFileSync(join(fakes, '.calls', 'evidence-verifier.1.spec.json'), 'utf8')).effort, 'max');
});

/** A clone whose base commit holds `baseConfig` and whose head, checked out, changes source. */
function repository(t, baseConfig) {
  const dir = temporary(t, 'rv-603-repo-');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  git('init', '-q', '-b', 'main');
  write('src/app.ts', 'export const rate = 1;\n');
  if (baseConfig !== null) write(CONFIG_FILE, baseConfig);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  write('src/app.ts', 'export const rate = 2;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'head');
  const head = git('rev-parse', 'HEAD');
  const patch = git('diff', base, head, '--', 'src/app.ts');
  return { dir, base, head, files: [{ filename: 'src/app.ts', status: 'modified', additions: 1, deletions: 1, changes: 2, patch: patch.slice(patch.indexOf('@@')) }] };
}

function fakeGitHub(repo) {
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  return async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    if ((init.method ?? 'GET') === 'POST' && pathname === '/graphql') {
      return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
    }
    if (pathname === `/repos/${REPO}/pulls/${PR}`) {
      return json({
        number: PR, title: 'Raise the rate', body: '', user: { login: 'an-author' },
        head: { sha: repo.head, ref: 'feature' }, base: { sha: repo.base, ref: 'main' },
        changed_files: repo.files.length, commits: 1, additions: 1, deletions: 1,
      });
    }
    if (pathname === `/repos/${REPO}/pulls/${PR}/files`) return json(repo.files);
    if (pathname === '/user') return json({ login: 'a-reviewer' });
    if (pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
    if (pathname.endsWith('/status')) return json({ state: 'success', total_count: 0, statuses: [] });
    if (/\/(comments|reviews|events)$/.test(pathname)) return json([]);
    return new Response('not found', { status: 404 });
  };
}

/** The review driver in the clone with its own store, the GitHub stub and the fake agent backend. */
async function review(t, repo) {
  const data = temporary(t, 'rv-603-data-');
  const fakes = temporary(t, 'rv-603-fakes-');
  writeFileSync(join(fakes, 'diff-analyst.1.json'), JSON.stringify({ output: { candidates: [] } }));
  const github = fakeGitHub(repo);
  const saved = { cwd: process.cwd(), env: { ...process.env } };
  process.chdir(repo.dir);
  for (const name of ['REVIEW_VOICE_CONFIG', 'REVIEW_VOICE_CONFIG_SOURCE']) delete process.env[name];
  Object.assign(process.env, { REVIEW_VOICE_DATA_DIR: data, REVIEW_VOICE_FAKE_AGENTS: fakes, GITHUB_TOKEN: 't' });
  try {
    const report = await runReview(
      { repository: REPO, pullNumber: PR, post: false, out: null, since: null, full: false },
      {
        command: (argv, stdin) => runInProcess(argv, { stdin, fetchImpl: github }),
        client: new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: github, sleep: async () => {} }),
      },
    );
    return { report, data, fakes };
  } finally {
    process.chdir(saved.cwd);
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
  }
}

test('review --pr: a stage below the base commit effort floor stops the run with exit 2 before any agent call', async (t) => {
  const repo = repository(t, yaml('review:', '  mode: standard', ALL_EFFORTS.replace('intent: high', 'intent: low'), '  effort_floor: medium'));
  const { report, fakes } = await review(t, repo);
  assert.equal(report.exitCode, 2, report.error);
  assert.match(report.error, /plan exited 2: plan: refused, stage intent: effort low is below effort_floor medium/);
  assert.equal(existsSync(join(fakes, '.calls')), false, 'no agent was called');
});

test('review --pr: the stage effort reaches the runner and is recorded beside the model', async (t) => {
  const repo = repository(t, yaml('review:', '  mode: standard', ALL_EFFORTS, '  effort_floor: medium'));
  const { report, data, fakes } = await review(t, repo);
  // Recorded is what is under test; the verdict's CI guard sets the exit code after it.
  assert.equal(typeof report.runId, 'string', report.error);
  assert.equal(JSON.parse(readFileSync(join(fakes, '.calls', 'diff-analyst.1.spec.json'), 'utf8')).effort, 'max');
  const db = openDatabaseReadOnly(join(data, 'review-voice.db'));
  try {
    const stages = JSON.parse(db.prepare('SELECT stages_json FROM review_runs WHERE review_run_id = ?').get(report.runId).stages_json);
    const analyst = stages.find((stage) => stage.name === 'analyst');
    assert.equal(analyst.model, 'sonnet');
    assert.equal(analyst.effort, 'max');
  } finally {
    db.close();
  }
});

test('review --pr: with no effort keys the runner spec carries no effort and the record none', async (t) => {
  const repo = repository(t, yaml('review:', '  mode: standard'));
  const { report, fakes } = await review(t, repo);
  // Recorded is what is under test; the verdict's CI guard sets the exit code after it.
  assert.equal(typeof report.runId, 'string', report.error);
  assert.equal('effort' in JSON.parse(readFileSync(join(fakes, '.calls', 'diff-analyst.1.spec.json'), 'utf8')), false);
  assert.equal(report.stages.some((stage) => 'effort' in stage), false);
});

test('evaluate flags the recorded runs below the effort floor, a stage with no effort included', (t) => {
  const dir = temporary(t, 'rv-603-evaluate-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const rv = (args, { config = null, input } = {}) => {
    const env = { ...process.env, REVIEW_VOICE_DATA_DIR: dir };
    delete env.REVIEW_VOICE_CONFIG;
    delete env.REVIEW_VOICE_CONFIG_SOURCE;
    if (config !== null) {
      writeFileSync(join(dir, 'trusted.yaml'), config);
      env.REVIEW_VOICE_CONFIG = join(dir, 'trusted.yaml');
    }
    return spawnSync(process.execPath, [bundle, ...args], { cwd: dir, encoding: 'utf8', env, ...(input === undefined ? {} : { input }) });
  };
  const record = (stages) => {
    writeFileSync(join(dir, 'stages.json'), JSON.stringify(stages));
    const run = rv(['record', '--repository', 'o/r', '--stages', join(dir, 'stages.json')], { input: 'No actionable findings.' });
    assert.equal(run.status, 0, run.stderr);
  };
  record([{ name: 'analyst', model: 'sonnet', effort: 'high' }, { name: 'verifier', model: 'opus', effort: 'low' }]);
  record([{ name: 'analyst', model: 'sonnet', effort: 'max' }, { name: 'challenge', model: 'gpt-5', family: 'codex' }]);
  record([{ name: 'analyst', model: 'sonnet' }]);

  const floor = yaml('review:', '  effort_floor: medium');
  const text = rv(['evaluate'], { config: floor });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^below floor {2}2 of 3 run\(s\)$/m);
  assert.match(text.stdout, /^ {2}\S+ {2}verifier: effort low is below effort_floor medium$/m);
  assert.match(text.stdout, /^ {2}\S+ {2}analyst: no effort set \(the runner default\), which effort_floor medium cannot rank$/m);

  const report = JSON.parse(rv(['evaluate', '--json'], { config: floor }).stdout);
  assert.equal(report.below_floor.count, 2);
  assert.equal('below_floor' in JSON.parse(rv(['evaluate', '--json']).stdout), false);
});
