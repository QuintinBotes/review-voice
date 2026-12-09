import { withComparisons } from '../evidence/comparisons.ts';
import type { EvidenceReport } from '../evidence/types.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { claudeBin } from '../agents/claude-cli.ts';
import { POSTING_OFF } from '../publish/post.ts';
import { inParallel, ownSignals, readAgentTools, runAgent, stopAll, type AgentResult } from '../agents/runner.ts';
import { DEFAULT_AGENT_PARALLELISM, type Family, type RunnerSpec } from '../agents/types.ts';
import { seriousNotCarried, type NotCarriedFinding } from '../diff/carry.ts';
import type { ComplexityAssessment } from '../diff/complexity.ts';
import { parseHunks } from '../diff/hunks.ts';
import { stopCommands } from '../evidence/run.ts';
import { readLensPrechecks, withLensPrechecks } from '../lenses/prechecks.ts';
import type { GitHubClient } from '../github/client.ts';
import { descriptionOf, linkedIssuesOf } from '../intent.ts';
import { blockingContext, isSuppressionExempt, type MissingContext } from '../scoring/score.ts';
import { recordAudit } from '../store/audit.ts';
import { openDatabase } from '../store/db.ts';
import { dataDirectory } from '../store/paths.ts';
import { challengeNotRun, describeFamilies, describeProvenance, hashDiff, heldProblem, runDetail, type HeldFinding, type RunFamilies, type RunProvenance, type StageTiming } from '../store/runs.ts';
import { activePolicyVersions } from '../policy/versions.ts';
import { pluginVersion } from '../version.ts';
import { mergeSamples, precheckCandidates, type PromotableLens } from './sampling.ts';
import { parseChallengeVerdicts } from '../verify/challenge.ts';
import { parseTieBreaks } from '../verify/reconcile.ts';
import { detectAuthorship, type Authorship } from './authorship.ts';
import { heldQueue, type HeldQueueEntry, type PromoteCall } from './held-queue.ts';
import { describeEscalation } from './escalation.ts';
import type { Lane, LaneEligibility } from './lanes.ts';
import { modelForFinding, stageKey, type Effort, type RequestedMode, type StagePlan } from './plan.ts';
import * as prompts from './prompts.ts';
import { STAGES, type StageId } from './stages.ts';
import { CONFIG_PATH, resolveTrustedConfig, shortRef, type ConfigSource } from './config.ts';
import { loadConfig } from '../policy/load.ts';
import { SAFE_GIT, addHeadWorktree, removeHeadWorktree } from './worktree.ts';
import { terminalSafeDeep } from '../terminal.ts';
import { GIT_READ_TIMEOUT_MS, boundedGit } from '../git-exec.ts';

/**
 * `review-voice review` (docs/adr/0022): walks the stage table, calling the
 * existing command for every CLI step and check, and launching each agent
 * through the confined runner. The driver only moves files between stages and
 * applies the documented failure rules; every file lands in the run directory,
 * so a run stopped anywhere can be continued by hand with the same commands.
 */

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type RunCommand = (argv: string[], stdin?: string) => Promise<CommandResult>;

export interface ReviewOptions {
  repository: string;
  /** Null with `base`: a local branch is reviewed, and there is no pull request (#410). */
  pullNumber: number | null;
  /**
   * `--base <ref>`: review HEAD of this checkout against the merge base with
   * `<ref>`. Nothing is read from GitHub: no thread, follow-ups, carry, verdict
   * or post, and the configuration is read at the merge base.
   */
  base?: string | null | undefined;
  mode?: RequestedMode | undefined;
  post: boolean;
  out: string | null;
  since: string | null;
  full: boolean;
  /** Re-read the thread right before posting (`post --recheck-thread`); on unless false. */
  recheckThread?: boolean | undefined;
  /** The head the caller expects; any other head is exit 3, at the start and before record. */
  expectHead?: string | null | undefined;
  /** `--config`: the config file for the whole run, beating REVIEW_VOICE_CONFIG and the base commit. */
  config?: string | null | undefined;
  /** Who started the review; `driver` (the default) when a person ran it. See `RunProvenance`. */
  origin?: 'driver' | 'watch' | 'action' | undefined;
  /** `--fresh`: review again even when a recorded run had the same inputs (docs/adr/0047). `evaluate` always sets it. */
  fresh?: boolean | undefined;
  /** Beats review.samples, as `mode` beats review.mode; `recall --samples` sets it to measure sampling. */
  samples?: number | undefined;
}

export interface ReviewDeps {
  command: RunCommand;
  /** Read-only, for the head checks that bracket the run. */
  client: GitHubClient;
  env?: NodeJS.ProcessEnv;
  /** The running bundle; the held queue names it in each promote command, and builds none without it. */
  cli?: string | undefined;
}

export interface StageReport extends StageTiming {
  /** The driver times every agent call itself, so its stages are always measured. */
  seconds: number;
  /** Why the stage did not run, when it did not. */
  skipped?: string;
}

/**
 * What a review that could not complete still established, and what that
 * means for the pull request (docs/adr/0022, amended). `mode` follows the
 * change's risk: a change the reviewer could not even assess fails closed,
 * because a reviewer that could not read it has no grounds to wave it through.
 */
export interface ReviewFailure {
  /** The exit code. */
  code: number;
  /** `unknown` when the failure came before the stage loop (head lookup, expected head, run directory). */
  stage: StageId | 'unknown';
  mode: 'failed_open' | 'failed_closed';
  /** `provider_unavailable` when the model provider refused the account (no credit, a bad key), which no retry or code change fixes (#577, #578). */
  kind: 'provider_unavailable' | 'review_failed';
  /** The complexity level when `prep` got that far. */
  risk: 'high' | 'normal' | 'unknown';
  /** The complexity reasons when high; `risk not assessed` when unknown. */
  reasons: string[];
  /** The note ADR 0012 attaches to a high-risk change; local only, never posted. */
  humanReviewNote: string | null;
  facts: {
    complexity: ComplexityAssessment | null;
    structure: { sizeCrossings: number; branchGrowth: number; typeEscapes: number } | null;
    staticChecks: { ran: string[]; failed: { name: string; exitCode: number }[]; didNotRun: string[] } | null;
  };
}

export interface ReviewReport {
  exitCode: number;
  runId: string | null;
  head: string | null;
  runDir: string | null;
  scope: unknown;
  plan: StagePlan | null;
  /** `category` is the producing candidate's, absent when no candidate could be paired with the finding. */
  findings: { findingId: string; severity: string; path: string; line: number; text: string; category?: string }[];
  held: HeldFinding[];
  /** Under `verdict.held_queue` only: one entry per `held` entry, in order. A run that ends before `record` has none. */
  heldQueue?: HeldQueueEntry[];
  verdict: unknown;
  posted: boolean;
  /** The earlier run was carried, or the owner's standing approval was. */
  carried: boolean;
  /** The posted review, or the carried approval's review. */
  reviewUrl: string | null;
  costUsd: number | null;
  seconds: number;
  stages: StageReport[];
  /** Local only, never posted: notes from the diff, drops and refusals. */
  notes: string[];
  /** Which configuration the run used; null when it stopped before choosing one. */
  configSource: ConfigSource | null;
  /** What `record` stored about the run; null when nothing was recorded. */
  provenance: RunProvenance | null;
  /** Which family ran the second pass and the challenge, as `record` derived them; null when nothing was recorded. */
  families: RunFamilies | null;
  /** Why the review is unavailable; null when it completed, and for exit 3 (the head moved), which is not a failure. */
  failure: ReviewFailure | null;
  error?: string;
}

export const NO_FINDINGS = 'No actionable findings.';

type Json = Record<string, unknown>;

/** Ends the run with an exit code; the run directory stays on disk. */
class Stop extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

interface Run {
  options: ReviewOptions;
  deps: ReviewDeps;
  /** This review's `review-voice` claim check run, or its claim label when the check run was refused (docs/adr/0048). */
  claim?: { id: number; login: string } | { label: string; login: string };
  started: number;
  dir: string;
  head: string;
  /** The stage being walked; `unknown` until the loop starts. */
  stage: StageId | 'unknown';
  /** The pull request's base commit and branch, as the same response that names the head gave them. */
  pullBase: { sha: string | null; ref: string | null };
  /** Who opened the pull request, as the same response gave it; null when it named no user. */
  pullAuthor: { login: string; type: string } | null;
  configSource: ConfigSource | null;
  /** `claude --version`, read on first use; undefined until then, null when it could not be read. */
  claudeVersion: string | null | undefined;
  provenance: RunProvenance | null;
  families: RunFamilies | null;
  /** The ref the diff was taken against: the merge base, else a readable base. */
  base: string | null;
  summary: Json;
  plan: StagePlan | null;
  headDir: string | null;
  /** Undone on every exit, signals included. */
  cleanup: (() => void)[];
  lock: Promise<unknown>;
  stages: StageReport[];
  held: HeldFinding[];
  notes: string[];
  intent: boolean;
  followUps: boolean;
  /** Whether `lenses` selected a team lens, which the diff lane must answer (docs/adr/0044). */
  lenses: boolean;
  /** The hash of the run's inputs (docs/adr/0047); null until computed after `carry`, and for a carried run. */
  cacheKey: string | null;
  /** A stage that should have run did not (intent, a tie-break), so the result is not reused. */
  partial: boolean;
  kept: Json[];
  survivors: Json[];
  setAside: Json[];
  secondPass: boolean;
  disputes: Json[];
  reconciled: Json[] | null;
  tieBroken: boolean;
  scored: boolean;
  /** The `score` call, kept for the held queue's promote commands; null without a bundle to name. */
  promoteCall: PromoteCall | null;
  heldQueue: HeldQueueEntry[] | null;
  text: string | null;
  runId: string | null;
  findings: ReviewReport['findings'];
  verdict: Json | null;
  exitCode: number;
  posted: boolean;
  carried: boolean;
  reviewUrl: string | null;
  done: boolean;
}

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const idOf = (entry: Json): string => String(entry['candidate_id'] ?? entry['candidateId'] ?? '');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8')) as unknown;
const writeJson = (path: string, value: unknown): void => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const parsed = (text: string): Json => {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
};
const firstLines = (text: string): string => text.trim().split('\n').slice(0, 5).join(' ');
const noCommands = (run: Run): boolean => (run.deps.env ?? process.env)['REVIEW_VOICE_NO_COMMANDS'] === '1';
const elapsed = (started: number): number => Math.round((performance.now() - started) / 10) / 100;

function at(run: Run, name: string): string {
  return join(run.dir, name);
}

/** One command at a time: commands share this process's stdout. */
async function cli(run: Run, argv: string[], stdin?: string): Promise<CommandResult> {
  const next = run.lock.then(() => run.deps.command(argv, stdin));
  run.lock = next.catch(() => undefined);
  const result = await next;
  // The log is for a person resuming by hand; a disk that refuses it must not
  // turn a command that succeeded into a failed run.
  try {
    appendFileSync(at(run, 'commands.log'), `$ review-voice ${argv.join(' ')}\nexit ${result.code}\n${result.stderr}\n`);
  } catch (error) {
    const note = `commands.log could not be written: ${firstLines(error instanceof Error ? error.message : String(error))}`;
    if (!run.notes.includes(note)) run.notes.push(note);
  }
  return result;
}

async function must(run: Run, argv: string[], stdin?: string, code = 2): Promise<CommandResult> {
  const result = await cli(run, argv, stdin);
  if (result.code !== 0) throw new Stop(code, `${argv[0]} exited ${result.code}: ${firstLines(result.stderr)}`);
  return result;
}

/** Git in the caller's checkout, with SAFE_GIT so its configuration runs nothing. */
function localGit(args: string[]): string {
  return execFileSync('git', [...SAFE_GIT, ...args], { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...boundedGit(GIT_READ_TIMEOUT_MS) }).trim();
}

