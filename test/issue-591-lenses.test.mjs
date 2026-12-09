/**
 * Issue 591: team lenses. A lens is a versioned checklist under
 * .review-voice/lenses/, selected by code from the change, read from the base
 * commit, capped loudly, answered by the analyst in lens_checks, attributed to
 * candidates by lens_id, measured as precision_breakdown.by_lens, and
 * exportable as another reviewer's rule file (docs/adr/0044).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frontmatterPaths } from '../plugins/review-voice/src/conventions/globs.ts';
import { assessComplexity } from '../plugins/review-voice/src/diff/complexity.ts';
import { parseLens } from '../plugins/review-voice/src/lenses/lenses.ts';
import { loadConfig } from '../plugins/review-voice/src/policy/load.ts';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { recordFeedback } from '../plugins/review-voice/src/store/feedback.ts';
import { recordRun, recordedLenses, runDetail } from '../plugins/review-voice/src/store/runs.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
delete process.env.REVIEW_VOICE_CONFIG;

const lens = ({ id = 'orm-n-plus-one', version = 3, extra = '', triggers = "  paths: ['src/**/data/**']\n  added_line_patterns: ['\\.Include\\(']" } = {}) =>
  [
    '---',
    `id: ${id}`,
    `version: ${version}`,
    'owners: [acme/data]',
    'category: performance',
    'triggers:',
    triggers,
    'min_tier: important',
    extra,
    '---',
    'Does any loop run a query per item? Is eager loading used where a projection would do?',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n');

const LENS = lens({ extra: "precheck:\n  grep: '.Include('" });

/** A repository whose base commit holds `base` and whose head adds `change`; returns the paths of files.json and diff.patch. */
function repository(t, base, change) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rv-591-')));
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
  write({ 'README.md': '# x\n', ...base });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  write(change);
  git('add', '-A');
  git('commit', '-q', '-m', 'head');
  const out = join(dir, '.rv');
  mkdirSync(out);
  const files = join(out, 'files.json');
  const diff = join(out, 'diff.patch');
  writeFileSync(diff, git('diff', baseSha, 'HEAD') + '\n');
  const paths = git('diff', '--name-only', baseSha, 'HEAD').split('\n');
  writeFileSync(files, JSON.stringify({ files: paths.map((path) => ({ path, status: 'modified', reviewed: true })) }));
  return { dir, base: baseSha, files, diff };
}

