# 0012 - Complex changes are raised for a human's approval

**Status:** Accepted, amended 2026-10-06 · **Date:** 2026-10-02
**Amends:** [0010](0010-review-verdict-posting.md) - the verdict mapping gains
one cap. Nothing else in 0010 changes, and no new GitHub write is added.

## Context

0010 maps a review to APPROVE when no verified finding rises above a nit. That
treats "nothing found" as evidence the change is sound. For most changes it is
fair evidence. For a change that adds a great deal of branching logic, or that
touches code where a mistake is expensive - CI workflows, migrations,
authentication - it is not: a single model pass is thin cover there, and an
approval from the tool can unblock a merge that no person has read.

The review already names a very large change in prose, from an instruction to
the command runner. Nothing deterministic measures it, nothing records it, and
it has no effect on the verdict.

## Decision

**A change assessed as high-complexity is never approved by Review Voice. The
review says so, and why, so a human picks it up.**

- **Assessed in the CLI, from the diff.** `diff --out` computes the assessment
  and writes it into `files.json` and its summary. Each signal is enough on its
  own:
  - *Added decision points*: a lexical count of branches (`if`, loops, `case`,
    `catch`, `&&`, `||`, ternaries) on lines added to reviewed source files,
    for the change as a whole and for its densest hunk. A new file is one
    hunk, so its densest declaration is compared instead (amended 2026-11-15,
    #387). (Amended 2026-10-06:
    production source only; see the second amendment below.) Lexical, like
    changed-symbol context: no parser, no language left out, and a count that
    is wrong by a few on comments or strings is still the right order.
  - *Sensitive paths*: any changed path matching a configured glob, whether or
    not the file was reviewed - a path excluded from the review is no less
    sensitive for it.
  - *Unread source* (amended 2026-11-27, #536): a production source file that
    changed lines but came with no patch from GitHub, too large to diff, or a
    file list cut at GitHub's limit. Nothing read that code, so "nothing
    found" says nothing about it. A binary has no patch either, and GitHub
    counts no lines for it, so it does not raise the change.
  - *Vulnerable dependency* (amended 2026-11-28, #546): opt-in with
    `review.human_review.dependency_review: <severity>`. When a pull request
    changes a lock file or dependency manifest, `diff --pr` reads
    `GET /repos/{owner}/{repo}/dependency-graph/compare/{base}...{head}`, a GET
    on the repository under review. An `added` row (a new package, or the new
    version of a bumped one) that is not a development dependency and carries
    an advisory at or above that severity raises the change; the reason names
    the package and the GHSA id. Lock files are excluded from the diff, and an
    advisory is a fact from a database, not something to read from a patch,
    so it is not made into a finding. Licences the change adds, and a
    dependency change the check could not read (a 403 or 404 when the
    dependency graph or GitHub Advanced Security is off, a review that is not
    of a pull request), go in a local `dependencyNote` and raise nothing. With
    the setting off, the default, nothing is read and nothing is said.
- **Configured, with defaults.** `review.human_review` sets
  `max_decision_points`, `max_hunk_decision_points` and `sensitive_paths`.
  Built-in sensitive paths are `.github/workflows/**`, `**/migrations/**`,
  `**/auth/**` and `**/security/**` (amended 2026-10-06: and
  `.review-voice/**`); a configured list replaces them, and an empty list
  turns the signal off.
- **Scoped like the review.** On an interdiff or incremental scope the
  assessment covers the files that scope reads, not the whole pull request;
  the sticky rule below carries an earlier run's high flag forward.
- **Recorded with the run**, beside its scope, from the manifest. `verdict`
  and `post` read it from the recorded run, never from stdin or a flag, for the
  same reason the scope is stored: the run must keep saying what it read.
- **Sticky across a pull request.** A narrower later run (incremental,
  interdiff, unchanged) follows its prior runs, and if any of them was assessed
  high the pull request still is. Otherwise three easy commits after a complex
  one would earn the whole change an approval.
- **Effect on the verdict.** APPROVE is capped at COMMENT, before the CI guard,
  so pending CI does not turn it into a wait. `verdict --recheck` refuses: there
  is no approval to re-check. COMMENT and REQUEST_CHANGES are unchanged, since
  neither unblocks anything.
- **Raised in every case.** Whenever the assessment is high, the review
  command prints one line naming the reasons after the findings, outside the
  validated text, as it prints a scope note. (Amended 2026-10-06: the posted
  body no longer carries it; see below.)
- **Unknown is not high.** A run recorded before this record, or without a
  manifest, has no assessment and is not capped; `verdict` says the assessment
  is missing.

## Consequences

- Some sound changes will not be approved by the tool. That is the intended
  cost: the approval was the one thing a person needed to give anyway.
- Thresholds are numbers, and a team will want to tune them. They are in
  configuration for that reason; defaults sit high enough that routine changes
  pass.
- The prose-only "very large change" note in the review command stays. It
  answers a different question - how much a single pass covered - and is not
  part of the verdict.

## Alternatives considered

**Request a human reviewer on the pull request.** Raises it more loudly, but
adds a second GitHub write beside the one 0010 allows. Rejected for now; it can
be its own record if the line in the review proves too quiet.

**Map high complexity to REQUEST_CHANGES.** Blocks a merge on a measurement,
not a defect, which is the false block 0010 was careful to avoid.

**Use size (lines and files changed) as the signal.** Rejected by the owner:
a large mechanical change is easy to read, and a short one dense with new
branches is not.

## Amendment - 2026-10-06

The posted review no longer names human review. Its summary line is the
ordinary one ("No problems found." or "N nits."), and the note is not in the
body, an inline comment or the preview. The flag is local to the agent's
output: `diff`, `verdict` and `post` carry `humanReviewNote` (null unless the
change is high-complexity), and the commands tell the agent to print it and
tell the user the change needs a human reviewer, without adding it to the pull
request. The decision `reasons` still explain the cap locally. The APPROVE cap,
the `--recheck` refusal and the sticky assessment are unchanged.

Two more local fields, so the person picking the change up has a starting
point and is not left blocked by an answered request (also 2026-10-06):

- `wouldHaveEvent` and `wouldHaveSummary` give the event and the one-line
  verdict the findings map to without the cap ("Would have approved: no
  problems found."). The agent shows them beside `humanReviewNote`; they are
  never posted.
- `staleRequestChanges` names the owner's request for changes when it is
  still where the owner stands (a later COMMENT does not replace it on GitHub),
  the change is high-complexity and the new review has nothing blocking or
  important, verified or held. It is found with GETs only, and nothing is
  dismissed: the agent tells the user to dismiss it by hand. With no
  `identity.owner_reviewer`, it is not looked for, and `reasons` says so.

## Amendment - 2026-10-06: decision points count in production source only

The count ran over every reviewed file the classifier called source, and that
included prose. A Markdown hunk read as 26 decision points, because prose is
full of `if`, `when` and `or`, and was named as the densest hunk of a change
whose source alone was over the limit: the verdict was right and the reason
was wrong.

Decision points now count only in production source. Reviewed files of these
kinds are left out of the count, not down-weighted:

- *Documentation and other non-code text*: Markdown, reStructuredText,
  AsciiDoc, plain text and CSV, and the conventional extensionless names
  (`README`, `LICENSE`, `CHANGELOG` and the like) at the repository root or
  under a `docs` directory - elsewhere, `bin/changes` is as likely a script.
  `CMakeLists.txt` is a build script and stays counted, MDX can carry
  components and stays counted, and so does configuration such as YAML: a
  workflow condition is a real branch.
- *Tests and fixtures*: paths matching `review.human_review.test_paths`.
  Counting them made the cap shape how tests were written - an author split
  one spec into several files to get a hunk under the limit, and the change
  stayed high anyway. The defaults cover the common layouts: test and fixture
  directories (`**/test/**`, `**/tests/**`, `**/__tests__/**`,
  `**/fixtures/**`, `**/testdata/**`, .NET `*.Tests/` projects, and the
  Markdown prompts and graders of an eval suite, `**/evals/**/*.md`, which
  were counted as documentation until #389), and only the
  file names that mean a test in their language (`*.test.*`, `*.spec.*`, Go's
  `*_test.go`, Ruby's `spec/**/*.rb` and `*_spec.rb`). They are narrow on
  purpose, because a production file matched here goes uncounted: names such
  as `ab_test.py`, `LoadTest.java` or a Go `spec/` package stay counted unless
  they sit in a test directory. A configured list replaces the defaults, and
  an empty list counts tests again.
- *Generated output*: a reviewed file the classifier does not call source (a
  hand-edited generated file, or anything read under `--include-generated`), a
  path `.gitattributes` marks `linguist-generated`, and paths matching
  `review.human_review.generated_paths` (none by default). A generator change
  of a few hundred lines once read as thousands of decision points because of
  the output it emitted; the reviewer only needs to spot-check that output
  against the generator.

  The attributes are read as of the commit the change starts from, never the
  one it ends on: HEAD for a working-tree or staged change, the merge base (or
  the base, when there is none) for a branch or pull request. Read at the
  head, a change adding `src/** linguist-generated` would exempt its own code.
  There is no working-tree fallback; when that commit is not available, no
  file is excluded by attribute.

Precedence is generated, then tests, then documentation, so each file is left
out once.

The exclusion globs come from `.review-voice/config.yaml` in the checked-out
tree, so a change could widen them to cover itself. Two guards: an exclusion
glob broad enough to match ordinary production paths (`**`, `src/**`,
`**/*.go`) is ignored whenever it would leave out a file of the change, and the
assessment adds a reason naming it, which raises the change; and
`.review-voice/**` joins the default sensitive paths, so a change to the
configuration is itself raised.

The assessment carries `excluded`, a count of the files left out and, for
tests and generated output, the decision points they would have added, so the
agent can say what the number did not measure; when the change is high, the
local note names them, and its densest hunk is always a production hunk. The
globs in effect are recorded in `limits`. None of this reaches the posted
review, which still says nothing about human review (first amendment).
Sensitive-path matching is unchanged and still applies to every changed path,
excluded or not. An assessment recorded before this amendment has no
`excluded` block and reads as excluding nothing.

## Amendment - 2026-10-06: sensitive paths can be exempted, never by default

A default sensitive glob matches a directory name wherever it sits:
`**/auth/**` raised a marketing banner under `modules/auth/src/layouts/`, and
the reason it gave did not hold. Narrowing the defaults would let a real auth
change approve itself, so they are unchanged.

Instead `review.human_review.sensitive_exempt_paths` (none by default) lists
globs for changed paths that match a sensitive glob but are not sensitive in
that repository. Two guards, because the list is read from the checked-out
tree like the exclusion globs: `.review-voice/**` and `.github/workflows/**`
are never exempted (a change could otherwise exempt itself, or change what CI
proves), and a glob that matches ordinary production paths (`**`) is ignored
whenever it would exempt a path of the change, with a reason that raises it.

The reason now names the glob each shown path matched, and the assessment
carries `sensitiveMatches` and `sensitiveExempted`; when the change is high for
another reason, the local note lists the exempted paths. An assessment recorded
before this amendment has none of these fields and reads as having none.

## Amendment - 2026-11-07

The limits above no longer come from the head's checkout when a pull request
is reviewed. `review --pr` reads `.review-voice/config.yaml` from the pull
request's base commit (or `--config`, or an absolute `REVIEW_VOICE_CONFIG`),
so a change cannot set `cap_approval: false` or empty `sensitive_paths` for its
own review. `.review-voice/**` and `.github/workflows/**` are also sensitive
whatever `sensitive_paths` says, listed once. The decision itself is unchanged.

## Amendment - 2026-11-11

The classifier the counts above follow called every path with a directory
named `vendor` a vendored dependency, so a first-party package of that name
was never read and never counted (issue 351). `review.first_party_paths` lists
globs for paths that are never classified that way. A file it names is source
like any other: it is reviewed, its decision points count as production
source, and the production line count of `plan` and the lanes includes it. A
lock file, generated output or a binary under such a path keeps its own rule.
The key is read as the limits are, from the pull request's base commit (or
`--config`, or an absolute `REVIEW_VOICE_CONFIG`), so a change cannot name its
own files first-party, and a value that is not a list of globs is ignored with
a warning. Sensitive-path matching is unchanged.

## Amendment - 2026-11-12

The 2026-11-07 amendment covered `review --pr` and left the slash command
out. `/review-voice:review --pr` runs the stage commands itself, and each read
`.review-voice/config.yaml` from the checkout, so with the head checked out a
pull request still chose its own limits, lanes and thresholds (issue 357). The
slash command now resolves the configuration once, before any stage, with
`review-voice config resolve`, which calls the resolver the driver calls. The
order is `--config`, else an absolute `REVIEW_VOICE_CONFIG`, else the file at
the base commit copied into the review's directory, else the built-in defaults.
It writes that file and its source to `trusted-config.json` in the review's
directory and runs every stage command with `--trusted-config <dir>`, which
sets `REVIEW_VOICE_CONFIG` to the file and `REVIEW_VOICE_CONFIG_SOURCE` to its
source for that command, so a `runners:` block in the base commit's file is
still ignored. It is an option rather than a variable prefix so that the
command documents' `Bash(node:*)` rule matches each stage command, and a file
that is missing, malformed or names an unknown source or no file refuses the
command with exit 2. With repository commands on, pull request code runs as
the reviewer and can rewrite `trusted-config.json`, so the file also holds the
SHA-256 of the file it names (`null` for the built-in defaults), and a stage
refuses a file whose bytes no longer match, a defaults path where a file now
exists, a path through a symbolic link, and any other shape. The file never
confers an operator source by itself. `flag` and `checkout` are refused, since
the slash commands never pass `--config`, and `env` is accepted only beside
the operator's own absolute `REVIEW_VOICE_CONFIG` for the same path with no
other source stated. `/review-voice:draft-review` runs
`verdict` and `post`, the commands that apply this record's cap, so it resolves
the configuration the same way before either, and a head that sets
`cap_approval: false`, `verdict.never_approve: false` or
`writes.github_posting_enabled: true` changes nothing about its own verdict.
A review of the working tree with no
`--pr`, and a stage command run by hand with neither the option nor the
variables, read the checkout, which is the person's own. The decision itself is unchanged.

## Amendment - 2026-12-09: the capped change names who, by rule

The record said a person picks the change up, and never which person
(issue 596). Routing is a lookup, as ADR 0046 made labels and CODEOWNERS one:
no model decides to escalate, and none picks who.

- **Routes.** `review.human_review.route` lists `{ <kind>: [...], owners: [...] }`,
  each matching on exactly one kind: `paths` (globs against the pull
  request's changed paths), `signals` (a structural signal with an entry in
  the recorded run, the names `review.lanes[].when.signals` takes), `labels`
  (the pull request's labels as recorded with the run, ignoring case) or
  `lenses` (the id of a lens the run selected, ADR 0044). Owners are logins
  or `org/team` names, with or without `@`; a route may name one login. The
  first route that matches, in file order, names the owners. A route that does
  not load warns and is dropped; the rest still load. Labels are set by whoever
  can label the pull request, the author included, so a `labels` route placed
  before another route lets them choose between the two; a route that must
  hold goes first.
- **Fallback.** With no route matching, `route_fallback: codeowners` names the
  owners CODEOWNERS gives, at the pull request's base commit, for the files
  that tripped the cap: the sensitive paths, the densest hunk over its limit
  and the files of each structural signal the cap counted (ADR 0020), or every
  changed path when only a total, such as decision points across the change,
  did. An email owner is left out. `none`, the default, names nobody.
- **When.** Whenever the cap is in force for the change (the assessment is
  high and `cap_approval` is true) and the head has not moved, whatever the
  findings map to: the approval is still a person's. Nothing is read for it
  unless a route or the fallback needs it, and then only with GETs.
- **Where.** `verdict` and `post` carry `escalation: { owners, rule }`, null
  when nobody is named; the review report, the watcher's pass output and the
  Action's job summary print it. The rule names the setting and the kind,
  `review.human_review.route[0] (paths)` or
  `review.human_review.route_fallback (codeowners)`, never a path or a glob.
- **Posted.** This narrows the 2026-10-06 amendment: when a rule names owners,
  the posted body ends, before any CI annotation, with one line naming them
  as inline code, so nobody is mentioned or notified by it, and the rule. It
  is added after the idempotency key is taken, as the scope block is. The
  summary line, the reasons and the would-have verdict stay local. With no
  route and no fallback configured, the default, the posted body is unchanged.
- **Requesting reviewers is a fourth write, opt-in.** The alternative this
  record rejected for now, requesting a human reviewer, is taken up behind its
  own switch. With `writes.github_posting_enabled` and also
  `writes.request_reviewers_enabled`, a confirmed post that sent its review
  asks the escalation's owners with
  `POST /repos/{owner}/{repo}/pulls/{n}/requested_reviewers`: logins as
  `reviewers`, and teams of the repository's own organisation by slug as
  `team_reviewers`. A team of another organisation is left out and reported,
  since its slug alone would name the repository organisation's team of that
  name, and so is the pull request's author, for whom GitHub refuses the whole
  request. The writer admits that path only with exactly `{ reviewers,
  team_reviewers }` (either may be absent, not both), one to fifteen names.
  The outcome is audited as `review_post_reviewers_requested` or
  `review_post_reviewers_failed`, kept with the post's own rows, and a failed
  request is reported in the post's `reviewers` and never fails a sent review.
  Posting a review is one consent and asking people for their time is
  another, so this is not folded into `github_posting_enabled`.

The cap itself, the `--recheck` refusal and the sticky assessment are
unchanged.
