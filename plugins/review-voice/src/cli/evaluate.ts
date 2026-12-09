import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openDatabase, openDatabaseReadOnly, StoreOutdatedError } from '../store/db.ts';
import type { Database } from '../store/db.ts';
import {
  belowFloorRuns,
  byFamily,
  computeMetrics,
  DEFAULT_WINDOW_DAYS,
  describeBelowFloor,
  describeByFamily,
  evaluationReport,
  formatMetricValue,
  metricMark,
  metricTarget,
  windowStart,
} from '../evaluate/metrics.ts';
import { compareBaseline, formatBaselineText, lensReader } from '../evaluate/baseline.ts';
import { checkOutcomes } from '../store/outcomes.ts';
import { htmlDocument, renderEvaluationHtml } from '../evaluate/report.ts';
import { readRecallResults, recallMetrics, type RecallResults } from '../evaluate/recall-results.ts';
import {
  calibrationReport,
  CalibrationInputError,
  formatCalibrationText,
  labellingSheet,
  loadStoredRuns,
  parseLabels,
  parseThresholds,
  sampleCandidates,
  type LabelEntry,
} from '../evaluate/calibration.ts';
import { formatStabilityText, runStability, type StabilityVerifier } from '../evaluate/stability.ts';
import { parsePrecisionRecord, precisionGate, precisionRecord, weeklyDigest, type PrecisionRecord } from '../evaluate/digest.ts';
import { readAgentTools, runAgent } from '../agents/runner.ts';
import { SCHEMAS, verifierPrompt } from '../review/prompts.ts';
import { DEFAULT_THRESHOLDS, type Thresholds } from '../scoring/score.ts';
import { DEFAULT_STABILITY_MAX_CALLS } from '../policy/load.ts';
import { flag, githubClient, repositoryConfig, resolveOutPath } from './shared.ts';
import { terminalSafe, terminalSafeDeep } from '../terminal.ts';
import { GIT_CHECK_TIMEOUT_MS, boundedGit } from '../git-exec.ts';

/** The first token `argv` holds that is none of the named flags or a flag's value, or null. */
function unknownArg(argv: string[], valueFlags: readonly string[], booleanFlags: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (valueFlags.includes(token)) {
      index += 1;
      continue;
    }
    if (booleanFlags.includes(token)) continue;
    return token;
  }
  return null;
}

function requiredFlag(argv: string[], name: string, what: string): string | null {
  const value = flag(argv, name);
  if (value !== null) return value;
  console.error(argv.includes(name) ? `${name} needs ${what}.` : `${name} <${what}> is required.`);
  return null;
}

/** The store for a read-only subcommand: null when there is none, undefined after printing why it cannot be read. */
function readStore(): Database | null | undefined {
  try {
    return openDatabaseReadOnly();
  } catch (error) {
    if (!(error instanceof StoreOutdatedError)) throw error;
    console.error(error.message);
    return undefined;
  }
}

/**
 * The real verifier: the evidence-verifier agent over one candidate, run in the
 * current directory (a checkout of the head the candidate was found at). Every
 * call is a fresh agent run; nothing is read from or written to a cache.
 */
const modelVerifier: StabilityVerifier = async (candidate) => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-stability-'));
  try {
    const hint = candidate.candidate ?? {
      candidate_id: candidate.candidateId,
      path: candidate.path,
      line: candidate.line,
      category: candidate.category,
      claim: candidate.claim,
      severity: candidate.severity,
    };
    writeFileSync(join(dir, 'checked.json'), JSON.stringify({ kept: [hint] }), 'utf8');
    const name = 'evidence-verifier';
    const spec = { name, model: 'sonnet', tools: readAgentTools(name), schema: SCHEMAS.verification };
    const prompt = verifierPrompt({ dir, intent: false, followUps: false, reproductionRunners: null });
    const result = await runAgent(spec, prompt, process.cwd(), [dir]);
    const entries = (result.output as { verifications?: unknown } | null)?.verifications;
    // Exactly this candidate's entry; another id's verdict is a failed call, never a stand-in.
    const entry = (Array.isArray(entries) ? entries : []).find(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && (item['candidate_id'] ?? item['candidateId']) === candidate.candidateId,
    );
    const confidence = entry?.['technical_confidence'] ?? entry?.['technicalConfidence'];
    if (!result.ok || typeof entry?.['verified'] !== 'boolean' || typeof confidence !== 'number') return null;
    return { technicalConfidence: confidence, verified: entry['verified'] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function gitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...boundedGit(GIT_CHECK_TIMEOUT_MS) }).trim();
  } catch {
    return null;
  }
}

