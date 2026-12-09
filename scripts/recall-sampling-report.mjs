#!/usr/bin/env node
/**
 * The weekly recall workflow's with/without-sampling report (#597, docs/adr/0047):
 * two `review-voice recall` results files, one unsampled and one from a pass with
 * `--samples <k>`, as one markdown table with the positives each pass alone hit.
 * Reads only the two files; prints to stdout; exit 2 on a file it cannot read.
 *
 *   node scripts/recall-sampling-report.mjs recall.json recall-sampled.json
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const FIGURES = [
  ['keyBugRecall', 'Key-bug recall'],
  ['causalLineHit', 'Causal-line hit'],
  ['cleanSilence', 'Clean silence'],
];

/** The results file, or the reason it is not one. */
function read(path) {
  let document;
  try {
    document = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return `${path}: ${error.code === 'ENOENT' ? 'no such file' : error.message}`;
  }
  if (typeof document !== 'object' || document === null || !Array.isArray(document.fixtures) || typeof document.summary !== 'object' || document.summary === null) {
    return `${path}: not a results file recall writes`;
  }
  return document;
}

const figure = (value) => (typeof value === 'number' ? value.toFixed(2) : 'no data');
/** One run's hit, or with --runs above 1 a hit in any run. */
const hit = (fixture) => fixture.hit === true || (typeof fixture.hits === 'number' && fixture.hits > 0);
const hits = (results) => new Set(results.fixtures.filter((fixture) => fixture.class === 'positive' && hit(fixture)).map((fixture) => fixture.name));

/** The report, as markdown lines. */
export function samplingReport(without, sampled) {
  const k = typeof sampled.samples === 'number' ? sampled.samples : 'k';
  const lines = [
    `| Figure | Without sampling | With sampling (samples ${k}) |`,
    '|---|---|---|',
    ...FIGURES.map(([key, label]) => `| ${label} | ${figure(without.summary[key])} | ${figure(sampled.summary[key])} |`),
    `| Completed positives | ${without.summary.completedPositives ?? 'no data'} | ${sampled.summary.completedPositives ?? 'no data'} |`,
    `| Failed runs | ${without.summary.failedRuns ?? 0} | ${sampled.summary.failedRuns ?? 0} |`,
    '',
  ];
  const before = hits(without);
  const after = hits(sampled);
  const only = (a, b) => [...a].filter((name) => !b.has(name)).sort();
  const gained = only(after, before);
  const lost = only(before, after);
  lines.push(`Hit only with sampling: ${gained.length === 0 ? 'none' : gained.join(', ')}`);
  lines.push(`Hit only without sampling: ${lost.length === 0 ? 'none' : lost.join(', ')}`);
  lines.push('');
  lines.push(
    `Sampling runs only where a review is thorough (mode ${without.mode}${without.mode === sampled.mode ? '' : ` and ${sampled.mode}`}), so a fixture reviewed in another mode is the same review twice, and the difference between two passes includes run-to-run variance.`,
  );
  return lines;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [withoutPath, sampledPath] = process.argv.slice(2);
  if (withoutPath === undefined || sampledPath === undefined) {
    console.error('Usage: node scripts/recall-sampling-report.mjs <recall.json> <recall-sampled.json>');
    process.exit(2);
  }
  const without = read(withoutPath);
  const sampled = read(sampledPath);
  for (const result of [without, sampled]) {
    if (typeof result === 'string') {
      console.error(`Cannot read the recall results ${result}`);
      process.exit(2);
    }
  }
  console.log(samplingReport(without, sampled).join('\n'));
}
