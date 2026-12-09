import type { GitHubClient, SearchSource } from '../github/client.ts';
import type { Database } from '../store/db.ts';
import { CLAIM_CHECK_NAME, claimLabelLogin, claimLogin } from '../github/writer.ts';
import { DEFAULT_CLAIM_TTL_MINUTES, type QueueConfig, type QueueSource, type ReviewedAtHeadBy } from './config.ts';
import { rankEntry, type EntryRisk, type LensCache, type RankContext } from './rank.ts';
import { checkRelevance, type RelevancePull, type RelevanceSignal } from './relevance.ts';
import { lastSentAtHead, recentlyReviewedPulls, runRecordedAtHead } from './store.ts';

export type { QueueSource } from './config.ts';

export type QueueAction =
  /**
   * `note`: `waited-out` when a `wait_for_reviews_from` login did not review in
   * time (#593); `claimed-by <login>` under `--include-claimed`, and `claims not
   * read` when the check runs could not be read (docs/adr/0048); joined by `; `.
   */
  | { kind: 'review'; note?: string }
  /** Another login's `review-voice` check run claims the head: listed, not reviewed, rechecked next pass (docs/adr/0048). */
  | { kind: 'claimed'; login: string }
  /** No review from any of `logins` at the head yet: listed, not reviewed, rechecked next pass (#593). */
  | { kind: 'wait'; logins: string[] }
  | { kind: 'verdict-only' }
  | { kind: 'recheck-ci' }
  | { kind: 'skip'; rule: string; reasons?: string[] }
  /** A discovered pull request that concerns the team: listed, never reviewed or recorded (docs/adr/0038). */
  | { kind: 'surface'; signals: RelevanceSignal[] };

export interface QueueEntry {
  repository: string;
  pull: number;
  head: string;
  author: string;
  sources: QueueSource[];
  action: QueueAction;
  createdAt: string;
  /** The relevance check's owned share, when it ran for this entry; null when it could not be told (docs/adr/0038). */
  ownedShare?: number | null;
  /** With `queue.rank`, a review entry's risk score, its parts, and the mode and lenses a review would plan (#593). */
  risk?: EntryRisk;
}

export interface QueueResult {
  entries: QueueEntry[];
  /** `review` entries past `max_per_pass`, in queue order. */
  notReached: QueueEntry[];
  outsideAllowlist: number;
  truncated: boolean;
}

export interface QueueDeps {
  client: GitHubClient;
  db: Database;
  config: QueueConfig;
  /** The authenticated user's login. */
  me: string;
  now: Date;
  /** `watch.max_attempts_per_head`: a head the watcher failed this often is left out (docs/adr/0027). */
  maxAttemptsPerHead?: number;
  /**
   * The allowlist entries discovery searches, one scope each (docs/adr/0038).
   * Absent, the client's own entries are used.
   */
  allowlist?: string[];
  /** The review settings `queue.rank` plans each entry with; absent, the defaults (#593). */
  rankContext?: Omit<RankContext, 'weights'>;
}

/** One pass's deps, with team membership and each repository's lenses read at most once (#593). */
interface PassDeps extends QueueDeps {
  teamMembers: Map<string, Promise<Set<string>>>;
  lenses: LensCache;
}

interface RawPull {
  state?: string;
  draft?: boolean;
  created_at?: string;
  title?: string;
  body?: string | null;
  head?: { sha?: string };
  base?: { sha?: string; ref?: string };
  labels?: { name?: unknown }[] | null;
  user?: { login?: string; type?: string } | null;
  assignees?: { login?: string }[] | null;
}

interface RawReview {
  state?: string;
  commit_id?: string | null;
  submitted_at?: string | null;
  user?: { login?: string } | null;
}

interface Candidate {
  repository: string;
  pull: number;
  sources: Set<QueueSource>;
  /** The head the latest recorded run read, for a follow-up candidate. */
  followUpFrom?: string;
  /** Its reviews, read at most once. */
  reviews?: Promise<RawReview[]>;
}

