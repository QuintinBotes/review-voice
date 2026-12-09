/**
 * #595: a per-stage model floor from trusted configuration. `plan` refuses a
 * stage below its floor with exit 2 and names it, never raising it; the floor
 * and the model order are read only from --config, an absolute
 * REVIEW_VOICE_CONFIG or the base commit, never a checkout; and `evaluate`
 * flags recorded runs below the floor as it is now (docs/adr/0043).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInProcess } from '../plugins/review-voice/src/cli.ts';
import { runReview } from '../plugins/review-voice/src/review/driver.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { DEFAULT_MODEL_ORDER, modelRank } from '../plugins/review-voice/src/review/plan.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
const CONFIG_FILE = '.review-voice/config.yaml';
const REPO = 'acme/api';
const PR = 12;
const yaml = (...lines) => `${lines.join('\n')}\n`;

function temporary(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * `plan` from the bundle in a fresh repository, over one changed source file.
 * `config` goes to an absolute REVIEW_VOICE_CONFIG with `source` beside it
 * when one is given, or to the checkout's own file with `checkout: true`.
 */
function plan(t, config, { source, checkout = false, mode = 'standard' } = {}) {
  const dir = temporary(t, 'rv-595-plan-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const env = { ...process.env, REVIEW_VOICE_DATA_DIR: dir };
  delete env.REVIEW_VOICE_CONFIG;
  delete env.REVIEW_VOICE_CONFIG_SOURCE;
  if (checkout) {
    mkdirSync(join(dir, '.review-voice'));
    writeFileSync(join(dir, CONFIG_FILE), config);
  } else if (config !== null) {
    writeFileSync(join(dir, 'trusted.yaml'), config);
    env.REVIEW_VOICE_CONFIG = join(dir, 'trusted.yaml');
    if (source !== undefined) env.REVIEW_VOICE_CONFIG_SOURCE = source;
  }
  const files = [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, class: 'source' }];
  writeFileSync(join(dir, 'files.json'), JSON.stringify({ files, complexity: { level: 'normal' } }));
  writeFileSync(join(dir, 'diff.patch'), '');
  return spawnSync(process.execPath, [bundle, 'plan', '--files', join(dir, 'files.json'), '--diff-file', join(dir, 'diff.patch'), '--mode', mode], {
    cwd: dir,
    encoding: 'utf8',
    env,
  });
}

test('modelRank ranks aliases and full ids by their family word, and knows nothing else', () => {
  assert.equal(modelRank('haiku', DEFAULT_MODEL_ORDER), 0);
  assert.equal(modelRank('claude-sonnet-4-5', DEFAULT_MODEL_ORDER), 1);
  assert.equal(modelRank('us.anthropic.claude-opus-4-1-v1:0', DEFAULT_MODEL_ORDER), 2);
  assert.equal(modelRank('opus[1m]', DEFAULT_MODEL_ORDER), 2);
  assert.equal(modelRank('gpt-5', DEFAULT_MODEL_ORDER), null);
  // A full id listed in the order wins over the family word it contains.
  assert.equal(modelRank('claude-haiku-9', ['sonnet', 'claude-haiku-9', 'opus']), 1);
});

test('a stage below its floor is refused with exit 2, the stage named, and no plan printed', (t) => {
  // Standard mode verifies a minor finding on sonnet; the floor is not raised to meet it.
  const run = plan(t, yaml('review:', '  model_floor:', '    default: sonnet', '    verify: opus'));
  assert.equal(run.status, 2, run.stderr);
  assert.equal(run.stdout, '');
  assert.match(run.stderr.split('\n')[0], /^plan: refused, stage verify: sonnet is below its floor opus\./);
  assert.doesNotMatch(run.stderr, /stage (intent|analyst|edit|tie-break)/, 'only the stage below its floor is named');

  const fast = plan(t, yaml('review:', '  models: { challenge: haiku }', '  model_floor: { challenge: sonnet }'), { mode: 'fast' });
  assert.equal(fast.status, 2, 'fast mode still challenges above a nit, so its challenge model is checked');
  assert.match(fast.stderr, /stage challenge: haiku is below its floor sonnet/);
});

