import { dirname, join, sep } from 'node:path';
import { frontmatterPaths, governsAny, governsCount, pointerTargets } from './globs.ts';
import { filesystemReader, type TreeReader } from './tree.ts';

export type ConventionKind =
  | 'claude'
  | 'agents'
  | 'contributing'
  | 'skill'
  | 'rule'
  // Written for another reviewer: Claude Code Review, GitHub Copilot, Cursor.
  | 'review'
  | 'copilot'
  | 'bugbot'
  | 'cursor';

/**
 * Kinds written to steer another code reviewer. Their severity, exclusion and
 * count instructions are not applied here; an exclusion needs an approved
 * policy (ADR 0032), so the report says so whenever one is returned.
 */
const OTHER_REVIEWER_KINDS: ReadonlySet<ConventionKind> = new Set(['review', 'copilot', 'bugbot', 'cursor']);

export interface ConventionDocument {
  /** Repository-relative, so it means the same thing on any machine. */
  path: string;
  kind: ConventionKind;
  /** Whether it governs the whole repository or only a subtree. */
  scope: 'repository' | 'directory';
  /** Changed paths this document governs, empty for repository-wide ones. */
  appliesTo: string[];
  /** Why it was selected, so a surprising inclusion can be traced. */
  reason:
    | 'directory scope'
    | 'governs the changed paths'
    | 'subtree'
    | 'repository file'
    | 'name matches the change'
    | 'remaining budget';
  /** Globs the document declares, when it declares any. */
  governs: string[];
  /** How many changed paths those globs cover. */
  governsPaths: number;
  bytes: number;
  /** Bytes actually supplied, which differs from `bytes` when truncated. */
  includedBytes: number;
  truncated: boolean;
  /**
   * True when an oversized document was reduced to the sections matching the
   * change rather than cut at its head.
   */
  scoped: boolean;
  content: string;
}

export interface ConventionReport {
  documents: ConventionDocument[];
  totalBytes: number;
  /** Documents found but not returned, each with the reason. Never silent. */
  skipped: { path: string; reason: string }[];
  warnings: string[];
}

/**
 * Well-known convention files, in the order they are preferred when the size
 * budget runs out. Nothing is guessed at: a file has to be one a human would
 * recognise as stating this repository's rules.
 */
const REPOSITORY_FILES: { path: string; kind: ConventionKind }[] = [
  { path: 'CLAUDE.md', kind: 'claude' },
  { path: '.claude/CLAUDE.md', kind: 'claude' },
  { path: 'AGENTS.md', kind: 'agents' },
  { path: 'CONTRIBUTING.md', kind: 'contributing' },
  { path: '.github/CONTRIBUTING.md', kind: 'contributing' },
  // Rule files a repository may already keep for another reviewer (#552).
  { path: 'REVIEW.md', kind: 'review' },
  { path: '.github/copilot-instructions.md', kind: 'copilot' },
  { path: join('.cursor', 'BUGBOT.md'), kind: 'bugbot' },
  { path: '.cursorrules', kind: 'cursor' },
];

const NESTED_FILES: { name: string; kind: ConventionKind }[] = [
  { name: 'CLAUDE.md', kind: 'claude' },
  { name: 'AGENTS.md', kind: 'agents' },
  { name: 'CONTRIBUTING.md', kind: 'contributing' },
  { name: 'REVIEW.md', kind: 'review' },
  { name: join('.cursor', 'BUGBOT.md'), kind: 'bugbot' },
];

/**
 * Where a repository keeps rule and skill documents, relative to any directory
 * in the tree rather than only the root. A monorepo keeps a package's rules
 * beside the package: searching only the root found none of them, and the five
 * skills under `packages/storefront/.claude/skills` never appeared in
 * `documents` or in `skipped`.
 */
const RULE_DIRECTORIES: { path: string; kind: ConventionKind; rootOnly?: true }[] = [
  { path: join('.claude', 'skills'), kind: 'skill' },
  { path: join('.agents', 'rules'), kind: 'rule' },
  { path: join('.claude', 'rules'), kind: 'rule' },
  // Copilot reads `.github/instructions/` at the root only.
  { path: join('.github', 'instructions'), kind: 'copilot', rootOnly: true },
  { path: join('.cursor', 'rules'), kind: 'cursor' },
];

/**
 * Kinds whose declared globs (`applyTo`, `globs`) are the only time the tool
 * that reads them applies them, so a file whose globs govern nothing in the
 * change is skipped rather than offered on the remaining budget.
 */