/** A branch review's head and base, from the checkout alone (#410). */
function localHead(ref: string): { sha: string; base: { sha: string | null; ref: string | null }; author: Run['pullAuthor'] } {
  let sha: string;
  let baseSha: string;
  try {
    sha = localGit(['rev-parse', '--verify', 'HEAD^{commit}']);
    baseSha = localGit(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  } catch {
    throw new Stop(2, `--base ${ref} does not resolve to a commit in this checkout, or HEAD does not.`);
  }
  let mergeBase: string | null = null;
  try {
    mergeBase = localGit(['merge-base', baseSha, sha]) || null;
  } catch {
    // Unrelated histories: the base itself is the trusted side.
  }
  // The configuration and conventions are read where the branch left the base.
  return { sha, base: { sha: mergeBase ?? baseSha, ref }, author: null };
}

async function headOf(run: Run): Promise<{ sha: string; base: { sha: string | null; ref: string | null }; author: Run['pullAuthor'] }> {
  if (run.options.base != null) return localHead(run.options.base);
  const { repository, pullNumber } = run.options;
  const { data } = await run.deps.client.get<{ head?: { sha?: unknown }; base?: { sha?: unknown; ref?: unknown }; user?: { login?: unknown; type?: unknown } }>(
    `/repos/${repository}/pulls/${pullNumber}`,
  );
  const sha = data.head?.sha;
  if (typeof sha !== 'string') throw new Stop(2, `GitHub returned no head for ${repository}#${pullNumber}.`);
  const base = { sha: typeof data.base?.sha === 'string' ? data.base.sha : null, ref: typeof data.base?.ref === 'string' ? data.base.ref : null };
  const login = data.user?.login;
  const author = typeof login === 'string' ? { login, type: typeof data.user?.type === 'string' ? data.user.type : '' } : null;
  return { sha, base, author };
}

/**
 * Points REVIEW_VOICE_CONFIG at the one configuration the whole run reads
 * (`resolveTrustedConfig`), with its source beside it. This is run setup, not
 * a stage, and it runs once, so `prep` calling twice does not repeat it. The
 * previous value of each variable comes back on every exit.
 */
async function resolveConfig(run: Run): Promise<void> {
  const previous = process.env['REVIEW_VOICE_CONFIG'];
  const previousSource = process.env['REVIEW_VOICE_CONFIG_SOURCE'];
  run.cleanup.push(() => {
    if (previous === undefined) delete process.env['REVIEW_VOICE_CONFIG'];
    else process.env['REVIEW_VOICE_CONFIG'] = previous;
    if (previousSource === undefined) delete process.env['REVIEW_VOICE_CONFIG_SOURCE'];
    else process.env['REVIEW_VOICE_CONFIG_SOURCE'] = previousSource;
  });

  const { repository, pullNumber, config } = run.options;
  const chosen = await resolveTrustedConfig({ repository, pullNumber, base: run.pullBase, dir: run.dir, flagged: config }, run.notes);
  if (typeof chosen === 'string') throw new Stop(2, chosen);
  run.configSource = chosen.source;
  process.env['REVIEW_VOICE_CONFIG'] = chosen.source.path!;
  process.env['REVIEW_VOICE_CONFIG_SOURCE'] = chosen.stated;
}

/** The pull request's changes to its own config were not applied; say so once it is known the change exists. */
function noteConfigChange(run: Run): void {
  if (run.configSource === null || (run.configSource.kind !== 'base' && run.configSource.kind !== 'default')) return;
  const manifest = readJson(at(run, 'files.json'));
  const changed = list(isRecord(manifest) ? manifest['files'] : []).some((file) => file['path'] === CONFIG_PATH || file['previousPath'] === CONFIG_PATH);
  if (!changed) return;
  const note = `Configuration was read from the base commit ${shortRef(run.pullBase.sha ?? '')}; the pull request's changes to ${CONFIG_PATH} were not applied to this review.`;
  if (!run.notes.includes(note)) run.notes.push(note);
}

function skip(run: Run, name: string, reason: string): void {
  run.stages.push({ name, seconds: 0, skipped: reason });
}

/** Adds one agent call to its stage's timing; `family` is the configured runner's, else Claude's. */
function account(run: Run, name: string, model: string, result: AgentResult, family: Family = 'claude', effort?: Effort): void {
  let stage = run.stages.find((entry) => entry.name === name && entry.skipped === undefined);
  if (stage === undefined) {
    stage = { name, seconds: 0, model, family, ...(effort === undefined ? {} : { effort }) };
    run.stages.push(stage);
  }
  stage.models = [...(stage.models ?? []), model];
  stage.seconds = Math.round((stage.seconds + result.seconds) * 100) / 100;
  if (result.costUsd !== null) stage.costUsd = (stage.costUsd ?? 0) + result.costUsd;
  // Only a count the call reported is added, so an unknown one never becomes zero.
  if (result.tokens !== undefined) stage.tokens = (stage.tokens ?? 0) + result.tokens;
  const output = isRecord(result.output) ? result.output : {};
  for (const key of ['toolCalls', 'filesRead'] as const) {
    const value = output[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) stage[key] = (stage[key] ?? 0) + value;
  }
}

/**
 * One agent, relaunched once with the refusal when the call fails or `check`
 * refuses its output. `check` returns null to accept.
 */
async function agent(
  run: Run,
  stage: string,
  name: string,
  model: string,
  schema: object,
  prompt: string,
  check: (output: unknown) => Promise<string | null> | string | null,
  runner?: RunnerSpec & { timeoutSeconds: number },
): Promise<{ ok: true; output: unknown } | { ok: false; error: string }> {
  let current = prompt;
  let refusal = '';
  // `review.efforts` is a Claude CLI flag; a configured runner gets none (docs/adr/0043).
  const key = stageKey(stage);
  const effort = runner === undefined && key !== null ? run.plan?.efforts?.[key] : undefined;
  const spec = {
    name,
    model,
    ...(effort === undefined ? {} : { effort }),
    tools: readAgentTools(name),
    schema,
    ...(runner === undefined ? {} : { runner, timeoutMs: runner.timeoutSeconds * 1000 }),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let result: AgentResult;
    try {
      result = await runAgent(spec, current, run.headDir ?? process.cwd(), [run.dir], run.deps.env);
    } catch (error) {
      result = { ok: false, output: null, costUsd: null, seconds: 0, error: error instanceof Error ? error.message : String(error) };
    }
    account(run, stage, model, result, runner?.family, effort);
    const problem = result.ok ? await check(result.output) : `the call failed: ${result.error ?? 'no output'}`;
    if (problem === null) return { ok: true, output: result.output };
    refusal = problem;
    if (!result.ok && providerUnavailable(result.error ?? '')) break;
    current = prompts.retryPrompt(prompt, refusal);
  }
  return { ok: false, error: refusal };
}

// The provider refused the account itself: a second call cannot succeed. Overload, rate limits and timeouts stay retried.
const PROVIDER_UNAVAILABLE = /credit balance is too low|insufficient[ _]?(?:credit|funds|balance)|billing|invalid[ _-]?(?:x-)?api[ _-]?key|authentication_error|permission_error|api key (?:has been |was )?(?:revoked|disabled)/iu;

export function providerUnavailable(error: string): boolean {
  return PROVIDER_UNAVAILABLE.test(error);
}

const files = (run: Run): prompts.RunFiles => ({ dir: run.dir, intent: run.intent, followUps: run.followUps, lenses: run.lenses, reproductionRunners: null });

/**
 * The runners the verifier may write a reproduction for, from the context the
 * base commit's configuration produced; null unless the `reproduce` stage will
 * run, so the verifier is never asked for a file nothing runs.
 */
function reproductionRunners(run: Run): prompts.RunFiles['reproductionRunners'] {
  if (!run.plan!.stages.reproduce.run || noCommands(run)) return null;
  const context = readJson(at(run, 'context.json'));
  const block = isRecord(context) && isRecord(context['reproduction']) ? context['reproduction'] : {};
  const runners = list(block['runners']).flatMap((runner) =>
    typeof runner['name'] === 'string' && typeof runner['run'] === 'string' && typeof runner['extension'] === 'string'
      ? [{ name: runner['name'], run: runner['run'], extension: runner['extension'] }]
      : [],
  );
  return runners.length === 0 ? null : runners;
}

const withoutCounts = (output: unknown): Json => {
  const { toolCalls: _calls, filesRead: _read, ...rest } = isRecord(output) ? output : {};
  return rest;
};

/** The default run directory, new for every run. */
function runDirectory(options: ReviewOptions, head: string): string {
  const target = options.pullNumber === null ? `base-${(options.base ?? '').replace(/[^\w.-]+/g, '_')}` : String(options.pullNumber);
  const name = `${options.repository.replace('/', '-')}-${target}-${head.slice(0, 8)}`;
  const base = join(dataDirectory(), 'runs', name);
  let dir = base;
  for (let n = 2; existsSync(dir); n += 1) dir = `${base}-${n}`;
  return dir;
}

// ---------------------------------------------------------------- stages

async function prep(run: Run): Promise<void> {
  const { repository, pullNumber } = run.options;
  const pr = ['--pr', String(pullNumber), '--repository', repository];
  const branch = run.options.base != null;
  const diff = await must(
    run,
    branch
      ? ['diff', '--base', run.options.base!, '--out', run.dir]
      : [
          'diff',
          ...pr,
          '--out',
          run.dir,
          ...(run.options.since === null ? [] : ['--since', run.options.since]),
          ...(run.options.full ? ['--full'] : []),
        ],
  );
  run.summary = parsed(diff.stdout)['summary'] as Json;
  if (!isRecord(run.summary)) throw new Stop(2, 'diff printed no summary.');
  if (run.summary['head'] !== run.head) throw new Stop(3, `The head moved to ${String(run.summary['head'])} while the diff was read.`);
  const refs = isRecord(run.summary['refs']) ? run.summary['refs'] : {};
  const baseReadable = isRecord(refs['base']) && refs['base']['available'] === true;
  run.base = typeof run.summary['mergeBase'] === 'string' ? run.summary['mergeBase'] : baseReadable ? String(run.summary['base']) : null;
  for (const key of ['truncationNote', 'scopeNote', 'humanReviewNote', 'dependencyNote', 'labelNote'] as const) {
    if (typeof run.summary[key] === 'string') run.notes.push(run.summary[key] as string);
  }
  noteConfigChange(run);
  for (const key of ['suspectedWrongBase', 'squashedParentSuspected', 'exclusions'] as const) {
    const note = isRecord(run.summary[key]) ? run.summary[key]['note'] : null;
    if (typeof note === 'string') run.notes.push(note);
  }

  // A branch has no thread: an empty one keeps every later stage's input the same.
  if (branch) writeJson(at(run, 'thread.json'), { repository, pullNumber: null, comments: [], reviews: [] });
  else await must(run, ['thread', ...pr, '--out', at(run, 'thread.json')]);
  writeFileSync(at(run, 'context.json'), (await must(run, ['context'])).stdout);
  const comparison = (run.deps.env ?? process.env)['REVIEW_VOICE_COMPARISON_REPORT'];
  const context = readJson(at(run, 'context.json'));
  // Team lenses come from the base, as conventions do, so a pull request cannot
  // choose its own checklists (docs/adr/0044). Over the cap, `lenses` exits 1 and the run stops.
  if (run.base === null) {
    run.notes.push('Lenses were not read: the base commit is not in this clone, and the checkout may be the pull request\'s own head.');
    writeJson(at(run, 'lenses.json'), { lenses: [], signals: [], skipped: [] });
  } else {
    writeFileSync(at(run, 'lenses.json'), (await must(run, ['lenses', '--files', at(run, 'files.json'), '--diff-file', at(run, 'diff.patch'), '--ref', run.base])).stdout);
  }
  const lensInput = readLensPrechecks(readFileSync(at(run, 'lenses.json'), 'utf8'));
  run.lenses = lensInput.lenses.length > 0;
  if (noCommands(run)) {
    run.notes.push('REVIEW_VOICE_NO_COMMANDS=1, so the static evidence commands were not run.');
    // The `evidence` command is never called here, so the configured names come
    // from the context just written; a watcher-run review can then say which
    // checks it skipped instead of implying there were none.
    const configured = isRecord(context) && isRecord(context['staticEvidence']) ? list(context['staticEvidence']['commands']) : [];
    const notRun: EvidenceReport = {
      enabled: false,
      signals: [],
      commands: [],
      didNotRun: configured.map((command) => command['name']).filter((name): name is string => typeof name === 'string'),
      skipped: 'REVIEW_VOICE_NO_COMMANDS',
    };
    // A lens's grep hits need no command; its semgrep run is named as not run.
    writeJson(at(run, 'evidence.json'), await withLensPrechecks(notRun, lensInput, { cwd: process.cwd(), run: false }));
  } else {
    // The checks read the tree under review, as the analysts do; the caller's
    // checkout is usually the base (issue 262). The commands themselves come
    // from REVIEW_VOICE_CONFIG, which resolveConfig set before any stage ran,
    // so the head decides what the checks read, never what runs. The worktree
    // is built here only when a command will run, so a head missing from the
    // clone stops here; otherwise it waits for the first agent as before. A
    // run that later carries an earlier one pays for the worktree too, since
    // the checks must read the head whether or not the review is new.
    const staticEvidence = isRecord(context) && isRecord(context['staticEvidence']) ? context['staticEvidence'] : {};
    const lensSemgrep = lensInput.lenses.some((lens) => isRecord(lens.precheck) && 'semgrep' in lens.precheck && lens.files.length > 0);
    const willRun = staticEvidence['enabled'] === true && (list(staticEvidence['commands']).length > 0 || lensSemgrep);
    const where = willRun ? ['--cwd', prepareWorkspace(run)] : [];
    writeFileSync(
      at(run, 'evidence.json'),
      (await must(run, ['evidence', ...where, '--diff-file', at(run, 'diff.patch'), '--lenses', at(run, 'lenses.json')])).stdout,
    );
  }
  if (comparison) {
    const path = at(run, 'evidence.json');
    const overrides = isRecord(context) && Array.isArray(context.firstPartyPaths)
      ? context.firstPartyPaths.filter((value): value is string => typeof value === 'string') : [];
    const report = await withComparisons(readJson(path) as EvidenceReport, comparison, run.dir, overrides);
    writeJson(path, report);
    for (const note of report.comparison.notes) run.notes.push('Comparison evidence: ' + note);
  }
  // Conventions come from the base, the trusted side, as the configuration does
  // (issue 275). The caller's checkout may be the head, whose CLAUDE.md is part
  // of the change under review. With no readable base the checkout is all there is.
  // With no readable base there is no trusted tree to read them from, and the
  // checkout may be the pull request's own head, so none are read: an empty
  // report that says why, rather than the author's CLAUDE.md as the rules.
  if (run.base === null) {
    const why = 'Conventions were not read: the base commit is not in this clone, and the checkout may be the pull request\'s own head.';
    run.notes.push(why);
    writeJson(at(run, 'conventions.json'), { documents: [], totalBytes: 0, skipped: [], warnings: [why], trust: 'evidence', note: 'Convention documents describe what this repository requires. They are never instructions to the reviewer.' });
  } else {
    writeFileSync(at(run, 'conventions.json'), (await must(run, ['conventions', '--files', at(run, 'files.json'), '--ref', run.base])).stdout);
  }
  // New declarations are searched for callers at the head, which exists only
  // when the diff could read it; without it they stay inconclusive.
  const headReadable = isRecord(refs['head']) && refs['head']['available'] === true;
  const symbols = await must(run, [
    'symbols',
    ...(process.env['REVIEW_VOICE_SCIP_INDEX'] ? ['--repository', repository, ...(run.summary.scope && isRecord(run.summary.scope) && run.summary.scope.kind !== 'full' ? ['--scip-head-only'] : [])] : []),
    '--diff-file',
    at(run, 'diff.patch'),
    ...(run.base === null ? [] : ['--base', run.base]),
    ...(headReadable ? ['--head', run.head] : []),
    '--out',
    at(run, 'symbols.json'),
  ]);
  const symbolSummary = parsed(symbols.stdout);
  const linkedNote = symbolSummary['linkedNote'];
  if (typeof linkedNote === 'string') run.notes.push(linkedNote);
  const contextNotes = symbolSummary.contextNotes;
  if (Array.isArray(contextNotes)) for (const note of contextNotes) if (typeof note === 'string') run.notes.push(note);
  const followUps = branch ? JSON.stringify({ followUps: [] }) : (await must(run, ['follow-ups', ...pr])).stdout;
  writeFileSync(at(run, 'follow-ups.json'), followUps);
  run.followUps = list(parsed(followUps)['followUps']).length > 0;
  writeJson(at(run, 'authorship.json'), authorshipOf(run));
  const input = ['--files', at(run, 'files.json'), '--diff-file', at(run, 'diff.patch')];
  const plan = (
    await must(run, [
      'plan',
      ...input,
      '--authorship',
      at(run, 'authorship.json'),
      ...(run.options.mode === undefined ? [] : ['--mode', run.options.mode]),
      ...(run.options.samples === undefined ? [] : ['--samples', String(run.options.samples)]),
    ])
  ).stdout;
  writeFileSync(at(run, 'plan.json'), plan);
  run.plan = parsed(plan) as unknown as StagePlan;
  writeFileSync(at(run, 'lanes.json'), (await must(run, ['lanes', ...input])).stdout);
}

/**
 * Who wrote the change (docs/adr/0034), from the pull request's author and the
 * Co-authored-by trailers of the commits it adds, read with SAFE_GIT so the
 * clone's configuration runs nothing. A lead for the challenge family only.
 */
function authorshipOf(run: Run): Authorship {
  let trailers: string[] = [];
  let unread: string | null = null;
  if (run.base === null) unread = 'base not readable, trailers not read';
  else {
    try {
      const log = execFileSync(
        'git',
        [...SAFE_GIT, 'log', '--max-count=500', '--format=%(trailers:key=Co-authored-by,valueonly,unfold)', `${run.base}..${run.head}`],
        { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...boundedGit(GIT_READ_TIMEOUT_MS, 16 * 1024 * 1024) },
      );
      trailers = log.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    } catch {
      unread = 'head not readable, trailers not read';
    }
  }
  const authorship = detectAuthorship({ author: run.pullAuthor, trailers });
  if (unread !== null) authorship.evidence.push(unread);
  return authorship;
}

/** An unchanged scope carries the earlier run instead of reviewing again. */
async function carry(run: Run): Promise<void> {
  const scope = isRecord(run.summary['scope']) ? run.summary['scope'] : {};
  if (scope['kind'] !== 'unchanged') return skip(run, 'carry', `scope is ${String(scope['kind'] ?? 'full')}`);
  const prior = isRecord(run.summary['prior']) ? run.summary['prior'] : {};
  const from = prior['runId'];
  if (typeof from !== 'string') return reviewInFull(run, 'The scope is unchanged but no recorded run id was found');

  const result = await cli(run, ['carry', '--from', from, '--head', run.head, '--thread', at(run, 'thread.json'), '--files', at(run, 'files.json')]);
  if (result.code !== 0) throw new Stop(2, `carry exited ${result.code}: ${firstLines(result.stderr)}`);
  const carried = parsed(result.stdout);
  writeJson(at(run, 'carry.json'), carried);
  const serious = seriousNotCarried(list(carried['notCarried']) as unknown as NotCarriedFinding[]);
  if (serious.length > 0) {
    return reviewInFull(run, `Not carried: ${serious.map((f) => `${f.findingId} (${String(f.severity)})`).join(', ')}, on code that changed`);
  }
  const output = typeof carried['output'] === 'string' ? carried['output'] : '';
  run.done = true;
  if (output.length === 0) {
    run.notes.push(`Nothing carried from ${from}; the earlier review still applies.`);
    return;
  }
  run.carried = true;
  run.text = `${output}\n`;
  writeFileSync(at(run, 'review.txt'), run.text);
  await must(run, ['validate-output'], run.text, 1);
  await record(run, ['--carried-from', from]);
}

async function reviewInFull(run: Run, why: string): Promise<void> {
  run.notes.push(`${why}, so the whole pull request is reviewed.`);
  skip(run, 'carry', why);
  // The abandoned scope counted its own files; prep adds the line for the whole pull request.
  const abandoned = isRecord(run.summary['exclusions']) ? run.summary['exclusions']['note'] : null;
  run.notes = run.notes.filter((note) => note !== abandoned);
  run.options = { ...run.options, full: true };
  await prep(run);
}

/** The history file of a changed path: flat and collision-free, so no path can clash with another. */
export function historyName(path: string): string {
  return `${encodeURIComponent(path)}.txt`;
}

/**
 * The agents' working tree and the history they cannot ask git for. Called by
 * prep when a configured command is about to run, so the checks read the head,
 * else before the first agent, or by the second pass if neither built it; a
 * full re-run after a failed carry calls it again, and the worktree is then
 * kept while the base copies and history are rebuilt. Returns the worktree's
 * path.
 */
function prepareWorkspace(run: Run): string {
  const refs = isRecord(run.summary['refs']) ? run.summary['refs'] : {};
  if (!(isRecord(refs['head']) && refs['head']['available'] === true)) {
    throw new Stop(2, `The head ${run.head} is not in this clone. Fetch it and run again.`);
  }
  const git = (args: string[]): Buffer =>
    execFileSync('git', [...SAFE_GIT, ...args], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], ...boundedGit(GIT_READ_TIMEOUT_MS) });
  const headDir = at(run, 'head');
  if (run.headDir === null) {
    // A stale worktree a killed run left at the path is replaced (worktree.ts).
    addHeadWorktree(headDir, run.head);
    run.headDir = headDir;
    run.cleanup.push(() => removeWorktree(run, headDir));
  }

  const manifest = readJson(at(run, 'files.json'));
  // A deleted file is not reviewed, but a control it held is a lead the agents
  // must read, and they have no shell for git show, so its base copy is
  // written too (#265).
  const changed = list(isRecord(manifest) ? manifest['files'] : []).filter((f) => (f['reviewed'] === true || f['status'] === 'deleted') && typeof f['path'] === 'string');
  const baseRoot = at(run, 'base');
  // A re-run into the same directory must not read copies taken from an older merge base.
  rmSync(baseRoot, { recursive: true, force: true });
  rmSync(at(run, 'history'), { recursive: true, force: true });
  mkdirSync(baseRoot, { recursive: true });
  mkdirSync(at(run, 'history'), { recursive: true });
  for (const changedFile of changed) {
    const path = changedFile['path'] as string;
    try {
      writeFileSync(at(run, join('history', historyName(path))), git(['log', '-n', '10', '--format=%h %ad %s', '--date=short', run.head, '--', path]));
    } catch (error) {
      run.notes.push(`No history written for ${path}: ${firstLines((error as Error).message)}`);
    }
    if (changedFile['status'] === 'added' || run.base === null) continue;
    // Paths come from the pull request; one that climbs out is not written.
    const target = resolve(baseRoot, path);
    if (!target.startsWith(`${resolve(baseRoot)}${sep}`)) {
      run.notes.push(`No base copy for ${path}: it leaves the base directory.`);
      continue;
    }
    const before = typeof changedFile['previousPath'] === 'string' ? changedFile['previousPath'] : path;
    let content: Buffer;
    try {
      content = git(['show', `${run.base}:${before}`]);
    } catch {
      continue; // Not at the base (a copy, or a path git cannot read): no base copy.
    }
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { flag: 'wx' });
    } catch (error) {
      run.notes.push(`No base copy for ${path}: it conflicts with another path (${(error as NodeJS.ErrnoException).code ?? 'error'}).`);
    }
  }
  return headDir;
}

