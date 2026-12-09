/**
 * Lens folders: `lenses.directories` names the folders lenses are read from, in
 * order, the first folder winning an id two of them use; a lens may also be
 * written in the description and when format (docs/adr/0044).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLens } from '../plugins/review-voice/src/lenses/lenses.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
delete process.env.REVIEW_VOICE_CONFIG;

const WHEN_LENS = [
  '---',
  'description: Queries in a loop over data access code',
  'when:',
  "  paths: ['src/**/data/**']",
  "  labels: ['scope: billing']",
  'pass: agent',
  'model: stronger',
  'tools: [code]',
  'effort: high',
  '---',
  '## Rule',
  'Flag a query that runs once per item of a loop.',
  '',
].join('\n');

const NATIVE_LENS = [
  '---',
  'id: queries-in-loops',
  'version: 2',
  'category: performance',
  'triggers:',
  "  paths: ['src/**']",
  '---',
  'The native checklist.',
  '',
].join('\n');

function configWith(t, yaml) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-lens-dirs-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.review-voice'));
  writeFileSync(join(dir, '.review-voice', 'config.yaml'), yaml);
  return loadConfig(dir, join(tmpdir(), 'rv-no-such-baseline.yaml'));
}

test('lenses.directories defaults to .review-voice/lenses and takes folders inside the repository', (t) => {
  assert.deepEqual(configWith(t, 'lenses:\n  max_selected: 4\n').lenses.directories, ['.review-voice/lenses']);
  assert.deepEqual(configWith(t, "lenses:\n  directories: ['.review-voice/lenses', 'shared/lenses/']\n").lenses.directories, ['.review-voice/lenses', 'shared/lenses']);
  for (const bad of ["['/etc/lenses']", "['../other/lenses']", "['a/../../b']", '[]', "['']", 'lenses', '[3]']) {
    const config = configWith(t, `lenses:\n  directories: ${bad}\n`);
    assert.deepEqual(config.lenses.directories, ['.review-voice/lenses'], bad);
    assert.ok(
      config.warnings.some((w) => w.startsWith('lenses.directories must be a non-empty list of folders inside the repository')),
      `${bad}: ${config.warnings.join('\n')}`,
    );
  }
});

test('a lens in the description and when format is read: id from the file name, its triggers, the description leading the checklist', () => {
  const lens = parseLens('shared/lenses/queries-in-loops.md', WHEN_LENS);
  assert.deepEqual(lens, {
    id: 'queries-in-loops',
    version: 1,
    owners: [],
    category: 'correctness',
    minTier: null,
    path: 'shared/lenses/queries-in-loops.md',
    triggers: { paths: ['src/**/data/**'], addedLinePatterns: [], labels: ['scope: billing'], owners: [], signals: [] },
    precheck: null,
    checklist: 'Queries in a loop over data access code\n\n## Rule\nFlag a query that runs once per item of a loop.',
  });
});

test('a bad lens in the description and when format is refused with the reason', () => {
  const both = "  paths: ['src/**/data/**']\n  labels: ['scope: billing']";
  const cases = [
    [WHEN_LENS.replace('effort: high', 'severity: high'), /severity is not a lens key/],
    [WHEN_LENS.replace('description: Queries in a loop over data access code\n', ''), /description must be one non-empty line/],
    [WHEN_LENS.replace(both, '  branches: [main]'), /when\.branches is not a trigger/],
    [WHEN_LENS.replace(both, '  paths: []'), /could never fire/],
    [WHEN_LENS.replace("  paths: ['src/**/data/**']", '  paths: [3]'), /when\.paths must be a list/],
    [WHEN_LENS.slice(0, WHEN_LENS.indexOf('## Rule')), /checklist body is empty/],
  ];
  for (const [text, reason] of cases) assert.match(String(parseLens('lenses/queries-in-loops.md', text)), reason);
  assert.match(String(parseLens('lenses/Queries_In_Loops.md', WHEN_LENS)), /file name must be lower-case/);
});

test('lenses read every configured folder from the base commit, and the first folder wins an id two of them use', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rv-lens-dirs-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  write({
    '.review-voice/config.yaml': "lenses:\n  directories: ['.review-voice/lenses', 'shared/lenses']\n",
    '.review-voice/lenses/queries-in-loops.md': NATIVE_LENS,
    'shared/lenses/queries-in-loops.md': WHEN_LENS,
    'shared/lenses/billing-scope.md': WHEN_LENS.replace("  paths: ['src/**/data/**']\n", ''),
  });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const out = join(dir, '.rv');
  mkdirSync(out);
  const files = join(out, 'files.json');
  writeFileSync(files, JSON.stringify({ files: [{ path: 'src/orders/data/repo.ts', status: 'modified', reviewed: true }], labels: ['scope: billing'] }));
  const run = spawnSync(process.execPath, [bundle, 'lenses', '--files', files, '--ref', base], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, REVIEW_VOICE_DATA_DIR: join(out, 'data') },
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(
    report.lenses.map((lens) => [lens.id, lens.version, lens.path]),
    [
      ['queries-in-loops', 2, '.review-voice/lenses/queries-in-loops.md'],
      ['billing-scope', 1, 'shared/lenses/billing-scope.md'],
    ],
  );
  assert.deepEqual(report.skipped.map((entry) => entry.path), ['shared/lenses/queries-in-loops.md']);
  assert.match(run.stderr, /Lens shared\/lenses\/queries-in-loops\.md skipped: \.review-voice\/lenses\/queries-in-loops\.md has the same id/);
});

test('a label trigger with a glob character matches as a glob, ignoring case; a plain label still matches exactly', async () => {
  const { selectLenses } = await import('../plugins/review-voice/src/lenses/lenses.ts');
  const lens = parseLens('.moxly/lenses/area.md', ['---', 'description: Area lens', 'when:', "  labels: ['area.*', 'scope: billing']", '---', '## Rule', 'Check it.', ''].join('\n'));
  assert.equal(typeof lens, 'object');
  const fires = (labels) => selectLenses([lens], { files: [{ path: 'a.ts' }], labels }, '').length === 1;
  assert.equal(fires(['Area.Billing']), true);
  assert.equal(fires(['area']), false);
  assert.equal(fires(['scope: billing']), true);
  assert.equal(fires(['scope: billing-extra']), false);
  assert.equal(fires([]), false);
});
