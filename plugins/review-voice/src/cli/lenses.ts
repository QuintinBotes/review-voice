import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { repositoryRoot } from '../diff/acquire.ts';
import { filesystemReader, gitTreeReader, type TreeReader } from '../conventions/tree.ts';
import { EXPORT_FORMATS, exportLenses } from '../lenses/export.ts';
import { lensReport, loadLensDirectories } from '../lenses/lenses.ts';
import { loadConfig } from '../policy/load.ts';
import { readSnapshot } from '../policy/source.ts';
import { flag, refExists } from './shared.ts';

/**
 * Selects the team lenses this change fires (docs/adr/0044), or with `export`
 * writes them in another reviewer's rule format. A pull request review reads
 * them from its base with `--ref`, as it reads conventions and configuration,
 * so a pull request cannot choose the checklists it is reviewed against.
 */
export async function lensesCommand(argv: string[]): Promise<number> {
  let root: string;
  try {
    root = repositoryRoot(process.cwd());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const exporting = argv[0] === 'export';
  for (const name of ['--files', '--diff-file', '--ref', '--format', '--out']) {
    if (argv.includes(name) && flag(argv, name) === null) {
      console.error(`${name} needs a value.`);
      return 2;
    }
  }
  const ref = flag(argv, '--ref');
  if (ref !== null && !(await refExists(ref, root))) {
    console.error(`--ref ${ref} does not resolve in this repository. Fetch it before reading lenses.`);
    return 2;
  }
  const reader: TreeReader = ref === null ? filesystemReader(root) : await gitTreeReader(root, ref);

  if (exporting) {
    const format = EXPORT_FORMATS.find((known) => known === flag(argv, '--format'));
    const out = flag(argv, '--out');
    if (format === undefined || out === null) {
      console.error(`Usage: review-voice lenses export --format <${EXPORT_FORMATS.join('|')}> --out <dir> [--ref <ref>]`);
      return 2;
    }
    const { lenses, skipped } = await loadLensDirectories(reader, loadConfig(root).lenses.directories);
    for (const entry of skipped) console.error(`Lens ${entry.path} skipped: ${entry.reason}`);
    const files = exportLenses(lenses, format).map((file) => ({ ...file, target: join(resolve(out), file.path) }));
    // An export never replaces a file a person keeps by hand.
    const taken = files.find((file) => existsSync(file.target));
    if (taken !== undefined) {
      console.error(`${taken.target} exists; nothing was written. Export into an empty directory.`);
      return 2;
    }
    for (const file of files) {
      mkdirSync(dirname(file.target), { recursive: true });
      writeFileSync(file.target, file.content);
    }
    console.log(JSON.stringify({ format, lenses: lenses.map((lens) => lens.id), written: files.map((file) => file.path) }, null, 2));
    return 0;
  }

  let manifest: unknown = { files: [] };
  let diff = '';
  try {
    const files = flag(argv, '--files');
    if (files !== null) manifest = JSON.parse(readFileSync(files, 'utf8'));
    const diffFile = flag(argv, '--diff-file');
    if (diffFile !== null) diff = readFileSync(diffFile, 'utf8');
  } catch (error) {
    console.error(`Cannot read the change: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const { lenses: limits, policySource } = loadConfig(root);
  // In team mode the last approved commit of the policy repository adds its lenses (docs/adr/0049).
  let snapshot = policySource === null ? null : readSnapshot(policySource.repository);
  if (policySource !== null && snapshot === null) console.error(`No approved commit of ${policySource.repository} has been fetched; run \`review-voice policy fetch\`. Its lenses are not read.`);
  if (policySource?.ref != null && snapshot !== null && snapshot.ref !== policySource.ref) {
    console.error(`The fetched lenses of ${policySource.repository} are at ${snapshot.ref}, not identity.policy_ref ${policySource.ref}; run \`review-voice policy fetch\`. Its lenses are not read.`);
    snapshot = null;
  }
  const team = snapshot === null ? undefined : { reader: filesystemReader(snapshot.root), label: `${snapshot.repository}@${snapshot.sha.slice(0, 7)}` };
  const report = await lensReport(reader, manifest, diff, limits, team);
  // On stderr, where the reviewer reads it; the JSON below goes to a file.
  for (const entry of report.skipped) console.error(`Lens ${entry.path} skipped: ${entry.reason}`);
  if ('problem' in report) {
    console.error(report.problem);
    return 1;
  }
  console.log(JSON.stringify(report, null, 2));
  return 0;
}