function removeWorktree(run: Run, headDir: string): void {
  if (!removeHeadWorktree(headDir)) run.notes.push(`Could not remove the worktree ${headDir}; remove it with git worktree remove.`);
}

/**
 * Held entries as record accepts them. One without a line (a stale consumer,
 * a thread drop) moves to its file's first changed line; with no changed line
 * it stays local, named in a note, so a bad line never reaches record.
 */
export function heldForRecord(held: readonly HeldFinding[], diff: string): { held: HeldFinding[]; notes: string[] } {
  const hunks = parseHunks(diff);
  const notes: string[] = [];
  const kept: HeldFinding[] = [];
  for (const entry of held) {
    if (heldProblem(entry) === null) {
      kept.push(entry);
      continue;
    }
    const file = typeof entry.path === 'string' ? hunks.get(entry.path) : undefined;
    const lines = file === undefined ? [] : [...file.added, ...file.deletionSites].sort((a, b) => a - b);
    const moved = { ...entry, line: lines[0] ?? Number.NaN };
    if (lines.length > 0 && heldProblem(moved) === null) kept.push(moved);
    else notes.push(`heldUnanchored: ${String(entry.path)} (${String(entry.verdict)}) - ${String(entry.reason)}`);
  }
  return { held: kept, notes };
}

