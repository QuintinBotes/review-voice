import { GitHubError } from '../github/client.ts';
import { claimLabel, ReviewWriter, type ClaimConclusion } from '../github/writer.ts';
import { POSTING_OFF } from '../publish/post.ts';
import { flag, githubClient, inProcessState, repositoryConfig } from './shared.ts';

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * `review-voice claim`: the `review-voice` check run that tells teammates'
 * queues a head is being reviewed (docs/adr/0048). `review --pr --post` runs it
 * at the start and again at the end; behind the same posting switch as `post`.
 * When GitHub refuses the check run (403 or 404: only a GitHub App may create
 * one), the claim is a `review-voice:claimed-by:<login>` label instead, which
 * `--end-label` removes.
 */
export async function claimCommand(argv: string[]): Promise<number> {
  const repository = flag(argv, '--repository');
  const pullNumber = Number(flag(argv, '--pr'));
  const end = flag(argv, '--end');
  const head = flag(argv, '--head');
  const conclusion = flag(argv, '--conclusion');
  const login = flag(argv, '--login');
  const endLabel = argv.includes('--end-label');
  if (repository === null || !/^[^/\s]+\/[^/\s]+$/.test(repository) || !Number.isInteger(pullNumber) || pullNumber < 1) {
    console.error('claim needs --repository <owner/repo> and --pr <number>.');
    return 2;
  }
  const bad = endLabel
    ? login === null || end !== null
    : end === null
      ? head === null || !SHA.test(head)
      : !/^[1-9][0-9]*$/.test(end) || login === null || (conclusion !== 'neutral' && conclusion !== 'cancelled');
  if (bad) {
    console.error('claim needs --head <sha> to start, --end <id> --login <login> --conclusion neutral|cancelled to complete, or --end-label --login <login> to remove a claim label.');
    return 2;
  }
  const writer = new ReviewWriter({ allowlist: [repository], ...(inProcessState()?.fetchImpl === undefined ? {} : { fetchImpl: inProcessState()!.fetchImpl }) });
  try {
    if (endLabel) {
      try {
        await writer.removeClaimLabel(repository, pullNumber, login!);
      } catch (error) {
        // Already gone (removed by hand, or the pull request lost it): nothing to complete.
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
      }
      console.log(JSON.stringify({ status: 'completed', label: claimLabel(login!) }));
      return 0;
    }
    if (end !== null) {
      const summary = conclusion === 'neutral' ? `Review Voice reviewed #${pullNumber} at this head.` : `The review of #${pullNumber} stopped before it was recorded.`;
      await writer.endClaim(repository, Number(end), login!, conclusion as ClaimConclusion, summary);
      console.log(JSON.stringify({ status: 'completed', id: Number(end), conclusion }));
      return 0;
    }
    if (!(repositoryConfig()?.postingEnabled ?? false)) {
      console.log(JSON.stringify({ status: 'skipped', reason: POSTING_OFF }));
      return 0;
    }
    const viewer = await githubClient([repository]).get<{ login?: string }>('/user').then(({ data }) => data.login, () => undefined);
    if (typeof viewer !== 'string' || viewer === '') {
      console.log(JSON.stringify({ status: 'skipped', reason: 'the authenticated GitHub login could not be read' }));
      return 0;
    }
    let id: number | null;
    try {
      id = await writer.startClaim(repository, head!, viewer, `Review Voice is reviewing #${pullNumber} at this head for ${viewer}.`);
    } catch (error) {
      if (!(error instanceof GitHubError && (error.status === 403 || error.status === 404))) throw error;
      // The token may not create check runs; the label says the same to a teammate's queue (docs/adr/0048).
      await writer.addLabels(repository, pullNumber, [claimLabel(viewer)]);
      console.log(JSON.stringify({ status: 'claimed', label: claimLabel(viewer), login: viewer }));
      return 0;
    }
    console.log(JSON.stringify({ status: 'claimed', id, login: viewer }));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
