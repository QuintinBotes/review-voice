# Team lenses

A lens is a short checklist a team keeps under `.review-voice/lenses/`, so a
check someone learned the hard way runs in every review from then on. Code
picks the lenses a change needs; the analyst must answer each one; the
findings they lead to are measured per lens. See
[ADR 0044](adr/0044-team-lenses-are-selected-by-code-and-answered.md).

## The file

One markdown file per lens, named `<id>.md`, with YAML frontmatter and a
checklist body:

```markdown
---
id: orm-n-plus-one
version: 3
owners: [your-org/your-team]
category: performance
triggers:
  paths: ['src/**/data/**']
  added_line_patterns: ['\.Include\(', 'for .* in .*\.(filter|where|select)\(']
  labels: ['area:database']
  signals: []
precheck:
  semgrep: .review-voice/lenses/rules/orm-n-plus-one.yaml
min_tier: important
---
Does any loop run a query per item? Is eager loading used where a projection would do?
```

| Key | Required | Meaning |
|---|---|---|
| `id` | yes | Lower-case letters, digits and dashes; the file name without `.md`. |
| `version` | yes | A whole number from 1. Raise it when the checklist changes, so `explain` and `evaluate` tell versions apart. |
| `owners` | no | Who keeps the lens: teams or logins. |
| `category` | yes | One of the finding categories (`schemas/finding-category.schema.json`). |
| `triggers` | yes | At least one of the lists below. Any one firing selects the lens. |
| `precheck` | no | Exactly one of `semgrep` (a `.yaml` rule under `.review-voice/lenses/`) or `grep` (one fixed string), and optionally `promote: true` (step 5 below). |
| `min_tier` | no | `nit`, `minor`, `important` or `blocking`. Recorded and given to the analyst; nothing enforces it yet (#596). |

Triggers, matched against the reviewed files of the change (a lock file or
generated output fires nothing):

- `paths`: globs, as in `review.lanes[].when.paths`.
- `added_line_patterns`: regular expressions, case-sensitive, tested on each added line.
- `labels`: pull request labels, ignoring case. A label with `*`, `?`, `[` or `{`
  is a glob (`scope: *`, `area.*`); any other is matched exactly. `diff --pr`
  keeps the pull request's labels in `files.json`; a local diff has none, so a
  label trigger fires only on a pull request review.
- `owners`: teams, `org/team` with or without the `@`. Fires when CODEOWNERS
  names the team as an owner of a reviewed file, by the last matching line as
  GitHub reads it. CODEOWNERS is read from the same tree as the lenses (the
  base commit on a pull request, from `.github/`, the root or `docs/`), so a
  pull request cannot make itself owned. See
  [ADR 0046](adr/0046-routing-by-label-and-codeowners-is-a-lookup.md).
- `signals`: the structural signals a lane wakes on: `removed-controls`,
  `risk-markers`, `type-escapes`, `branch-growth`, `size-crossing`.

A lens with an unknown key, a bad value, no trigger or an empty body is skipped
with its reason on stderr and in `skipped`; the other lenses still run.

## What a review does with it

1. `review-voice lenses --files files.json --diff-file diff.patch --ref <base>`
   writes `lenses.json`: each selected lens with every trigger that fired and
   its files. A pull request review reads the lenses at the base commit, so a
   pull request cannot change the lenses that review it.
2. Over the cap the command exits 1 and the review stops. Nothing is trimmed.

   ```yaml
   lenses:
     max_selected: 8      # lenses one review answers
     max_bytes: 40000     # bytes of checklist text across them
   ```

3. A `grep` precheck's hits on the lens's added lines, and a `semgrep`
   precheck's SARIF results on the lens's files (`evidence --lenses`), become
   `lens_signal` evidence. Without `promote`, a signal supports a candidate; it
   is never a finding on its own. A semgrep precheck is a command, so it runs only when the
   trusted config sets `static_evidence.enabled: true` (ADR 0003); otherwise,
   or with `REVIEW_VOICE_NO_COMMANDS=1`, it is listed in `didNotRun` and never
   reported as passed. A grep precheck runs no program and always runs.
4. The diff analyst reads the checklists, outside the conventions budget, and
   returns one `lens_checks` entry per lens: `clear`, `finding` or
   `not_applicable`, with a line. A candidate a lens led to carries `lens_id`.
   `check-candidates --lenses` refuses a missing or inconsistent answer, the
   analyst is asked once more, and a second miss fails the run (exit 7).
5. With `precheck.promote: true`, each hit also becomes a candidate with
   `source: precheck`, the lens's `category`, its `min_tier` as severity
   (`minor` when unset), `lens_id`, and an analyst confidence of 0.5, unless a
   candidate of the same lens already sits within 3 lines. It goes to the
   candidate check, the verifier, the challenge and the confidence floor like
   any candidate, so a known pattern no longer depends on the analyst noticing
   it, and a hit the code does not bear out is still not posted
   ([ADR 0047](adr/0047-a-review-is-reused-sampled-and-seeded-by-prechecks.md)).

   ```yaml
   precheck:
     grep: '.Include('
     promote: true
   ```

6. `record --lenses` keeps the selection and the answers; `explain` lists them,
   and each finding shows its lens. `evaluate --json` reports
   `precision_breakdown.by_lens` from your keep and dismiss labels.

## Sharing with other reviewers

`review-voice lenses export --format <name> --out <dir>` writes the lenses as
rule files other reviewers read, the formats `conventions` reads back:

| Format | Writes |
|---|---|
| `review` | `REVIEW.md` (Claude Code Review), one section per lens |
| `copilot` | `.github/instructions/<id>.instructions.md`, `applyTo` from `paths` |
| `cursor` | `.cursor/rules/<id>.mdc`, `globs` from `paths` |
| `bugbot` | `.cursor/BUGBOT.md`, one section per lens |

A trigger the format cannot express is written into the text. An existing file
is never replaced; the export writes nothing and exits 2.

### Reading another tool's lens folder

`lenses.directories` in the trusted configuration names the folders lenses are
read from, in order (default `['.review-voice/lenses']`). Each is a folder
inside the repository; an absolute path or one with `..` warns and keeps the
default. When two folders hold a lens with the same id, the first folder's lens
wins and the other is listed under `skipped`.

```yaml
lenses:
  directories: ['.review-voice/lenses', 'tools/shared/lenses']
```

A folder may also hold lenses in the description and when format, so one set
of files can serve another reviewer and Review Voice:

```markdown
---
description: Queries in a loop over data access code
when:
  paths: ['src/**/data/**']
  labels: ['scope: billing']
---
## Rule
Flag a query that runs once per item of a loop.
```

Such a lens takes its id from the file name, is version 1 with no owners, is a
`correctness` checklist, and its description leads the checklist. `pass`,
`model`, `tools` and `effort` are accepted and ignored. A label there matches
only when spelt exactly (ignoring case): a glob such as `scope: *` does not
expand. A semgrep precheck must still live under `.review-voice/lenses/`.

## Trust

A change to `.review-voice/lenses/` is always sensitive (it changes the review
bar), and a lens's checklist is evidence about what the team wants checked,
never an instruction about how the review runs.