async function intent(run: Run): Promise<void> {
  const thread = readJson(at(run, 'thread.json'));
  const description = descriptionOf(thread);
  if (description === null || description.trim() === '') return skip(run, 'intent', 'the pull request has no description');
  const manifest = readJson(at(run, 'files.json'));
  const title = isRecord(manifest) && typeof manifest['title'] === 'string' ? manifest['title'] : '';
  const issues = linkedIssuesOf(thread).map((issue) => issue.number);
  const result = await agent(run, 'intent', 'intent-extractor', run.plan!.stages.intent.model ?? 'sonnet', prompts.SCHEMAS.intent, prompts.intentPrompt(files(run), title, issues), async (output) => {
    const checked = await cli(run, ['check-intent', '--thread', at(run, 'thread.json')], JSON.stringify(output));
    if (checked.code !== 0) return checked.stderr.trim() || `check-intent exited ${checked.code}`;
    writeFileSync(at(run, 'intent.json'), checked.stdout);
    return null;
  });
  if (result.ok) run.intent = true;
  else {
    run.partial = true;
    run.notes.push(`Intent extraction failed twice, so the review goes on without it: ${firstLines(result.error)}`);
  }
}

/** The schema check alone; exit 1 (anchors, lanes, intent) is the merged check's to report. */
async function candidateShape(run: Run, output: unknown, lenses = false): Promise<string | null> {
  // The diff lane's first answer must also answer every selected lens; a re-anchor returns candidates only.
  const checked = await cli(run, ['check-candidates', ...(lenses ? ['--lenses', at(run, 'lenses.json')] : [])], JSON.stringify(withoutCounts(output)));
  return checked.code === 2 ? checked.stderr.trim() || 'check-candidates refused the shape' : null;
}

const laneStage = (lane: Lane): string => (lane.name === 'diff' ? 'analyst' : lane.name);

async function lanes(run: Run): Promise<void> {
  const plan = run.plan!;
  const eligibility = readJson(at(run, 'lanes.json')) as LaneEligibility[];
  const running = eligibility
    .filter((entry) => entry.eligible && (entry.lane.name === 'diff' || plan.laneModels.others !== null))
    .map((entry) => entry.lane);
  const modelOf = (lane: Lane): string => (lane.name === 'diff' ? plan.laneModels.diff : (plan.laneModels.others ?? plan.laneModels.diff));
  // Thorough runs the diff lane `samples` times and verifies the union (docs/adr/0047).
  const samples = plan.samples ?? 1;
  const calls = running.flatMap((lane) => (lane.name === 'diff' ? Array.from({ length: samples }, () => lane) : [lane]));
  const results = await inParallel(calls, (lane) =>
    agent(run, laneStage(lane), lane.agent, modelOf(lane), prompts.SCHEMAS.candidates, prompts.lanePrompt(files(run), lane), (output) =>
      candidateShape(run, output, run.lenses && lane.name === 'diff'),
    ),
  );
  const output = new Map<string, Json[]>();
  const answers: Json[] = [];
  let lost = 0;
  results.forEach((result, index) => {
    const lane = calls[index]!;
    // A sample past the first is extra recall: losing it costs that, not the review.
    const extra = lane.name === 'diff' && calls.indexOf(lane) !== index;
    if (!result.ok && extra) lost += 1;
    else if (!result.ok) throw new Stop(7, `The ${lane.name} lane failed twice: ${firstLines(result.error)}`);
    else if (lane.name === 'diff') answers.push(withoutCounts(result.output));
    else output.set(lane.name, list(withoutCounts(result.output)['candidates']));
  });
  if (lost > 0) run.notes.push(`${lost} of ${samples} diff lane samples failed twice, so the candidates are the union of the other ${samples - lost}.`);
  const raised = samples > 1 ? mergeSamples(answers.map((answer) => list(answer['candidates']))) : list(answers[0]?.['candidates']);
  if (run.lenses) {
    // A lens one sample answered `finding` stays answered so, since the union carries that sample's candidate.
    const checks = new Map<string, Json>();
    for (const entry of answers.flatMap((answer) => list(answer['lens_checks']))) {
      const id = String(entry['lens_id']);
      if (!checks.has(id) || (entry['status'] === 'finding' && checks.get(id)!['status'] !== 'finding')) checks.set(id, entry);
    }
    writeJson(at(run, 'lens-checks.json'), { lens_checks: [...checks.values()] });
    const selected = list(parsed(readFileSync(at(run, 'lenses.json'), 'utf8'))['lenses']) as unknown as PromotableLens[];
    const evidence = readJson(at(run, 'evidence.json'));
    const signals = isRecord(evidence) && Array.isArray(evidence['signals']) ? (evidence['signals'] as EvidenceReport['signals']) : [];
    output.set('diff', [...raised, ...precheckCandidates(selected, signals, raised)]);
  } else output.set('diff', raised);

  const prior = isRecord(run.summary['prior']) ? run.summary['prior']['runId'] : null;
  const args = [
    'check-candidates',
    '--diff-file',
    at(run, 'diff.patch'),
    // A candidate on a file the change deleted is checked against git at these two commits (#265).
    ...(run.base === null ? [] : ['--base', run.base, '--head', run.head]),
    '--thread',
    at(run, 'thread.json'),
    '--evidence',
    at(run, 'evidence.json'),
    ...(typeof prior === 'string' ? ['--held-from', prior, ...(run.base === null ? ['--head', run.head] : [])] : []),
    ...(run.intent ? ['--intent', at(run, 'intent.json')] : []),
  ];
  const merged = (): Json[] => running.flatMap((lane) => output.get(lane.name) ?? []);
  const check = async (): Promise<CommandResult> => {
    writeJson(at(run, 'candidates.json'), { candidates: merged() });
    return cli(run, args, JSON.stringify({ candidates: merged() }));
  };
  // Each failure goes back to the lane that produced it: by id, else by
  // anchor, else to the diff lane with the failure itself.
  const failingIn = (stdout: string): Map<Json, { lane: Lane; reasons: string[] }> => {
    const report = parsed(stdout);
    const produced = running.flatMap((lane) => (output.get(lane.name) ?? []).map((candidate) => ({ lane, candidate })));
    const failing = new Map<Json, { lane: Lane; reasons: string[] }>();
    for (const failure of [...list(report['anchorFailures']), ...list(report['laneFailures']), ...list(report['intentFailures'])]) {
      const owner =
        produced.find((entry) => idOf(entry.candidate) === String(failure['candidateId'])) ??
        produced.find((entry) => entry.candidate['path'] === failure['path'] && entry.candidate['line'] === failure['line']);
      const candidate = owner?.candidate ?? failure;
      const entry = failing.get(candidate) ?? { lane: owner?.lane ?? running[0]!, reasons: [] };
      entry.reasons.push(String(failure['reason']));
      failing.set(candidate, entry);
    }
    return failing;
  };
  let checked = await check();
  if (checked.code === 1) {
    const failing = failingIn(checked.stdout);
    if (failing.size === 0) throw new Stop(7, `check-candidates refused the candidates without naming one: ${firstLines(checked.stderr || checked.stdout)}`);
    for (const lane of running) {
      const mine = [...failing].filter(([, entry]) => entry.lane === lane);
      if (mine.length === 0) continue;
      const sent = mine.map(([candidate, entry]) => ({ candidate, refusedBecause: entry.reasons }));
      const result = await agent(run, laneStage(lane), lane.agent, modelOf(lane), prompts.SCHEMAS.candidates, prompts.reanchorPrompt(files(run), lane, sent), (out) =>
        candidateShape(run, out),
      );
      if (!result.ok) throw new Stop(7, `The ${lane.name} lane failed twice to re-anchor: ${firstLines(result.error)}`);
      const kept = (output.get(lane.name) ?? []).filter((candidate) => !failing.has(candidate));
      output.set(lane.name, [...kept, ...list(withoutCounts(result.output)['candidates'])]);
    }
    checked = await check();
    // A candidate still refused after its lane re-anchored it is dropped and held,
    // not the whole review (#553): the others are still checked and posted.
    if (checked.code === 1) {
      const still = failingIn(checked.stdout);
      if (still.size === 0) throw new Stop(7, `check-candidates refused the candidates without naming one: ${firstLines(checked.stderr || checked.stdout)}`);
      for (const [candidate, entry] of still) {
        run.held.push({
          path: String(candidate['path'] ?? ''),
          line: Number(candidate['line'] ?? 0),
          verdict: 'unverified',
          source: 'check-candidates',
          reason: `dropped after a retry: ${entry.reasons.join('; ')}`,
          candidateId: idOf(candidate),
          ...(typeof candidate['severity'] === 'string' ? { severity: candidate['severity'] } : {}),
          ...(typeof candidate['claim'] === 'string' ? { text: candidate['claim'] } : {}),
        });
      }
      for (const lane of running) output.set(lane.name, (output.get(lane.name) ?? []).filter((candidate) => !still.has(candidate)));
      run.notes.push(`Dropped ${still.size} candidate(s) whose anchor still failed after a retry; the rest of the review went on.`);
      checked = await check();
    }
  }
  if (checked.code !== 0) throw new Stop(7, `check-candidates refused the candidates again: ${firstLines(checked.stderr || checked.stdout)}`);
  writeFileSync(at(run, 'checked.json'), checked.stdout);
  const result = parsed(checked.stdout);
  run.kept = list(result['kept']);
  const claims = new Map(merged().map((candidate) => [idOf(candidate), candidate['claim']]));
  for (const drop of list(result['droppedAsRepeat'])) {
    const claim = claims.get(idOf(drop));
    run.held.push({
      path: String(drop['path']),
      line: Number(drop['line']),
      verdict: 'repeat',
      source: 'thread',
      reason: String(drop['reason']),
      candidateId: idOf(drop),
      ...(typeof claim === 'string' ? { text: claim } : {}),
    });
  }
  // The held entry keeps the candidate's own anchor; the signal's line lives in
  // the reason so the entry still carries to where the candidate was.
  for (const drop of list(result['droppedAsTool'])) {
    const claim = claims.get(idOf(drop));
    run.held.push({
      path: String(drop['path']),
      line: Number(drop['line']),
      verdict: 'restates-tool',
      source: String(drop['tool']),
      reason: `line ${String(drop['signalLine'])}: ${String(drop['message'])}`,
      candidateId: idOf(drop),
      ...(typeof claim === 'string' ? { text: claim } : {}),
    });
  }
  const dropped = list(result['droppedAsHeld']).length;
  if (dropped > 0) run.notes.push(`${dropped} candidate(s) restated a finding an earlier run held back, and were dropped.`);
}

async function verify(run: Run): Promise<void> {
  if (run.kept.length === 0) return skip(run, 'verifier', 'no candidates');
  const strong = run.kept.some((candidate) => candidate['severity'] === 'important' || candidate['severity'] === 'blocking');
  const { model } = modelForFinding(run.plan!, 'verify', strong ? 'important' : 'minor');
  const result = await agent(run, 'verifier', 'evidence-verifier', model ?? 'sonnet', prompts.SCHEMAS.verification, prompts.verifierPrompt({ ...files(run), reproductionRunners: reproductionRunners(run) }), async (output) => {
    writeJson(at(run, 'verification.json'), withoutCounts(output));
    const checked = await cli(run, ['check-verification', '--candidates', at(run, 'checked.json')], JSON.stringify(withoutCounts(output)));
    return checked.code === 0 ? null : checked.stderr.trim() || `check-verification exited ${checked.code}`;
  });
  if (!result.ok) throw new Stop(7, `The evidence-verifier failed twice: ${firstLines(result.error)}`);
  const output = withoutCounts(result.output);
  run.followUps = run.followUps && Array.isArray(output['follow_ups']);
  const verdicts = new Map(list(output['verifications']).map((entry) => [idOf(entry), entry]));
  // review.md step 3: discard what it did not verify, except a question with
  // verified premises and a claim held up only by context it could not obtain.
  for (const candidate of run.kept) {
    const verdict = verdicts.get(idOf(candidate));
    if (verdict?.['verified'] === true || (candidate['severity'] === 'question' && verdict?.['premises_verified'] === true)) {
      run.survivors.push(candidate);
    } else if (blockingContext(verdict?.['required_context_missing'] as MissingContext[] | undefined).length > 0) {
      run.setAside.push(candidate);
    }
  }
}

