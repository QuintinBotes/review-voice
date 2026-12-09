# 0046 - Routing by label and CODEOWNERS is a lookup

**Status:** Accepted · **Date:** 2026-12-09
**Relates to:** [0010](0010-review-verdict-posting.md) - the writer;
[0023](0023-analyst-lanes-are-configured.md) - analyst lanes;
[0025](0025-cost-modes-choose-stages-and-models.md) - cost modes;
[0031](0031-a-github-action-runs-one-review-per-pull-request-event.md) - config
read from the base commit; [0038](0038-the-queue-reviews-what-concerns-the-team.md) -
CODEOWNERS matching; [0044](0044-team-lenses-are-selected-by-code-and-answered.md) -
lenses. Closes #592.

## Context

Auto mode and lane signals are read from the diff, but nothing read pull
request labels, which is where a team already says "this one is risky" or
"docs only". A lens could name `triggers.labels` and `triggers.owners`, and
neither could fire. The alternative, a classifier agent on every pull request,
costs a model call before the review starts.

## Decision

**Labels and CODEOWNERS choose the mode, lanes and lenses by lookup. No model
is asked.**

- **Labels in the manifest.** `diff --pr` keeps the pull request's label names
  in `files.json` as `labels`, from the `GET /repos/{owner}/{repo}/pulls/{n}`
  it already makes for the head and base. No request is added. A local diff
  has no `labels`, and nothing below fires on one.
- **Matching.** A label matches exactly, ignoring case, as GitHub compares
  label names.
- **Mode.** `review.mode_by_label` maps a label to `fast`, `standard` or
  `thorough`. It applies only where the mode would otherwise be `auto`, and
  only upward: auto resolves first, then the first entry, in file order,
  whose label the pull request carries is taken when its mode is higher
  (fast < standard < thorough). A label never lowers auto's choice, so a
  change auto escalated for a sensitive path, removed controls or complexity
  keeps that mode whatever it is labelled. `--mode` and an explicitly
  configured `review.mode` both win over every label, so a label cannot
  change a mode an operator chose. The plan's `reason` names the label only
  when it raised the mode; otherwise auto's reason stands. A `fast` entry
  therefore never changes a mode.
- **Lanes.** `review.lanes[].when.labels` wakes a lane as `when.signals`
  does: a matching label is enough, and with labels an absent line minimum is
  no minimum.
- **Lenses.** `triggers.labels` fires from the manifest's labels.
  `triggers.owners` fires when a reviewed file's CODEOWNERS owners include the
  team, read with the parser and the last-match-wins rule `queue relevance`
  uses, from CODEOWNERS in the tree `lenses --ref` reads: the base commit on a
  pull request, so a pull request cannot make itself owned.
- **Suggested labels.** `review.label_rules` lists `{ paths, label }`. A label
  a rule's paths imply and the pull request lacks is kept in the manifest as
  `labelSuggestions` and named in a local `labelNote`, which the report prints
  and nothing posts.
- **Adding them is a third write, opt-in.** With `writes.github_posting_enabled`
  and also `writes.labels_enabled`, a confirmed post that sent its review adds
  the run's suggested labels with `POST /repos/{owner}/{repo}/issues/{n}/labels`.
  The writer admits that path only with exactly `{ labels }`, one to ten
  names of at most 50 characters; it cannot remove or replace a label. The
  outcome is audited as `review_post_labels_added` or
  `review_post_labels_failed`, kept with the post's own rows. A failed label
  write is reported in the post's `labels` and never fails a sent review.

## Rejected

- **A classifier agent.** A model call per pull request to choose what a label
  lookup already says.
- **A label read in `thread`.** `diff --pr` already reads the pull request
  and writes the manifest the routing commands read, so the labels belong there.
- **A label over a configured `review.mode`, or a label that lowers auto.**
  Whoever can label the pull request, the author included, could then lower
  a mode the operator chose, or undo auto's escalation of a risky change.
- **Labels without `writes.labels_enabled`.** Posting a review is one consent;
  changing a pull request's labels is another, so it has its own switch, off
  by default.

## Consequences

- A label is set by whoever can label the pull request, the author included.
  Under auto it can only raise the cost mode, and it can wake a lane or lens;
  with `review.mode` set or `--mode` given it changes no mode. It changes
  what the review spends, not the verdict rules, and the verifier and
  challenge floors still hold in every mode (ADR 0025).
- Labels are read at `diff` time. One added after the diff is read applies
  to the next review.
- `mode_by_label` keys are YAML mapping keys, so a label spelled as a whole
  number is ordered before the others by JavaScript; first match is then not
  file order for that label.
