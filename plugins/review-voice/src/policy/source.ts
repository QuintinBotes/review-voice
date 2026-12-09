import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GitHubError, type GitHubClient } from '../github/client.ts';
import { listDirectory, readTextFile } from '../github/contents.ts';
import { dataDirectory } from '../store/paths.ts';

/**
 * A team policy repository (#594 parts b and c, docs/adr/0049). Its
 * `policies/` and `lenses/` are fetched read-only at a pinned commit, and only
 * a commit whose merged pull request a maintainer approved is taken. The
 * snapshot is kept under the data directory, so `loadConfig` and `lenses`,
 * which read files, use the last approved one.
 */

/** `identity.policy_source`, `policy_ref` and `policy_maintainers`, from trusted configuration only. */
export interface PolicySource {
  repository: string;
  /** A branch, tag or commit; null is the default branch's head. */
  ref: string | null;
  /** Logins and `org/team` slugs whose approving review makes a policy commit the team's. */
  maintainers: string[];
}

export interface PolicySnapshot {
  repository: string;
  ref: string;
  sha: string;
  /** The merged pull request that introduced the commit, and the maintainer who approved it. */
  pull: number;
  approvedBy: string;
  fetchedAt: string;
  files: string[];
  /** Where the fetched files are on disk. */
  root: string;
}

/** The directories of the policy repository that are read; `profiles/` has no file format yet. */
export const POLICY_SOURCE_DIRECTORIES = ['policies', 'lenses'] as const;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_DEPTH = 3;
const SHA = /^[0-9a-f]{40}$/;

const lower = (value: string): string => value.toLowerCase();

function sourceDirectory(repository: string, dataDir: string): string {
  const [owner, repo] = repository.split('/');
  return join(dataDir, 'policy-source', owner!, repo!);
}

/** The last approved snapshot of `repository`, or null when none was fetched. */
export function readSnapshot(repository: string, dataDir = dataDirectory()): PolicySnapshot | null {
  const dir = sourceDirectory(repository, dataDir);
  const current = join(dir, 'current.json');
  if (!existsSync(current)) return null;
  try {
    const record = JSON.parse(readFileSync(current, 'utf8')) as Partial<PolicySnapshot>;
    if (typeof record.sha !== 'string' || !SHA.test(record.sha) || lower(record.repository ?? '') !== lower(repository)) return null;
    return {
      repository: record.repository!,
      ref: String(record.ref ?? ''),
      sha: record.sha,
      pull: Number(record.pull),
      approvedBy: String(record.approvedBy ?? ''),
      fetchedAt: String(record.fetchedAt ?? ''),
      files: Array.isArray(record.files) ? record.files.filter((file): file is string => typeof file === 'string') : [],
      root: join(dir, record.sha),
    };
  } catch {
    return null;
  }
}

interface RawPull {
  number?: number;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  base?: { ref?: string } | null;
  head?: { sha?: string } | null;
  user?: { login?: string } | null;
}

interface RawReview {
  state?: string;
  commit_id?: string | null;
  user?: { login?: string } | null;
}

interface RawPullCommit {
  author?: { login?: string } | null;
  committer?: { login?: string } | null;
}

/** The maintainers as lower-cased logins, each team's members read once. */
async function maintainerLogins(client: GitHubClient, maintainers: readonly string[]): Promise<Set<string>> {
  const logins = new Set<string>();
  for (const entry of maintainers) {
    if (!entry.includes('/')) {
      logins.add(lower(entry));
      continue;
    }
    const [org, slug] = entry.split('/');
    const members = await client.paginate<{ login?: string }>(`/orgs/${org}/teams/${slug}/members?per_page=100`, 1000);
    for (const member of members) if (typeof member.login === 'string') logins.add(lower(member.login));
  }
  return logins;
}

/** Whether `ref` names a branch of the repository; a commit sha or a tag does not. */
async function isBranch(client: GitHubClient, repository: string, ref: string): Promise<boolean> {
  if (SHA.test(ref)) return false;
  try {
    await client.get<unknown>(`/repos/${repository}/git/ref/heads/${ref.split('/').map(encodeURIComponent).join('/')}`);
    return true;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return false;
    throw error;
  }
}

/**
 * The merged pull request whose merge commit is `sha` (into `branch`, when the
 * ref is a branch) and the maintainer whose standing review approved its final
 * head, or why there is none. A login's standing review is its latest that is
 * neither pending nor a plain comment, as GitHub counts it; it counts only on
 * the head that was merged, and never from anyone who wrote or committed a
 * commit of the pull request.
 */