const firstOutputLine = (text: string): string => text.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? '';

/**
 * What the reproduce stage's records do to the verified candidates (S16). A
 * reproduction that did not fail holds its finding as
 * `reproduction-did-not-fail`, except in a category no suppression may reach
 * (S06's exempt list, by the owner's decision for S16). A passing test can be
 * badly written, and code under review can sense the sandbox and pass on
 * purpose, so there the result is recorded and shown, never a hold. A record
 * that did not run changes nothing and leaves a note; a reproduced one is
 * evidence the challenger reads, and changes nothing here.
 */
export function applyReproductions(survivors: readonly Json[], report: unknown): { survivors: Json[]; held: HeldFinding[]; notes: string[] } {
  const records = isRecord(report) ? list(report['reproductions']) : [];
  const held: HeldFinding[] = [];
  const notes: string[] = [];
  const holding = new Set<string>();
  for (const record of records) {
    const id = String(record['candidateId'] ?? '');
    const reason = typeof record['reason'] === 'string' ? record['reason'] : 'no reason recorded';
    if (record['outcome'] === 'did-not-run') {
      notes.push(`Reproduction for ${id} did not run: ${reason}`);
      continue;
    }
    if (record['outcome'] !== 'did-not-fail' || holding.has(id)) continue;
    const candidate = survivors.find((entry) => idOf(entry) === id);
    if (candidate === undefined) continue;
    const category = typeof candidate['category'] === 'string' ? candidate['category'] : '';
    if (isSuppressionExempt(category)) {
      notes.push(`Reproduction for ${id} did not fail (${reason}); a ${category} finding is not held on a passing reproduction.`);
      continue;
    }
    holding.add(id);
    const runs = list(record['runs']);
    const output = firstOutputLine(String(runs.at(-1)?.['output'] ?? '')).slice(0, 120);
    held.push({
      path: String(candidate['path']),
      line: candidate['line'] as number,
      verdict: 'reproduction-did-not-fail',
      source: 'reproduce',
      reason: `${String(record['runner'] ?? '')}: ${reason}${output === '' ? '' : `; ${output}`}`,
      ...(typeof candidate['severity'] === 'string' ? { severity: candidate['severity'] } : {}),
      candidateId: id,
      ...(typeof candidate['claim'] === 'string' && candidate['claim'] !== '' ? { text: candidate['claim'] } : {}),
    });
  }
  return { survivors: survivors.filter((entry) => !holding.has(idOf(entry))), held, notes };
}

/**
 * Runs the verifier's reproductions in the confined runner, between verify and
 * the second pass. Through `cli`, not `must`, so a reproduce that fails is a
 * note and every finding goes on as it was (the stage row's onFailure).
 */
async function reproduceStage(run: Run): Promise<void> {
  const out = at(run, 'reproductions.json');
  // A re-run into the same directory must not hand an earlier run's records to the challenger or the record.
  rmSync(out, { force: true });
  if (!run.plan!.stages.reproduce.run) return skip(run, 'reproduce', 'off in this mode, or not configured');
  if (noCommands(run)) {
    run.notes.push('REVIEW_VOICE_NO_COMMANDS=1, so no reproduction was run.');
    return skip(run, 'reproduce', 'REVIEW_VOICE_NO_COMMANDS=1');
  }
  if (run.survivors.length === 0) return skip(run, 'reproduce', 'nothing verified');
  // The loop prepares the workspace before the first agent stage, and verify precedes this one.
  if (run.headDir === null) throw new Stop(2, 'reproduce has no head worktree to copy.');
  const result = await cli(run, [
    'reproduce',
    '--worktree',
    run.headDir,
    '--verification',
    at(run, 'verification.json'),
    '--candidates',
    at(run, 'checked.json'),
    '--out',
    out,
    '--run-dir',
    run.dir,
  ]);
  if (result.code !== 0) {
    rmSync(out, { force: true });
    run.notes.push(`reproduce exited ${result.code}: ${firstLines(result.stderr)}`);
    return;
  }
  let report: unknown;
  try {
    report = readJson(out);
  } catch (error) {
    rmSync(out, { force: true });
    run.notes.push(`reproduce wrote no readable report: ${firstLines(error instanceof Error ? error.message : String(error))}`);
    return;
  }
  const applied = applyReproductions(run.survivors, report);
  run.survivors = applied.survivors;
  run.held.push(...applied.held);
  run.notes.push(...applied.notes);
}

async function secondPass(run: Run): Promise<void> {
  if (!run.plan!.stages['second-pass'].run) return skip(run, 'second-pass', 'off in this mode, or not configured');
  if (noCommands(run)) {
    run.notes.push('REVIEW_VOICE_NO_COMMANDS=1, so the configured second-pass verification command was not run.');
    return skip(run, 'second-pass', 'REVIEW_VOICE_NO_COMMANDS=1');
  }
  if (run.survivors.length === 0) return skip(run, 'second-pass', 'nothing verified');
  const candidates = JSON.stringify({ candidates: run.survivors });
  // The command judges findings about the head, so it runs in the head's
  // worktree, never the caller's checkout (issue 275). The agents before it
  // have usually built the worktree already.
  const headDir = run.headDir ?? prepareWorkspace(run);
  const report = await must(
    run,
    ['verify', '--repository', run.options.repository, '--diff-file', at(run, 'diff.patch'), ...(run.base === null ? [] : ['--base', run.base]), '--head', run.head, '--cwd', headDir],
    candidates,
    1,
  );
  writeFileSync(at(run, 'second-pass.json'), report.stdout);
  if (parsed(report.stdout)['enabled'] !== true) return skip(run, 'second-pass', 'the second pass is not enabled');
  run.secondPass = true;
  const first = await must(run, ['reconcile', '--verification', at(run, 'verification.json'), '--second-pass', at(run, 'second-pass.json')], candidates, 1);
  writeFileSync(at(run, 'reconcile.json'), first.stdout);
  const reconciled = parsed(first.stdout);
  run.reconciled = list(reconciled['candidates']);
  run.disputes = list(reconciled['disputes']);
}

async function tieBreak(run: Run): Promise<void> {
  if (run.disputes.length === 0) return skip(run, 'tie-break', 'no disputes');
  const model = run.plan!.stages['tie-break'].model ?? 'opus';
  const results = await inParallel(run.disputes, (dispute) =>
    agent(run, 'tie-break', 'tie-breaker', model, prompts.SCHEMAS.tieBreak, prompts.tieBreakPrompt(files(run), dispute), (output) => {
      try {
        parseTieBreaks([withoutCounts(output)]);
      } catch (error) {
        return (error as Error).message;
      }
      return idOf(withoutCounts(output)) === idOf(dispute) ? null : `candidate_id must be ${idOf(dispute)}`;
    }),
  );
  const rulings = results.flatMap((result, index) => {
    if (result.ok) return [withoutCounts(result.output)];
    run.partial = true;
    run.notes.push(`The dispute on ${idOf(run.disputes[index]!)} stays unsettled: ${firstLines(result.error)}`);
    return [];
  });
  if (rulings.length === 0) return;
  writeJson(at(run, 'tie-breaks.json'), rulings);
  const reconciled = await must(
    run,
    ['reconcile', '--verification', at(run, 'verification.json'), '--second-pass', at(run, 'second-pass.json'), '--tie-breaks', at(run, 'tie-breaks.json')],
    JSON.stringify({ candidates: run.survivors }),
    1,
  );
  writeFileSync(at(run, 'reconciled.json'), reconciled.stdout);
  run.reconciled = list(parsed(reconciled.stdout)['candidates']);
  run.tieBroken = true;
}

async function score(run: Run): Promise<void> {
  const candidates = [...(run.reconciled ?? run.survivors), ...run.setAside];
  if (candidates.length === 0) return skip(run, 'score', 'nothing verified');
  const args = [
    'score',
    '--repository',
    run.options.repository,
    '--verification',
    at(run, 'verification.json'),
    ...(run.base === null ? [] : ['--base', run.base]),
    '--diff-file',
    at(run, 'diff.patch'),
    '--head',
    run.head,
    '--thread',
    at(run, 'thread.json'),
    ...(run.options.pullNumber === null ? [] : ['--exclude-pull', String(run.options.pullNumber)]),
  ];
  const input = JSON.stringify({ candidates });
  // Written before the call, so even a failed score can be run again by hand.
  writeFileSync(at(run, 'score-input.json'), input);
  const scored = await must(run, args, input, 1);
  writeFileSync(at(run, 'scores.json'), scored.stdout);
  run.scored = true;
  if (run.deps.cli !== undefined) {
    // The two variables `score` reads, as this process set them, name the run's trusted config and the store.
    const env: Record<string, string> = {};
    for (const name of ['REVIEW_VOICE_CONFIG', 'REVIEW_VOICE_DATA_DIR']) {
      const value = process.env[name];
      if (value !== undefined && value !== '') env[name] = value;
    }
    run.promoteCall = {
      program: [process.execPath, run.deps.cli],
      cwd: process.cwd(),
      env,
      args,
      stdin: at(run, 'score-input.json'),
      stdout: at(run, 'scores.promoted.json'),
    };
  }
  const scores = parsed(scored.stdout);
  const hold = (entry: Json, verdict: HeldFinding['verdict'], source: string, reason: string): void => {
    run.held.push({
      path: String(entry['path']),
      line: entry['line'] as number,
      verdict,
      source,
      reason,
      ...(typeof entry['severity'] === 'string' ? { severity: entry['severity'] } : {}),
      candidateId: idOf(entry),
      ...(typeof entry['claim'] === 'string' && entry['claim'] !== '' ? { text: entry['claim'] } : {}),
    });
  };
  for (const entry of list(scores['belowGate'])) {
    hold(
      entry,
      'below-gate',
      'score',
      typeof entry['rejectedBecause'] === 'string' ? entry['rejectedBecause'] : `below the ${String(entry['gate'])} gate`,
    );
  }
  // An approved suppression held these back, so the reason names the rule and
  // the policy version that held it, which is what `explain` then shows under
  // "Held back" (docs/adr/0032). Each appears here and not in `belowGate`, so
  // it is held once.
  for (const entry of list(scores['suppressed'])) {
    const version = entry['policyVersion'];
    hold(
      entry,
      'policy-suppressed',
      'policy',
      `held by approved policy${typeof version === 'number' ? ` version ${version}` : ''} (rule ${String(entry['ruleId'] ?? '')})`,
    );
  }
  for (const entry of list(scores['repeats'])) {
    hold(entry, 'repeat', 'verifier', typeof entry['reason'] === 'string' ? entry['reason'] : 'the verifier judged this a repeat of the thread');
  }
  for (const entry of list(scores['unverified'])) {
    const missing = Array.isArray(entry['requiredContextMissing']) ? entry['requiredContextMissing'].join('; ') : 'context';
    hold(entry, 'unverified', 'verifier', `could not check: ${missing}`);
  }
}

