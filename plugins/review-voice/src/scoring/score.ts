import type { Precedent } from '../retrieval/retrieve.ts';
import type { ReachCheck } from './reach.ts';
import { canonicalCategory, deriveSeverity, type DerivedSeverity, type Severity } from './severity.ts';
import { ESCALATION_CONFIDENCE, verifierConfidence } from './confidence.ts';
import { SEVERITIES } from '../contract/limits.ts';
import { posix } from 'node:path';
import { DIFF_LANE, type Lane } from '../review/lanes.ts';
import { LENS_ID } from '../lenses/lenses.ts';
import { governsAny } from '../conventions/globs.ts';
import type { Suppression } from '../policy/schema.ts';
import { categoryOfRuleId, ruleIdFor } from '../policy/rules.ts';

/**
 * A candidate as the schema publishes it. `schemas/candidate.schema.json` is
 * the contract agents are told to emit against, and it is snake_case - so that
 * is what arrives, whatever the internal type is called.
 */
export interface RawCandidate {
  candidate_id?: string;
  candidateId?: string;
  path?: string;
  line?: number;
  category?: string;
  severity?: string;
  claim?: string;
  failure_mode?: string;
  failureMode?: string;
  evidence?: string[];
  suggested_fix?: string;
  suggestedFix?: string;
  /** See `Candidate.suggestedPatch`. */
  suggested_patch?: unknown;
  suggestedPatch?: unknown;
  fix_confidence?: number;
  fixConfidence?: number;
  technical_confidence?: number;
  technicalConfidence?: number;
  anchor?: string;
  caused_by?: { path?: unknown; line?: unknown } | null;
  causedBy?: { path?: unknown; line?: unknown } | null;
  /** Set by `reconcile`; see `Candidate.impactDisputed`. */
  impact_disputed?: unknown;
  impactDisputed?: unknown;
  /** The stated-intent statement the candidate rests on; see `Candidate.intentRef`. */
  intent_ref?: unknown;
  intentRef?: unknown;
  /** Set by `check-candidates --thread`; see `Candidate.ownComment`. */
  possibleRepeatOf?: unknown;
  /** See `Candidate.lane` and `Candidate.blockerClass`. */
  lane?: unknown;
  blocker_class?: unknown;
  blockerClass?: unknown;
  /** See `Candidate.lensId`. */
  lens_id?: unknown;
  /** Set by `check-candidates --thread` alone; see `Candidate.baselineCommentId`. */
  source?: unknown;
  baseline_comment?: unknown;
}

/** The one anchor a candidate may declare; see `classifyStaleConsumer`. */
export const STALE_CONSUMER = 'stale-consumer';

const DOCUMENTATION_PATH = /\.(?:md|rst|adoc)$/i;

/**
 * Whether a path is a document rather than code: a guide, a skill, a README.
 *
 * Judged on the extension alone, so the list holds only extensions that are
 * never read by a build. `.txt` is also `CMakeLists.txt` and
 * `requirements.txt`, and `.mdx` compiles to components; both keep the strict
 * rule. A comment inside a source file is also prose, but it sits beside code
 * a stale-consumer finding could break, so it keeps the strict rule too.
 */
export function isDocumentationPath(path: string): boolean {
  return DOCUMENTATION_PATH.test(path);
}

export interface Candidate {
  candidateId: string;
  path: string;
  line: number;
  category: string;
  severity: 'blocking' | 'important' | 'minor' | 'nit' | 'question';
  claim: string;
  failureMode: string;
  evidence: string[];
  /** Retained for audit. The verifier's fix confidence decides rendering. */
  suggestedFix: string | null;
  /**
   * The replacement for the added lines ending at the anchor, for a committable
   * suggestion block (docs/adr/0033). It renders only when the verifier verified
   * the fix and the lines still read `original` at the head being posted on.
   */
  suggestedPatch?: SuggestedPatch | undefined;
  fixConfidence: number | null;
  technicalConfidence: number;
  /**
   * Present only on a finding about unchanged code the change made wrong. Its
   * own path and line are the consumer; `causedBy` is the changed line.
   */
  anchor?: typeof STALE_CONSUMER | undefined;
  causedBy?: { path: string; line: number } | null | undefined;
  /**
   * The second pass disputed the impact the evidence-verifier traced, and no
   * tie-break upheld it. The verifier's trace then no longer earns a tier
   * above the one the second pass left; see docs/adr/0014.
   */
  impactDisputed?: true | undefined;
  /** The `intent.json` statement (`int_NNN`) the finding rests on, for the verifier to re-read. */
  intentRef?: string | undefined;
  /**
   * The owner's own comment `check-candidates --thread` linked this candidate
   * to. Only that kind is kept: it is the one a follow-up may be posted for.
   */
  ownComment?: PriorComment | undefined;
  /** Another reviewer's comment `check-candidates --thread` linked it to (`kind: thread`), for `is_repeat` (#586). */
  threadComment?: { author: string; path: string | null; line: number | null } | undefined;
  /** The configured lane that produced it; absent means `diff` (docs/adr/0023). */
  lane?: string | undefined;
  /** The concrete blocker a lane analyst claims, for the verifier to confirm. */
  blockerClass?: string | null | undefined;
  /** The team lens the candidate answers (docs/adr/0044), measured as `precision_breakdown.by_lens`. */
  lensId?: string | undefined;
  /**
   * The baseline bot's comment this candidate was made from (#598). The thread
   * checks in `score` and `post` skip exactly that comment, so a confirmed claim
   * can post; every other comment still counts.
   */
  baselineCommentId?: number | undefined;
}

/** Where an earlier comment on the pull request sits, and who wrote it. */
export interface PriorComment {
  author: string;
  path: string;
  line: number;
  /** GitHub's id for the comment, when the thread file carried it. */
  commentId?: number;
}

/**
 * The verifier's account of an earlier comment of the owner's that the author
 * only partly addressed: what is still open, and what was fixed.
 */
export interface PartlyAddressed {
  remaining: string[];
  addressed: string[];
}

export const FIX_VERDICTS = ['verified', 'partial', 'refuted', 'absent'] as const;
export type FixVerdict = (typeof FIX_VERDICTS)[number];

export function isFixVerdict(value: unknown): value is FixVerdict {
  return typeof value === 'string' && (FIX_VERDICTS as readonly string[]).includes(value);
}

export const EVIDENCE_QUALITIES = ['high', 'medium', 'low'] as const;
export type EvidenceQuality = (typeof EVIDENCE_QUALITIES)[number];

export const SEVERITY_FITS = ['right', 'too_high'] as const;
export type SeverityFit = (typeof SEVERITY_FITS)[number];

export function isSeverityFit(value: unknown): value is SeverityFit {
  return typeof value === 'string' && (SEVERITY_FITS as readonly string[]).includes(value);
}

/**
 * What a boundary defect actually exposes, as the verifier traced it.
 * `no-exposure`: the boundary still holds elsewhere - the server rejects the
 * request, say - so the defect is broken behaviour, not a breach.
 */
export const IMPACT_CLASSES = ['no-exposure', 'data-exposure', 'privilege-escalation'] as const;
export type ImpactClass = (typeof IMPACT_CLASSES)[number];

export function isImpactClass(value: unknown): value is ImpactClass {
  return typeof value === 'string' && (IMPACT_CLASSES as readonly string[]).includes(value);
}

/**
 * Whether the claim depends on a piece of missing context. `cosmetic` context
 * would only sharpen the wording - the exact text behind a localisation key,
 * say - and the claim holds without it.
 */
export const CONTEXT_KINDS = ['blocking', 'cosmetic'] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

/** A plain string is blocking, which is what every entry meant before kinds existed. */
export type MissingContext = string | { context: string; kind?: ContextKind | undefined };

/**
 * The missing context a claim depends on: every entry not marked cosmetic.
 *
 * The cap used to fire on any entry. A verified behavioural finding was
 * rejected because the only thing missing was the display text of a key it
 * quoted; the defect, the wrong branch being shown, did not depend on that
 * wording, and with the text fetched the same finding was eligible.
 */
export function blockingContext(entries: readonly MissingContext[] | undefined): string[] {
  return (entries ?? [])
    .filter((entry) => typeof entry === 'string' || entry.kind !== 'cosmetic')
    .map((entry) => (typeof entry === 'string' ? entry : entry.context));
}

/**
 * What the `evidence-verifier` concluded, when it ran.
 *
 * The verifier is the only stage that actually checks a claim against the
 * repository, and until now its conclusion reached scoring only by deciding
 * which candidates arrived. Its confidence supersedes the analyst's.
 */
export interface Verification {
  candidateId: string;
  evidenceQuality?: EvidenceQuality | undefined;
  technicalConfidence?: number | undefined;
  fixVerdict?: FixVerdict | undefined;
  fixConfidence?: number | undefined;
  fixReason?: string | undefined;
  fixDirection?: string | undefined;
  /** Context the verifier needed and could not obtain; see `blockingContext`. */
  requiredContextMissing?: MissingContext[] | undefined;
  /** Deterministic CLI evidence; it is never read from verifier output. */
  reach?: ReachCheck | undefined;
  /**
   * True only when the verifier followed the failure to a caller, consumer or
   * data path outside the changed code and saw it break there. This is what
   * the verifier observed, not how widely the touched file is referenced.
   */
  impactTraced?: boolean | undefined;
  /**
   * What a boundary defect exposes. Only `no-exposure` changes anything: it
   * lets a boundary category be held at the tier the analyst asked for.
   */
  impactClass?: ImpactClass | undefined;
  /**
   * The candidate restates the part of the owner's earlier comment that is
   * still open. Honoured only for a candidate linked to that comment.
   */
  partlyAddressed?: PartlyAddressed | undefined;
  /**
   * For a question: whether the facts it rests on hold. A question is eligible
   * without its answer being verified - that is what makes it a question - but
   * only when the verifier confirmed its premises (this, or `verified`, true).
   * False, or no word from the verifier, keeps it from being asked.
   */
  premisesVerified?: boolean | undefined;
  /** The verifier's free-text reason for its verdict, quoted when it rejects a question. */
  reason?: string | undefined;
  /**
   * The verifier's overall verdict on the claim. `false` rejects anything but
   * a question. A candidate the verifier rejected reaches scoring only to be
   * listed locally, when what stopped it was context it could not obtain.
   */
  verified?: boolean | undefined;
  /** The verifier confirmed the candidate's `blocker_class`; read only by a lane escalate rule. */
  blockerConfirmed?: boolean | undefined;
  /** Further places, as `path:line`, where the verifier confirmed the same defect (#388). */
  alsoAt?: string[] | undefined;
  /** Factual details the verifier found wrong in the candidate's text, each with the right one (#416). */
  corrections?: { wrong: string; right: string }[] | undefined;
  /** The claim and failure mode cut to what the verifier confirmed, when it confirmed only part (#451). */
  narrowedClaim?: string | undefined;
  narrowedFailureMode?: string | undefined;
  /** Whether a reasonable author would change code for this, judged after `verified` (#479). */
  material?: boolean | undefined;
  /** What breaks, and for whom, when `material` is answered (#479). */
  materialReason?: string | undefined;
  /** Whether the tier the claim carries fits, or is too high (#479). */
  severityFit?: SeverityFit | undefined;
  /** The candidate makes the same point as its `kind: thread` comment; read only with `Candidate.threadComment` (#586). */
  isRepeat?: boolean | undefined;
}

/** Longest verifier reason quoted in a rejection. */
const REASON_CAP = 200;

function withVerifierReason(base: string, reason: string | undefined): string {
  const text = reason?.replace(/\s+/g, ' ').trim() ?? '';
  if (text.length === 0) return base;
  const bounded = text.length > REASON_CAP ? `${text.slice(0, REASON_CAP - 1)}…` : text;
  return `${base}; the verifier said: "${bounded}"`;
}

/** Weakest to strongest, the order a tier can be escalated along. */
const TIER_ORDER = ['nit', 'minor', 'important', 'blocking'] as const;

/** Categories for which a traced `no-exposure` result can hold the requested tier. */
const BOUNDARY_CATEGORIES: ReadonlySet<string> = new Set([
  'security',
  'trust_boundary',
  'authorization',
  'authentication',
]);

/**
 * Boundaries that name a security or authorization breach by themselves.
 *
 * `trust_boundary` is deliberately absent. It also names non-security control
 * boundaries such as a CI path filter, so it needs the same traced-impact
 * evidence before it can rise above the analyst's requested tier.
 */
const FIXED_BOUNDARY_CATEGORIES: ReadonlySet<string> = new Set([
  'security',
  'authorization',
  'authentication',
]);

/**
 * Categories no approved suppression may ever reach (docs/adr/0032).
 *
 * ADR 0006 warned that `suppressed_patterns` "is one line away from 'never
 * mention authentication'". A suppression is preference, and these categories
 * name a breach or a trust boundary, which is not a matter of preference.
 * `trust_boundary` is here although `FIXED_BOUNDARY_CATEGORIES` omits it: it can
 * name a non-security control boundary, but removed-control leads are filed
 * under it and a suppression that silenced them would defeat that. The cost is
 * one more category a suppression cannot reach. `approvePolicy` refuses a
 * proposal that tries, and `score` ignores a row that got in another way.
 */
export const SUPPRESSION_EXEMPT_CATEGORIES: ReadonlySet<string> = new Set([
  'security',
  'authorization',
  'authentication',
  'data_integrity',
  'trust_boundary',
]);

/**
 * Whether a finding of this category can never be held by a suppression.
 * Compared as the severity table knows the category, so an alias such as
 * `authz` or a spelling such as `data-integrity` cannot get round it: a
 * carve-out that `Security` or `authz` slipped past would be one in name only.
 */
