/**
 * Why a pull request is in the queue (docs/adr/0026). `discovered` is the
 * relevance discovery source (docs/adr/0038): it is never a configured
 * `queue.sources` value, since `queue.relevance.discover` governs it, so it
 * is not in QUEUE_SOURCES below.
 */
export type QueueSource = 'requested' | 'assigned' | 'team' | 'follow-up' | 'dismissed' | 'discovered';

export const QUEUE_SOURCES: readonly QueueSource[] = ['requested', 'assigned', 'team', 'follow-up', 'dismissed'];

/** The submitted review states `skip.reviewed_at_head_by` can match (#593). */
export type ReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';

export const REVIEW_STATES: readonly ReviewState[] = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'];

/** One "someone already reviewed this head" skip rule; `approved_at_head_by` is the one with `states: [APPROVED]` and no teams. */
export interface ReviewedAtHeadBy {
  logins: string[];
  /** `org/slug`; every member but the author and the owner counts as a reviewer. */
  teams: string[];
  states: ReviewState[];
  sources: QueueSource[];
}

export interface QueueSkipConfig {
  /** Exact logins, matched case-insensitively. */
  authors: string[];
  /** Regular expressions, matched case-insensitively against the author's login. */
  authorPatterns: string[];
  /** A pattern-matched or Bot author is let through when it requested the owner personally. */
  allowBotsWhenRequested: boolean;
  /** Skipped when any assignee is one of these logins. */
  assignedTo: string[];
  /** Skipped when one of `logins` approved the current head, for entries from one of `sources`. */
  approvedAtHeadBy: { logins: string[]; sources: QueueSource[] };
  /** Skipped when a listed login or team member left a review in one of `states` at the current head (#593). Absent means off. */
  reviewedAtHeadBy?: ReviewedAtHeadBy;
  drafts: boolean;
}

/**
 * The deterministic relevance check (docs/adr/0038). Present only when
 * `queue.relevance` is configured; absent, the queue behaves as before.
 */
export interface RelevanceConfig {
  /** `org/slug`; CODEOWNERS owners are matched as `@org/slug`. Default: `queue.teams`. */
  teams: string[];
  /** Share (0..1) of changed lines in team-owned files that makes a pull request relevant. */
  minOwnedShare: number;
  /** Globs; owned files matching one contribute no owned lines to the share. */
  ignoreOwnedPaths: string[];
  /** Globs; any changed file matching one is a signal. */
  paths: string[];
  /** Regular expressions, matched case-insensitively against added lines. */
  addedLinePatterns: string[];
  /** Logins; the pull request's author being one is a signal. */
  authors: string[];
  /** Words matched case-insensitively, whole word, against title and description. */
  keywords: string[];
  /** Recent unrequested pull requests to surface; absent means no discovery. */
  discover?: { updatedWithinHours: number; maxPulls: number };
}

/** The figures `queue.rank.weights` weighs (#593 part c). */
export const RISK_FIGURES = ['lines', 'decision_points', 'sensitive_paths', 'removed_controls', 'age_days'] as const;
export type RiskFigure = (typeof RISK_FIGURES)[number];
export type RiskWeights = Record<RiskFigure, number>;

/** Removed controls and sensitive paths weigh double; age only breaks near ties. */
export const DEFAULT_RISK_WEIGHTS: RiskWeights = { lines: 1, decision_points: 1, sensitive_paths: 2, removed_controls: 2, age_days: 0.5 };

export interface QueueConfig {
  sources: QueueSource[];
  /** `org/slug`; each adds a `team` search. */
  teams: string[];
  maxPerPass: number;
  followUpDays: number;
  /** A teammate's `review-voice` check run still in progress after this many minutes is no claim (docs/adr/0048); absent, DEFAULT_CLAIM_TTL_MINUTES. */
  claimTtlMinutes?: number;
  /** `queue --include-claimed`: list a claimed pull request as REVIEW, with the claim as its note (docs/adr/0048). */
  includeClaimed?: boolean;
  skip: QueueSkipConfig;
  /** The relevance check (docs/adr/0038); absent means off. */
  relevance?: RelevanceConfig;
  /**
   * Hold a pull request as `wait` until one of `logins` submits a review at
   * its head, for at most `maxWaitMinutes` after the head commit (#593).
   * Absent means off.
   */
  waitForReviewsFrom?: { logins: string[]; maxWaitMinutes: number };
  /**
   * Rank what this pass would review by a risk score instead of age, with the
   * planned mode and lenses beside each entry (#593 part c). Absent means off:
   * oldest first, and no file list is read.
   */
  rank?: { weights: RiskWeights };
}

export const DEFAULT_MAX_WAIT_MINUTES = 90;
export const DEFAULT_CLAIM_TTL_MINUTES = 60;

export const DEFAULT_MIN_OWNED_SHARE = 0.2;
export const DEFAULT_DISCOVER_UPDATED_WITHIN_HOURS = 24;
export const DEFAULT_DISCOVER_MAX_PULLS = 50;

/** A relevance configuration with only the defaults, for the `relevance` command's trial run. */
export function defaultRelevanceConfig(teams: readonly string[] = []): RelevanceConfig {
  return {
    teams: [...teams],
    minOwnedShare: DEFAULT_MIN_OWNED_SHARE,
    ignoreOwnedPaths: [],
    paths: [],
    addedLinePatterns: [],
    authors: [],
    keywords: [],
  };
}

export const DEFAULT_AUTHOR_PATTERNS: readonly string[] = ['\\[bot\\]$', '-bot$', '^renovate', '^dependabot'];

export function defaultQueueConfig(): QueueConfig {
  return {
    sources: ['requested', 'assigned', 'follow-up', 'dismissed'],
    teams: [],
    maxPerPass: 20,
    followUpDays: 30,
    skip: {
      authors: [],
      authorPatterns: [...DEFAULT_AUTHOR_PATTERNS],
      allowBotsWhenRequested: true,
      assignedTo: [],
      approvedAtHeadBy: { logins: [], sources: ['team'] },
      drafts: true,
    },
  };
}