test('every stage at or above its floor passes, full ids included', (t) => {
  const thorough = plan(t, yaml('review:', '  model_floor:', '    default: sonnet', '    verify: opus', '    challenge: opus'), { mode: 'thorough' });
  assert.equal(thorough.status, 0, thorough.stderr);
  assert.equal(JSON.parse(thorough.stdout).stages.verify.model, 'opus');

  const overridden = plan(t, yaml('review:', '  models: { verify: claude-opus-4-1, challenge: opus }', '  model_floor: { default: sonnet, verify: opus, challenge: opus }'));
  assert.equal(overridden.status, 0, overridden.stderr);
  assert.equal(JSON.parse(overridden.stdout).stages.verify.model, 'claude-opus-4-1');
});

test('an unknown model is refused when a floor is set, and model_order is how a new model is admitted', (t) => {
  const unknown = plan(t, yaml('review:', '  models: { edit: gpt-5 }', '  model_floor: { default: haiku }'));
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /stage edit: gpt-5 is not in review\.model_order \(haiku, sonnet, opus\)/);

  const ordered = plan(t, yaml('review:', '  models: { edit: gpt-5 }', '  model_order: [haiku, sonnet, gpt-5, opus]', '  model_floor: { default: haiku }'));
  assert.equal(ordered.status, 0, ordered.stderr);
});

test('with no floor configured the plan is exactly as before', (t) => {
  const config = yaml('review:', '  models: { verify: haiku, edit: gpt-5 }');
  const run = plan(t, config);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const withFloorKeysAbsent = JSON.parse(run.stdout);
  assert.equal(withFloorKeysAbsent.stages.verify.model, 'haiku');
  assert.equal(withFloorKeysAbsent.stages.edit.model, 'gpt-5');
  assert.equal('floor' in withFloorKeysAbsent, false);
});

test('a floor in the checkout is ignored with a warning; one from a base commit or an operator file is honoured', (t) => {
  const floor = yaml('review:', '  model_order: [opus, sonnet, haiku]', '  model_floor: { default: opus }');
  // The checkout may be the head under review: it can neither set the floor nor reorder the models.
  for (const options of [{ checkout: true }, { source: 'checkout' }]) {
    const run = plan(t, floor, options);
    assert.equal(run.status, 0, `${JSON.stringify(options)}: ${run.stderr}`);
    assert.match(run.stderr, /review\.model_floor, review\.model_order are read only from trusted configuration .*; ignoring them\./);
  }
  for (const source of ['base', 'flag', 'env', undefined]) {
    const run = plan(t, yaml('review:', '  model_floor: { verify: opus }'), { source });
    assert.equal(run.status, 2, `source ${source}: ${run.stderr}`);
    assert.match(run.stderr, /stage verify/);
  }
});

