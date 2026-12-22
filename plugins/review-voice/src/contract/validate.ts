import { DEFAULT_LIMITS, SEVERITY_ORDER, type ContractLimits, type Severity } from './limits.ts';
import { countWords } from './words.ts';
import { parseFinding, readableOutput, splitFindings, strayLines, type ParsedFinding } from './parse.ts';

export interface Violation {
  /** Stable machine-readable code, so a retry prompt can be built from it. */
  code: string;
  /** 1-indexed line in the submitted output, when attributable. */
  line?: number;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  findingCount: number;
  totalWords: number;
  violations: Violation[];
}

/**
 * Anything that looks like a heading, a greeting, or a summary. The contract
 * says findings only; this catches the shapes models reach for when they want
 * to add framing around them.
 */
const STRUCTURAL_NOISE: { pattern: RegExp; code: string; message: string }[] = [
  { pattern: /^#{1,6}\s/m, code: 'heading', message: 'Markdown heading. The output is findings only.' },
  { pattern: /^\s*(hi|hello|hey|thanks|great)\b/im, code: 'greeting', message: 'Greeting. The output is findings only.' },
  {
    pattern: /^\s*(here(?:'s| is)\b|i (?:reviewed|looked|found|have)\b|i've\b)/im,
    code: 'preamble',
    message: 'Preamble describing the review. State findings without narrating them.',
  },
  {
    pattern: /^\s*(in (?:summary|conclusion)|to summari[sz]e|overall)\b/im,
    code: 'summary',
    message: 'Summary section. The output is findings only.',
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Forbidden phrases match on word boundaries, so "nit" never fires on
 * "initial". Every match is returned rather than the first: this feeds a retry
 * prompt, and an editor that fixes one phrase only to be rejected for the next
 * one burns a round trip per word.
 */
export function findForbiddenPhrases(prose: string, phrases: readonly string[]): string[] {
  return phrases.filter((phrase) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`, 'iu').test(prose),
  );
}

const FORMAT =
  'Does not match: [severity] `path:line` - Problem. Consequence. Optional fix. ' +
  '(severity is blocking, important, minor, nit or question; the separator is a plain hyphen)';

function validateFinding(
  finding: ParsedFinding,
  limits: ContractLimits,
  violations: Violation[],
): number {
  const at = finding.startLine;

  if (finding.severity === null || finding.path === null) {
    violations.push({
      code: 'format',
      line: at,
      message: finding.path === null ? `${FORMAT}. Its content was not checked, so it may hold another violation.` : FORMAT,
    });
    // Without a parse there is nothing further to check on this finding.
    if (finding.path === null) return 0;
  }

  if (finding.prose.length === 0) {
    violations.push({ code: 'empty', line: at, message: 'Finding has no text after the separator.' });
    return 0;
  }

  const words = countWords(finding.prose);
  if (words > limits.maxWordsPerFinding) {
    const over = words - limits.maxWordsPerFinding;
    // Named by path:line and tag, not only the output line: with blank lines
    // between findings, "line 3" is the second finding, and the wrong one
    // went back to the editor (#161).
    violations.push({
      code: 'finding_too_long',
      line: at,
      message:
        `finding at \`${finding.path}:${finding.line}\` [${finding.severity ?? 'unknown severity'}]: ` +
        `${words} words of prose, ${over} over the limit of ${limits.maxWordsPerFinding}. ` +
        `The tag and \`path:line\` are not counted. Cut at least ${over} words or drop the finding.`,
    });
  }

  // Em and en dashes read as machine-written. Banned in the prose as well as
  // the separator, so a finding cannot smuggle one in mid-sentence.
  if (/[\u2013\u2014]/u.test(finding.prose)) {
    violations.push({
      code: 'em_dash',
      line: at,
      message: 'Contains an em or en dash. Use a comma, a full stop, or a plain hyphen.',
    });
  }

  // A question asserts nothing, so it cannot block or be important. The
  // problem sentence is the text up to its first terminator.
  if (finding.severity === 'important' || finding.severity === 'blocking') {
    const problem = /^[^.?!]*[.?!]/u.exec(finding.prose)?.[0] ?? finding.prose;
    if (problem.trimEnd().endsWith('?')) {
      violations.push({
        code: 'question_as_blocking',
        line: at,
        message: 'A question cannot be important or blocking; ask it as [question] or state it as a claim.',
      });
    }
  }

  for (const phrase of findForbiddenPhrases(finding.prose, limits.forbiddenPhrases)) {
    violations.push({
      code: 'forbidden_phrase',
      line: at,
      message: `Contains "${phrase}". State the problem rather than hedging about it.`,
    });
  }

  return words;
}

/** Codes a finding line in the wrong shape gives: it is unparsed, no finding at all, or loose text. */
const MISSHAPEN = new Set(['format', 'no_findings_response', 'stray_text']);

/**
 * Every violation in one pass. A line whose format fails but whose severity
 * and path:line can be read has its content checked too, since the editor gets
 * one retry (#624).
 */
export function validateOutput(output: string, limits: ContractLimits = DEFAULT_LIMITS): ValidationResult {
  const strict = validateShaped(output, limits);
  if (!strict.violations.some((violation) => MISSHAPEN.has(violation.code))) return strict;
  const { text, rewritten } = readableOutput(output);
  if (rewritten.length === 0) return strict;
  const checked = validateShaped(text, limits);
  const format = rewritten.map((line) => ({ code: 'format', line, message: FORMAT }));
  return { ...checked, valid: false, violations: [...format, ...checked.violations] };
}

function validateShaped(output: string, limits: ContractLimits): ValidationResult {
  const violations: Violation[] = [];
  const trimmed = output.trim();

  // The no-findings case is exact. Accepting near-misses here would make the
  // "silence is meaningful" guarantee unmeasurable.
  if (splitFindings(output).length === 0) {
    if (trimmed !== limits.noFindingsResponse) {
      violations.push({
        code: 'no_findings_response',
        message:
          `Output contains no findings, so it must be exactly ${JSON.stringify(limits.noFindingsResponse)}. ` +
          `Got ${JSON.stringify(trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed)}.`,
      });
    }
    return { valid: violations.length === 0, findingCount: 0, totalWords: 0, violations };
  }

  for (const { pattern, code, message } of STRUCTURAL_NOISE) {
    if (pattern.test(output)) violations.push({ code, message });
  }

  const findings = splitFindings(output).map((block) => parseFinding(block.raw, block.startLine));

  for (const line of strayLines(output)) {
    violations.push({
      code: 'stray_text',
      line,
      message: 'Not part of any finding: a blank line ends the finding above it. The output is findings only.',
    });
  }

  if (limits.maxFindings !== null && findings.length > limits.maxFindings) {
    violations.push({
      code: 'too_many_findings',
      message: `${findings.length} findings; the limit is ${limits.maxFindings}. Keep the most material.`,
    });
  }

  let totalWords = 0;
  const seenLocations = new Map<string, number>();

  for (const finding of findings) {
    totalWords += validateFinding(finding, limits, violations);

    if (finding.path !== null && finding.line !== null) {
      const location = `${finding.path}:${finding.line}`;
      const first = seenLocations.get(location);
      if (first !== undefined) {
        violations.push({
          code: 'duplicate_location',
          line: finding.startLine,
          message: `Second finding at ${location}; the first is at output line ${first}. Merge them or drop one.`,
        });
      } else {
        seenLocations.set(location, finding.startLine);
      }
    }
  }

  // Ordering is part of the contract: a reader who stops halfway must have
  // seen the most serious findings, so severity may not run backwards.
  const ranks = findings
    .filter((finding) => finding.severity !== null)
    .map((finding) => SEVERITY_ORDER[finding.severity as Severity]);
  for (let i = 1; i < ranks.length; i += 1) {
    if (ranks[i]! < ranks[i - 1]!) {
      violations.push({
        code: 'severity_order',
        message:
          'Findings are not ordered by severity. Present blocking first and question last, so a reader who stops early has seen the most serious.',
      });
      break;
    }
  }

  if (totalWords > limits.maxTotalWords) {
    violations.push({
      code: 'output_too_long',
      // Phrased as a runaway signal rather than a trim instruction. The budget
      // is set not to bind on a real review, so hitting it usually means
      // something generated far more than it verified.
      message:
        `${totalWords} words total against a budget of ${limits.maxTotalWords}. ` +
        'This budget is a runaway guard, not a trim target - check whether these findings were all actually verified, ' +
        'rather than cutting good ones to fit.',
    });
  }

  return { valid: violations.length === 0, findingCount: findings.length, totalWords, violations };
}
