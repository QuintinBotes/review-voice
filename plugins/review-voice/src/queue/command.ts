import type { GitHubClient } from '../github/client.ts';
import type { Database } from '../store/db.ts';
import { QUEUE_SOURCES, type QueueConfig, type QueueSource } from './config.ts';
import { buildQueue, type QueueEntry, type QueueResult } from './queue.ts';
import { describeRisk, type RankContext } from './rank.ts';
import { isFailure, settledHeads, type WatchHead } from '../store/watch.ts';

export interface QueueCommandDeps {
  /** The loaded repository config, or null outside a repository. */
  config:
    | ({ allowlist: string[]; queue: QueueConfig; warnings: string[]; watch?: { maxAttemptsPerHead: number } } & Omit<RankContext, 'weights'>)
    | null;
  client: (allowlist: string[]) => GitHubClient;
  openDb: () => Database;
  now: Date;
  out: (text: string) => void;
  err: (text: string) => void;
}

const LABEL: Record<QueueEntry['action']['kind'], string> = {
  review: 'REVIEW',
  'verdict-only': 'VERDICT-ONLY',
  'recheck-ci': 'RECHECK-CI',
  skip: 'SKIP',
  surface: 'SURFACE',
  wait: 'WAITING',
  claimed: 'CLAIMED',
};

function line(entry: QueueEntry): string {
  const rule =
    entry.action.kind === 'skip'
      ? ` (${entry.action.rule}${entry.action.reasons === undefined ? '' : `: ${entry.action.reasons.join('; ')}`})`
      : entry.action.kind === 'surface'
        ? ` (${entry.action.signals.map((signal) => signal.detail).join('; ')})`
        : entry.action.kind === 'wait'
          ? ` (for ${entry.action.logins.join(', ')})`
          : entry.action.kind === 'claimed'
            ? ` (claimed-by ${entry.action.login})`
          : entry.action.kind === 'review' && entry.action.note !== undefined
            ? ` (${entry.action.note})`
            : '';
  // Ranked (#593 part c): the score, the planned mode and lenses, then the score's parts on their own line.
  const risk =
    entry.risk === undefined
      ? ''
      : ` risk ${entry.risk.score.toFixed(2)} ${entry.risk.mode ?? 'mode unknown'} lenses: ${entry.risk.lenses.join(', ') || 'none'}\n  ${describeRisk(entry.risk)}`;
  return `${LABEL[entry.action.kind]} ${entry.repository}#${entry.pull} ${entry.head.slice(0, 7)} @${entry.author} [${entry.sources.join(', ')}]${rule}${risk}`;
}

/** One line per entry, then the totals. */
export function renderQueue(result: QueueResult): string {
  return [
    ...result.entries.map(line),
    `${result.entries.length} listed, ${result.notReached.length} not reached, ` +
      `${result.outsideAllowlist} outside the allowlist, truncated: ${result.truncated ? 'yes' : 'no'}`,
  ].join('\n');
}

/** Per repository, the team-requested pull requests of one pass and how many touch mostly code the team does not own (#593). */
export interface OwnershipSpread {
  repository: string;
  teamRequested: number;
  /** Owned share below one half. */
  mostlyUnowned: number;
  /** The relevance check ran but could not tell the share (no CODEOWNERS, say). */
  unknown: number;
  /** The relevance check did not run: another source asked too, or an earlier rule decided the entry. */
  notMeasured: number;
}

/** The ownership spread over every listed and not-reached entry, by repository name. */
export function ownershipSpread(result: QueueResult): OwnershipSpread[] {
  const spread = new Map<string, OwnershipSpread>();
  for (const entry of [...result.entries, ...result.notReached]) {
    if (!entry.sources.includes('team')) continue;
    const key = entry.repository.toLowerCase();
    const row = spread.get(key) ?? { repository: entry.repository, teamRequested: 0, mostlyUnowned: 0, unknown: 0, notMeasured: 0 };
    spread.set(key, row);
    row.teamRequested += 1;
    if (entry.ownedShare === undefined) row.notMeasured += 1;
    else if (entry.ownedShare === null) row.unknown += 1;
    else if (entry.ownedShare < 0.5) row.mostlyUnowned += 1;
  }
  return [...spread.values()].sort((a, b) => a.repository.localeCompare(b.repository));
}