export function isSuppressionExempt(category: string): boolean {
  return SUPPRESSION_EXEMPT_CATEGORIES.has(canonicalCategory(category));
}

/**
 * What `rejectedBecause` starts with when an approved suppression held a
 * candidate; the rule id follows. `score` sets it, and `gateOf`, `locallyListable`
 * and `applyOwnerPromotion` in the CLI read it back (docs/adr/0032).
 */
export const POLICY_SUPPRESSED_PREFIX = 'policy-suppressed:';

/**
 * What `rejectedBecause` starts with when the verifier judged a verified
 * minor or nit not material (#479); the verifier's `material_reason`
 * follows. `score` sets it, and `gateOf` in the CLI reads it back so the
 * finding is listed in `belowGate` and stays promotable.
 */
export const NOT_MATERIAL_PREFIX = 'the verifier judged this not material:';

/**
 * What `rejectedBecause` starts with when owner precedent alone held a
 * verified, verifier-sourced claim (#479). It replaced the final-score gate
 * for those claims, so like that gate it is listed in `belowGate` and stays
 * promotable; `gateOf` in the CLI reads it back.
 */
export const OWNER_PRECEDENT_PREFIX = 'owner precedent is against raising this';

/**
 * The approved suppression that holds this candidate, or null (docs/adr/0032).
 *
 * It matches when the candidate's rule id is the suppression's rule id exactly
 * and, when the suppression has a glob, the candidate's path matches it. A rule
 * about `maintainability:diff` says nothing about the same category in another
 * lane or under a blocker class, because that is how the signals were grouped.
 *
 * The carve-out is enforced here as well as at approval: a policies row that
 * got in some other way, such as an edit to the store, still cannot silence a
 * category that names a breach or a trust boundary.
 */
