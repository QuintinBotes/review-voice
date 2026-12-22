import { githubToken } from './auth.ts';
import { apiBaseUrl } from './host.ts';

export class ReadOnlyViolation extends Error {}
export class NotAllowlisted extends Error {}
export class GitHubError extends Error {
  // Written out rather than declared as a parameter property: Node strips
  // types to run TypeScript directly, and parameter properties are syntax it
  // cannot strip. Keeping the source loadable without a build step means tests
  // can import it directly.
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface ClientOptions {
  /** Repositories this client may touch. Empty means none. */
  allowlist: string[];
  /**
   * Accept `owner/*` entries (docs/adr/0026). Only the queue sets it; every
   * other client names its repositories one by one and refuses a glob.
   */
  allowGlobs?: boolean;
  token?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Overridable so tests do not actually sleep. */
  sleep?: (ms: number) => Promise<void>;
}

const REPO_PATH = /^\/repos\/([^/]+\/[^/]+)(\/|$)/;
const SEARCH_PATH = /^\/search(\/|$|\?)/i;
/** GitHub's id form of a repository path, which the allowlist cannot check by name. */
const ID_REPO_PATH = /^\/repositories(\/|$|\?)/i;
/** A dot segment, or an encoded dot, slash or backslash, anywhere in the path. */
const PATH_ESCAPE = /(^|\/)\.\.?(\/|$)|%2e|%2f|%5c|\\/i;

/** An owner, organisation, team slug or repository name as GitHub spells one. */
const GITHUB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A repository name, which unlike an owner may start with a dot (an organisation's `.github`), but is never `.` or `..`. */
const REPOSITORY_NAME = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

/**
 * Why an allowlist entry is not usable, or null when it is. An entry is
 * `owner/repo`, or `owner/*` for every repository of one owner (docs/adr/0026).
 * A glob anywhere else would widen the boundary further than one owner, which
 * is never what a configuration line should do by accident.
 */
export function allowlistEntryProblem(entry: string): string | null {
  const parts = entry.split('/');
  if (entry.includes('*')) {
    if (parts.length === 2 && parts[1] === '*' && GITHUB_NAME.test(parts[0]!)) return null;
    return `"${entry}" is not allowed: the only glob is owner/*, for every repository of one named owner.`;
  }
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return `"${entry}" is not owner/repo or owner/*.`;
  return null;
}

/**
 * The searches the queue may run (docs/adr/0026), the one the approval check
 * runs (docs/adr/0036), and the relevance discovery search (docs/adr/0038):
 * `reverts:<owner>/<repo>#<n>` is the merged pull requests whose body reverts
 * one allowlisted pull request, and `discovered:<owner>/<repo>` (or
 * `discovered:<owner>/*` for an owner glob, searched as an organisation) is
 * the recently updated open pull requests of one allowlisted scope, bounded
 * by the caller's `updatedSince`. The client builds each query itself; no
 * caller text reaches `q`. A team is `team:<org>/<slug>`.
 */
export type SearchSource =
  | 'requested'
  | 'assigned'
  | 'reviewed'
  | `team:${string}`
  | `reverts:${string}`
  | `discovered:${string}`;

export interface SearchedPullRequest {
  /** owner/name, from the result's `repository_url`; always inside the allowlist. */
  repository: string;
  number: number;
}

export interface SearchResult {
  pullRequests: SearchedPullRequest[];
  /** Results dropped, unread, because their repository is outside the allowlist. */
  outsideAllowlist: number;
  /** True when more results exist than the five pages read. */
  truncated: boolean;
}

export interface CodeSearchResult {
  /** Files in the searched repository only, with the `text_matches` fragments GitHub returned. */
  matches: { repository: string; path: string; blob: string; fragments: string[] }[];
  /** True when GitHub has more files than the one page read, or said its results are incomplete. */
  truncated: boolean;
}

/** An identifier, the only code search term the client builds a query from. */
const CODE_SEARCH_TERM = /^[/A-Za-z_$][A-Za-z0-9_$/.-]{2,99}$/;
const CODE_SEARCH_PER_PAGE = 10;

const SEARCH_BASE = 'is:pr is:open draft:false';
const SEARCH_PER_PAGE = 100;
const SEARCH_MAX_PAGES = 5;

/** A UTC instant in the shape a search `updated:>=` bound is allowed to take, and no other caller text. */
const UPDATED_SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function searchQuery(source: SearchSource, allows: (repository: string) => boolean, updatedSince?: string): string {
  if (source === 'requested') return `${SEARCH_BASE} user-review-requested:@me`;
  if (source === 'assigned') return `${SEARCH_BASE} assignee:@me`;
  if (source === 'reviewed') return `${SEARCH_BASE} reviewed-by:@me`;
  if (typeof source === 'string' && source.startsWith('team:')) {
    const [org, slug, ...rest] = source.slice('team:'.length).split('/');
    if (org !== undefined && slug !== undefined && rest.length === 0 && GITHUB_NAME.test(org) && GITHUB_NAME.test(slug)) {
      return `${SEARCH_BASE} team-review-requested:${org}/${slug}`;
    }
  }
  if (typeof source === 'string' && source.startsWith('reverts:')) {
    const match = /^([^/#]+)\/([^/#]+)#([1-9]\d*)$/.exec(source.slice('reverts:'.length));
    if (match !== null && GITHUB_NAME.test(match[1]!) && REPOSITORY_NAME.test(match[2]!) && allows(`${match[1]}/${match[2]}`)) {
      // Not the open base: a revert counts once it has merged. The repository
      // is checked here too, so the query never names one outside the allowlist.
      return `is:pr is:merged repo:${match[1]}/${match[2]} "Reverts ${match[1]}/${match[2]}#${match[3]}" in:body`;
    }
  }
  if (typeof source === 'string' && source.startsWith('discovered:')) {
    const scope = source.slice('discovered:'.length);
    const since = updatedSince !== undefined && UPDATED_SINCE.test(updatedSince) ? ` updated:>=${updatedSince}` : null;
    if (since !== null) {
      const [owner, repo, ...rest] = scope.split('/');
      // Scoped like `reverts:`: the query names only an allowlisted scope,
      // and every result is still filtered against the allowlist below.
      if (owner !== undefined && repo === '*' && rest.length === 0 && GITHUB_NAME.test(owner) && allows(`${owner}/discovery-scope-probe`)) {
        // shortcut: `org:` misses a personal account, pick `user:` or `org:` from the owner type if one is ever allowlisted.
        return `${SEARCH_BASE} org:${owner}${since}`;
      }
      if (
        owner !== undefined && repo !== undefined && rest.length === 0 &&
        GITHUB_NAME.test(owner) && REPOSITORY_NAME.test(repo) && allows(`${owner}/${repo}`)
      ) {
        return `${SEARCH_BASE} repo:${owner}/${repo}${since}`;
      }
    }
  }
  throw new NotAllowlisted(`Refused a search source that is not one Review Voice builds: ${JSON.stringify(source)}.`);
}

/** owner/name from `https://api.github.com/repos/owner/name`, or null. */
function repositoryOf(repositoryUrl: unknown): string | null {
  if (typeof repositoryUrl !== 'string') return null;
  const match = /\/repos\/([^/?#]+)\/([^/?#]+)\/?$/.exec(repositoryUrl);
  return match === null ? null : `${match[1]}/${match[2]}`;
}

/** Either word anywhere refuses the document; a field or comment is no excuse. */
const GRAPHQL_FORBIDDEN = /\b(?:mutation|subscription)\b/i;

/**
 * Each review thread of one pull request: whether it is resolved, by whom, and
 * whether it is outdated, with its comments' ids. The comments' `databaseId`
 * is the REST comment `id`, which is how `diff/thread.ts` joins the two reads.
 */
export const REVIEW_THREADS_QUERY = `query ReviewThreads($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          isOutdated
          resolvedBy { login }
          comments(first: 100) { nodes { databaseId path line } }
        }
      }
    }
  }
}`;

/**
 * The only GraphQL documents this client sends, each with the variables it
 * may be given besides `owner` and `name`, which always come from the
 * allowlisted repository. Matched on the exact text: a document outside this
 * set is refused, however harmless it looks, because a query is what can
 * reach another repository - through `search`, `node`, `viewer` or a
 * repository named in a variable - and only a fixed text rules that out.
 */
const KNOWN_QUERIES = new Map<string, Record<string, (value: unknown) => boolean>>([
  [
    REVIEW_THREADS_QUERY,
    {
      number: (value) => Number.isInteger(value) && (value as number) > 0,
      cursor: (value) => value === null || typeof value === 'string',
    },
  ],
]);

/** `https://api.github.com/graphql`, or `<host>/api/graphql` on a server whose REST root is `<host>/api/v3`. */
function graphqlUrl(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, '');
  return /\/api\/v3$/.test(root) ? root.replace(/\/v3$/, '/graphql') : `${root}/graphql`;
}

/**
 * A read-only GitHub client.
 *
 * Two constraints are enforced here rather than documented, because v1
 * promises both and a promise a caller can bypass is not a promise:
 *
 *   1. Only GET requests are ever issued, apart from the GraphQL queries in
 *      a fixed set, checked by exact text before they are sent (`graphql`).
 *   2. Only allowlisted repositories are ever addressed. A search is the one
 *      read that can name any repository, and every result outside the
 *      allowlist is dropped before anything else is read (`searchPullRequests`,
 *      `searchCode`).
 *
 * The second matters more than it looks. The credential comes from `gh` and
 * carries whatever scopes the user already had, which is almost always broader
 * than Review Voice needs - so the allowlist, not the token, is what actually
 * bounds access.
 */
export class GitHubClient {
  private readonly allowlist: Set<string>;
  /** Owners whose every repository is allowlisted, from `owner/*` entries. */
  private readonly allowedOwners: Set<string>;
  /** The allowlist as configured, normalised: exact `owner/repo` entries and `owner/*` globs. */
  private readonly entries: string[] = [];
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private token: string | null;

  constructor(options: ClientOptions) {
    this.allowlist = new Set();
    this.allowedOwners = new Set();
    for (const entry of options.allowlist) {
      // Exact entries are taken as given, as before; only a glob is checked,
      // because only a glob can widen the boundary.
      if (entry.includes('*')) {
        const problem = options.allowGlobs === true
          ? allowlistEntryProblem(entry)
          : `"${entry}" is a pattern, and this client reads only repositories named one by one.`;
        if (problem !== null) throw new NotAllowlisted(`Refused allowlist entry ${problem}`);
        this.allowedOwners.add(entry.slice(0, -2).toLowerCase());
        this.entries.push(`${entry.slice(0, -2).toLowerCase()}/*`);
      } else {
        this.allowlist.add(entry.toLowerCase());
        this.entries.push(entry.toLowerCase());
      }
    }
    this.baseUrl = options.baseUrl ?? apiBaseUrl();
    this.doFetch = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.token = options.token ?? null;
  }

  private authorization(): string {
    this.token ??= githubToken();
    return `Bearer ${this.token}`;
  }

  /**
   * The allowlist entries as configured, normalised to lower case, so a
   * search scoped per entry (relevance discovery, docs/adr/0038) can name
   * exactly the scopes this client may read and no other.
   */
  allowlistEntries(): string[] {
    return [...this.entries];
  }

  /** Whether `owner/name` is inside the allowlist, by exact entry or `owner/*`. */
  allows(repository: string): boolean {
    const name = repository.toLowerCase();
    if (this.allowlist.has(name)) return true;
    const [owner, repo, ...rest] = name.split('/');
    // An owner glob matches a real repository name only, never `*` itself or
    // an encoded path.
    return owner !== undefined && repo !== undefined && rest.length === 0 && GITHUB_NAME.test(repo) && this.allowedOwners.has(owner);
  }

  /**
   * The URL a path is sent to, and its path below the API root.
   *
   * Every request goes through here, relative or absolute, so the credential
   * only ever goes to the API's own origin, and the allowlist is checked on the
   * path GitHub will actually serve: a dot segment or an encoded dot or slash
   * could otherwise step out of an allowlisted repository after the check.
   */
  private resolve(path: string): { url: URL; apiPath: string } {
    const rawPath = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0]!;
    if (PATH_ESCAPE.test(rawPath)) {
      throw new NotAllowlisted(`Refused ${path}: a dot segment or an encoded dot or slash in the path.`);
    }
    const base = new URL(this.baseUrl);
    const basePath = base.pathname.replace(/\/+$/, '');
    const url = /^[a-z][a-z0-9+.-]*:/i.test(path) ? new URL(path) : new URL(`${base.origin}${basePath}${path}`);
    if (url.origin !== base.origin || (basePath !== '' && !url.pathname.startsWith(`${basePath}/`))) {
      throw new NotAllowlisted(`Refused a request to ${url.origin}${url.pathname}: only ${this.baseUrl} receives the credential.`);
    }
    return { url, apiPath: `${url.pathname.slice(basePath.length)}${url.search}` };
  }

  private assertAllowed(path: string): void {
    const { apiPath } = this.resolve(path);
    // Pagination is followed on the repository path itself (see `request`),
    // so the id form is never needed and is refused rather than trusted.
    if (ID_REPO_PATH.test(apiPath)) {
      throw new NotAllowlisted(`Refused ${path}: a repository addressed by id cannot be checked against the allowlist.`);
    }
    // Search is the one read that can name any repository, so it goes only
    // through `searchPullRequests`, which builds its own query.
    if (SEARCH_PATH.test(apiPath)) {
      throw new NotAllowlisted('Refused a search request: search is sent only with a query Review Voice builds itself.');
    }
    const match = REPO_PATH.exec(apiPath);
    if (match === null) return; // Not a repository-scoped endpoint.
    if (!this.allows(match[1]!)) {
      throw new NotAllowlisted(
        `${match[1]} is not in the allowlist. Add it with /review-voice:init before reading it.`,
      );
    }
  }

  /**
   * `retryRateLimits: false` fails at once on a rate limit instead of waiting
   * it out, for a read the caller can do without. The client
   * refuses redirects: a transferred issue answers with a 301 to
   * another repository, and following it would send the credential to a read
   * the allowlist never checked.
   */
  async get<T>(
    path: string,
    init: { method?: string; retryRateLimits?: boolean } = {},
  ): Promise<{ data: T; linkNext: string | null }> {
    if (init.method !== undefined && init.method.toUpperCase() !== 'GET') {
      throw new ReadOnlyViolation(
        `Review Voice is read-only; refused a ${init.method} to ${path}.`,
      );
    }
    this.assertAllowed(path);
    return this.request<T>(path, init.retryRateLimits !== false);
  }

  /** The GET itself, once the caller has checked the path. */
  private async request<T>(
    path: string,
    retryRateLimits: boolean,
    accept = 'application/vnd.github+json',
    signal?: AbortSignal,
  ): Promise<{ data: T; linkNext: string | null }> {
    const { url: resolved, apiPath } = this.resolve(path);
    const url = resolved.href;

    for (let attempt = 0; ; attempt += 1) {
      // Deliberately unconditional.
      //
      // An earlier version sent If-None-Match and treated a 304 as an empty
      // page. That was wrong twice over: the collector re-derives everything
      // from each response body and never stored one, so "you already have
      // this" was false - and an empty page with no Link header silently
      // truncated pagination, stopping the walk at whichever page happened to
      // be unchanged.
      //
      // Incremental sync belongs at the pull-request level instead, where
      // there is real state to compare against. See sync/watermark.ts.
      const response = await this.doFetch(url, {
        method: 'GET',
        // A 3xx then comes back as a non-ok response, which the check below refuses.
        redirect: 'manual',
        signal,
        headers: {
          accept,
          authorization: this.authorization(),
          'x-github-api-version': '2022-11-28',
          'user-agent': 'review-voice',
        },
      });

      // Also reject a redirected response returned by an injected fetch implementation.
      if (response.redirected && new URL(response.url).origin !== resolved.origin) {
        throw new NotAllowlisted(`Refused a redirect to ${new URL(response.url).origin}: only ${this.baseUrl} is read.`);
      }

      if (response.status === 403 || response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after') ?? '0');
        const remaining = response.headers.get('x-ratelimit-remaining');
        // Secondary limits and exhausted quota both arrive as 403; only the
        // rate-limited ones are worth retrying.
        if (retryRateLimits && (remaining === '0' || retryAfter > 0) && attempt < 4) {
          const waitMs = retryAfter > 0 ? retryAfter * 1000 : 2 ** attempt * 1000;
          await this.sleep(waitMs);
          continue;
        }
      }

      if (!response.ok) {
        throw new GitHubError(
          `GitHub returned ${response.status} for ${path}: ${(await response.text()).slice(0, 200)}` +
            // A repository on an Enterprise host reads as a bad token here (#620).
            (response.status === 401 && this.baseUrl === 'https://api.github.com'
              ? ' This went to https://api.github.com; for a repository on a GitHub Enterprise host, set GITHUB_API_URL to its API root.'
              : ''),
          response.status,
        );
      }

      const link = response.headers.get('link');
      const href = link === null ? null : /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
      // Only the link's query is used, on the path just read: GitHub may spell
      // the next page as `/repositories/{id}/...`, which names no repository,
      // and a link is no reason to send the credential anywhere else.
      const next = href === null ? null : `${apiPath.split('?', 1)[0]}${new URL(href, this.baseUrl).search}`;
      return { data: (await response.json()) as T, linkNext: next };
    }
  }

  /**
   * One known GraphQL query about one allowlisted repository (docs/adr/0018).
   *
   * The only request this client sends that is not a GET. GraphQL has no GET
   * form on GitHub, and some state - whether a review thread is resolved -
   * has no REST endpoint at all. So the read-only promise moves from the HTTP
   * method to the document, and is checked here before anything is sent:
   *
   *   - the document must be, character for character, one of
   *     `KNOWN_QUERIES`, none of which is a mutation or subscription;
   *   - its variables must be ones that query declares, with values of the
   *     declared shape; `owner` and `name` may not be passed at all and are
   *     set from `repository`, which must be allowlisted.
   *
   * It never retries. Every caller can do without the answer, and waiting out
   * a rate limit for an optional read only spends the user's quota.
   */
  async graphql<T>(repository: string, document: string, variables: Record<string, unknown> = {}): Promise<T> {
    const declared = KNOWN_QUERIES.get(document);
    if (declared === undefined || GRAPHQL_FORBIDDEN.test(document)) {
      throw new ReadOnlyViolation('Review Voice is read-only; refused a GraphQL document that is not one of its known queries.');
    }
    for (const [key, value] of Object.entries(variables)) {
      const check = declared[key];
      if (check === undefined || !check(value)) {
        throw new ReadOnlyViolation(`Refused GraphQL variable ${key}: not one this query declares, or not of its shape.`);
      }
    }
    const [owner, name, ...rest] = repository.split('/');
    if (owner === undefined || name === undefined || rest.length > 0 || owner.length === 0 || name.length === 0) {
      throw new NotAllowlisted(`${repository} is not an owner/repo name.`);
    }
    this.assertAllowed(`/repos/${owner}/${name}`);

    const response = await this.doFetch(graphqlUrl(this.baseUrl), {
      method: 'POST',
      redirect: 'manual',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: this.authorization(),
        'content-type': 'application/json',
        'user-agent': 'review-voice',
      },
      body: JSON.stringify({ query: document, variables: { ...variables, owner, name } }),
    });
    if (!response.ok) {
      throw new GitHubError(
        `GitHub GraphQL returned ${response.status}: ${(await response.text()).slice(0, 200)}`,
        response.status,
      );
    }
    const body = (await response.json()) as { data?: T; errors?: { message?: string }[] } | null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new GitHubError('GitHub GraphQL returned no data.', response.status);
    }
    // A partial answer is still an error: half-read thread state reads as
    // "not resolved" for the half that is missing.
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      throw new GitHubError(
        `GitHub GraphQL returned errors: ${body.errors.map((e) => e?.message ?? 'unknown').join('; ').slice(0, 200)}`,
        response.status,
      );
    }
    if (body.data === undefined || body.data === null) {
      throw new GitHubError('GitHub GraphQL returned no data.', response.status);
    }
    return body.data;
  }

  /**
   * Open, non-draft pull requests from one GitHub search (docs/adr/0026), or
   * the merged ones a `reverts:` source names (docs/adr/0036).
   *
   * The only request this client sends outside a repository path. The query is
   * built here from `source`, never from caller text, because a query is the
   * easiest place to reach outside the allowlist by accident. Each result's
   * repository is matched against the allowlist before it is returned; one
   * outside it is only counted, so nothing further is ever read about it.
   * Pages are numbered here rather than followed from a Link header, and stop
   * at five.
   */
  async searchPullRequests(source: SearchSource, options: { updatedSince?: string } = {}): Promise<SearchResult> {
    const q = encodeURIComponent(searchQuery(source, (repository) => this.allows(repository), options.updatedSince));
    // Discovery wants the most recently updated first, so its cap keeps the
    // freshest; every other source keeps the queue's oldest-first order.
    const order = typeof source === 'string' && source.startsWith('discovered:') ? 'sort=updated&order=desc' : 'sort=created&order=asc';
    const pullRequests: SearchedPullRequest[] = [];
    let outsideAllowlist = 0;
    let truncated = false;
    let seen = 0;

    for (let page = 1; page <= SEARCH_MAX_PAGES; page += 1) {
      const { data } = await this.request<{ total_count?: unknown; incomplete_results?: unknown; items?: unknown }>(
        `/search/issues?q=${q}&${order}&per_page=${SEARCH_PER_PAGE}&page=${page}`,
        true,
      );
      const items = Array.isArray(data?.items) ? (data.items as Record<string, unknown>[]) : [];
      const total = typeof data?.total_count === 'number' ? data.total_count : 0;
      if (data?.incomplete_results === true) truncated = true;
      seen += items.length;
      for (const item of items) {
        const repository = repositoryOf(item?.['repository_url']);
        const number = item?.['number'];
        if (repository === null || !this.allows(repository) || !Number.isInteger(number) || (number as number) <= 0) {
          outsideAllowlist += 1;
          continue;
        }
        pullRequests.push({ repository, number: number as number });
      }
      if (items.length < SEARCH_PER_PAGE || seen >= total) break;
      if (page === SEARCH_MAX_PAGES) truncated = true;
    }

    return { pullRequests, outsideAllowlist, truncated };
  }

  /**
   * Files on the default branch of one allowlisted repository that mention
   * `term`, from `GET /search/code` (docs/adr/0026, amended for #548). The
   * query is built here from an identifier and the one repository, never from
   * caller text, and a result from any other repository is dropped unread.
   * One page of ten, no rate-limit retry: the caller can do without it.
   */
  async searchCode(term: string, repository: string, signal?: AbortSignal): Promise<CodeSearchResult> {
    const [owner, name, ...rest] = repository.split('/');
    if (owner === undefined || name === undefined || rest.length > 0 || !GITHUB_NAME.test(owner) || !REPOSITORY_NAME.test(name) || !this.allows(repository)) {
      throw new NotAllowlisted(`${repository} is not in the allowlist, so it is never searched.`);
    }
    if (!CODE_SEARCH_TERM.test(term)) throw new NotAllowlisted(`Refused a code search for ${JSON.stringify(term)}: only an identifier is searched.`);
    const q = encodeURIComponent(`"${term}" repo:${owner}/${name}`);
    const { data } = await this.request<{ incomplete_results?: unknown; total_count?: unknown; items?: unknown }>(
      `/search/code?q=${q}&per_page=${CODE_SEARCH_PER_PAGE}`,
      false,
      // Asks for `text_matches`, the fragment that names the term.
      'application/vnd.github.text-match+json',
      signal,
    );
    if (!Array.isArray(data?.items)) throw new Error('Code search returned no items array.');
    const items = data.items as Record<string, unknown>[];
    const matches: CodeSearchResult['matches'] = [];
    for (const item of items) {
      const full = (item?.['repository'] as { full_name?: unknown } | undefined)?.full_name;
      const path = item?.['path'];
      if (typeof full !== 'string' || full.toLowerCase() !== repository.toLowerCase() || typeof path !== 'string') continue;
      const fragments = (Array.isArray(item['text_matches']) ? (item['text_matches'] as { fragment?: unknown }[]) : [])
        .map((match) => match?.fragment)
        .filter((fragment): fragment is string => typeof fragment === 'string');
      const blob = item['sha'];
      if (typeof blob !== 'string' || !/^[a-f0-9]{40}$/i.test(blob)) throw new Error('Code search returned no file revision.');
      matches.push({ repository: full, path, blob, fragments });
    }
    const total = typeof data?.total_count === 'number' ? data.total_count : matches.length;
    return { matches, truncated: data?.incomplete_results === true || total > items.length };
  }

  /** Read the exact blob returned by code search. A large or binary file supplies no line evidence. */
  async readSearchBlob(repository: string, sha: string, signal: AbortSignal): Promise<string> {
    if (!this.allows(repository) || !/^[a-f0-9]{40}$/i.test(sha)) throw new NotAllowlisted('Invalid search result.');
    const path = `/repos/${repository}/git/blobs/${sha}`;
    this.assertAllowed(path);
    const response = await this.doFetch(this.resolve(path).url, {
      method: 'GET', redirect: 'error', signal,
      headers: { accept: 'application/vnd.github.raw+json', authorization: this.authorization() },
    });
    if (!response.ok || !response.body) throw new Error(`GitHub blob read returned ${response.status}.`);
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 256 * 1024 || chunk.includes(0)) throw new Error('Consumer file is binary or exceeds 256 KiB.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** Follows pagination up to `limit` items, so a huge repository cannot run away. */
  async paginate<T>(path: string, limit: number): Promise<T[]> {
    const items: T[] = [];
    let next: string | null = path;

    while (next !== null && items.length < limit) {
      const page: { data: T[]; linkNext: string | null } = await this.get<T[]>(next);
      if (!Array.isArray(page.data)) break;
      items.push(...page.data);
      next = page.linkNext;
    }

    return items.slice(0, limit);
  }

  /**
   * Pagination for endpoints that wrap each page as `{ total_count, <key>: [] }`
   * rather than returning an array, such as check runs and combined statuses.
   * `paginate` stops at the first page of those, because the page is not an
   * array, which is how a pull request with more than 100 check runs read as
   * having only its first 100.
   */
  async paginateWrapped<T>(path: string, key: string, limit: number): Promise<T[]> {
    const items: T[] = [];
    let next: string | null = path;

    while (next !== null && items.length < limit) {
      const page: { data: Record<string, unknown>; linkNext: string | null } =
        await this.get<Record<string, unknown>>(next);
      const list = page.data?.[key];
      if (!Array.isArray(list)) break;
      items.push(...(list as T[]));
      next = page.linkNext;
    }

    return items.slice(0, limit);
  }
}