export function renderOwnershipSpread(spread: OwnershipSpread[], relevanceOn: boolean): string {
  if (!relevanceOn) return 'Ownership spread: queue.relevance is not configured, so no owned share was measured.';
  return [
    'Ownership spread (team-requested pull requests; mostly unowned means an owned share below 0.50):',
    ...spread.map(
      (row) =>
        `${row.repository}: ${row.mostlyUnowned} of ${row.teamRequested} mostly unowned` +
        `, ${row.unknown} share unknown, ${row.notMeasured} not measured`,
    ),
    ...(spread.length === 0 ? ['no team-requested pull requests in this pass'] : []),
  ].join('\n');
}

/** One line per head the watcher left for a person, then the count. */
export function renderSettled(heads: WatchHead[]): string {
  return [
    ...heads.map(
      (head) =>
        `${head.status.toUpperCase()} ${head.repository}#${head.pull} ${head.head.slice(0, 7)}` +
        (isFailure(head.status) ? ` (${head.attempts} attempts)` : '') +
        (head.detail === null ? '' : ` ${head.detail}`),
    ),
    `${heads.length} left for a person`,
  ].join('\n');
}

/**
 * `review-voice queue [--json] [--source <s>]... [--max <n>] [--settled] [--report] [--include-claimed]`. Read-only.
 * Exit 0, or 2 on a bad invocation or an empty allowlist.
 */
export async function queueCommand(argv: string[], deps: QueueCommandDeps): Promise<number> {
  const sources: QueueSource[] = [];
  for (const [index, arg] of argv.entries()) {
    if (arg !== '--source') continue;
    const value = argv[index + 1];
    if (value === undefined || !(QUEUE_SOURCES as readonly string[]).includes(value)) {
      deps.err(`--source takes one of ${QUEUE_SOURCES.join(', ')}.`);
      return 2;
    }
    sources.push(value as QueueSource);
  }

  let max: number | undefined;
  const maxIndex = argv.indexOf('--max');
  if (maxIndex !== -1) {
    max = Number(argv[maxIndex + 1]);
    if (!Number.isInteger(max) || max <= 0) {
      deps.err('--max takes a whole number above zero.');
      return 2;
    }
  }

  const config = deps.config;
  for (const warning of config?.warnings ?? []) deps.err(`Warning: ${warning}`);
  // The watcher's cap, so the queue and the watcher agree on which failed heads are done.
  const maxAttemptsPerHead = config?.watch?.maxAttemptsPerHead ?? 2;

  if (argv.includes('--settled')) {
    const db = deps.openDb();
    try {
      const heads = settledHeads(db, maxAttemptsPerHead);
      deps.out(argv.includes('--json') ? JSON.stringify(heads, null, 2) : renderSettled(heads));
      return 0;
    } finally {
      db.close();
    }
  }
  if (config === null) {
    deps.err('Run this inside a git repository, or set REVIEW_VOICE_CONFIG to the absolute path of a config file.');
    return 2;
  }
  if (config.allowlist.length === 0) {
    deps.err('No repositories are allowlisted. Run /review-voice:init first.');
    return 2;
  }

  const queue: QueueConfig = {
    ...config.queue,
    // Teams turn the team search on whether or not `team` is listed; an
    // explicit --source list is taken as it is.
    sources:
      sources.length > 0
        ? [...new Set(sources)]
        : [...new Set<QueueSource>([...config.queue.sources, ...(config.queue.teams.length > 0 ? ['team' as const] : [])])],
    maxPerPass: max ?? config.queue.maxPerPass,
    includeClaimed: argv.includes('--include-claimed'),
  };
  if (sources.includes('team') && queue.teams.length === 0) {
    deps.err('--source team needs queue.teams in the config.');
    return 2;
  }

  const client = deps.client(config.allowlist);
  const { data: viewer } = await client.get<{ login?: string }>('/user');
  if (typeof viewer?.login !== 'string' || viewer.login.length === 0) {
    deps.err('Could not read the authenticated GitHub user.');
    return 1;
  }

  const db = deps.openDb();
  try {
    const rankContext = { humanReview: config.humanReview, costMode: config.costMode, modeByLabel: config.modeByLabel, firstPartyPaths: config.firstPartyPaths };
    const result = await buildQueue({ client, db, config: queue, me: viewer.login, now: deps.now, maxAttemptsPerHead, allowlist: config.allowlist, rankContext });
    const report = argv.includes('--report') ? ownershipSpread(result) : undefined;
    if (argv.includes('--json')) deps.out(JSON.stringify(report === undefined ? result : { ...result, ownership: report }, null, 2));
    else deps.out([renderQueue(result), ...(report === undefined ? [] : [renderOwnershipSpread(report, queue.relevance !== undefined)])].join('\n'));
    return 0;
  } finally {
    db.close();
  }
}