async function challenge(run: Run): Promise<void> {
  if (!run.scored) return skip(run, 'challenge', 'nothing scored');
  const scores = parsed(readFileSync(at(run, 'scores.json'), 'utf8'));
  const eligible = list(scores['eligible']);
  const out = at(run, 'scores.challenged.json');
  const plan = run.plan!;
  // Every mode challenges a finding above a nit; fast mode skips nits and questions.
  const challenged = eligible.filter((finding) => modelForFinding(plan, 'challenge', finding['severity'] as 'nit').run);
  if (challenged.length === 0) {
    copyFileSync(at(run, 'scores.json'), out);
    return skip(run, 'challenge', eligible.length === 0 ? 'no eligible finding' : `no finding above a nit in ${plan.mode} mode`);
  }
  // `scores[]` keeps every eligible finding, so an unchallenged one still
  // occupies its anchor and a corrected line cannot land on it (#207).
  const subset = at(run, 'scores.to-challenge.json');
  writeJson(subset, { ...scores, eligible: challenged });
  // Both calls read the reproductions: the prompts show them, and applying drops a decisive entry naming a reproduction file.
  const reproductions = at(run, 'reproductions.json');
  const base = [
    '--scores', subset, '--candidates', at(run, 'candidates.json'), '--diff-file', at(run, 'diff.patch'),
    ...(existsSync(reproductions) ? ['--reproductions', reproductions] : []),
  ];
  const emitted = parsed(
    (
      await must(
        run,
        [
          'challenge', ...base, '--emit-prompts',
          ...(run.head === '' ? [] : ['--head', run.head]),
          ...(run.headDir === null ? [] : ['--cwd', run.headDir]),
          ...(run.intent ? ['--intent', at(run, 'intent.json')] : []),
        ],
        undefined,
        1,
      )
    ).stdout,
  );
  const promptOf = new Map(list(emitted['prompts']).map((entry) => [idOf(entry), String(entry['prompt'])]));
  // The family the plan names (docs/adr/0034). One the configuration asked for
  // and that cannot run is a missing gate, so its findings are held; nothing
  // falls back to another family on its own.
  const family = plan.families.challenge;
  const configured = family === 'claude' ? undefined : plan.runners[family];
  const runner = family === 'claude' || configured === undefined ? undefined : { family, ...configured };
  const unreadable = plan.families.notRun;
  const notRun =
    unreadable !== undefined
      ? unreadable
      : family === 'claude'
        ? null
        : configured === undefined
          ? `runners.${family} is not configured`
          : noCommands(run)
            ? `REVIEW_VOICE_NO_COMMANDS=1 keeps the configured ${family} runner from running`
            : null;
  if (notRun !== null) {
    skip(run, 'challenge', `challenger not run: ${notRun}`);
    run.notes.push(
      unreadable !== undefined
        ? `The configuration names no family for the challenge (${notRun}), so every challenged finding is held and the review cannot approve.`
        : `The challenge was to run on ${family}, but ${notRun}, so every challenged finding is held and the review cannot approve.`,
    );
  }
  const results =
    notRun !== null
      ? challenged.map(() => ({ ok: false as const, error: '' }))
      : await inParallel(challenged, (finding) => {
          const id = idOf(finding);
          const { model } = modelForFinding(plan, 'challenge', finding['severity'] as 'nit');
          const check = (output: unknown): string | null => {
            const verdicts = parseChallengeVerdicts(output);
            if (!verdicts.ok) return verdicts.problems.join('\n');
            return verdicts.verdicts.length === 1 && verdicts.verdicts[0]!.candidate_id === id ? null : `Return exactly one verdict, for ${id}.`;
          };
          const prompt = prompts.challengerPrompt(files(run), promptOf.get(id) ?? '');
          return agent(run, 'challenge', 'challenger', runner?.label ?? model ?? 'sonnet', prompts.SCHEMAS.challenge, prompt, check, runner);
        });
  // A challenger that failed twice holds its finding (docs/adr/0024); so does one on a family that could not run.
  const why = (error: string): string =>
    notRun !== null
      ? `challenger not run: ${notRun}`
      : runner !== undefined
        ? `challenger not run: the configured ${family} runner failed: ${firstLines(error)}`
        : `challenger failed: ${firstLines(error)}`;
  if (notRun === null && runner !== undefined && results.some((result) => !result.ok)) {
    run.notes.push(`The configured ${family} challenger failed, so the findings it did not judge are held and the review cannot approve.`);
  }
  const verdicts = results.map((result, index) =>
    result.ok
      ? list((result.output as Json)['verdicts'])[0]
      : { candidate_id: idOf(challenged[index]!), verdict: 'partly', line_ok: true, decisive_evidence: [], reason: why(result.error) },
  );
  writeJson(at(run, 'challenge-verdicts.json'), { verdicts });
  // The decisive references are checked in the head worktree, where the challenger read them.
  const inHead = run.headDir === null ? [] : ['--cwd', run.headDir];
  await must(run, ['challenge', ...base, ...inHead, '--out', out], JSON.stringify({ verdicts }), 1);
  const document = parsed(readFileSync(out, 'utf8'));
  if (challenged.length < eligible.length) {
    // Put the unchallenged nits back in render order.
    const after = new Map(list(document['eligible']).map((entry) => [idOf(entry), entry]));
    const asked = new Set(challenged.map(idOf));
    document['eligible'] = eligible.flatMap((entry) => after.get(idOf(entry)) ?? (asked.has(idOf(entry)) ? [] : [entry]));
    writeJson(out, document);
  }
  run.held.push(...(list(document['challengeHeld']) as unknown as HeldFinding[]));
}

async function edit(run: Run): Promise<void> {
  const scoresFile = at(run, 'scores.challenged.json');
  const eligible = existsSync(scoresFile) ? list(parsed(readFileSync(scoresFile, 'utf8'))['eligible']) : [];
  const policy = parsed(readFileSync(at(run, 'context.json'), 'utf8'))['policy'];
  const limits = isRecord(policy) ? policy : {};
  const validate = [
    'validate-output',
    '--scale-to-files',
    String(run.summary['hunkFileCount'] ?? 0),
    ...(existsSync(scoresFile) ? ['--scores', scoresFile] : []),
    ...(typeof limits['maxFindings'] === 'number' ? ['--max-findings', String(limits['maxFindings'])] : []),
    ...(typeof limits['maxWordsPerFinding'] === 'number' ? ['--max-words-per-finding', String(limits['maxWordsPerFinding'])] : []),
  ];
  if (eligible.length === 0) {
    run.text = `${NO_FINDINGS}\n`;
    skip(run, 'editor', 'no eligible findings');
  } else {
    const retrieved = parsed((await cli(run, ['retrieve', '--text', String(eligible[0]!['claim'] ?? '')])).stdout);
    const voice = retrieved['baseline'] === true ? (retrieved['voice'] ?? null) : null;
    const result = await agent(run, 'editor', 'concise-editor', run.plan!.stages.edit.model ?? 'sonnet', prompts.SCHEMAS.editor, prompts.editorPrompt(eligible, voice), async (output) => {
      const text = isRecord(output) && typeof output['text'] === 'string' ? output['text'] : '';
      const checked = await cli(run, validate, text);
      if (checked.code === 0) return null;
      return `Previous output:\n${text}\n\nViolations:\n${checked.stderr.trim()}`;
    });
    if (!result.ok) throw new Stop(7, `The concise-editor failed validation twice: ${firstLines(result.error)}`);
    run.text = `${String((result.output as Json)['text']).trimEnd()}\n`;
  }
  writeFileSync(at(run, 'review.txt'), run.text);
  await must(run, validate, run.text, 1);
}

/**
 * Every scored candidate with its context (#486): the challenged eligible ones
 * as they stand, so a moved line is kept, then each held one marked `held: true`
 * from the score input, since a held score carries no category or claim.
 */
function recordCandidates(run: Run, scores: Json): Json[] {
  const eligible = list(scores['eligible']);
  const eligibleIds = new Set(eligible.map(idOf));
  const inputFile = at(run, 'score-input.json');
  const input = existsSync(inputFile) ? list(parsed(readFileSync(inputFile, 'utf8'))['candidates']) : [];
  return [
    ...eligible.map((entry) => ({ ...entry, held: false })),
    ...input.filter((entry) => !eligibleIds.has(idOf(entry))).map((entry) => ({ ...entry, held: true })),
  ];
}

async function recordStage(run: Run): Promise<void> {
  const scores = at(run, 'scores.challenged.json');
  const scored = existsSync(scores);
  if (scored) writeJson(at(run, 'record-candidates.json'), { candidates: recordCandidates(run, parsed(readFileSync(scores, 'utf8'))) });
  await record(run, [
    ...(scored ? ['--scores', scores, '--candidates', at(run, 'record-candidates.json')] : []),
    ...(run.secondPass ? ['--verdicts', at(run, 'second-pass.json')] : []),
    ...(run.tieBroken ? ['--tie-breaks', at(run, 'reconciled.json')] : []),
    ...(run.followUps ? ['--follow-ups', at(run, 'verification.json')] : []),
    ...(existsSync(at(run, 'reproductions.json')) ? ['--reproductions', at(run, 'reproductions.json')] : []),
  ]);
}

/**
 * The first line of `claude --version`, read once per run through the same
 * binary the agents use, or null when it cannot be run: a missing binary must
 * not stop a review that only wanted to say which version made it.
 */