function cli(dir, args, input) {
  const result = spawnSync(process.execPath, [bundle, ...args], {
    cwd: dir,
    input,
    encoding: 'utf8',
    env: { ...process.env, REVIEW_VOICE_DATA_DIR: join(dir, '.rv', 'data') },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const select = (repo) => cli(repo.dir, ['lenses', '--files', repo.files, '--diff-file', repo.diff, '--ref', repo.base]);

const DATA_CHANGE = { 'src/orders/data/repo.ts': 'export const load = (db) => db.orders.Include(o => o.lines);\n' };

test('a lens fires on a matching change, records each trigger that fired, and its grep precheck is lens_signal evidence', (t) => {
  const repo = repository(t, { '.review-voice/lenses/orm-n-plus-one.md': LENS }, DATA_CHANGE);
  const run = select(repo);
  assert.equal(run.code, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.lenses.map((entry) => [entry.id, entry.version, entry.min_tier]), [['orm-n-plus-one', 3, 'important']]);
  const [selected] = report.lenses;
  assert.deepEqual(selected.triggers, [
    { kind: 'paths', value: 'src/**/data/**', files: ['src/orders/data/repo.ts'] },
    { kind: 'added_line_patterns', value: '\\.Include\\(', files: ['src/orders/data/repo.ts'] },
  ]);
  assert.deepEqual(selected.files, ['src/orders/data/repo.ts']);
  assert.match(selected.checklist, /query per item/);
  assert.deepEqual(report.signals.map((s) => [s.kind, s.tool, s.path, s.line]), [['lens_signal', 'lens:orm-n-plus-one', 'src/orders/data/repo.ts', 1]]);

  // Through the evidence path: one command outcome per lens, and a candidate restating it is never held as a tool repeat.
  writeFileSync(join(repo.dir, '.rv', 'lenses.json'), run.stdout);
  const evidence = cli(repo.dir, ['evidence', '--diff-file', repo.diff, '--lenses', join(repo.dir, '.rv', 'lenses.json')]);
  assert.equal(evidence.code, 0, evidence.stderr);
  const report2 = JSON.parse(evidence.stdout);
  assert.deepEqual(report2.commands.map((c) => c.name), ['lens:orm-n-plus-one']);
  assert.deepEqual(report2.signals.map((s) => s.kind), ['lens_signal']);
  writeFileSync(join(repo.dir, '.rv', 'evidence.json'), evidence.stdout);
});

test('a lens does not fire on a change none of its triggers match', (t) => {
  const repo = repository(t, { '.review-voice/lenses/orm-n-plus-one.md': LENS }, { 'src/ui/view.ts': 'export const view = 1;\n' });
  const run = select(repo);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).lenses, []);
});

test('a label trigger fires only when the manifest carries the label, and owners never fire yet', (t) => {
  const repo = repository(
    t,
    { '.review-voice/lenses/db-area.md': lens({ id: 'db-area', triggers: "  labels: ['area:database']\n  owners: ['acme/data']" }) },
    { 'src/ui/view.ts': 'export const view = 1;\n' },
  );
  assert.deepEqual(JSON.parse(select(repo).stdout).lenses, []);
  const manifest = JSON.parse(readFileSync(repo.files, 'utf8'));
  writeFileSync(repo.files, JSON.stringify({ ...manifest, labels: ['area:database'] }));
  const [selected] = JSON.parse(select(repo).stdout).lenses;
  assert.deepEqual(selected.triggers, [{ kind: 'labels', value: 'area:database', files: ['src/ui/view.ts'] }]);
});

test('a lens the pull request changes or adds is not used: the base commit wins', (t) => {
  const looser = lens({ version: 4, triggers: "  paths: ['**']" });
  const repo = repository(
    t,
    { '.review-voice/lenses/orm-n-plus-one.md': LENS },
    { 'src/ui/view.ts': 'export const view = 1;\n', '.review-voice/lenses/orm-n-plus-one.md': looser, '.review-voice/lenses/sneaky.md': lens({ id: 'sneaky', triggers: "  paths: ['**']" }) },
  );
  // The checkout holds the head's lenses, and both fire there.
  const checkout = cli(repo.dir, ['lenses', '--files', repo.files, '--diff-file', repo.diff]);
  assert.deepEqual(JSON.parse(checkout.stdout).lenses.map((entry) => `${entry.id}@${entry.version}`), ['orm-n-plus-one@4', 'sneaky@3']);
  // Read from the base, neither the loosened lens nor the new one is used.
  assert.deepEqual(JSON.parse(select(repo).stdout).lenses, []);
  // A change to a lens is always sensitive, whatever the configured lists say.
  const files = [{ path: '.review-voice/lenses/orm-n-plus-one.md', status: 'modified', class: 'docs', language: null, additions: 1, deletions: 1, reviewed: true }];
  const assessment = assessComplexity('', files, { sensitivePaths: [], sensitiveExemptPaths: ['**'] });
  assert.ok(JSON.stringify(assessment).includes('.review-voice/lenses/orm-n-plus-one.md'), JSON.stringify(assessment));
});

test('a selection over the cap fails loudly and writes nothing', (t) => {
  const repo = repository(
    t,
    {
      '.review-voice/lenses/orm-n-plus-one.md': LENS,
      '.review-voice/lenses/data-writes.md': lens({ id: 'data-writes', triggers: "  paths: ['src/**/data/**']" }),
      '.review-voice/config.yaml': 'lenses:\n  max_selected: 1\n',
    },
    DATA_CHANGE,
  );
  const run = cli(repo.dir, ['lenses', '--files', repo.files, '--diff-file', repo.diff, '--ref', repo.base]);
  assert.equal(run.code, 1);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /2 lenses \(data-writes, orm-n-plus-one\).*over the cap of 1 lenses and 12000 bytes.*Nothing was trimmed/s);

  writeFileSync(join(repo.dir, '.review-voice', 'config.yaml'), 'lenses:\n  max_selected: 8\n  max_bytes: 50\n');
  const bytes = cli(repo.dir, ['lenses', '--files', repo.files, '--diff-file', repo.diff, '--ref', repo.base]);
  assert.equal(bytes.code, 1);
  assert.match(bytes.stderr, /over the cap of 8 lenses and 50 bytes/);
});

