import type { Database } from '../store/db.ts';
import { recordAudit } from '../store/audit.ts';
import { latestRunForPull, runDetail, type RunDetail } from '../store/runs.ts';
import { humanReviewNote, type ComplexityAssessment } from '../diff/complexity.ts';
import { AuthError } from '../github/auth.ts';
import { GitHubError, NotAllowlisted, type GitHubClient } from '../github/client.ts';
import { tokenLogin } from '../github/identity.ts';
import { REVIEW_EVENTS, WriteViolation, type ReviewWriter } from '../github/writer.ts';
import { readThread } from '../diff/thread.ts';
import { SERIOUS_SEVERITIES } from '../diff/carry.ts';
import { checkOutcomes } from '../store/outcomes.ts';
import {
  alreadySaidOnThread,
  threadRaisesCheck,
  citedLocations,
  normaliseCandidate,
  suggestedPatchOf,
  type Candidate,
  type RawCandidate,
  type SuggestedPatch,
} from '../scoring/score.ts';
import { readCi, type CiEntry, type CiRules, type CiState, type GateCheck } from './ci.ts';
import type { ThreadComment } from '../scoring/score.ts';
import { evaluatePostingGate, type GateResult } from './gate.ts';
import {
  approvalPathHold,
  buildPayload,
  ciAllowsApproval,
  ciAnnotations,
  safeCheckName,
  commentSignature,
  decide,
  idempotencyKey,
  planFindings,
  readingGuide,
  renderPreview,
  replaceAnnotations,
  scopeBlock,
  withAnnotations,
  withScopeBlock,
  verdictPolicy,
  type Action,
  type HeldBack,
  type PlannedFindings,
  type ReviewEvent,
  type ReviewFinding,
  type ReviewPayload,
  type VerdictPolicy,
  type WithheldSuggestion,
  wouldHaveSummary,
} from './verdict.ts';
import { fileAtRef, linesAt, unixLines } from './suggestion.ts';
import { withEvidenceBlocks } from './evidence-block.ts';
import { readCodeowners } from '../queue/relevance.ts';
import {
  codeownersFallback,
  escalationLine,
  FALLBACK_RULE,
  firedSignals,
  matchRoute,
  reviewerRequest,
  trippedPaths,
  type Escalation,
  type EscalationConfig,
} from '../review/escalation.ts';

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Why `post` refuses while the repository config has posting off; the driver reads it as an unposted review. */
export const POSTING_OFF = 'writes.github_posting_enabled is false in .review-voice/config.yaml';

export interface VerdictOptions {
  db: Database;
  client: GitHubClient;
  repository: string;
  pullNumber: number;
  /** The head the review read. */
  head: string;
  /** The validated review text. */
  review: string;
  /** The recorded run whose verification decides what posts; default the newest for this pull request. */
  runId?: string | undefined;
  recheck?: boolean | undefined;
  gateChecks?: readonly GateCheck[] | undefined;
  /** Stuck thresholds and the like from `ci:` in the repository config. */
  ciRules?: CiRules | undefined;
  /** The time a stuck check is judged against, in epoch milliseconds; default now. */
  now?: number | undefined;
  /** `identity.owner_reviewer`: whose earlier request for changes may be left standing, and whose approval may be carried. */
  owner?: string | null | undefined;
  /** `verdict:` and `review.human_review.cap_approval` from the config; unset keys keep the defaults (docs/adr/0028). */
  policy?: Partial<VerdictPolicy> | undefined;
  /** `review.human_review.route` and `route_fallback`; none by default, so nobody is named. */
  escalation?: EscalationConfig | undefined;
}

/** An earlier request for changes by the owner that a COMMENT will not replace. */
export interface StaleRequestChanges {
  reviewId: number;
  submittedAt: string | null;
  url: string | null;
}

export interface VerdictOutput {
  event: ReviewEvent | null;
  action: Action;
  reasons: string[];
  head: { expected: string; actual: string | null };
  ci: CiState | null;
  run: string | null;
  held: HeldBack[];
  /** Verified findings `verdict.min_posted_tier` withheld, each with that reason; they stay in the record (docs/adr/0028). */
  belowTier: HeldBack[];
  /** The recorded assessment, the pull request's own or a prior run's; null when none was recorded. */
  complexity: ComplexityAssessment | null;
  /** For the agent to tell the user; never in the posted review. Null unless the change is high-complexity. */
  humanReviewNote: string | null;
  /**
   * The event the findings map to without the complexity cap, and that
   * verdict in one line: where the human reviewer starts. Shown to the user
   * beside `humanReviewNote`, never posted. Null unless high-complexity.
   */
  wouldHaveEvent: ReviewEvent | null;
  wouldHaveSummary: string | null;
  /**
   * The owner's request for changes still standing on a high-complexity pull
   * request whose new review found nothing blocking. Nothing dismisses it: the
   * agent tells the user to dismiss it by hand. Null otherwise.
   */
  staleRequestChanges: StaleRequestChanges | null;
  /** Lines an `annotate` policy appends to the posted body; empty under the defaults. */
  annotations: string[];
  /** The owner's approval that still stands, when the action is `carry`; nothing is posted then. */
  carriedReviewUrl: string | null;
  /**
   * True when `never_approve`, `never_approve_paths` or `only_approve_paths`
   * capped an approval at COMMENT, so a caller can tell a policy refusal apart
   * from any other refusal without reading the reasons.
   */
  cappedByPolicy: boolean;
  /** What would be sent: inline comments already posted on this head are left out. */
  payload: ReviewPayload | null;
  /** Inline comments an earlier post of this head already sent. */
  alreadyInline: number;
  /** Repository, pull request, head and a hash of the full review; null when nothing would be sent. */
  key: string | null;
  preview: string | null;
  /** With `review.suggestions`, the suggestion blocks left out of their comments, and why (docs/adr/0033). */
  withheldSuggestions: WithheldSuggestion[];
  /** With `verdict.evidence_block`, how many comments in the payload carry the evidence block; 0 otherwise. */
  evidenceBlocks: number;
  /**
   * Who the capped change is escalated to and the rule that named them, by
   * `review.human_review.route` or `route_fallback`; null when the cap is not
   * in force or no rule names anyone (docs/adr/0012).
   */
  escalation: Escalation | null;
}

