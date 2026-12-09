# 0044 - Team lenses are selected by code and answered

**Status:** Accepted · **Date:** 2026-12-09
**Relates to:** [0003](0003-static-analysis-adapters.md) - configuration
enables commands; [0023](0023-analyst-lanes-are-configured.md) - analyst lanes;
[0031](0031-a-github-action-runs-one-review-per-pull-request-event.md) - config
read from the base commit; [0032](0032-approved-policies-are-enforced-at-scoring.md) -
rule ids. Closes #591.

## Context

A team had no way to say "when X changes, check Y" and share it. Policies only
subtract. The domain knowledge in `agents/diff-analyst.md` is fixed. A lane
must name an agent file in the plugin, so a team check meant a fork. Repository
rule files reach the analyst as background evidence, can be dropped for budget,
and nothing measures them. An N+1 query that slipped through had nowhere to
become a check every reviewer on the team then runs.

## Decision

**A lens is a markdown file under `.review-voice/lenses/` with trigger
frontmatter and a checklist body. Code selects it; the analyst must answer it;
its findings are measured by lens.** The format is in docs/LENSES.md.

- **Selection is code.** `lenses` matches each lens's triggers against the
  reviewed files of the `diff --out` manifest: path globs, regular expressions
  on added lines, labels (only when the manifest carries them; #592 adds
  them), and the structural signals a lane wakes on. Any trigger selects the
  lens. It writes `lenses.json` with each lens, every trigger that fired and
  the files it names, and `record --lenses` keeps that with the run for
  `explain`. `triggers.owners` is validated now and matched by #592.
- **Outside the conventions budget, with a hard cap.** Selected checklists go
  to the diff analyst as their own file, never cut to fit. Over
  `lenses.max_selected` (8) or `lenses.max_bytes` (12000), `lenses` exits 1 and
  the review stops: a checklist trimmed to fit is one nobody answered.
- **Answered, not just read.** The analyst returns `lens_checks`, one entry per
  selected lens (`clear`, `finding`, `not_applicable`, with a line), and sets
  `lens_id` on a candidate a checklist led to. `check-candidates --lenses`
  refuses a missing, duplicate or inconsistent answer with exit 2, so the
  existing retry path asks once more and the run then fails with exit 7. Only
  the diff lane answers lenses, and a re-anchor answer is not asked again.
- **Attributed.** A recorded finding keeps `lensId`; `evaluate` adds
  `precision_breakdown.by_lens` beside `by_rule` from the owner's labels.
- **Prechecks are evidence.** A lens may name a semgrep rule or a fixed
  string. `lenses` finds the string on the lens's added lines; `evidence
  --lenses` runs semgrep on the lens's files with the rule as the base held it,
  through the SARIF path, only when the trusted config sets
  `static_evidence.enabled: true`. Every hit is a `lens_signal`: evidence for a
  candidate, never a finding, and never a reason to hold a candidate as a
  restatement of a tool.
- **Trusted.** `review --pr` reads lenses at the base commit, as it reads
  configuration and conventions, so a pull request cannot change the lenses
  that review it. `.review-voice/**`, which holds them, is already among the
  paths no exemption reaches.
- **Portable.** `lenses export --format review|copilot|cursor|bugbot` writes
  the formats `conventions` reads (#552). A trigger a format cannot express is
  written into the text. An export never replaces an existing file.

## Rejected

- **Lenses as conventions.** They would share the budget and could be dropped,
  which is the problem this solves.
- **A lens as a lane.** A lane is a separate agent with a prefix and a severity
  rule; a checklist needs neither, and a lane per lens multiplies agent calls.
- **Holding every finding when an answer is missing.** The issue left this
  open. A missing answer fails the run after one retry, so the team sees the
  gap at once instead of a review that silently posted nothing.

## Consequences

- `min_tier` is parsed, recorded and given to the analyst; no code holds a
  lens finding below it yet. Lens-based escalation (#596) decides that.
- A semgrep precheck is a command, and configuration enables commands (ADR
  0003): it runs only when the trusted config sets `static_evidence.enabled:
  true`, and needs no `static_evidence.commands` entry. Without the switch, or
  with `REVIEW_VOICE_NO_COMMANDS=1`, it is listed in `didNotRun`, never as
  passed. A grep precheck runs no program, so it runs either way.
- A team with many lenses will hit the cap on wide changes. That is the
  signal to narrow triggers, not to trim.

## Addendum: configured folders and a second format

A team that keeps its lenses where another reviewer reads them should not have
to copy them. `lenses.directories` in trusted configuration lists the folders
to read, in order, default `['.review-voice/lenses']`. It is read from the base
commit with the rest of the configuration, so a pull request cannot point the
review at a folder it adds. Each folder must lie inside the repository; on an
id two folders use, the first wins, as the repository's own lens wins over the
policy repository's (ADR 0049).

A lens may also be written in the description and when format: a one-line
`description`, `when.paths` and `when.labels`, and the body as the checklist.
It carries no version, owners or category, so it is read as version 1, owned
by nobody, a `correctness` checklist; keys that tune another reviewer (`pass`,
`model`, `tools`, `effort`) are accepted and ignored, and any other key is
refused as a misspelt native key is. Its labels match literally, so a glob
label only matches a label spelt the same way; that is the known limit.

Amended 2026-12-09: the default `lenses.max_bytes` is 40000, up from 12000.
Lens files written for another reviewer run to about 4000 bytes each, and three
of them firing on one change came to 12758 bytes, failing the run.