test('a bad cap in the configuration warns and keeps the default', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-591-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.review-voice'));
  writeFileSync(join(dir, '.review-voice', 'config.yaml'), 'lenses:\n  max_selected: 0\n  max_bytes: big\n  bogus: 1\n');
  const config = loadConfig(dir, join(tmpdir(), 'rv-no-such-baseline.yaml'));
  assert.deepEqual(config.lenses, { maxLenses: 8, maxBytes: 12000, directories: ['.review-voice/lenses'] });
  for (const warning of [
    'lenses.max_selected must be a whole number above zero; using 8.',
    'lenses.max_bytes must be a whole number above zero; using 12000.',
    'lenses.bogus is not a setting Review Voice reads; ignoring it.',
  ]) assert.ok(config.warnings.includes(warning), config.warnings.join('\n'));
});

test('invalid frontmatter warns on stderr and that lens is skipped; the others still fire', (t) => {
  const misspelt = LENS.replace('id: orm-n-plus-one', 'id: broken').replace('triggers:', 'trigers:');
  const repo = repository(t, { '.review-voice/lenses/orm-n-plus-one.md': LENS, '.review-voice/lenses/broken.md': misspelt, '.review-voice/lenses/not-yaml.md': '---\nid: [\n---\nbody\n' }, DATA_CHANGE);
  const run = select(repo);
  assert.equal(run.code, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.lenses.map((entry) => entry.id), ['orm-n-plus-one']);
  assert.deepEqual(report.skipped.map((entry) => entry.path), ['.review-voice/lenses/broken.md', '.review-voice/lenses/not-yaml.md']);
  assert.match(run.stderr, /Lens \.review-voice\/lenses\/broken\.md skipped: trigers is not a lens key/);
  assert.match(run.stderr, /Lens \.review-voice\/lenses\/not-yaml\.md skipped: frontmatter is not YAML/);

  for (const [text, reason] of [
    [LENS.replace('version: 3', 'version: 0'), /version/],
    [LENS.replace('category: performance', 'category: vibes'), /category must be one of/],
    [LENS.replace("['\\.Include\\(']", "['(']"), /not a regular expression/],
    [LENS.replace('id: orm-n-plus-one', 'id: other'), /must match the file name/],
    [LENS.replace("grep: '.Include('", 'semgrep: ../rule.yaml'), /precheck.semgrep must name/],
    [LENS.replace(/---\nDoes[\s\S]*$/, '---\n'), /checklist body is empty/],
  ]) assert.match(String(parseLens('.review-voice/lenses/orm-n-plus-one.md', text)), reason);
});

const CANDIDATE = {
  candidate_id: 'cand_001',
  path: 'src/orders/data/repo.ts',
  line: 1,
  category: 'performance',
  severity: 'important',
  claim: 'Each order loads its lines in a separate query.',
  failure_mode: 'A page of 50 orders runs 51 queries.',
  evidence: ['src/orders/data/repo.ts:1 includes lines per order.'],
  technical_confidence: 0.8,
};