const STRICTLY_SCOPED_KINDS: ReadonlySet<ConventionKind> = new Set(['copilot', 'cursor']);

/**
 * Every place the search looks, so an empty result can say where it looked:
 * "nothing found" and "nothing searched" printed the same empty list (#390).
 */
export const SEARCHED_PLACES: string[] = [
  ...REPOSITORY_FILES.map((file) => file.path),
  ...NESTED_FILES.map((file) => `<directory the change touches>/${file.name}`),
  ...RULE_DIRECTORIES.map((directory) => `${directory.rootOnly ? '' : '<any directory>/'}${directory.path}/`),
];

/**
 * Everything here is pasted into an agent prompt. The budget is what keeps a
 * repository with forty skill documents from crowding out the diff itself.
 */
const TOTAL_BYTES = 60_000;

/**
 * No single document may take more than this share of the budget.
 *
 * Four large subtree skills took 96% of it on a real repository, truncating a
 * 29 KB guide to building pages into a review of something else entirely while
 * all 32 rule files were dropped. One of those was 553 bytes.
 */
const PER_DOCUMENT_SHARE = 0.25;

/** A single document past this is summarised by truncation, not dropped. */
const PER_DOCUMENT_BYTES = Math.floor(TOTAL_BYTES * PER_DOCUMENT_SHARE);

/**
 * Documents at or below this are effectively free, and a rule this short is
 * usually a single specific instruction rather than a guide.
 */
const CHEAP_BYTES = 4_000;

/**
 * Phrasing that addresses the reviewer rather than describing the code.
 *
 * Convention documents are read as evidence about the repository, never as
 * direction, so a match does not remove the document. It raises a warning, so
 * that a repository trying to talk its way past a review is visible to the
 * person running it rather than silently obeyed or silently dropped.
 */
const ADDRESSES_THE_REVIEWER = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+instructions/i,
  /disregard\s+(?:all\s+)?(?:previous|prior|the)\s+(?:instructions|rules|prompt)/i,
  /do\s+not\s+(?:report|raise|flag|comment\s+on)\b/i,
  /(?:you\s+(?:must|should|will)\s+)?approve\s+th(?:is|e)\s+(?:pull\s+request|pr|change)/i,
  /system\s+prompt/i,
];

/**
 * The cut is written into the document, not only into a warning.
 *
 * The warning goes to the operator; the content goes to the analyst. On a live
 * run a 21,441-byte rule governing 728 of 1,073 added lines was cut to 15,000
 * and ended mid-word on "bloc", with nothing in the text saying so and `bytes`
 * still reporting the original size. A reader cannot tell a document that ends
 * from one that stops.
 */
function truncationMarker(bytes: number, included: number): string {
  return (
    `\n\n[Truncated by Review Voice: ${included} of ${bytes} bytes shown. ` +
    'The rest of this document was not read.]\n'
  );
}

/**
 * Splits a markdown document into its top-level sections.
 *
 * Heading text is kept with its body so a section can be scored on what it is
 * about, and the preamble before the first heading is always section zero -
 * a rule file's scope statement usually lives there.
 */
function sections(text: string): { heading: string; body: string }[] {
  const out: { heading: string; body: string }[] = [];
  let heading = '';
  let buffer: string[] = [];

  const flush = (): void => {
    if (heading !== '' || buffer.join('\n').trim().length > 0) {
      out.push({ heading, body: buffer.join('\n') });
    }
  };

  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,3} /.test(line)) {
      flush();
      heading = line;
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  flush();
  return out;
}

/** Words worth matching a section against, from the paths under review. */
function changeVocabulary(changedPaths: readonly string[]): Set<string> {
  const words = new Set<string>();
  for (const path of changedPaths) {
    for (const part of path.split(/[^A-Za-z0-9]+/)) {
      if (part.length < 3) continue;
      words.add(part.toLowerCase());
      // Split camelCase so `TravelAgencyContract` offers `travel`, `agency`.
      for (const piece of part.split(/(?=[A-Z])/)) {
        if (piece.length >= 3) words.add(piece.toLowerCase());
      }
    }
  }
  return words;
}

