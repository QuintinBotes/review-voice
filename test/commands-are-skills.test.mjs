/**
 * Every command ships as a skill, the one form Claude Code, Codex and Muse all
 * read. The hook runs through a shell, so its path has to survive a space.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '../plugins/review-voice');
const COMMANDS = ['calibrate', 'draft-review', 'explain', 'feedback', 'init', 'policy', 'purge', 'review', 'status', 'sync'];
/** Claude runs these two for a workflow that includes a review, so they stay open to it, as they were as commands. */
const CLAUDE_MAY_START = ['draft-review', 'review'];

test('every_command_is_a_skill_and_no_commands_directory_remains', () => {
  assert.equal(existsSync(join(plugin, 'commands')), false);
  assert.deepEqual(readdirSync(join(plugin, 'skills')).sort(), [...COMMANDS, 'review-voice-policy'].sort());
  for (const name of COMMANDS) {
    const text = readFileSync(join(plugin, 'skills', name, 'SKILL.md'), 'utf8');
    const [, front = ''] = /^---\n([\s\S]*?)\n---\n/.exec(text) ?? [];
    assert.match(front, new RegExp(`^name: ${name}$`, 'm'), name);
    assert.match(front, /^description: ./m, name);
    assert.equal(/^disable-model-invocation: true$/m.test(front), !CLAUDE_MAY_START.includes(name), name);
    // Only Claude Code fills it in; another host would hand the model the placeholder.
    assert.ok(!text.includes('$ARGUMENTS'), name);
  }
});

test('the hook refuses a write by its own agent when the plugin folder has a space in its path', () => {
  const root = mkdtempSync(join(tmpdir(), 'review voice '));
  try {
    cpSync(join(plugin, 'hooks'), join(root, 'hooks'), { recursive: true });
    const { command } = JSON.parse(readFileSync(join(root, 'hooks/hooks.json'), 'utf8')).hooks.PreToolUse[0].hooks[0];
    const run = (agent) =>
      spawnSync('sh', ['-c', command], {
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: root },
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf x' }, ...agent }),
      });
    const refused = run({ agent_type: 'review-voice:diff-analyst' });
    assert.match(refused.stdout + refused.stderr, /deny|read-only/i);
    const other = run({});
    assert.equal(other.status, 0, other.stderr);
    assert.equal(other.stdout, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