const SOURCE_ORDER: QueueSource[] = ['requested', 'assigned', 'team', 'follow-up', 'dismissed', 'discovered'];
const MAX_REVIEWS = 1000;

const lower = (value: string): string => value.toLowerCase();

function reviewsOf(client: GitHubClient, repository: string, pull: number): Promise<RawReview[]> {
  return client.paginate<RawReview>(`/repos/${repository}/pulls/${pull}/reviews?per_page=100`, MAX_REVIEWS);
}

function candidateReviews(client: GitHubClient, candidate: Candidate): Promise<RawReview[]> {
  candidate.reviews ??= reviewsOf(client, candidate.repository, candidate.pull);
  return candidate.reviews;
}

/** The lower-cased logins of one `org/slug` team, read once per pass. */
function teamMembers(deps: PassDeps, team: string): Promise<Set<string>> {
  let members = deps.teamMembers.get(lower(team));
  if (members === undefined) {
    const [org, slug] = team.split('/');
    members = deps.client
      .paginate<{ login?: string }>(`/orgs/${org}/teams/${slug}/members?per_page=100`, MAX_REVIEWS)
      .then((users) => new Set(users.map((user) => lower(user.login ?? '')).filter((login) => login !== '')));
    deps.teamMembers.set(lower(team), members);
  }
  return members;
}

/**
 * The pull requests that need the owner's review, with skip rules applied
 * (docs/adr/0026). Reads GitHub search, each candidate pull request and the
 * local store; writes nothing.
 */
export async function buildQueue(queueDeps: QueueDeps): Promise<QueueResult> {
  const deps: PassDeps = { ...queueDeps, teamMembers: new Map(), lenses: new Map() };
  const { client, db, config, me } = deps;
  const candidates = new Map<string, Candidate>();
  let outsideAllowlist = 0;
  let truncated = false;

  const add = (repository: string, pull: number, source: QueueSource): Candidate => {
    const key = `${lower(repository)}#${pull}`;
    let candidate = candidates.get(key);
    if (candidate === undefined) {
      candidate = { repository, pull, sources: new Set() };
      candidates.set(key, candidate);
    }
    candidate.sources.add(source);
    return candidate;
  };

  const search = async (source: SearchSource) => {
    const result = await client.searchPullRequests(source);
    outsideAllowlist += result.outsideAllowlist;
    truncated ||= result.truncated;
    return result.pullRequests;
  };

  const enabled = new Set(config.sources);
  if (enabled.has('requested')) for (const pr of await search('requested')) add(pr.repository, pr.number, 'requested');
  if (enabled.has('assigned')) for (const pr of await search('assigned')) add(pr.repository, pr.number, 'assigned');
  if (enabled.has('team')) {
    for (const team of config.teams) {
      for (const pr of await search(`team:${team}`)) add(pr.repository, pr.number, 'team');
    }
  }
  if (enabled.has('dismissed')) {
    for (const pr of await search('reviewed')) {
      if (await latestOwnReviewDismissed(client, pr.repository, pr.number, me)) add(pr.repository, pr.number, 'dismissed');
    }
  }
  if (enabled.has('follow-up')) {
    const since = new Date(deps.now.getTime() - config.followUpDays * 86_400_000).toISOString();
    for (const recent of recentlyReviewedPulls(db, since)) {
      // A store row is not consent: only a repository still in the allowlist is read.
      if (!client.allows(recent.repository)) continue;
      add(recent.repository, recent.pull, 'follow-up').followUpFrom = recent.head;
    }
  }

  const listed: QueueEntry[] = [];
  for (const candidate of candidates.values()) {
    const entry = await classify(deps, candidate);
    if (entry !== null) listed.push(entry);
  }

  if (config.relevance?.discover !== undefined) {
    const found = await discover(deps, new Set(candidates.keys()));
    outsideAllowlist += found.outsideAllowlist;
    truncated ||= found.truncated;
    listed.push(...found.entries);
  }

  // Ranked, the riskiest review first and every other entry after them;
  // otherwise oldest first. Ties fall to repository and number either way.
  // A review whose file list could not be read (mode null) comes before every
  // scored one: its risk is unknown, so it fails toward review.
  const order = (entry: QueueEntry): number => (entry.risk === undefined ? -1 : entry.risk.mode === null ? 2 : entry.risk.score);
  listed.sort(
    (a, b) =>
      (config.rank === undefined ? a.createdAt.localeCompare(b.createdAt) : order(b) - order(a)) ||
      a.repository.localeCompare(b.repository) ||
      a.pull - b.pull,
  );

  const entries: QueueEntry[] = [];
  const notReached: QueueEntry[] = [];
  let reviews = 0;
  for (const entry of listed) {
    if (entry.action.kind === 'review') {
      if (reviews >= config.maxPerPass) {
        notReached.push(entry);
        continue;
      }
      reviews += 1;
    }
    entries.push(entry);
  }

  return { entries, notReached, outsideAllowlist, truncated };
}

