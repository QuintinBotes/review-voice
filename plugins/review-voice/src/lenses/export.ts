import type { Lens } from './lenses.ts';

/**
 * Lenses written as another reviewer's rule files, the reverse of what
 * `conventions` reads (#552): REVIEW.md, Copilot path instructions, Cursor
 * rules and BUGBOT.md. A trigger the format cannot express is stated in the
 * text, so nothing the lens says is lost.
 */
export const EXPORT_FORMATS = ['review', 'copilot', 'cursor', 'bugbot'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const HEADER = '<!-- Exported from Review Voice lenses (.review-voice/lenses/). Edit the lens and export again. -->';

const code = (values: readonly string[]): string => values.map((value) => `\`${value}\``).join(', ');

/** The triggers as a sentence; `withPaths` false when the format's own frontmatter already scopes the file. */
function appliesWhen(lens: Lens, withPaths: boolean): string | null {
  const { paths, addedLinePatterns, labels, owners, signals } = lens.triggers;
  const parts = [
    ...(withPaths && paths.length > 0 ? [`a changed path matches ${code(paths)}`] : []),
    ...(addedLinePatterns.length > 0 ? [`an added line matches ${code(addedLinePatterns)}`] : []),
    ...(labels.length > 0 ? [`the pull request has the label ${code(labels)}`] : []),
    ...(owners.length > 0 ? [`the change touches code owned by ${code(owners)}`] : []),
    ...(signals.length > 0 ? [`the change shows ${code(signals)}`] : []),
  ];
  return parts.length === 0 ? null : `Applies when ${parts.join('; or ')}.`;
}

function section(lens: Lens, level: string, withPaths: boolean): string {
  const when = appliesWhen(lens, withPaths);
  return [
    `${level} ${lens.id} (version ${lens.version}, ${lens.category})`,
    '',
    ...(when === null ? [] : [when, '']),
    ...(lens.owners.length === 0 ? [] : [`Owners: ${lens.owners.join(', ')}.`, '']),
    lens.checklist,
    '',
  ].join('\n');
}

/** The files to write for `format`, each a repository-relative path and its text. */
export function exportLenses(lenses: readonly Lens[], format: ExportFormat): { path: string; content: string }[] {
  if (format === 'review' || format === 'bugbot') {
    const title = format === 'review' ? '# Review checklists' : '# Bugbot rules';
    const content = [title, '', HEADER, '', ...lenses.map((lens) => section(lens, '##', true))].join('\n');
    return [{ path: format === 'review' ? 'REVIEW.md' : '.cursor/BUGBOT.md', content }];
  }
  return lenses.map((lens) => {
    const globs = lens.triggers.paths.join(',');
    const front =
      format === 'copilot'
        ? [`applyTo: ${JSON.stringify(globs === '' ? '**' : globs)}`]
        : [
            `description: ${JSON.stringify(`Review Voice lens ${lens.id}, version ${lens.version}`)}`,
            ...(globs === '' ? [] : [`globs: ${JSON.stringify(globs)}`]),
            `alwaysApply: ${globs === '' ? 'true' : 'false'}`,
          ];
    return {
      path: format === 'copilot' ? `.github/instructions/${lens.id}.instructions.md` : `.cursor/rules/${lens.id}.mdc`,
      content: ['---', ...front, '---', HEADER, '', section(lens, '#', false)].join('\n'),
    };
  });
}