test('check-candidates refuses output missing a selected lens answer, and accepts it once present', (t) => {
  const repo = repository(t, { '.review-voice/lenses/orm-n-plus-one.md': LENS }, DATA_CHANGE);
  const lenses = join(repo.dir, '.rv', 'lenses.json');
  writeFileSync(lenses, select(repo).stdout);
  const check = (output) => cli(repo.dir, ['check-candidates', '--lenses', lenses], JSON.stringify(output));

  const missing = check({ candidates: [] });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /lens check: lens orm-n-plus-one has no answer in lens_checks/);
  assert.match(missing.stderr, /re-run the analyst once|Re-run the analyst once/);

  const clear = check({ candidates: [], lens_checks: [{ lens_id: 'orm-n-plus-one', status: 'clear', line: 'The query is batched once per page.' }] });
  assert.equal(clear.code, 0, clear.stderr);

  const attributed = check({ candidates: [{ ...CANDIDATE, lens_id: 'orm-n-plus-one' }], lens_checks: [{ lens_id: 'orm-n-plus-one', status: 'finding', line: 'Lines load per order.' }] });
  assert.equal(attributed.code, 0, attributed.stderr);

  const inconsistent = check({ candidates: [{ ...CANDIDATE, lens_id: 'orm-n-plus-one' }], lens_checks: [{ lens_id: 'orm-n-plus-one', status: 'clear', line: 'Fine.' }] });
  assert.equal(inconsistent.code, 2);
  assert.match(inconsistent.stderr, /lens_id orm-n-plus-one is answered clear, not finding/);
  const unknown = check({ candidates: [], lens_checks: [{ lens_id: 'orm-n-plus-one', status: 'maybe', line: '' }, { lens_id: 'other', status: 'clear', line: 'x' }] });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /status must be one of clear, finding, not_applicable/);
  assert.match(unknown.stderr, /"other" is not a selected lens/);

  // Without --lenses the answer is not asked for, as before.
  assert.equal(cli(repo.dir, ['check-candidates'], JSON.stringify({ candidates: [] })).code, 0);
});

test('a finding raised under a lens is recorded with its lens, explain shows the lens and its answer, and evaluate --json has its by_lens row', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-591-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'review-voice.db'));
  try {
    const report = {
      lenses: [{ id: 'orm-n-plus-one', version: 3, path: '.review-voice/lenses/orm-n-plus-one.md', triggers: [{ kind: 'paths', value: 'src/**/data/**', files: ['src/a.ts'] }], files: ['src/a.ts'], checklist: 'x' }],
      signals: [],
    };
    const lenses = recordedLenses(report, [{ lens_id: 'orm-n-plus-one', status: 'finding', line: 'Lines load per order.' }]);
    const finding = (line, word) => `[minor] \`src/a.ts:${line}\` - ${word} problem here. It fails. Fix it.`;
    recordRun(db, {
      repository: 'org/a',
      baseRef: null,
      headRef: null,
      diff: 'd',
      output: [finding(1, 'First'), finding(2, 'Second'), finding(3, 'Third')].join('\n\n'),
      candidates: [
        { path: 'src/a.ts', line: 1, category: 'performance', lens_id: 'orm-n-plus-one' },
        { path: 'src/a.ts', line: 2, category: 'performance', lens_id: 'orm-n-plus-one' },
        { path: 'src/a.ts', line: 3, category: 'correctness' },
      ],
      lenses,
    });
    recordFeedback(db, { findingRef: 'rv_01', action: 'keep', actor: 'owner' });
    recordFeedback(db, { findingRef: 'rv_02', action: 'dismiss', actor: 'owner' });
    recordFeedback(db, { findingRef: 'rv_03', action: 'keep', actor: 'owner' });
    assert.equal(runDetail(db).findings[0].lensId, 'orm-n-plus-one');
    assert.equal(runDetail(db).findings[2].lensId, undefined);
  } finally {
    db.close();
  }
  const run = (args) => spawnSync(process.execPath, [bundle, ...args], { encoding: 'utf8', env: { ...process.env, REVIEW_VOICE_DATA_DIR: dir } });
  const evaluation = run(['evaluate', '--json']);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  assert.deepEqual(JSON.parse(evaluation.stdout).precision_breakdown.by_lens, { 'orm-n-plus-one': { kept: 1, dismissed: 1, precision: 0.5 } });
  const explain = run(['explain']);
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stdout, /  lens              orm-n-plus-one/);
  assert.match(explain.stdout, /Lenses \(1\):\n  orm-n-plus-one v3  finding - Lines load per order\.\n      paths src\/\*\*\/data\/\*\*: src\/a\.ts/);
});

