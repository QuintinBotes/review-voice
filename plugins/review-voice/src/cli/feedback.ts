import { createInterface } from 'node:readline';
import { openDatabase } from '../store/db.ts';
import { recordFeedback, normaliseAction, FEEDBACK_ACTIONS, type FeedbackAction } from '../store/feedback.ts';
import { latestRun } from '../store/runs.ts';
import { terminalSafeDeep } from '../terminal.ts';
import { flag } from './shared.ts';

export function feedbackCommand(argv: string[]): number | Promise<number> {
  if (argv[0] === '--quick') {
    if (argv.length > 1) {
      console.error('Usage: feedback --quick (takes no other arguments)');
      return 2;
    }
    return quickFeedback();
  }
  const [findingRef, actionRaw] = argv;
  if (findingRef === undefined || actionRaw === undefined) {
    console.error('Usage: feedback <rv_NN> <action>, or feedback --quick');
    return 2;
  }

  const action = normaliseAction(actionRaw);
  if (action === null) {
    console.error(`Unknown action "${actionRaw}". Expected one of: ${FEEDBACK_ACTIONS.join(', ')}.`);
    return 2;
  }

  const db = openDatabase();
  try {
    const result = recordFeedback(db, {
      findingRef,
      action,
      reason: flag(argv, '--reason') ?? undefined,
      replacementText: flag(argv, '--replacement') ?? undefined,
      actor: 'owner',
    });
    if (!result.ok) {
      console.error(result.error);
      return 1;
    }
    console.log(`Recorded ${action} for ${result.findingId}.`);
    return 0;
  } finally {
    db.close();
  }
}

/** The one-key labels (#599); a Map so a key such as `constructor` is never a label. */
const QUICK_KEYS = new Map<string, FeedbackAction | 'skip'>([
  ['k', 'keep'],
  ['d', 'dismiss'],
  ['r', 'rewrite'],
  ['s', 'skip'],
]);

/**
 * `feedback --quick`: walks the last run's unlabelled findings and reads one
 * key per finding from stdin, then records it through `recordFeedback` as
 * `feedback <id> <action>` would. A rewrite reads its replacement text from
 * the next line. End of input stops the walk and leaves the rest unlabelled.
 * shortcut: a key is read as a line (key then Enter), not a raw keypress; raw mode would need a TTY and break piped input.
 */
async function quickFeedback(): Promise<number> {
  const db = openDatabase();
  const reader = createInterface({ input: process.stdin, terminal: false });
  const lines = reader[Symbol.asyncIterator]();
  const ask = async (prompt: string): Promise<string | null> => {
    process.stdout.write(prompt);
    const next = await lines.next();
    return next.done === true ? null : String(next.value).trim();
  };
  try {
    const run = latestRun(db);
    if (run === null) {
      console.error('No review has been recorded yet.');
      return 1;
    }
    const labelled = new Set(
      (db.prepare('SELECT DISTINCT finding_id FROM feedback WHERE review_run_id = ?').all(run.reviewRunId) as { finding_id: string }[]).map(
        (row) => row.finding_id,
      ),
    );
    const pending = terminalSafeDeep(run.findings.filter((finding) => !labelled.has(finding.findingId)));
    if (pending.length === 0) {
      console.log('Every finding of the last review carries a label.');
      return 0;
    }
    const counts = { keep: 0, dismiss: 0, rewrite: 0, skip: 0 };
    walk: for (const finding of pending) {
      console.log(`${finding.findingId} [${finding.severity}] ${finding.path}:${finding.line} ${finding.text.split('\n')[0] ?? ''}`);
      let choice: FeedbackAction | 'skip' | undefined;
      while (choice === undefined) {
        const key = await ask('k keep, d dismiss, r rewrite, s skip: ');
        if (key === null) break walk;
        choice = QUICK_KEYS.get(key.toLowerCase());
        if (choice === undefined) console.log(`Unknown key "${key}".`);
      }
      if (choice === 'skip') {
        counts.skip += 1;
        continue;
      }
      let replacementText: string | undefined;
      if (choice === 'rewrite') {
        replacementText = (await ask('Replacement text: ')) ?? '';
        if (replacementText === '') {
          console.log('No replacement text; skipped.');
          counts.skip += 1;
          continue;
        }
      }
      const result = recordFeedback(db, {
        findingRef: `${run.reviewRunId}:${finding.findingId}`,
        action: choice,
        replacementText,
        actor: 'owner',
      });
      if (!result.ok) {
        console.error(result.error);
        return 1;
      }
      counts[choice as 'keep' | 'dismiss' | 'rewrite'] += 1;
    }
    console.log(`Recorded ${counts.keep} keep, ${counts.dismiss} dismiss, ${counts.rewrite} rewrite; ${counts.skip} skipped.`);
    return 0;
  } finally {
    reader.close();
    db.close();
  }
}
