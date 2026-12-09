import type { ChangedFile } from '../diff/acquire.ts';
import { reviewedFileKinds, type HumanReviewConfigInput, type Kind } from '../diff/complexity.ts';
import { isConfiguration } from '../diff/classify.ts';
import { unquoteGitPath } from '../diff/hunks.ts';
import type { Family } from '../agents/types.ts';
import type { LoadedConfig } from '../policy/load.ts';
import type { Authorship } from './authorship.ts';

/** Cost modes and the stage plan (docs/adr/0025). Pure: nothing here reads a file or calls a model. */
export type Mode = 'fast' | 'standard' | 'thorough';
export type RequestedMode = Mode | 'auto';
export type StageName = 'intent' | 'lanes' | 'verify' | 'reproduce' | 'second-pass' | 'tie-break' | 'challenge' | 'edit';
export type Tier = 'blocking' | 'important' | 'minor' | 'nit';

export const MODES: readonly RequestedMode[] = ['fast', 'standard', 'thorough', 'auto'];
/** The keys `review.models` may set. `analyst` is the diff lane's model. */
export const MODEL_KEYS = ['intent', 'analyst', 'lanes', 'verify', 'tie-break', 'challenge', 'edit'] as const;
export type ModelKey = (typeof MODEL_KEYS)[number];
export type ModelOverrides = Partial<Record<ModelKey, string>>;
/** `review.efforts`: the `claude --effort` level per stage; a stage without one runs at the runner default (docs/adr/0043). */
export type EffortOverrides = Partial<Record<ModelKey, Effort>>;

export interface StagePlan {
  mode: Mode;
  requested: RequestedMode;
  /** Which rule chose the mode. */
  reason: string;
  stages: Record<StageName, { run: boolean; model: string | null }>;
  /** `others: null` means the other lanes are off. */
  laneModels: { diff: string; others: string | null };
  /** How many times the diff lane runs: `review.samples` in thorough, else 1 (docs/adr/0047). */
  samples: number;
  /** The configured overrides, kept so a per-finding model honours them. */
  overrides: ModelOverrides;
  /** `review.efforts` with `analyst` falling back to `lanes`, as its model does; a key left out runs at the runner default. */
  efforts: EffortOverrides;
  /**
   * The family the challenger runs on, and the rule that chose it (docs/adr/0034).
   * `notRun` is set when the configuration asked for a family it does not
   * name. The challenger then runs on none, and `challenge` is only the default.
   */
  families: { challenge: Family; reason: string; notRun?: string };
  /** The configured external runners, echoed as `overrides` is, so the driver needs no second config read. */
  runners: LoadedConfig['runners']['external'];
}

export interface PlanInput {
  requested: RequestedMode;
  models?: ModelOverrides;
  efforts?: EffortOverrides;
  productionSourceChanged: boolean;
  productionLinesChanged: number;
  complexity: 'normal' | 'high';
  /**
   * Controls the change removes (`structure.removedControls`). Optional so a
   * caller that does not measure it is read as none; `planCommand` always sets it.
   */
  removedControls?: number;
  secondPassConfigured: boolean;
  /**
   * The `reproduction` block is on with at least one runner. Optional so a
   * caller that does not read it is read as off; `planCommand` always sets it.
   */
  reproductionConfigured?: boolean;
  runners?: LoadedConfig['runners'] | undefined;
  /** Who wrote the change, from `--authorship`; absent means not known. */
  authorship?: Authorship | undefined;
  /** `review.samples`; absent means 1, no sampling. */
  samples?: number | undefined;
  /** The change's risk score reached `review.sample_above`, so any mode samples (docs/adr/0047). */
  sampleByRisk?: boolean | undefined;
}

const SONNET = 'sonnet';
const OPUS = 'opus';
/** Above this many production lines changed, `auto` picks thorough. */
export const THOROUGH_LINE_LIMIT = 150;

function autoMode(input: PlanInput): { mode: Mode; reason: string } {
  // A removed control is where a regression hides; it changes models and
  // stages, never the verdict (docs/adr/0025). It is read before the fast
  // rule: the file it was removed from may be a deleted one, which the
  // production count never sees, since a deleted file is not a reviewed one.
  const removed = input.removedControls ?? 0;
  if (!input.productionSourceChanged && removed === 0) return { mode: 'fast', reason: 'auto: no production source changed' };
  if (input.complexity === 'high') return { mode: 'thorough', reason: 'auto: complexity is high' };
  if (removed > 0) {
    return { mode: 'thorough', reason: `auto: ${removed} control${removed === 1 ? ' was' : 's were'} removed` };
  }
  if (input.productionLinesChanged > THOROUGH_LINE_LIMIT) {
    return {
      mode: 'thorough',
      reason: `auto: ${input.productionLinesChanged} production lines changed (over ${THOROUGH_LINE_LIMIT})`,
    };
  }
  return { mode: 'standard', reason: 'auto: production source changed within the standard limits' };
}