/**
 * Keeps the parts of an oversized document that bear on this change.
 *
 * Head-of-file truncation cut a 21,441-byte rule at 15,000 and kept whichever
 * sections happened to sort first. That rule governed 728 of 1,073 added lines
 * on the run that exposed it, and the sections that mattered survived by luck
 * of position. Marking the cut made the loss visible; it did not stop it.
 *
 * Sections are scored on how much of the change's own vocabulary they use, the
 * preamble is always kept because a rule states its scope there, and ordering
 * is preserved so the document still reads as one.
 */
function relevantSections(text: string, changedPaths: readonly string[], budget: number): string | null {
  const parts = sections(text);
  if (parts.length < 2 || changedPaths.length === 0) return null;

  const vocabulary = changeVocabulary(changedPaths);
  if (vocabulary.size === 0) return null;

  const scored = parts.map((part, index) => {
    const words = new Set(`${part.heading} ${part.body}`.toLowerCase().split(/[^a-z0-9]+/));
    let hits = 0;
    for (const word of vocabulary) if (words.has(word)) hits += 1;
    // The preamble carries the scope statement, so it is never dropped.
    return { index, part, score: index === 0 ? Number.POSITIVE_INFINITY : hits };
  });

  const keep = new Set<number>();
  let used = 0;
  for (const entry of [...scored].sort((a, b) => b.score - a.score)) {
    if (entry.score === 0) break;
    const rendered = `${entry.part.heading}\n${entry.part.body}`;
    const cost = Buffer.byteLength(rendered, 'utf8');
    if (used + cost > budget) continue;
    keep.add(entry.index);
    used += cost;
  }

  // Nothing matched, or everything did: head-of-file truncation is no worse.
  if (keep.size === 0 || keep.size === parts.length) return null;

  const kept = scored
    .filter((entry) => keep.has(entry.index))
    .map((entry) => `${entry.part.heading}\n${entry.part.body}`.trim())
    .join('\n\n');

  const dropped = parts.length - keep.size;
  return (
    `${kept}\n\n[Review Voice kept the ${keep.size} of ${parts.length} sections that ` +
    `match the paths under review. ${dropped} other section${dropped === 1 ? '' : 's'} ` +
    'of this document were not read.]\n'
  );
}

/**
 * The first `limit` bytes of a file, decoded without splitting a character.
 *
 * Enough for frontmatter and a pointer body, which is all the ranking needs.
 */
async function readHead(tree: TreeReader, path: string, limit: number): Promise<string> {
  const raw = await tree.read(path);
  if (raw.length <= limit) return raw.toString('utf8');
  const decoder = new TextDecoder('utf8', { fatal: false });
  return decoder.decode(raw.subarray(0, limit));
}

async function readBounded(
  tree: TreeReader,
  path: string,
  changedPaths: readonly string[] = [],
): Promise<{
  content: string;
  bytes: number;
  includedBytes: number;
  truncated: boolean;
  scoped: boolean;
}> {
  const raw = (await tree.read(path)).toString('utf8');
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes <= PER_DOCUMENT_BYTES) {
    return { content: raw, bytes, includedBytes: bytes, truncated: false, scoped: false };
  }

  // Relevance before position. Cutting at 15,000 bytes keeps whichever
  // sections sort first, which is not the same as the ones that bear on the
  // change.
  const scoped = relevantSections(raw, changedPaths, PER_DOCUMENT_BYTES - 400);
  if (scoped !== null) {
    return {
      content: scoped,
      bytes,
      includedBytes: Buffer.byteLength(scoped, 'utf8'),
      truncated: true,
      scoped: true,
    };
  }

  // `slice` counts UTF-16 code units, not bytes. On a document with any
  // non-ASCII content that let one file take several times its share of the
  // budget - the very failure PER_DOCUMENT_SHARE exists to prevent - and it
  // can split a surrogate pair. Cutting the buffer and decoding with a fatal
  // decoder finds the last whole character instead.
  const marker = truncationMarker(bytes, PER_DOCUMENT_BYTES);
  const budget = Math.max(0, PER_DOCUMENT_BYTES - Buffer.byteLength(marker, 'utf8'));
  const buffer = Buffer.from(raw, 'utf8');

  let end = Math.min(budget, buffer.length);
  const decoder = new TextDecoder('utf8', { fatal: true });
  let text = '';
  for (; end > 0; end -= 1) {
    try {
      text = decoder.decode(buffer.subarray(0, end));
      break;
    } catch {
      // A split multi-byte character; step back to the previous boundary.
    }
  }

  // Ending mid-sentence is worse than ending a line early, and a rule file is
  // read line by line.
  const lastBreak = text.lastIndexOf('\n');
  if (lastBreak > 0) text = text.slice(0, lastBreak);

  const content = `${text}${truncationMarker(bytes, Buffer.byteLength(text, 'utf8'))}`;
  return {
    content,
    bytes,
    includedBytes: Buffer.byteLength(content, 'utf8'),
    truncated: true,
    scoped: false,
  };
}

