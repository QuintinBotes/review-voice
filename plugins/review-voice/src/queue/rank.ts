import type { GitHubClient } from '../github/client.ts';
import { listDirectory, readTextFile } from '../github/contents.ts';
import type { ChangedFile } from '../diff/acquire.ts';
import { classify, firstPartyMatcher, isReviewable, languageOf } from '../diff/classify.ts';
import { assessComplexity, productionPaths, type HumanReviewConfig } from '../diff/complexity.ts';
import { STATUS, toUnifiedDiff, type RawFile } from '../diff/pull-request.ts';
import { findStructureSignals } from '../diff/structure.ts';
import { LENS_DIRECTORY, parseLens, selectLenses, type Lens } from '../lenses/lenses.ts';
import { resolvePlanByLabel, THOROUGH_LINE_LIMIT, productionChange, type Mode, type RequestedMode } from '../review/plan.ts';
import { hasLabel } from '../review/labels.ts';
import { RISK_FIGURES, type RiskFigure, type RiskWeights } from './config.ts';
import { readCodeowners, type CodeownersEntry } from './relevance.ts';

/**
 * Risk ranking for the queue (#593 part c, docs/adr/0038 amendment): a
 * deterministic score from figures the CLI already computes, read from the
 * pull request's file list and patches, and the mode and lenses a review would
 * plan. No model call. Max reach is left out: it needs the head tree and a
 * search per changed symbol, which the queue does not have.
 */

/** Where each figure stops adding risk. Decision points use `review.human_review.max_decision_points` instead. */
const SATURATION: Omit<Record<RiskFigure, number>, 'decision_points'> = {
  lines: THOROUGH_LINE_LIMIT,
  sensitive_paths: 3,
  removed_controls: 3,
  age_days: 14,
};

/** A file list past this is read no further; the figures cover the files read. */
const MAX_RANK_FILES = 300;

export interface RiskPart {
  figure: RiskFigure;
  value: number;
  /** This figure's share of the score, so the parts add up to it. */
  points: number;
}

export interface EntryRisk {
  score: number;
  parts: RiskPart[];
  /** The mode a review would plan, or null when the file list could not be read. */
  mode: Mode | null;
  lenses: string[];
  /** Why a figure is missing, when one is. */
  note?: string;
}

/** What the ranking reads from the loaded configuration. */
export interface RankContext {
  weights: RiskWeights;
  humanReview?: HumanReviewConfig | undefined;
  costMode?: { mode: RequestedMode } | undefined;
  modeByLabel?: { label: string; mode: Mode }[] | undefined;
  firstPartyPaths?: string[] | undefined;
}

export interface RankPull {
  repository: string;
  pull: number;
  createdAt: string;
  /** The base branch; null reads the default branch. */
  baseRef: string | null;
  labels: string[];
}

/** Lenses and CODEOWNERS per repository and base branch, read once per pass. */
export type LensCache = Map<string, Promise<{ lenses: Lens[]; codeowners: CodeownersEntry[] }>>;

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** The score from the figures: each figure saturates at its scale, weighted, over the sum of the weights of the figures present. */
export function riskScore(figures: Partial<Record<RiskFigure, number>>, weights: RiskWeights, maxDecisionPoints: number): { score: number; parts: RiskPart[] } {
  const total = RISK_FIGURES.reduce((sum, figure) => sum + (figures[figure] === undefined ? 0 : weights[figure]), 0);
  const scale = (figure: RiskFigure): number => (figure === 'decision_points' ? maxDecisionPoints : SATURATION[figure]);
  const parts = RISK_FIGURES.flatMap((figure): RiskPart[] => {
    const value = figures[figure];
    if (value === undefined) return [];
    return [{ figure, value, points: total === 0 ? 0 : round2((weights[figure] * Math.min(value / scale(figure), 1)) / total) }];
  });
  return { score: round2(parts.reduce((sum, part) => sum + part.points, 0)), parts };
}

/** The repository's lenses at the base branch, through the contents endpoint; none when the directory is absent. */
function lensesAt(client: GitHubClient, cache: LensCache, repository: string, ref: string | null): Promise<{ lenses: Lens[]; codeowners: CodeownersEntry[] }> {
  const key = `${repository.toLowerCase()}@${ref ?? ''}`;
  let read = cache.get(key);
  if (read === undefined) {
    read = (async () => {
      const lenses: Lens[] = [];
      for (const entry of ((await listDirectory(client, repository, LENS_DIRECTORY, ref)) ?? []).filter((file) => file.type === 'file' && file.name.endsWith('.md')).sort((a, b) => a.name.localeCompare(b.name))) {
        const text = await readTextFile(client, repository, entry.path, ref);
        const lens = text === null ? null : parseLens(entry.path, text);
        if (lens !== null && typeof lens !== 'string') lenses.push(lens);
      }
      // CODEOWNERS only when a lens asks who owns a file.
      const owners = lenses.some((lens) => lens.triggers.owners.length > 0) ? await readCodeowners(client, repository, ref ?? 'HEAD') : null;
      return { lenses, codeowners: owners?.kind === 'found' ? owners.entries : [] };
    })();
    cache.set(key, read);
  }
  return read;
}