export function matchingSuppression(
  suppressions: readonly Suppression[],
  candidate: Pick<Candidate, 'category' | 'lane' | 'blockerClass' | 'path'>,
): Suppression | null {
  if (suppressions.length === 0 || isSuppressionExempt(candidate.category)) return null;
  const ruleId = ruleIdFor(candidate.category, candidate.lane, candidate.blockerClass);
  if (ruleId === null) return null;
  // The citation checks accept a path spelled `./src/a.ts`, so the glob must
  // see the same path they do, or that spelling would walk past a scope.
  const path = posix.normalize(candidate.path.split('\\').join('/')).replace(/^\.\//, '');
  return (
    suppressions.find(
      (suppression) =>
        suppression.ruleId === ruleId &&
        !isSuppressionExempt(categoryOfRuleId(suppression.ruleId)) &&
        (suppression.glob === null || governsAny([suppression.glob], [path])),
    ) ?? null
  );
}

export { ESCALATION_CONFIDENCE, verifierConfidence };

const INTERROGATIVE_SENTENCE = /^(?:is|are|does|do|did|should|could|can|was|were|why|what|how|whether)\b/i;

/**
 * Whether a claim asks rather than asserts: it ends with a question mark, or
 * contains a sentence that opens with an interrogative word and ends with one.
 */
export function isInterrogativeClaim(claim: string): boolean {
  const text = claim.trim();
  if (text.endsWith('?')) return true;
  return text
    .split(/(?<=[.?!])\s+/u)
    .some((sentence) => sentence.trim().endsWith('?') && INTERROGATIVE_SENTENCE.test(sentence.trim()));
}

/**
 * Bounds a derived severity by what the verifier actually established.
 *
 * `deriveSeverity` is a pure function of category and reach, and reach measures
 * how widely the touched file's symbols are referenced, not whether this defect
 * propagates. Left alone it raised analyst-minor findings to important on
 * popularity alone, and let a claim ending "Is that intended?" block. This
 * stage sits after it, in the scorer, so that table stays exactly as pinned.
 *
 * A boundary finding whose verifier found no exposure is held at the requested
 * tier. Security, authorization and authentication otherwise keep their
 * inherent tier. `trust_boundary` may also describe a non-security control
 * boundary, so it follows the ordinary traced-impact rule. An interrogative
 * claim never exceeds minor. Anything else is reported above the requested
 * tier only when the verifier traced the impact and was at least
 * ESCALATION_CONFIDENCE sure.
 * Downward derivation is untouched.
 */
export function boundSeverityByEvidence(
  derived: DerivedSeverity,
  candidate: Candidate,
  verification?: Verification | undefined,
): DerivedSeverity {
  if (BOUNDARY_CATEGORIES.has(candidate.category) && verification?.impactClass === 'no-exposure') {
    // The tier tables give a boundary category its tier at every reach, so an
    // authorization gap the server still enforces blocked as a breach would.
    // Only the verifier's explicit word that nothing is exposed lowers it;
    // `impactTraced` plays no part, since tracing that nothing leaks is still
    // a trace.
    if (candidate.severity === 'question') return derived;
    const asked = TIER_ORDER.indexOf(candidate.severity as (typeof TIER_ORDER)[number]);
    const got = TIER_ORDER.indexOf(derived.severity as (typeof TIER_ORDER)[number]);
    if (asked === -1 || got === -1 || asked >= got) return derived;
    return {
      ...derived,
      severity: TIER_ORDER[asked] as DerivedSeverity['severity'],
      reason: `${derived.reason}, held at ${candidate.severity} because the verifier found no exposure`,
    };
  }
  // A breach is blocking by itself only once it is established: a claim the
  // verifier rejected stays at the tier the analyst asked for (#432).
  if (FIXED_BOUNDARY_CATEGORIES.has(candidate.category) && verification?.verified === false) {
    const asked = TIER_ORDER.indexOf(candidate.severity as (typeof TIER_ORDER)[number]);
    const got = TIER_ORDER.indexOf(derived.severity as (typeof TIER_ORDER)[number]);
    if (asked === -1 || got === -1 || asked >= got) return derived;
    return {
      ...derived,
      severity: TIER_ORDER[asked] as DerivedSeverity['severity'],
      reason: `${derived.reason}, held at ${candidate.severity} because the verifier did not verify the claim`,
    };
  }
  // The verifier established the claim and judged the requested tier right, so
  // the analyst's tier stands over the table's (#588).
  if (
    FIXED_BOUNDARY_CATEGORIES.has(candidate.category) &&
    verification?.verified === true &&
    verification.severityFit === 'right'
  ) {
    const asked = TIER_ORDER.indexOf(candidate.severity as (typeof TIER_ORDER)[number]);
    const got = TIER_ORDER.indexOf(derived.severity as (typeof TIER_ORDER)[number]);
    if (asked === -1 || got === -1 || asked >= got) return derived;
    return {
      ...derived,
      severity: TIER_ORDER[asked] as DerivedSeverity['severity'],
      reason: `${derived.reason}, held at ${candidate.severity} because the verifier judged the requested severity right (severity_fit: right)`,
    };
  }
  if (FIXED_BOUNDARY_CATEGORIES.has(candidate.category)) {
    return raisedBecause(
      derived,
      candidate.severity,
      `${candidate.category} names a breach by itself, so its tier does not depend on the request or a trace`,
    );
  }
  // A question request is already the weakest assertion there is.
  if (candidate.severity === 'question' || derived.severity === 'question') return derived;

  let result = derived;
  if (
    (result.severity === 'important' || result.severity === 'blocking') &&
    isInterrogativeClaim(candidate.claim)
  ) {
    result = {
      ...result,
      severity: 'minor',
      reason: `${result.reason}, capped at minor because the claim is framed as a question`,
    };
  }

  const asked = TIER_ORDER.indexOf(candidate.severity as (typeof TIER_ORDER)[number]);
  const got = TIER_ORDER.indexOf(result.severity as (typeof TIER_ORDER)[number]);
  if (asked === -1 || got === -1 || got <= asked) return result;

  const confidence = verifierConfidence(verification?.technicalConfidence, verification?.evidenceQuality);
  // Without this, a tier the second pass lowered came straight back: the
  // trace it disputed still cleared the bar below.
  if (candidate.impactDisputed === true) {
    return {
      ...result,
      severity: TIER_ORDER[asked] as DerivedSeverity['severity'],
      reason:
        `${result.reason}, held at ${candidate.severity} because the second pass disputed the traced ` +
        'impact and no tie-break upheld it',
    };
  }
  if (verification?.impactTraced === true && confidence !== null && confidence >= ESCALATION_CONFIDENCE) {
    return raisedBecause(
      result,
      candidate.severity,
      `the verifier traced impact beyond the changed code (impact_traced: true) at confidence ` +
        `${confidence.toFixed(2)}, at least ${ESCALATION_CONFIDENCE}`,
    );
  }
  // The reason names the condition that held the tier: a trace under the bar
  // is not a missing trace, and saying so sent the owner looking for one (#384).
  const tracedBelowBar = verification?.impactTraced === true;
  return {
    ...result,
    severity: TIER_ORDER[asked] as DerivedSeverity['severity'],
    reason: tracedBelowBar
      ? `${result.reason}, held at ${candidate.severity} because the verifier traced the impact at confidence ` +
        `${confidence === null ? 'unknown' : confidence.toFixed(2)}, and escalation needs at least ${ESCALATION_CONFIDENCE}`
      : `${result.reason}, held at ${candidate.severity} because escalation needs the verifier ` +
        'to trace impact beyond the changed code',
  };
}

/**
 * Names the rule that kept a tier above the analyst's request. Without it an
 * escalation read like any other derivation and had to be reverse-engineered.
 */
function raisedBecause(result: DerivedSeverity, requested: string, why: string): DerivedSeverity {
  const asked = TIER_ORDER.indexOf(requested as (typeof TIER_ORDER)[number]);
  const got = TIER_ORDER.indexOf(result.severity as (typeof TIER_ORDER)[number]);
  if (asked === -1 || got === -1 || got <= asked) return result;
  return { ...result, reason: `${result.reason}, raised above the requested ${requested} because ${why}` };
}

/**
 * A lane's severity rule, applied to the tier scoring already derived and
 * bounded (docs/adr/0023). `cap` only lowers it. `escalate` raises it only on
 * the verifier's `blocker_confirmed` and only past the bar
 * `boundSeverityByEvidence` sets for any escalation, so a lane never raises a
 * tier further than docs/adr/0011 allows. A question is not a tier.
 */
export function applyLaneSeverity(
  derived: DerivedSeverity,
  candidate: Candidate,
  lane: Lane | undefined,
  verification?: Verification | undefined,
): DerivedSeverity {
  const { cap, escalate } = lane?.severity ?? {};
  if (lane === undefined || derived.severity === 'question') return derived;
  const rank = (tier: string): number => TIER_ORDER.indexOf(tier as (typeof TIER_ORDER)[number]);
  let result = derived;
  if (cap !== undefined && rank(result.severity) > rank(cap)) {
    result = { ...result, severity: cap, reason: `${result.reason}, capped at ${cap} by lane ${lane.name}` };
  }
  if (escalate === undefined || verification?.blockerConfirmed !== true || rank(result.severity) >= rank(escalate.to)) {
    return result;
  }
  const confidence = verifierConfidence(verification.technicalConfidence, verification.evidenceQuality);
  const held = (why: string): DerivedSeverity => ({ ...result, reason: `${result.reason}; blocker confirmed but ${why}` });
  if (verification.impactTraced !== true) return held('impact not traced');
  if (confidence === null || confidence < ESCALATION_CONFIDENCE) {
    return held(`verifier confidence ${confidence === null ? 'is unknown' : confidence.toFixed(2)}, under ${ESCALATION_CONFIDENCE}`);
  }
  if (candidate.impactDisputed === true) return held('the second pass disputed the traced impact');
  if (isInterrogativeClaim(candidate.claim)) return held('the claim is framed as a question');
  return {
    ...result,
    severity: escalate.to,
    reason:
      `${result.reason}, raised to ${escalate.to} by lane ${lane.name} because the verifier confirmed ` +
      `the blocker and traced its impact at confidence ${confidence.toFixed(2)}`,
  };
}

const materialityHold = (reason: string): string => (reason === '' ? NOT_MATERIAL_PREFIX : `${NOT_MATERIAL_PREFIX} ${reason}`);

/**
 * The verifier's materiality verdict, applied to the tier scoring already
 * derived, bounded and laned (#479). Materiality is separate from truth: it
 * never changes confidence, and a claim the verifier rejected is left to that
 * rejection. A minor or nit the verifier judged not material is held (the
 * returned `hold`), except in a category no suppression may reach, which is
 * never held for materiality. Anything else the verdict touches - an
 * important or blocking judged not material or too high, an exempt minor -
 * is lowered exactly one tier, with the reason saying why. A nit has no
 * lower tier, so it is reported as it was. Missing fields mean material.
 */
function applyMaterialityVerdict(
  derived: DerivedSeverity,
  candidate: Candidate,
  verification?: Verification | undefined,
): { severity: DerivedSeverity; hold: string | null } {
  const unchanged = { severity: derived, hold: null };
  // Materiality is judged after truth, so only an explicit `verified: true` carries it.
  if (verification?.verified !== true) return unchanged;
  const notMaterial = verification.material === false;
  const tooHigh = verification.severityFit === 'too_high';
  if (!notMaterial && !tooHigh) return unchanged;
  // A question has no tier to lower, so only the hold applies to it (#582).
  if (derived.severity === 'question') {
    const why = verification.materialReason?.replace(/\s+/g, ' ').replaceAll(' Also: ', ' also: ').trim() ?? '';
    return notMaterial && !isSuppressionExempt(candidate.category) ? { severity: derived, hold: materialityHold(why) } : unchanged;
  }
  const at = TIER_ORDER.indexOf(derived.severity as (typeof TIER_ORDER)[number]);
  if (at === -1) return unchanged;
  // Verifier text must not read as the " Also: " join of a compound reason, or gateOf drops the hold.
  const reason = verification.materialReason?.replace(/\s+/g, ' ').replaceAll(' Also: ', ' also: ').trim() ?? '';
  if (notMaterial && at <= TIER_ORDER.indexOf('minor') && !isSuppressionExempt(candidate.category)) {
    return { severity: derived, hold: materialityHold(reason) };
  }
  // too_high alone lowers only important or blocking; a nit has no lower tier.
  if (at === 0 || (!notMaterial && at <= TIER_ORDER.indexOf('minor'))) {
    // Another rule (the reach cap) may already have landed on this tier; the reason still says the verifier agreed (#581).
    return tooHigh && TIER_ORDER.indexOf(candidate.severity as (typeof TIER_ORDER)[number]) > at
      ? { severity: { ...derived, reason: `${derived.reason}; the verifier also judged the severity too high (severity_fit: too_high)` }, hold: null }
      : unchanged;
  }
  const lowered = TIER_ORDER[at - 1] as DerivedSeverity['severity'];
  const why = [
    ...(notMaterial ? [`the verifier judged this not material${reason === '' ? '' : `: ${reason}`}`] : []),
    ...(tooHigh
      ? [`the verifier judged the severity too high (severity_fit: too_high)${!notMaterial && reason !== '' ? `: ${reason}` : ''}`]
      : []),
  ];
  return {
    severity: {
      ...derived,
      severity: lowered,
      reason: `${derived.reason}, lowered from ${derived.severity} to ${lowered} because ${why.join(' and ')}`,
    },
    hold: null,
  };
}

/**
 * The ceiling for a claim nobody could check.
 *
 * Below every default gate, so such a candidate is rejected rather than merely
 * discounted. A reviewer that states it cannot verify something and ships the
 * claim anyway is the failure that produces a retracted comment.
 */
export const UNVERIFIABLE_CONFIDENCE = 0.6;

/**
 * How the owner posts an untraced documentation stale consumer the analyst
 * graded above nit (#166): lower it to nit, where the documentation exception
 * applies. `<id>` is replaced with the candidate id.
 */
export const DOCUMENT_NIT_HINT = 'lower it with `--severity <id>=nit` to post it as a nit';

/** The rejection the unverifiable cap gives, so a caller can tell it from the others. */
export const UNVERIFIABLE_REJECTION =
  'the claim could not be verified, so it cannot ship whatever it scores; `unverifiableBecause` names the trigger';

/**
 * An admission, in the candidate's own evidence, that the claim could not be
 * checked. Observed verbatim as "No local key catalogue exists in the repo, so
 * the keys' existence cannot be verified here", filed at confidence 0.8.
 */
const ADMITS_UNVERIFIABLE = [
  /\b(?:cannot|can not|could not|couldn't|unable to)\s+(?:be\s+)?(?:verif|confirm|check|establish|determin)/i,
  /\bnot\s+verifiable\b/i,
  /\bwithout\s+access\s+to\b/i,
  /\bno\s+way\s+to\s+(?:verify|confirm|check)\b/i,
];

function admitsUnverifiable(candidate: Candidate): boolean {
  return candidate.evidence.some((item) => ADMITS_UNVERIFIABLE.some((pattern) => pattern.test(item)));
}

export interface FixRendering {
  suggested: string | null;
  /** The analyst's own confidence in its repair. Audit only; never gates. */
  analystConfidence: number | null;
  verdict: FixVerdict | null;
  confidence: number | null;
  direction: string | null;
  render: 'fix' | 'direction' | 'none';
  reason: string;
  /**
   * Why a proposed repair is not stated, in the CLI's own words. `reason`
   * prefers the verifier's sentence about the fix, which does not say that the
   * threshold is what held it (#379). Absent when the fix is rendered.
   */
  withheld?: string;
}

/**
 * The rule that held a candidate, as data (#485, docs/adr/0041). Every branch
 * of `scoreCandidate` and every later stage that holds or rewrites a hold
 * writes exactly one of these next to its `rejectedBecause` sentence, so a
 * consumer reads the code instead of parsing the prose. `HOLD_GATES` lists them
 * all, and a test fails when a code has no branch that writes it.
 */
export const HOLD_GATES = [
  'not-computable',
  'already-said',
  'question-premises-false',
  'question-unverified',
  'question-gap',
  'owner-precedent-question',
  'unverifiable',
  'verified-false',
  'confidence-floor',
  'owner-precedent',
  'materiality',
  'score',
  'stale-consumer',
  'question-cap',
  'policy',
  'uncorrectable-correction',
  'absence',
  'echo',
  'anchor',
  'citation',
  'repeat',
  'challenge-partly',
  'challenge-refuted',
] as const;
export type HoldGate = (typeof HOLD_GATES)[number];

export interface ScoreBreakdown {
  candidateId: string;
  /** The lane the candidate came from, `diff` when it named none (docs/adr/0023). */
  lane: string;
  /**
   * Location, carried so a breakdown can be matched back to the finding it
   * produced. A candidate id is meaningless to anything downstream: the
   * editor may drop candidates it cannot state within the word limit, so
   * position is not a reliable link either.
   */
  path: string;
  line: number;
  /** The confidence actually gated on, after supersession and any cap. */
  technicalConfidence: number;
  /** What the analyst claimed about its own output. */
  analystConfidence: number;
  /** What the verifier concluded, when it ran. */
  verifiedConfidence: number | null;
  /** Why the effective confidence differs from the analyst's, when it does. */
  confidenceSource: 'analyst' | 'verifier' | 'unverifiable-cap';
  /** Which input applied the unverifiable cap, when `confidenceSource` is `unverifiable-cap`. */
  unverifiableBecause: string | null;
  /**
   * The confidence floor this candidate was held to, by source, tier and
   * category (#343). For a question it is `QUESTION_GAP_FLOOR`, which applies
   * only once the verifier has rejected it.
   */
  confidenceFloor: number;
  /** The tier this is reported at, derived rather than requested. */
  severity: DerivedSeverity;
  ownerAlignment: number;
  repositoryAlignment: number;
  evidenceQuality: number;
  novelty: number;
  finalScore: number;
  /** The separately verified repair the editor may state, if any. */
  fix: FixRendering;
  /**
   * What the score would be with anchor-less precedents excluded from
   * alignment. Reported so the switch can be made on measurement rather than
   * arithmetic - see `anchoredAlignmentFrom`.
   */
  anchored: {
    ownerAlignment: number;
    repositoryAlignment: number;
    finalScore: number;
    /** True when the change would flip this candidate's eligibility. */
    wouldChangeEligibility: boolean;
  };
  eligible: boolean;
  /** Why it was rejected, when it was. For people; read `gate` rather than parsing it. */
  rejectedBecause: string | null;
  /**
   * The rule that held it, null when eligible. A stage that appends to an
   * earlier reason (`Also:`) or leads over it records its own code, so a
   * compound hold is never read as one gate alone. Absent on a breakdown stored
   * before #485, which `gateOf` still reads from the prose.
   */
  gate?: HoldGate | null;
  /** The verifier's `verified`, copied; null when it gave no verdict or none ran. */
  verified?: boolean | null;
  /** The verifier's `premises_verified`, copied; null likewise. */
  premisesVerified?: boolean | null;
  /** Only present as `false`: the verifier judged a verified claim not material, whichever gate held it (#582). */
  material?: false;
  /**
   * Set by `score --promote`: the owner posted it past the gate that held it.
   * `unverifiable` needs `--allow-unverifiable` and carries the owner's note.
   * `policy` is a finding an approved suppression held; `ruleId` names the rule
   * (docs/adr/0032).
   */
  ownerPromotion?: {
    gate: 'score' | 'confidence' | 'unverifiable' | 'policy' | 'materiality' | 'owner-precedent' | 'repeat';
    heldBecause: string;
    ownerNote?: string;
    ruleId?: string;
  };
  /** Set by `score --as-question`: the owner posted this verified minor or nit as a question (#361). */
  ownerQuestion?: boolean;
  /** The tier it had before `--as-question`, which `verdict.min_posted_tier` still ranks it by. */
  ownerQuestionFrom?: 'minor' | 'nit';
  /**
   * The precedent that already states this finding at this location, when one
   * exists. Reported so `explain` can name what the corpus already said.
   */
  duplicateOfPrecedent: string | null;
  precedentIds: string[];
  /** Only on a stale-consumer finding, so publishing can keep it out of inline comments. */
  anchor?: typeof STALE_CONSUMER | undefined;
  causedBy?: { path: string; line: number } | null | undefined;
}

export interface Thresholds {
  /**
   * The low floor on a confidence the verifier established, at blocking or
   * important (#479). Measured above verification, the number does not
   * separate true from false finely enough to gate on at 0.8, so it is a
   * floor, not a truth gate; materiality is the verdict that does that work.
   */
  technicalConfidence: number;
  /**
   * The same floor at minor or nit (#343, #479), and never above
   * `technicalConfidence`. The tiered key stays: an owner may still set both
   * keys and recover a stricter main floor with a lower minor one.
   */
  minorConfidence: number;
  /**
   * Applied when only the analyst's self-report exists.
   *
   * A separate number because it is a different measurement. The verifier
   * checked the claim against the repository; the analyst is reporting how it
   * feels about its own output, and that has now been measured against ground
   * truth. Over eleven candidates verified or refuted by hand against the code:
   *
   *   0.85 true · 0.80 FALSE · 0.80 plausible · 0.75 true
   *   0.75 plausible · 0.70 true · 0.70 true
   *
   * The self-report does not separate true from false anywhere in that band:
   * the two most thoroughly verified findings sat at 0.70 and the only false
   * one at 0.80. Held at 0.8 it discarded a real behavioural defect, a test
   * that does not test what it claims, and the finding that drove an actual
   * changes-requested review, while shipping the false one. It is also unstable
   * at the boundary: the same finding on an identical diff scored 0.75 and then
   * 0.80, which decided whether it reached the author at all.
   *
   * 0.7 is where the labelled data puts it. Below that the signal does carry:
   * candidates at 0.50 and 0.65 were weak or wrong in earlier rounds. Above it
   * the number is noise, and a gate on noise is a coin toss with a threshold.
   */
  analystOnlyConfidence: number;
  finalScore: number;
}

/**
 * The final-score gate, and why it moved.
 *
 * 0.78 was calibrated when `evidenceQuality` scored 1.000 for every candidate,
 * because its specificity test accepted "longer than 40 characters". That term
 * carries 0.15 of the score, so every candidate was handed 0.15 unconditionally
 * and the threshold was really 0.63 plus a constant.
 *
 * Once the term began to discriminate, spanning 0.40 to 1.00 on a real run, the
 * whole distribution moved down beneath a gate that had not moved with it: two
 * of twelve verified findings cleared it where eight of ten had before, and the
 * threshold sat above the distribution rather than through it.
 *
 * 0.74 was arithmetic about that change. 0.68 is measured. Across five pull
 * request runs every candidate the verifier judged false was already rejected
 * on confidence, so nothing reaching the score gate is still in question:
 *
 *   verifier said false   0.4685  0.5886  0.6313
 *   verifier said true    0.6884  0.6911  0.7389  0.7587  0.7723
 *
 * The classes separate cleanly between 0.6313 and 0.6884 with nothing in
 * between, and 0.74 sat inside the confirmed-true group, deleting three of
 * five true findings. 0.68 sits just under the lowest confirmed score.
 *
 * The gate is kept because its job is preference, not truth: alignment,
 * novelty and evidence quality say whether the owner would want this said,
 * which the confidence gate does not measure. It should not be re-litigating
 * whether the finding is real, which the verifier decided on better evidence.
 *
 * Since #479 that argument is applied where the verifier has actually
 * decided: a non-question claim it verified, gated on its own confidence,
 * is no longer held to this number at all - only to owner precedent against
 * it, as a question already was. The score is still computed and reported.
 * The numeric gate remains for a candidate with no such verdict, the
 * analyst-only candidate above all.
 */
/** Below this, a question the verifier rejected is more likely moot than not (#219). */
export const QUESTION_GAP_FLOOR = 0.5;

/**
 * The floor a suppression-exempt category keeps at every tier (#479), however
 * low the configured main floor is; a configured main above it still wins.
 */
export const EXEMPT_CONFIDENCE_FLOOR = 0.8;

/**
 * The fix confidence a verified suggested fix must reach to render. Its own
 * constant since #479: it read `thresholds.technicalConfidence`, so lowering
 * that floor would have loosened what repair text may be stated as verified.
 */
export const FIX_CONFIDENCE_THRESHOLD = 0.8;

export const DEFAULT_THRESHOLDS: Thresholds = {
  technicalConfidence: 0.7,
  minorConfidence: 0.7,
  analystOnlyConfidence: 0.7,
  finalScore: 0.68,
};

/**
 * How many questions one review may ask.
 *
 * A question costs the reader an answer rather than a fix, and several at once
 * turn a review into an interrogation. Two is a guess, recorded as one.
 */
export const MAX_QUESTIONS: number = 2;

/**
 * Keeps the best questions and rejects the rest, after all of them are scored.
 *
 * The cap used to be applied while scoring, against the questions already kept,
 * which made it first-come rather than merit-ranked: four questions at 0.30,
 * 0.45, 0.60 and 0.35 kept the first two and dropped the 0.60, and reversing
 * the input kept a different pair. A byte-identical diff could then produce a
 * different review depending only on the order the analyst emitted them, which
 * is the nondeterminism severity derivation exists to remove.
 *
 * Ties break on candidate id so the order is total, not merely sorted.
 *
 * It ranks the analyst's questions only. A question the owner posted with
 * `score --as-question` is the owner's decision, so the cap neither drops it,
 * which would hold it silently while `explain` says it was posted, nor counts it
 * against the analyst's (#361).
 */
export function applyQuestionCap(breakdowns: ScoreBreakdown[], limit: number = MAX_QUESTIONS): void {
  const questions = breakdowns.filter((b) => b.eligible && b.severity.severity === 'question' && b.ownerQuestion !== true);
  if (questions.length <= limit) return;

  const ranked = [...questions].sort(
    (a, b) => b.finalScore - a.finalScore || a.candidateId.localeCompare(b.candidateId),
  );

  for (const dropped of ranked.slice(limit)) {
    dropped.eligible = false;
    dropped.gate = 'question-cap';
    dropped.rejectedBecause =
      `this review already asks ${limit} better-evidenced question${limit === 1 ? '' : 's'}, ` +
      'and a review that ends in a list of questions has stopped being a review';
  }
}

/** A comment already on the pull request, from `diff/thread.ts`. */
export interface ThreadComment {
  path: string | null;
  line: number | null;
  author: string;
  body: string;
  /** Optional so a thread file written before the field existed still reads. */
  kind?: 'review-comment' | 'review-body' | 'conversation' | 'description';
  /** The code under an inline comment changed since it was written. */
  outdated?: boolean;
  /** The inline comment's thread is marked resolved on the pull request. */
  resolved?: boolean;
  /** Who resolved it, when GitHub said. */
  resolvedBy?: string;
  /** GitHub's id for an inline comment, and when it was written. */
  id?: number;
  createdAt?: string;
  /**
   * Set on a comment `citedLocations` made from a `path:line` a review body or
   * conversation comment cites: its path may be a suffix of the file's.
   */
  cited?: boolean;
}

/**
 * A `path:line` a reviewer wrote in prose, as `src/a.ts:105`, `a.ts:105` or
 * `a.ts:105-110`, with or without backticks. The path needs an extension, so
 * a time (`10:30`) or a ratio does not read as one.
 */
export const CITATION = /(?<![\w./-])`?((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z0-9]+):(\d+)(?:-\d+)?`?/g;

/**
 * The thread with each `path:line` a review body or conversation comment cites
 * added as an anchored comment of its own (#76).
 *
 * A reviewer who lists findings by location in a review body, with no inline
 * comment, made each point about a line as surely as an inline comment does,
 * but a body was only compared on wording, at the higher unanchored bar, so
 * a repeat of one of its points went through to verification. Each citation
 * becomes a comment at that line holding the text from the citation to the
 * next one, so the anchored checks apply to it. The original stays as it was.
 * The description is left alone, for the reason `alreadySaidOnThread` gives.
 */
export function citedLocations(thread: ThreadComment[]): ThreadComment[] {
  const out: ThreadComment[] = [];
  for (const comment of thread) {
    out.push(comment);
    if (comment.kind === 'description' || comment.path !== null) continue;
    const citations = [...comment.body.matchAll(CITATION)];
    citations.forEach((match, index) => {
      const end = citations[index + 1]?.index ?? comment.body.length;
      out.push({
        ...comment,
        path: (match[1] as string).replace(/^\.\//, ''),
        line: Number(match[2]),
        body: comment.body.slice(match.index, end),
        cited: true,
      });
    });
  }
  return out;
}

/** Whether a comment is on this file: its path, or for a citation the end of it. */
function onFile(comment: ThreadComment, path: string): boolean {
  if (comment.path === path) return true;
  return comment.cited === true && comment.path !== null && path.endsWith(`/${comment.path}`);
}

/**
 * Whether this point has already been made on this pull request.
 *
 * Distinct from `duplicatePrecedent`, which asks whether the *owner* has said
 * something like this before, across their history, and feeds taste. This asks
 * only whether the point is already on the page, by anyone - the author, a
 * human reviewer, or another bot.
 *
 * `--exclude-pull` keeps the pull request's own thread out of precedent, and
 * should: a review this tool posted coming back as evidence of the owner's
 * taste is circular. Deduplication is the opposite problem, and on the first
 * batch posted to real pull requests it removed 16 of 30 candidates - more than
 * every other stage combined - because those repositories already run an
 * automated reviewer.
 *
 * An unanchored comment is compared on wording alone, since a review body or a
 * conversation comment can make a point about a line without citing it.
 *
 * The description is never matched here. Wording alone cannot tell a finding
 * that restates the description from one that contradicts it - "X is unsafe
 * because Y" shares nearly every word with "X is safe because Y" - and the
 * field showed a verified finding dropped for exactly that. A description match
 * goes to the verifier instead, through `possiblyRepeatsDescription`.
 */
export function alreadySaidOnThread(
  candidate: Candidate,
  thread: ThreadComment[],
): ThreadComment | null {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);
  if (mine.size === 0) return null;

  for (const comment of thread) {
    if (comment.kind === 'description') continue;
    const anchored = comment.path !== null && comment.line !== null;
    if (anchored) {
      if (!onFile(comment, candidate.path)) {
        // Another file: only a comment that names this file and one of its
        // symbols is dropped, at the anchored bar (#488). One of the two alone
        // goes to the verifier.
        if (namesFile(comment.body, candidate.path) && namesSymbol(comment.body, candidate) && overlap(mine, significantWords(comment.body)) >= DUPLICATE_OVERLAP) {
          return comment;
        }
        continue;
      }
      if (Math.abs((comment.line as number) - candidate.line) > DUPLICATE_LINE_WINDOW) continue;
      if (overlap(mine, significantWords(comment.body)) >= DUPLICATE_OVERLAP) return comment;
      continue;
    }

    // Unanchored: the same point stated in a review body still counts, but the
    // bar is higher because there is no location agreeing with it.
    if (overlap(mine, significantWords(comment.body)) >= UNANCHORED_DUPLICATE_OVERLAP) return comment;
  }

  return null;
}

/** Lower overlap, wider window: a comment close enough to be worth a look. */
const POSSIBLE_REPEAT_OVERLAP = 0.25;
const POSSIBLE_REPEAT_LINE_WINDOW = 5;

/**
 * An anchored comment near this candidate that shares some of its wording but
 * not enough for `alreadySaidOnThread` to drop it. The candidate is kept and
 * the verifier is pointed at the comment, so it can reject a real repeat first.
 *
 * The best match is chosen, not the first: a comment `preferred` says is the
 * owner's own comes first, then the higher overlap, then the nearer line. With
 * two of the owner's comments in reach, linking the looser one let a candidate
 * restating the other verbatim pass as a follow-up.
 */
export function possiblySaidOnThread(
  candidate: Candidate,
  thread: ThreadComment[],
  preferred: (comment: ThreadComment) => boolean = () => false,
): ThreadComment | null {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);
  if (mine.size === 0) return null;

  let best: { comment: ThreadComment; rank: [number, number, number] } | null = null;
  for (const comment of thread) {
    if (comment.path === null || comment.line === null) continue;
    if (!onFile(comment, candidate.path)) continue;
    const distance = Math.abs(comment.line - candidate.line);
    if (distance > POSSIBLE_REPEAT_LINE_WINDOW) continue;
    const share = overlap(mine, significantWords(comment.body));
    if (share < POSSIBLE_REPEAT_OVERLAP) continue;
    const rank: [number, number, number] = [preferred(comment) ? 1 : 0, share, -distance];
    if (best === null || compareRank(rank, best.rank) > 0) best = { comment, rank };
  }

  return best?.comment ?? null;
}

function compareRank(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < a.length; i += 1) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The bar for a same-file comment at any distance. Only the file agrees, so the
 * wording carries what a nearby line no longer does: this is the overlap an
 * anchored repeat is dropped at, but here it only flags.
 */
export const SAME_FILE_REPEAT_OVERLAP = 0.4;

/**
 * An anchored comment anywhere in this candidate's file that makes much the
 * same claim, however far its line is from the candidate's, whoever wrote it.
 *
 * Line proximity missed two real repeats. The owner's comment sat at line
 * 1312, the author inserted a test above it, GitHub then reported it at 1436,
 * and the same coverage point came back on another line of the file. And
 * another reviewer's concern about one query, marked fixed, came back about a
 * different query 15 lines away. The candidate is kept; the verifier judges
 * whether it adds anything, or whether the earlier fix covered it.
 *
 * A comment anchored in another file counts when its body names this
 * candidate's file (#143): a concern about a generated type, first raised on
 * the file that consumes it, came back anchored on the generated file itself.
 * Only the name ties the two together, so this flags and never drops.
 *
 * `accept` narrows which comments count. A comment on this file beats one
 * that only names it, then the best overlap wins, then the nearest line.
 */
export function possiblyRaisedInFile(
  candidate: Candidate,
  thread: ThreadComment[],
  accept: (comment: ThreadComment) => boolean = () => true,
): ThreadComment | null {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);
  if (mine.size === 0) return null;

  let best: { comment: ThreadComment; rank: [number, number, number] } | null = null;
  for (const comment of thread) {
    if (comment.path === null || comment.line === null || !accept(comment)) continue;
    const here = onFile(comment, candidate.path);
    if (!here && !namesFile(comment.body, candidate.path)) continue;
    const share = overlap(mine, significantWords(comment.body));
    if (share < SAME_FILE_REPEAT_OVERLAP) continue;
    const distance = here ? Math.abs(comment.line - candidate.line) : Number.POSITIVE_INFINITY;
    const rank: [number, number, number] = [here ? 1 : 0, share, -distance];
    if (best === null || compareRank(rank, best.rank) > 0) best = { comment, rank };
  }

  return best?.comment ?? null;
}