test('lenses export writes the rule formats the conventions import reads, and never replaces a file', (t) => {
  const repo = repository(t, {}, { '.review-voice/lenses/orm-n-plus-one.md': LENS, '.review-voice/lenses/db-area.md': lens({ id: 'db-area', triggers: "  labels: ['area:database']" }) });
  const out = join(repo.dir, '.rv', 'export');

  const copilot = cli(repo.dir, ['lenses', 'export', '--format', 'copilot', '--out', out]);
  assert.equal(copilot.code, 0, copilot.stderr);
  assert.deepEqual(JSON.parse(copilot.stdout).written, ['.github/instructions/db-area.instructions.md', '.github/instructions/orm-n-plus-one.instructions.md']);
  const scoped = readFileSync(join(out, '.github/instructions/orm-n-plus-one.instructions.md'), 'utf8');
  assert.deepEqual(frontmatterPaths(scoped), ['src/**/data/**']);
  assert.match(scoped, /Applies when an added line matches `\\\.Include\\\(`\./);
  assert.match(scoped, /query per item/);
  assert.deepEqual(frontmatterPaths(readFileSync(join(out, '.github/instructions/db-area.instructions.md'), 'utf8')), ['**']);

  const cursor = cli(repo.dir, ['lenses', 'export', '--format', 'cursor', '--out', out]);
  assert.equal(cursor.code, 0, cursor.stderr);
  const rule = readFileSync(join(out, '.cursor/rules/orm-n-plus-one.mdc'), 'utf8');
  assert.deepEqual(frontmatterPaths(rule), ['src/**/data/**']);
  assert.match(rule, /alwaysApply: false/);
  assert.match(readFileSync(join(out, '.cursor/rules/db-area.mdc'), 'utf8'), /alwaysApply: true/);

  const review = cli(repo.dir, ['lenses', 'export', '--format', 'review', '--out', out]);
  assert.equal(review.code, 0, review.stderr);
  const text = readFileSync(join(out, 'REVIEW.md'), 'utf8');
  assert.match(text, /^# Review checklists/);
  assert.match(text, /## orm-n-plus-one \(version 3, performance\)\n\nApplies when a changed path matches `src\/\*\*\/data\/\*\*`; or an added line matches/);
  assert.match(text, /## db-area .*\n\nApplies when the pull request has the label `area:database`\./);

  assert.equal(cli(repo.dir, ['lenses', 'export', '--format', 'bugbot', '--out', out]).code, 0);
  assert.ok(existsSync(join(out, '.cursor/BUGBOT.md')));

  const again = cli(repo.dir, ['lenses', 'export', '--format', 'review', '--out', out]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /REVIEW\.md exists; nothing was written/);
  assert.equal(cli(repo.dir, ['lenses', 'export', '--format', 'jira', '--out', out]).code, 2);
});

test('a semgrep precheck runs only with static_evidence.enabled, through the SARIF path, as lens_signal; a grep precheck runs without it', (t) => {
  const withRule = lens({ extra: 'precheck:\n  semgrep: .review-voice/lenses/rules/orm.yaml' });
  const grepLens = lens({ id: 'data-grep', triggers: "  paths: ['src/**/data/**']", extra: "precheck:\n  grep: '.Include('" });
  const repo = repository(
    t,
    { '.review-voice/lenses/orm-n-plus-one.md': withRule, '.review-voice/lenses/data-grep.md': grepLens, '.review-voice/lenses/rules/orm.yaml': 'rules: []\n' },
    DATA_CHANGE,
  );
  const lenses = join(repo.dir, '.rv', 'lenses.json');
  const selected = select(repo);
  assert.equal(selected.code, 0, selected.stderr);
  writeFileSync(lenses, selected.stdout);
  assert.deepEqual(JSON.parse(selected.stdout).lenses[1].precheck, { semgrep: '.review-voice/lenses/rules/orm.yaml', rule: 'rules: []\n' });

  // A stand-in semgrep that records its arguments and prints one SARIF result.
  const bin = join(repo.dir, '.rv', 'bin');
  mkdirSync(bin);
  const sarif = {
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'Semgrep', rules: [{ id: 'orm-include' }] } }, results: [{ ruleId: 'orm-include', message: { text: 'Include inside a loop.' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/orders/data/repo.ts' }, region: { startLine: 1 } } }] }] }],
  };
  writeFileSync(join(bin, 'semgrep'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(repo.dir, '.rv', 'argv.txt')}"\ncat <<'EOF'\n${JSON.stringify(sarif)}\nEOF\n`);
  chmodSync(join(bin, 'semgrep'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, REVIEW_VOICE_DATA_DIR: join(repo.dir, '.rv', 'data') };
  const grepHit = ['lens_signal', 'lens:data-grep', 'src/orders/data/repo.ts', 1];

  // Without the switch (ADR 0003): semgrep is never started and is named as not run; the grep precheck still runs.
  const unswitched = spawnSync(process.execPath, [bundle, 'evidence', '--lenses', lenses], { cwd: repo.dir, encoding: 'utf8', env });
  assert.equal(unswitched.status, 0, unswitched.stderr);
  const without = JSON.parse(unswitched.stdout);
  assert.equal(existsSync(join(repo.dir, '.rv', 'argv.txt')), false, 'the semgrep stand-in was not invoked');
  assert.deepEqual(without.didNotRun, ['lens:orm-n-plus-one']);
  assert.ok(!without.commands.some((command) => command.name === 'lens:orm-n-plus-one'), 'no outcome implies semgrep ran');
  assert.deepEqual(without.signals.map((s) => [s.kind, s.tool, s.path, s.line]), [grepHit]);

  writeFileSync(join(repo.dir, '.review-voice', 'config.yaml'), 'static_evidence:\n  enabled: true\n');
  const evidence = spawnSync(process.execPath, [bundle, 'evidence', '--lenses', lenses], { cwd: repo.dir, encoding: 'utf8', env });
  assert.equal(evidence.status, 0, evidence.stderr);
  const report = JSON.parse(evidence.stdout);
  assert.deepEqual(report.signals.map((s) => [s.kind, s.tool, s.path, s.line]), [grepHit, ['lens_signal', 'lens:orm-n-plus-one', 'src/orders/data/repo.ts', 1]]);
  assert.deepEqual(report.didNotRun, []);
  const argv = readFileSync(join(repo.dir, '.rv', 'argv.txt'), 'utf8').split('\n');
  assert.ok(argv.includes('./src/orders/data/repo.ts') && argv.includes('--sarif'), argv.join(' '));

  const off = spawnSync(process.execPath, [bundle, 'evidence', '--lenses', lenses], { cwd: repo.dir, encoding: 'utf8', env: { ...env, REVIEW_VOICE_NO_COMMANDS: '1' } });
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(off.stdout).didNotRun, ['lens:orm-n-plus-one']);
});