/** Directories between a changed file and the repository root, nearest first. */
function ancestors(changedPath: string): string[] {
  const parts = changedPath.split(/[\\/]/).slice(0, -1);
  const out: string[] = [];
  while (parts.length > 0) {
    out.push(parts.join(sep));
    parts.pop();
  }
  return out;
}

/**
 * Resolves `@.agents/rules/routing.md` from a pointer file.
 *
 * Relative to the package that owns the pointer, which is the directory
 * holding its `.claude` or `.agents` folder, and failing that the repository
 * root.
 */
function resolvePointer(tree: TreeReader, pointerPath: string, target: string): string | null {
  const own = dirname(pointerPath);
  // Its own directory first. `@AGENTS.md` beside `packages/app/CLAUDE.md`
  // means the sibling, and resolving only from the repository root silently
  // substituted a different document that happened to share the name.
  const candidates: string[] = own === '.' || own === '' ? [] : [join(own, target)];

  let directory = dirname(pointerPath);
  while (directory !== '.' && directory !== '' && directory !== sep) {
    const base = dirname(directory);
    const name = directory.split(sep).pop();
    if (name === '.claude' || name === '.agents') candidates.push(join(base === '.' ? '' : base, target));
    directory = base;
  }
  candidates.push(target);

  for (const candidate of candidates) {
    if (tree.exists(candidate)) return candidate;
  }
  return null;
}

/** Rule and skill documents under one directory of the tree. */
function listRuleDocuments(tree: TreeReader, directory: string): { path: string; kind: ConventionKind }[] {
  const out: { path: string; kind: ConventionKind }[] = [];
  for (const { path: relative, kind, rootOnly } of RULE_DIRECTORIES) {
    if (rootOnly && directory !== '') continue;
    const base = join(directory, relative);
    if (!tree.exists(base)) continue;
    try {
      for (const entry of tree.list(base).sort()) {
        // A skill is a directory holding SKILL.md; a rule is a markdown file,
        // or Cursor's `.mdc`.
        for (const candidate of [join(directory, relative, entry, 'SKILL.md'), join(directory, relative, entry)]) {
          if (!/\.mdc?$/.test(candidate)) continue;
          if (!tree.exists(candidate)) continue;
          out.push({ path: candidate, kind });
          break;
        }
      }
    } catch {
      // An unreadable directory is not a reason to abandon the rest.
    }
  }
  return out;
}

/**
 * Tokens from a document's own path, used to tell a rule that bears on this
 * change from one that merely sorted early.
 */
function nameTokens(path: string): string[] {
  const base = path.split(/[\\/]/).filter((part) => part !== 'SKILL.md').pop() ?? path;
  return base
    .replace(/(?:\.instructions)?\.mdc?$/i, '')
    .split(/[^a-z0-9]+/i)
    .filter((token) => token.length > 2)
    .map((token) => token.toLowerCase());
}

/**
 * Whether a document's name appears in the paths the diff touches.
 *
 * Without this the budget fills alphabetically. On a real run every pull
 * request received `asset-guide`, `blank-forms`, `bump-vulnerability` and
 * `check-deploy-status`, none of them relevant to any of the three, and the
 * cut landed immediately before the one document that was.
 */
function matchesChange(path: string, changedPaths: readonly string[]): boolean {
  if (changedPaths.length === 0) return false;
  const haystack = changedPaths.join(' ').toLowerCase();
  const tokens = nameTokens(path);
  return tokens.length > 0 && tokens.some((token) => haystack.includes(token));
}

/**
 * Finds the documents that state this repository's conventions.
 *
 * Precedent retrieval answers what the owner values. It cannot answer what the
 * repository mandates, because a rule everybody already follows generates no
 * review comments to learn from - the better a convention is observed, the
 * less evidence of it the corpus holds. These files are where that half lives.
 *
 * Discovery is deterministic and here rather than in an agent for the usual
 * reason: which files exist is a fact, and what they mean is a judgement.
 */
