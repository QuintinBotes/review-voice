/** #588: a verifier-judged `right` severity holds a fixed boundary finding at the requested tier. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { databasePath } from '../plugins/review-voice/src/store/paths.ts';
import { runDetail } from '../plugins/review-voice/src/store/runs.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');

const candidate = {
  candidate_id: 'cand_001',
  path: 'ci/paths.ts',
  line: 2,
  category: 'reliability',
  severity: 'minor',
  claim: 'The renamed workflow path skips the required check.',
  failure_mode: 'A protected change can merge without the check running.',
  evidence: ['ci/paths.ts:2 adds a path guard shared by every workflow.'],
  technical_confidence: 0.9,
};

const patch = [
  'diff --git a/ci/paths.ts b/ci/paths.ts',
  '--- a/ci/paths.ts',
  '+++ b/ci/paths.ts',
  '@@ -1 +1,2 @@',
  ' export const sharedPaths = [];',
  '+export function SharedPipelineGuard() { return true; }',
  '',
].join('\n');

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-issue-588-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function git(dir, args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function run(dir, args, input) {
  return spawnSync(process.execPath, [bundle, ...args], {
    cwd: dir,
    encoding: 'utf8',
    input,
    env: { ...process.env, REVIEW_VOICE_DATA_DIR: join(dir, 'data') },
  });
}

function repository(dir) {
  mkdirSync(join(dir, 'ci'), { recursive: true });
  mkdirSync(join(dir, 'src', 'web'), { recursive: true });
  mkdirSync(join(dir, 'src', 'jobs'), { recursive: true });
  writeFileSync(join(dir, 'ci', 'paths.ts'), 'export const sharedPaths = [];\n');
  writeFileSync(join(dir, 'src', 'web', 'view.ts'), 'import { SharedPipelineGuard } from "../../ci/paths";\nSharedPipelineGuard();\n');
  writeFileSync(join(dir, 'src', 'jobs', 'worker.ts'), 'import { SharedPipelineGuard } from "../../ci/paths";\nSharedPipelineGuard();\n');
  git(dir, ['init', '--quiet']);
  git(dir, ['add', '.']);
  writeFileSync(join(dir, 'ci', 'paths.ts'), 'export const sharedPaths = [];\nexport function SharedPipelineGuard() { return true; }\n');
  writeFileSync(join(dir, 'change.patch'), patch);
}

function score(dir, verifications, extra, candidates = [candidate]) {
  const verification = join(dir, 'verification.json');
  writeFileSync(verification, JSON.stringify(verifications));
  return run(
    dir,
    ['score', '--verification', verification, '--diff-file', join(dir, 'change.patch'), ...extra],
    JSON.stringify({ candidates }),
  );
}


function scoreOne(category, verification) {
  return withDir((dir) => {
    repository(dir);
    const scored = score(dir, [{ candidate_id: 'cand_001', verified: true, technical_confidence: 0.9, ...verification }], ['--min-score', '0'], [{ ...candidate, category }]);
    assert.equal(scored.status, 0, scored.stderr);
    return JSON.parse(scored.stdout).scores[0].severity;
  });
}

const held = /held at minor because the verifier judged the requested severity right \(severity_fit: right\)/;
const raised = /raised above the requested minor because \w+ names a breach by itself/;

test('#588: security with severity_fit right is held at the requested tier', () => {
  const s = scoreOne('security', { severity_fit: 'right' });
  assert.equal(s.severity, 'minor');
  assert.match(s.reason, held);
});

test('#588: security without severity_fit is still raised', () => {
  const s = scoreOne('security', {});
  assert.notEqual(s.severity, 'minor');
  assert.match(s.reason, raised);
});

test('#588: authorization with severity_fit right is held too', () => {
  const s = scoreOne('authorization', { severity_fit: 'right' });
  assert.equal(s.severity, 'minor');
  assert.match(s.reason, held);
});

test('#588: severity_fit too_high on security is still raised here', () => {
  const s = scoreOne('security', { severity_fit: 'too_high' });
  assert.notEqual(s.severity, 'minor');
  assert.match(s.reason, raised);
});
