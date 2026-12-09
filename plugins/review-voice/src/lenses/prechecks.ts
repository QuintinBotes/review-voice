import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectEvidence, type CommandSpawner, type ConfiguredCommand } from '../evidence/run.ts';
import type { CommandOutcome, EvidenceReport, EvidenceSignal } from '../evidence/types.ts';
import type { SelectedLens } from './lenses.ts';

/** What `evidence --lenses` and the driver read from lenses.json. */
export interface LensPrecheckInput {
  lenses: Pick<SelectedLens, 'id' | 'files' | 'precheck'>[];
  signals: EvidenceSignal[];
}

/** lenses.json as `lenses` wrote it. Throws on anything else, so a hand-made file cannot pass for one. */
export function readLensPrechecks(text: string): LensPrecheckInput {
  const value = JSON.parse(text) as { lenses?: unknown; signals?: unknown } | null;
  if (value === null || !Array.isArray(value.lenses) || !Array.isArray(value.signals)) throw new Error('it is not the report lenses writes');
  const lenses = value.lenses.filter(
    (lens): lens is LensPrecheckInput['lenses'][number] =>
      typeof lens === 'object' && lens !== null && typeof lens.id === 'string' && Array.isArray(lens.files) && lens.files.every((file: unknown) => typeof file === 'string'),
  );
  return { lenses, signals: value.signals as EvidenceSignal[] };
}

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The evidence report with each selected lens's precheck added as its own
 * command outcome: the fixed-string hits `lenses` found, and a semgrep run
 * on the lens's files when commands may run. Every signal is `lens_signal`,
 * evidence for a candidate and never one on its own (docs/adr/0044). The rule
 * is the one the trusted tree held; the files are only arguments, quoted.
 */
export async function withLensPrechecks(
  report: EvidenceReport,
  input: LensPrecheckInput,
  options: { cwd: string; run: boolean; spawn?: CommandSpawner },
): Promise<EvidenceReport> {
  const outcomes: CommandOutcome[] = [];
  const didNotRun: string[] = [];
  for (const lens of input.lenses) {
    const precheck = lens.precheck as { grep?: unknown } | undefined;
    if (typeof precheck?.grep !== 'string') continue;
    const tool = `lens:${lens.id}`;
    outcomes.push({ name: tool, command: `fixed-string grep ${JSON.stringify(precheck.grep)}`, exitCode: 0, durationMs: 0, signals: input.signals.filter((signal) => signal.tool === tool) });
  }
  const semgrep = input.lenses.flatMap((lens) => {
    const precheck = lens.precheck as { semgrep?: unknown; rule?: unknown } | undefined;
    return typeof precheck?.semgrep === 'string' && typeof precheck.rule === 'string' && lens.files.length > 0 ? [{ id: lens.id, rule: precheck.rule, files: lens.files }] : [];
  });
  let ran = false;
  if (semgrep.length > 0 && !options.run) didNotRun.push(...semgrep.map((lens) => `lens:${lens.id}`));
  else if (semgrep.length > 0) {
    const dir = mkdtempSync(join(tmpdir(), 'rv-lens-'));
    try {
      const commands: ConfiguredCommand[] = semgrep.map((lens) => {
        const rule = join(dir, `${lens.id}.yaml`);
        writeFileSync(rule, lens.rule);
        const targets = lens.files.map((file) => quote(`./${file}`)).join(' ');
        return { name: `lens:${lens.id}`, run: `semgrep scan --sarif --quiet --metrics=off --disable-version-check --config ${quote(rule)} ${targets}` };
      });
      const collected = await collectEvidence(commands, { cwd: options.cwd, enabled: true, ...(options.spawn === undefined ? {} : { spawn: options.spawn }) });
      for (const outcome of collected.commands) {
        outcomes.push({ ...outcome, signals: outcome.signals.map((signal) => ({ ...signal, kind: 'lens_signal', tool: outcome.name })) });
      }
      didNotRun.push(...collected.didNotRun);
      ran = true;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (outcomes.length === 0 && didNotRun.length === 0) return report;
  return {
    ...report,
    enabled: report.enabled || outcomes.length > 0,
    signals: [...report.signals, ...outcomes.flatMap((outcome) => outcome.signals)],
    commands: [...report.commands, ...outcomes],
    didNotRun: [...report.didNotRun, ...didNotRun],
    ...(ran && report.cwd === undefined ? { cwd: options.cwd } : {}),
  };
}
