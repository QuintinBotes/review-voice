import type { Database } from '../store/db.ts';
import { runDetail } from '../store/runs.ts';
import type { FindingOutcome, Outcome, ReviewerFinding, Strength } from '../store/outcomes.ts';
import { pairLocations } from './metrics.ts';

/**
 * Review Voice against another bot reviewer, PR by PR (#598). Each posted
 * finding and each of the baseline's inline comments at the head a run
 * reviewed are paired by path and line within the agreement tolerance; a
 * reviewer's strong fix that neither raised is the fourth kind. Local only:
 * nothing here is posted.
 */
export const BASELINE_KINDS = ['only_review_voice', 'only_baseline', 'both', 'neither_but_fixed'] as const;
export type BaselineKind = (typeof BASELINE_KINDS)[number];
export type BaselineCounts = Record<BaselineKind, number>;

interface Followed {
  outcome: Outcome;
  strength: Strength;
}

export interface BaselinePair {
  kind: BaselineKind;
  repository: string;
  pull: number;
  run: string;
  path: string;
  line: number;
  /** The Review Voice finding's `lensId` (or `lens_id`); `none` without one, and for every row with no Review Voice finding. */
  lens: string;
  review_voice: ({ finding: string } & Followed) | null;
  baseline: ({ comment: number; class: string; stage: string | null } & Followed) | null;
  reviewer: ({ author: string; comment: number } & Followed) | null;
  /** The strong outcome (docs/adr/0029): Review Voice's finding first, then the baseline's or the reviewer's comment; null when none is strong. */
  outcome: Outcome | null;
}

export interface BaselineComparison {
  baseline: string;
  window_days: number;
  totals: BaselineCounts;
  by_pull: ({ repository: string; pull: number } & BaselineCounts)[];
  by_lens: Record<string, BaselineCounts>;
  pairs: BaselinePair[];
}

const zero = (): BaselineCounts => ({ only_review_voice: 0, only_baseline: 0, both: 0, neither_but_fixed: 0 });
const followed = (entry: Followed): Followed => ({ outcome: entry.outcome, strength: entry.strength });
const strong = (...entries: (Followed | null)[]): Outcome | null => entries.find((entry) => entry?.strength === 'strong')?.outcome ?? null;

/** The lens a stored finding was raised under, read from its run (absent before lenses existed: `none`). */
export function lensReader(db: Database): (run: string, finding: string) => string {
  const runs = new Map<string, Map<string, string>>();
  return (run, finding) => {
    let lenses = runs.get(run);
    if (lenses === undefined) {
      lenses = new Map();
      for (const stored of runDetail(db, run)?.findings ?? []) {
        const record = stored as unknown as Record<string, unknown>;
        const lens = record['lensId'] ?? record['lens_id'];
        if (typeof lens === 'string' && lens !== '') lenses.set(stored.findingId, lens);
      }
      runs.set(run, lenses);
    }
    return lenses.get(finding) ?? 'none';
  };
}

