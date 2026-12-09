import { readFileSync } from 'node:fs';
import { productionChange, resolvePlan, MODES, type Mode, type RequestedMode } from '../review/plan.ts';
import type { Authorship } from '../review/authorship.ts';
import { DIFF_LANE, eligibleLanes } from '../review/lanes.ts';
import { hasLabel, manifestLabels } from '../review/labels.ts';
import { flag, repositoryConfig } from './shared.ts';
import { readFilesAndDiff } from './diff.ts';

export async function planCommand(argv: string[]): Promise<number> {
  const filesPath = flag(argv, '--files');
  const diffPath = flag(argv, '--diff-file');
  const modeFlag = flag(argv, '--mode');
  const requested = MODES.find((mode) => mode === modeFlag);
  const authorshipPath = flag(argv, '--authorship');
  if (filesPath === null || diffPath === null || (argv.includes('--mode') && requested === undefined) || (argv.includes('--authorship') && authorshipPath === null)) {
    console.error('Usage: plan --files <files.json> --diff-file <diff.patch> [--mode fast|standard|thorough|auto] [--authorship <authorship.json>]');
    return 2;
  }
  // Only compared, never trusted. resolvePlan reads `agent === true` and a
  // family equal to a configured one, so a malformed file changes nothing.
  let authorship: Authorship | undefined;
  if (authorshipPath !== null) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(authorshipPath, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a JSON object');
      authorship = parsed as Authorship;
    } catch (error) {
      console.error(`Cannot read --authorship ${authorshipPath}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }

  const input = await readFilesAndDiff(filesPath, diffPath);
  if (input === null) return 2;
  const { manifest, changed, diffText, generated } = input;

  const config = repositoryConfig();
  for (const warning of config?.warnings ?? []) console.error(`Warning: ${warning}`);
  const change = productionChange(changed, diffText, config?.humanReview, generated);
  const complexity = asLevel(manifest['complexity']);
  // Under auto only, a label may raise auto's mode and never lower it: --mode and a configured review.mode
  // beat it, and auto's escalation for risk stands, so labelling a pull request cannot lessen its review (docs/adr/0046).
  const labels = manifestLabels(manifest);
  const auto = requested === undefined && (config?.costMode.mode ?? 'auto') === 'auto';
  const byLabel = auto ? config?.modeByLabel.find((rule) => hasLabel(labels, rule.label)) : undefined;
  const planFor = (mode: RequestedMode) =>
    resolvePlan({
      requested: mode,
      models: config?.costMode.models ?? {},
      ...change,
      complexity,
      removedControls: structureEntries(manifest['structure'], 'removedControls'),
      secondPassConfigured: config?.verification.enabled ?? false,
      reproductionConfigured: config !== null && config.reproduction.enabled && config.reproduction.runners.length > 0,
      runners: config?.runners,
      authorship,
    });
  let plan = planFor((requested ?? config?.costMode.mode ?? 'auto') as RequestedMode);
  if (byLabel !== undefined && MODE_RANK[byLabel.mode] > MODE_RANK[plan.mode]) {
    const chosen = plan.mode;
    plan = planFor(byLabel.mode);
    plan.reason = `label ${byLabel.label} raises auto's ${chosen} to ${byLabel.mode} (review.mode_by_label)`;
  }
  console.log(JSON.stringify(plan, null, 2));
  return 0;
}

/** Which configured lanes run on this change (docs/adr/0023). */
export async function lanesCommand(argv: string[]): Promise<number> {
  const filesPath = flag(argv, '--files');
  const diffPath = flag(argv, '--diff-file');
  if (filesPath === null || diffPath === null) {
    console.error('Usage: lanes --files <files.json> --diff-file <diff.patch>');
    return 2;
  }
  const input = await readFilesAndDiff(filesPath, diffPath);
  if (input === null) return 2;
  const config = repositoryConfig();
  for (const warning of config?.warnings ?? []) console.error(`Warning: ${warning}`);
  const lanes = eligibleLanes(config?.lanes ?? [DIFF_LANE], input.changed, input.diffText, {
    humanReview: config?.humanReview,
    markedGenerated: input.generated,
    structure: input.manifest['structure'],
    labels: manifestLabels(input.manifest),
  });
  console.log(JSON.stringify(lanes, null, 2));
  return 0;
}

/** Cheapest to most thorough, so a label can be compared with auto's choice. */
const MODE_RANK: Record<Mode, number> = { fast: 0, standard: 1, thorough: 2 };

/** Entries in one list of the manifest's `structure` block, which is untrusted JSON: 0 when the block or key is missing or not a list. */
function structureEntries(structure: unknown, key: string): number {
  if (typeof structure !== 'object' || structure === null) return 0;
  const entries = (structure as Record<string, unknown>)[key];
  return Array.isArray(entries) ? entries.length : 0;
}

function asLevel(value: unknown): 'normal' | 'high' {
  return typeof value === 'object' && value !== null && (value as { level?: unknown }).level === 'high' ? 'high' : 'normal';
}
