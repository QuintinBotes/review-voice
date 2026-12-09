import type { Database } from '../store/db.ts';
import { runDetail } from '../store/runs.ts';
import type { CheckResult, FindingOutcome, HeldRepeat, LocalFinding, Outcome, ReviewerFinding, Strength } from '../store/outcomes.ts';
import { pairLocations } from './metrics.ts';

/**
 * Review Voice against another bot reviewer, PR by PR (#598). Each posted
 * finding and each of the baseline's inline comments at the head a run
 * reviewed are paired by path and line within the agreement tolerance; a
 * reviewer's strong fix that neither raised is the fourth kind. With
 * `--unposted`, findings of runs that were never posted are paired the same way
 * at heads the baseline reviewed; they have no GitHub outcome, only the owner's
 * label. A candidate held back as a repeat of a baseline comment pairs with that
 * comment as `both`, marked held. Local only: nothing here is posted.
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
  /** Where the Review Voice side came from: a posted review, or a run that was never posted (`--unposted`). */
  origin: 'posted' | 'local';
  repository: string;
  pull: number;
  run: string;
  path: string;
  line: number;
  /** The Review Voice finding's `lensId` (or `lens_id`); `none` without one, and for every row with no Review Voice finding. */
  lens: string;
  /** A local finding's outcome is `unknown` and weak; `label` is the owner's newest feedback on it, never a strong outcome. */
  /** `held` marks a candidate held back as a repeat of the baseline's comment: raised, never said twice. */
  review_voice: ({ finding: string; label?: string | null; held?: true } & Followed) | null;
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
  /** Never-posted runs at a head the baseline did not review: not counted, since nothing can be compared. */
  not_comparable: { repository: string; pull: number; run: string; head: string }[];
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
  localFindings?: LocalFinding[];
  localRuns?: string[];
  heldRepeats?: HeldRepeat[];
  notComparable?: CheckResult['notComparable'];
  lensOf: (run: string, finding: string) => string;
}): BaselineComparison {
  const pairs: BaselinePair[] = [];
  const skipped = new Set((input.notComparable ?? []).map((entry) => entry.reviewRunId));
  // A never-posted run with no findings is still local: its baseline-only pairs must not read as posted.
  const local = new Set([...(input.localRuns ?? []), ...(input.localFindings ?? []).map((l) => l.reviewRunId)]);
  type Ours = (FindingOutcome | LocalFinding | HeldRepeat) & { origin: 'posted' | 'local' };
  // Held repeats come last, so a reported finding pairs with a baseline comment first.
  const all: Ours[] = [
    ...input.outcomes.map((o) => ({ ...o, origin: 'posted' as const })),
    ...(input.localFindings ?? []).map((l) => ({ ...l, origin: 'local' as const })),
    ...(input.heldRepeats ?? []).map((h) => ({ ...h, origin: local.has(h.reviewRunId) ? ('local' as const) : ('posted' as const) })),
  ];
  const runs = new Set([...all.map((o) => o.reviewRunId), ...input.baselineFindings.map((b) => b.reviewRunId), ...input.reviewerFindings.map((r) => r.reviewRunId)]);
  for (const run of runs) {
    if (skipped.has(run)) continue;
    const origin = local.has(run) ? 'local' : 'posted';
    const ours = all.filter((o) => o.reviewRunId === run);
    const theirs = input.baselineFindings.filter((b) => b.reviewRunId === run);
    const matched = pairLocations(ours, theirs);
    const asBaseline = (b: ReviewerFinding): BaselinePair['baseline'] => ({ comment: b.commentId, class: b.class, stage: b.stage, ...followed(b) });
    ours.forEach((o, index) => {
      const other = matched.find(([mine]) => mine === index);
      const b = other === undefined ? null : theirs[other[1]]!;
      if ('candidateId' in o) {
        // A held repeat whose comment is not compared here says nothing on its own.
        if (b === null) return;
        const held = { finding: o.candidateId, label: null, held: true as const, outcome: 'unknown' as const, strength: 'weak' as const };
        pairs.push({ kind: 'both', origin: o.origin, repository: o.repository, pull: o.pullNumber, run, path: o.path, line: o.line, lens: 'none', review_voice: held, baseline: asBaseline(b), reviewer: null, outcome: strong(b) });
        return;
      }
      const rv = 'label' in o ? { finding: o.findingId, label: o.label, outcome: 'unknown' as const, strength: 'weak' as const } : { finding: o.findingId, ...followed(o) };
      pairs.push({
        kind: b === null ? 'only_review_voice' : 'both',
        origin: o.origin,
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
      pairs.push({ kind: 'only_baseline', origin, repository: b.repository, pull: b.pullNumber, run, path: b.path, line: b.line, lens: 'none', review_voice: null, baseline: asBaseline(b), reviewer: null, outcome: strong(b) });
    });
    // A defect a reviewer raised and the author fixed, which neither bot raised (#550).
    for (const r of input.reviewerFindings) {
      if (r.reviewRunId !== run || r.outcome !== 'fixed' || r.strength !== 'strong' || r.class === 'also_posted') continue;
      if (pairLocations([r], theirs).length > 0) continue;
      pairs.push({
        kind: 'neither_but_fixed',
        origin,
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
    not_comparable: (input.notComparable ?? []).map((entry) => ({ repository: entry.repository, pull: entry.pullNumber, run: entry.reviewRunId, head: entry.head })),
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
      const label = pair.review_voice?.label === undefined ? '' : ` label ${pair.review_voice.label ?? 'none'}`;
      // Posted is the default and keeps its line; a never-posted run's pair says so.
      return `${pair.repository}#${pair.pull} ${pair.kind}${pair.origin === 'local' ? ' local' : ''}${pair.review_voice?.held === true ? ' held' : ''} ${pair.path}:${pair.line} ${outcome}${label}`;
    }),
    ...comparison.not_comparable.map((entry) => `${entry.repository}#${entry.pull} not comparable: the baseline did not review ${entry.head.slice(0, 12)} (run ${entry.run})`),
  ];
}
