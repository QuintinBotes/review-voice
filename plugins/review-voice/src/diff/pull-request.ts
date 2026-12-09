import { GIT_CHECK_TIMEOUT_MS, GIT_READ_TIMEOUT_MS, gitTimeoutMs, runGit } from '../git-exec.ts';
import { GitHubClient } from '../github/client.ts';
import { remoteRepository } from '../github/host.ts';
import { classify, handEditedCandidates, hasDoNotEditHeader, firstPartyMatcher, isReviewable, languageOf } from './classify.ts';
import { COVERED_EARLIER, excludedReason, FILE_DELETED, NO_PATCH, SAME_AS_BASE_TIP, summariseExclusions } from './exclusions.ts';
import type { ChangedFile, DiffResult } from './acquire.ts';
import { gitFailure, topPathspecs, type ReviewScope } from './incremental.ts';
import { parseHunks } from './hunks.ts';

export interface RawFile {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
  additions?: number;
  deletions?: number;
}

interface RawPull {
  number: number;
  title: string;
  base: { sha: string; ref: string };
  head: { sha: string; ref: string };
  changed_files: number;
  commits: number;
  additions: number;
  deletions: number;
  labels?: unknown;
}

export const STATUS: Record<string, ChangedFile['status']> = {
  added: 'added',
  modified: 'modified',
  removed: 'deleted',
  renamed: 'renamed',
  copied: 'copied',
  changed: 'changed',
};

/** Rebuilds a unified diff header from the per-file patches the API returns. */
export function toUnifiedDiff(file: RawFile): string {
  const previous = file.previous_filename ?? file.filename;
  return [
    `diff --git a/${previous} b/${file.filename}`,
    `--- a/${previous}`,
    `+++ b/${file.filename}`,
    file.patch ?? '',
    '',
  ].join('\n');
}

/**
 * Acquires a pull request's diff through the read-only GitHub client.
 *
 * The repository is passed as the client's allowlist for this call. Naming a
 * pull request in a command IS the consent for reading it - the allowlist
 * exists to govern bulk history ingestion, which happens without per-item
 * consent, and applying it here would demand setup before someone can review
 * one pull request.
 */
/**
 * GitHub's own ceiling for the files endpoint. Fetching up to it costs one
 * request per hundred files and is far cheaper than reviewing a pull request
 * without knowing what is in it.
 */
const GITHUB_MAX_FILES = 3000;

/**
 * Whether a commit is in the local object store, and whether we put it there.
 *
 * Stated rather than assumed. `diff --pr` builds the whole diff from the API
 * and never touches local git, so nothing downstream had grounds to believe
 * `base` or `head` could be read. On a live run the head commit was simply
 * absent: the verifier hit `fatal: bad object` and fell back to reading
 * head-side code from the patch alone, which is the same shape as a guard
 * searching the wrong tree.
 */
export interface RefAvailability {
  base: { sha: string; available: boolean };
  head: { sha: string; available: boolean };
  /**
   * The commit the pull request branched from: `git merge-base base head`.
   * `base` is the base branch's tip, which is not an ancestor of the head once
   * that branch has moved on, so `git diff base head` shows the branch's own
   * changes reversed. Null when either commit is missing or git finds no base.
   */
  mergeBase: string | null;
  /** True only when this call fetched. Never inferred from an exit status. */
  fetched: boolean;
  note: string | null;
}

async function git(args: string[], cwd: string, timeout = GIT_READ_TIMEOUT_MS): Promise<string> {
  return (await runGit(cwd, args, { timeoutMs: gitTimeoutMs(timeout) })).toString('utf8');
}