/** Whether `body` names the file at `path`, in any case; a full path ends in the file name too. */
function namesFile(body: string, path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The name ends at a token end, whitespace, punctuation other than a dot, or
  // a `:line`; `Child.tsx.bak` is another file. A sentence-ending dot is fine.
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\w)`, 'i').test(body);
}

/** camelCase, PascalCase and snake_case names the candidate's prose uses, backticked or not. */
const SYMBOL = /(?<![\w$])(?:[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[A-Za-z][a-z0-9]*(?:_[A-Za-z0-9]+)+)(?![\w$])/g;

function candidateSymbols(candidate: Candidate): string[] {
  const text = `${candidate.claim} ${candidate.failureMode}`;
  return [...new Set([...text.matchAll(SYMBOL)].map((match) => match[0]).filter((symbol) => symbol.length > 3))];
}

/** Whether `body` names the candidate's file or one of its symbols (#488). */
export function namesCandidate(body: string, candidate: Candidate): boolean {
  return namesFile(body, candidate.path) || namesSymbol(body, candidate);
}

function namesSymbol(body: string, candidate: Candidate): boolean {
  return candidateSymbols(candidate).some((symbol) => {
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(body);
  });
}

/**
 * Every comment, anchored or not and on any file, that names the candidate's
 * file or symbol, best wording overlap first, for the verifier to read as a
 * possible root-cause repeat (#488). A review body or a conversation comment
 * can carry the point too. The description is left out, as it is everywhere
 * else.
 */
export function commentsNaming(candidate: Candidate, thread: ThreadComment[]): ThreadComment[] {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);
  return thread
    .filter((comment) => comment.kind !== 'description' && namesCandidate(comment.body, candidate))
    .map((comment, index) => ({ comment, index, share: overlap(mine, significantWords(comment.body)) }))
    .sort((a, b) => b.share - a.share || a.index - b.index)
    .map((entry) => entry.comment);
}

/** Words in a check's name that say nothing about which check it is. */
const GENERIC_CHECK_WORDS = new Set(['check', 'job', 'ci', 'status', 'workflow', 'run', 'build', 'test', 'tests']);

/**
 * A comment that already names this failing check (#488): every word of the
 * check's name, bar the generic ones, appears in it as a whole word, short
 * words such as "pr" included. One shared word such as "size" is not enough,
 * and "get under the PR size limit" is enough for "Check PR size". A heads-up
 * line the tool adds to a body is a point like a finding, so another reviewer
 * or a bot saying it first makes it a repeat. The tool's own earlier heads-up
 * lines and the description do not count.
 */
export function threadRaisesCheck(
  name: string,
  thread: ThreadComment[],
  isOwn: (comment: ThreadComment) => boolean = () => false,
): ThreadComment | null {
  const all = name.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const distinctive = all.filter((word) => !GENERIC_CHECK_WORDS.has(word));
  const mine = new Set(distinctive.length > 0 ? distinctive : all);
  if (mine.size === 0) return null;
  for (const comment of thread) {
    if (comment.kind === 'description') continue;
    // Only this tool's own heads-up lines are ignored; another author's count.
    const body = isOwn(comment)
      ? comment.body.split('\n').filter((line) => !/^\s*(?:>\s*)?Heads up:/.test(line)).join('\n')
      : comment.body;
    const words = new Set(body.toLowerCase().match(/[a-z0-9]+/g) ?? []);
    if ([...mine].every((word) => words.has(word))) return comment;
  }
  return null;
}

/** Roughly what a verifier needs to judge a repeat without the whole body. */
const DESCRIPTION_EXCERPT_CHARS = 400;

/**
 * The description, when it shares enough of this candidate's wording that it
 * would once have dropped it, with the part of it that does.
 *
 * The bar is the unanchored one `alreadySaidOnThread` used to apply to the
 * description, so the same candidates are caught; only what happens to them
 * changes. The verifier decides whether the finding repeats the description or
 * contradicts it, and it needs the overlapping sentences for that - the first
 * lines of a description are usually a summary that says neither.
 */
export function possiblyRepeatsDescription(
  candidate: Candidate,
  thread: ThreadComment[],
): { comment: ThreadComment; excerpt: string } | null {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);
  if (mine.size === 0) return null;

  for (const comment of thread) {
    if (comment.kind !== 'description') continue;
    if (overlap(mine, significantWords(comment.body)) < UNANCHORED_DUPLICATE_OVERLAP) continue;
    return { comment, excerpt: overlappingExcerpt(mine, comment.body) };
  }

  return null;
}

/**
 * The sentences of `body` that share the most words with `mine`, in their
 * original order and within the excerpt budget.
 */
function overlappingExcerpt(mine: Set<string>, body: string): string {
  const sentences = body
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const ranked = sentences
    .map((text, index) => ({ text, index, shared: [...significantWords(text)].filter((word) => mine.has(word)).length }))
    .filter((sentence) => sentence.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.index - b.index);

  const [best, ...rest] = ranked;
  if (best === undefined) return clip(body.trim());

  // The best sentence always goes in, clipped if it alone is too long; the
  // rest are added best first while they fit.
  const chosen = [best];
  let length = Math.min(best.text.length, DESCRIPTION_EXCERPT_CHARS);
  for (const sentence of rest) {
    if (length + 1 + sentence.text.length > DESCRIPTION_EXCERPT_CHARS) continue;
    chosen.push(sentence);
    length += 1 + sentence.text.length;
  }

  if (chosen.length === 1) return clip(best.text);
  return chosen
    .sort((a, b) => a.index - b.index)
    .map((sentence) => sentence.text)
    .join(' ');
}

function clip(text: string): string {
  return text.length <= DESCRIPTION_EXCERPT_CHARS ? text : `${text.slice(0, DESCRIPTION_EXCERPT_CHARS - 1)}…`;
}

export class MalformedCandidate extends Error {}

/** A concrete replacement for the added lines `start_line` to `end_line`, in the schema's spelling. */
export interface SuggestedPatch {
  start_line: number;
  end_line: number;
  original: string;
  replacement: string;
}

/** The most lines a suggestion block may replace; a longer repair stays prose. */
const MAX_PATCH_LINES = 5;

/**
 * The longest `original` or `replacement`: the bound `score` puts on any text
 * it hands on. A patch travels outside that bound, because code cut short with
 * `...` would render broken, so the bound is enforced here instead.
 */
const MAX_PATCH_TEXT = 600;

/**
 * Why `value` is not a suggested patch, or null when it is one. The range is
 * not compared with any anchor here: a recorded finding keeps its patch after
 * a re-anchor, so posting can say why the block was withheld.
 */
export function suggestedPatchProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'must be an object with start_line, end_line, original and replacement';
  }
  const patch = value as Record<string, unknown>;
  const start = patch['start_line'];
  const end = patch['end_line'];
  if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 1 || (start as number) > (end as number)) {
    return 'start_line and end_line must be whole numbers with 1 <= start_line <= end_line';
  }
  if ((end as number) - (start as number) > MAX_PATCH_LINES - 1) return `covers more than ${MAX_PATCH_LINES} lines`;
  for (const key of ['original', 'replacement'] as const) {
    const text = patch[key];
    if (typeof text !== 'string') return `${key} must be a string`;
    if (text.length > MAX_PATCH_TEXT) return `${key} is longer than ${MAX_PATCH_TEXT} characters`;
    // Indented up to three spaces, three backticks still close a fence, so
    // any leading blanks are refused with them.
    if (/^[ \t]*```/m.test(text)) return `${key} has a line starting with three backticks, which would close the suggestion block`;
  }
  return null;
}