/**
 * The base family is `runners.use.challenge`. A change an agent of that same
 * family wrote is challenged on `runners.use.agent_authored_challenge` instead.
 * A change from an agent of another family already has a cross-family
 * challenge, and "different from" an unknown family (`other`) is undefined,
 * so neither triggers the rule.
 */
function challengeFamily(input: PlanInput): StagePlan['families'] {
  const use = input.runners?.use;
  const base = use?.challenge ?? 'claude';
  if (use?.challengeUnreadable !== undefined) return { challenge: base, reason: 'runners.use.challenge', notRun: use.challengeUnreadable };
  const other = use?.agentAuthoredChallenge ?? null;
  if (input.authorship?.agent === true && input.authorship.family === base) {
    // The rule applies and its family is unreadable, so the base family, the one it was to replace, must not run.
    if (use?.agentAuthoredChallengeUnreadable !== undefined) {
      return { challenge: base, reason: 'runners.use.agent_authored_challenge', notRun: use.agentAuthoredChallengeUnreadable };
    }
    if (other !== null && other !== base) {
      return { challenge: other, reason: `agent-authored by ${base}; challenged on ${other} (runners.use.agent_authored_challenge)` };
    }
  }
  return { challenge: base, reason: base === 'claude' ? 'default' : 'runners.use.challenge' };
}

export function resolvePlan(input: PlanInput): StagePlan {
  const overrides = input.models ?? {};
  const chosen =
    input.requested === 'auto'
      ? autoMode(input)
      : { mode: input.requested, reason: `mode set to ${input.requested}` };
  const { mode } = chosen;
  const fast = mode === 'fast';
  const thorough = mode === 'thorough';

  const diffLane = overrides.analyst ?? overrides.lanes ?? (thorough ? OPUS : SONNET);
  const otherLanes = fast ? null : (overrides.lanes ?? (thorough ? OPUS : SONNET));
  const secondPass = input.secondPassConfigured && !fast;
  const efforts = input.efforts ?? {};
  const analystEffort = efforts.analyst ?? efforts.lanes;

  return {
    mode,
    requested: input.requested,
    reason: chosen.reason,
    stages: {
      intent: { run: true, model: overrides.intent ?? SONNET },
      lanes: { run: true, model: diffLane },
      // The verifier is a floor: no mode turns it off.
      verify: { run: true, model: overrides.verify ?? (thorough ? OPUS : SONNET) },
      // A reproduction runs pull request code, so only the mode that pays for the most evidence runs it, and only when configured.
      reproduce: { run: thorough && (input.reproductionConfigured ?? false), model: null },
      // The second pass is a configured command, so it has no model of its own.
      'second-pass': { run: secondPass, model: null },
      'tie-break': { run: true, model: overrides['tie-break'] ?? (fast ? SONNET : OPUS) },
      // In fast the stage is off by default; modelForFinding applies the floor for findings above a nit.
      challenge: fast
        ? { run: false, model: null }
        : { run: true, model: overrides.challenge ?? (thorough ? OPUS : SONNET) },
      edit: { run: true, model: overrides.edit ?? SONNET },
    },
    laneModels: { diff: diffLane, others: otherLanes },
    // Sampling buys recall where risk is high: thorough pays for it, and so does any mode once the risk score reaches review.sample_above.
    samples: thorough || input.sampleByRisk === true ? (input.samples ?? 1) : 1,
    overrides,
    efforts: { ...efforts, ...(analystEffort === undefined ? {} : { analyst: analystEffort }) },
    families: challengeFamily(input),
    runners: input.runners?.external ?? {},
  };
}

/** Cheapest to most thorough, so a label can be compared with auto's choice. */
export const MODE_RANK: Record<Mode, number> = { fast: 0, standard: 1, thorough: 2 };

/**
 * The plan, with a `review.mode_by_label` rule applied: under auto only, a
 * label may raise auto's mode and never lower it (docs/adr/0046). The caller
 * passes the rule only under auto; `plan` and the queue's ranking share this.
 */
