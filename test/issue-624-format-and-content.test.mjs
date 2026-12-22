/** #624: a format violation hid the content violations on the same line. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOutput } from '../plugins/review-voice/src/contract/validate.ts';

const bundle = join(dirname(dirname(fileURLToPath(import.meta.url))), 'plugins/review-voice/dist/review-voice.mjs');
const PROSE = 'Two domains never conflict here.';

function codes(output) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-624-'));
  try {
    const scores = join(dir, 'scores.json');
    writeFileSync(scores, JSON.stringify({ eligible: [{ candidateId: 'c1', path: 'adrs/A.md', line: 170, severity: 'minor', claim: 'Two domains can conflict.' }] }));
    const result = spawnSync(process.execPath, [bundle, 'validate-output', '--scores', scores, '--json'], { input: output, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    return JSON.parse(result.stdout).violations.map((v) => v.code);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#624: a readable line reports its format and its content together', () => {
  for (const line of [
    `minor adrs/A.md:170 - ${PROSE}`,
    `[minor] adrs/A.md:170 - ${PROSE}`,
    `[minor] \`adrs/A.md:170\` \u2014 ${PROSE}`,
    `[minor] \`adrs/A.md:170\` ${PROSE}`,
    `- **[minor]** \`adrs/A.md:170\`: ${PROSE}`,
    `[critical] \`adrs/A.md:170\` - ${PROSE}`,
  ]) {
    assert.deepEqual(codes(`${line}\n`), ['format', 'unbacked_absolute'], line);
  }
  assert.deepEqual(codes(`[minor] \`adrs/A.md:170\` - ${PROSE}\n`), ['unbacked_absolute']);
});

test('#624: the score at the location and the word limit are checked too', () => {
  assert.ok(codes('important adrs/A.md:170 - Two domains conflict.\n').includes('severity_mismatch'));
  const long = validateOutput(`minor a.ts:1 - ${'word '.repeat(60)}`);
  assert.deepEqual(long.violations.map((v) => v.code), ['format', 'finding_too_long']);
});

test('#624: a line that cannot be read says its content was not checked', () => {
  const { violations } = validateOutput('[minor] somewhere in the file - it breaks.');
  assert.deepEqual(violations.map((v) => v.code), ['format']);
  assert.match(violations[0].message, /content was not checked/);
});

test('#624: a wrapped line that looks like a finding leaves a valid output valid', () => {
  assert.equal(validateOutput('[minor] `a.ts:1` - The cap is\nminor b.ts:2 - it is skipped.').valid, true);
  assert.equal(validateOutput('Nothing to report.').violations[0].code, 'no_findings_response');
});
