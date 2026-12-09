import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { GitError, repositoryRoot } from '../diff/acquire.ts';
import { parseHunks } from '../diff/hunks.ts';
import { loadConfig } from '../policy/load.ts';
import { collectEvidence, notRunReport } from '../evidence/run.ts';
import { withComparisons } from '../evidence/comparisons.ts';
import { readLensPrechecks, withLensPrechecks, type LensPrecheckInput } from '../lenses/prechecks.ts';
import { flag } from './shared.ts';

export async function evidenceCommand(argv: string[]): Promise<number> {
  // The configuration names the commands and comes from this checkout or
  // REVIEW_VOICE_CONFIG; --cwd is only where they run. So a review of a pull
  // request runs the checks on the head tree without ever reading the head's
  // own config (issue 262, ADR 0003).
  const dir = flag(argv, '--review-dir');
  if (argv.includes('--review-dir') && dir === null) {
    console.error('--review-dir needs the directory from diff --out.');
    return 2;
  }
  const cwdFlag = flag(argv, '--cwd');
  if (argv.includes('--cwd') && cwdFlag === null) {
    console.error('--cwd needs a directory.');
    return 2;
  }
  if (cwdFlag !== null && statSync(resolve(cwdFlag), { throwIfNoEntry: false })?.isDirectory() !== true) {
    console.error(`--cwd ${cwdFlag} is not a directory.`);
    return 2;
  }
  // The change's added and modified lines, which a coverage report is read against (issue 547).
  const diffFile = flag(argv, '--diff-file');
  if (argv.includes('--diff-file') && diffFile === null) {
    console.error('--diff-file needs a unified diff path.');
    return 2;
  }
  let changed: Map<string, Set<number>> | undefined;
  if (diffFile !== null) {
    try {
      changed = new Map([...parseHunks(readFileSync(diffFile, 'utf8'))].map(([path, hunks]) => [path, hunks.added]));
    } catch (error) {
      console.error(`Cannot read ${diffFile}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  // The selected lenses' prechecks, run beside the configured checks (docs/adr/0044).
  const lensesFile = flag(argv, '--lenses');
  if (argv.includes('--lenses') && lensesFile === null) {
    console.error('--lenses needs the lenses.json that `lenses` wrote.');
    return 2;
  }
  let lenses: LensPrecheckInput | null = null;
  if (lensesFile !== null) {
    try {
      lenses = readLensPrechecks(readFileSync(lensesFile, 'utf8'));
    } catch (error) {
      console.error(`Cannot read ${lensesFile}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  try {
    const root = repositoryRoot(process.cwd());
    const config = loadConfig(root);
    const cwd = cwdFlag === null ? root : resolve(cwdFlag);
    // The driver already refuses to call this under the switch; refusing here
    // too means a caller outside the driver cannot run repository commands by
    // accident. The report still names what was skipped. The directory is
    // recorded only when something ran there; a report in which nothing ran,
    // switched off or with no command, is what it always was.
    const collected =
      process.env['REVIEW_VOICE_NO_COMMANDS'] === '1'
        ? notRunReport(
            config.staticEvidence.commands.map((command) => command.name),
            'REVIEW_VOICE_NO_COMMANDS',
          )
        : await collectEvidence(config.staticEvidence.commands, {
            cwd,
            enabled: config.staticEvidence.enabled,
            envPassthrough: config.staticEvidence.envPassthrough,
            ...(changed === undefined ? {} : { changed }),
          });
    const configured = collected.enabled ? { ...collected, cwd } : collected;
    // A semgrep precheck is a command, so the trusted config's switch enables it as it does any check (ADR 0003).
    const runCommands = config.staticEvidence.enabled && process.env['REVIEW_VOICE_NO_COMMANDS'] !== '1';
    const report = lenses === null ? configured : await withLensPrechecks(configured, lenses, { cwd, run: runCommands });
    const artifact = process.env['REVIEW_VOICE_COMPARISON_REPORT'];
    const output = artifact && dir ? await withComparisons(report, artifact, dir, config.firstPartyPaths) : report;
    console.log(JSON.stringify(output, null, 2));
    // A failing check is evidence, not an error in collecting it.
    return 0;
  } catch (error) {
    if (error instanceof GitError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}
