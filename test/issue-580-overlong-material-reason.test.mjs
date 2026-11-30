/**
 * #580: an overlong material_reason is shortened at a word boundary with a
 * warning, instead of refusing the whole verification file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verificationProblem } from '../plugins/review-voice/src/cli/shared.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');

function check(entries) {
  return spawnSync(process.execPath, [bundle, 'check-verification'], {
    encoding: 'utf8',
    input: JSON.stringify({ verifications: entries }),
  });
}
const base = { candidate_id: 'c1', verified: true, technical_confidence: 0.9 };

test('an overlong material_reason is accepted with a warning naming the entry', () => {
  const result = check([{ ...base, material_reason: 'callers wait '.repeat(40) }]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /entry 0 \(c1\).*material_reason.*truncated/);
});

test('the truncated reason ends on a whole word within 300 characters', () => {
  const entry = { ...base, material_reason: 'callers wait '.repeat(40) };
  assert.equal(verificationProblem([entry]), null);
  assert.ok(entry.material_reason.length <= 300);
  assert.match(entry.material_reason, /callers wait$/);
});

test('a non-boolean material is still refused', () => {
  const result = check([{ ...base, material: 'no', material_reason: 'x '.repeat(200) }]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /material must be true or false/);
});
