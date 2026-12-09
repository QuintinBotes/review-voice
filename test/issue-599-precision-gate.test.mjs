/** #599: one-key labels, labelled counts in status, the weekly digest and the release precision gate. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { recordRun } from '../plugins/review-voice/src/store/runs.ts';
import { recordFeedback } from '../plugins/review-voice/src/store/feedback.ts';
import { saveOutcome } from '../plugins/review-voice/src/store/outcomes.ts';
import { precisionGate, weeklyDigest } from '../plugins/review-voice/src/evaluate/digest.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, 'plugins/review-voice/dist/review-voice.mjs');

const finding = (line, word) => `[minor] \`src/a.ts:${line}\` - ${word} problem here. It fails. Fix it.`;
const fourFindings = (db, extra = {}) =>
  recordRun(db, {
    repository: 'org/a',
    baseRef: null,
    headRef: null,
    diff: 'd',
    output: ['First', 'Second', 'Third', 'Fourth'].map((word, i) => finding(i + 1, word)).join('\n\n'),
    candidates: [1, 2, 3, 4].map((line) => ({ path: 'src/a.ts', line, category: 'correctness', lane: 'diff' })),
    ...extra,
  }).reviewRunId;

function cli(args, dataDir, input) {
  const result = spawnSync(process.execPath, [bundle, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, REVIEW_VOICE_DATA_DIR: dataDir },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function withStore(seed, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-599-'));
  try {
    const db = openDatabase(join(dir, 'review-voice.db'));
    try {
      seed(db);
    } finally {
      db.close();
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const labels = (dir) => {
  const db = openDatabase(join(dir, 'review-voice.db'));
  try {
    return db.prepare('SELECT finding_id, action, replacement_text FROM feedback ORDER BY finding_id').all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};

test('feedback --quick records keep, dismiss and rewrite from piped keys and skips on s', () => {
  withStore(fourFindings, (dir) => {
    const result = cli(['feedback', '--quick'], dir, 'k\nd\nx\nr\nSay it shorter.\ns\n');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Unknown key "x"/);
    assert.match(result.stdout, /Recorded 1 keep, 1 dismiss, 1 rewrite; 1 skipped\./);
    assert.deepEqual(labels(dir), [
      { finding_id: 'rv_01', action: 'keep', replacement_text: null },
      { finding_id: 'rv_02', action: 'dismiss', replacement_text: null },
      { finding_id: 'rv_03', action: 'rewrite', replacement_text: 'Say it shorter.' },
    ]);
    // A second walk offers only what is still unlabelled; end of input stops it.
    const again = cli(['feedback', '--quick'], dir, '');
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /rv_04/);
    assert.doesNotMatch(again.stdout, /rv_01/);
  });
});

test('status shows labelled and unlabelled counts beside the strong outcomes', () => {
  withStore(
    (db) => {
      const runId = fourFindings(db);
      recordFeedback(db, { findingRef: 'rv_01', action: 'keep', actor: 'owner' });
      saveOutcome(db, {
        reviewRunId: runId, findingId: 'rv_02', repository: 'org/a', pullNumber: 1, commentId: 2,
        outcome: 'fixed', strength: 'strong', evidence: 'test', checkedAt: '2026-11-09T00:00:00.000Z', path: 'src/a.ts', line: 2, reviewIdSource: 'audit',
      });
    },
    (dir) => {
      const result = cli(['status'], dir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^labels {11}1 labelled, 3 unlabelled$/m);
      assert.match(result.stdout, /^strong outcomes {2}1 fixed, 0 dismissed/m);
    },
  );
});

test('the digest renders precision, promotions and cost from fixture data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-599-digest-'));
  const db = openDatabase(join(dir, 'x.db'));
  try {
    const runId = fourFindings(db, {
      scores: [{ candidateId: 'cand_001', ownerPromotion: { gate: 'confidence', heldBecause: 'below the confidence gate' } }, { candidateId: 'cand_002' }],
      stages: [{ name: 'analyst', costUsd: 0.25, tokens: 1000 }, { name: 'verifier', costUsd: 0.15, tokens: 500 }],
    });
    recordFeedback(db, { findingRef: 'rv_01', action: 'keep', actor: 'owner' });
    recordFeedback(db, { findingRef: 'rv_02', action: 'rewrite', replacementText: 'Shorter.', actor: 'owner' });
    recordFeedback(db, { findingRef: 'rv_03', action: 'dismiss', actor: 'owner' });
    saveOutcome(db, {
      reviewRunId: runId, findingId: 'rv_01', repository: 'org/a', pullNumber: 1, commentId: 1,
      outcome: 'fixed', strength: 'strong', evidence: 'test', checkedAt: '2026-11-09T00:00:00.000Z', path: 'src/a.ts', line: 1, reviewIdSource: 'audit',
    });
    // A run outside the window counts nowhere.
    const old = fourFindings(db);
    db.prepare('UPDATE review_runs SET created_at = ? WHERE review_run_id = ?').run('2020-01-01T00:00:00.000Z', old);

    const digest = weeklyDigest(db, { days: 7 });
    assert.equal(
      digest,
      [
        '# Review Voice digest, last 7 days',
        '',
        '- Reviews: 1',
        '- Owner-accepted precision: 67% (2 kept or rewritten of 3 labelled); 1 finding(s) unlabelled',
        '- Strong-outcome precision: 100% (1 fixed of 1 posted findings fixed or dismissed)',
        '- Held findings promoted: 1',
        '- Cost per review: median $0.40 over 1 costed review(s)',
        '',
      ].join('\n'),
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluate --digest --since 7d prints the digest, and says when nothing is recorded', () => {
  withStore(
    () => {},
    (dir) => {
      const result = cli(['evaluate', '--digest', '--since', '7d'], dir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^# Review Voice digest, last 7 days$/m);
      assert.match(result.stdout, /Owner-accepted precision: no labels recorded/);
      assert.match(result.stdout, /Cost per review: not recorded/);
      assert.equal(cli(['evaluate', '--digest', '--json'], dir).code, 2);
    },
  );
});

const record = (precision, labelled) => ({ owner_accepted_precision: precision, labelled });

test('the gate is inert under 50 labels and with no previous result, passes within 5 points, fails above', () => {
  assert.equal(precisionGate(null, record(0.1, 500)).pass, true);
  assert.equal(precisionGate(record(0.9, 49), record(0.5, 200)).pass, true);
  assert.match(precisionGate(record(0.9, 200), record(0.5, 49)).message, /inert/);
  assert.equal(precisionGate(record(0.8, 50), record(0.75, 60)).pass, true, 'exactly five points passes');
  assert.equal(precisionGate(record(0.8, 50), record(0.82, 60)).pass, true);
  const failed = precisionGate(record(0.8, 50), record(0.749, 60));
  assert.equal(failed.pass, false);
  assert.match(failed.message, /fell 5\.1 points/);
});

test('evaluate --gate-against exits 1 on a drop over 5 points and prints the current record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-599-gate-'));
  try {
    const previous = join(dir, 'previous.json');
    const current = join(dir, 'current.json');
    writeFileSync(previous, JSON.stringify(record(0.85, 60)));

    writeFileSync(current, JSON.stringify(record(0.78, 70)));
    const failed = cli(['evaluate', '--gate-against', previous, '--current', current], dir);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /Precision gate failed/);
    assert.deepEqual(JSON.parse(failed.stdout), record(0.78, 70));

    writeFileSync(current, JSON.stringify(record(0.82, 70)));
    assert.equal(cli(['evaluate', '--gate-against', previous, '--current', current], dir).code, 0);

    writeFileSync(current, JSON.stringify(record(0.2, 40)));
    const inert = cli(['evaluate', '--gate-against', previous, '--current', current], dir);
    assert.equal(inert.code, 0);
    assert.match(inert.stderr, /inert/);

    const missing = cli(['evaluate', '--gate-against', join(dir, 'none.json'), '--current', current], dir);
    assert.equal(missing.code, 0);
    assert.match(missing.stderr, /no previous result/);

    writeFileSync(current, '{"labelled": "many"}');
    assert.equal(cli(['evaluate', '--gate-against', previous, '--current', current], dir).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluate --gate-against without --current reads the store', () => {
  withStore(
    (db) => {
      fourFindings(db);
      recordFeedback(db, { findingRef: 'rv_01', action: 'keep', actor: 'owner' });
      recordFeedback(db, { findingRef: 'rv_02', action: 'dismiss', actor: 'owner' });
    },
    (dir) => {
      const result = cli(['evaluate', '--gate-against', join(dir, 'none.json')], dir);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), record(0.5, 2));
    },
  );
});
