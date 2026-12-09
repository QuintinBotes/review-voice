import { githubToken } from './auth.ts';
import { GitHubError, NotAllowlisted } from './client.ts';
import { apiBaseUrl } from './host.ts';

/** Raised for any write other than the two this writer exists to make. */
export class WriteViolation extends Error {}

export type ReviewEvent = 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';

export const REVIEW_EVENTS: readonly ReviewEvent[] = ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'];

export interface ReviewComment {
  path: string;
  line: number;
  side: 'RIGHT';
  body: string;
  /** The first line of a multi-line comment, for a suggestion that replaces `start_line..line`. */
  start_line?: number;
  start_side?: 'RIGHT';
}

/** The create-review request body, exactly as it is sent. */
export interface ReviewPayload {
  commit_id: string;
  event: ReviewEvent;
  body: string;
  comments: ReviewComment[];
}

export interface WriterOptions {
  /** Repositories this writer may post to. Empty means none. */
  allowlist: string[];
  token?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * The first path a write may take. Owner and repository are GitHub names, the
 * number is a pull request, and nothing may follow `reviews`: no review id, so
 * no submit, dismiss or edit of an existing review, and no query string.
 */
const REVIEW_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/pulls\/([1-9][0-9]*)\/reviews$/;

/**
 * The second: a reply to one of this tool's own inline comments (docs/adr/0035).
 * Nothing may follow `replies`, so no edit, reaction or deletion of a comment.
 */
const REPLY_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/pulls\/([1-9][0-9]*)\/comments\/([1-9][0-9]*)\/replies$/;

/**
 * The third, only under `writes.labels_enabled`: adding labels to the pull
 * request a confirmed post went to (docs/adr/0046). Adding only; nothing may
 * follow `labels`, so no label is removed or replaced.
 */
const LABELS_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/issues\/([1-9][0-9]*)\/labels$/;

/**
 * The fourth, only under `writes.request_reviewers_enabled`: asking the owners
 * a capped change is escalated to for a review (docs/adr/0012 amendment).
 * Requesting only; nothing may follow `requested_reviewers`.
 */
const REVIEWERS_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/pulls\/([1-9][0-9]*)\/requested_reviewers$/;

/** A login, or a team slug, as a reviewers request names them. */
const REVIEWER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

/** GitHub's longest label name. */
const LABEL_MAX_LENGTH = 50;

/**
 * The fifth: this tool's own `review-voice` check run, created in
 * progress at a head to claim it and completed once the review ends
 * (docs/adr/0048). Nothing may follow the run's id.
 */
const CHECK_RUNS_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/check-runs$/;
const CHECK_RUN_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/check-runs\/([1-9][0-9]*)$/;

/** The claim check run's name; `queue` reads only runs of this name. */
export const CLAIM_CHECK_NAME = 'review-voice';

/**
 * The claim's fallback when GitHub refuses the check run (a personal or OAuth
 * token): a `review-voice:claimed-by:<login>` label, added through the labels
 * path and removed when the review ends (docs/adr/0048). The removal may
 * delete only a label of exactly that form, nothing else.
 */
export const CLAIM_LABEL_PREFIX = 'review-voice:claimed-by:';
const LABEL_LOGIN = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
const CLAIM_LABEL = new RegExp(`^${CLAIM_LABEL_PREFIX}(${LABEL_LOGIN})$`, 'i');
const CLAIM_LABEL_PATH = new RegExp(
  `^/repos/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)/([A-Za-z0-9._-]+)/issues/([1-9][0-9]*)/labels/${encodeURIComponent(CLAIM_LABEL_PREFIX)}${LABEL_LOGIN}$`,
);

/** The claim label for `login`. */
export const claimLabel = (login: string): string => `${CLAIM_LABEL_PREFIX}${login}`;

/** The login a claim label names, or null for any other label. */
export function claimLabelLogin(name: string): string | null {
  return CLAIM_LABEL.exec(name)?.[1] ?? null;
}

/** How a claim ends: `neutral` once a review was recorded, `cancelled` when it stopped before one, which is no claim. */
export type ClaimConclusion = 'neutral' | 'cancelled';

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;

/** The claim's title, which carries the reviewer's login. */
export const claimTitle = (login: string): string => `claimed by ${login}`;

/** The login a claim title names, or null for any other title. */
export function claimLogin(title: string): string | null {
  const login = /^claimed by (\S+)$/.exec(title)?.[1];
  return login !== undefined && LOGIN.test(login) ? login : null;
}

/**
 * The sixth, `policy export --pr` (docs/adr/0049): a branch named
 * `review-voice/policy-<id>`, one `policies/<name>.yaml` file on it, and a pull
 * request from it. Nothing may follow `refs`, the file name or `pulls`.
 */
const BRANCH_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/git\/refs$/;
const POLICY_FILE_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/contents\/policies\/[a-z0-9][a-z0-9-]{0,99}\.yaml$/;
const PULLS_PATH = /^\/repos\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/pulls$/;

/** The only branch an export creates or writes to. */
const POLICY_BRANCH = /^review-voice\/policy-[0-9a-f]{1,40}$/;
/** A base branch name: no `..`, no leading dash, nothing GitHub would read as a ref expression. */
const BASE_BRANCH = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/;
/** A proposal is small; this bounds the base64 of a 64 KiB file. */
const POLICY_CONTENT_MAX = 90_000;

/** The longest reply body; the renderer holds the same bound. */
export const REPLY_MAX_LENGTH = 600;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The only thing in Review Voice that writes to GitHub (docs/adr/0010, 0012, 0035, 0046, 0048, 0049).
 *
 * Kept apart from `GitHubClient` on purpose. That client still refuses every
 * non-GET request, and its test still says so; widening it would have turned
 * one permitted write into a general capability that every reader holds. This
 * class can make exactly ten requests, `POST /repos/{owner}/{repo}/pulls/{n}/reviews`,
 * `POST /repos/{owner}/{repo}/pulls/{n}/comments/{id}/replies`, only under
 * `writes.labels_enabled`, `POST /repos/{owner}/{repo}/issues/{n}/labels`,
 * only under `writes.request_reviewers_enabled`,
 * `POST /repos/{owner}/{repo}/pulls/{n}/requested_reviewers`, and the claim's
 * `POST /repos/{owner}/{repo}/check-runs` and `PATCH .../check-runs/{id}`, and
 * for a policy export `POST .../git/refs`, `PUT .../contents/policies/<name>.yaml`
 * and `POST .../pulls`, and the claim label's removal,
 * `DELETE .../issues/{n}/labels/review-voice:claimed-by:<login>`, and checks
 * that in code before anything reaches the network.
 *
 * It never retries. A review or a reply is not idempotent, so a retry after a timeout
 * is how one review becomes two; the caller's audit log is what decides
 * whether another attempt is safe.
 */
export class ReviewWriter {
  private readonly allowlist: Set<string>;
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;
  private token: string | null;

