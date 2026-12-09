import { governsAny } from '../conventions/globs.ts';
import type { ComplexityAssessment } from '../diff/complexity.ts';
import { codeownersOwners, type CodeownersEntry } from '../queue/relevance.ts';
import type { RecordedStructure } from '../store/runs.ts';
import { hasLabel } from './labels.ts';
import { LANE_SIGNALS, type LaneSignal } from './lanes.ts';

/**
 * Who a capped change is escalated to (docs/adr/0012, 0020 amendments). Rules
 * only: a route matches by lookup, and no model decides to escalate or picks who.
 */

export const ROUTE_KINDS = ['paths', 'signals', 'labels', 'lenses'] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];

/** `review.human_review.route[]`: exactly one kind of match, and the owners it names. */
export interface EscalationRoute {
  kind: RouteKind;
  values: string[];
  owners: string[];
}

/** `review.human_review.route` and `route_fallback`. */
export interface EscalationConfig {
  route: EscalationRoute[];
  fallback: 'codeowners' | null;
}

/** Who to ask and the rule that named them; the rule names the setting, never a path. */
export interface Escalation {
  owners: string[];
  rule: string;
}

/** A login, or `org/team`, with or without a leading `@`; an email or anything else is not an owner GitHub can be asked for. */
const OWNER = /^@?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]+)?)$/;

/** The owner without its `@`, or null when it is not a login or team. */
export function ownerName(value: string): string | null {
  return OWNER.exec(value)?.[1] ?? null;
}

export const FALLBACK_RULE = 'review.human_review.route_fallback (codeowners)';

/** What a route can match on, all read from the recorded run and the pull request's changed paths. */
export interface RouteFacts {
  paths: readonly string[];
  signals: readonly LaneSignal[];
  labels: readonly string[];
  lenses: readonly string[];
}

/** The first route the facts match, in file order. */
export function matchRoute(routes: readonly EscalationRoute[], facts: RouteFacts): Escalation | null {
  for (const [index, route] of routes.entries()) {
    const matched =
      route.kind === 'paths'
        ? governsAny(route.values, facts.paths)
        : route.kind === 'labels'
          ? route.values.some((label) => hasLabel(facts.labels, label))
          : route.values.some((value) => (route.kind === 'signals' ? (facts.signals as readonly string[]) : facts.lenses).includes(value));
    if (matched) return { owners: route.owners, rule: `review.human_review.route[${index}] (${route.kind})` };
  }
  return null;
}

/** The structural signals the recorded run has at least one file for. */
export function firedSignals(structure: RecordedStructure | null): LaneSignal[] {
  const files = structure?.files ?? [];
  const fired: Record<LaneSignal, boolean> = {
    'removed-controls': files.some((file) => Object.keys(file.removedControls).length > 0),
    'risk-markers': files.some((file) => Object.keys(file.riskMarkers).length > 0),
    'type-escapes': files.some((file) => file.typeEscapes > 0),
    'branch-growth': files.some((file) => file.branchGrowth > 0),
    'size-crossing': files.some((file) => file.sizeCrossing !== null),
  };
  return LANE_SIGNALS.filter((signal) => fired[signal]);
}

/**
 * The files that tripped the cap, where the assessment names them: sensitive
 * paths, the densest hunk over its limit, and the files of each structural
 * signal the cap counted (ADR 0020). Empty when only a total did, such as
 * decision points across the change; the caller then takes every changed path.
 */
export function trippedPaths(complexity: ComplexityAssessment, structure: RecordedStructure | null): string[] {
  const paths = new Set(complexity.sensitivePaths);
  const densest = complexity.densestHunk;
  if (densest !== null && densest.decisionPoints > complexity.limits.maxHunkDecisionPoints) paths.add(densest.path);
  const counted = (prefix: string): boolean => complexity.reasons.some((reason) => reason.startsWith(prefix));
  for (const file of structure?.files ?? []) {
    if (
      (counted('removed-control signal') && Object.keys(file.removedControls).length > 0) ||
      (counted('branch-growth signal') && file.branchGrowth > 0) ||
      (counted('file-line crossing signal') && file.sizeCrossing !== null)
    ) {
      paths.add(file.path);
    }
  }
  return [...paths];
}

/** The CODEOWNERS owners of `paths`, once each, in the order first met; emails are left out. */
export function codeownersFallback(entries: readonly CodeownersEntry[], paths: readonly string[]): string[] {
  const owners = paths.flatMap((path) => codeownersOwners(entries, path) ?? []).map(ownerName);
  return [...new Set(owners.filter((owner): owner is string => owner !== null))];
}

/**
 * The reviewers request for `owners` on a pull request in `repository`. A team
 * is asked by its slug, and only when its organisation owns the repository: a
 * slug alone would otherwise name another organisation's team of that name.
 */
export function reviewerRequest(
  repository: string,
  owners: readonly string[],
): { reviewers: string[]; team_reviewers: string[]; leftOut: string[] } {
  const org = repository.split('/')[0]!.toLowerCase();
  const reviewers: string[] = [];
  const teams: string[] = [];
  const leftOut: string[] = [];
  for (const owner of owners) {
    const [first, slug] = owner.split('/');
    if (slug === undefined) reviewers.push(owner);
    else if (first!.toLowerCase() === org) teams.push(slug);
    else leftOut.push(owner);
  }
  return { reviewers, team_reviewers: teams, leftOut };
}

/** The one line the posted review gains: the owners as code, so none is mentioned and notified, and the rule. */
export function escalationLine(escalation: Escalation): string {
  return `Escalated to ${escalation.owners.map((owner) => `\`${owner}\``).join(', ')} by \`${escalation.rule}\`.`;
}

/** A verdict's `escalation` read as untrusted JSON, as one local line, or null when it names nobody. */
export function describeEscalation(value: unknown): string | null {
  const record = typeof value === 'object' && value !== null ? (value as { owners?: unknown; rule?: unknown }) : {};
  const owners = Array.isArray(record.owners) ? record.owners.filter((owner): owner is string => typeof owner === 'string') : [];
  if (owners.length === 0 || typeof record.rule !== 'string') return null;
  return `Escalated to ${owners.join(', ')} by ${record.rule}`;
}