/**
 * The risk of one pull request this pass would review: one paginated read of
 * its files with their patches, and, per repository and base branch, its lens
 * files. A failed read leaves the figures it would give out and says so.
 */
export async function rankEntry(client: GitHubClient, context: RankContext, cache: LensCache, pull: RankPull, now: Date): Promise<EntryRisk> {
  const ageDays = Math.max(0, Math.floor((now.getTime() - Date.parse(pull.createdAt)) / 86_400_000));
  const age = Number.isFinite(ageDays) ? { age_days: ageDays } : {};
  const maxDecisionPoints = context.humanReview?.maxDecisionPoints ?? 40;
  let raw: RawFile[];
  try {
    raw = await client.paginate<RawFile>(`/repos/${pull.repository}/pulls/${pull.pull}/files?per_page=100`, MAX_RANK_FILES);
  } catch {
    return { ...riskScore(age, context.weights, maxDecisionPoints), mode: null, lenses: [], note: 'files not read' };
  }

  const firstParty = firstPartyMatcher(context.firstPartyPaths ?? []);
  const files: ChangedFile[] = raw.map((file) => ({
    path: file.filename,
    ...(file.previous_filename === undefined ? {} : { previousPath: file.previous_filename }),
    status: STATUS[file.status] ?? 'changed',
    class: classify(file.filename, firstParty),
    language: languageOf(file.filename),
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
    reviewed: file.status !== 'removed' && file.patch !== undefined && isReviewable(file.filename, false, firstParty),
  }));
  const reviewed = new Set(files.filter((file) => file.reviewed).map((file) => file.path));
  const diff = raw.filter((file) => reviewed.has(file.filename)).map(toUnifiedDiff).join('');

  const change = productionChange(files, diff, context.humanReview);
  const complexity = assessComplexity(diff, files, context.humanReview);
  const production = productionPaths(files, context.humanReview);
  // No line counts: the size crossing needs both trees, so it is left out here.
  const structure = findStructureSignals(diff, production, new Map());
  const figures = {
    lines: change.productionLinesChanged,
    decision_points: complexity.decisionPoints,
    sensitive_paths: complexity.sensitivePaths.length,
    removed_controls: structure.removedControls.length,
    ...age,
  };

  const auto = (context.costMode?.mode ?? 'auto') === 'auto';
  const plan = resolvePlanByLabel(
    {
      requested: context.costMode?.mode ?? 'auto',
      ...change,
      complexity: complexity.level,
      removedControls: structure.removedControls.length,
      secondPassConfigured: false,
    },
    auto ? context.modeByLabel?.find((rule) => hasLabel(pull.labels, rule.label)) : undefined,
  );

  let lenses: string[] = [];
  let note: string | undefined;
  try {
    const tree = await lensesAt(client, cache, pull.repository, pull.baseRef);
    const manifest = { files: files.map((file) => ({ path: file.path, reviewed: file.reviewed })), labels: pull.labels, structure };
    lenses = selectLenses(tree.lenses, manifest, diff, tree.codeowners).map((lens) => lens.id);
  } catch {
    note = 'lenses not read';
  }
  if (raw.length >= MAX_RANK_FILES) note = [note, `figures cover the first ${MAX_RANK_FILES} files`].filter(Boolean).join('; ');
  return { ...riskScore(figures, context.weights, maxDecisionPoints), mode: plan.mode, lenses, ...(note === undefined ? {} : { note }) };
}

/** The parts as one line: each figure, its value and its points. */
export function describeRisk(risk: EntryRisk): string {
  const label: Record<RiskFigure, string> = {
    lines: 'production lines',
    decision_points: 'decision points',
    sensitive_paths: 'sensitive paths',
    removed_controls: 'removed controls',
    age_days: 'days old',
  };
  return [...risk.parts.map((part) => `${part.value} ${label[part.figure]} +${part.points.toFixed(2)}`), ...(risk.note === undefined ? [] : [risk.note])].join(', ');
}