/** `evaluate calibration --labels <file> --stability <k> [--confirm]` (#484): see `runStability`. */
export async function stabilityCommand(
  argv: string[],
  labels: LabelEntry[],
  thresholds: Thresholds | null,
  repository: string | null,
  deps: { verify: StabilityVerifier; headOf?: () => string | null; config?: ReturnType<typeof repositoryConfig> },
): Promise<number> {
  const wanted = flag(argv, '--stability');
  if (wanted === null || !/^\d+$/.test(wanted) || Number(wanted) < 2 || !Number.isSafeInteger(Number(wanted))) {
    console.error('--stability needs a whole number of runs, 2 or more, such as 5.');
    return 2;
  }
  const k = Number(wanted);
  // A blank sheet row passes parseLabels twice; two rows for one candidate would be verified twice.
  const seen = new Set<string>();
  for (const entry of labels) {
    const key = `${entry.run}\0${entry.candidate_id}`;
    if (seen.has(key)) {
      console.error(`evaluate calibration --stability: candidate_id ${entry.candidate_id} of run ${entry.run} is listed more than once in the labels.`);
      return 2;
    }
    seen.add(key);
  }
  const db = readStore();
  if (db === undefined) return 2;
  let candidates;
  const unmatched: { run: string; candidate_id: string; reason: string }[] = [];
  try {
    const stored = new Map(
      loadStoredRuns(db, { repository })
        .flatMap((run) => run.candidates)
        .map((candidate) => [`${candidate.run}\0${candidate.candidateId}`, candidate]),
    );
    // The labelled set is the fixed set; a blank sheet row names a candidate just the same.
    candidates = labels.flatMap((entry) => {
      const found = stored.get(`${entry.run}\0${entry.candidate_id}`);
      if (found === undefined) unmatched.push({ run: entry.run, candidate_id: entry.candidate_id, reason: 'not in the store' });
      return found === undefined ? [] : [found];
    });
  } finally {
    db?.close();
  }
  const config = deps.config === undefined ? repositoryConfig() : deps.config;
  const cap = config?.evaluate.stabilityMaxCalls ?? DEFAULT_STABILITY_MAX_CALLS;
  const expected = k * candidates.length;
  console.error(`Stability: ${k} runs x ${candidates.length} candidates = ${expected} model calls (cap ${cap} without --confirm).`);
  if (expected > cap && !argv.includes('--confirm')) {
    console.error(`Refusing: ${expected} calls is above evaluate.stability_max_calls (${cap}). Pass --confirm to run them.`);
    return 2;
  }
  for (const entry of unmatched) console.error(`Unmatched label ${entry.run} ${entry.candidate_id}: ${entry.reason}; it is not verified.`);
  // The verifier reads files from the working directory, so every call must see one head.
  const heads = new Set(candidates.map((candidate) => `${candidate.repository ?? ''}\0${candidate.headRef ?? ''}`));
  const wantedHead = candidates[0]?.headRef ?? null;
  if (candidates.length > 0 && (heads.size !== 1 || wantedHead === null)) {
    console.error(
      'Refusing: the candidates do not share one repository and recorded head, so one checkout cannot serve them all. ' +
        'Narrow the labels (or use --repository) to the candidates of one head.',
    );
    return 2;
  }
  // An empty or short ref would prefix-match any checkout.
  if (wantedHead !== null && !/^[0-9a-f]{7,64}$/i.test(wantedHead)) {
    console.error(`Refusing: the recorded head ${JSON.stringify(wantedHead)} is not a commit sha of at least 7 hex characters, so no checkout can be matched to it.`);
    return 2;
  }
  const checkedOut = (deps.headOf ?? gitHead)();
  if (wantedHead !== null && (checkedOut === null || !checkedOut.startsWith(wantedHead))) {
    console.error(
      `Refusing: the working directory is at ${checkedOut ?? 'no git head'}, but the candidates were found at ${wantedHead}. ` +
        `Check out ${wantedHead} and run again.`,
    );
    return 2;
  }
  const report = terminalSafeDeep({
    ...(await runStability(candidates, {
      k,
      verify: deps.verify,
      current: { ...DEFAULT_THRESHOLDS, ...config?.thresholds },
      proposed: thresholds,
    })),
    unmatched,
  });
  if (argv.includes('--text')) process.stdout.write(terminalSafe(formatStabilityText(report)));
  else console.log(JSON.stringify(report, null, 2));
  return 0;
}