/** The patch with only its four fields, or null when it is not one. */
export function suggestedPatchOf(value: unknown): SuggestedPatch | null {
  if (suggestedPatchProblem(value) !== null) return null;
  const { start_line, end_line, original, replacement } = value as SuggestedPatch;
  return { start_line, end_line, original, replacement };
}

/** Field names from shapes agents have returned instead of the schema. */
const FOREIGN_KEYS = ['title', 'location', 'suggested_direction', 'suggestion', 'description', 'summary'];

/**
 * Normalises a candidate from either casing.
 *
 * The schema and the internal type disagreed on naming, so every field read as
 * undefined. That did not produce an obvious failure: `undefined` arithmetic
 * yields NaN, and every comparison against NaN is false - so both thresholds
 * passed and every candidate was declared eligible with a null score. The gate
 * was not wrong, it was inert.
 *
 * Hence the explicit finiteness check below rather than trusting a comparison
 * to catch it.
 */
export function normaliseCandidate(raw: RawCandidate, index: number): Candidate {
  const candidateId = raw.candidate_id ?? raw.candidateId ?? `cand_${String(index + 1).padStart(3, '0')}`;
  const confidence = raw.technical_confidence ?? raw.technicalConfidence;
  // `null` is not an omitted optional value. Keep it long enough to reject it
  // with every other malformed value rather than silently treating it as none.
  const suggestedFix = raw.suggested_fix !== undefined ? raw.suggested_fix : raw.suggestedFix;
  const fixConfidence = raw.fix_confidence !== undefined ? raw.fix_confidence : raw.fixConfidence;
  // Every problem of this candidate, so one relaunch can fix them all (#452).
  const problems: string[] = [];

  if (typeof raw.path !== 'string' || raw.path.length === 0) {
    // Named explicitly, because an agent that returns a different shape
    // altogether fails here first and "missing path" is a misleading summary
    // of "this is not a candidate". One run emitted title, location and
    // suggested_direction, and the whole pull request produced nothing.
    const foreign = FOREIGN_KEYS.filter((key) => key in raw);
    problems.push(
      foreign.length > 0
        ? `${candidateId}: has ${foreign.join(', ')} but no path. This is not the candidate schema. ` +
          'Expected candidate_id, path, line, category, severity, claim, failure_mode, evidence, ' +
          'technical_confidence, per schemas/candidate.schema.json.'
        : `${candidateId}: missing path`,
    );
  }
  if (!Number.isFinite(raw.line)) {
    problems.push(`${candidateId}: missing or non-numeric line`);
  }
  if (!Number.isFinite(confidence)) {
    problems.push(
      `${candidateId}: missing or non-numeric technical_confidence - a score cannot be computed, ` +
        'and a candidate that cannot be scored must not be treated as eligible',
    );
  }
  if (suggestedFix !== undefined && typeof suggestedFix !== 'string') {
    problems.push(`${candidateId}: suggested_fix must be a string when supplied`);
  }
  const rawPatch = raw.suggested_patch !== undefined ? raw.suggested_patch : raw.suggestedPatch;
  if (rawPatch !== undefined) {
    const problem = suggestedPatchProblem(rawPatch);
    if (problem !== null) problems.push(`${candidateId}: suggested_patch ${problem}`);
    // The block replaces start_line..line, so the comment stays on the anchor.
    else if ((rawPatch as SuggestedPatch).end_line !== raw.line) {
      problems.push(`${candidateId}: suggested_patch end_line must be the candidate's line, ${raw.line}`);
    }
  }
  if (
    fixConfidence !== undefined &&
    (!Number.isFinite(fixConfidence) || fixConfidence < 0 || fixConfidence > 1)
  ) {
    problems.push(`${candidateId}: fix_confidence must be a finite number from 0 to 1 when supplied`);
  }
  if (raw.anchor !== undefined && raw.anchor !== STALE_CONSUMER) {
    problems.push(`${candidateId}: anchor must be "${STALE_CONSUMER}" when supplied`);
  }
  // A missing cause is not a shape error: the anchor check names it, with the
  // rest of what the analyst has to fix. A cause in the wrong shape is.
  const rawCause = raw.caused_by !== undefined ? raw.caused_by : raw.causedBy;
  let causedBy: { path: string; line: number } | null = null;
  if (raw.anchor === STALE_CONSUMER && rawCause !== undefined && rawCause !== null) {
    if (
      typeof rawCause !== 'object' ||
      typeof rawCause.path !== 'string' ||
      rawCause.path.length === 0 ||
      !Number.isInteger(rawCause.line) ||
      (rawCause.line as number) < 1
    ) {
      problems.push(`${candidateId}: caused_by must be {"path": string, "line": positive integer}`);
    } else {
      causedBy = { path: rawCause.path, line: rawCause.line as number };
    }
  }
  const ownComment = ownCommentOf(raw.possibleRepeatOf);
  const threadComment = threadCommentOf(raw.possibleRepeatOf);
  const impactDisputed = raw.impact_disputed !== undefined ? raw.impact_disputed : raw.impactDisputed;
  if (impactDisputed !== undefined && typeof impactDisputed !== 'boolean') {
    problems.push(`${candidateId}: impact_disputed must be true or false when supplied`);
  }
  const intentRef = raw.intent_ref !== undefined ? raw.intent_ref : raw.intentRef;
  if (intentRef !== undefined && (typeof intentRef !== 'string' || !/^int_[0-9]{3,}$/.test(intentRef))) {
    problems.push(`${candidateId}: intent_ref must match int_NNN when supplied`);
  }
  if (raw.lane !== undefined && (typeof raw.lane !== 'string' || raw.lane.length === 0)) {
    problems.push(`${candidateId}: lane must be a lane name when supplied`);
  }
  const blockerClass = raw.blocker_class !== undefined ? raw.blocker_class : raw.blockerClass;
  if (blockerClass !== undefined && blockerClass !== null && typeof blockerClass !== 'string') {
    problems.push(`${candidateId}: blocker_class must be a string or null when supplied`);
  }
  if (raw.lens_id !== undefined && (typeof raw.lens_id !== 'string' || !LENS_ID.test(raw.lens_id))) {
    problems.push(`${candidateId}: lens_id must be a lens id when supplied`);
  }
  if (raw.severity !== undefined && !(SEVERITIES as readonly string[]).includes(raw.severity as string)) {
    problems.push(`${candidateId}: severity must be one of ${SEVERITIES.join(', ')}, not ${JSON.stringify(raw.severity)}`);
  }
  if (problems.length > 0) throw new MalformedCandidate(problems.join('\n'));
  const sourceId = raw.source === 'baseline' ? (raw.baseline_comment as { id?: unknown } | null | undefined)?.id : undefined;
  const baselineCommentId = Number.isSafeInteger(sourceId) ? (sourceId as number) : undefined;

  return {
    candidateId,
    path: raw.path as string,
    line: raw.line as number,
    // Deliberately not defaulted. `correctness` used to stand in for a missing
    // category, which gave an unlabelled finding a real tier and recorded
    // nothing about the substitution.
    category: raw.category ?? '',
    severity: (raw.severity ?? 'minor') as Candidate['severity'],
    claim: raw.claim ?? '',
    failureMode: raw.failure_mode ?? raw.failureMode ?? '',
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
    suggestedFix: suggestedFix ?? null,
    ...(rawPatch === undefined ? {} : { suggestedPatch: suggestedPatchOf(rawPatch)! }),
    fixConfidence: fixConfidence ?? null,
    technicalConfidence: confidence as number,
    // Spread only when declared, so an ordinary candidate keeps its shape.
    ...(raw.anchor === STALE_CONSUMER ? { anchor: STALE_CONSUMER, causedBy } : {}),
    ...(impactDisputed === true ? { impactDisputed: true as const } : {}),
    ...(intentRef === undefined ? {} : { intentRef: intentRef as string }),
    ...(ownComment === null ? {} : { ownComment }),
    ...(threadComment === null ? {} : { threadComment }),
    ...(raw.lane === undefined ? {} : { lane: raw.lane as string }),
    ...(blockerClass === undefined ? {} : { blockerClass: blockerClass as string | null }),
    ...(raw.lens_id === undefined ? {} : { lensId: raw.lens_id as string }),
    ...(baselineCommentId === undefined ? {} : { baselineCommentId }),
  };
}

/**
 * The owner's comment a candidate was linked to, or null. Any other kind of
 * `possibleRepeatOf`, or one in another shape, is not an error: it only means
 * there is no own comment to follow up.
 */
function ownCommentOf(value: unknown): PriorComment | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v['kind'] !== 'own-comment') return null;
  if (typeof v['author'] !== 'string' || v['author'].length === 0) return null;
  if (typeof v['path'] !== 'string' || v['path'].length === 0) return null;
  if (!Number.isInteger(v['line']) || (v['line'] as number) < 1) return null;
  return {
    author: v['author'],
    path: v['path'],
    line: v['line'] as number,
    ...(Number.isInteger(v['commentId']) ? { commentId: v['commentId'] as number } : {}),
  };
}

/** Another reviewer's comment a candidate was linked to (`kind: thread`), or null; a review body has no location. */
function threadCommentOf(value: unknown): NonNullable<Candidate['threadComment']> | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v['kind'] !== 'thread' || typeof v['author'] !== 'string' || v['author'].length === 0) return null;
  return {
    author: v['author'],
    path: typeof v['path'] === 'string' && v['path'].length > 0 ? v['path'] : null,
    line: Number.isInteger(v['line']) && (v['line'] as number) > 0 ? (v['line'] as number) : null,
  };
}

/** Null when the verifier's `partly_addressed` is well formed, else what is wrong. */
export function partlyAddressedProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'must be {"remaining": [...], "addressed": [...]}';
  }
  const v = value as Record<string, unknown>;
  for (const key of ['remaining', 'addressed'] as const) {
    const list = v[key];
    // Both non-empty: with nothing fixed it is not partly addressed, and with
    // nothing left it is not open.
    if (!Array.isArray(list) || list.length === 0 || !list.every((item) => typeof item === 'string' && item.trim().length > 0)) {
      return `${key} must be a non-empty array of non-empty strings`;
    }
  }
  return null;
}

/**
 * Whether this candidate is a follow-up on the owner's own comment: the
 * verifier said part of that comment is still open, `check-candidates` linked
 * the candidate to it, and the comment is on the thread being checked.
 */