test('invalid values for the new keys warn and are ignored', (t) => {
  const dir = temporary(t, 'rv-595-load-');
  const path = join(dir, 'config.yaml');
  const load = (text) => {
    writeFileSync(path, text);
    const saved = { config: process.env.REVIEW_VOICE_CONFIG, source: process.env.REVIEW_VOICE_CONFIG_SOURCE };
    process.env.REVIEW_VOICE_CONFIG = path;
    delete process.env.REVIEW_VOICE_CONFIG_SOURCE;
    try {
      return loadConfig(dir, join(dir, 'no-baseline.yaml'));
    } finally {
      if (saved.config === undefined) delete process.env.REVIEW_VOICE_CONFIG;
      else process.env.REVIEW_VOICE_CONFIG = saved.config;
      if (saved.source !== undefined) process.env.REVIEW_VOICE_CONFIG_SOURCE = saved.source;
    }
  };
  const bad = load(yaml('review:', '  model_order: opus', '  model_floor: { verify: gpt-9, bogus: opus, edit: 3 }', '  effort_floor: extreme'));
  assert.deepEqual(bad.floor, { models: {}, order: DEFAULT_MODEL_ORDER, effort: null });
  assert.deepEqual(bad.warnings, [
    'review.model_order must be a list of distinct model names, lowest first; using haiku, sonnet, opus.',
    'review.model_floor.verify must be a model review.model_order ranks (haiku, sonnet, opus); ignoring it.',
    'review.model_floor.bogus is not a stage (default, intent, analyst, lanes, verify, tie-break, challenge, edit); ignoring it.',
    'review.model_floor.edit must be a model review.model_order ranks (haiku, sonnet, opus); ignoring it.',
    'review.effort_floor must be one of low, medium, high, xhigh, max; ignoring it.',
  ]);
  const notAMap = load(yaml('review:', '  model_floor: [opus]', '  model_order: [opus, Opus]'));
  assert.deepEqual(notAMap.floor.models, {});
  assert.deepEqual(notAMap.warnings, [
    'review.model_order must be a list of distinct model names, lowest first; using haiku, sonnet, opus.',
    'review.model_floor must be a map of stage to model name; ignoring it.',
  ]);
  const good = load(yaml('review:', '  model_floor: { default: Sonnet, verify: opus }', '  effort_floor: medium'));
  assert.deepEqual(good.warnings, []);
  assert.deepEqual(good.floor, { models: { default: 'Sonnet', verify: 'opus' }, order: DEFAULT_MODEL_ORDER, effort: 'medium' });
});

test('an effort floor with no review.efforts refuses the plan, since the runner default is not known (#603)', (t) => {
  const run = plan(t, yaml('review:', '  effort_floor: medium'));
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /^plan: refused, stage intent: no effort set \(the runner default\), which effort_floor medium cannot rank;/);
});

test('agent --model below the floor for its stage is refused before any call', (t) => {
  const dir = temporary(t, 'rv-595-agent-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const fakes = join(dir, 'fakes');
  mkdirSync(fakes);
  writeFileSync(join(fakes, 'evidence-verifier.1.json'), JSON.stringify({ output: { verifications: [] } }));
  writeFileSync(join(dir, 'schema.json'), JSON.stringify({ type: 'object' }));
  const agent = (config) => {
    writeFileSync(join(dir, 'trusted.yaml'), config);
    const env = { ...process.env, REVIEW_VOICE_DATA_DIR: dir, REVIEW_VOICE_FAKE_AGENTS: fakes, REVIEW_VOICE_CONFIG: join(dir, 'trusted.yaml') };
    delete env.REVIEW_VOICE_CONFIG_SOURCE;
    return spawnSync(process.execPath, [bundle, 'agent', '--name', 'evidence-verifier', '--model', 'haiku', '--schema', join(dir, 'schema.json')], {
      cwd: dir,
      encoding: 'utf8',
      env,
      input: 'prompt',
    });
  };
  const refused = agent(yaml('review:', '  model_floor: { default: sonnet }'));
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /^agent: refused, stage verify: haiku is below its floor sonnet\./);
  assert.equal(existsSync(join(fakes, '.calls')), false, 'no agent was called');

  const unfloored = agent(yaml('review:', '  mode: standard'));
  assert.equal(unfloored.status, 0, unfloored.stderr);
});