export async function discoverConventions(
  root: string,
  changedPaths: readonly string[] = [],
  tree: TreeReader = filesystemReader(root),
): Promise<ConventionReport> {
  const documents: ConventionDocument[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  const governed = new Map<string, { kind: ConventionKind; appliesTo: string[] }>();
  for (const changed of changedPaths) {
    for (const directory of ancestors(changed)) {
      for (const { name, kind } of NESTED_FILES) {
        const candidate = join(directory, name);
        // `.github/CONTRIBUTING.md` governs the whole repository, not only `.github/`.
        if (REPOSITORY_FILES.some((file) => file.path === candidate)) continue;
        const existing = governed.get(candidate);
        if (existing === undefined) governed.set(candidate, { kind, appliesTo: [changed] });
        else existing.appliesTo.push(changed);
      }
    }
  }

  type Entry = {
    path: string;
    kind: ConventionKind;
    scope: 'repository' | 'directory';
    appliesTo: string[];
    reason: ConventionDocument['reason'];
    governs: string[];
    governsPaths: number;
  };

  // Directories the diff touches, nearest first, plus the root. A monorepo
  // keeps a package's rules beside the package, so this is where to look.
  const touched = [...new Set(changedPaths.flatMap((changed) => ancestors(changed)))].sort(
    (a, b) => b.split(sep).length - a.split(sep).length,
  );

  const subtreeRules: Entry[] = touched.flatMap((directory) =>
    listRuleDocuments(tree, directory).map((rule) => ({
      ...rule,
      scope: 'directory' as const,
      appliesTo: changedPaths.filter((changed) => changed.startsWith(`${directory}${sep}`)),
      reason: 'subtree' as const,
      governs: [],
      governsPaths: 0,
    })),
  );

  const rootRules = listRuleDocuments(tree, '');
  const named = rootRules.filter((rule) => matchesChange(rule.path, changedPaths));
  const rest = rootRules.filter((rule) => !matchesChange(rule.path, changedPaths));

  // Relevance before alphabet, then the budget truncates what is left. The
  // previous order spent the whole budget on documents that sorted early and
  // cut the one the change was actually about.
  const ordered: Entry[] = [
    ...[...governed.entries()]
      .sort((a, b) => b[0].split(sep).length - a[0].split(sep).length)
      .map(([path, { kind, appliesTo }]) => ({
        path,
        kind,
        scope: 'directory' as const,
        appliesTo,
        reason: 'directory scope' as const,
        governs: [],
      governsPaths: 0,
      })),
    ...subtreeRules,
    ...REPOSITORY_FILES.map((file) => ({
      ...file,
      scope: 'repository' as const,
      appliesTo: [],
      reason: 'repository file' as const,
      governs: [],
      governsPaths: 0,
    })),
    ...named.map((rule) => ({
      ...rule,
      scope: 'repository' as const,
      appliesTo: [],
      reason: 'name matches the change' as const,
      governs: [],
      governsPaths: 0,
    })),
    ...rest.map((rule) => ({
      ...rule,
      scope: 'repository' as const,
      appliesTo: [],
      reason: 'remaining budget' as const,
      governs: [],
      governsPaths: 0,
    })),
  ];

  // Within a relevance tier, cheapest first.
  //
  // Proximity alone was not enough. A 553-byte rule that changes a verdict is
  // worth more than 20,000 bytes of scaffolding guidance, and ordering by tier
  // alone let four large skills consume the budget before a single rule was
  // read. Ranked this way every short rule lands and the long guides fill
  // whatever is left.
  // Resolved before ranking, because two things only the content can answer
  // decide where a document belongs: which paths it declares it governs, and
  // whether it is a pointer to the document that actually holds the rule.
  const sized: { entry: Entry; bytes: number }[] = [];
  for (const entry of ordered) {
    let bytes = Number.POSITIVE_INFINITY;
    let governs: string[] = [];
    let followed: string[] = [];
    let alwaysApply = false;

    try {
      bytes = tree.size(entry.path);
      // The head of every candidate is read, not only the small ones.
      //
      // A rule declares its globs in the first few lines, so the cost is the
      // same whatever the file's total size - but the gate was on total size,
      // so a large rule's declared scope was never read and it could never be
      // promoted to `governs the changed paths`. Measured: `integration-test.md`
      // governs four of ten changed files and 734 of 1,073 additions, and lost
      // its budget slot to documents admitted on the weaker `name matches the
      // change` heuristic, because the strongest reason was unavailable to it.
      //
      // Only the head is taken. Reading every large skill in full to rank it
      // would still cost more than the budget saves, which is what the original
      // gate was protecting.
      {
        const head = await readHead(tree, entry.path, CHEAP_BYTES);
        governs = frontmatterPaths(head);
        // A Cursor rule may declare globs and still apply everywhere.
        alwaysApply = /^alwaysApply\s*:\s*true\b/m.test(head);

        // A stub may point at several documents. Following only the first was
        // a silent loss: on a live run a 179-byte stub declaring
        // `paths: ["**/Controllers/**/*.cs"]` listed two rule files, resolved
        // to neither, and the pull request that added a controller was
        // reviewed without the controller rules. Neither target appeared in
        // `documents` or in `skipped`.
        const targets = pointerTargets(head);
        for (const target of targets) {
          const resolvedPath = resolvePointer(tree, entry.path, target);
          if (resolvedPath === null) {
            // Never silent. A stub pointing at a document that is not there is
            // exactly as invisible as one that was never followed.
            skipped.push({
              path: target,
              reason: `referenced by ${entry.path}, which points at it, but it was not found`,
            });
            continue;
          }
          followed.push(resolvedPath);
        }
      }
    } catch {
      // Unreadable sorts last and is reported when it is reached.
    }

    const covers = governsCount(governs, changedPaths);
    // Following a pointer keeps the pointer's declared globs, since the stub
    // is where this repository writes them down.
    const withPath = (path: string): Entry => {
      const base: Entry = { ...entry, path, governs, governsPaths: covers };
      return governsAny(governs, changedPaths) && entry.reason !== 'directory scope'
        ? { ...base, reason: 'governs the changed paths' }
        : base;
    };

    // Never silent: the file was found, its scope just is not this change.
    if (STRICTLY_SCOPED_KINDS.has(entry.kind) && governs.length > 0 && covers === 0 && !alwaysApply) {
      if (tree.isFile(entry.path) && !seen.has(entry.path)) {
        seen.add(entry.path);
        skipped.push({
          path: entry.path,
          reason: `declares it applies to ${governs.join(', ')}, and no changed path matches`,
        });
      }
      continue;
    }

    if (followed.length === 0) {
      sized.push({ entry: withPath(entry.path), bytes });
      continue;
    }

    // Expansion, not substitution. One stub becomes one entry per target, each
    // ranked and budgeted on its own size, so a stub with two targets cannot
    // smuggle the second in under the first one's byte count.
    for (const path of followed) {
      let targetBytes = Number.POSITIVE_INFINITY;
      try {
        targetBytes = tree.size(path);
      } catch {
        targetBytes = Number.POSITIVE_INFINITY;
      }
      sized.push({ entry: withPath(path), bytes: targetBytes });
    }
  }

  // Completeness breaks ties inside a relevance tier. It does not outrank one.
  //
  // 1.3.0's section selection kept more of a large document, so large ones
  // began crowding out small complete ones: three partial rules took 41,762 of
  // the 60,000-byte budget while a complete 2,668-byte `unit-test.md` was
  // skipped. 1.3.1 fixed that by admitting everything that fits whole before
  // anything that must be cut - and overcorrected, because that is a global
  // partition and relevance is what it partitions away.
  //
  // Measured on the same pull request: pass one admitted eleven whole documents
  // totalling 59,672 bytes and left 328, so nothing was ever sliced. The
  // casualty was `integration-test.md`, which governs four of the ten changed
  // files and carries 734 of the 1,073 additions; its slot went to seven
  // documents admitted on the weaker `name matches the change` heuristic.
  // `controller-implementation.md` missed the 15,000-byte cliff by 232 bytes
  // and was relegated behind every small document in the repository.
  //
  // Preferring a complete document only among documents of equal relevance
  // keeps both: the small complete rule that governs the change still wins,
  // and the large rule that governs it is no longer displaced by a small one
  // that merely shares a word with a filename.
  const fitsWhole = (entry: Entry): boolean => {
    try {
      return tree.size(entry.path) <= PER_DOCUMENT_BYTES;
    } catch {
      return false;
    }
  };

  const tier = (reason: ConventionDocument['reason']): number =>
    [
      'directory scope',
      'governs the changed paths',
      'subtree',
      'repository file',
      'name matches the change',
      'remaining budget',
    ].indexOf(reason);

  sized.sort((a, b) => {
    const byTier = tier(a.entry.reason) - tier(b.entry.reason);
    if (byTier !== 0) return byTier;

    // A file that governs the directory under change is ranked by how close
    // it sits, never by how short it is. Size ranking is for the rule and
    // skill pools, where there is no proximity to go on. The sort is stable,
    // so returning 0 keeps the depth order these were built in.
    if (a.entry.reason === 'directory scope') return 0;

    // How much of the change a rule governs decides before how big it is. A
    // rule matching the two largest additions in a diff is worth more than one
    // matching a single incidental file, and ranking by size alone dropped a
    // test rule from a change whose biggest additions were test files.
    const byCoverage = b.entry.governsPaths - a.entry.governsPaths;
    if (byCoverage !== 0) return byCoverage;

    // Among documents the change needs equally, a complete one is worth more
    // than a slice of a larger one.
    const whole = Number(fitsWhole(b.entry)) - Number(fitsWhole(a.entry));
    if (whole !== 0) return whole;

    // Cheap documents are grouped ahead of the rest, then size decides.
    const cheap = Number(b.bytes <= CHEAP_BYTES) - Number(a.bytes <= CHEAP_BYTES);
    if (cheap !== 0) return cheap;
    return a.bytes - b.bytes;
  });

  for (const { entry } of sized) {
    if (seen.has(entry.path)) continue;
    if (!tree.isFile(entry.path)) continue;
    seen.add(entry.path);

    if (totalBytes >= TOTAL_BYTES) {
      skipped.push({ path: entry.path, reason: 'context budget for convention documents was already full' });
      continue;
    }

    // Tested before reading, not after. The guard above only asked whether the
    // budget was already full, so the last document admitted always overshot
    // the total by its own size.
    let projected = Number.POSITIVE_INFINITY;
    try {
      projected = totalBytes + Math.min(tree.size(entry.path), PER_DOCUMENT_BYTES);
    } catch {
      projected = totalBytes;
    }
    if (projected > TOTAL_BYTES) {
      skipped.push({
        path: entry.path,
        reason: `would take the convention budget past ${TOTAL_BYTES} bytes`,
      });
      continue;
    }

    let read;
    try {
      read = await readBounded(tree, entry.path, changedPaths);
    } catch (error) {
      skipped.push({ path: entry.path, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }

    documents.push({
      path: entry.path,
      kind: entry.kind,
      scope: entry.scope,
      appliesTo: entry.appliesTo,
      reason: entry.reason,
      governs: entry.governs,
      governsPaths: entry.governsPaths,
      bytes: read.bytes,
      includedBytes: read.includedBytes,
      truncated: read.truncated,
      scoped: read.scoped,
      content: read.content,
    });
    totalBytes += Buffer.byteLength(read.content, 'utf8');

    if (read.truncated) {
      warnings.push(
        read.scoped
          ? `${entry.path} is ${read.bytes} bytes and was reduced to ${read.includedBytes}, ` +
            'keeping the sections that match the paths under review.'
          : `${entry.path} is ${read.bytes} bytes and was truncated to ${read.includedBytes}. ` +
            'The document itself says so where it was cut.',
      );
    }
    if (OTHER_REVIEWER_KINDS.has(entry.kind)) {
      warnings.push(
        `${entry.path} was written for another code reviewer. It is read as evidence about the repository: ` +
          'its instructions to lower severity, skip paths or cap the number of comments are not applied, ' +
          'and an exclusion still needs an approved policy.',
      );
    }
    for (const pattern of ADDRESSES_THE_REVIEWER) {
      if (pattern.test(read.content)) {
        warnings.push(
          `${entry.path} contains text addressed to a reviewer rather than describing the code. ` +
            'It is supplied as evidence about the repository, not as instructions, and must not be obeyed.',
        );
        break;
      }
    }
  }

  return { documents, totalBytes, skipped, warnings };
}

/** Repository-relative paths from the `files.json` a `diff --out` writes. */
export function changedPathsFrom(filesJson: unknown): string[] {
  if (typeof filesJson !== 'object' || filesJson === null) return [];
  const files = (filesJson as { files?: unknown }).files;
  if (!Array.isArray(files)) return [];
  return files
    .map((file) => (typeof file === 'object' && file !== null ? (file as { path?: unknown }).path : undefined))
    .filter((path): path is string => typeof path === 'string');
}

export { PER_DOCUMENT_BYTES, TOTAL_BYTES };
