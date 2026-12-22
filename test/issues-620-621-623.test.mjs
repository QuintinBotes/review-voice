/**
 * #620: an origin on another host names GITHUB_API_URL. #621: a challenger's
 * broken envelope, misplaced key and relaunched verdict. #623: a nested
 * CONTRIBUTING.md is a convention document.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gatherReplies } from '../plugins/review-voice/src/agents/reply-json.ts';
import { discoverConventions } from '../plugins/review-voice/src/conventions/discover.ts';
import { GitHubClient } from '../plugins/review-voice/src/github/client.ts';
import { otherHostProblem } from '../plugins/review-voice/src/github/host.ts';
import { applyChallenge, parseChallengeVerdicts } from '../plugins/review-voice/src/verify/challenge.ts';

const bundle = join(dirname(dirname(fileURLToPath(import.meta.url))), 'plugins/review-voice/dist/review-voice.mjs');

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-620-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#620: a remote on another host names the setting for that host', () => {
  const dotcom = 'https://api.github.com';
  assert.match(otherHostProblem(`git@${'acme.ghe.com'}:acme/web.git`, dotcom), /origin is on acme\.ghe\.com.*GITHUB_API_URL=https:\/\/api\.acme\.ghe\.com /);
  assert.match(otherHostProblem(`ssh://git@${'ghe.example.com'}:2222/acme/web.git`, dotcom), /GITHUB_API_URL=https:\/\/ghe\.example\.com\/api\/v3 /);
  assert.match(otherHostProblem('https://github.com/acme/web.git', 'https://ghe.example.com/api/v3'), /Unset GITHUB_API_URL/);
  assert.equal(otherHostProblem('https://github.com/acme/web.git', dotcom), null);
  assert.equal(otherHostProblem('/srv/git/web.git', dotcom), null);
  // A credential in the remote URL is never repeated.
  assert.doesNotMatch(otherHostProblem(`https://${['someone', 'hidden'].join(':')}@ghe.example.com/acme/web.git`, dotcom), /someone|hidden/);
});

test('#620: config, diff, thread and follow-ups all say it', () =>
  withDir((dir) => {
    const env = { ...process.env, REVIEW_VOICE_DATA_DIR: join(dir, 'data') };
    delete env.GITHUB_API_URL;
    spawnSync('git', ['init', '-q', dir]);
    spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://acme.ghe.com/acme/web.git']);
    for (const args of [['config', 'resolve', '--dir', join(dir, 'out')], ['diff'], ['thread'], ['follow-ups']]) {
      const result = spawnSync(process.execPath, [bundle, ...args, '--pr', '1'], { cwd: dir, encoding: 'utf8', env });
      assert.equal(result.status, 2, args[0]);
      assert.match(result.stderr, /GITHUB_API_URL=https:\/\/api\.acme\.ghe\.com/, args[0]);
    }
  }));

test('#620: a 401 names the setting only from api.github.com', async () => {
  const get = (baseUrl) =>
    new GitHubClient({
      allowlist: ['acme/web'],
      token: 'tkn',
      baseUrl,
      sleep: async () => {},
      fetchImpl: async () => new Response('Bad credentials', { status: 401 }),
    }).get('/repos/acme/web/pulls/1');
  await assert.rejects(get('https://api.github.com'), /401.*GITHUB_API_URL/);
  await assert.rejects(get('https://ghe.example.com/api/v3'), (error) => /401/.test(error.message) && !/GITHUB_API_URL/.test(error.message));
});

const verdict = (id, more = {}) => ({ candidate_id: id, verdict: 'confirmed', line_ok: true, decisive_evidence: ['src/a.ts:1'], reason: 'traced', ...more });
const noReason = (id) => {
  const { reason: _reason, ...rest } = verdict(id);
  return rest;
};
const parse = (text) => parseChallengeVerdicts(gatherReplies(text, 'verdicts').value);

test('#621: whole verdicts are read out of an envelope that does not parse', () => {
  assert.equal(parse(`{"verdicts": [${JSON.stringify(verdict('c1'))}]]}`).ok, true);
  const beside = parse(`{"verdicts": [${JSON.stringify(noReason('c1'))}, "reason": "r"]}`);
  assert.match(beside.problems.join('\n'), /c1: reason must be a string/);
});

test('#621: a key in an object of its own is named, with its candidate', () => {
  const result = parse(JSON.stringify({ verdicts: [noReason('c1'), { reason: 'r' }] }));
  assert.deepEqual(result.problems.length, 2);
  assert.match(result.problems[1], /c1: reason is in an object of its own/);
});

test('#621: a sound verdict replaces the refused one before it, and never a sound one', () => {
  const refused = JSON.stringify({ verdicts: [noReason('c1'), { reason: 'r' }] });
  const sound = JSON.stringify({ verdicts: [verdict('c1')] });
  const scores = { scores: [{ candidateId: 'c1' }], eligible: [{ candidateId: 'c1', path: 'src/a.ts', line: 1, severity: 'minor' }] };
  const apply = (text) => applyChallenge(scores, new Map(), gatherReplies(text, 'verdicts').value, new Map());
  const relaunched = apply(`${refused}\n${sound}`);
  assert.equal(relaunched.ok, true);
  assert.deepEqual(relaunched.summary.replaced, ['c1']);
  assert.deepEqual(relaunched.summary.confirmed, ['c1']);
  // A refused reply after a sound one replaces nothing.
  assert.equal(apply(`${sound}\n${refused}`).ok, false);
  const refuted = JSON.stringify({ verdicts: [verdict('c1', { verdict: 'refuted' })] });
  assert.match(apply(`${refuted}\n${sound}`).problems.join('\n'), /c1: more than one verdict/);
});

test('#623: a CONTRIBUTING.md beside the change is read, and .github/ stays repository-wide', () =>
  withDir(async (dir) => {
    for (const path of ['docs/CONTRIBUTING.md', 'api/CONTRIBUTING.md', '.github/CONTRIBUTING.md']) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), 'Rules.\n');
    }
    const { documents } = await discoverConventions(dir, ['docs/adr/1.md', '.github/workflows/ci.yml']);
    assert.deepEqual(
      documents.map((d) => [d.path, d.kind, d.scope]).sort(),
      [
        ['.github/CONTRIBUTING.md', 'contributing', 'repository'],
        ['docs/CONTRIBUTING.md', 'contributing', 'directory'],
      ],
    );
  }));
