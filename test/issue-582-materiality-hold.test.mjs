/** #581, #582: the materiality hold reaches questions, survives another gate, and is named in the severity reason. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_THRESHOLDS, scoreCandidate } from '../plugins/review-voice/src/scoring/score.ts';

const candidate = (over = {}) => ({
  candidateId: 'cand_001',
  path: 'src/queue.ts',
  line: 12,
  category: 'correctness',
  severity: 'minor',
  claim: 'The drain loop reads the length once, so items pushed during the drain wait for the next tick.',
  failureMode: 'A burst pushed mid-drain is delayed by a full interval.',
  evidence: ['src/queue.ts:12 caches queue.length before the loop.'],
  technicalConfidence: 0.9,
  ...over,
});

const score = (over, verification) =>
  scoreCandidate(candidate(over), [], [], DEFAULT_THRESHOLDS, { candidateId: 'cand_001', verified: true, ...verification });

test('a verified material:false question is held with gate materiality', () => {
  const r = score(
    { severity: 'question' },
    { technicalConfidence: 0.5, material: false, materialReason: 'nothing breaks', premisesVerified: true },
  );
  assert.equal(r.eligible, false);
  assert.equal(r.gate, 'materiality');
  assert.match(r.rejectedBecause, /not material: nothing breaks/);
});

test('a material:false nit held by the confidence floor still records material:false', () => {
  const r = score({ severity: 'nit' }, { technicalConfidence: 0.6, material: false, materialReason: 'taste' });
  assert.equal(r.gate, 'confidence-floor');
  assert.equal(r.material, false);
});

test('a too_high severity_fit is named when the reach cap lands on the same tier', () => {
  const r = score({ severity: 'important' }, { technicalConfidence: 0.9, severityFit: 'too_high' });
  assert.equal(r.severity.severity, 'minor');
  assert.match(r.severity.reason, /severity_fit: too_high/);
});
