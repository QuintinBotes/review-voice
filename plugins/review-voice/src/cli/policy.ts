import { openDatabase, type Database } from '../store/db.ts';
import { GitHubClient } from '../github/client.ts';
import { ReviewWriter } from '../github/writer.ts';
import { GLOBAL_SCOPE } from '../policy/compile.ts';
import { openPolicyPullRequest, planPolicyExport } from '../policy/export-pr.ts';
import { loadConfig } from '../policy/load.ts';
import { fetchPolicySource } from '../policy/source.ts';
import { approvePolicy, rollbackTo, listPolicies, type PolicyScope } from '../policy/versions.ts';
import { repositoryRoot } from '../diff/acquire.ts';
import { flag } from './shared.ts';
import { terminalSafeDeep } from '../terminal.ts';

/**
 * `--scope path:<glob>` or `--scope global`. Null when the flag is absent; the
 * string is the problem when it is present and wrong, so a typo never quietly
 * falls back to the global scope.
 */
function scopeFlag(argv: string[]): PolicyScope | null | string {
  if (!argv.includes('--scope')) return null;
  const value = flag(argv, '--scope');
  if (value === 'global') return { ...GLOBAL_SCOPE };
  if (value !== null && value.startsWith('path:') && value.slice('path:'.length).trim().length > 0) {
    return { type: 'path', key: value.slice('path:'.length).trim() };
  }
  return '--scope takes global or path:<glob>, for example path:src/billing/**.';
}

/** The loaded configuration of the checkout, or null outside a repository. */
function configAt(root: string | null): ReturnType<typeof loadConfig> | null {
  return root === null ? null : loadConfig(root);
}

function checkoutRoot(): string | null {
  try {
    return repositoryRoot(process.cwd());
  } catch {
    return null;
  }
}

export interface PolicyExportDeps {
  root: string | null;
  db: Database;
  client: (allowlist: string[]) => GitHubClient;
  writer: (allowlist: string[]) => ReviewWriter;
  out: (text: string) => void;
  err: (text: string) => void;
}

/**
 * `policy export <id> --pr [--confirm]` (docs/adr/0049): in team mode, the
 * proposal becomes a pull request in the policy repository instead of a local
 * approval. Without --confirm it shows what it would write; with it, and
 * `writes.github_posting_enabled`, it makes the three writes.
 */
export async function policyExportCommand(argv: string[], deps: PolicyExportDeps): Promise<number> {
  const [policyId] = argv;
  if (policyId === undefined || policyId.startsWith('--') || !argv.includes('--pr')) {
    deps.err('Usage: review-voice policy export <policy-id> --pr [--confirm]');
    return 2;
  }
  const config = configAt(deps.root);
  const source = config?.policySource ?? null;
  if (source === null) {
    deps.err('policy export --pr needs identity.policy_source in a trusted configuration (the base commit, --config or REVIEW_VOICE_CONFIG). Without it, approve with `policy approve`.');
    return 2;
  }
  const proposal = listPolicies(deps.db).find((policy) => policy.policyId === policyId);
  if (proposal === undefined) {
    deps.err(`No policy ${policyId} in the local store.`);
    return 1;
  }
  const plan = await planPolicyExport(deps.client([source.repository]), source, proposal);
  const shown = { repository: plan.repository, base: plan.base, branch: plan.branch, path: plan.path, replaces: plan.fileSha !== null, title: plan.title };
  if (!argv.includes('--confirm')) {
    deps.out(JSON.stringify(terminalSafeDeep({ ...shown, note: 'Nothing was written. Run again with --confirm to open the pull request.' }), null, 2));
    return 0;
  }
  if (config?.postingEnabled !== true) {
    deps.err('writes.github_posting_enabled is off, so nothing was written to the policy repository.');
    return 2;
  }
  const opened = await openPolicyPullRequest(deps.writer([source.repository]), deps.db, policyId, plan);
  deps.out(JSON.stringify(terminalSafeDeep({ ...shown, pull: opened.number, url: opened.url }), null, 2));
  return 0;
}

export async function policyCommand(argv: string[]): Promise<number> {
  const [action, argument] = argv;
  const scope = scopeFlag(argv);
  if (typeof scope === 'string') {
    console.error(scope);
    return 2;
  }
  if (action === 'fetch') {
    const source = configAt(checkoutRoot())?.policySource ?? null;
    if (source === null) {
      console.log(JSON.stringify({ policy_source: null }));
      return 0;
    }
    try {
      const result = await fetchPolicySource(new GitHubClient({ allowlist: [source.repository] }), source);
      if ('error' in result) {
        console.error(`Policy repository not updated: ${result.error}.`);
        return 1;
      }
      for (const warning of result.warnings) console.error(`Warning: ${warning}.`);
      const { root: _root, ...snapshot } = result.snapshot;
      console.log(JSON.stringify(terminalSafeDeep({ ...snapshot, fetched: result.fetched }), null, 2));
      return 0;
    } catch (error) {
      console.error(`Policy repository not read: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  const db = openDatabase();
  try {
    if (action === 'export') {
      return await policyExportCommand(argv.slice(1), {
        root: checkoutRoot(),
        db,
        client: (allowlist) => new GitHubClient({ allowlist }),
        writer: (allowlist) => new ReviewWriter({ allowlist }),
        out: (text) => console.log(text),
        err: (text) => console.error(text),
      });
    }
    // In team mode a policy is approved by its merged pull request, not here (docs/adr/0049).
    const team = action === 'approve' || action === 'rollback' ? (configAt(checkoutRoot())?.policySource ?? null) : null;
    if (team !== null) {
      console.error(`In team mode a policy is approved by merging it in ${team.repository} with a maintainer's review. Run \`policy export <policy-id> --pr\` instead.`);
      return 2;
    }
    switch (action) {
      case undefined:
      case 'show':
        // Shown, not changed: a stored rule still matches the category it was proposed from.
        console.log(JSON.stringify(terminalSafeDeep({ policies: scope === null ? listPolicies(db) : listPolicies(db, scope) }), null, 2));
        return 0;

      case 'approve': {
        if (argument === undefined) {
          console.error('policy approve needs a policy id.');
          return 2;
        }
        const result = approvePolicy(db, argument);
        if (!result.ok) {
          console.error(result.error);
          return 1;
        }
        console.log(`Approved policy version ${result.version}.`);
        return 0;
      }

      case 'rollback': {
        const version = Number(argument);
        if (!Number.isInteger(version)) {
          console.error('policy rollback needs a version number.');
          return 2;
        }
        const result = scope === null ? rollbackTo(db, version) : rollbackTo(db, version, scope);
        if (!result.ok) {
          console.error(result.error);
          return 1;
        }
        console.log(`Rolled back to policy version ${result.version}.`);
        return 0;
      }

      default:
        console.error(`Unknown policy action "${action}". Expected show, approve, rollback, fetch or export.`);
        return 2;
    }
  } finally {
    db.close();
  }
}