/** Whether the authenticated user's latest submitted review on this pull request was dismissed. */
async function latestOwnReviewDismissed(client: GitHubClient, repository: string, pull: number, me: string): Promise<boolean> {
  const own = (await reviewsOf(client, repository, pull)).filter(
    (review) => lower(review.user?.login ?? '') === lower(me) && review.state !== 'PENDING',
  );
  return own.at(-1)?.state === 'DISMISSED';
}

/** The entry for one candidate, or null when it is not listed at all. */
async function classify(deps: PassDeps, candidate: Candidate): Promise<QueueEntry | null> {
  const { client, db } = deps;
  const { data: pull } = await client.get<RawPull>(`/repos/${candidate.repository}/pulls/${candidate.pull}`);
  const head = pull.head?.sha;
  if (pull.state !== 'open' || typeof head !== 'string' || head.length === 0) return null;

  // A follow-up is a pull request whose head moved since its latest run.
  if (candidate.followUpFrom !== undefined && lower(candidate.followUpFrom) === lower(head)) {
    candidate.sources.delete('follow-up');
    if (candidate.sources.size === 0) return null;
  }

  const sources = SOURCE_ORDER.filter((source) => candidate.sources.has(source));
  const sent = lastSentAtHead(db, candidate.repository, candidate.pull, head, deps.maxAttemptsPerHead);
  if (sent !== null && !sent.cappedByCi) return null;

  const author = pull.user?.login ?? '';
  let ownedShare: number | null | undefined;
  const entry = (action: QueueAction): QueueEntry => ({
    repository: candidate.repository,
    pull: candidate.pull,
    head,
    author,
    sources,
    action,
    createdAt: pull.created_at ?? '',
    ...(ownedShare === undefined ? {} : { ownedShare }),
  });

  const rule = await skipRule(deps, candidate, pull, head, sources);
  if (rule !== null) return entry({ kind: 'skip', rule });
  if (sent !== null) return entry({ kind: 'recheck-ci' });
  if (runRecordedAtHead(db, candidate.repository, candidate.pull, head)) return entry({ kind: 'verdict-only' });

  // Relevance last, after every cheaper rule, and only for a candidate that
  // is here by team request alone: a personal request, an assignment, a
  // follow-up or a dismissal is never filtered by it (docs/adr/0038). A
  // verdict-only or CI recheck above already had its review decided, so
  // it is not re-decided here either.
  if (deps.config.relevance !== undefined && sources.length === 1 && sources[0] === 'team') {
    const relevance = await checkRelevance({
      client,
      config: deps.config.relevance,
      repository: candidate.repository,
      pull: candidate.pull,
      pullRequest: relevancePullOf(pull),
    });
    ownedShare = relevance.ownedShare;
    if (!relevance.relevant) return entry({ kind: 'skip', rule: 'relevance', reasons: relevance.reasons });
  }

  // Waiting last: only a pull request this pass would review waits, and it
  // writes nothing, so the watcher reads it again next pass (#593).
  const wait = deps.config.waitForReviewsFrom;
  if (wait !== undefined && wait.logins.length > 0) {
    const wanted = wait.logins.map(lower);
    const reviewed = (await candidateReviews(client, candidate)).some(
      (review) =>
        wanted.includes(lower(review.user?.login ?? '')) &&
        review.state !== 'PENDING' &&
        lower(review.commit_id ?? '') === lower(head),
    );
    if (!reviewed) {
      // The wait runs from the head commit's committer date, one read only for
      // a waiting pull request; the pull request's own updated_at moves on every
      // comment, so a busy one would never time out. Unreadable means waited out,
      // so a failed read can only lead to a review, never to waiting for ever.
      const commit = await client
        .get<{ commit?: { committer?: { date?: string } } }>(`/repos/${candidate.repository}/commits/${head}`)
        .then(({ data }) => data, () => null);
      // The author sets the committer date: one more than five minutes ahead
      // (clock skew aside) is treated as unreadable, or it would wait for ever.
      const waited = deps.now.getTime() - Date.parse(commit?.commit?.committer?.date ?? '');
      if (waited >= -5 * 60_000 && waited < wait.maxWaitMinutes * 60_000) return entry({ kind: 'wait', logins: wait.logins });
      return ranked(deps, pull, await claimed(deps, candidate.repository, candidate.pull, pull, head, entry, ['waited-out']));
    }
  }
  return ranked(deps, pull, await claimed(deps, candidate.repository, candidate.pull, pull, head, entry, []));
}