/** A clone whose base commit holds `baseConfig` (or no file) and whose head, checked out, changes source and holds `headConfig`. */
function repository(t, { baseConfig = null, headConfig = null } = {}) {
  const dir = temporary(t, 'rv-595-repo-');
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
  if (headConfig !== null) write(CONFIG_FILE, headConfig);
  git('add', '-A');
  git('commit', '-q', '-m', 'head');
  const head = git('rev-parse', 'HEAD');
  const patch = git('diff', base, head, '--', 'src/app.ts');
  const files = [{ filename: 'src/app.ts', status: 'modified', additions: 1, deletions: 1, changes: 2, patch: patch.slice(patch.indexOf('@@')) }];
  if (headConfig !== null) files.push({ filename: CONFIG_FILE, status: baseConfig === null ? 'added' : 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+review:' });
  return { dir, base, head, files };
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

/** The review driver in the clone, with its own store, the GitHub stub and the fake agent backend. */
async function review(t, repo, options = {}) {
  const data = temporary(t, 'rv-595-data-');
  const fakes = temporary(t, 'rv-595-fakes-');
  writeFileSync(join(fakes, 'diff-analyst.1.json'), JSON.stringify({ output: { candidates: [] } }));
  const github = fakeGitHub(repo);
  const saved = { cwd: process.cwd(), env: { ...process.env } };
  process.chdir(repo.dir);
  for (const name of ['REVIEW_VOICE_CONFIG', 'REVIEW_VOICE_CONFIG_SOURCE']) delete process.env[name];
  Object.assign(process.env, { REVIEW_VOICE_DATA_DIR: data, REVIEW_VOICE_FAKE_AGENTS: fakes, GITHUB_TOKEN: 't' });
  try {
    const report = await runReview(
      { repository: REPO, pullNumber: PR, post: false, out: null, since: null, full: false, ...options },
      {
        command: (argv, stdin) => runInProcess(argv, { stdin, fetchImpl: github }),
        client: new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: github, sleep: async () => {} }),
      },
    );
    return { report, called: existsSync(join(fakes, '.calls')) };
  } finally {
    process.chdir(saved.cwd);
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
  }
}

test('review --pr: a stage below the base commit floor stops the run with exit 2, naming it, before any agent call', async (t) => {
  const repo = repository(t, { baseConfig: yaml('review:', '  mode: standard', '  model_floor: { verify: opus }') });
  const { report, called } = await review(t, repo);
  assert.equal(report.exitCode, 2, report.error);
  assert.match(report.error, /plan exited 2: plan: refused, stage verify: sonnet is below its floor opus/);
  assert.equal(called, false, 'no agent was called');
});

test('review --pr: a floor only in the pull request head has no effect', async (t) => {
  const repo = repository(t, { headConfig: yaml('review:', '  mode: standard', '  model_floor: { default: opus }') });
  const { report, called } = await review(t, repo);
  assert.equal(report.exitCode, 0, report.error);
  assert.equal(report.configSource.kind, 'default');
  assert.equal(called, true, 'the review ran its agents on the default models');
});

test('evaluate flags the recorded runs below the current floor, and says nothing of floors without one', (t) => {
  const dir = temporary(t, 'rv-595-evaluate-');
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
  record([{ name: 'analyst', model: 'sonnet', models: ['sonnet'] }, { name: 'verifier', model: 'haiku', models: ['haiku'] }]);
  record([{ name: 'analyst', model: 'opus' }, { name: 'challenge', model: 'gpt-5', family: 'codex' }]);

  const floor = yaml('review:', '  model_floor: { default: sonnet }');
  const text = rv(['evaluate'], { config: floor });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^below floor {2}1 of 2 run\(s\)$/m);
  assert.match(text.stdout, /^ {2}\S+ {2}verifier: haiku is below its floor sonnet$/m);

  const report = JSON.parse(rv(['evaluate', '--json'], { config: floor }).stdout);
  assert.equal(report.below_floor.runs, 2);
  assert.equal(report.below_floor.count, 1);
  assert.deepEqual(report.below_floor.below[0].stages, ['verifier: haiku is below its floor sonnet']);

  const unfloored = rv(['evaluate']);
  assert.doesNotMatch(unfloored.stdout, /below floor/);
  assert.equal('below_floor' in JSON.parse(rv(['evaluate', '--json']).stdout), false);
});
