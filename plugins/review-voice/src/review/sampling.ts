import { AGREEMENT_LINE_TOLERANCE } from '../evaluate/metrics.ts';
import type { EvidenceSignal } from '../evidence/types.ts';

/**
 * Candidates beyond one analyst answer (docs/adr/0047): the union of the diff
 * lane's samples, and the hits of a lens precheck that opts in to promotion.
 * Both go to the candidate check and the verifier like any other candidate.
 */

type Json = Record<string, unknown>;

const near = (a: Json, b: Json): boolean =>
  a['path'] === b['path'] && Math.abs(Number(a['line']) - Number(b['line'])) <= AGREEMENT_LINE_TOLERANCE;

/** The next free number for an id of the `<prefix>_<number>` shape, past every one taken. */
const nextNumber = (candidates: readonly Json[]): number =>
  Math.max(0, ...candidates.map((candidate) => Number(/_(\d+)$/.exec(String(candidate['candidate_id']))?.[1] ?? 0))) + 1;

const idAfter = (candidate: Json, number: number): string => `${/^([a-z]+)_/.exec(String(candidate['candidate_id']))?.[1] ?? 'cand'}_${String(number).padStart(3, '0')}`;

/**
 * The union of the samples. A candidate on the same path within the
 * candidate-set agreement tolerance of one an earlier sample raised is that
 * candidate again: the earlier one is kept and its `sample_agreement` counts
 * the sample. Each earlier candidate pairs with at most one per sample, and
 * two candidates of one sample never merge, so two defects a few lines apart
 * stay two.
 */
export function mergeSamples(samples: readonly (readonly Json[])[]): Json[] {
  const merged: Json[] = [];
  for (const sample of samples) {
    const paired = new Set<Json>();
    const added: Json[] = [];
    for (const candidate of sample) {
      const same = merged.find((earlier) => !paired.has(earlier) && near(earlier, candidate));
      if (same === undefined) {
        // The first sample keeps its ids; a later one's would repeat them.
        added.push({ ...candidate, ...(merged.length === 0 ? {} : { candidate_id: idAfter(candidate, nextNumber([...merged, ...added])) }), sample_agreement: 1 });
        continue;
      }
      paired.add(same);
      same['sample_agreement'] = Number(same['sample_agreement']) + 1;
    }
    merged.push(...added);
  }
  return merged;
}

/** A selected lens as lenses.json holds it; only the fields promotion reads. */
export interface PromotableLens {
  id: string;
  category?: unknown;
  min_tier?: unknown;
  precheck?: { promote?: unknown } | undefined;
}

const cut = (text: string, max: number): string => {
  const points = [...text];
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : text;
};

/**
 * One `source: precheck` candidate per precheck hit of a lens with
 * `precheck.promote: true`, unless a candidate of the same lens already sits
 * within the tolerance. Its confidence is a pattern's, not a verified defect's:
 * the verifier, the challenge and the confidence floor still decide it.
 */
export function precheckCandidates(lenses: readonly PromotableLens[], signals: readonly EvidenceSignal[], existing: readonly Json[]): Json[] {
  const all: Json[] = [...existing];
  const promoted: Json[] = [];
  for (const lens of lenses) {
    if (lens.precheck?.promote !== true || typeof lens.category !== 'string') continue;
    const severity = typeof lens.min_tier === 'string' ? lens.min_tier : 'minor';
    for (const signal of signals) {
      if (signal.kind !== 'lens_signal' || signal.tool !== `lens:${lens.id}` || signal.path === null || signal.line === null) continue;
      const evidence = signal.evidence.filter((entry) => entry.trim() !== '');
      const candidate: Json = {
        candidate_id: `cand_${String(nextNumber(all)).padStart(3, '0')}`,
        path: signal.path.replace(/^\.\//, ''),
        line: signal.line,
        category: lens.category,
        severity,
        claim: cut(signal.claim, 300),
        failure_mode: cut(`The team lens ${lens.id} flags this pattern as a ${lens.category} risk; it is a defect only if the code here bears that out.`, 300),
        evidence: evidence.length > 0 ? evidence : [signal.claim],
        technical_confidence: 0.5,
        lens_id: lens.id,
        source: 'precheck',
      };
      if (all.some((other) => other['lens_id'] === lens.id && near(other, candidate))) continue;
      all.push(candidate);
      promoted.push(candidate);
    }
  }
  return promoted;
}