export function followUpOf(
  candidate: Candidate,
  verification: Verification | undefined,
  thread: ThreadComment[],
  owner: string | null,
): (PriorComment & PartlyAddressed) | null {
  const prior = candidate.ownComment;
  const partly = verification?.partlyAddressed;
  if (prior === undefined || partly === undefined) return null;
  // The kind is a label on the candidate, so the author is checked again: a
  // mislabelled link must not exempt someone else's comment.
  if (owner === null || prior.author.toLowerCase() !== owner.toLowerCase()) return null;
  const onThread = thread.some(
    (comment) => comment.author === prior.author && comment.path === prior.path && comment.line === prior.line,
  );
  return onThread ? { ...prior, remaining: partly.remaining, addressed: partly.addressed } : null;
}

const WORDS = /[^\p{L}\p{N}]+/u;

export function significantWords(text: string): Set<string> {
  return new Set(text.toLowerCase().split(WORDS).filter((word) => word.length > 3));
}

/** Share of `mine` that also appears in `theirs`, 0..1. */
export function overlap(mine: Set<string>, theirs: Set<string>): number {
  if (mine.size === 0) return 0;
  return [...mine].filter((word) => theirs.has(word)).length / mine.size;
}

/**
 * How close a precedent sits to the candidate's own line. Comment anchors
 * drift by a line or two as a file is edited, so an exact match is too strict
 * to catch a repeat of the same point.
 */
const DUPLICATE_LINE_WINDOW = 2;

/**
 * Absolute overlap required before a precedent counts as the same point.
 *
 * `matchStrength` alone cannot carry this. It is normalised to the best hit in
 * the result set, so the top precedent scores 1.0 whether it is a paraphrase
 * of the candidate or the least bad of several poor matches. Relative rank
 * cannot answer an absolute question.
 */
export const DUPLICATE_OVERLAP = 0.4;

/**
 * The bar for a comment that names no line.
 *
 * Higher than the anchored one because nothing corroborates it: a review body
 * saying "a few naming nits" should not silence a specific finding that happens
 * to share some words with it.
 */
const UNANCHORED_DUPLICATE_OVERLAP = 0.7;

function sameLocation(candidate: Candidate, precedent: Precedent): boolean {
  if (precedent.filePath === null || precedent.lineStart === null) return false;
  if (precedent.filePath !== candidate.path) return false;
  return Math.abs(precedent.lineStart - candidate.line) <= DUPLICATE_LINE_WINDOW;
}

/**
 * Finds a precedent that already makes this point on this line.
 *
 * Novelty used to be measured only against the other candidates in the current
 * review, which answers "are we saying this twice today" and not "has this
 * already been said". A comment published on the same line, matching the same
 * claim, scored full novelty and its positive polarity then raised alignment
 * as well - so a finding the corpus already contained verbatim was rewarded
 * twice for being a repeat.
 */
export function duplicatePrecedent(candidate: Candidate, precedents: Precedent[]): Precedent | null {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);
  for (const precedent of precedents) {
    if (!sameLocation(candidate, precedent)) continue;
    if (overlap(mine, significantWords(precedent.excerpt)) >= DUPLICATE_OVERLAP) return precedent;
  }
  return null;
}

/**
 * Maps signed precedent weights onto a 0..1 alignment score.
 *
 * Each weight is scaled by how well that precedent actually matched. Summing
 * raw weights let a marginal hit count as much as a strong one, which is how
 * seven unrelated candidates all landed inside a 0.77-0.85 band - a range too
 * narrow to discriminate between anything.
 */
/**
 * Whether a precedent is tied to a place in the code.
 *
 * An unanchored summary matches every candidate equally, so with owner
 * weighting applied it surfaces regardless of topic. `corpus/store.ts` already
 * warns about exactly this - on one corpus 40 of 60 owner events had no file
 * anchor - and then scores on them anyway.
 *
 * The consequence is not a weak signal but a constant one. `matchStrength` is
 * normalised to the best hit in each candidate's own result set, so when the
 * same unanchored summaries are retrieved for every candidate, every candidate
 * gets the same alignment. On a live run all eight findings drew the same three
 * precedents and the gate rejected nothing.
 *
 * A constant does not merely fail to discriminate. Owner alignment carries 0.25
 * of the final score and repository alignment 0.15, so 0.40 of it is a fixed
 * addition compressing the range available to the four terms that do. This
 * repository has ruled on that shape once already: `evidenceQuality` scored
 * 1.000 on every candidate and was described as "a fixed 0.15 added to every
 * score, carrying no information".
 */
function isAnchored(precedent: Precedent): boolean {
  return precedent.filePath !== null;
}

/** Maps signed precedent weights onto a 0..1 alignment score. */
/**
 * What alignment reports when precedent says nothing either way.
 *
 * Named because a question is gated on falling below it, so the number has to
 * mean "the owner has actively dismissed this kind of comment" rather than
 * "no precedent was retrieved".
 */
export const NEUTRAL_ALIGNMENT = 0.5;

function alignmentFrom(precedents: Precedent[]): number {
  if (precedents.length === 0) return NEUTRAL_ALIGNMENT; // No evidence either way.
  const total = precedents.reduce((sum, p) => sum + p.weight * (p.matchStrength ?? 1), 0);
  // A bounded squash keeps one loud precedent from saturating the score.
  return 1 / (1 + Math.exp(-total));
}

/**
 * The same alignment with anchor-less precedents excluded.
 *
 * Reported, not gated on. Excluding them moves the final score by 0.05 to 0.11
 * on the shapes seen in live runs, against a threshold of 0.68 - large enough
 * that switching without measuring would silently delete findings that pass
 * today. The gate's own history is the argument: 0.74 was arithmetic about a
 * distribution change and was wrong; 0.68 was measured and replaced it.
 *
 * So this ships as a shadow. Every breakdown carries what the score would be,
 * and whether eligibility would change, so the switch can be made on evidence
 * from real runs rather than on a second round of arithmetic.
 */
function anchoredAlignmentFrom(precedents: Precedent[]): number {
  return alignmentFrom(precedents.filter(isAnchored));
}

/**
 * Something that ties an observation to a specific place in the code: a line
 * reference, a path, an identifier, or quoted source.
 */
const ANCHORED = [
  /\bline\s+\d+/i,
  /:\d+\b/,
  /`[^`]+`/,
  /\b[\w$]+\.(?:ts|tsx|js|jsx|cs|py|go|rb|java|kt|rs|sql|ya?ml|json)\b/i,
  /\b[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*\b/,
  /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/,
];

/**
 * Evidence quality rewards specificity, not volume. Three vague observations
 * are not better evidence than one that names a line.
 *
 * Specificity used to accept "longer than 40 characters", which every analyst
 * bullet satisfies, so the term scored 1.000 on every candidate in a real run:
 * a fixed 0.15 added to every score, carrying no information. An anchor has to
 * be an actual anchor.
 */
function evidenceQuality(candidate: Candidate): number {
  const items = candidate.evidence.filter((item) => item.trim().length > 0);
  if (items.length === 0) return 0;

  const specific = items.filter((item) => ANCHORED.some((pattern) => pattern.test(item))).length;
  const breadth = Math.min(1, items.length / 3);
  const depth = specific / items.length;
  return 0.4 * breadth + 0.6 * depth;
}

/**
 * How much two candidates in different files must share before one counts as
 * a restatement of the other rather than a neighbour in the same subsystem.
 */
const CROSS_FILE_DUPLICATE = 0.8;

/**
 * Penalises a candidate that repeats something already said, whether by
 * another finding in this review or by a comment already in the corpus.
 *
 * Two findings about the same root cause spend two-fifths of the budget saying
 * one thing. A finding that repeats a published comment spends all of it
 * saying nothing.
 */
function novelty(candidate: Candidate, kept: Candidate[], precedents: Precedent[]): number {
  const mine = significantWords(`${candidate.claim} ${candidate.failureMode}`);

  let worst = 1;

  for (const other of kept) {
    // One anchor can carry two different defects (#420): a second candidate on
    // the same path:line is compared by what it says, as one in the same file
    // is. A restatement there still scores near zero; check-candidates marks
    // it, the verifier rejects a duplicate, and the editor merges two findings
    // that survive at one location.
    const theirs = significantWords(`${other.claim} ${other.failureMode}`);
    const shared = overlap(mine, theirs);

    // Two defects in one file may well be one defect described twice. Two in
    // different files usually are not, however much vocabulary they share,
    // because a subsystem has a vocabulary. A double-submit race and an
    // unhandled failure in neighbouring hooks are not the same finding, and
    // the second one was being discarded for sounding like the first.
    if (other.path === candidate.path) {
      worst = Math.min(worst, 1 - shared);
    } else if (shared >= CROSS_FILE_DUPLICATE) {
      worst = Math.min(worst, 1 - shared);
    }
  }

  // A precedent elsewhere in the same file that makes the same point is a
  // weaker signal than one on the line itself, so it caps novelty rather than
  // zeroing it. The on-line case is handled as a rejection, not a score.
  for (const precedent of precedents) {
    if (precedent.filePath !== candidate.path) continue;
    if (overlap(mine, significantWords(precedent.excerpt)) < 0.7) continue;
    worst = Math.min(worst, 0.5);
  }

  return worst;
}

/**
 * The longest direction the editor may state.
 *
 * A direction is what a partly verified repair is reduced to: which way to go,
 * not the change itself. The verifier is asked for exactly that, but a prompt
 * is a request. Length, a single sentence and no code are what the CLI can
 * check, and a direction that fails them is withheld rather than trusted.
 */
const MAX_DIRECTION_LENGTH = 120;

function isBareDirection(direction: string | null): boolean {
  if (direction === null) return false;
  const text = direction.trim();
  if (text.length === 0 || text.length > MAX_DIRECTION_LENGTH) return false;
  if (/[\r\n`]/.test(text)) return false;
  // One sentence: no sentence break before the final character.
  return !/[.!?]\s+\S/.test(text);
}

/**
 * What the editor is handed about a repair: only the text it may state.
 *
 * The full decision stays in the score breakdown for `explain`. Handing the
 * editor a refuted repair alongside an instruction not to use it relies on the
 * instruction; not handing it over does not.
 */
export interface EditorFix {
  render: FixRendering['render'];
  text: string | null;
  /** Why no repair is stated. It names a rule, never the repair, so nothing withheld travels with it. */
  withheld?: string;
}

export function editorFix(fix: FixRendering): EditorFix {
  if (fix.render === 'fix') return { render: 'fix', text: fix.suggested };
  if (fix.render === 'direction') return { render: 'direction', text: fix.direction };
  return { render: 'none', text: null, ...(fix.withheld === undefined ? {} : { withheld: fix.withheld }) };
}

/**
 * Refuses a candidate set in which two candidates share an id.
 *
 * Verification is joined to candidates by id. With a repeated id, one
 * candidate's verified repair - and its confidence - attaches to the other,
 * which is exactly how an unverified fix would reach the page.
 */
export function assertUniqueCandidateIds(candidates: Candidate[]): void {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.candidateId)) {
      throw new MalformedCandidate(
        `${candidate.candidateId}: appears more than once. Candidate ids must be unique, ` +
          'because verification is matched to candidates by id.',
      );
    }
    seen.add(candidate.candidateId);
  }
}

/**
 * Decides only what the editor may render about a repair.
 *
 * A traced defect and a safe repair are different claims. A repair can fix the
 * named input while breaking a path the current code already serves, so this
 * decision deliberately does not feed confidence, eligibility, or severity.
 */
function renderFix(
  candidate: Candidate,
  verification: Verification | undefined,
  thresholds: Thresholds,
): FixRendering {
  // Its own 0.8 so the lower finding floor does not loosen it, raised with an owner's stricter main floor (ADR 0033).
  const fixFloor = Math.max(FIX_CONFIDENCE_THRESHOLD, thresholds.technicalConfidence);
  const suggested = candidate.suggestedFix ?? null;
  const rawVerdict = verification?.fixVerdict;
  const verdict = isFixVerdict(rawVerdict) ? rawVerdict : null;
  const rawConfidence = verification?.fixConfidence;
  const confidence =
    typeof rawConfidence === 'number' &&
    Number.isFinite(rawConfidence) &&
    rawConfidence >= 0 &&
    rawConfidence <= 1
      ? rawConfidence
      : null;
  const rawDirection = verification?.fixDirection;
  const direction = typeof rawDirection === 'string' ? rawDirection : null;
  const verifierReason = verification?.fixReason?.trim().length ? verification.fixReason : null;
  const hasSuggested = suggested !== null && suggested.trim().length > 0;
  const analystConfidence = candidate.fixConfidence ?? null;
  const hasDirection = direction !== null && direction.trim().length > 0;

  if (hasSuggested && verdict === 'verified' && confidence !== null && confidence >= fixFloor) {
    return {
      suggested,
      analystConfidence,
      verdict,
      confidence,
      direction,
      render: 'fix',
      reason:
        verifierReason ??
        `verified fix confidence ${confidence.toFixed(2)} meets the ${fixFloor} threshold`,
    };
  }

  if (verdict === 'partial' && hasSuggested && hasDirection && isBareDirection(direction)) {
    return {
      suggested,
      analystConfidence,
      verdict,
      confidence,
      direction,
      render: 'direction',
      reason: verifierReason ?? 'the verifier could confirm only the repair direction',
    };
  }

  let reason = 'the suggested fix was not verified';
  if (!hasSuggested) {
    reason = 'no fix was proposed';
  } else if (verdict === 'verified' && confidence !== null) {
    reason = `verified fix confidence ${confidence.toFixed(2)} is below the ${fixFloor} threshold`;
  } else if (verdict === 'partial' && hasDirection) {
    reason = 'the direction is not one short sentence without code, so it is withheld';
  } else if (verdict === 'partial') {
    reason = 'the verifier gave a partial fix verdict without a direction';
  } else if (verdict === 'refuted') {
    reason = 'the verifier refuted the suggested fix';
  } else if (verdict === 'absent') {
    reason = 'the verifier reports no suggested fix';
  }

  return {
    suggested,
    analystConfidence,
    verdict,
    confidence,
    direction,
    render: 'none',
    reason: verifierReason ?? reason,
    // Only a repair that was proposed can be withheld.
    ...(hasSuggested ? { withheld: reason } : {}),
  };
}