/** Whether a commit object is present, asked of git rather than assumed. */
async function hasCommit(sha: string, cwd: string): Promise<boolean> {
  try {
    await git(['cat-file', '-e', `${sha}^{commit}`], cwd, GIT_CHECK_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

async function mergeBaseOf(base: string, head: string, cwd: string): Promise<string | null> {
  try {
    return (await git(['merge-base', base, head], cwd, 10_000)).trim() || null;
  } catch {
    // No common ancestor, or a shallow clone too short to find it.
    return null;
  }
}

/** The owner/repo the `origin` remote points at, or null. */
export async function originRepository(cwd: string): Promise<string | null> {
  try {
    const url = (await git(['remote', 'get-url', 'origin'], cwd, 10_000)).trim();
    return remoteRepository(url);
  } catch {
    return null;
  }
}

/**
 * Makes a pull request's commits readable locally, when that is safe.
 *
 * Gated on `origin` actually resolving to the repository under review. Fetching
 * `pull/<n>/head` from an unrelated clone yields plausible commits from the
 * wrong project, which is strictly worse than their absence.
 *
 * Fetches into a namespaced ref so nothing of the user's moves. Review Voice is
 * read-only with respect to working state; writing loose objects and one ref
 * under `refs/review-voice/` is the most this may do.
 */
export async function ensureRefs(options: {
  repository: string;
  pullNumber: number;
  base: string;
  head: string;
  cwd: string;
}): Promise<RefAvailability> {
  const check = async (): Promise<{ base: boolean; head: boolean }> => ({
    base: await hasCommit(options.base, options.cwd),
    head: await hasCommit(options.head, options.cwd),
  });

  let present = await check();
  // After any fetch has refreshed `present`, so refs that arrive by fetch get their merge base.
  const result = async (fetched: boolean, note: string | null): Promise<RefAvailability> => ({
    base: { sha: options.base, available: present.base },
    head: { sha: options.head, available: present.head },
    mergeBase: present.base && present.head ? await mergeBaseOf(options.base, options.head, options.cwd) : null,
    fetched,
    note,
  });

  if (present.base && present.head) return await result(false, null);

  const origin = await originRepository(options.cwd);
  if (origin === null) {
    return await result(false, 'No origin remote resolved, so the pull request commits were not fetched.');
  }
  if (origin.toLowerCase() !== options.repository.toLowerCase()) {
    return await result(
      false,
      `origin is ${origin} but the review is of ${options.repository}, so nothing was fetched. ` +
        'Fetching a pull request from an unrelated clone would supply commits from the wrong project.',
    );
  }

  try {
    await git(
      [
        'fetch',
        '--no-tags',
        '--quiet',
        'origin',
        `pull/${options.pullNumber}/head:refs/review-voice/pr/${options.pullNumber}/head`,
      ],
      options.cwd,
    );
  } catch {
    // Never fatal. A pull request stays reviewable with no network; the
    // availability below simply reports what is actually in the object store.
  }

  present = await check();

  // `pull/<n>/head` brings the base only while it is still an ancestor of the
  // head. Once the base branch moves on, the sha GitHub reports is reachable
  // from no pull ref, and anything that reads the base (`score --base`) fails.
  // Ask for that one commit by sha; it is not fatal for the same reason.
  if (!present.base) {
    try {
      await git(['fetch', '--no-tags', '--quiet', 'origin', options.base], options.cwd);
    } catch {
      // The server may refuse a fetch by sha. The note below says so.
    }
    present = await check();
  }

  if (present.base && present.head) {
    return await result(true, null);
  }

  const missing = [!present.base ? 'base' : null, !present.head ? 'head' : null].filter(Boolean);
  return await result(
    true,
    `The ${missing.join(' and ')} commit could not be made available locally. ` +
      'Reading code at that ref will fail, so evidence from it is unavailable rather than absent.',
  );
}

export interface PullRequestDiff extends DiffResult {
  title: string;
  /** What GitHub says the pull request contains, not what we managed to read. */
  totalChangedFiles: number;
  additions: number;
  deletions: number;
  /** True when files were not fetched. Never silent: see truncationNote. */
  truncated: boolean;
  truncationNote: string | null;
  /** Whether the pull request's commits can actually be read locally. */
  refs: RefAvailability;
  /** Set when most commits are already on the default branch; null when not suspected or not checkable. */
  suspectedWrongBase: SuspectedWrongBase | null;
  /** Set when listed files already match the base tip and were excluded; null when none or not checkable. */
  squashedParentSuspected: SquashedParentSuspected | null;
  /** The pull request's label names, from the same read that names its head (#592). */
  labels: string[];
}

export interface SquashedParentSuspected {
  files: number;
  note: string;
}

/**
 * Listed paths whose head content differs from the base branch tip, or null
 * when that cannot be read. The files endpoint diffs from the merge base, and
 * once a branch this one was stacked on lands as a squash commit that merge
 * base predates it, so the parent's changes are listed as this pull request's.
 */
async function differingFromBaseTip(base: string, head: string, cwd: string): Promise<Set<string> | null> {
  try {
    // Explicit flags so diff.relative or diff.ignoreSubmodules in the user's
    // config cannot hide a path and get a real change excluded.
    const args = ['diff', '--no-ext-diff', '--no-relative', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', base, head];
    return new Set((await git(args, cwd)).split('\0').filter(Boolean));
  } catch {
    return null;
  }
}

export interface SuspectedWrongBase {
  base: string;
  otherBranch: string;
  commits: number;
  alreadyOn: number;
  files: number;
  note: string;
}

/** A pull-request diff with the exact boundary the caller will review. */
export interface ScopedPullRequestDiff extends PullRequestDiff {
  pullNumber: number;
  scope: ReviewScope;
  /** Printed after findings when a clean incremental result would mislead. */
  scopeNote: string | null;
}

/** "the review of <date>" when a run was recorded, else "the review at <sha>". */
function earlierReview(scope: { since: string; priorReviewedAt: string | null }): string {
  return scope.priorReviewedAt === null
    ? `the review at ${scope.since.slice(0, 7)}`
    : `the review of ${scope.priorReviewedAt.slice(0, 10)}`;
}

function scopeNote(scope: Exclude<ReviewScope, { kind: 'full' }>): string {
  switch (scope.kind) {
    case 'incremental':
      return (
        `Reviewed ${scope.commits} commit(s) since ${scope.since.slice(0, 7)}; ` +
        `earlier changes were covered by ${earlierReview(scope)}.`
      );
    case 'unchanged':
      return (
        `No change to this pull request's own diff since ${scope.since.slice(0, 7)}; ` +
        `${earlierReview(scope)} still applies.`
      );
    case 'interdiff':
      // The detail says which conflicted files were cut to their resolution
      // and which were read whole, so a reader knows what the review covered.
      return (
        `Reviewed changes to this pull request's own diff since ${scope.since.slice(0, 7)}; ` +
        `base-branch changes merged in were not reviewed${scope.detail === undefined ? '' : `; ${scope.detail}`}.`
      );
  }
}

function pathsWithHunks(diff: string): Set<string> {
  // The hunk parser decodes paths git quoted, which a header regex would not.
  return new Set([...parseHunks(diff)].filter(([, file]) => file.ranges.length > 0).map(([path]) => path));
}

function fullScopeResult(
  result: PullRequestDiff,
  pullNumber: number,
  scope: Extract<ReviewScope, { kind: 'full' }>,
): ScopedPullRequestDiff {
  return { ...result, pullNumber, scope, scopeNote: null };
}

/**
 * Applies a planned boundary to an already acquired pull-request result.
 *
 * The API's patch remains the authoritative full diff. Only after the planner
 * proved that the local range is safe do we substitute a local patch; if that
 * final read fails, preserving the full patch is safer than returning nothing.
 */
export async function applyReviewScope(
  result: PullRequestDiff,
  pullNumber: number,
  scope: ReviewScope,
  cwd: string,
  readIncrementalDiff: (since: string, head: string, files: string[], cwd: string) => Promise<string> =
    async (since, head, files, root) => {
      const args = ['diff', '--no-ext-diff', '--no-color', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/', since, head, '--', ...topPathspecs(files)];
      try {
        return (await runGit(root, args, { timeoutMs: gitTimeoutMs(GIT_READ_TIMEOUT_MS) })).toString('utf8');
      } catch (error) {
        throw new Error(gitFailure(args, error));
      }
    },
  interdiffPatch: string | null = null,
  /** The files the full read leaves out that changed since the earlier review, as the planner found them. */
  leftOutChanged: readonly string[] = [],
): Promise<ScopedPullRequestDiff> {
  if (scope.kind === 'full') return fullScopeResult(result, pullNumber, scope);

  const fallBack = (detail: string): ScopedPullRequestDiff =>
    fullScopeResult(result, pullNumber, {
      kind: 'full',
      cause: 'compare-unavailable',
      since: scope.since,
      priorRunId: scope.priorRunId,
      detail,
    });

  let diff: string;
  let included: Set<string>;
  if (scope.kind === 'unchanged') {
    diff = '';
    included = new Set();
  } else if (scope.kind === 'interdiff') {
    // Only the planner can produce this patch; without it there is nothing
    // narrower that is known to be safe.
    if (interdiffPatch === null) return fallBack('an interdiff scope came with no interdiff patch');
    diff = interdiffPatch;
    included = new Set(scope.files);
  } else {
    try {
      diff = await readIncrementalDiff(scope.since, result.head, scope.files, cwd);
    } catch (error) {
      // The planner's probes passed, but the final range read can still lose a
      // race with local object cleanup. Do not present an incomplete patch as a
      // narrowed review; retain the API patch and name the uncertainty instead.
      return fallBack(`reading the incremental diff failed: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`);
    }
    included = new Set(scope.files);
  }

  const excludedBecause = `${COVERED_EARLIER} (${scope.since.slice(0, 7)})`;
  const files = result.files.map((file) => {
    if (file.reviewed && !included.has(file.path)) return { ...file, reviewed: false, excludedBecause };
    // A full read skips a deletion, but an interdiff that holds one is the
    // change since the review: counted as unreviewed, a follow-up that only
    // deletes a file would read as nothing to review.
    if (scope.kind === 'interdiff' && file.status === 'deleted' && included.has(file.path)) {
      const { excludedBecause: _skipped, ...rest } = file;
      return { ...rest, reviewed: true };
    }
    return file;
  });
  const hunkPaths = pathsWithHunks(diff);
  const changedLeftOut = new Set(leftOutChanged);
  const reviewedFileCount = files.filter((file) => file.reviewed).length;

  return {
    ...result,
    pullNumber,
    scope,
    scopeNote: scopeNote(scope),
    files,
    reviewedFileCount,
    hunkFileCount: files.filter((file) => file.reviewed && hunkPaths.has(file.path)).length,
    excludedFileCount: files.length - reviewedFileCount,
    // Counted over this scope: the files it reads, and those left out that changed since the earlier review.
    exclusions: summariseExclusions(files.filter((file) => file.reviewed || changedLeftOut.has(file.path))),
    diff,
  };
}

// Suspect a wrong base when at least this many commits, and more than half of
// them, are already on the default branch; the floor keeps tiny PRs quiet.
const WRONG_BASE_MIN_COMMITS = 5;
const WRONG_BASE_MAJORITY = 0.5;

/**
 * A branch cut from the default branch but opened against a release branch
 * carries the default branch's history. Optional read: any failure means
 * "could not check", never a failed diff.
 */
async function detectWrongBase(client: GitHubClient, repository: string, pull: RawPull): Promise<SuspectedWrongBase | null> {
  try {
    if (!Number.isInteger(pull.commits)) return null;
    const { data: repo } = await client.get<{ default_branch?: string }>(`/repos/${repository}`);
    const other = repo.default_branch;
    // From the default branch itself, carrying its history is the point: a
    // promotion, not a mistake.
    if (typeof other !== 'string' || other === '' || pull.base.ref === other || pull.head.ref === other) return null;
    const { data: compare } = await client.get<{ ahead_by?: number }>(
      `/repos/${repository}/compare/${encodeURIComponent(other)}...${pull.head.sha}`,
    );
    if (typeof compare.ahead_by !== 'number') return null;
    const alreadyOn = Math.max(0, pull.commits - compare.ahead_by);
    if (alreadyOn < WRONG_BASE_MIN_COMMITS || alreadyOn <= pull.commits * WRONG_BASE_MAJORITY) return null;
    return {
      base: pull.base.ref,
      otherBranch: other,
      commits: pull.commits,
      alreadyOn,
      files: pull.changed_files,
      note:
        `${alreadyOn} of the pull request's ${pull.commits} commits are already on ${other}, which suggests it was ` +
        `opened against ${pull.base.ref} by mistake (a branch cut from ${other}). Ask about the base before reviewing ` +
        `the whole patch, unless bringing ${other}'s commits into ${pull.base.ref} is the intent.`,
    };
  } catch {
    return null;
  }
}

function squashedParent(files: number, baseRef: string): SquashedParentSuspected | null {
  if (files === 0) return null;
  return {
    files,
    note:
      `${files} listed file(s) already match ${baseRef}'s tip (most likely a squash-merged parent branch, or a ` +
      `change that also landed on ${baseRef}); they are left out.`,
  };
}

export async function acquirePullRequestDiff(options: {
  repository: string;
  pullNumber: number;
  includeGenerated: boolean;
  /** `review.first_party_paths`: globs for paths that are never a vendored dependency. */
  firstPartyPaths?: readonly string[] | undefined;
  maxFiles?: number;
  /** Where to check for, and fetch, the pull request's commits. */
  cwd?: string;
  /** Injectable so a test can stub fetch. */
  client?: GitHubClient;
}): Promise<PullRequestDiff> {
  const client = options.client ?? new GitHubClient({ allowlist: [options.repository] });

  const { data: pull } = await client.get<RawPull>(
    `/repos/${options.repository}/pulls/${options.pullNumber}`,
  );

  // The cap has to sit above classification, not below it. An earlier version
  // fetched 300 files and then filtered: on a pull request that is mostly
  // generated code, that could exhaust the budget before reaching a single
  // source file, and review the wrong part of the change.
  const limit = options.maxFiles ?? GITHUB_MAX_FILES;
  const rawFiles = await client.paginate<RawFile>(
    `/repos/${options.repository}/pulls/${options.pullNumber}/files?per_page=100`,
    limit,
  );

  const truncated = rawFiles.length < pull.changed_files;

  // A generated file with a do-not-edit header that changed alone in its
  // generated directory is a hand edit. Prefer the head content, which holds
  // the header even when the patch does not reach it; with no head commit
  // locally, fall back to the patch's added lines and leave the file excluded
  // when those do not show the header.
  const cwd = options.cwd ?? process.cwd();
  const headLocal = await hasCommit(pull.head.sha, cwd);
  const byName = new Map(rawFiles.map((file) => [file.filename, file]));
  const firstParty = firstPartyMatcher(options.firstPartyPaths ?? []);
  const readHeader = async (path: string): Promise<string | null> => {
    if (headLocal) {
      try {
        return await git(['show', `${pull.head.sha}:${path}`], cwd);
      } catch {
        return null;
      }
    }
    const added = (byName.get(path)?.patch ?? '')
      .split('\n')
      .filter((line) => line.startsWith('+'))
      .map((line) => line.slice(1));
    return added.join('\n');
  };
  const handEdited = new Set<string>();
  const candidates = handEditedCandidates(
    rawFiles.filter((file) => file.status !== 'removed' && file.patch !== undefined).map((file) => file.filename),
    firstParty,
  );
  for (const path of candidates) {
    const header = await readHeader(path);
    if (header !== null && hasDoNotEditHeader(header)) handEdited.add(path);
  }

  const refs = await ensureRefs({
    repository: options.repository,
    pullNumber: options.pullNumber,
    base: pull.base.sha,
    head: pull.head.sha,
    cwd,
  });
  const differing = refs.base.available && refs.head.available ? await differingFromBaseTip(pull.base.sha, pull.head.sha, cwd) : null;
  // A rename is only already merged when neither of its paths differs.
  const sameAsBaseTip = (file: RawFile): boolean =>
    differing !== null && !differing.has(file.filename) && (file.previous_filename === undefined || !differing.has(file.previous_filename));

  const files: ChangedFile[] = rawFiles.map((file) => {
    const cls = classify(file.filename, firstParty);
    const deleted = file.status === 'removed';
    const suspected = handEdited.has(file.filename);
    const merged = sameAsBaseTip(file);
    const reviewed =
      !merged && !deleted && (suspected || isReviewable(file.filename, options.includeGenerated, firstParty)) && file.patch !== undefined;

    let excludedBecause: string | undefined;
    if (!reviewed) {
      if (merged) excludedBecause = SAME_AS_BASE_TIP;
      else if (deleted) excludedBecause = FILE_DELETED;
      else if (file.patch === undefined) excludedBecause = NO_PATCH;
      else excludedBecause = excludedReason(cls);
    }

    return {
      path: file.filename,
      ...(file.previous_filename === undefined ? {} : { previousPath: file.previous_filename }),
      status: STATUS[file.status] ?? 'changed',
      class: cls,
      language: languageOf(file.filename),
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
      reviewed,
      ...(suspected ? { handEditSuspected: true } : {}),
      ...(excludedBecause === undefined ? {} : { excludedBecause }),
    };
  });

  const diff = rawFiles
    .filter((file) => files.find((f) => f.path === file.filename)?.reviewed === true)
    .map(toUnifiedDiff)
    .join('');

  return {
    repositoryRoot: options.repository,
    mode: 'pull-request',
    base: pull.base.sha,
    head: pull.head.sha,
    title: pull.title,
    files,
    reviewedFileCount: files.filter((file) => file.reviewed).length,
    // A pull request file with no patch is already excluded, so every reviewed
    // file here carries a hunk by construction.
    hunkFileCount: files.filter((file) => file.reviewed).length,
    excludedFileCount: files.filter((file) => !file.reviewed).length,
    exclusions: summariseExclusions(files),
    diff,
    totalChangedFiles: pull.changed_files,
    additions: pull.additions,
    deletions: pull.deletions,
    truncated,
    // Reviewing part of a change and presenting it as the whole is the one
    // failure mode a reviewer cannot recover from, because nothing downstream
    // can tell that anything is missing.
    truncationNote: truncated
      ? `Only ${rawFiles.length} of ${pull.changed_files} changed files were read. This review covers part of the change.`
      : null,
    refs,
    suspectedWrongBase: await detectWrongBase(client, options.repository, pull),
    squashedParentSuspected: squashedParent(files.filter((file) => file.excludedBecause === SAME_AS_BASE_TIP).length, pull.base.ref),
    labels: (Array.isArray(pull.labels) ? pull.labels : [])
      .map((label: unknown) => (typeof label === 'object' && label !== null ? (label as { name?: unknown }).name : undefined))
      .filter((name): name is string => typeof name === 'string'),
  };
}