  constructor(options: WriterOptions) {
    this.allowlist = new Set(options.allowlist.map((name) => name.toLowerCase()));
    this.baseUrl = options.baseUrl ?? apiBaseUrl();
    this.doFetch = options.fetchImpl ?? fetch;
    this.token = options.token ?? null;
  }

  /** Submits a review with its event in one request. Never a pending review. */
  async submitReview(
    repository: string,
    pullNumber: number,
    payload: ReviewPayload,
  ): Promise<{ id: number | null; htmlUrl: string | null; state: string | null }> {
    if (!Number.isInteger(pullNumber) || pullNumber < 1) {
      throw new WriteViolation(`Refused a review on pull request ${String(pullNumber)}: not a pull request number.`);
    }
    assertPayload(payload);
    const data = await this.request('POST', `/repos/${repository}/pulls/${pullNumber}/reviews`, payload);
    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    return {
      id: typeof record['id'] === 'number' ? record['id'] : null,
      htmlUrl: typeof record['html_url'] === 'string' ? record['html_url'] : null,
      state: typeof record['state'] === 'string' ? record['state'] : null,
    };
  }

  /** Replies under one of this tool's own inline comments, with exactly `{ body }`. */
  async replyToComment(
    repository: string,
    pullNumber: number,
    commentId: number,
    body: string,
  ): Promise<{ id: number | null; htmlUrl: string | null }> {
    if (!Number.isInteger(pullNumber) || pullNumber < 1) {
      throw new WriteViolation(`Refused a reply on pull request ${String(pullNumber)}: not a pull request number.`);
    }
    if (!Number.isInteger(commentId) || commentId < 1) {
      throw new WriteViolation(`Refused a reply to comment ${String(commentId)}: not a comment id.`);
    }
    const data = await this.request('POST', `/repos/${repository}/pulls/${pullNumber}/comments/${commentId}/replies`, { body });
    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    return {
      id: typeof record['id'] === 'number' ? record['id'] : null,
      htmlUrl: typeof record['html_url'] === 'string' ? record['html_url'] : null,
    };
  }