async function approval(client: GitHubClient, source: PolicySource, sha: string, branch: string | null): Promise<{ pull: number; approvedBy: string } | string> {
  const { data } = await client.get<RawPull[]>(`/repos/${source.repository}/commits/${sha}/pulls`);
  const merged = (Array.isArray(data) ? data : []).find(
    (pull) => typeof pull.number === 'number' && typeof pull.merged_at === 'string' && pull.merge_commit_sha === sha && (branch === null || pull.base?.ref === branch),
  );
  if (merged === undefined) {
    return `${source.repository}@${sha.slice(0, 7)} is not the merge of a pull request${branch === null ? '' : ` into ${branch}`}, so no maintainer approved it`;
  }
  const head = merged.head?.sha;
  if (typeof head !== 'string' || !SHA.test(head)) return `pull request #${merged.number} of ${source.repository} named no head commit`;
  const maintainers = await maintainerLogins(client, source.maintainers);
  const writers = new Set([lower(merged.user?.login ?? '')]);
  for (const commit of await client.paginate<RawPullCommit>(`/repos/${source.repository}/pulls/${merged.number}/commits?per_page=100`, 250)) {
    for (const login of [commit.author?.login, commit.committer?.login]) if (typeof login === 'string') writers.add(lower(login));
  }
  const standing = new Map<string, RawReview>();
  for (const review of await client.paginate<RawReview>(`/repos/${source.repository}/pulls/${merged.number}/reviews?per_page=100`, 1000)) {
    const login = lower(review.user?.login ?? '');
    if (!maintainers.has(login) || writers.has(login) || review.state === 'PENDING' || review.state === 'COMMENTED') continue;
    standing.set(login, review);
  }
  const approver = [...standing].find(([, review]) => review.state === 'APPROVED' && review.commit_id === head)?.[0];
  if (approver === undefined) {
    return `pull request #${merged.number} of ${source.repository} has no approving review of its merged head from identity.policy_maintainers who did not write it`;
  }
  return { pull: merged.number!, approvedBy: approver };
}

/** Every file under the policy directories at `sha`, bounded in count, size and depth; `full` is false when the count cap stopped it. */
async function fetchFiles(client: GitHubClient, repository: string, sha: string): Promise<{ files: Map<string, string>; full: boolean }> {
  const files = new Map<string, string>();
  let full = true;
  const walk = async (path: string, depth: number): Promise<void> => {
    for (const entry of (await listDirectory(client, repository, path, sha)) ?? []) {
      if (files.size >= MAX_FILES) {
        full = false;
        return;
      }
      if (entry.type === 'dir' && depth < MAX_DEPTH) await walk(entry.path, depth + 1);
      if (entry.type !== 'file' || entry.size > MAX_FILE_BYTES || entry.path.split('/').includes('..')) continue;
      const text = await readTextFile(client, repository, entry.path, sha);
      if (text !== null) files.set(entry.path, text);
    }
  };
  for (const directory of POLICY_SOURCE_DIRECTORIES) await walk(directory, 1);
  return { files, full };
}

/**
 * Resolves the pinned ref to a commit, checks a maintainer approved the pull
 * request that introduced it, and keeps its files as the current snapshot. On
 * any refusal the last approved snapshot stays current and the reason is
 * returned. Reads only, through a client allowlisted to the policy repository.
 */
export async function fetchPolicySource(
  client: GitHubClient,
  source: PolicySource,
  now: Date = new Date(),
  dataDir = dataDirectory(),
): Promise<{ snapshot: PolicySnapshot; fetched: boolean; warnings: string[] } | { error: string }> {
  if (source.maintainers.length === 0) return { error: 'identity.policy_maintainers names nobody, so no policy commit can be approved' };
  let ref = source.ref;
  let branch: string | null = null;
  if (ref === null) {
    const { data } = await client.get<{ default_branch?: string }>(`/repos/${source.repository}`);
    if (typeof data.default_branch !== 'string') return { error: `${source.repository} named no default branch` };
    ref = data.default_branch;
    branch = ref;
  } else if (await isBranch(client, source.repository, ref)) {
    branch = ref;
  }
  const { data: commit } = await client.get<{ sha?: string }>(`/repos/${source.repository}/commits/${encodeURIComponent(ref)}`);
  const sha = commit.sha;
  if (typeof sha !== 'string' || !SHA.test(sha)) return { error: `${ref} of ${source.repository} did not resolve to a commit` };

  const current = readSnapshot(source.repository, dataDir);
  if (current !== null && current.sha === sha && current.ref === ref) return { snapshot: current, fetched: false, warnings: [] };

  const approved = await approval(client, source, sha, branch);
  if (typeof approved === 'string') {
    return { error: `${approved}; ${current === null ? 'no team policy applies' : `keeping ${current.sha.slice(0, 7)}, the last approved commit`}` };
  }

  const { files, full } = await fetchFiles(client, source.repository, sha);
  const warnings = full ? [] : [`${source.repository}@${sha.slice(0, 7)} has more than ${MAX_FILES} files under ${POLICY_SOURCE_DIRECTORIES.join('/ and ')}/; only the first ${MAX_FILES} were read`];
  const dir = sourceDirectory(source.repository, dataDir);
  for (const [path, text] of files) {
    const target = join(dir, sha, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  mkdirSync(join(dir, sha), { recursive: true });
  const snapshot: PolicySnapshot = { repository: source.repository, ref, sha, ...approved, fetchedAt: now.toISOString(), files: [...files.keys()].sort(), root: join(dir, sha) };
  // Written last and renamed into place, so a fetch that stops partway leaves the last approved snapshot current.
  writeFileSync(join(dir, 'current.json.tmp'), `${JSON.stringify({ ...snapshot, root: undefined }, null, 2)}\n`);
  renameSync(join(dir, 'current.json.tmp'), join(dir, 'current.json'));
  return { snapshot, fetched: true, warnings };
}