function normalise(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/** The audit subject for one pull request. Lower case, so spelling cannot split its history. */
function subjectId(repository: string, pullNumber: number): string {
  return `${repository.toLowerCase()}#${pullNumber}`;
}

/** The pull request's current head, read fresh. */
export async function readHead(client: GitHubClient, repository: string, pullNumber: number): Promise<string | null> {
  const { data } = await client.get<{ head?: { sha?: unknown } }>(`/repos/${repository}/pulls/${pullNumber}`);
  const sha = data?.head?.sha;
  return typeof sha === 'string' ? sha.toLowerCase() : null;
}

/** GitHub's own ceiling on the files list (`GITHUB_MAX_FILES` in src/diff/pull-request.ts); a list this long may be cut. */
const MAX_LISTED_FILES = 3000;

/**
 * Every path the pull request changes, a rename by both names and a deleted
 * file included, because a rename out of a guarded directory touches it.
 * These are the pull request's paths, not the review scope's: a later commit
 * must not approve a pull request whose first commit touched a guarded path.
 * A failed read, or a page that is not a list, throws, as `readHead` does, so
 * nothing is posted. `untied` is true when a page is not shown to be `head`'s.
 */
export async function readChangedPaths(
  client: GitHubClient,
  repository: string,
  pullNumber: number,
  head: string,
): Promise<{ paths: string[]; truncated: boolean; malformed: boolean; untied: boolean }> {
  const listed: Record<string, unknown>[] = [];
  let untied = false;
  let next: string | null = `/repos/${repository}/pulls/${pullNumber}/files?per_page=100`;
  while (next !== null && listed.length < MAX_LISTED_FILES) {
    const page: { data: unknown; linkNext: string | null } = await client.get<unknown>(next);
    // Not client.paginate, which reads a page that is not an array as the end
    // of the list; an empty list here would approve.
    if (!Array.isArray(page.data)) throw new GitHubError(`GitHub returned no file list for ${next}`, 200);
    const entries = page.data.map((file: unknown) =>
      typeof file === 'object' && file !== null && !Array.isArray(file) ? (file as Record<string, unknown>) : {},
    );
    // GitHub lists the pull request as it is when each page is read, so a
    // force push between reads would lend this approval another commit's
    // paths. Every entry but a deletion names the commit it shows in its
    // contents_url (a deletion names the base), so a page is the head's only
    // when one entry names it and none names another.
    const refs = entries
      .filter((file) => file['status'] !== 'removed')
      .map((file) => (typeof file['contents_url'] === 'string' ? /[?&]ref=([^&#]*)/.exec(file['contents_url'])?.[1]?.toLowerCase() : undefined));
    if (refs.length === 0 || refs.some((ref) => ref !== head)) untied = true;
    listed.push(...entries);
    next = page.linkNext;
  }
  // An entry that cannot be named leaves the set incomplete, and an unchecked
  // path must hold the approval as a cut list does rather than drop out.
  const named = (name: unknown): name is string => typeof name === 'string' && name !== '';
  const malformed = listed.some((file) => !named(file['filename']) || (file['status'] === 'renamed' && !named(file['previous_filename'])));
  const paths = listed.flatMap((file) => [file['filename'], file['previous_filename']].filter(named));
  return { paths, truncated: listed.length >= MAX_LISTED_FILES, malformed, untied };
}

function refusal(head: string, reason: string): { exitCode: number; output: VerdictOutput; run: null } {
  return {
    exitCode: 2,
    run: null,
    output: {
      event: null,
      action: 'refuse',
      reasons: [reason],
      head: { expected: head, actual: null },
      ci: null,
      run: null,
      held: [],
      belowTier: [],
      complexity: null,
      humanReviewNote: null,
      wouldHaveEvent: null,
      wouldHaveSummary: null,
      staleRequestChanges: null,
      annotations: [],
      carriedReviewUrl: null,
      cappedByPolicy: false,
      payload: null,
      alreadyInline: 0,
      key: null,
      preview: null,
      withheldSuggestions: [],
      evidenceBlocks: 0,
      escalation: null,
    },
  };
}

/** How far back a narrower run's history is followed for an earlier assessment. */
const MAX_PRIOR_DEPTH = 8;

/**
 * The complexity assessment that applies to the pull request.
 *
 * A narrower later run (incremental, interdiff, unchanged) only saw part of
 * the change, so it follows its prior runs and a high assessment anywhere
 * along the chain stands; otherwise easy commits after a complex one would
 * earn the whole change an approval. A full run stands alone. The first high
 * run found supplies the reasons, and null means none recorded an assessment.
 */
function pullRequestComplexity(run: RunDetail, loadRun: (id: string) => RunDetail | null): ComplexityAssessment | null {
  let found: ComplexityAssessment | null = run.complexity;
  if (found?.level === 'high') return found;

  const seen = new Set<string>([run.reviewRunId]);
  let current: RunDetail = run;
  for (let depth = 0; depth < MAX_PRIOR_DEPTH; depth += 1) {
    if (current.scope === null || current.scope.kind === 'full') break;
    const priorId = current.scope.priorRunId;
    if (priorId === null || seen.has(priorId)) break;
    seen.add(priorId);
    const prior = loadRun(priorId);
    if (prior === null) break;
    if (prior.complexity?.level === 'high') return prior.complexity;
    found = found ?? prior.complexity;
    current = prior;
  }
  return found;
}

/**
 * The blocking or important findings earlier reviews of this pull request
 * posted that still stand: their thread is open, nobody turned them down, and
 * their lines are unchanged at this head, or that could not be told (#534).
 * Read through the outcome rules without storing anything.
 */
async function openEarlierFindings(options: VerdictOptions, run: RunDetail): Promise<string[]> {
  // shortcut: a pull request whose thread cannot be read yields no outcomes, so it does not hold the approval; hold on that warning if it proves common.
  const checked = await checkOutcomes({
    db: options.db,
    client: options.client,
    allowlist: [options.repository],
    repository: options.repository,
    pullNumber: options.pullNumber,
    since: new Date(0).toISOString(),
    ownerReviewer: options.owner ?? null,
    store: false,
  });
  const severity = (runId: string, findingId: string): string =>
    (runDetail(options.db, runId)?.findings.find((finding) => finding.findingId === findingId)?.severity ?? '').toLowerCase();
  return checked.outcomes
    .filter((o) => o.reviewRunId !== run.reviewRunId && (o.outcome === 'open' || o.outcome === 'unknown'))
    .filter((o) => SERIOUS_SEVERITIES.includes(severity(o.reviewRunId, o.findingId)))
    .map((o) => `${o.path}:${o.line}`);
}

interface RawReview {
  id?: unknown;
  user?: { login?: unknown } | null;
  state?: unknown;
  submitted_at?: unknown;
  html_url?: unknown;
  commit_id?: unknown;
}

const MAX_REVIEWS = 300;

/**
 * Where the owner currently stands on the pull request. Read only. A
 * COMMENTED review replaces neither an approval nor a request for changes on
 * GitHub, so only approvals, requests for changes and dismissals decide it;
 * the list is chronological. GitHub marks a dismissed review DISMISSED, so an
 * approval that was dismissed is not APPROVED here.
 */
async function standingOwnerReview(
  client: GitHubClient,
  repository: string,
  pullNumber: number,
  owner: string,
): Promise<{ id: number; state: string; submittedAt: string | null; url: string | null; commitId: string | null } | null> {
  const reviews = await client.paginate<RawReview>(`/repos/${repository}/pulls/${pullNumber}/reviews?per_page=100`, MAX_REVIEWS);
  const deciding = reviews.filter(
    (review) =>
      typeof review.user?.login === 'string' &&
      review.user.login.toLowerCase() === owner.toLowerCase() &&
      (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED' || review.state === 'DISMISSED'),
  );
  const latest = deciding[deciding.length - 1];
  if (latest === undefined || typeof latest.id !== 'number') return null;
  return {
    id: latest.id,
    state: String(latest.state),
    submittedAt: typeof latest.submitted_at === 'string' ? latest.submitted_at : null,
    url: typeof latest.html_url === 'string' ? latest.html_url : null,
    commitId: typeof latest.commit_id === 'string' ? latest.commit_id.toLowerCase() : null,
  };
}

/** The owner's request for changes, when it is where the owner currently stands. */
async function standingRequestChanges(
  client: GitHubClient,
  repository: string,
  pullNumber: number,
  owner: string,
): Promise<StaleRequestChanges | null> {
  const latest = await standingOwnerReview(client, repository, pullNumber, owner);
  if (latest === null || latest.state !== 'CHANGES_REQUESTED') return null;
  return { reviewId: latest.id, submittedAt: latest.submittedAt, url: latest.url };
}

/**
 * The owner's approval to carry when the run's scope is unchanged and
 * `carry_approval_on_unchanged` is on (docs/adr/0028), or null. Never fatal:
 * without an answer the verdict is computed as usual, and the reason says so.
 */
async function carriedApproval(options: VerdictOptions, run: RunDetail, reasons: string[]): Promise<string | null> {
  if (run.scope?.kind !== 'unchanged') return null;
  const since = run.scope.since.toLowerCase();
  const owner = options.owner ?? null;
  if (owner === null || owner.length === 0) {
    reasons.push('identity.owner_reviewer is not set, so a standing approval to carry was not looked for');
    return null;
  }
  try {
    const latest = await standingOwnerReview(options.client, options.repository, options.pullNumber, owner);
    if (latest?.state !== 'APPROVED') return null;
    // The scope is unchanged since `since`; an approval of any other commit
    // approved code this run did not compare against.
    if (latest.commitId !== since) {
      reasons.push(`${owner}'s standing approval is of ${latest.commitId ?? 'an unknown commit'}, not ${since}, so it is not carried`);
      return null;
    }
    if (latest.url === null) {
      reasons.push(`${owner}'s standing approval has no link, so it is not carried`);
      return null;
    }
    return latest.url;
  } catch (error) {
    reasons.push(`could not read the pull request's reviews for a standing approval: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Looks for the owner's request for changes that a high-complexity verdict
 * leaves blocking (docs/adr/0012). Only when this review found nothing
 * blocking: a finding that is, or might be, blocking keeps the request fair,
 * whether it is posted, held or below the posting tier.
 * Adds its reason to `reasons`; never writes to GitHub.
 */
async function staleRequest(
  options: VerdictOptions,
  planned: PlannedFindings,
  reasons: string[],
): Promise<StaleRequestChanges | null> {
  const severities = [
    ...[...planned.inline, ...planned.unanchored, ...planned.belowTier].map((finding) => finding.severity),
    ...planned.held.map((held) => held.severity),
  ];
  if (severities.some((severity) => severity === null || severity === 'blocking' || severity === 'important')) return null;

  const owner = options.owner ?? null;
  if (owner === null || owner.length === 0) {
    reasons.push('identity.owner_reviewer is not set, so an earlier request for changes was not looked for');
    return null;
  }
  try {
    const stale = await standingRequestChanges(options.client, options.repository, options.pullNumber, owner);
    if (stale !== null) {
      reasons.push(
        `${owner}'s earlier REQUEST_CHANGES (review ${stale.reviewId}) still blocks the pull request and this review found nothing blocking; a COMMENT does not replace it, so dismiss it by hand`,
      );
    }
    return stale;
  } catch (error) {
    reasons.push(`could not read the pull request's reviews: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Picks the recorded run and checks it is the review on stdin, for this head. */
function recordedRun(options: VerdictOptions, head: string): RunDetail | string {
  const runId =
    options.runId ?? latestRunForPull(options.db, options.repository, options.pullNumber)?.reviewRunId ?? null;
  if (runId === null) {
    return `no review of ${options.repository}#${options.pullNumber} is recorded; record it first, so what posts is what was verified`;
  }
  const run = runDetail(options.db, runId);
  if (run === null) return `run ${runId} is not recorded`;
  if (run.repository?.toLowerCase() !== options.repository.toLowerCase() || run.pullNumber !== options.pullNumber) {
    return `run ${runId} is not a review of ${options.repository}#${options.pullNumber}`;
  }
  const recordedHead = run.headRef?.toLowerCase() ?? null;
  if (recordedHead === null || !(recordedHead === head || (recordedHead.length >= 7 && head.startsWith(recordedHead)))) {
    return `run ${runId} reviewed ${recordedHead ?? 'no recorded head'}, not ${head}`;
  }
  // The text posted has to be the text that was recorded and verified. A
  // review edited after recording would be matched to scores it never earned.
  if (normalise(run.output) !== normalise(options.review)) {
    return `the review on stdin is not the review recorded as run ${runId}`;
  }
  return run;
}

/** Signatures of inline comments already sent to this pull request at this head. */
function sentInline(db: Database, repository: string, pullNumber: number, head: string): Set<string> {
  const rows = db
    .prepare(`SELECT metadata_json FROM audit_events WHERE action = 'review_post_sent' AND subject_id = ?`)
    .all(subjectId(repository, pullNumber)) as { metadata_json: string }[];
  const sent = new Set<string>();
  for (const row of rows) {
    const meta = JSON.parse(row.metadata_json) as { head?: unknown; inline?: unknown };
    if (meta.head !== head || !Array.isArray(meta.inline)) continue;
    for (const signature of meta.inline) if (typeof signature === 'string') sent.add(signature);
  }
  return sent;
}

/**
 * The suggestion blocks that may post, by inline finding, and those withheld
 * (docs/adr/0033). A block posts only where the backing score verified the
 * fix, the finding still sits on the line the patch ends at, and the head's
 * lines still read the patch's `original`. Anything else keeps the prose and
 * says why. The patch comes from the recorded finding, never from candidates.
 */
async function checkedSuggestions(
  options: VerdictOptions,
  run: RunDetail,
  planned: PlannedFindings,
  head: string,
): Promise<{ suggestions: Map<ReviewFinding, SuggestedPatch>; withheld: WithheldSuggestion[] }> {
  const suggestions = new Map<ReviewFinding, SuggestedPatch>();
  const withheld: WithheldSuggestion[] = [];
  const files = new Map<string, Promise<string | null>>();
  for (const finding of planned.inline) {
    const stored = run.findings.find((candidate) => candidate.findingId === finding.findingId);
    if (stored?.suggestedPatch === undefined) continue;
    const path = finding.path as string;
    const withhold = (reason: string): void => {
      withheld.push({ findingId: finding.findingId, path, line: finding.line as number, reason });
    };
    const patch = suggestedPatchOf(stored.suggestedPatch);
    if (patch === null) {
      withhold('the recorded patch is malformed');
      continue;
    }
    if (unixLines(patch.replacement) === unixLines(patch.original)) {
      withhold('the replacement does not change the lines');
      continue;
    }
    const backing = planned.fixVerified.get(finding);
    if (backing === undefined) {
      withhold('the fix was not verified');
      continue;
    }
    // The challenge step and `reanchor` move a confirmed finding to a corrected
    // line, or another file; the patch range does not move with it.
    const source = stored.suggestedPatchSource;
    if (source === undefined || source.path !== path) {
      withhold(`anchor moved: the patch was written for ${source?.path ?? 'another location'}`);
      continue;
    }
    // Two candidates at one location: the block must come from the candidate
    // whose own fix the verifier verified, in this run.
    if (backing.runId !== run.reviewRunId || source.candidateId === null || backing.candidateId !== source.candidateId) {
      withhold('the verified fix belongs to another candidate');
      continue;
    }
    if (patch.end_line !== stored.line) {
      withhold(`anchor moved: the finding is on line ${stored.line} and the patch ends on line ${patch.end_line}`);
      continue;
    }
    let file = files.get(path);
    if (file === undefined) {
      file = fileAtRef(options.client, options.repository, path, head);
      files.set(path, file);
    }
    const text = await file;
    if (text === null) {
      withhold('the file could not be read at the head');
      continue;
    }
    if (linesAt(text, patch.start_line, patch.end_line - patch.start_line + 1) !== unixLines(patch.original)) {
      withhold('the lines at the head are not the patch original');
      continue;
    }
    suggestions.set(finding, patch);
  }
  return { suggestions, withheld };
}

/**
 * The CI state without the checks the thread already names (#488). A heads-up
 * line is a point like a finding: a check another reviewer or a bot raised is
 * left out, and a line left with no check is dropped. A thread that cannot be
 * read leaves the state as it was, so the line is kept.
 */
async function ciNotOnThread(
  options: { client: GitHubClient; repository: string; pullNumber: number },
  ci: CiState,
  policy: VerdictPolicy,
): Promise<Pick<CiState, 'state' | 'failed' | 'rerun'>> {
  if (ciAnnotations(ci, policy).length === 0) return ci;
  let comments: ThreadComment[];
  let me: string;
  try {
    const login = await tokenLogin(options.client);
    // Without our own login the tool's heads-up lines cannot be told from
    // another author's, so the line is kept.
    if (login === undefined) return ci;
    me = login.toLowerCase();
    comments = (await readThread({ repository: options.repository, pullNumber: options.pullNumber, client: options.client })).comments;
  } catch {
    return ci;
  }
  const isOwn = (comment: ThreadComment): boolean => comment.author.toLowerCase() === me;
  const open = (entries: readonly CiEntry[]): CiEntry[] => entries.filter((entry) => threadRaisesCheck(entry.name, comments, isOwn) === null);
  return { state: ci.state, failed: open(ci.failed), rerun: open(ci.rerun) };
}

/**
 * Who a change the cap holds for a person is escalated to (docs/adr/0012
 * amendment): the first `review.human_review.route` entry the run matches, by
 * the pull request's changed paths, the run's structural signals, its labels
 * or its lenses; else, under `route_fallback: codeowners`, the owners
 * CODEOWNERS at the base commit names for the files that tripped the cap.
 * GETs only, and only when a rule needs them. A lookup, never a model's choice.
 */
async function escalate(
  options: VerdictOptions,
  run: RunDetail,
  complexity: ComplexityAssessment,
  reasons: string[],
): Promise<Escalation | null> {
  const config = options.escalation;
  if (config === undefined || (config.route.length === 0 && config.fallback === null)) return null;
  let changed: string[] | null = null;
  const changedPaths = async (): Promise<string[]> =>
    (changed ??= (await readChangedPaths(options.client, options.repository, options.pullNumber, options.head.toLowerCase())).paths);
  const routed = matchRoute(config.route, {
    paths: config.route.some((route) => route.kind === 'paths') ? await changedPaths() : [],
    signals: firedSignals(run.structure),
    labels: run.labels,
    lenses: (run.lenses ?? []).map((lens) => lens.id),
  });
  if (routed !== null || config.fallback === null) return routed;

  // The base the pull request merges into now, so the change cannot name its own owners.
  const { data } = await options.client.get<{ base?: { sha?: unknown } }>(`/repos/${options.repository}/pulls/${options.pullNumber}`);
  const base = typeof data?.base?.sha === 'string' ? data.base.sha : '';
  const read = await readCodeowners(options.client, options.repository, base);
  if (read.kind !== 'found') {
    reasons.push(`no route named an owner, and CODEOWNERS ${read.kind === 'missing' ? 'is not at the base' : `at the base could not be read (${read.detail})`}`);
    return null;
  }
  const tripped = trippedPaths(complexity, run.structure);
  const owners = codeownersFallback(read.entries, tripped.length > 0 ? tripped : await changedPaths());
  if (owners.length === 0) {
    reasons.push('no route named an owner, and CODEOWNERS names no login or team for the files that raised the change');
    return null;
  }
  return { owners, rule: FALLBACK_RULE };
}

/**
 * Computes the verdict, read-only (`RV verdict`, and the first half of `RV post`).
 *
 * Head and CI are read live, never taken from an earlier preview.
 */
export async function computeVerdict(
  options: VerdictOptions,
): Promise<{
  exitCode: number;
  output: VerdictOutput;
  run: RunDetail | null;
  /** For `post`: the findings, and whether CI capped the event, which the sent audit row records. */
  planned?: PlannedFindings;
  cappedByCi?: boolean;
}> {
  const head = options.head.toLowerCase();
  if (!SHA.test(head)) return refusal(options.head, '--head must be the full commit sha the review read');

  const run = recordedRun(options, head);
  if (typeof run === 'string') return refusal(head, run);

  // The Action never approves (#554): its token may not, by GitHub's default, and an
  // approval from a workflow is no person's. Its approval posts as a COMMENT with the findings.
  const fromAction = run.provenance?.origin === 'action';
  const policy = verdictPolicy(fromAction ? { ...options.policy, neverApprove: true } : options.policy);
  const planned = planFindings(options.review, run, (id) => runDetail(options.db, id), policy.minPostedTier);

  const actual = await readHead(options.client, options.repository, options.pullNumber);
  const headMoved = actual !== head;
  const ci = headMoved
    ? null
    : await readCi(options.client, options.repository, head, options.gateChecks ?? [], options.now ?? Date.now(), options.ciRules ?? {});

  const complexity = pullRequestComplexity(run, (id) => runDetail(options.db, id));
  const needsHuman = complexity?.level === 'high';
  // A narrower scope read only the commits since an earlier review, so that
  // review's findings on other lines are not in this one (#534).
  const narrower = run.scope?.kind === 'incremental' || run.scope?.kind === 'interdiff';
  const openEarlier = narrower && !headMoved && planned.mapped === 'APPROVE' ? await openEarlierFindings(options, run) : [];

  const lookupReasons: string[] = [];
  const carriedReviewUrl =
    !headMoved && policy.carryApprovalOnUnchanged ? await carriedApproval(options, run, lookupReasons) : null;

  // The file list is read only when a path list is set and the answer could
  // still change the event: a path hold only turns an APPROVE into a COMMENT,
  // and never_approve or a carry has already settled that. Under the defaults
  // no request is made, and a list that did not load holds without one.
  const pathRule =
    policy.malformedApprovalPaths !== null || policy.neverApprovePaths.length > 0 || policy.onlyApprovePaths.length > 0;
  const mayApprove = !headMoved && planned.mapped === 'APPROVE' && !policy.neverApprove && carriedReviewUrl === null;
  const pathHold =
    pathRule && mayApprove
      ? approvalPathHold(
          policy.malformedApprovalPaths === null
            ? await readChangedPaths(options.client, options.repository, options.pullNumber, head)
            : { paths: [], truncated: false },
          policy,
        )
      : null;

  const decision = decide({
    mapped: planned.mapped,
    headMoved,
    ci: ci?.state ?? null,
    rerun: ci?.rerun,
    failed: ci?.failed,
    recheck: options.recheck === true,
    heldBackApproval: planned.heldBackApproval,
    needsHuman,
    uncoveredCarry: run.carry?.covered === false,
    openEarlier,
    carriedReviewUrl,
    approvalPathHold: pathHold?.reason ?? null,
    policy,
  });
  decision.reasons.push(...lookupReasons);
  if (ci !== null && decision.annotations.length > 0) {
    const open = await ciNotOnThread(options, ci, policy);
    decision.annotations = open.failed.length + open.rerun.length === 0 ? [] : ciAnnotations(open, policy);
  }
  // Only a missing assessment is worth saying: a normal one changes nothing.
  if (complexity === null) decision.reasons.push('no complexity assessment was recorded for this run');
  // Whenever the cap is in force for the change, whatever the findings map to: the approval is still a person's.
  let escalation: Escalation | null = null;
  if (needsHuman && policy.capApproval && !headMoved && complexity !== null) {
    // A failed read names nobody and says so; it never stops the verdict, which does not depend on it.
    escalation = await escalate(options, run, complexity, decision.reasons).catch((error: unknown) => {
      decision.reasons.push(`nobody was named for the escalation: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
      return null;
    });
  }
  // An approval replaces a request for changes, so only an approval that is
  // going ahead leaves none standing. Looked for on every other verdict, not
  // only one capped for a human: a re-review that found only a minor posts a
  // COMMENT, which leaves the owner's earlier request blocking (#455). Without
  // an owner it is skipped quietly, except where the cap made it expected.
  const staleRequestChanges =
    !(decision.event === 'APPROVE' && decision.action !== 'refuse') && (needsHuman || (options.owner ?? '') !== '')
      ? await staleRequest(options, planned, decision.reasons)
      : null;

  let payload: ReviewPayload | null = null;
  let preview: string | null = null;
  let key: string | null = null;
  let alreadyInline = 0;
  let withheldSuggestions: WithheldSuggestion[] = [];
  let evidenceBlocks = 0;
  if (decision.action === 'post' && decision.event !== null) {
    const checked = policy.suggestions ? await checkedSuggestions(options, run, planned, head) : null;
    withheldSuggestions = checked?.withheld ?? [];
    const full = buildPayload({
      head,
      event: decision.event,
      planned,
      bodyFindings: run.bodyFindings,
      ...(checked === null ? {} : { suggestions: checked.suggestions }),
      // One plain summary line whichever cap applies: CI first, then a held
      // finding or an uncovered carry, then policy, then complexity. None of
      // them names human review or the carry in the posted body. A path hold
      // alone ends the line with its fixed sentence, which names the setting
      // and never a path.
      cappedBy: decision.cappedByCi
        ? 'ci'
        : planned.heldBackApproval || ((run.carry?.covered === false || openEarlier.length > 0) && planned.mapped === 'APPROVE')
          ? 'held'
          : decision.cappedByPolicy
            ? 'policy'
            : needsHuman && policy.capApproval && planned.mapped === 'APPROVE'
              ? 'complexity'
              : null,
      ...(decision.cappedByPolicy && !policy.neverApprove && pathHold !== null ? { pathHold: pathHold.posted } : {}),
    });
    // Keyed on the whole review, so the same review is refused a second time
    // even once its comments are all on the pull request. Annotations are left
    // out: they follow CI, and a CI change must not make the same review of
    // the same head a second post.
    key = idempotencyKey(options.repository, options.pullNumber, full);
    // A comment already posted on this head, by an earlier COMMENT while CI
    // was red, is not posted again when the approval follows.
    const sent = sentInline(options.db, options.repository, options.pullNumber, head);
    const unsent = full.comments.filter((comment) => !sent.has(commentSignature(comment)));
    alreadyInline = full.comments.length - unsent.length;
    // After the key and the filter, so a run keys and signs the same with the
    // block on and off, as the scope block and annotations do.
    const evidence = policy.evidenceBlock ? withEvidenceBlocks(unsent, planned, policy) : { comments: unsent, blocks: 0 };
    evidenceBlocks = evidence.blocks;
    // The guide before the scope block, so the block's trailer stays the last
    // line before any CI annotation; both after the key, so toggling either
    // keeps it.
    let body = full.body;
    if (policy.readingGuide) body = withScopeBlock(body, readingGuide(run));
    if (policy.scopeBlock) body = withScopeBlock(body, scopeBlock(run, planned, policy));
    // After the key, as the blocks are: who is asked follows config and CODEOWNERS, not the review.
    if (escalation !== null) body = withScopeBlock(body, escalationLine(escalation));
    payload = { ...full, body: withAnnotations(body, decision.annotations), comments: evidence.comments };
    preview = renderPreview({
      repository: options.repository,
      pullNumber: options.pullNumber,
      payload,
      held: planned.held,
      belowTier: planned.belowTier,
      alreadyInline,
      withheldSuggestions,
    });
  }

  return {
    exitCode: decision.exitCode,
    run,
    planned,
    cappedByCi: decision.cappedByCi,
    output: {
      event: decision.event,
      action: decision.action,
      reasons: decision.reasons,
      head: { expected: head, actual },
      ci,
      run: run.reviewRunId,
      held: planned.held,
      belowTier: planned.belowTier.map((finding) => ({
        findingId: finding.findingId,
        severity: finding.severity,
        path: finding.path,
        line: finding.line,
        reason: `below verdict.min_posted_tier (${policy.minPostedTier})`,
      })),
      complexity,
      humanReviewNote: humanReviewNote(complexity),
      wouldHaveEvent: needsHuman ? planned.mapped : null,
      wouldHaveSummary: needsHuman ? wouldHaveSummary(planned) : null,
      staleRequestChanges,
      annotations: decision.annotations,
      carriedReviewUrl: decision.carriedReviewUrl,
      cappedByPolicy: decision.cappedByPolicy,
      payload,
      alreadyInline,
      key,
      preview,
      withheldSuggestions,
      evidenceBlocks,
      escalation,
    },
  };
}

export interface PostOptions extends VerdictOptions {
  /**
   * Builds the writer from an allowlist. The allowlist is the recorded run's
   * repository: having reviewed that pull request is the consent to post to
   * it, and a flag on the command line is not.
   */
  writerFor: (allowlist: string[]) => ReviewWriter;
  /** Given per invocation. There is no setting that implies it. */
  confirm: boolean;
  /** The event the user saw in the preview and confirmed. */
  event?: string | undefined;
  /** `writes.github_posting_enabled`. */
  postingEnabled: boolean;
  /** `writes.labels_enabled`: a sent review is followed by the labels its run suggested (docs/adr/0046). Off unless true. */
  labelsEnabled?: boolean | undefined;
  /** `writes.request_reviewers_enabled`: a sent review is followed by a request for the escalation's owners. Off unless true. */
  requestReviewersEnabled?: boolean | undefined;
  /** `--recheck-thread`; `verdict.recheck_thread_before_post` turns it on too. */
  recheckThread?: boolean | undefined;
}

/** A finding in the payload that someone else raised on the thread while the review ran. */
export interface RaisedFinding {
  path: string | null;
  line: number | null;
  raisedBy: string;
  commentUrl: string | null;
}

export interface PostOutput {
  status: 'sent' | 'refused' | 'failed' | 'carried';
  reasons: string[];
  key: string | null;
  verdict: VerdictOutput | null;
  /** The measured-precision gate: reported with every post, binding on none (docs/adr/0010). */
  postCheck: GateResult;
  review?: { id: number | null; url: string | null; state: string | null };
  error?: { status: number | null; message: string };
  /** The scope is unchanged and the owner's approval stands: nothing was sent (docs/adr/0028). */
  carried?: true;
  reviewUrl?: string;
  /** Set with exit 8, when the thread re-read just before sending found a finding someone else raised. */
  refused?: 'thread-changed';
  findings?: RaisedFinding[];
  /** Under `writes.labels_enabled`: the suggested labels added after the review was sent, or why they were not. */
  labels?: { added: string[] } | { failed: string[]; error: string };
  /**
   * Under `writes.request_reviewers_enabled`: the escalation's owners asked to
   * review, split as GitHub takes them, or why they were not. `leftOut` names a
   * team of another organisation, which a slug cannot ask for, and the author.
   */
  reviewers?: { requested: { reviewers: string[]; team_reviewers: string[] }; leftOut: string[] } | { failed: string[]; error: string; leftOut: string[] };
}

/** The candidates the run was recorded with, as `check-candidates` read them; malformed ones are skipped. */
export function recordedCandidates(db: Database, runId: string): Candidate[] {
  const row = db.prepare('SELECT candidates_json FROM review_runs WHERE review_run_id = ?').get(runId) as
    | { candidates_json: string | null }
    | undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(row?.candidates_json ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry, index) => {
    // A held candidate was never posted, so it must not stand for a finding.
    if ((entry as { held?: unknown } | null)?.held === true) return [];
    try {
      // Only the claim is compared here. A re-anchored candidate's patch no
      // longer ends at its line, which must not cost it the comparison.
      const { suggested_patch: _patch, ...rest } = entry as RawCandidate;
      return [normaliseCandidate(rest, index)];
    } catch {
      return [];
    }
  });
}

/** Shortest colleague text that counts as pasted from this tool's own review. */
const PASTED_TEXT_MIN = 40;

/**
 * The payload's findings that someone other than the token's user raised on
 * the pull request after the run was recorded, read fresh just before sending
 * (docs/adr/0028). The thread is read as `thread` reads it, and a finding is
 * matched on its candidate's claim and failure mode with the rule
 * `check-candidates --thread` drops a repeat by, so a point is a repeat here
 * exactly when it would have been one there. GET only.
 */
async function commentsSinceRun(
  options: { client: GitHubClient; repository: string; pullNumber: number },
  run: RunDetail,
): Promise<{ comment: ThreadComment; url: string | null }[]> {
  const login = await tokenLogin(options.client);
  if (login === undefined) throw new Error('GitHub did not say whose token this is');
  const me = login.toLowerCase();

  const { comments } = await readThread({ repository: options.repository, pullNumber: options.pullNumber, client: options.client });
  const mine = new Set(comments.filter((c) => c.author.toLowerCase() === me && c.id !== undefined).map((c) => c.id));
  const started = Date.parse(run.createdAt);
  // A comment quoting this tool's own text is not a point someone else raised.
  const squash = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();
  const ownTexts = comments.filter((c) => c.author.toLowerCase() === me).map((c) => squash(c.body));
  return comments
    .filter((comment) => comment.author.toLowerCase() !== me)
    .map((comment) => ({ ...comment, body: comment.body.split('\n').filter((line) => !/^\s*>/.test(line)).join('\n') }))
    .filter((comment) => {
      const text = squash(comment.body);
      // A short comment can occur inside the tool's text by chance, so only a pasted passage counts.
      return text !== '' && !(text.length >= PASTED_TEXT_MIN && ownTexts.some((own) => own.includes(text)));
    })
    // Earlier comments were in front of `check-candidates` already.
    .filter((comment) => comment.createdAt === undefined || !(Date.parse(comment.createdAt) <= started))
    // A reply in a thread this tool started answers it, often by quoting it.
    .filter((comment) => comment.inReplyTo === undefined || !mine.has(comment.inReplyTo))
    // Each citation in a review body or conversation comment stands for that
    // comment, so it is expanded one comment at a time to keep its link.
    .flatMap((comment) => citedLocations([comment]).map((located) => ({ comment: located, url: comment.url ?? null })));
}

/** The findings, and the CI checks a heads-up line names, that the comments since the run already say (#488). */
async function raisedByOthers(
  options: { client: GitHubClient; repository: string; pullNumber: number; db: Database },
  run: RunDetail,
  findings: readonly ReviewFinding[],
  checks: readonly CiEntry[] = [],
): Promise<RaisedFinding[]> {
  if (findings.length === 0 && checks.length === 0) return [];
  const thread = await commentsSinceRun(options, run);
  if (thread.length === 0) return [];

  const candidates = recordedCandidates(options.db, run.reviewRunId);
  const raised: RaisedFinding[] = [];
  // A heads-up line is checked like a finding: a check someone named since
  // the run was recorded is a repeat (#488).
  for (const check of checks) {
    const match = thread.find((entry) => threadRaisesCheck(check.name, [entry.comment]) !== null);
    if (match !== undefined) raised.push({ path: null, line: null, raisedBy: match.comment.author, commentUrl: match.url });
  }
  for (const finding of findings) {
    if (finding.path === null || finding.severity === null) continue;
    // shortcut: a finding whose candidate was not recorded is matched on its
    // rendered prose; record --candidates always supplies one in the pipeline.
    const candidate: Candidate = candidates.find((c) => c.path === finding.path && c.line === finding.line) ?? {
      candidateId: finding.findingId ?? `${finding.path}:${finding.line ?? ''}`,
      path: finding.path,
      // A finding with no line is compared with every comment on its file:
      // no comment line is ever within the window of NaN, nor outside it.
      line: finding.line ?? Number.NaN,
      category: 'posted',
      severity: finding.severity,
      claim: finding.prose,
      failureMode: '',
      evidence: [],
      suggestedFix: null,
      fixConfidence: null,
      technicalConfidence: 0,
    };
    // A baseline claim (#598) is not a repeat of the one comment it was made from.
    const match = thread.find((entry) => (candidate.baselineCommentId === undefined || entry.comment.id !== candidate.baselineCommentId) && alreadySaidOnThread(candidate, [entry.comment]) !== null);
    if (match !== undefined) {
      raised.push({ path: finding.path, line: finding.line, raisedBy: match.comment.author, commentUrl: match.url });
    }
  }
  return raised;
}

/**
 * Why a key may not be sent again, or null when it may.
 *
 * Sent is final. So is an attempt whose outcome is unknown: no outcome was
 * recorded, or the request failed without a definite answer from GitHub (a
 * network error or a 5xx), because the review may have been created anyway and
 * a retry is then a second review. A 4xx is GitHub saying no, so another
 * attempt is safe.
 *
 * The prefix names the write: `review_post_` for a review, `review_reply_`
 * for a reply under one of its comments (docs/adr/0035). Both keep the rows
 * `<prefix>attempted`, `<prefix>sent` and `<prefix>failed`.
 */
export function keyBlocked(db: Database, key: string, prefix = 'review_post_'): string | null {
  const rows = db
    .prepare(
      `SELECT audit_id, action, metadata_json FROM audit_events
       WHERE action LIKE ? AND json_extract(metadata_json, '$.key') = ?`,
    )
    .all(`${prefix}%`, key) as { audit_id: string; action: string; metadata_json: string }[];

  const parsed = rows.map((row) => ({ id: row.audit_id, action: row.action, meta: JSON.parse(row.metadata_json) as Record<string, unknown> }));
  if (parsed.some((row) => row.action === `${prefix}sent`)) {
    return prefix === 'review_post_' ? 'this exact review of this head was already sent' : 'a reply on this thread was already sent';
  }
  for (const attempt of parsed.filter((row) => row.action === `${prefix}attempted`)) {
    const outcome = parsed.find(
      (row) => (row.action === `${prefix}sent` || row.action === `${prefix}failed`) && row.meta['attempt'] === attempt.id,
    );
    if (outcome === undefined || outcome.meta['uncertain'] === true) {
      return 'an earlier attempt with this key got no definite answer from GitHub and may have posted; check the pull request';
    }
  }
  return null;
}

/**
 * Checks the key and records the attempt as one step. Two posts of the same
 * review started together would otherwise both pass the check before either
 * wrote its attempt. The action names the write, as `keyBlocked`'s prefix does.
 */
export function claimKey(
  db: Database,
  key: string,
  subject: { type: string; id: string },
  metadata: Record<string, unknown>,
  action: 'review_post_attempted' | 'review_reply_attempted' = 'review_post_attempted',
): string | { blocked: string } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const blocked = keyBlocked(db, key, action.slice(0, -'attempted'.length));
    if (blocked !== null) {
      db.exec('ROLLBACK');
      return { blocked };
    }
    const attempt = recordAudit(db, action, subject, { key, ...metadata });
    db.exec('COMMIT');
    return attempt;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * The labels `review.label_rules` suggested for the run, added once the review
 * is sent and only under `writes.labels_enabled` (docs/adr/0046). A failure is
 * audited and reported, never a failed post: the review is already on GitHub.
 */
async function addSuggestedLabels(
  options: PostOptions,
  writer: ReviewWriter,
  subject: { type: string; id: string },
  labels: readonly string[],
): Promise<PostOutput['labels'] | null> {
  if (options.labelsEnabled !== true || labels.length === 0) return null;
  try {
    await writer.addLabels(options.repository, options.pullNumber, [...labels]);
    recordAudit(options.db, 'review_post_labels_added', subject, { labels });
    return { added: [...labels] };
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    recordAudit(options.db, 'review_post_labels_failed', subject, { labels, message });
    return { failed: [...labels], error: message };
  }
}

/**
 * The escalation's owners requested as reviewers, once the review is sent and
 * only under `writes.request_reviewers_enabled` (docs/adr/0012 amendment). As
 * with labels, a failure is audited and reported, never a failed post.
 */
async function requestEscalationReviewers(
  options: PostOptions,
  writer: ReviewWriter,
  subject: { type: string; id: string },
  escalation: Escalation | null,
): Promise<PostOutput['reviewers'] | null> {
  if (options.requestReviewersEnabled !== true || escalation === null) return null;
  let request = { reviewers: [] as string[], team_reviewers: [] as string[] };
  let leftOut: string[] = [];
  try {
    // GitHub refuses the whole request when it names the author, whom CODEOWNERS often lists.
    const { data } = await options.client.get<{ user?: { login?: unknown } }>(`/repos/${options.repository}/pulls/${options.pullNumber}`);
    const author = typeof data?.user?.login === 'string' ? data.user.login.toLowerCase() : null;
    ({ leftOut, ...request } = reviewerRequest(options.repository, escalation.owners.filter((owner) => owner.toLowerCase() !== author)));
    leftOut.push(...escalation.owners.filter((owner) => owner.toLowerCase() === author));
    if (request.reviewers.length + request.team_reviewers.length === 0) throw new Error('no owner can be requested on this pull request');
    // Only the lists that name someone, so the body is exactly what the writer admits.
    await writer.requestReviewers(options.repository, options.pullNumber, {
      ...(request.reviewers.length === 0 ? {} : { reviewers: request.reviewers }),
      ...(request.team_reviewers.length === 0 ? {} : { team_reviewers: request.team_reviewers }),
    });
    recordAudit(options.db, 'review_post_reviewers_requested', subject, { ...request, rule: escalation.rule, leftOut });
    return { requested: request, leftOut };
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    recordAudit(options.db, 'review_post_reviewers_failed', subject, { ...request, rule: escalation.rule, leftOut, message });
    return { failed: [...escalation.owners], error: message, leftOut };
  }
}

/**
 * Submits the review (`RV post`).
 *
 * Every refusal happens before the request and is audited; nothing here
 * retries. The idempotency key is written as attempted before the request, so
 * a crash or timeout leaves a record that blocks a blind second send.
 */
export async function postReview(options: PostOptions): Promise<{ exitCode: number; output: PostOutput }> {
  const subject = { type: 'pull_request', id: subjectId(options.repository, options.pullNumber) };
  // Reported, not enforced: verification is the gate for a finding, and the
  // measurement stays visible on every post.
  const postCheck = evaluatePostingGate(options.db, options.postingEnabled);

  const refuse = (
    exitCode: number,
    reasons: string[],
    verdict: VerdictOutput | null,
    key: string | null,
    extra: Pick<PostOutput, 'refused' | 'findings'> = {},
  ): { exitCode: number; output: PostOutput } => {
    recordAudit(options.db, 'review_post_refused', subject, {
      reasons,
      key,
      head: options.head,
      event: verdict?.event ?? null,
      ...extra,
    });
    return { exitCode, output: { status: 'refused', reasons, key, verdict, postCheck, ...extra } };
  };

  if (!options.postingEnabled) {
    return refuse(2, [POSTING_OFF], null, null);
  }
  if (options.confirm && !REVIEW_EVENTS.includes(options.event as ReviewEvent)) {
    return refuse(
      2,
      [`--confirm needs --event ${REVIEW_EVENTS.join('|')}, the event shown in the preview`],
      null,
      null,
    );
  }

  let computed: Awaited<ReturnType<typeof computeVerdict>>;
  try {
    computed = await computeVerdict({ ...options, recheck: false });
  } catch (error) {
    return refuse(1, [`could not read the pull request or its CI: ${error instanceof Error ? error.message : String(error)}`], null, null);
  }
  const { exitCode, run } = computed;
  let verdict = computed.output;
  if (verdict.action === 'carry' && verdict.carriedReviewUrl !== null && run !== null) {
    if (run.repository === null || run.repository.toLowerCase() !== options.repository.toLowerCase()) {
      return refuse(2, [`run ${run.reviewRunId} reviewed ${run.repository ?? 'no repository'}, not ${options.repository}`], verdict, null);
    }
    // Only a confirmed post is an outcome worth recording; without one this is a preview.
    if (options.confirm) {
      recordAudit(options.db, 'review_carried', subject, {
        repository: options.repository,
        pull: options.pullNumber,
        head: verdict.head.expected,
        reviewUrl: verdict.carriedReviewUrl,
      });
    }
    return {
      exitCode: 0,
      output: { status: 'carried', carried: true, reviewUrl: verdict.carriedReviewUrl, reasons: verdict.reasons, key: null, verdict, postCheck },
    };
  }
  if (verdict.action !== 'post' || verdict.payload === null || verdict.key === null || run === null) {
    return refuse(exitCode === 0 ? 2 : exitCode, verdict.reasons, verdict, null);
  }

  const policy = verdictPolicy(options.policy);
  let payload = verdict.payload;
  const key = verdict.key;
  const blocked = keyBlocked(options.db, key);
  if (blocked !== null) return refuse(2, [blocked], verdict, key);

  if (!options.confirm) {
    return refuse(2, ['no --confirm: nothing is posted without one, per post'], verdict, key);
  }
  // The confirmation was given for one event. CI or the head can change it
  // between the preview and the send, and an approval nobody saw is not one
  // anybody gave.
  if (payload.event !== options.event) {
    return refuse(
      3,
      [`the event is now ${payload.event}, not the ${String(options.event)} that was confirmed; preview it again`],
      verdict,
      key,
    );
  }
  if (run.repository === null || run.repository.toLowerCase() !== options.repository.toLowerCase()) {
    return refuse(2, [`run ${run.reviewRunId} reviewed ${run.repository ?? 'no repository'}, not ${options.repository}`], verdict, key);
  }

  // Someone may have made one of these points while the review ran; posting
  // it again would talk over them. Before the approval's re-read, so that
  // re-read stays the last thing between confirmation and sending.
  if (options.recheckThread === true || policy.recheckThreadBeforePost) {
    const inPayload = (finding: ReviewFinding): boolean =>
      payload.comments.some((comment) => comment.path === finding.path && comment.line === finding.line);
    const findings = computed.planned === undefined
      ? []
      : [...computed.planned.inline.filter(inPayload), ...computed.planned.unanchored];
    let raised: RaisedFinding[];
    // The checks the body's heads-up lines name, so a later comment about one is a repeat too.
    const named = [...(verdict.ci?.failed ?? []), ...(verdict.ci?.rerun ?? [])].filter((entry) =>
      verdict.annotations.some((line) => line.includes(`\`${safeCheckName(entry.name)}\``)),
    );
    try {
      raised = await raisedByOthers(options, run, findings, named);
    } catch (error) {
      return refuse(1, [`could not re-read the thread before sending: ${error instanceof Error ? error.message : String(error)}`], verdict, key);
    }
    if (raised.length > 0) {
      return refuse(
        8,
        [`${raised.length} finding${raised.length === 1 ? ' was' : 's were'} raised on the thread by someone else during the review; nothing was sent`],
        verdict,
        key,
        { refused: 'thread-changed', findings: raised },
      );
    }
  }

  // An approval is the one event that can unblock a merge, so its two guards
  // are read again at the moment of sending rather than trusted from above.
  // Before the attempt is recorded, so a failed re-read leaves no attempt
  // without an outcome behind it.
  if (payload.event === 'APPROVE') {
    let reread: { head: string | null; ci: CiState };
    try {
      reread = {
        head: await readHead(options.client, options.repository, options.pullNumber),
        ci: await readCi(options.client, options.repository, payload.commit_id, options.gateChecks ?? [], options.now ?? Date.now(), options.ciRules ?? {}),
      };
    } catch (error) {
      return refuse(1, [`could not re-read head and CI before approving: ${error instanceof Error ? error.message : String(error)}`], verdict, key);
    }
    if (reread.head !== payload.commit_id) {
      return refuse(3, ['the pull request head moved before sending; review the new head'], verdict, key);
    }
    if (!ciAllowsApproval(reread.ci.state, policy)) {
      return refuse(
        reread.ci.state === 'pending' ? 4 : reread.ci.state === 'needs-rerun' ? 6 : 5,
        [`CI turned ${reread.ci.state} before sending; not approving`],
        { ...verdict, ci: reread.ci },
        key,
      );
    }
    // The note has to describe the CI the approval is sent on. The key does
    // not cover it, so it stays the same.
    const open = await ciNotOnThread(options, reread.ci, policy);
    const annotations = open.failed.length + open.rerun.length === 0 ? [] : ciAnnotations(open, policy);
    if (annotations.join('\n') !== verdict.annotations.join('\n')) {
      payload = { ...payload, body: replaceAnnotations(payload.body, verdict.annotations, annotations) };
      verdict = {
        ...verdict,
        ci: reread.ci,
        annotations,
        payload,
        preview: renderPreview({
          repository: options.repository,
          pullNumber: options.pullNumber,
          payload,
          held: verdict.held,
          belowTier: verdict.belowTier,
          alreadyInline: verdict.alreadyInline,
          withheldSuggestions: verdict.withheldSuggestions,
        }),
      };
    }
  }

  const claimed = claimKey(options.db, key, subject, {
    head: payload.commit_id,
    event: payload.event,
    comments: payload.comments.length,
    run: run.reviewRunId,
    // Whether the posted comments carried the evidence block, so outcomes can be split by it.
    evidenceBlocks: verdict.evidenceBlocks,
  });
  if (typeof claimed !== 'string') return refuse(2, [claimed.blocked], verdict, key);
  const attempt = claimed;

  try {
    const writer = options.writerFor([run.repository]);
    const review = await writer.submitReview(options.repository, options.pullNumber, payload);
    recordAudit(options.db, 'review_post_sent', subject, {
      key,
      attempt,
      head: payload.commit_id,
      event: payload.event,
      inline: payload.comments.map(commentSignature),
      // The queue finds a COMMENT posted only because CI was red by this.
      cappedByCi: computed.cappedByCi === true,
      reviewId: review.id,
      url: review.htmlUrl,
    });
    const labels = await addSuggestedLabels(options, writer, subject, run.suggestedLabels);
    const reviewers = await requestEscalationReviewers(options, writer, subject, verdict.escalation);
    return {
      exitCode: 0,
      output: {
        status: 'sent',
        reasons: verdict.reasons,
        key,
        verdict,
        postCheck,
        review: { id: review.id, url: review.htmlUrl, state: review.state },
        ...(labels === null ? {} : { labels }),
        ...(reviewers === null ? {} : { reviewers }),
      },
    };
  } catch (error) {
    const status = error instanceof GitHubError ? error.status : null;
    const message = error instanceof Error ? error.message : String(error);
    recordAudit(options.db, 'review_post_failed', subject, {
      key,
      attempt,
      status,
      message: message.slice(0, 300),
      // Refused in code before any request, or GitHub answered with a 4xx: not
      // sent. Anything else may have been.
      uncertain: !(
        error instanceof WriteViolation ||
        error instanceof NotAllowlisted ||
        error instanceof AuthError ||
        (status !== null && status < 500)
      ),
    });
    return {
      exitCode: 1,
      output: { status: 'failed', reasons: [message], key, verdict, postCheck, error: { status, message } },
    };
  }
}