  /** Adds labels to a pull request, with exactly `{ labels }`; GitHub keeps the labels it already has. */
  async addLabels(repository: string, pullNumber: number, labels: string[]): Promise<void> {
    if (!Number.isInteger(pullNumber) || pullNumber < 1) {
      throw new WriteViolation(`Refused labels on pull request ${String(pullNumber)}: not a pull request number.`);
    }
    await this.request('POST', `/repos/${repository}/issues/${pullNumber}/labels`, { labels });
  }

  /** Requests reviewers on a pull request, with exactly `{ reviewers?, team_reviewers? }`. */
  async requestReviewers(repository: string, pullNumber: number, body: { reviewers?: string[]; team_reviewers?: string[] }): Promise<void> {
    if (!Number.isInteger(pullNumber) || pullNumber < 1) {
      throw new WriteViolation(`Refused reviewers on pull request ${String(pullNumber)}: not a pull request number.`);
    }
    await this.request('POST', `/repos/${repository}/pulls/${pullNumber}/requested_reviewers`, body);
  }

  /** Claims `head` with an in-progress `review-voice` check run titled with `login`; returns the run's id. */
  async startClaim(repository: string, head: string, login: string, summary: string): Promise<number | null> {
    const data = await this.request('POST', `/repos/${repository}/check-runs`, {
      name: CLAIM_CHECK_NAME,
      head_sha: head,
      status: 'in_progress',
      output: { title: claimTitle(login), summary },
    });
    const id = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    return typeof id['id'] === 'number' ? id['id'] : null;
  }

  /** Completes this tool's own claim check run `id`, keeping the login in its title. */
  async endClaim(repository: string, id: number, login: string, conclusion: ClaimConclusion, summary: string): Promise<void> {
    await this.request('PATCH', `/repos/${repository}/check-runs/${id}`, {
      status: 'completed',
      conclusion,
      output: { title: claimTitle(login), summary },
    });
  }

  /** Removes this tool's own claim label for `login` from the pull request: a DELETE with no body. */
  async removeClaimLabel(repository: string, pullNumber: number, login: string): Promise<void> {
    if (!Number.isInteger(pullNumber) || pullNumber < 1) {
      throw new WriteViolation(`Refused a claim label removal on pull request ${String(pullNumber)}: not a pull request number.`);
    }
    await this.request('DELETE', `/repos/${repository}/issues/${pullNumber}/labels/${encodeURIComponent(claimLabel(login))}`, undefined);
  }

  /** Creates the export's branch at `sha` of the policy repository: exactly `{ ref, sha }` (docs/adr/0049). */
  async createPolicyBranch(repository: string, branch: string, sha: string): Promise<void> {
    await this.request('POST', `/repos/${repository}/git/refs`, { ref: `refs/heads/${branch}`, sha });
  }