export function resolvePlanByLabel(input: PlanInput, byLabel: { label: string; mode: Mode } | undefined): StagePlan {
  const plan = resolvePlan(input);
  if (byLabel === undefined || MODE_RANK[byLabel.mode] <= MODE_RANK[plan.mode]) return plan;
  const raised = resolvePlan({ ...input, requested: byLabel.mode });
  raised.reason = `label ${byLabel.label} raises auto's ${plan.mode} to ${byLabel.mode} (review.mode_by_label)`;
  return raised;
}

const STRONG: ReadonlySet<Tier | 'question'> = new Set(['important', 'blocking']);

/**
 * The model for one finding at a stage whose model depends on its severity.
 * Verification always runs. Challenge always runs above a nit, in every mode
 * (docs/adr/0025); in fast mode it does not run for a nit or a question.
 */
export function modelForFinding(
  plan: StagePlan,
  stage: 'verify' | 'challenge',
  severity: Tier | 'question',
): { run: boolean; model: string | null } {
  const override = plan.overrides[stage];
  const strong = plan.mode === 'thorough' || (plan.mode === 'standard' && STRONG.has(severity));
  const model = override ?? (strong ? OPUS : SONNET);
  if (stage === 'verify') return { run: true, model };
  if (plan.mode === 'fast' && (severity === 'nit' || severity === 'question')) return { run: false, model: null };
  return { run: true, model };
}

/** Effort levels, lowest first, as the Claude CLI's `--effort` names them (docs/adr/0043). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
/** `review.model_order` when none is configured, lowest first. */
export const DEFAULT_MODEL_ORDER: readonly string[] = ['haiku', 'sonnet', 'opus'];
/** The keys `review.model_floor` may set: every `review.models` key, and `default` for the rest. */
export const FLOOR_KEYS = ['default', ...MODEL_KEYS] as const;
export type FloorKey = (typeof FLOOR_KEYS)[number];

/** `review.model_floor`, `review.model_order` and `review.effort_floor`, from trusted configuration only (docs/adr/0043). */
export interface ModelFloor {
  models: Partial<Record<FloorKey, string>>;
  order: readonly string[];
  effort: Effort | null;
}

/**
 * A model's rank in `order`, lowest first: an entry the model equals, else
 * the lowest entry that is one of its words, so `claude-sonnet-4-5` ranks as
 * `sonnet`. Null when no entry matches.
 */
export function modelRank(model: string, order: readonly string[]): number | null {
  const wanted = model.trim().toLowerCase();
  const entries = order.map((entry) => entry.toLowerCase());
  const exact = entries.indexOf(wanted);
  if (exact !== -1) return exact;
  const words = wanted.split(/[^a-z0-9]+/);
  const found = entries.findIndex((entry) => words.includes(entry));
  return found === -1 ? null : found;
}

/** Why `model` is below the floor for `key`, or null when it meets it or no floor applies. */
export function belowFloor(floor: ModelFloor, key: ModelKey, model: string): string | null {
  const wanted = floor.models[key] ?? (key === 'analyst' ? floor.models.lanes : undefined) ?? floor.models.default;
  if (wanted === undefined) return null;
  const rank = modelRank(model, floor.order);
  if (rank === null) return `${model} is not in review.model_order (${floor.order.join(', ')})`;
  // A floor the order cannot rank refuses everything, never nothing.
  return rank < (modelRank(wanted, floor.order) ?? Infinity) ? `${model} is below its floor ${wanted}` : null;
}

/**
 * Why `effort` is below `review.effort_floor`, or null when it meets it or no
 * floor is set. No effort is the runner default, which is not known, so it is
 * refused as an unranked model is.
 */
export function belowEffortFloor(floor: Effort | null, effort: string | undefined): string | null {
  if (floor === null) return null;
  if (effort === undefined) return `no effort set (the runner default), which effort_floor ${floor} cannot rank`;
  return EFFORTS.indexOf(effort as Effort) < EFFORTS.indexOf(floor) ? `effort ${effort} is below effort_floor ${floor}` : null;
}

/** The `review.models` key of each stage name a run records; any other name is a lane's. A second pass runs no Claude model. */
const STAGE_KEYS: Readonly<Record<string, ModelKey | null>> = {
  intent: 'intent',
  analyst: 'analyst',
  verify: 'verify',
  verifier: 'verify',
  'tie-break': 'tie-break',
  challenge: 'challenge',
  edit: 'edit',
  editor: 'edit',
  'second-pass': null,
};

