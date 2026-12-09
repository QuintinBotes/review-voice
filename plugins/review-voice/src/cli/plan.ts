import { readFileSync } from 'node:fs';
import { productionChange, resolvePlanByLabel, MODES, type RequestedMode } from '../review/plan.ts';
import type { Authorship } from '../review/authorship.ts';
import { DIFF_LANE, eligibleLanes } from '../review/lanes.ts';
import { hasLabel, manifestLabels } from '../review/labels.ts';
import { flag, repositoryConfig } from './shared.ts';
import { readFilesAndDiff } from './diff.ts';
import { assessComplexity } from '../diff/complexity.ts';
import { DEFAULT_RISK_WEIGHTS } from '../queue/config.ts';
import { riskScore } from '../queue/rank.ts';

export async function planCommand(argv: string[]): Promise<number> {
  const filesPath = flag(argv, '--files');
  const diffPath = flag(argv, '--diff-file');
  const modeFlag = flag(argv, '--mode');
  const requested = MODES.find((mode) => mode === modeFlag);
  const authorshipPath = flag(argv, '--authorship');
  const samplesFlag = flag(argv, '--samples');
  const samplesBad = argv.includes('--samples') && !/^[1-5]$/.test(samplesFlag ?? '');
  if (filesPath === null || diffPath === null || (argv.includes('--mode') && requested === undefined) || (argv.includes('--authorship') && authorshipPath === null) || samplesBad) {
    console.error('Usage: plan --files <files.json> --diff-file <diff.patch> [--mode fast|standard|thorough|auto] [--samples 1-5] [--authorship <authorship.json>]');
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
  const removedControls = structureEntries(manifest['structure'], 'removedControls');
  // review.sample_above: the queue's risk score, from the figures this change has (no age), lets any mode sample (docs/adr/0047).
  let sampledByRisk: { score: number; sample_above: number } | null = null;
  if (config?.sampleAbove != null) {
    const assessed = assessComplexity(diffText, changed, config.humanReview, generated);
    const { score } = riskScore(
      { lines: change.productionLinesChanged, decision_points: assessed.decisionPoints, sensitive_paths: assessed.sensitivePaths.length, removed_controls: removedControls },
      config.queue.rank?.weights ?? DEFAULT_RISK_WEIGHTS,
      assessed.limits.maxDecisionPoints,
    );
    if (score >= config.sampleAbove) sampledByRisk = { score, sample_above: config.sampleAbove };
  }
  const configuredSamples = config?.samples;
  const samples = samplesFlag !== null ? Number(samplesFlag) : sampledByRisk !== null ? Math.max(configuredSamples ?? 1, 2) : configuredSamples;
  const plan = resolvePlanByLabel(
    {
      requested: (requested ?? config?.costMode.mode ?? 'auto') as RequestedMode,
      models: config?.costMode.models ?? {},
      ...change,
      complexity,
      removedControls,
      secondPassConfigured: config?.verification.enabled ?? false,
      reproductionConfigured: config !== null && config.reproduction.enabled && config.reproduction.runners.length > 0,
      runners: config?.runners,
      authorship,
      samples,
      sampleByRisk: sampledByRisk !== null,
    },
    byLabel,
  );
  console.log(JSON.stringify(sampledByRisk === null ? plan : { ...plan, sampledByRisk }, null, 2));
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

/** Entries in one list of the manifest's `structure` block, which is untrusted JSON: 0 when the block or key is missing or not a list. */
function structureEntries(structure: unknown, key: string): number {
  if (typeof structure !== 'object' || structure === null) return 0;
  const entries = (structure as Record<string, unknown>)[key];
  return Array.isArray(entries) ? entries.length : 0;
}

function asLevel(value: unknown): 'normal' | 'high' {
  return typeof value === 'object' && value !== null && (value as { level?: unknown }).level === 'high' ? 'high' : 'normal';
}
