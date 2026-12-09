import type { Database } from '../store/db.ts';
import { feedbackTotals, unlabelledFindings } from '../store/feedback.ts';
import { postedStats } from '../store/outcomes.ts';
import { median, parseStages, windowStart } from './metrics.ts';

const percent = (value: number): string => `${(value * 100).toFixed(0)}%`;

/** Owner promotions in one stored `output_json`: score breakdowns `score --promote` or `--as-question` posted past their gate. */
function promotionsOf(outputJson: string): number {
  try {
    const scores = (JSON.parse(outputJson) as { scores?: unknown } | null)?.scores;
    return Array.isArray(scores)
      ? scores.filter((entry) => typeof entry === 'object' && entry !== null && (entry as { ownerPromotion?: unknown }).ownerPromotion != null).length
      : 0;
  } catch {
    return 0;
  }
}

/**
 * `evaluate --digest` (#599): a short markdown summary of the last `days`
 * days. Labels count by when they were recorded, runs, strong outcomes,
 * promotions and cost by when the run was created. Escalations and the split
 * by lens are left out: nothing records them yet.
 */
export function weeklyDigest(db: Database, options: { days: number; now?: () => Date }): string {
  const since = windowStart(options.days, options.now);
  const runs = db.prepare('SELECT output_json, stages_json FROM review_runs WHERE created_at >= ?').all(since) as unknown as {
    output_json: string;
    stages_json: string | null;
  }[];
  const labels = feedbackTotals(db, { since });
  const labelled = labels.kept + labels.rewritten + labels.dismissed;
  const unlabelled = unlabelledFindings(db, { since });
  const strong = postedStats(db, { since });
  const promoted = runs.reduce((sum, run) => sum + promotionsOf(run.output_json), 0);

  // A run is costed only when every stage carries a cost, as `evaluate` counts it; tokens are the fallback.
  const costs: number[] = [];
  const tokens: number[] = [];
  for (const run of runs) {
    const stages = parseStages(run.stages_json);
    if (stages === null || stages.length === 0) continue;
    if (stages.every((stage) => stage.cost !== null)) costs.push(stages.reduce((sum, stage) => sum + (stage.cost as number), 0));
    if (stages.every((stage) => stage.tokens !== null)) tokens.push(stages.reduce((sum, stage) => sum + (stage.tokens as number), 0));
  }
  const cost =
    costs.length > 0
      ? `median $${(median(costs) as number).toFixed(2)} over ${costs.length} costed review(s)`
      : tokens.length > 0
        ? `median ${median(tokens)} tokens over ${tokens.length} review(s); no cost recorded`
        : 'not recorded';

  return [
    `# Review Voice digest, last ${options.days} days`,
    '',
    `- Reviews: ${runs.length}`,
    `- Owner-accepted precision: ${
      labels.ownerPrecision === null
        ? 'no labels recorded'
        : `${percent(labels.ownerPrecision)} (${labels.kept + labels.rewritten} kept or rewritten of ${labelled} labelled)`
    }; ${unlabelled} finding(s) unlabelled`,
    `- Strong-outcome precision: ${
      strong.fixedRate === null
        ? 'no strong outcomes'
        : `${percent(strong.fixedRate)} (${strong.fixed} fixed of ${strong.fixed + strong.dismissed} posted findings fixed or dismissed)`
    }`,
    `- Held findings promoted: ${promoted}`,
    `- Cost per review: ${cost}`,
    '',
  ].join('\n');
}

/** Labels the gate needs on both sides before it compares anything. */
export const GATE_MIN_LABELS = 50;
/** The largest drop in owner-accepted precision, in points, a release may take. */
export const GATE_MAX_DROP_POINTS = 5;

/** What one release's gate compares: written by `evaluate --gate-against` on stdout, read back as the next release's previous result. */
export interface PrecisionRecord {
  owner_accepted_precision: number | null;
  /** Kept, rewritten and dismissed labels: the precision's denominator. */
  labelled: number;
}

export function precisionRecord(db: Database): PrecisionRecord {
  const totals = feedbackTotals(db);
  return { owner_accepted_precision: totals.ownerPrecision, labelled: totals.kept + totals.rewritten + totals.dismissed };
}

/** Throws with the file named when `text` is not a record. */
export function parsePrecisionRecord(text: string, file: string): PrecisionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not JSON.`);
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  const precision = record['owner_accepted_precision'];
  const labelled = record['labelled'];
  if (!(precision === null || (typeof precision === 'number' && precision >= 0 && precision <= 1))) {
    throw new Error(`${file}: owner_accepted_precision must be a number from 0 to 1, or null.`);
  }
  if (typeof labelled !== 'number' || !Number.isSafeInteger(labelled) || labelled < 0) {
    throw new Error(`${file}: labelled must be a whole number, 0 or more.`);
  }
  return { owner_accepted_precision: precision, labelled };
}

/**
 * The release gate (#599). Inert, and passing, with no previous result or
 * fewer than GATE_MIN_LABELS labels on either side; otherwise it fails when
 * precision fell by more than GATE_MAX_DROP_POINTS. Exactly five points passes.
 */
export function precisionGate(previous: PrecisionRecord | null, current: PrecisionRecord): { pass: boolean; message: string } {
  if (previous === null) return { pass: true, message: 'Precision gate inert: no previous result to compare against.' };
  const fewest = Math.min(previous.labelled, current.labelled);
  if (fewest < GATE_MIN_LABELS || previous.owner_accepted_precision === null || current.owner_accepted_precision === null) {
    return {
      pass: true,
      message: `Precision gate inert: ${previous.labelled} previous and ${current.labelled} current label(s); it compares from ${GATE_MIN_LABELS} on both sides.`,
    };
  }
  // Rounded to hundredths of a point so 0.80 - 0.75 is exactly five points, not a float's 5.000000000000004.
  const drop = Math.round((previous.owner_accepted_precision - current.owner_accepted_precision) * 10_000) / 100;
  const figures = `${percent(previous.owner_accepted_precision)} to ${percent(current.owner_accepted_precision)}`;
  return drop > GATE_MAX_DROP_POINTS
    ? { pass: false, message: `Precision gate failed: owner_accepted_precision fell ${drop} points (${figures}), more than ${GATE_MAX_DROP_POINTS}.` }
    : { pass: true, message: `Precision gate passed: owner_accepted_precision ${figures}.` };
}
