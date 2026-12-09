/**
 * `evaluate --baseline` (#598): a candidate the run held back as a repeat of the
 * baseline's own comment is overlap. Review Voice raised the point and did not
 * say it twice, so the baseline comment it repeats reads `both`, marked held,
 * not `only_baseline`. A held repeat of anyone else's comment counts nowhere.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../plugins/review-voice/src/store/db.ts';
import { recordRun, normaliseHeld } from '../plugins/review-voice/src/store/runs.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { checkOutcomes } from '../plugins/review-voice/src/store/outcomes.ts';
import { compareBaseline, formatBaselineText, lensReader } from '../plugins/review-voice/src/evaluate/baseline.ts';

const REPO = 'acme/web';
const PR = 7;
const HEAD = 'a'.repeat(40);
const BOT = 'coderabbitai[bot]';
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const comment = (id, login, path, line) => ({
  id, path, line, original_line: line, commit_id: HEAD, original_commit_id: HEAD, body: 'No test covers this path.',
  created_at: new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' }, pull_request_review_id: 1000 + id,
});

function fakeGitHub() {
  const all = [comment(701, BOT, 'src/z.ts', 40), comment(702, BOT, 'src/y.ts', 9), comment(501, 'teammate', 'src/w.ts', 5)];
  return async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === '/graphql') {
      const nodes = all.map((c) => ({ isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: c.id }] } }));
      return json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } } });
    }
    if (path === `/repos/${REPO}/pulls/${PR}`) return json({ head: { sha: HEAD } });
    if (path === `/repos/${REPO}/pulls/${PR}/comments`) return json(all);
    if (path === `/repos/${REPO}/pulls/${PR}/reviews`) return json([{ id: 1, user: { login: BOT }, commit_id: HEAD }]);
    if (path.includes('/compare/')) return json({ files: [] });
    return new Response('not found', { status: 404 });
  };
}

test('#598 a candidate held as a repeat of the baseline comment pairs with it as both, marked held', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-598-held-repeat-'));
  const db = openDatabase(join(dir, 'review-voice.db'));
  try {
    const held = [
      // As score lists a verifier repeat: far from the comment it repeats, so only the link pairs them.
      normaliseHeld({ candidateId: 'cand_002', path: 'src/z.ts', line: 300, severity: 'nit', claim: 'No test covers it.', gate: 'repeat', author: BOT, commentPath: 'src/z.ts', commentLine: 40, reason: 'the verifier judged this the same point' }),
      // As runs recorded before repeatOf was kept: the location is only in the reason.
      { path: 'src/y.ts', line: 200, verdict: 'repeat', source: 'verifier', reason: `the verifier judged this the same point as ${BOT}'s comment at src/y.ts:9 (is_repeat: true)`, candidateId: 'cand_003' },
      // A repeat of a person's comment is not the baseline's.
      normaliseHeld({ candidateId: 'cand_004', path: 'src/w.ts', line: 5, gate: 'repeat', author: 'teammate', commentPath: 'src/w.ts', commentLine: 5, reason: 'Already stated by teammate on this pull request.' }),
    ];
    const run = recordRun(db, { repository: REPO, baseRef: null, headRef: HEAD, pullNumber: PR, diff: 'd', output: 'No findings.', held }).reviewRunId;
    const client = new GitHubClient({ allowlist: [REPO], token: 't', fetchImpl: fakeGitHub(), sleep: async () => {} });
    const result = await checkOutcomes({ db, client, allowlist: [REPO], since: '2026-11-01T00:00:00.000Z', ownerReviewer: 'owner', reviewers: ['owner'], baseline: BOT, store: false, unposted: true });
    const comparison = compareBaseline({ ...result, baseline: BOT, windowDays: 30, lensOf: lensReader(db) });
    assert.deepEqual(comparison.totals, { only_review_voice: 0, only_baseline: 0, both: 2, neither_but_fixed: 0 });
    const both = comparison.pairs.filter((p) => p.kind === 'both').sort((a, b) => a.path.localeCompare(b.path));
    assert.deepEqual(both.map((p) => [p.path, p.line, p.baseline.comment, p.review_voice.finding, p.review_voice.held, p.origin, p.run]), [
      ['src/y.ts', 9, 702, 'cand_003', true, 'local', run],
      ['src/z.ts', 40, 701, 'cand_002', true, 'local', run],
    ]);
    assert.ok(formatBaselineText(comparison).includes('acme/web#7 both local held src/z.ts:40 no strong outcome label none'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