export function compareBaseline(input: {
  baseline: string;
  windowDays: number;
  outcomes: FindingOutcome[];
  baselineFindings: ReviewerFinding[];
  reviewerFindings: ReviewerFinding[];
  lensOf: (run: string, finding: string) => string;
}): BaselineComparison {
  const pairs: BaselinePair[] = [];
  const runs = new Set([...input.outcomes.map((o) => o.reviewRunId), ...input.baselineFindings.map((b) => b.reviewRunId), ...input.reviewerFindings.map((r) => r.reviewRunId)]);
  for (const run of runs) {
    const ours = input.outcomes.filter((o) => o.reviewRunId === run);
    const theirs = input.baselineFindings.filter((b) => b.reviewRunId === run);
    const matched = pairLocations(ours, theirs);
    const asBaseline = (b: ReviewerFinding): BaselinePair['baseline'] => ({ comment: b.commentId, class: b.class, stage: b.stage, ...followed(b) });
    ours.forEach((o, index) => {
      const other = matched.find(([mine]) => mine === index);
      const b = other === undefined ? null : theirs[other[1]]!;
      const rv = { finding: o.findingId, ...followed(o) };
      pairs.push({
        kind: b === null ? 'only_review_voice' : 'both',
        repository: o.repository,
        pull: o.pullNumber,
        run,
        path: o.path,
        line: o.line,
        lens: input.lensOf(run, o.findingId),
        review_voice: rv,
        baseline: b === null ? null : asBaseline(b),
        reviewer: null,
        outcome: strong(rv, b),
      });
    });
    theirs.forEach((b, index) => {
      if (matched.some(([, at]) => at === index)) return;
      pairs.push({ kind: 'only_baseline', repository: b.repository, pull: b.pullNumber, run, path: b.path, line: b.line, lens: 'none', review_voice: null, baseline: asBaseline(b), reviewer: null, outcome: strong(b) });
    });
    // A defect a reviewer raised and the author fixed, which neither bot raised (#550).
    for (const r of input.reviewerFindings) {
      if (r.reviewRunId !== run || r.outcome !== 'fixed' || r.strength !== 'strong' || r.class === 'also_posted') continue;
      if (pairLocations([r], theirs).length > 0) continue;
      pairs.push({
        kind: 'neither_but_fixed',
        repository: r.repository,
        pull: r.pullNumber,
        run,
        path: r.path,
        line: r.line,
        lens: 'none',
        review_voice: null,
        baseline: null,
        reviewer: { author: r.author, comment: r.commentId, ...followed(r) },
        outcome: 'fixed',
      });
    }
  }

  const totals = zero();
  const byPull = new Map<string, { repository: string; pull: number } & BaselineCounts>();
  const byLens = new Map<string, BaselineCounts>();
  for (const pair of pairs) {
    totals[pair.kind] += 1;
    const key = `${pair.repository}#${pair.pull}`;
    const pull = byPull.get(key) ?? { repository: pair.repository, pull: pair.pull, ...zero() };
    pull[pair.kind] += 1;
    byPull.set(key, pull);
    const lens = byLens.get(pair.lens) ?? zero();
    lens[pair.kind] += 1;
    byLens.set(pair.lens, lens);
  }
  return {
    baseline: input.baseline,
    window_days: input.windowDays,
    totals,
    by_pull: [...byPull.values()].sort((a, b) => a.repository.localeCompare(b.repository) || a.pull - b.pull),
    by_lens: Object.fromEntries([...byLens.entries()].sort(([a], [b]) => a.localeCompare(b))),
    pairs,
  };
}

const counted = (counts: BaselineCounts): string =>
  `only Review Voice ${counts.only_review_voice}, only baseline ${counts.only_baseline}, both ${counts.both}, neither but fixed ${counts.neither_but_fixed}`;

/** The text `evaluate --baseline` prints: one line per pull request, the total, by lens, then each pair. */
export function formatBaselineText(comparison: BaselineComparison): string[] {
  const lenses = Object.entries(comparison.by_lens);
  return [
    `baseline ${comparison.baseline} against Review Voice, last ${comparison.window_days} day(s)`,
    ...comparison.by_pull.map((pull) => `  ${`${pull.repository}#${pull.pull}`.padEnd(24)} ${counted(pull)}`),
    `  ${'total'.padEnd(24)} ${counted(comparison.totals)}`,
    ...(lenses.length === 0 ? [] : ['by lens', ...lenses.map(([lens, counts]) => `  ${lens.padEnd(24)} ${counted(counts)}`)]),
    ...comparison.pairs.map((pair) => {
      const outcome = pair.outcome === null ? 'no strong outcome' : pair.outcome;
      return `${pair.repository}#${pair.pull} ${pair.kind} ${pair.path}:${pair.line} ${outcome}`;
    }),
  ];
}