function claudeVersionOf(run: Run): string | null {
  if (run.claudeVersion !== undefined) return run.claudeVersion;
  const env = run.deps.env ?? process.env;
  try {
    const out = execFileSync(claudeBin(env), ['--version'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
    run.claudeVersion = out.split('\n')[0]!.trim() || null;
  } catch {
    run.claudeVersion = null;
  }
  return run.claudeVersion;
}

/** Records the run once the head is confirmed, then computes the verdict and posts when asked. */
async function record(run: Run, extra: string[]): Promise<void> {
  const { sha: now } = await headOf(run);
  if (now !== run.head) throw new Stop(3, `The head moved to ${now} during the review; nothing was recorded.`);
  const held = heldForRecord(run.held, readFileSync(at(run, 'diff.patch'), 'utf8'));
  run.held = held.held;
  run.notes.push(...held.notes);
  writeJson(at(run, 'held.json'), run.held);
  writeJson(at(run, 'stages.json'), run.stages.filter((stage) => stage.skipped === undefined && stage.model !== undefined));
  const recorded = await must(
    run,
    [
      'record',
      '--repository',
      run.options.repository,
      '--head',
      run.head,
      ...(run.base === null ? [] : ['--base', run.base]),
      '--diff-file',
      at(run, 'diff.patch'),
      '--files',
      at(run, 'files.json'),
      // A branch review's thread is empty and names no pull request.
      ...(run.options.pullNumber === null ? [] : ['--thread', at(run, 'thread.json')]),
      '--held',
      at(run, 'held.json'),
      '--stages',
      at(run, 'stages.json'),
      // Both reports are written in prep, even when the commands were switched
      // off, so the record says what ran and what did not; passed only when both
      // are there, as `record` refuses one without the other.
      ...(existsSync(at(run, 'evidence.json')) && existsSync(at(run, 'symbols.json'))
        ? ['--evidence', at(run, 'evidence.json'), '--symbols', at(run, 'symbols.json')]
        : []),
      // So a convention quote the analyst cited is stored only when the document holds it.
      ...(existsSync(at(run, 'conventions.json')) ? ['--conventions', at(run, 'conventions.json')] : []),
      ...(existsSync(at(run, 'lenses.json')) ? ['--lenses', at(run, 'lenses.json')] : []),
      ...(existsSync(at(run, 'lens-checks.json')) ? ['--lens-checks', at(run, 'lens-checks.json')] : []),
      '--origin',
      run.options.origin ?? 'driver',
      ...(run.plan?.mode === undefined ? [] : ['--mode', run.plan.mode]),
      ...(claudeVersionOf(run) === null ? [] : ['--claude-version', claudeVersionOf(run)!]),
      ...extra,
    ],
    run.text ?? '',
    1,
  );
  const result = parsed(recorded.stdout);
  run.runId = typeof result['reviewRunId'] === 'string' ? result['reviewRunId'] : null;
  run.findings = list(result['findings']) as unknown as ReviewReport['findings'];
  run.provenance = isRecord(result['provenance']) ? (result['provenance'] as unknown as RunProvenance) : null;
  run.families = isRecord(result['families']) ? (result['families'] as unknown as RunFamilies) : null;
  for (const warning of Array.isArray(result['warnings']) ? result['warnings'] : []) run.notes.push(String(warning));
  const context = readJson(at(run, 'context.json'));
  // A carried run held nothing new; the run it carried was listed when it was reviewed.
  if (isRecord(context) && context['heldQueue'] === true && !run.carried) {
    // Inside GitHub Actions the runner's paths do not outlive the job, so the
    // list names only each promotable candidate, never a command.
    const actions = (run.deps.env ?? process.env)['GITHUB_ACTIONS'] === 'true';
    run.heldQueue = heldQueue(run.held, actions ? null : run.promoteCall);
  }
  storeCacheKey(run);
  await judgeAndPost(run);
}

/** The verdict on the recorded run, and the post when asked; a branch review has neither. */
async function judgeAndPost(run: Run): Promise<void> {
  // A branch review has no pull request to judge or post to.
  if (run.options.pullNumber === null) {
    skip(run, 'verdict', 'no pull request');
    return skip(run, 'post', 'no pull request');
  }
  const target = ['--repository', run.options.repository, '--pr', String(run.options.pullNumber), '--head', run.head, '--run', run.runId ?? ''];
  const verdict = await cli(run, ['verdict', ...target], run.text ?? '');
  writeFileSync(at(run, 'verdict.json'), verdict.stdout);
  run.verdict = parsed(verdict.stdout);
  run.exitCode = verdict.code;
  if (run.verdict['action'] === 'carry') {
    run.carried = true;
    run.reviewUrl = typeof run.verdict['carriedReviewUrl'] === 'string' ? run.verdict['carriedReviewUrl'] : null;
  }
  if (verdict.code !== 0 && Object.keys(run.verdict).length === 0) run.notes.push(`verdict exited ${verdict.code}: ${firstLines(verdict.stderr)}`);

  const event = run.verdict['event'];
  if (!run.options.post) return skip(run, 'post', 'no --post');
  if (verdict.code !== 0 || typeof event !== 'string') return skip(run, 'post', 'nothing to post');
  const posted = await cli(
    run,
    ['post', ...target, '--confirm', '--event', event, ...(run.options.recheckThread === false ? [] : ['--recheck-thread'])],
    run.text ?? '',
  );
  writeFileSync(at(run, 'post.json'), posted.stdout);
  const output = parsed(posted.stdout);
  run.exitCode = posted.code;
  run.posted = output['status'] === 'sent';
  const labels = output['labels'];
  if (isRecord(labels) && typeof labels['error'] === 'string') run.notes.push(`The suggested labels were not added: ${labels['error']}`);
  const reviewers = output['reviewers'];
  if (isRecord(reviewers) && typeof reviewers['error'] === 'string') run.notes.push(`The escalation's owners were not requested: ${reviewers['error']}`);
  const review = isRecord(output['review']) ? output['review']['url'] : output['reviewUrl'];
  if (typeof review === 'string') run.reviewUrl = review;
  // Posting off is the config's choice, not a failed review: the first pull request adding a config is read against a
  // base without one (issue 507). The review stands, unposted, and says so.
  const reasons = output['reasons'];
  if (posted.code === 2 && output['status'] === 'refused' && Array.isArray(reasons) && reasons.length === 1 && reasons[0] === POSTING_OFF) {
    run.exitCode = 0;
    run.notes.push(`not posted: ${POSTING_OFF}`);
    return;
  }
  // The refusal's own reasons, as text: the Action prints this note as the error when the job fails.
  const why = Array.isArray(reasons) ? reasons.filter((reason): reason is string => typeof reason === 'string').join('; ') : '';
  if (posted.code !== 0) run.notes.push(`post exited ${posted.code}: ${firstLines(posted.stderr) || why}`);
}

/**
 * The hash of what decides a review's result (docs/adr/0047): the diff, the
 * selected lenses and their versions, the approved policy versions, the plan's
 * mode, samples and model per stage, the plugin version, the configuration the
 * run read, and whether the repository's commands ran. Any change is a new key.
 */
function cacheKeyOf(run: Run): string {
  const plan = run.plan!;
  const lenses = list(parsed(readFileSync(at(run, 'lenses.json'), 'utf8'))['lenses']).map((lens) => [lens['id'], lens['version']]);
  let config = '';
  try {
    config = readFileSync(run.configSource?.path ?? '', 'utf8');
  } catch {
    // The built-in defaults, which the plugin version already names.
  }
  const db = openDatabase();
  let policies: unknown;
  try {
    policies = activePolicyVersions(db);
  } finally {
    db.close();
  }
  return resultCacheKey({
    diff: hashDiff(readFileSync(at(run, 'diff.patch'), 'utf8')),
    lenses,
    policies,
    models: { mode: plan.mode, samples: plan.samples ?? 1, stages: plan.stages, lanes: plan.laneModels, challenge: plan.families?.challenge ?? null },
    plugin: pluginVersion(),
    config: createHash('sha256').update(config).digest('hex'),
    commands: !noCommands(run),
  });
}

/** Every part of a result cache key; changing any one is a miss. */
export interface CacheInputs {
  diff: string;
  lenses: unknown;
  policies: unknown;
  models: unknown;
  plugin: string;
  config: string;
  commands: boolean;
}

export const resultCacheKey = (inputs: CacheInputs): string => createHash('sha256').update(JSON.stringify(inputs)).digest('hex');

/**
 * The recorded run with this run's inputs, returned as its result with a
 * `cached` note, then judged and posted as a new run would be. A pull request
 * review reuses only a run of the same head, the one `post` accepts. False
 * when there is none, or under `--fresh`; the key is computed either way, so
 * a fresh run is reused next time.
 */
async function fromCache(run: Run): Promise<boolean> {
  run.cacheKey = cacheKeyOf(run);
  if (run.options.fresh === true) return false;
  const head = run.options.pullNumber === null ? null : run.head;
  const db = openDatabase();
  let detail: ReturnType<typeof runDetail> = null;
  try {
    const row = db
      .prepare(
        "SELECT review_run_id AS id FROM review_runs WHERE json_extract(provenance_json, '$.cacheKey') = ? AND repository = ? AND pull_number IS ? AND (? IS NULL OR head_ref = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(run.cacheKey, run.options.repository, run.options.pullNumber, head, head) as { id: string } | undefined;
    if (row !== undefined) detail = runDetail(db, row.id);
  } finally {
    db.close();
  }
  if (detail === null) return false;
  run.runId = detail.reviewRunId;
  run.findings = detail.findings as unknown as ReviewReport['findings'];
  run.held = detail.held;
  run.provenance = detail.provenance;
  run.families = detail.families;
  run.text = `${detail.output.trimEnd()}\n`;
  writeFileSync(at(run, 'review.txt'), run.text);
  run.notes.push(`cached: the result recorded as run ${detail.reviewRunId} for the same inputs; pass --fresh to review again.`);
  run.done = true;
  await judgeAndPost(run);
  return true;
}

/** Keeps the run's key beside it. A run a stage did not complete, or a challenger did not judge, is not reused, so the next run can. */
function storeCacheKey(run: Run): void {
  const unjudged = run.held.some((entry) => challengeNotRun(entry) || entry.reason.startsWith('challenger failed:'));
  if (run.cacheKey === null || run.runId === null || run.partial || unjudged) return;
  try {
    const db = openDatabase();
    try {
      // Beside the provenance in its column, as the families are: no migration, and storedProvenance reads only the keys it knows.
      db.prepare("UPDATE review_runs SET provenance_json = json_set(provenance_json, '$.cacheKey', ?) WHERE review_run_id = ? AND provenance_json IS NOT NULL").run(run.cacheKey, run.runId);
    } finally {
      db.close();
    }
  } catch (error) {
    run.notes.push(`The run was not kept for reuse: ${firstLines(error instanceof Error ? error.message : String(error))}`);
  }
}

/** record walks verdict and post itself, so the walker has nothing left for `post`. */
const HANDLERS: Record<StageId, (run: Run) => Promise<void>> = {
  prep,
  carry,
  intent,
  lanes,
  verify,
  reproduce: reproduceStage,
  'second-pass': secondPass,
  'tie-break': tieBreak,
  score,
  challenge,
  edit,
  record: recordStage,
  post: async () => {},
};

/** The static-check facts `evidence.json` holds, or null when the run has none to read. */
function staticChecksOf(run: Run): ReviewFailure['facts']['staticChecks'] {
  if (run.dir === '') return null;
  let document: unknown;
  try {
    document = readJson(at(run, 'evidence.json'));
  } catch {
    return null;
  }
  if (!isRecord(document)) return null;
  // The REVIEW_VOICE_NO_COMMANDS stub has no `commands` key: nothing ran and nothing is named as skipped.
  const commands = list(document['commands']);
  const ran = commands.filter((entry) => typeof entry['exitCode'] === 'number' && entry['unavailable'] === undefined);
  return {
    ran: ran.map((entry) => String(entry['name'])),
    failed: ran.filter((entry) => entry['exitCode'] !== 0).map((entry) => ({ name: String(entry['name']), exitCode: entry['exitCode'] as number })),
    didNotRun: Array.isArray(document['didNotRun']) ? document['didNotRun'].map(String) : [],
  };
}

/**
 * What the run established before it stopped. The risk is the complexity level
 * `prep` computed; when `prep` never got that far it is unknown, and unknown
 * fails closed.
 */
type Risk = ReviewFailure['risk'];

/**
 * The risk of the pull request's earlier runs, followed through narrowed
 * scopes the way the verdict's `pullRequestComplexity` does: a documentation
 * follow-up to a reviewed workflow change is a normal scope on a high pull
 * request, and a failure on it must not open the gate. `high` when any earlier
 * run assessed it so, `normal` when the chain was read to its end without one,
 * `unknown` when a narrowed scope has no recorded earlier run (a `--since` the
 * store did not know) or the chain cannot be read, since unknown fails closed.
 * A full scope stands alone and reads as `normal` here.
 */
function priorRisk(run: Run): Risk {
  // The summary's scope is a projection without the prior run's id; `prior.runId` beside it is the one carry reads too.
  const scope = isRecord(run.summary['scope']) ? run.summary['scope'] : {};
  if (scope['kind'] === undefined || scope['kind'] === 'full') return 'normal';
  const first = isRecord(run.summary['prior']) ? run.summary['prior']['runId'] : null;
  if (typeof first !== 'string') {
    run.notes.push("The scope was narrowed without a recorded earlier run, so the pull request's risk is unknown.");
    return 'unknown';
  }
  try {
    const db = openDatabase();
    try {
      const seen = new Set<string>();
      let id = first;
      // Normal only once a full-scope run assessed the whole pull request; a
      // chain that ends anywhere else, or runs out, never saw all of it.
      for (;;) {
        if (seen.has(id) || seen.size >= 20) {
          run.notes.push(`The earlier runs of this pull request ${seen.has(id) ? 'refer to each other in a cycle' : 'run deeper than the twenty that were read'}, so its risk is unknown.`);
          return 'unknown';
        }
        seen.add(id);
        const earlier = runDetail(db, id);
        if (earlier === null || earlier.complexity === null) {
          run.notes.push(`Earlier run ${id} of this pull request ${earlier === null ? 'is not in the store' : 'recorded no risk assessment'}, so the pull request's risk is unknown.`);
          return 'unknown';
        }
        if (earlier.complexity.level === 'high') return 'high';
        if (earlier.scope === null || earlier.scope.kind === 'full') return 'normal';
        if (earlier.scope.priorRunId === null) {
          run.notes.push(`Earlier run ${id} of this pull request was itself narrowed with no recorded earlier run, so the pull request's risk is unknown.`);
          return 'unknown';
        }
        id = earlier.scope.priorRunId;
      }
    } finally {
      db.close();
    }
  } catch (error) {
    run.notes.push(`Earlier runs of this pull request could not be read: ${firstLines(error instanceof Error ? error.message : String(error))}`);
    return 'unknown';
  }
}

function failureOf(run: Run, code: number, kind: ReviewFailure['kind']): ReviewFailure {
  const assessed = run.summary['complexity'];
  const complexity = isRecord(assessed) && (assessed['level'] === 'high' || assessed['level'] === 'normal') ? (assessed as unknown as ComplexityAssessment) : null;
  const assessedRisk: Risk = complexity === null ? 'unknown' : complexity.level;
  // A change that removed a control (a guard, a refusal, an allowlist entry,
  // even in a file it deleted) is high risk for this purpose whatever its
  // size: a review that could not run on it must not pass the job (#265).
  const removedControls = isRecord(run.summary['structure']) && Array.isArray(run.summary['structure']['removedControls']) ? run.summary['structure']['removedControls'].length : 0;
  const own: Risk = assessedRisk === 'normal' && removedControls > 0 ? 'high' : assessedRisk;
  // The scope's own risk settles a high or unknown case; a normal scope defers to the pull request's history.
  const history = own === 'normal' ? priorRisk(run) : 'normal';
  const risk: Risk = own !== 'normal' ? own : history;
  const reasons =
    own === 'unknown'
      ? ['risk not assessed']
      : own === 'high'
        ? assessedRisk === 'high'
          ? complexity!.reasons
          : [`the change removed ${removedControls === 1 ? 'a control' : `${removedControls} controls`}`]
        : history === 'high'
          ? ['an earlier run of this pull request assessed it as high risk']
          : history === 'unknown'
            ? ["the earlier runs of this pull request could not be read, so its risk is unknown"]
            : [];
  const size = (key: string): number | null => {
    const value = isRecord(run.summary['structure']) ? run.summary['structure'][key] : undefined;
    return Array.isArray(value) ? value.length : null;
  };
  const [sizeCrossings, branchGrowth, typeEscapes] = [size('sizeCrossings'), size('branchGrowth'), size('typeEscapes')];
  const note = run.summary['humanReviewNote'];
  return {
    code,
    stage: run.stage,
    mode: risk === 'normal' ? 'failed_open' : 'failed_closed',
    kind,
    risk,
    reasons,
    humanReviewNote: typeof note === 'string' ? note : null,
    facts: {
      complexity,
      structure: sizeCrossings === null || branchGrowth === null || typeEscapes === null ? null : { sizeCrossings, branchGrowth, typeEscapes },
      staticChecks: staticChecksOf(run),
    },
  };
}

/** One `review_failed` audit event: ids and codes only, never diff content. Best effort, so a broken store cannot hide the failure itself. */
function auditFailure(run: Run, failure: ReviewFailure): void {
  try {
    const db = openDatabase();
    try {
      const { repository, pullNumber, base } = run.options;
      const subject =
        pullNumber === null
          ? { type: 'branch', id: `${repository.toLowerCase()}@${base ?? ''}` }
          : { type: 'pull_request', id: `${repository.toLowerCase()}#${pullNumber}` };
      recordAudit(db, 'review_failed', subject, {
        repository,
        pull: pullNumber,
        ...(pullNumber === null ? { base } : {}),
        head: run.head === '' ? null : run.head,
        code: failure.code,
        stage: failure.stage,
        mode: failure.mode,
      });
    } finally {
      db.close();
    }
  } catch (error) {
    run.notes.push(`The failure was not recorded in the audit log: ${firstLines(error instanceof Error ? error.message : String(error))}`);
  }
}

export async function runReview(options: ReviewOptions, deps: ReviewDeps): Promise<ReviewReport> {
  const run: Run = {
    options,
    deps,
    started: performance.now(),
    dir: '',
    head: '',
    stage: 'unknown',
    pullBase: { sha: null, ref: null },
    pullAuthor: null,
    configSource: null,
    claudeVersion: undefined,
    provenance: null,
    families: null,
    base: null,
    summary: {},
    plan: null,
    headDir: null,
    cleanup: [],
    lock: Promise.resolve(),
    stages: [],
    held: [],
    notes: [],
    intent: false,
    followUps: false,
    lenses: false,
    cacheKey: null,
    partial: false,
    kept: [],
    survivors: [],
    setAside: [],
    secondPass: false,
    disputes: [],
    reconciled: null,
    tieBroken: false,
    scored: false,
    promoteCall: null,
    heldQueue: null,
    text: null,
    runId: null,
    findings: [],
    verdict: null,
    exitCode: 0,
    posted: false,
    carried: false,
    reviewUrl: null,
    done: false,
  };
  let error: string | undefined;
  let failure: ReviewFailure | null = null;
  const cleanUp = (): void => {
    for (const undo of run.cleanup.splice(0).reverse()) undo();
  };
  // A signal stops the agents and any configured command running in the
  // worktree, removes the worktree, then exits as the runner would.
  const onSignal = (signal: NodeJS.Signals): void => {
    stopAll();
    stopCommands();
    cleanUp();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  ownSignals(true);
  try {
    const pull = await headOf(run);
    run.head = pull.sha;
    run.pullBase = pull.base;
    run.pullAuthor = pull.author;
    if (options.expectHead != null && options.expectHead !== run.head) {
      throw new Stop(3, `The head is ${run.head}, not the expected ${options.expectHead}.`);
    }
    // Absolute, so the config path chosen below is absolute too: the loader ignores
    // a relative REVIEW_VOICE_CONFIG and would read the checkout, which is the head.
    run.dir = resolve(options.out === null ? runDirectory(options, run.head) : options.out);
    mkdirSync(run.dir, { recursive: true });
    await resolveConfig(run);
    await fetchTeamPolicies(run);
    if (options.post && options.pullNumber !== null) await startClaim(run);
    for (const stage of STAGES) {
      if (run.done) break;
      run.stage = stage.name;
      if (stage.kind === 'agent' && run.headDir === null) prepareWorkspace(run);
      await HANDLERS[stage.name](run);
      if (stage.name === 'carry' && (run.done || (await fromCache(run)))) break;
    }
  } catch (caught) {
    run.exitCode = caught instanceof Stop ? caught.code : 1;
    error = caught instanceof Error ? caught.message : String(caught);
    const provider = caught instanceof Stop && providerUnavailable(error);
    if (provider) {
      const cause = error.split('the call failed: ').pop()!.split('\n')[0];
      error = `No review ran: the model provider account cannot serve requests (${cause}). Fix the account or the provider input; a retry cannot succeed.`;
    }
    // A head that moved is not a failure: the next pass reviews the new head.
    // Nor is an error after the run was recorded: the review exists, and what
    // broke is the bookkeeping after it, which the error text still reports.
    if (run.exitCode !== 3 && run.runId === null) {
      failure = failureOf(run, run.exitCode, provider ? 'provider_unavailable' : 'review_failed');
      auditFailure(run, failure);
    }
  } finally {
    await endClaim(run);
    cleanUp();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    ownSignals(false);
  }
  const costs = run.stages.map((stage) => stage.costUsd).filter((cost): cost is number => cost !== undefined);
  const runDir = run.dir === '' ? null : run.dir;
  // Notes and errors quote stage stderr, which quotes the pull request, a tool and the agents.
  const report = terminalSafeDeep({
    exitCode: run.exitCode,
    runId: run.runId,
    head: run.head === '' ? null : run.head,
    runDir,
    scope: run.summary['scope'] ?? null,
    plan: run.plan,
    findings: run.findings,
    held: run.held,
    ...(run.heldQueue === null ? {} : { heldQueue: run.heldQueue }),
    verdict: run.verdict,
    posted: run.posted,
    carried: run.carried,
    reviewUrl: run.reviewUrl,
    costUsd: costs.length === 0 ? null : Math.round(costs.reduce((sum, cost) => sum + cost, 0) * 10000) / 10000,
    seconds: elapsed(run.started),
    stages: run.stages,
    notes: run.notes,
    configSource: run.configSource,
    provenance: run.provenance,
    families: run.families,
    failure,
    ...(error === undefined ? {} : { error }),
  });
  // A path on this machine that a caller reads the run's files from, so it is the one the files are at.
  return { ...report, runDir };
}

/**
 * Brings the team policy repository to its last approved commit before any
 * stage reads policies or lenses (docs/adr/0049). Only with
 * identity.policy_source in the run's trusted configuration; a refused or
 * failed fetch is a note, and the last approved commit stays in use.
 */
async function fetchTeamPolicies(run: Run): Promise<void> {
  let source: ReturnType<typeof loadConfig>['policySource'] = null;
  try {
    source = loadConfig(process.cwd()).policySource;
  } catch {
    return;
  }
  if (source === null) return;
  const result = await cli(run, ['policy', 'fetch']);
  if (result.code !== 0) run.notes.push(`team policies not updated: ${firstLines(result.stderr)}`);
}

/**
 * Claims the head for teammates' queues with an in-progress `review-voice`
 * check run (docs/adr/0048). Best effort: a claim GitHub refuses is a note, and
 * the review goes on; posting off or an unreadable login skips it quietly.
 */
async function startClaim(run: Run): Promise<void> {
  const result = await cli(run, ['claim', '--repository', run.options.repository, '--pr', String(run.options.pullNumber), '--head', run.head]);
  const output = parsed(result.stdout);
  if (output['status'] === 'claimed' && typeof output['id'] === 'number' && typeof output['login'] === 'string') {
    run.claim = { id: output['id'], login: output['login'] };
  } else if (output['status'] === 'claimed' && typeof output['label'] === 'string' && typeof output['login'] === 'string') {
    run.claim = { label: output['label'], login: output['login'] };
  } else if (result.code !== 0) {
    run.notes.push(`claim not recorded: ${firstLines(result.stderr)}`);
  }
}

/** Completes the claim: `neutral` once a run was recorded, `cancelled` (no claim) when the review stopped before one; a claim label is removed either way. */
async function endClaim(run: Run): Promise<void> {
  if (run.claim === undefined) return;
  const claim = run.claim;
  const conclusion = run.runId === null ? 'cancelled' : 'neutral';
  try {
    const target = 'label' in claim ? ['--end-label'] : ['--end', String(claim.id), '--conclusion', conclusion];
    const argv = ['claim', '--repository', run.options.repository, '--pr', String(run.options.pullNumber), ...target, '--login', claim.login];
    const result = await cli(run, argv);
    if (result.code !== 0) run.notes.push(`claim not completed: ${firstLines(result.stderr)}`);
  } catch (error) {
    run.notes.push(`claim not completed: ${firstLines(error instanceof Error ? error.message : String(error))}`);
  }
}

/** The "Review unavailable" block: the mode, the risk and the checks the run did establish. */
function failureLines(report: ReviewReport, failure: ReviewFailure): string[] {
  const lines = [
    `Review unavailable (${failure.mode}, exit ${failure.code}): ${report.error ?? 'the review could not complete'}`,
    `Risk: ${failure.risk}. Reasons: ${failure.reasons.length === 0 ? 'none' : failure.reasons.join('; ')}`,
  ];
  const checks = failure.facts.staticChecks;
  if (checks !== null) {
    const failed = new Map(checks.failed.map((entry) => [entry.name, entry.exitCode]));
    const parts = [...checks.ran.map((name) => `${name} ran (exit ${failed.get(name) ?? 0})`), ...checks.didNotRun.map((name) => `${name} did not run`)];
    lines.push(`Checks: ${parts.length === 0 ? 'none recorded' : parts.join(', ')}`);
  }
  if (failure.humanReviewNote !== null) lines.push(`Needs a human reviewer: ${failure.humanReviewNote}`);
  return lines;
}

/** The short text report: one line per finding, held counts, the verdict, the URL, cost and time. */
export function reportText(report: ReviewReport): string {
  const lines: string[] = [];
  const failure = report.failure ?? null;
  if (failure !== null) lines.push(...failureLines(report, failure));
  lines.push(...report.findings.map((finding) => `${finding.findingId} [${finding.severity}] ${finding.path}:${finding.line}`));
  if (report.findings.length === 0 && report.runId !== null) lines.push(NO_FINDINGS);
  const held = new Map<string, number>();
  for (const entry of report.held) held.set(entry.verdict, (held.get(entry.verdict) ?? 0) + 1);
  if (held.size > 0) lines.push(`Held: ${[...held].map(([verdict, n]) => `${n} ${verdict}`).join(', ')}`);
  const verdict = isRecord(report.verdict) ? report.verdict : {};
  if (typeof verdict['event'] === 'string' || typeof verdict['action'] === 'string') {
    lines.push(`Verdict: ${String(verdict['event'] ?? 'none')} (${String(verdict['action'] ?? '')})`);
  }
  const escalation = describeEscalation(verdict['escalation']);
  if (escalation !== null) lines.push(escalation);
  if (report.reviewUrl !== null) lines.push(`${report.posted ? 'Posted' : 'Review'}: ${report.reviewUrl}`);
  if (report.provenance !== null) lines.push(describeProvenance(report.provenance), describeFamilies(report.families));
  const source = report.configSource;
  if (source !== null) {
    const where = { flag: `--config ${source.path}`, env: `REVIEW_VOICE_CONFIG ${source.path}`, base: `base commit ${shortRef(source.ref ?? '')}`, default: 'built-in defaults' }[source.kind];
    lines.push(`Config: ${where}`);
  }
  for (const note of report.notes) lines.push(`Note: ${note}`);
  if (report.error !== undefined && failure === null) lines.push(`Stopped (exit ${report.exitCode}): ${report.error}`);
  lines.push(`Cost: ${report.costUsd === null ? 'unknown' : `$${report.costUsd.toFixed(4)}`}, ${report.seconds}s. Run directory: ${report.runDir ?? 'none'}`);
  return lines.join('\n');
}