  /** Writes one `policies/` file on the export's branch: exactly `{ message, content, branch, sha? }`. */
  async putPolicyFile(repository: string, path: string, body: { message: string; content: string; branch: string; sha?: string }): Promise<void> {
    await this.request('PUT', `/repos/${repository}/contents/${path}`, body);
  }

  /** Opens the export's pull request: exactly `{ title, head, base, body }`. */
  async openPolicyPullRequest(repository: string, body: { title: string; head: string; base: string; body: string }): Promise<{ number: number | null; url: string | null }> {
    const data = await this.request('POST', `/repos/${repository}/pulls`, body);
    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    return { number: typeof record['number'] === 'number' ? record['number'] : null, url: typeof record['html_url'] === 'string' ? record['html_url'] : null };
  }

  /**
   * Every request goes through here, and here admits four methods and ten paths.
   * Public so the refusal can be tested directly rather than inferred.
   */
  async request(method: string, path: string, body: unknown): Promise<unknown> {
    const writes =
      'Review Voice writes a review, a reply to its own comment, opted-in labels, opted-in reviewer requests, its own claim check run or label and a policy export';
    if (method !== 'POST' && method !== 'PATCH' && method !== 'PUT' && method !== 'DELETE') {
      throw new WriteViolation(`${writes}; refused a ${method} to ${path}.`);
    }
    const match =
      method === 'DELETE'
        ? CLAIM_LABEL_PATH.exec(path)
        : method === 'PATCH'
        ? CHECK_RUN_PATH.exec(path)
        : method === 'PUT'
          ? POLICY_FILE_PATH.exec(path)
          : (REVIEW_PATH.exec(path) ??
            REPLY_PATH.exec(path) ??
            LABELS_PATH.exec(path) ??
            REVIEWERS_PATH.exec(path) ??
            CHECK_RUNS_PATH.exec(path) ??
            BRANCH_PATH.exec(path) ??
            PULLS_PATH.exec(path));
    if (match === null) {
      throw new WriteViolation(`${writes}; refused a ${method} to ${path}.`);
    }
    if (method === 'DELETE' && body !== undefined) throw new WriteViolation('Refused a claim label removal with a body.');
    if (REPLY_PATH.test(path)) assertReplyBody(body);
    if (LABELS_PATH.test(path)) assertLabelsBody(body);
    if (REVIEWERS_PATH.test(path)) assertReviewersBody(body);
    if (method === 'PATCH' || CHECK_RUNS_PATH.test(path)) assertClaimBody(method, body);
    if (BRANCH_PATH.test(path)) assertBranchBody(body);
    if (method === 'PUT') assertPolicyFileBody(body);
    if (PULLS_PATH.test(path)) assertPullBody(body);
    const repository = `${match[1]}/${match[2]}`;
    if (!this.allowlist.has(repository.toLowerCase())) {
      throw new NotAllowlisted(`${repository} is not a repository this writer may post to.`);
    }

    const response = await this.doFetch(`${this.baseUrl}${path}`, {
      ...(method === 'DELETE' ? { method: 'DELETE' } : method === 'PATCH' ? { method: 'PATCH' } : method === 'PUT' ? { method: 'PUT' } : { method: 'POST' }),
      redirect: 'manual',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${(this.token ??= githubToken())}`,
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'review-voice',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      // Reported as GitHub said it. Approving your own pull request is refused
      // with a 422, and the honest response is to say so, not to retry or
      // quietly downgrade the event.
      throw new GitHubError(
        `GitHub returned ${response.status} for ${path}: ${(await response.text()).slice(0, 300)}`,
        response.status,
      );
    }
    // The review exists once GitHub says 2xx. A body that does not parse must
    // not turn a sent review into a reported failure.
    try {
      return await response.json();
    } catch {
      return null;
    }
  }
}

/**
 * An event is required: GitHub creates a pending review when it is missing,
 * and a pending review is a draft the user has to find and submit by hand,
 * which is exactly what posting with the event was meant to remove.
 */
function assertPayload(payload: ReviewPayload): void {
  if (!REVIEW_EVENTS.includes(payload.event)) {
    throw new WriteViolation(`Refused a review with event ${String(payload.event)}; it must be one of ${REVIEW_EVENTS.join(', ')}.`);
  }
  if (typeof payload.commit_id !== 'string' || !SHA.test(payload.commit_id)) {
    throw new WriteViolation('Refused a review without the full commit it was written against.');
  }
  if (typeof payload.body !== 'string') {
    throw new WriteViolation('Refused a review without a body.');
  }
  if (!Array.isArray(payload.comments)) {
    throw new WriteViolation('Refused a review whose comments are not a list.');
  }
  for (const comment of payload.comments) {
    if (
      typeof comment.path !== 'string' ||
      comment.path.length === 0 ||
      !Number.isInteger(comment.line) ||
      comment.line < 1 ||
      comment.side !== 'RIGHT' ||
      typeof comment.body !== 'string' ||
      comment.body.length === 0
    ) {
      throw new WriteViolation('Refused a review with a comment that is not anchored to a line.');
    }
    // A range is both fields or neither, on the new side, ending at the anchor.
    if (
      (comment.start_line !== undefined || comment.start_side !== undefined) &&
      (!Number.isInteger(comment.start_line) ||
        (comment.start_line as number) < 1 ||
        (comment.start_line as number) > comment.line ||
        comment.start_side !== 'RIGHT')
    ) {
      throw new WriteViolation('Refused a review with a comment whose range does not end at its line on the new side.');
    }
  }
  const keys = Object.keys(payload).sort().join(',');
  if (keys !== 'body,comments,commit_id,event') {
    throw new WriteViolation(`Refused a review with unexpected fields: ${keys}.`);
  }
}

/** Labels are `{ labels }` and nothing else: one to ten label names. */
function assertLabelsBody(body: unknown): void {
  const labels = typeof body === 'object' && body !== null ? (body as { labels?: unknown }).labels : undefined;
  if (
    Object.keys(body ?? {}).join(',') !== 'labels' ||
    !Array.isArray(labels) ||
    labels.length === 0 ||
    labels.length > 10 ||
    !labels.every((label) => typeof label === 'string' && label.trim() !== '' && label.length <= LABEL_MAX_LENGTH)
  ) {
    throw new WriteViolation('Refused a label write that is not { labels } with one to ten label names.');
  }
}

/** Reviewers are `{ reviewers?, team_reviewers? }` and nothing else: at least one name, at most fifteen in all. */
function assertReviewersBody(body: unknown): void {
  const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const keys = Object.keys(record ?? {});
  const lists = keys.map((key) => record?.[key]);
  const names = lists.flatMap((list) => (Array.isArray(list) ? list : []));
  if (
    keys.length === 0 ||
    !keys.every((key) => key === 'reviewers' || key === 'team_reviewers') ||
    !lists.every((list) => Array.isArray(list) && list.length > 0) ||
    names.length > 15 ||
    !names.every((name) => typeof name === 'string' && REVIEWER_NAME.test(name))
  ) {
    throw new WriteViolation('Refused a reviewers request that is not { reviewers, team_reviewers } with one to fifteen logins or team slugs.');
  }
}

/**
 * A claim is exactly the fields `startClaim` and `endClaim` send: the fixed
 * name, a full head and in-progress status to create it; completed with a
 * known conclusion to end it; and a title that names a login either way.
 */
function assertClaimBody(method: string, payload: unknown): void {
  const record = (typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const output = (typeof record['output'] === 'object' && record['output'] !== null ? record['output'] : {}) as Record<string, unknown>;
  const outputOk =
    Object.keys(output).sort().join(',') === 'summary,title' &&
    typeof output['title'] === 'string' &&
    claimLogin(output['title']) !== null &&
    typeof output['summary'] === 'string' &&
    output['summary'].length <= 1000;
  const ok =
    method === 'POST'
      ? Object.keys(record).sort().join(',') === 'head_sha,name,output,status' &&
        record['name'] === CLAIM_CHECK_NAME &&
        typeof record['head_sha'] === 'string' &&
        SHA.test(record['head_sha']) &&
        record['status'] === 'in_progress'
      : Object.keys(record).sort().join(',') === 'conclusion,output,status' &&
        record['status'] === 'completed' &&
        (record['conclusion'] === 'neutral' || record['conclusion'] === 'cancelled');
  if (!ok || !outputOk) throw new WriteViolation(`Refused a claim check run that is not exactly what a claim sends.`);
}

const exactKeys = (body: unknown, keys: string[], optional: string[] = []): Record<string, unknown> | null => {
  const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (record === null) return null;
  const present = Object.keys(record);
  return keys.every((key) => present.includes(key)) && present.every((key) => keys.includes(key) || optional.includes(key)) ? record : null;
};

/** The export's branch: `{ ref, sha }`, the ref under `refs/heads/review-voice/policy-`. */
function assertBranchBody(body: unknown): void {
  const record = exactKeys(body, ['ref', 'sha']);
  const ref = record?.['ref'];
  const sha = record?.['sha'];
  if (typeof ref !== 'string' || !ref.startsWith('refs/heads/') || !POLICY_BRANCH.test(ref.slice('refs/heads/'.length)) || typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new WriteViolation('Refused a branch that is not { ref: refs/heads/review-voice/policy-<id>, sha }.');
  }
}

/** The export's file: `{ message, content, branch, sha? }`, on the export's branch only. */
function assertPolicyFileBody(body: unknown): void {
  const record = exactKeys(body, ['message', 'content', 'branch'], ['sha']);
  const { message, content, branch, sha } = record ?? {};
  if (
    typeof message !== 'string' || message.length === 0 || message.length > 200 ||
    typeof content !== 'string' || content.length > POLICY_CONTENT_MAX || !/^[A-Za-z0-9+/]*={0,2}$/.test(content) ||
    typeof branch !== 'string' || !POLICY_BRANCH.test(branch) ||
    (sha !== undefined && (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)))
  ) {
    throw new WriteViolation('Refused a policy file that is not { message, content, branch, sha? } on a review-voice/policy- branch.');
  }
}

/** The export's pull request: `{ title, head, base, body }`, from the export's branch. */
function assertPullBody(body: unknown): void {
  const record = exactKeys(body, ['title', 'head', 'base', 'body']);
  const { title, head, base, body: text } = record ?? {};
  if (
    typeof title !== 'string' || title.length === 0 || title.length > 200 ||
    typeof head !== 'string' || !POLICY_BRANCH.test(head) ||
    typeof base !== 'string' || !BASE_BRANCH.test(base) ||
    typeof text !== 'string' || text.length > 4000
  ) {
    throw new WriteViolation('Refused a pull request that is not { title, head: review-voice/policy-<id>, base, body }.');
  }
}

/** A reply is `{ body }` and nothing else: no event, no anchor, no edit of what it answers. */
function assertReplyBody(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new WriteViolation('Refused a reply whose payload is not an object.');
  }
  const body = (payload as Record<string, unknown>)['body'];
  if (typeof body !== 'string' || body.trim().length === 0) {
    throw new WriteViolation('Refused a reply without a body.');
  }
  if (body.length > REPLY_MAX_LENGTH) {
    throw new WriteViolation(`Refused a reply over ${REPLY_MAX_LENGTH} characters.`);
  }
  const keys = Object.keys(payload).join(',');
  if (keys !== 'body') {
    throw new WriteViolation(`Refused a reply with unexpected fields: ${keys}.`);
  }
}