/**
 * The eligibility score from the specification.
 *
 * Deliberately arithmetic and deliberately in the CLI: asking a model to
 * compute this would make the thresholds unfalsifiable, and the whole point of
 * a threshold is that it can be checked.
 */
/**
 * The highest tier the owner may raise a finding to with `--severity`, or null.
 * With reach unknown the category's legacy tier applies, whatever the request,
 * and only the owner can tell that a pipeline or shared build is broken for
 * everyone (#179, #216). So a verified finding may rise to the requested tier,
 * but never past its lane's cap, a question-framed claim, or a stale consumer
 * the verifier did not trace.
 */
export function ownerRaiseCeiling(
  severity: DerivedSeverity,
  candidate: Candidate,
  verification: Verification | undefined,
  lane: Lane | undefined,
): Severity | null {
  const rank = (tier: string): number => TIER_ORDER.indexOf(tier as (typeof TIER_ORDER)[number]);
  if (severity.reach !== null || verification?.verified !== true || rank(severity.requested) === -1) return null;
  if (isInterrogativeClaim(candidate.claim)) return null;
  if (candidate.anchor === STALE_CONSUMER && verification.impactTraced !== true) return null;
  const cap = lane?.severity?.cap;
  const ceiling = cap !== undefined && rank(cap) < rank(severity.requested) ? cap : severity.requested;
  return rank(ceiling) > rank(severity.severity) ? (ceiling as Severity) : null;
}

/** Says when the requested tier was not applied and names the override that raises it (#179). */
function withLegacyTierHint(
  severity: DerivedSeverity,
  candidate: Candidate,
  verification: Verification | undefined,
  lane: Lane | undefined,
): DerivedSeverity {
  const ceiling = ownerRaiseCeiling(severity, candidate, verification, lane);
  if (ceiling === null) return severity;
  return {
    ...severity,
    reason:
      `${severity.reason}; reach is unknown, so the requested ${severity.requested} was not applied. ` +
      `If it breaks things for the whole repository, raise it with \`--severity ${candidate.candidateId}=${ceiling}\``,
  };
}

/**
 * The floor a confidence the verifier established must clear, and the words
 * that name it (#343). Exported so calibration re-gating (#481) applies this
 * one floor rule rather than a second copy of it.
 */
export function verifiedFloor(category: string, tier: Severity | 'question', thresholds: Thresholds): { floor: number; names: string } {
  const main = thresholds.technicalConfidence;
  // The same categories no suppression may reach: a tier derived too low must
  // not also lower the bar for the claims a wrong comment costs most. An
  // unlabelled candidate arrives without a category.
  if (isSuppressionExempt(category ?? '')) {
    // Kept at 0.8 however low the main floor goes (#479); an owner who raises
    // the main threshold above it raises this one with it.
    return {
      floor: Math.max(EXEMPT_CONFIDENCE_FLOOR, main),
      names: `the floor for every tier in the ${canonicalCategory(category)} category`,
    };
  }
  if (tier !== 'minor' && tier !== 'nit') {
    return { floor: main, names: `the floor for ${tier === 'important' ? 'an' : 'a'} ${tier} finding` };
  }
  // A caller that predates the minor floor omits it, and gets the stricter one.
  return { floor: Math.min(thresholds.minorConfidence ?? main, main), names: `the floor for a ${tier} finding` };
}

export function scoreCandidate(
  candidate: Candidate,
  precedents: Precedent[],
  kept: Candidate[],
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
  verification?: Verification | undefined,
  lane?: Lane | undefined,
  /** An owner `--severity` override, which sets the tier the confidence floor is chosen by. */
  ownerTier?: Severity | undefined,
): ScoreBreakdown {
  const analystConfidence = candidate.technicalConfidence;

  const verifiedConfidence =
    verification === undefined
      ? null
      : verifierConfidence(verification.technicalConfidence, verification.evidenceQuality);

  // The verifier is the only stage that checks the claim against the
  // repository, so where the two disagree it is the one with evidence.
  let confidence = verifiedConfidence ?? analystConfidence;
  let confidenceSource: ScoreBreakdown['confidenceSource'] = verifiedConfidence === null ? 'analyst' : 'verifier';

  // Context the verifier itself could not obtain is binding: that is the
  // verifier reporting on its own reach, not a guess about someone else's.
  // Only context the claim depends on; cosmetic context leaves it standing.
  const missing = blockingContext(verification?.requiredContextMissing);
  const missingContext = missing.length > 0;

  // The analyst's admission is a prior, not a ceiling. It used to outrank the
  // verifier absolutely, which inverted the whole point of letting the
  // verifier supersede: on a real diff the verifier established the claim
  // directly, said in as many words that the caveat bore on severity rather
  // than confidence, and was overruled by a regex reading the analyst's prose.
  // An explicit number from the verifier means it considered the question.
  const admitted = admitsUnverifiable(candidate);
  const verifierEngaged = verification?.technicalConfidence !== undefined;

  // Context the verifier could not obtain caps the claim whatever number came
  // with it. A rejection at a confidence already under the cap used to keep
  // the verifier as its source, so it was rejected as plainly unverified and
  // listed nowhere (#382).
  if (missingContext || (admitted && !verifierEngaged && confidence > UNVERIFIABLE_CONFIDENCE)) {
    confidence = Math.min(confidence, UNVERIFIABLE_CONFIDENCE);
    confidenceSource = 'unverifiable-cap';
  }
  const unverifiableBecause =
    confidenceSource !== 'unverifiable-cap'
      ? null
      : missingContext
        ? `the verifier listed required_context_missing the claim depends on: ${missing.join('; ')}`
        : "the analyst's evidence says the claim could not be checked, and the verifier gave no technical_confidence of its own";

  // Based on the unbounded derivation, so the evidence bound cannot change
  // which candidates are gated as questions.
  const derivedSeverity = deriveSeverity(candidate.category, candidate.severity, verification?.reach);
  const isQuestion = derivedSeverity.severity === 'question';

  // The tier the finding is reported at, once evidence and the lane have
  // bounded it. The floor is read from this, not from the derivation before
  // the bound: a finding held at minor was refused at the important floor (#435).
  const boundedSeverity = withLegacyTierHint(
    applyLaneSeverity(boundSeverityByEvidence(derivedSeverity, candidate, verification), candidate, lane, verification),
    candidate,
    verification,
    lane,
  );
  // The verifier's materiality verdict bounds the tier last, so the floor
  // below is read from the tier the finding is actually reported at (#479).
  const materiality = applyMaterialityVerdict(boundedSeverity, candidate, verification);
  // An owner --severity lowers the final tier after this, so the hold is decided on that tier:
  // a downgrade alone must not release an immaterial finding; only --promote does.
  if (
    materiality.hold === null &&
    ownerTier !== undefined &&
    TIER_ORDER.indexOf(ownerTier as (typeof TIER_ORDER)[number]) <= TIER_ORDER.indexOf('minor') &&
    verification?.verified === true &&
    verification.material === false &&
    !isSuppressionExempt(candidate.category)
  ) {
    materiality.hold = materialityHold(
      verification.materialReason?.replace(/\s+/g, ' ').replaceAll(' Also: ', ' also: ').trim() ?? '',
    );
  }
  const severity = materiality.severity;

  // Which floor applies depends on who established the number. The verifier
  // checked the claim; the analyst did not.
  const verified = verifiedFloor(candidate.category, ownerTier ?? severity.severity, thresholds);
  const confidenceFloor = confidenceSource === 'verifier' ? verified.floor : thresholds.analystOnlyConfidence;

  const alreadySaid = duplicatePrecedent(candidate, precedents);

  // A precedent that already states this finding on this line is evidence that
  // it has been said, not evidence that it is worth saying. Leaving it in the
  // alignment sum let the repeat argue for itself.
  const forAlignment =
    alreadySaid === null ? precedents : precedents.filter((p) => !sameLocation(candidate, p));

  const ownerPrecedents = forAlignment.filter((p) => p.role === 'owner');
  const repositoryPrecedents = forAlignment.filter((p) => p.role !== 'owner');

  const ownerAlignment = alignmentFrom(ownerPrecedents);
  const repositoryAlignment = alignmentFrom(repositoryPrecedents);
  const anchoredOwnerAlignment = anchoredAlignmentFrom(ownerPrecedents);
  const anchoredRepositoryAlignment = anchoredAlignmentFrom(repositoryPrecedents);
  const quality = evidenceQuality(candidate);
  const novel = alreadySaid === null ? novelty(candidate, kept, precedents) : 0;

  const score = (owner: number, repository: number): number =>
    0.35 * confidence + 0.25 * owner + 0.15 * repository + 0.15 * quality + 0.1 * novel;

  const finalScore = score(ownerAlignment, repositoryAlignment);
  const anchoredFinalScore = score(anchoredOwnerAlignment, anchoredRepositoryAlignment);

  // A claim the verifier verified, on the verifier's own confidence, is not
  // re-litigated by the numeric score (#479): its only preference gate is
  // owner precedent against it, the rule a question already uses. The score
  // above is still computed and reported.
  const verifiedVerifierClaim =
    !isQuestion && confidenceSource === 'verifier' && verification?.verified === true;

  // A question asserts nothing, so a confidence gate protects the reader from
  // nothing.
  //
  // Four questions have been filed across the programme and not one has ever
  // reached output: 0.40, 0.30, 0.40, and one the analyst declined to file.
  // Every survivor was cut by the analyst-only floor. That is a category error
  // and it compounds - a question is raised *because* something could not be
  // verified, so low confidence is the content of a question rather than a
  // defect in it, and `admitsUnverifiable` then caps it lower still for saying
  // so. 1.3.1 fixed the derivation half of this; the gating half was untouched.
  //
  // What a question needs is not a confidence bar but a limit on how many can
  // be asked at once, since a review that ends in five questions has stopped
  // being a review.
  let rejectedBecause: string | null = null;
  let gate: HoldGate | null = null;
  // Checked explicitly: every comparison against NaN is false, so a
  // non-finite score would otherwise pass both thresholds below.
  if (!Number.isFinite(finalScore) || !Number.isFinite(confidence)) {
    gate = 'not-computable';
    rejectedBecause = 'score could not be computed from this candidate';
  } else if (alreadySaid !== null) {
    // Not left to the weights. Novelty carries a tenth of the score, so a
    // confident candidate with strong evidence still clears the threshold
    // while repeating a comment already published on that line.
    gate = 'already-said';
    rejectedBecause = `already stated at ${candidate.path}:${candidate.line} in precedent ${alreadySaid.eventId}`;
  } else if (isQuestion && verification?.premisesVerified === false) {
    // Eligible without a verified answer, which is the point of a question,
    // but not on a premise the verifier found false or could not check: the
    // facts a question rests on are assertions like any other.
    gate = 'question-premises-false';
    rejectedBecause = withVerifierReason(
      'the verifier could not verify the premises this question rests on (premises_verified: false)',
      verification.reason,
    );
  } else if (isQuestion && verification?.verified !== true && verification?.premisesVerified !== true) {
    // Fail closed. A question is eligible without a verified answer, but only
    // with verified premises: a verifier that rejected it, or said nothing
    // about its premises, or never saw it, has not backed the facts it rests on.
    gate = 'question-unverified';
    rejectedBecause = withVerifierReason(
      verification === undefined
        ? 'a question needs the verifier to confirm the premises it rests on (premises_verified: true), and there is no verifier verdict for this one'
        : 'the verifier did not verify this question or confirm the premises it rests on (premises_verified is not true)',
      verification?.reason,
    );
  } else if (isQuestion && verification?.verified === false && confidenceSource === 'verifier' && confidence < QUESTION_GAP_FLOOR) {
    // On a question the verifier's confidence is that its gap is real and
    // material. Rejected and below even odds, it says the question is more
    // likely moot than not, so it meets a confidence gate: listed in
    // belowGate, and the owner can still --promote it (#219).
    gate = 'question-gap';
    rejectedBecause =
      `technical confidence ${confidence.toFixed(2)} (${confidenceSource}) is below ${QUESTION_GAP_FLOOR}, ` +
      'and the verifier rejected this question (verified: false)';
  } else if (isQuestion) {
    // A question skips the confidence gates below, which measure belief in an
    // assertion it does not make. It does not skip precedent.
    //
    // The branch used to be empty, and everything below it includes the final
    // score - which is where owner alignment lives. So a question ignored
    // precedent entirely, and `/review-voice:feedback` could never teach this
    // reviewer to stop asking a class of question its owner does not want.
    // With questions now a third of output, that is a third of the review the
    // feedback loop could not reach. Measured: a question at 0.6452 shipped
    // while a nit at the higher 0.6756 was rejected.
    //
    // The whole score is the wrong instrument to restore, because 0.35 of it is
    // confidence and reinstating that would re-block the questions 1.3.3 freed.
    // What is restored is the part that carries the owner's judgement: a
    // question the owner has dismissed the like of before is not asked again.
    if (ownerAlignment < NEUTRAL_ALIGNMENT) {
      gate = 'owner-precedent-question';
      rejectedBecause =
        `owner precedent is against asking this (${ownerAlignment.toFixed(2)} alignment), ` +
        'and a question the owner has dismissed the like of before is noise the second time';
    } else if (materiality.hold !== null) {
      gate = 'materiality';
      rejectedBecause = materiality.hold;
    }
  } else if (confidenceSource === 'unverifiable-cap') {
    // Stated as its own rejection rather than left to the numeric comparison.
    // It used to depend on the cap sitting below the floor, which quietly tied
    // it to a number that has since moved.
    gate = 'unverifiable';
    rejectedBecause = UNVERIFIABLE_REJECTION;
  } else if (verification?.verified === false) {
    // Not left to the confidence floor: a verifier can reject a claim and
    // still report a number above it for what it could check.
    gate = 'verified-false';
    rejectedBecause = 'the verifier did not verify this claim (verified: false)';
  } else if (confidence < confidenceFloor) {
    gate = 'confidence-floor';
    rejectedBecause =
      `technical confidence ${confidence.toFixed(2)} (${confidenceSource}) is below ${confidenceFloor}` +
      (confidenceSource === 'analyst'
        ? '. No verification was supplied, so this is the analyst\'s opinion of its own output.'
        : `, ${verified.names}`);
  } else if (verifiedVerifierClaim) {
    if (ownerAlignment < NEUTRAL_ALIGNMENT) {
      gate = 'owner-precedent';
      rejectedBecause =
        `${OWNER_PRECEDENT_PREFIX} (${ownerAlignment.toFixed(2)} alignment), ` +
        'and a finding the owner has dismissed the like of before is noise the second time';
    } else if (materiality.hold !== null) {
      gate = 'materiality';
      rejectedBecause = materiality.hold;
    }
  } else if (finalScore < thresholds.finalScore) {
    // Four places, because two produced "score 0.78 is below 0.78" on a
    // finalScore of 0.7788996174443317. True, and unreadable.
    gate = 'score';
    rejectedBecause = `score ${finalScore.toFixed(4)} is below the ${thresholds.finalScore} threshold`;
  } else if (materiality.hold !== null) {
    gate = 'materiality';
    rejectedBecause = materiality.hold;
  }

  // A stale consumer sits on code the diff did not touch, so nothing in the
  // diff shows it breaking. Only the verifier following it back to its cause
  // does. Checked after the chain so a question cannot skip it, and it leads
  // over a score rejection because it is the one the analyst can act on.
  //
  // A document is the exception at nit. A guide that still tells authors to do
  // what the change replaced is wrong without any runtime break to trace, so
  // the verifier rightly leaves `impact_traced` false, and requiring it made
  // the most common stale consumer impossible to report. A nit costs the
  // author nothing to decline; anything louder still needs the trace.
  const staleConsumer = candidate.anchor === STALE_CONSUMER;
  // Only on the verifier's own confirmation: with no verification the
  // analyst's opinion of its own finding would be the whole case for it.
  const untracedDocumentNit =
    isDocumentationPath(candidate.path) && severity.severity === 'nit' && confidenceSource === 'verifier';
  if (staleConsumer && verification?.impactTraced !== true && !untracedDocumentNit) {
    const untraced =
      'a stale-consumer finding needs the verifier to trace the impact from the consumer to its cause ' +
      '(impact_traced: true)' +
      (isDocumentationPath(candidate.path)
        ? '; a documentation consumer may go untraced only at nit and on the verifier\'s confidence, ' +
          `and this one is ${severity.severity}` +
          (confidenceSource === 'analyst'
            ? " on the analyst's confidence alone"
            : confidenceSource === 'unverifiable-cap'
              ? ' with context the verifier could not obtain'
              : `; ${DOCUMENT_NIT_HINT.replace('<id>', candidate.candidateId)}`)
        : // Without a route here a verified stale comment was a dead end, since `--severity` cannot restate nit (#317).
          '; outside a document (.md, .rst or .adoc) that holds at every tier, a comment in a source file included, ' +
          'so to post it untraced, have the analyst refile it as an ordinary finding on the changed line ' +
          'its `caused_by` names, with the consumer and its path in the claim and evidence');
    gate = 'stale-consumer';
    if (rejectedBecause === null) rejectedBecause = untraced;
    else if (rejectedBecause.startsWith('score ')) rejectedBecause = `${untraced}. Also: ${rejectedBecause}`;
    // Appended, so a local list that shows candidates stopped by one gate
    // alone can see this one was also stopped here.
    else rejectedBecause = `${rejectedBecause}. Also: ${untraced}`;
  }

  // Whether excluding anchor-less precedents would flip eligibility, read
  // through the gate this candidate was actually held to: owner alignment
  // for a question and for a verified verifier-sourced claim (#479), the
  // numeric score for the rest. Every other rejection is independent of
  // alignment, as it was.
  const ownerGated = isQuestion || verifiedVerifierClaim;
  const wouldChangeEligibility = ownerGated
    ? rejectedBecause === null
      ? anchoredOwnerAlignment < NEUTRAL_ALIGNMENT
      : rejectedBecause.startsWith('owner precedent is against') &&
        !rejectedBecause.includes(' Also: ') &&
        // Without the precedent a materiality hold would still stop it.
        materiality.hold === null &&
        anchoredOwnerAlignment >= NEUTRAL_ALIGNMENT
    : rejectedBecause === null
      ? anchoredFinalScore < thresholds.finalScore
      : rejectedBecause.startsWith('score ') && anchoredFinalScore >= thresholds.finalScore;

  const fix = renderFix(candidate, verification, thresholds);

  return {
    candidateId: candidate.candidateId,
    lane: candidate.lane ?? DIFF_LANE.name,
    path: candidate.path,
    line: candidate.line,
    technicalConfidence: confidence,
    severity,
    analystConfidence,
    verifiedConfidence,
    confidenceSource,
    unverifiableBecause,
    confidenceFloor: isQuestion ? QUESTION_GAP_FLOOR : confidenceFloor,
    ownerAlignment,
    repositoryAlignment,
    evidenceQuality: quality,
    novelty: novel,
    finalScore,
    fix,
    anchored: {
      ownerAlignment: anchoredOwnerAlignment,
      repositoryAlignment: anchoredRepositoryAlignment,
      finalScore: anchoredFinalScore,
      wouldChangeEligibility,
    },
    eligible: rejectedBecause === null,
    rejectedBecause,
    gate,
    verified: verification?.verified ?? null,
    premisesVerified: verification?.premisesVerified ?? null,
    // Kept beside whichever gate held it, so calibration and promotion see the verdict too (#582).
    ...(verification?.verified === true && verification.material === false ? { material: false as const } : {}),
    duplicateOfPrecedent: alreadySaid?.eventId ?? null,
    precedentIds: precedents.map((p) => p.eventId),
    ...(staleConsumer ? { anchor: STALE_CONSUMER, causedBy: candidate.causedBy ?? null } : {}),
  };
}

