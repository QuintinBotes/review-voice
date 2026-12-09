# 0038 - The queue reviews what concerns the team

**Status:** Accepted · **Date:** 2026-11-26
**Amends:** [0026](0026-the-queue-reads-github-search-inside-the-allowlist.md) -
the queue gains a relevance skip rule and one search source. No write is added.

## Context

A team review request (0026) says nothing about whether the change touches what
the team owns, so a team-only request in a large repository is often noise
(#483). Asking an agent is the expensive way to find out.

## Decision

**With `queue.relevance` configured, a team-only candidate that matches no
signal is skipped as `relevance`, decided from GitHub reads alone.**

- **Reads, inside the allowlist.** The pull request's files with patches
  (capped; `truncated` is reported) and CODEOWNERS at the base sha, from
  `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS`, first found. A
  missing or unreadable file gives an owned share of null, never an error.
- **Signals.** `owned` (share of changed lines in files a configured team owns,
  at least `min_owned_share`), `path`, `added_line`, `author`, `keyword`. Any
  one makes the pull request relevant; the reasons list them.
- **Scope.** Run after the cheaper skip rules, so a draft or bot is skipped
  with no files read. A request for the owner personally, an assignment, a
  follow-up or a dismissed review is never filtered.
- **Discovery.** With `discover`, recently updated open pull requests in each
  allowlisted repository are checked and the relevant ones listed as `surface`
  with source `discovered`. A surface entry is report-only: never reviewed,
  posted or recorded as handled, and not counted toward `max_per_pass`.
- **Command.** `relevance --pr <n>` prints the result; exit 0 either way.

## Consequences

- Without the block nothing changes.
- Share and signals are heuristics: a filtered pull request is listed as a skip
  with reasons, so a wrong skip is visible.
- Discovery costs one search per allowlist entry and up to `max_pulls` reads.

## Alternatives considered

**Ask an agent whether a pull request is relevant.** Rejected. Cost and
non-determinism for a question GitHub's own data mostly answers.

**Fetch team membership for the author signal.** Rejected. A configured
`authors` list needs no extra permission.

## Amendment 2026-12-09 - the ownership spread report (#593)

The owned share the check computes is also the measure of whether a team's
CODEOWNERS entries are wider than its real scope. `queue --report` totals it
per repository over the pass: of the team-requested entries (listed or not
reached), how many have an owned share below 0.50, how many have a share the
check could not tell (no readable CODEOWNERS), and how many it did not measure
because another source asked too or an earlier rule decided the entry. Each
entry the check ran for carries `ownedShare` in `--json`. The report reads
nothing the pass did not already read, and without `queue.relevance` it says
that no share was measured.

`queue.skip.reviewed_at_head_by` (docs/adr/0026, amended the same day) reads
team membership, which the rejected alternative below declined for the author
signal. It is a separate, opt-in rule with its own permission note; the
relevance check still reads no membership.

## Amendment 2026-12-09 - ranking by risk (#593 part c)

The queue sorted by `createdAt`, so the oldest small change was reviewed before
a fresh one that removes an authorization check. With `queue.rank`, each entry
the pass would review reads its file list with patches once, and the entries
are ordered by a deterministic `risk` score built from figures the CLI already
computes, by the same code `diff` and `plan` use: production lines changed
(`productionChange`), decision points added and sensitive paths
(`assessComplexity`), removed controls (`findStructureSignals`), and age in
days. Each figure counts its weight times the figure over its scale, capped at
1, over the sum of `queue.rank.weights`; the parts are printed and sum to the
score. Ties fall to repository and number, as before. Beside the score each
entry shows the mode `plan` would choose (the label rule included, through the
same `resolvePlanByLabel`) and the lenses `selectLenses` would pick, from the
base branch's `.review-voice/lenses` read once per repository and branch
through the contents endpoint, the read CODEOWNERS already uses. No model is
called.

Max reach is not a figure: `score` measures it from the head tree with a
search per changed symbol, which would be a checkout or many requests per
entry. The size crossing and a deleted file's removed controls are left out
for the same reason: both need a tree, not a patch. The preview reads lenses
at the base branch's head, not the pull request's exact base commit, so a lens
changed since the branch point can differ from what the review selects.

Ranking is opt-in: without `queue.rank` the queue is oldest first and reads no
file list, so a pass costs what it did. Bad weights warn and keep their
defaults.
