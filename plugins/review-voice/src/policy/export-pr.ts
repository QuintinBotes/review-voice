import { GitHubError, type GitHubClient } from '../github/client.ts';
import type { ReviewWriter } from '../github/writer.ts';
import { recordAudit } from '../store/audit.ts';
import type { Database } from '../store/db.ts';
import type { PolicySource } from './source.ts';
import type { PolicyVersion } from './versions.ts';

/**
 * `policy export <id> --pr` (#594 part b, docs/adr/0049): in team mode a
 * proposal from `calibrate` is not approved locally. It becomes a pull request
 * in the policy repository, which its maintainers approve and merge. Three
 * writes through ReviewWriter, each with an exact payload: a branch, the
 * proposal's file on it, and the pull request.
 */

export interface PolicyExportPlan {
  repository: string;
  base: string;
  baseSha: string;
  branch: string;
  path: string;
  /** The blob the file replaces on the base, or null for a new file. */
  fileSha: string | null;
  title: string;
  body: string;
  content: string;
}

const SHA = /^[0-9a-f]{40}$/;

/** `policies/global.yaml`, or `policies/path-<glob as a slug>.yaml` for a path scope. */
export function policyFilePath(proposal: Pick<PolicyVersion, 'scopeType' | 'scopeKey'>): string {
  if (proposal.scopeType !== 'path') return 'policies/global.yaml';
  const slug = proposal.scopeKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return `policies/path-${slug || 'root'}.yaml`;
}

/** What the export would write, read from the policy repository's base branch. Reads only. */
export async function planPolicyExport(client: GitHubClient, source: PolicySource, proposal: PolicyVersion): Promise<PolicyExportPlan> {
  // A pinned commit is not a branch to open a pull request against; the default branch is.
  let base = source.ref !== null && !SHA.test(source.ref) ? source.ref : null;
  if (base === null) {
    const { data } = await client.get<{ default_branch?: string }>(`/repos/${source.repository}`);
    if (typeof data.default_branch !== 'string') throw new Error(`${source.repository} named no default branch`);
    base = data.default_branch;
  }
  const { data: commit } = await client.get<{ sha?: string }>(`/repos/${source.repository}/commits/${encodeURIComponent(base)}`);
  if (typeof commit.sha !== 'string' || !SHA.test(commit.sha)) throw new Error(`${base} of ${source.repository} did not resolve to a commit`);
  const path = policyFilePath(proposal);
  let fileSha: string | null = null;
  try {
    const { data } = await client.get<{ sha?: string }>(`/repos/${source.repository}/contents/${path}?ref=${encodeURIComponent(base)}`);
    fileSha = typeof data.sha === 'string' ? data.sha : null;
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  const scope = proposal.scopeType === 'path' ? `path ${proposal.scopeKey}` : 'global';
  const rules = proposal.provenance.length;
  return {
    repository: source.repository,
    base,
    baseSha: commit.sha,
    branch: `review-voice/policy-${proposal.policyId.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 12)}`,
    path,
    fileSha,
    title: `Review Voice policy proposal: ${scope}, version ${proposal.version}`,
    body: [
      `A \`calibrate\` proposal for the ${scope} scope, ${rules} rule${rules === 1 ? '' : 's'}, written to \`${path}\`.`,
      '',
      `Merging it with an approving review from one of \`identity.policy_maintainers\` (${source.maintainers.map((name) => `\`${name}\``).join(', ')}) makes it the team's policy on each reviewer's next run (docs/adr/0049).`,
      'Suppressions of security, authorization, authentication, data integrity and trust boundary findings are ignored whatever this file says.',
    ].join('\n'),
    content: proposal.contentYaml,
  };
}

/** Opens the pull request the plan describes: exactly one branch, one file and one pull request. */
export async function openPolicyPullRequest(writer: ReviewWriter, db: Database, policyId: string, plan: PolicyExportPlan): Promise<{ number: number | null; url: string | null }> {
  await writer.createPolicyBranch(plan.repository, plan.branch, plan.baseSha);
  await writer.putPolicyFile(plan.repository, plan.path, {
    message: plan.title,
    content: Buffer.from(plan.content, 'utf8').toString('base64'),
    branch: plan.branch,
    ...(plan.fileSha === null ? {} : { sha: plan.fileSha }),
  });
  const opened = await writer.openPolicyPullRequest(plan.repository, { title: plan.title, head: plan.branch, base: plan.base, body: plan.body });
  recordAudit(db, 'policy_export_pr_opened', { type: 'policy', id: policyId }, { repository: plan.repository, path: plan.path, pull: opened.number, url: opened.url });
  return opened;
}
