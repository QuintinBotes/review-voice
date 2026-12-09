/**
 * #586: a candidate check-candidates linked to another reviewer's comment
 * (`possibleRepeatOf` kind `thread`) and the verifier marked `is_repeat: true`
 * is held as a repeat in `repeats`, which `record --held` reads, not posted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { heldProblem, normaliseHeld } from '../plugins/review-voice/src/store/runs.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');
delete process.env.REVIEW_VOICE_CONFIG;

// The issue's repro: few shared words, the same point, same path and line.
const THREAD = {
  kind: 'thread',
  author: 'acme-bot',
  path: 'OWNERS',
  line: 4,
  excerpt: 'X is `foo/Bar`, not `foo/bar`; paths are case-sensitive, so this rule matches nothing',
};
const candidate = (over = {}) => ({
  candidate_id: 'cand_001',
  path: 'OWNERS',
  line: 4,
  category: 'correctness',
  severity: 'minor',
  claim: 'The rule for the module says `Bar` but the directory is `bar`; matching is case-sensitive, so the handover does not happen.',
  failure_mode: 'Reviews for the module are not routed to its owners.',
  evidence: ['OWNERS:4 names foo/Bar; the directory on disk is foo/bar.'],
  technical_confidence: 0.9,
  possibleRepeatOf: THREAD,
  ...over,
});
const REPEAT = { candidate_id: 'cand_001', verified: true, technical_confidence: 0.9, is_repeat: true };

function score(raw, verification, args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-586-'));
  try {
    writeFileSync(join(dir, 'verification.json'), JSON.stringify([verification]));
    const r = spawnSync(process.execPath, [bundle, 'score', '--verification', join(dir, 'verification.json'), '--min-score', '0', ...args], {
      cwd: dir,
      encoding: 'utf8',
      input: JSON.stringify({ candidates: [raw] }),
      env: { ...process.env, REVIEW_VOICE_DATA_DIR: join(dir, 'data') },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a verified thread repeat the verifier marked is held in repeats, not eligible', () => {
  const out = score(candidate(), REPEAT);
  assert.deepEqual(out.eligible, []);
  assert.deepEqual(out.rejected, []);
  assert.equal(out.repeats.length, 1);
  const [entry] = out.repeats;
  assert.equal(entry.candidate_id, 'cand_001');
  assert.equal(entry.author, 'acme-bot');
  assert.equal(entry.commentPath, 'OWNERS');
  assert.equal(entry.commentLine, 4);
  assert.match(entry.reason, /same point as acme-bot's comment at OWNERS:4/);
  // What `record --held` does with a raw entry.
  const held = normaliseHeld(entry);
  assert.equal(heldProblem(held), null);
  assert.equal(held.verdict, 'repeat');
  assert.equal(held.source, 'verifier');
  assert.equal(held.path, 'OWNERS');
  assert.equal(held.line, 4);
});

test('the owner can --promote a finding the verifier wrongly marked as a repeat', () => {
  const out = score(candidate(), REPEAT, ['--promote', 'cand_001']);
  assert.equal(out.eligible.length, 1);
  assert.deepEqual(out.repeats, []);
  assert.equal(out.scores[0].ownerPromotion.gate, 'repeat');
  assert.match(out.scores[0].ownerPromotion.heldBecause, /same point as acme-bot's comment/);
});

test('is_repeat is ignored on a candidate with no possibleRepeatOf', () => {
  const { possibleRepeatOf: _drop, ...unlinked } = candidate();
  const out = score(unlinked, REPEAT);
  assert.equal(out.eligible.length, 1);
  assert.deepEqual(out.repeats, []);
});

test('is_repeat is ignored against a description match, which has no thread comment', () => {
  const out = score(candidate({ possibleRepeatOf: { kind: 'description', author: 'dev', path: null, line: null, excerpt: 'x' } }), REPEAT);
  assert.equal(out.eligible.length, 1);
  assert.deepEqual(out.repeats, []);
});

test('a security finding is never held by is_repeat, as no materiality hold reaches it', () => {
  const out = score(candidate({ category: 'security' }), REPEAT);
  assert.equal(out.eligible.length, 1);
  assert.deepEqual(out.repeats, []);
});

test('check-verification refuses an is_repeat that is not a boolean', () => {
  const run = (entry) =>
    spawnSync(process.execPath, [bundle, 'check-verification'], { encoding: 'utf8', input: JSON.stringify({ verifications: [entry] }) });
  const bad = run({ ...REPEAT, is_repeat: 'yes' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /is_repeat must be true or false/);
  assert.equal(run(REPEAT).status, 0);
});