/** A review entry with its risk when `queue.rank` is on (#593 part c); every other entry as it is. */
async function ranked(deps: PassDeps, pull: RawPull, entry: QueueEntry): Promise<QueueEntry> {
  const weights = deps.config.rank?.weights;
  if (weights === undefined || entry.action.kind !== 'review') return entry;
  const labels = (pull.labels ?? []).map((label) => label?.name).filter((name): name is string => typeof name === 'string');
  const risk = await rankEntry(
    deps.client,
    { ...deps.rankContext, weights },
    deps.lenses,
    { repository: entry.repository, pull: entry.pull, createdAt: entry.createdAt, baseRef: pull.base?.ref || null, labels },
    deps.now,
  );
  return { ...entry, risk };
}

interface RawCheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
  started_at?: string | null;
  output?: { title?: string | null } | null;
}

interface RawTimelineEvent {
  event?: string;
  created_at?: string;
  label?: { name?: string } | null;
}

/**
 * The entry for a pull request this pass would review, unless another login
 * claims it (docs/adr/0048). Its `review-voice` check run at the head claims
 * it when in progress and started inside `claim_ttl_minutes`, or completed
 * other than cancelled. Failing that, a `review-voice:claimed-by:<login>`
 * label, the claim of a token that may not create check runs, claims it when
 * the issue timeline says it was added inside the TTL; the timeline is read
 * only for a pull request that carries such a label. A failed read is no
 * claim, with a note, so it can only lead to a review.
 */