/** The `review.models` key a recorded stage name runs under, or null for one that runs no Claude model. */
export function stageKey(name: string): ModelKey | null {
  return Object.hasOwn(STAGE_KEYS, name) ? STAGE_KEYS[name]! : 'lanes';
}

/**
 * Every stage the plan runs on a model or effort below its floor, one line
 * each. The weakest model a stage can run on is the one checked: in standard
 * mode a minor finding is verified and challenged on the stage's model, and in
 * fast mode the challenge still runs above a nit. `otherLanes` is whether any
 * lane beside the diff lane is configured.
 */
export function floorViolations(plan: StagePlan, floor: ModelFloor, otherLanes: boolean): string[] {
  const models: [ModelKey, string | null][] = [
    ['intent', plan.stages.intent.model],
    ['analyst', plan.laneModels.diff],
    ['lanes', otherLanes ? plan.laneModels.others : null],
    ['verify', plan.stages.verify.model],
    ['tie-break', plan.stages['tie-break'].model],
    ['challenge', plan.stages.challenge.model ?? modelForFinding(plan, 'challenge', 'blocking').model],
    ['edit', plan.stages.edit.model],
  ];
  return models.flatMap(([key, model]) => {
    if (model === null) return [];
    const why = [belowFloor(floor, key, model), belowEffortFloor(floor.effort, plan.efforts[key])].filter((line) => line !== null);
    return why.length === 0 ? [] : [`stage ${key}: ${why.join(', ')}`];
  });
}

/** Kinds of changed file the production line count can leave out; all of them by default. */
export const CHANGE_KINDS = ['test', 'docs', 'config', 'generated'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

const CHANGE_KIND: Record<Kind, ChangeKind | 'production'> = {
  production: 'production',
  test: 'test',
  documentation: 'docs',
  generated: 'generated',
};

export interface ProductionChange {
  productionSourceChanged: boolean;
  productionLinesChanged: number;
}

/** Added and removed lines per file, read from the diff text. */
function linesByPath(diffText: string): Map<string, number> {
  const counts = new Map<string, number>();
  let current: string | null = null;
  let inHunk = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git (?:"a\/.*?"|a\/\S+) ("b\/.*"|b\/.*)$/.exec(line);
      current = match === null ? null : unquoteGitPath(match[1]!).slice(2);
      inHunk = false;
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (inHunk && (line.startsWith('+') || line.startsWith('-'))) {
      counts.set(current, (counts.get(current) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Production source changed and how many lines of it, by the classification
 * the complexity assessment uses, plus a configuration kind of its own that
 * the decision-point count does not have. `exclude` names the kinds left out
 * (all of them by default, as `plan` uses it); `counts` narrows which files
 * count, as a lane's `paths` does. A file's own additions and deletions win;
 * the diff text is counted only for a file that records neither.
 */
export function productionChange(
  files: readonly ChangedFile[],
  diffText: string,
  partial?: HumanReviewConfigInput,
  markedGenerated: ReadonlySet<string> = new Set(),
  options: { exclude?: readonly ChangeKind[] | undefined; counts?: ((path: string) => boolean) | undefined } = {},
): ProductionChange {
  const exclude = new Set<string>(options.exclude ?? CHANGE_KINDS);
  const lockfiles = new Set(files.filter((file) => file.class === 'lockfile').map((file) => file.path));
  const kindOf = (path: string, kind: Kind): ChangeKind | 'production' =>
    (kind === 'production' || lockfiles.has(path)) && isConfiguration(path) ? 'config' : CHANGE_KIND[kind];
  const production = new Set(
    [...reviewedFileKinds(files, partial, markedGenerated)]
      .filter(([path, kind]) => !exclude.has(kindOf(path, kind)) && (options.counts?.(path) ?? true))
      .map(([path]) => path),
  );
  let fromDiff: Map<string, number> | null = null;
  let lines = 0;
  for (const file of files) {
    if (!production.has(file.path)) continue;
    if (Number.isFinite(file.additions) && Number.isFinite(file.deletions)) {
      lines += file.additions + file.deletions;
    } else {
      fromDiff ??= linesByPath(diffText);
      lines += fromDiff.get(file.path) ?? 0;
    }
  }
  return { productionSourceChanged: production.size > 0, productionLinesChanged: lines };
}
