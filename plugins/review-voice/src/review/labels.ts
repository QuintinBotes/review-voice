import { governsAny } from '../conventions/globs.ts';

/** Routing by pull request label (docs/adr/0046). Pure: the labels come from the `diff --pr` manifest. */

/** `review.label_rules[]`: a pull request changing any of `paths` should carry `label`. */
export interface LabelRule {
  paths: string[];
  label: string;
}

/** A label the change's paths imply and the pull request lacks, with the files that imply it. */
export interface LabelSuggestion {
  label: string;
  files: string[];
}

/** The manifest's label names, read as untrusted JSON: none when it carries no list. */
export function manifestLabels(manifest: unknown): string[] {
  const labels = typeof manifest === 'object' && manifest !== null ? (manifest as { labels?: unknown }).labels : undefined;
  return Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [];
}

/** Label names match exactly, ignoring case, as GitHub treats them. */
export function hasLabel(labels: readonly string[], name: string): boolean {
  const wanted = name.toLowerCase();
  return labels.some((label) => label.toLowerCase() === wanted);
}

/** Each rule whose paths the change touches and whose label the pull request lacks, once per label. */
export function labelSuggestions(rules: readonly LabelRule[], paths: readonly string[], labels: readonly string[]): LabelSuggestion[] {
  const suggestions: LabelSuggestion[] = [];
  for (const rule of rules) {
    if (hasLabel(labels, rule.label) || suggestions.some((entry) => hasLabel([entry.label], rule.label))) continue;
    const files = paths.filter((path) => governsAny(rule.paths, [path]));
    if (files.length > 0) suggestions.push({ label: rule.label, files });
  }
  return suggestions;
}

/** The local note naming each suggestion, or null when there is none. */
export function labelNote(suggestions: readonly LabelSuggestion[]): string | null {
  if (suggestions.length === 0) return null;
  return `Suggested label${suggestions.length === 1 ? '' : 's'} (review.label_rules): ${suggestions
    .map((entry) => `${entry.label} for ${entry.files.slice(0, 3).join(', ')}${entry.files.length > 3 ? ` and ${entry.files.length - 3} more` : ''}`)
    .join('; ')}.`;
}