async function claimed(
  deps: PassDeps,
  repository: string,
  number: number,
  pull: RawPull,
  head: string,
  entry: (action: QueueAction) => QueueEntry,
  notes: string[],
): Promise<QueueEntry> {
  const review = (): QueueEntry => entry(notes.length === 0 ? { kind: 'review' } : { kind: 'review', note: notes.join('; ') });
  const claim = (login: string): QueueEntry => {
    if (!deps.config.includeClaimed) return entry({ kind: 'claimed', login });
    notes.push(`claimed-by ${login}`);
    return review();
  };
  const ttl = (deps.config.claimTtlMinutes ?? DEFAULT_CLAIM_TTL_MINUTES) * 60_000;
  try {
    const { data } = await deps.client.get<{ check_runs?: RawCheckRun[] }>(
      `/repos/${repository}/commits/${head}/check-runs?check_name=${CLAIM_CHECK_NAME}&filter=all&per_page=100`,
    );
    for (const run of data.check_runs ?? []) {
      const login = run.name === CLAIM_CHECK_NAME ? claimLogin(run.output?.title ?? '') : null;
      if (login === null || lower(login) === lower(deps.me)) continue;
      const live =
        run.status === 'completed'
          ? run.conclusion !== 'cancelled'
          : deps.now.getTime() - Date.parse(run.started_at ?? '') < ttl;
      if (live) return claim(login);
    }
  } catch {
    notes.push('claims not read');
  }

  const labelled = (pull.labels ?? [])
    .map((label) => label?.name)
    .filter((name): name is string => typeof name === 'string')
    .filter((name) => {
      const login = claimLabelLogin(name);
      return login !== null && lower(login) !== lower(deps.me);
    });
  if (labelled.length === 0) return review();
  // A label carries no time: when it was added comes from the timeline.
  let events: RawTimelineEvent[];
  try {
    events = await deps.client.paginate<RawTimelineEvent>(`/repos/${repository}/issues/${number}/timeline?per_page=100`, 1000);
  } catch {
    notes.push('claim labels not read');
    return review();
  }
  for (const name of labelled) {
    const added = events
      .filter((event) => event.event === 'labeled' && lower(event.label?.name ?? '') === lower(name))
      .map((event) => Date.parse(event.created_at ?? ''))
      .filter((time) => Number.isFinite(time));
    if (added.length > 0 && deps.now.getTime() - Math.max(...added) < ttl) return claim(claimLabelLogin(name)!);
  }
  return review();
}

/** The fields of one read pull request the relevance check takes. */
function relevancePullOf(pull: RawPull): RelevancePull {
  return {
    title: pull.title ?? '',
    body: pull.body ?? '',
    author: pull.user?.login ?? '',
    baseSha: pull.base?.sha ?? '',
  };
}

/**
 * Recently updated open pull requests nobody asked this owner to review,
 * surfaced when they concern the team (docs/adr/0038). Every allowlist
 * entry is one discovery search; at most `max_pulls` pull requests are
 * considered in total. One already in the queue, the owner's own, or one
 * the existing skip rules would skip, is dropped unread any further. A
 * surfaced entry is report-only: it is never a review.
 */