/** The hold buckets calibration counts by (#481); every ineligible breakdown lands in exactly one. */
export type HoldReason = 'confidenceFloor' | 'materiality' | 'ownerPrecedent' | 'unverifiable' | 'score' | 'policy' | 'other';

const GATE_HOLD: Partial<Record<HoldGate, HoldReason>> = {
  'confidence-floor': 'confidenceFloor',
  'question-gap': 'confidenceFloor',
  materiality: 'materiality',
  'owner-precedent': 'ownerPrecedent',
  'owner-precedent-question': 'ownerPrecedent',
  unverifiable: 'unverifiable',
  score: 'score',
  policy: 'policy',
};

/**
 * Which bucket a rejection belongs to. The recorded `gate` (#485) decides when
 * the breakdown has one: the threshold-style codes have their own bucket
 * and every other code is `other`. Only a breakdown stored before it existed
 * (`gate` undefined) is read from its leading reason: the segment before any
 * ` Also: ` suffix, which is the reason `scoreCandidate` reached first.
 * Null when there is no rejection to classify.
 */
export function holdReasonOf(rejectedBecause: string | null | undefined, gate?: unknown): HoldReason | null {
  if (typeof rejectedBecause !== 'string' || rejectedBecause.length === 0) return null;
  if (gate !== undefined) return (typeof gate === 'string' && Object.hasOwn(GATE_HOLD, gate) && GATE_HOLD[gate as HoldGate]) || 'other';
  const also = rejectedBecause.indexOf(' Also: ');
  const leading = also === -1 ? rejectedBecause : rejectedBecause.slice(0, also);
  if (leading.startsWith(POLICY_SUPPRESSED_PREFIX)) return 'policy';
  if (leading.startsWith(UNVERIFIABLE_REJECTION)) return 'unverifiable';
  if (leading.startsWith('technical confidence ')) return 'confidenceFloor';
  if (leading.startsWith('score ')) return 'score';
  if (leading.startsWith('owner precedent ')) return 'ownerPrecedent';
  if (/\bmaterial(?:ity)?\b/i.test(leading)) return 'materiality';
  return 'other';
}

/** Just enough of a stored breakdown to re-apply the threshold gates to it (#481). */
export interface ReGateInput {
  eligible?: unknown;
  rejectedBecause?: unknown;
  /** The recorded `HoldGate`, absent on a breakdown stored before #485. */
  gate?: unknown;
  technicalConfidence?: unknown;
  confidenceSource?: unknown;
  finalScore?: unknown;
  /** The derived tier: `severity.severity` of the breakdown. */
  severityTier?: unknown;
  category?: unknown;
  ownerPromotion?: unknown;
}

export type ReGateResult =
  | { reapplicable: true; eligible: boolean; hold: HoldReason | null }
  | { reapplicable: false; reason: string };

const RE_GATE_TIERS: readonly string[] = ['blocking', 'important', 'minor', 'nit', 'question'];
const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Re-applies only the threshold-dependent gates of `scoreCandidate` to a
 * stored breakdown, under a proposed threshold set (#481).
 *
 * This is the scorer's own gate logic, shared rather than copied: the floor
 * comes from `verifiedFloor` (or the analyst-only floor, by
 * `confidenceSource`, exactly as `scoreCandidate` chooses it), then the
 * final-score gate, in that order. A question skips both, again as in
 * `scoreCandidate`; its recorded outcome stands, since neither the question
 * gap floor nor the owner-precedent rule reads a threshold.
 *
 * A breakdown held by anything other than those two gates alone stays held:
 * no threshold set can release a claim the verifier rejected, an unverifiable
 * cap, a suppression or an anchor failure, and the `else if` chain in
 * `scoreCandidate` guarantees a confidence or score rejection was reached
 * only after every earlier check passed. An owner promotion stands for the
 * same reason `score --promote` exists: it is a recorded decision, not a
 * threshold outcome.
 *
 * When a field the decision needs is absent or malformed the result is
 * not reapplicable, with the field named. Nothing is guessed: a missing
 * category could be a suppression-exempt one, whose floor differs.
 */
export function reGateBreakdown(input: ReGateInput, thresholds: Thresholds): ReGateResult {
  if (typeof input.eligible !== 'boolean') return { reapplicable: false, reason: 'missing eligible' };
  const rejected =
    input.rejectedBecause === undefined || input.rejectedBecause === null
      ? null
      : typeof input.rejectedBecause === 'string'
        ? input.rejectedBecause
        : undefined;
  if (rejected === undefined) return { reapplicable: false, reason: 'rejectedBecause is not a string or null' };
  if (input.eligible && rejected !== null && rejected.length > 0) {
    return { reapplicable: false, reason: 'eligible disagrees with rejectedBecause' };
  }
  if (input.ownerPromotion !== undefined && input.ownerPromotion !== null && input.ownerPromotion !== false) {
    return { reapplicable: true, eligible: true, hold: null };
  }
  if (!input.eligible) {
    if (rejected === null || rejected.length === 0) {
      return { reapplicable: false, reason: 'missing rejectedBecause for an ineligible breakdown' };
    }
    const hold = holdReasonOf(rejected, input.gate) ?? 'other';
    const gateAlone = (hold === 'confidenceFloor' || hold === 'score') && !rejected.includes(' Also: ');
    if (!gateAlone) return { reapplicable: true, eligible: false, hold };
  }
  const tier = typeof input.severityTier === 'string' ? input.severityTier : null;
  if (tier === null || !RE_GATE_TIERS.includes(tier)) return { reapplicable: false, reason: 'missing severity tier' };
  if (tier === 'question') {
    return input.eligible
      ? { reapplicable: true, eligible: true, hold: null }
      : { reapplicable: true, eligible: false, hold: holdReasonOf(rejected, input.gate) ?? 'other' };
  }
  const source = input.confidenceSource;
  if (source !== 'verifier' && source !== 'analyst' && source !== 'unverifiable-cap') {
    return { reapplicable: false, reason: 'missing confidenceSource' };
  }
  if (source === 'unverifiable-cap') {
    return { reapplicable: false, reason: 'confidenceSource unverifiable-cap cannot be re-gated for a non-question' };
  }
  const confidence = finiteNumber(input.technicalConfidence);
  if (confidence === null) return { reapplicable: false, reason: 'missing technicalConfidence' };
  const finalScore = finiteNumber(input.finalScore);
  if (finalScore === null) return { reapplicable: false, reason: 'missing finalScore' };
  let floor: number;
  if (source === 'verifier') {
    const category = typeof input.category === 'string' && input.category.length > 0 ? input.category : null;
    if (category === null) return { reapplicable: false, reason: 'missing category' };
    floor = verifiedFloor(category, tier as Severity, thresholds).floor;
  } else {
    floor = thresholds.analystOnlyConfidence;
  }
  if (confidence < floor) return { reapplicable: true, eligible: false, hold: 'confidenceFloor' };
  if (finalScore < thresholds.finalScore) return { reapplicable: true, eligible: false, hold: 'score' };
  return { reapplicable: true, eligible: true, hold: null };
}