/** `review-voice evaluate calibration --labels <file> [--thresholds <file>] [--repository <o/r>] [--text] [--stability <k> [--confirm]]` (#481, #484). */
function calibrationCommand(argv: string[]): number | Promise<number> {
  const unknown = unknownArg(argv, ['--labels', '--thresholds', '--repository', '--stability'], ['--text', '--json', '--confirm']);
  if (unknown !== null) {
    console.error(`evaluate calibration: unknown argument ${unknown}.`);
    return 2;
  }
  if (argv.includes('--text') && argv.includes('--json')) {
    console.error('--text and --json are exclusive.');
    return 2;
  }
  if (argv.includes('--confirm') && !argv.includes('--stability')) {
    console.error('--confirm needs --stability.');
    return 2;
  }
  const labelsFile = requiredFlag(argv, '--labels', 'file');
  if (labelsFile === null) return 2;
  const repository = flag(argv, '--repository');
  if (argv.includes('--repository') && repository === null) {
    console.error('--repository needs owner/repo.');
    return 2;
  }
  // Read before the store is opened, as --recall is: a bad file is a bad
  // invocation and should not touch the data directory on the way out.
  let labels: LabelEntry[];
  try {
    labels = parseLabels(readFileSync(labelsFile, 'utf8'));
  } catch (error) {
    console.error(
      error instanceof CalibrationInputError
        ? error.message
        : `Cannot read labels file ${labelsFile}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }
  let thresholds: Thresholds | null = null;
  if (argv.includes('--thresholds')) {
    const file = flag(argv, '--thresholds');
    if (file === null) {
      console.error('--thresholds needs a YAML or JSON file.');
      return 2;
    }
    try {
      thresholds = parseThresholds(readFileSync(file, 'utf8'), file);
    } catch (error) {
      console.error(
        error instanceof CalibrationInputError
          ? error.message
          : `Cannot read thresholds file ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 2;
    }
  }
  if (argv.includes('--stability')) return stabilityCommand(argv, labels, thresholds, repository, { verify: modelVerifier });
  const db = readStore();
  if (db === undefined) return 2;
  try {
    const report = terminalSafeDeep(calibrationReport(db, labels, { repository, thresholds }));
    if (argv.includes('--text')) process.stdout.write(terminalSafe(formatCalibrationText(report)));
    else console.log(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    db?.close();
  }
}

/** The ISO cutoff a `label-sample --since` names: a date, a date-time, or `Nd` as `evaluate` spells it. */
function sampleSince(value: string): string | null {
  const days = /^(\d{1,5})d$/.exec(value);
  if (days !== null) return new Date(Date.now() - Number(days[1]) * 86_400_000).toISOString();
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** `review-voice evaluate label-sample --out <file> --n <k> --seed <s> [--repository <o/r>] [--since <date>]` (#481). */
function labelSampleCommand(argv: string[]): number {
  const unknown = unknownArg(argv, ['--out', '--n', '--seed', '--repository', '--since'], []);
  if (unknown !== null) {
    console.error(`evaluate label-sample: unknown argument ${unknown}.`);
    return 2;
  }
  const out = requiredFlag(argv, '--out', 'file');
  const count = requiredFlag(argv, '--n', 'k');
  const seed = requiredFlag(argv, '--seed', 's');
  if (out === null || count === null || seed === null) return 2;
  if (!/^\d+$/.test(count) || Number(count) < 1 || !Number.isSafeInteger(Number(count))) {
    console.error('--n needs a positive whole number, such as 40.');
    return 2;
  }
  const repository = flag(argv, '--repository');
  if (argv.includes('--repository') && repository === null) {
    console.error('--repository needs owner/repo.');
    return 2;
  }
  let since: string | null = null;
  if (argv.includes('--since')) {
    const wanted = flag(argv, '--since');
    since = wanted === null ? null : sampleSince(wanted);
    if (since === null) {
      console.error('--since takes a date such as 2026-01-31, a date-time, or Nd such as 90d.');
      return 2;
    }
  }
  const db = readStore();
  if (db === undefined) return 2;
  try {
    const runs = loadStoredRuns(db, { repository, since });
    const pool = runs.flatMap((run) => run.candidates);
    const sample = sampleCandidates(pool, { n: Number(count), seed });
    const sheet = terminalSafeDeep(labellingSheet(sample.selected));
    try {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, `${JSON.stringify(sheet, null, 2)}\n`, 'utf8');
    } catch (error) {
      console.error(`Cannot write ${out}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
    console.log(
      JSON.stringify(
        terminalSafeDeep({
          out,
          requested: Number(count),
          sampled: sample.selected.length,
          seed,
          strata: sample.strata,
          unstratified: sample.unstratified,
        }),
        null,
        2,
      ),
    );
    return 0;
  } finally {
    db?.close();
  }
}

/**
 * `review-voice evaluate --gate-against <previous.json> [--current <file>]` (#599): compares
 * owner_accepted_precision with the previous release's record and prints the current record on
 * stdout, so it can be committed as the next release's previous result. A missing previous file
 * leaves the gate inert. With --current the store is never opened, which is how CI runs it.
 */
function gateCommand(argv: string[]): number {
  const unknown = unknownArg(argv, ['--gate-against', '--current'], []);
  if (unknown !== null) {
    console.error(`evaluate --gate-against: unknown argument ${unknown}.`);
    return 2;
  }
  const previousFile = requiredFlag(argv, '--gate-against', 'previous record file');
  if (previousFile === null) return 2;
  const currentFile = flag(argv, '--current');
  if (argv.includes('--current') && currentFile === null) {
    console.error('--current needs a record file.');
    return 2;
  }
  let previous: PrecisionRecord | null = null;
  let current: PrecisionRecord;
  try {
    if (existsSync(previousFile)) previous = parsePrecisionRecord(readFileSync(previousFile, 'utf8'), previousFile);
    if (currentFile !== null) current = parsePrecisionRecord(readFileSync(currentFile, 'utf8'), currentFile);
    else {
      const db = openDatabase();
      try {
        current = precisionRecord(db);
      } finally {
        db.close();
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const verdict = precisionGate(previous, current);
  console.error(verdict.message);
  console.log(JSON.stringify(current, null, 2));
  return verdict.pass ? 0 : 1;
}

/**
 * `evaluate --baseline <login> [--unposted] [--since <Nd>] [--json]` (#598):
 * the posted reviews of the window, and with `--unposted` the recorded ones
 * that were never posted, against another bot's inline comments at the same
 * heads, read from GitHub as `outcomes` reads them and never stored or posted.
 */
async function baselineCommand(login: string, windowDays: number, json: boolean, unposted: boolean): Promise<number> {
  const config = repositoryConfig();
  const allowlist = config?.allowlist ?? [];
  const db = openDatabase();
  try {
    const result = await checkOutcomes({
      db,
      client: githubClient(allowlist),
      allowlist,
      since: windowStart(windowDays),
      ownerReviewer: config?.ownerReviewer ?? null,
      reviewers: config?.reviewers ?? [],
      baseline: login,
      unposted,
      store: false,
    });
    for (const warning of result.warnings) console.error(warning);
    for (const skipped of result.skipped) console.error(`${skipped.repository}#${skipped.pullNumber}: skipped, ${skipped.reason}`);
    const comparison = compareBaseline({ ...result, baseline: login, windowDays, lensOf: lensReader(db) });
    if (json) console.log(JSON.stringify(comparison, null, 2));
    else for (const line of formatBaselineText(comparison)) console.log(line);
    return 0;
  } finally {
    db.close();
  }
}

export function evaluateCommand(argv: string[]): number | Promise<number> {
  if (argv[0] === 'calibration') return calibrationCommand(argv.slice(1));
  if (argv[0] === 'label-sample') return labelSampleCommand(argv.slice(1));
  if (argv[0] !== undefined && !argv[0].startsWith('--')) {
    console.error(`evaluate: unknown subcommand ${argv[0]}; use calibration or label-sample, or no subcommand for the metrics.`);
    return 2;
  }
  if (argv.includes('--gate-against')) return gateCommand(argv);
  // Read before the store is opened: a bad file is a bad invocation, and
  // should not touch the data directory on the way out.
  let recall: RecallResults | null = null;
  if (argv.includes('--recall')) {
    const file = flag(argv, '--recall');
    if (file === null) {
      console.error('--recall needs a results file written by `review-voice recall`.');
      return 2;
    }
    try {
      recall = readRecallResults(file);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  // The window for the `_recent` posted rates. Checked before the store is
  // opened for the same reason as --recall.
  let windowDays = DEFAULT_WINDOW_DAYS;
  if (argv.includes('--since')) {
    const wanted = flag(argv, '--since');
    const match = wanted === null ? null : /^(\d{1,5})d$/.exec(wanted);
    if (match === null) {
      console.error('--since takes a whole number of days, such as 30d.');
      return 2;
    }
    windowDays = Number(match[1]);
  }
  if (argv.includes('--digest')) {
    const unknown = unknownArg(argv, ['--since'], ['--digest']);
    if (unknown !== null) {
      console.error(`evaluate --digest: unknown argument ${unknown}.`);
      return 2;
    }
    const db = openDatabase();
    try {
      // A weekly digest by default; --since widens or narrows it.
      process.stdout.write(terminalSafe(weeklyDigest(db, { days: argv.includes('--since') ? windowDays : 7 })));
      return 0;
    } finally {
      db.close();
    }
  }
  const json = argv.includes('--json');
  const html = argv.includes('--html');
  const out = flag(argv, '--out');
  if (json && html) {
    console.error('--json and --html are exclusive.');
    return 2;
  }
  if (argv.includes('--out') && !html) {
    console.error('--out needs --html.');
    return 2;
  }
  if (argv.includes('--out') && out === null) {
    console.error('--out needs a path.');
    return 2;
  }
  if (argv.includes('--baseline')) {
    const login = flag(argv, '--baseline');
    if (login === null || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login)) {
      console.error('--baseline needs the other reviewer\'s GitHub login, such as coderabbitai[bot].');
      return 2;
    }
    if (html || recall !== null) {
      console.error('--baseline prints its own table, as text or with --json; it takes neither --html nor --recall.');
      return 2;
    }
    return baselineCommand(login, windowDays, json, argv.includes('--unposted'));
  }
  if (argv.includes('--unposted')) {
    console.error('--unposted needs --baseline <login>.');
    return 2;
  }
  // With no model or effort floor configured the report is what it always was (docs/adr/0043).
  const floor = repositoryConfig()?.floor;
  const db = openDatabase();
  try {
    const metrics = [...computeMetrics(db, { windowDays }), ...recallMetrics(recall)];
    const belowFloor = floor === undefined || (Object.keys(floor.models).length === 0 && floor.effort === null) ? null : belowFloorRuns(db, floor);
    if (json || html) {
      // A rule id holds the category the analyst gave, which nothing checks against a list.
      const report = terminalSafeDeep({ ...evaluationReport(db, metrics, { windowDays }), ...(belowFloor === null ? {} : { below_floor: belowFloor }) });
      if (json) {
        console.log(JSON.stringify(report, null, 2));
        return 0;
      }
      const fragment = renderEvaluationHtml(report);
      if (out === null) {
        process.stdout.write(fragment);
        return 0;
      }
      try {
        writeFileSync(resolveOutPath(out, 'evaluation.html'), htmlDocument(fragment, 'Review Voice evaluation'), 'utf8');
      } catch (error) {
        console.error(`Cannot write ${out}: expected a file path or a directory; ${error instanceof Error ? error.message : String(error)}`);
        return 2;
      }
      return 0;
    }
    for (const metric of metrics) {
      const mark = metricMark(metric);
      // The dash is three characters wide, not four, so a padStart(4) would
      // change every unscored line; the column is what it has always been.
      const column = mark === '-' ? '  -' : mark === 'ok' ? '  ok' : mark;
      console.log(`${column}  ${metric.name.padEnd(32)} ${formatMetricValue(metric).padStart(8)}  ${metricTarget(metric)}`);
      console.log(`      ${metric.basis}`);
    }
    for (const line of describeByFamily(byFamily(db))) console.log(line);
    if (belowFloor !== null) for (const line of describeBelowFloor(belowFloor)) console.log(terminalSafe(line));
    // A metric below target is information, not a command failure.
    return 0;
  } finally {
    db.close();
  }
}