async function discover(
  deps: PassDeps,
  known: ReadonlySet<string>,
): Promise<{ entries: QueueEntry[]; outsideAllowlist: number; truncated: boolean }> {
  const { client, config } = deps;
  const relevance = config.relevance!;
  const discoverConfig = relevance.discover!;
  const updatedSince = new Date(deps.now.getTime() - discoverConfig.updatedWithinHours * 3_600_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  const fresh: { repository: string; number: number }[] = [];
  const seen = new Set<string>(known);
  let outsideAllowlist = 0;
  let truncated = false;
  for (const scope of deps.allowlist ?? client.allowlistEntries()) {
    const result = await client.searchPullRequests(`discovered:${scope}`, { updatedSince });
    outsideAllowlist += result.outsideAllowlist;
    truncated ||= result.truncated;
    for (const found of result.pullRequests) {
      const key = `${lower(found.repository)}#${found.number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(found);
    }
  }

  const entries: QueueEntry[] = [];
  for (const found of fresh.slice(0, discoverConfig.maxPulls)) {
    const { data: pull } = await client.get<RawPull>(`/repos/${found.repository}/pulls/${found.number}`);
    const head = pull.head?.sha;
    if (pull.state !== 'open' || typeof head !== 'string' || head.length === 0) continue;
    const candidate: Candidate = { repository: found.repository, pull: found.number, sources: new Set(['discovered']) };
    if ((await skipRule(deps, candidate, pull, head, ['discovered'])) !== null) continue;
    const result = await checkRelevance({
      client,
      config: relevance,
      repository: found.repository,
      pull: found.number,
      pullRequest: relevancePullOf(pull),
    });
    if (!result.relevant) continue;
    entries.push({
      repository: found.repository,
      pull: found.number,
      head,
      author: pull.user?.login ?? '',
      sources: ['discovered'],
      action: { kind: 'surface', signals: result.signals },
      createdAt: pull.created_at ?? '',
    });
  }
  return { entries, outsideAllowlist, truncated };
}

/** The first skip rule that matches, by its configuration name, or null. */
async function skipRule(
  deps: PassDeps,
  candidate: Candidate,
  pull: RawPull,
  head: string,
  sources: QueueSource[],
): Promise<string | null> {
  const { client, me } = deps;
  const skip = deps.config.skip;
  const author = lower(pull.user?.login ?? '');

  if (author === lower(me)) return 'own';
  if (skip.drafts && pull.draft === true) return 'drafts';
  if (skip.authors.some((login) => lower(login) === author)) return 'authors';

  const botLike =
    lower(pull.user?.type ?? '') === 'bot' ||
    skip.authorPatterns.some((pattern) => new RegExp(pattern, 'i').test(author));
  if (botLike && !(skip.allowBotsWhenRequested && sources.includes('requested'))) return 'author_patterns';

  const assignees = (pull.assignees ?? []).map((assignee) => lower(assignee.login ?? ''));
  if (skip.assignedTo.some((login) => assignees.includes(lower(login)))) return 'assigned_to';

  // `approved_at_head_by` is `reviewed_at_head_by` with `states: [APPROVED]` and no teams (#593).
  const rules: [string, ReviewedAtHeadBy][] = [
    ['approved_at_head_by', { ...skip.approvedAtHeadBy, teams: [], states: ['APPROVED'] }],
  ];
  if (skip.reviewedAtHeadBy !== undefined) rules.push(['reviewed_at_head_by', skip.reviewedAtHeadBy]);
  for (const [name, rule] of rules) {
    if (rule.logins.length + rule.teams.length === 0 || !sources.some((source) => rule.sources.includes(source))) continue;
    const reviewers = new Set(rule.logins.map(lower));
    for (const team of rule.teams) {
      // A teammate is someone else: the author's replies and the owner's own reviews are not a teammate's.
      for (const login of await teamMembers(deps, team)) if (login !== author && login !== lower(me)) reviewers.add(login);
    }
    if (reviewedAtHead(await candidateReviews(client, candidate), reviewers, rule.states, head)) return name;
  }
  return null;
}

/**
 * Whether one of `reviewers` left a review in one of `states` at `head`.
 * APPROVED and CHANGES_REQUESTED follow GitHub's own rule: a login's standing
 * review is its latest one that is neither pending nor a plain comment, so a
 * later request for changes withdraws an earlier approval. A plain comment
 * never changes that standing; it counts on its own when COMMENTED is asked for.
 */
function reviewedAtHead(reviews: RawReview[], reviewers: ReadonlySet<string>, states: readonly string[], head: string): boolean {
  const atHead = (review: RawReview): boolean => lower(review.commit_id ?? '') === lower(head);
  const standing = new Map<string, RawReview>();
  for (const review of reviews) {
    const login = lower(review.user?.login ?? '');
    if (!reviewers.has(login) || review.state === 'PENDING') continue;
    if (review.state !== 'COMMENTED') standing.set(login, review);
    else if (states.includes('COMMENTED') && atHead(review)) return true;
  }
  return [...standing.values()].some((review) => states.includes(review.state ?? '') && atHead(review));
}
