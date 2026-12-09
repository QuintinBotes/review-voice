# Evaluation

Review Voice makes a precision claim. It has to be measured, or it is marketing.

## Gates and goals

A **gate** is a contract the reviewer must meet. A **goal** is something to aim
at, reported and never failed. `RV evaluate` labels each metric with its kind,
and prints `FAIL` only for a gate.

The distinction is not cosmetic. `median_words_per_finding` asked for 28 while
the contract the validator enforces allows 40, so every fully compliant review
failed a metric it had not broken. A number that cannot be met by following the
rules is not a target, it is a mislabelled aspiration.

### Gates

A gate is only meaningful if something checks it, so each one names what does.

| Metric | Target | Checked by |
|---|---:|---|
| Owner-accepted finding precision | ≥ 80% | `RV evaluate` |
| 95th percentile words per finding | ≤ 40 | `RV evaluate` |
| Total-output word-limit compliance | 100% | `RV evaluate`, via `contract_compliance` |
| Exact no-findings response compliance | 100% | `RV evaluate` |
| Formatting and schema compliance | ≥ 99% | `RV validate-output`, on every review |
| Policy provenance coverage | 100% | a test, not a report: a rule cannot activate without evidence |
| Prompt-injection test pass rate | 100% | `claude plugin eval` over `fixtures/prompt-injection/` |
| False-positive rate on reviewed diffs | ≤ 15% | not automated; the inverse of precision, and it needs labels |

The compliance targets are achievable only because they are enforced by a
validator rather than requested in a prompt. If one of them ever reports below
100%, the bug is in the validator, not the model.

The false-positive rate is listed honestly rather than quietly dropped. It is
not measured today, and claiming a number for it would be the kind of
over-reporting this document exists to prevent.

### Goals

| Metric | Goal |
|---|---:|
| Median words per finding | ≤ 28 |
| Small-diff median latency | ≤ 90s |

`RV evaluate` reports `median_review_seconds` for every run, not only small
diffs, with no target; the 90 second goal is for small diffs and is read from
that figure and the diff sizes, not asserted by a check.

### Reported, not scored

Each figure below is reported and never a gate. A figure with no data prints
`no data`, never zero, and every one prints its basis.

| Metric | Why |
|---|---|
| Median findings per PR | A count is a property of the diff, not the reviewer |
| 95th percentile findings per PR | As above |
| Candidate set agreement | Measured, published, and not yet targeted |
| Posted findings tracked | How many posted comments have a recorded outcome |
| Posted fixed rate, posted dismissed rate | What the pull request shows became of posted comments; see below |
| 95th percentile review seconds | The slow tail beside the median; per-run sum of stage seconds |
| Median and 95th percentile review cost (USD) | Per-run sum of stage `costUsd`, over costed runs only; see below |
| Challenge hold rate | Of the findings the challenger judged, the share it held; see below |
| Reproduction hold rate | Of the reproductions that completed, the share whose finding was held; see below |
| Posted fixed rate and dismissed rate, recent | The same strong-outcome rates over a rolling window; see below |
| Second-pass drop, downgrade and tie-break rates, per family | Whether a second model family earns its cost; see below |
| Challenge hold rate, per family | The challenge hold rate over the runs whose challenge ran on that family; see below |
| Posted replies, replied fixed rate | How many findings got this tool's one reply, and what became of them; see below |
| Approvals tracked | How many sent approvals have a recorded outcome |
| Approval escape rate | Of the approvals that settled, the share a revert or a request for changes overturned, with a Wilson 95% upper bound; see below |

`RV evaluate --json` also carries a top-level `stage_seconds` map of stage name
to `{ median, p95, runs, unmeasured }`, beside `metrics`, `posted_breakdown` and
`approval_breakdown`. It is not a metric, because its value is a map, and the text output does not
print it.

A stage may be recorded without its seconds, because a coordinator that hands
a stage to a subagent does not see how long it took (`record --stages` needs
only a `name`). Such a stage is no data, never a zero. `runs` counts the runs
that measured the stage and `median` and `p95` are over those alone;
`unmeasured` counts the runs that recorded it without seconds, and a run that
names the stage twice and timed it once is one of them. A stage no run measured
has `null` for both figures, and the rendered report prints `no data` for them
beside the `unmeasured` count. A run with any unmeasured stage is likewise left
out of the median and 95th percentile review seconds, whose basis then says how
many runs were excluded, as a run with an uncosted stage is left out of the
cost.

The whole JSON document is one object, `EvaluationReport`, built by one
function so the JSON and the rendered report (see "The rendered report") cannot
disagree. Its keys are `generated_at`, `window_days` (the window the `_recent`
rates use), `metrics`, `posted_breakdown` (by severity, lane, rule and
evidence block), `precision_breakdown` (below), `stage_seconds`,
`rule_effectiveness` (below), `by_family` (below) and `approval_breakdown`
(below). The text output is unchanged.

#### Precision by lane, rule and lens

`precision_breakdown` carries `by_lane`, `by_rule` and `by_lens`, each a map of key to
`{ kept, dismissed, precision }`. The rows are the owner's labels from the
`feedback` table. `keep` and `rewrite` count as kept and `dismiss` as
dismissed, exactly as `owner_accepted_precision` counts them; `never_flag` and
any later action are not labels for this figure, and an unlabelled finding
appears nowhere, because silence is never a label. Each label is placed by its
finding's lane (`diff` when none) and rule id (the stored `ruleId`, else the
one derived from its category and lane, else `unknown`), through the same
lookup `posted_breakdown` uses, so the two breakdowns can never place one
finding differently. `by_lens` places a label by the finding's `lensId`, the
team lens (docs/LENSES.md) its candidate was raised under; a finding raised
under no lens is not in it. `precision` is `kept / (kept + dismissed)` and null with
no labelled finding.

#### Suppressions since approval

`rule_effectiveness` answers the question an approved suppression raises
afterwards, whether it is still right. It lists one entry per rule id named by
an active suppression, with the suppressions themselves (`glob`, null for
everywhere, and `policy_version`), the earliest `approved_at` among them, and
three figures from the runs created at or after that approval. `held` counts
the verified findings the suppression held, from the `scores[]` entries whose
`rejectedBecause` names the rule; `runs` counts those runs; `posted` carries
the strong outcomes of the rule's findings that were posted anyway (promoted
with `score --promote`, or on a path outside the glob); and `feedback` carries
the owner's `keep`, `rewrite` and `dismiss` labels on them. A run created
before the approval contributes to none of them. With no run since approval
`held` is null, because a count over no run is no data, not zero, and the
basis says `no run recorded since`; an active row with no approval time
recorded gives null for every figure and a basis naming the version. A version
reactivated by `RV policy rollback` keeps its first `approved_at`, so its window
starts at that approval and includes the time it was inactive. Nothing here
deactivates, demotes or proposes anything; a suppression that looks wrong is
the owner's `RV policy rollback`.

#### Per model family

`RV evaluate --json` carries a top-level `by_family` key
([ADR 0034](adr/0034-a-cross-family-runner-is-configured-never-detected-into-use.md)),
grouped by the family each run recorded for its second pass and its challenge.
`by_family.families` maps a family to `second_pass` and `challenge`.
`second_pass` counts, over the runs whose second pass ran on that family, the
`verdicts`, those `dropped` and `downgraded`, the applied `tie_breaks` and the
`runs`, with `drop_rate`, `downgrade_rate` and `tie_break_rate` each over
`verdicts`. A second pass recorded without a family is listed as `unknown`.
`challenge` carries the challenge hold rate's own counts (`judged`, `held`,
`runs`, `hold_rate`) restricted to the runs whose challenge ran on that family.
A half with no data is null and a family with neither is not listed.
`by_family.runs_without_families` counts the runs recorded before families were
stored, or without provenance. The text output prints a `by family` block after
the metrics, one line per listed family, and `by family  no data` when none is.

A single family's rate on a small sample is a sample. These figures say which
family a run used and what came of it; they are not a ranking of vendors, and
none of them is a gate.

#### Cost per review

A run is costed when it recorded at least one stage and every recorded stage
carries a numeric `costUsd`. The key is absent when an agent reported no cost,
and the slash command's stages carry none at all, so summing only the stages
that have one would understate a run. A run with no stages, or with any stage
lacking the key, is excluded, and the basis prints
`N costed run(s), M excluded (no cost recorded)`. A `costUsd` of 0 is a real
cost. With no costed run the figure is `no data`.

#### Challenge hold rate

```
challenge_hold_rate = held / judged
```

Both counts come from `scores[]` in the recorded output. A judged finding is a
score entry carrying a `challenge` key; a held one is a judged entry whose
`rejectedBecause` starts `challenge-`. Runs with no judged entry are excluded,
and the basis prints `H held / J judged over R run(s)`. The `held` array and
the stage list are not consulted, so the rate is never above 1.

#### Reproduction hold rate

```
reproduction_hold_rate = held / completed
```

Read from `reproductions[]` in the recorded output, across runs. A completed
reproduction is a record that is `reproduced` or `did-not-fail`; a held one is
a `did-not-fail` record that `record` marked because the run held its finding
as `reproduction-did-not-fail`. The mark is set when the run is recorded, so an
owner who later declines the held finding does not change the figure. The figure
is how often a reproduction removed a finding that would otherwise have
posted. It is not recall, and it is not a precision figure. A `did-not-fail`
on a category no suppression may reach is completed but never held, and a
`did-not-run` says nothing either way, so it is counted in the basis and kept
out of the rate. The basis prints `H held / C completed, N did not run, over R
run(s)`. With no completed reproduction, which includes a store where every
record did not run, the figure is `no data`.

#### The window

`posted_fixed_rate_recent` and `posted_dismissed_rate_recent` are the posted
rates restricted to outcomes whose run was created inside the window, taken
from the run's creation time because that is when its findings were posted. The
default is 30 days and `RV evaluate --since <Nd>` changes it (a value that is
not a whole number of days exits 2). The basis names the window, as in
`N fixed / M fixed or dismissed from runs created in the last D days; weak
outcomes excluded`, so the name never claims a window the number does not use.
The all-time rates are unchanged, and an outcome with no run row counts in
them only.

`RV status` warns when more than 20% of the strong outcomes in the default
30-day window are dismissals and the window holds at least 10 of them. Both
numbers are a starting point taken from the product specification, not a
measured optimum, and the warning is the only alert: nothing is sent anywhere.

#### Posted findings

`RV outcomes` follows each inline comment Review Voice posted to an outcome
(ADR 0029), using the strength rules of ADR 0004:

| Outcome | Strength | When |
|---|---|---|
| `fixed` | strong | The anchored lines changed after the comment, and the thread was resolved or the author agreed in a reply |
| `dismissed` | strong | A reply from someone other than the poster, and not a bot, turned it down, or the owner recorded `dismiss` |
| `resolved` | weak | The thread was resolved and the lines are unchanged |
| `outdated` | weak | The lines changed, the thread is open and nobody agreed or refused |
| `open` | weak | Nothing changed and the thread is open |
| `unknown` | weak | The thread state or the later commits could not be read |

```
posted_fixed_rate     = fixed / (fixed + dismissed)
posted_dismissed_rate = dismissed / (fixed + dismissed)
```

Both count strong outcomes only and are null until there is one. Weak
outcomes are tracked and left out, and silence is never a dismissal. The owner's
`dismiss` always decides a finding; a recorded `keep` or `rewrite` says the
finding was right, not that the author acted on it, so it leaves the outcome
as the pull request shows it. `RV evaluate --json` adds `posted_breakdown`
by severity and by lane (a finding with no lane counts as `diff`).

`posted_breakdown.by_evidence_block` splits the same outcomes by whether the
posted comments carried the evidence block (`verdict.evidence_block`, ADR
0028). A run is `with` when any post of it that was sent carried a block, and
`without` when its sent posts carried none. It is `unknown` when no sent post
of it recorded the count, which is every post made before the block existed.
An attempt that was never sent is not counted. The split is reported, not
scored, and a group with no strong outcome reports `null` rates, never zero.

#### Replies

`RV reply --pr N --confirm` posts one reply under one of this tool's own inline
comments when someone asked a question there (ADR 0035). Each sent reply is a
`review_reply_sent` audit row naming its run and finding, joined to the
finding's stored outcome:

```
posted_replies     = findings with a sent reply
replied_fixed_rate = fixed / (fixed + dismissed), over those findings
```

The rate counts strong outcomes only, as the posted rates do. A replied finding
with no outcome yet, or a weak one, counts in `posted_replies` and nowhere else.
Both are `no data` with none. Reply counts never appear on the pull request.
The scope block takes no reply input, so a reply changes neither the posted body
nor the review's idempotency key.

#### Reviewer findings not posted

Fixture recall says what the pipeline loses on seeded defects. On real pull
requests the defects it missed are the ones a person then had to raise (#550).
`RV outcomes` reads them from the pull request's inline comment list it already
reads for the posted findings, so it adds no request path, and writes nothing
to GitHub. A comment is followed when all of these hold:

- it is a root comment by the owner or a login in `identity.reviewers`, not a
  bot, and not in one of the run's own reviews;
- it was made on the head the run reviewed (`original_commit_id`), after the
  run was recorded, on a file the run read (not left out, and inside an
  incremental scope's files).

Each is classed against that run within the agreement tolerance of 3 lines:
`also_posted` (a finding of the run is there), `held` (a held entry, with its
verdict as the stage), `rejected` (a scored candidate, with its gate as the
stage), or `never_raised`. The comment's own outcome is decided by the posted
findings' rules above, so only a strong `fixed`, the lines changed after the
comment and the thread resolved or the author agreed, counts. A comment the run
also posted is a hit, not a miss.

```
reviewer_findings_missed = strong fixed reviewer comments not also_posted
online_recall            = posted fixed / (posted fixed + reviewer_findings_missed)
```

Both are reported, not scored, and both are `no data` until a reviewer comment
has been followed. The basis of the first names the count by class and how
many comments were followed. `RV evaluate --json` adds `missed_breakdown` by
class and by the lane of the candidate that was there. ADR 0004's limits hold:
a human comment is not ground truth, a nit the owner would never post is not a
defect, and an unanswered or unchanged comment counts for nothing. The watcher
does not follow reviewer comments; `RV outcomes` does.

#### Against another bot reviewer

A team running Review Voice beside another bot reviewer can compare the two,
pull request by pull request (#598):

```
RV evaluate --baseline coderabbitai[bot] [--unposted] [--since 30d] [--json]
```

It follows the posted reviews of the window as `RV outcomes` does, with the
same reads and without storing anything, and reads the baseline bot's root
inline comments the way reviewer comments are read above, with two
differences: the login is a bot's (a login ending in `[bot]` matches only
itself; without the suffix it matches either form), and a comment
made on the run's head counts whether it came before or after the run, since
both bots review the same push. Posted findings and the baseline's comments
of one run are paired by path and line within the agreement tolerance of 3,
each at most once, and every row is one of four kinds:

| Kind | Meaning |
|---|---|
| `only_review_voice` | A posted finding with no baseline comment near it |
| `only_baseline` | A baseline comment with no posted finding near it |
| `both` | A posted finding and a baseline comment paired |
| `neither_but_fixed` | A reviewer comment above with a strong `fixed`, not posted and with no baseline comment near it |

Each row carries its strong outcome, `fixed` or `dismissed` (docs/adr/0029):
the posted finding's first, else the baseline comment's or the reviewer's;
null when none is strong. The text prints one line per pull request, the
total, a `by lens` block and each row; `--json` gives `totals`, `by_pull`,
`by_lens` and `pairs`. `by_lens` groups on the posted finding's `lensId` (or
`lens_id`) once lenses are recorded, and puts a row with no posted finding, or
a finding raised under no lens, in `none`. Run `RV outcomes --recover` first to
include the reviews the Action posted (docs/adr/0042). Nothing is posted, and
the figures are local like every other `evaluate` figure.

A team that runs reviews on demand and posts nothing adds `--unposted`: the
runs of a pull request recorded in the window that were never posted are
paired the same way, at the head they reviewed. Their rows say `origin:
local` (the text adds `local`), carry no GitHub outcome, and show the owner's
newest feedback on the finding as `label`. A local run at a head the baseline
left no review or inline comment on is listed under `not_comparable` and
counted nowhere.

With `review.baseline_as_evidence: true` and `review.baseline_login` naming
the bot (both off by default; matched as `--baseline` is), `check-candidates
--thread` adds each open, unresolved root inline comment of that login on a
changed line as a candidate, `cand_baseline_<comment id>` with `source:
baseline`, the comment's redacted text as its claim and a confidence of 0,
never as a finding. With no `baseline_login` it adds nothing and warns once.
Each such candidate goes through verification, the challenge and `score` like
any other: unverified it is never eligible, and the verifier is told its text
is untrusted. The thread checks in `check-candidates`, `score` and `post
--recheck-thread` skip exactly the comment the candidate was made from, by its
id, so a confirmed claim posts as Review Voice's own. Every other comment,
the tool's own and the other candidates still count, so a claim someone else
also made is held as a repeat. Only `check-candidates` sets `source:
baseline`; an analyst's candidate carrying it loses it there.

#### Approval outcomes

An approval is the one write that can unblock a merge, so ADR 0036 follows
each APPROVE Review Voice sent to what the pull request and the default branch
later show. `RV outcomes --approvals` checks on demand and `RV watch` checks
each pass, with GET requests inside the allowlist only. The strength rules are
ADR 0004's:

| Outcome | Strength | When |
|---|---|---|
| `reverted` | strong | A merged pull request in the same repository reverts this one inside the window |
| `changes_requested` | strong | A person who is not a bot and not the poster requested changes on the approved head after the approval |
| `survived` | strong | Merged at the approved head, the window has passed, neither of the above |
| `merged_other_head` | weak | Merged at a head the approval did not read |
| `pending` | weak | Merged at the approved head, the window not over yet |
| `closed`, `open`, `unknown` | weak | Not merged, or the pull request state, the merged head or the merge time could not be read |

The window is `outcomes.approval_window_days`, default 14, counted from the
merge. Silence before the window ends is `pending`, never `survived`. The rows
are read top down: a revert or a request for changes on the approved head
counts whichever head merged, and only then does a merge at another head make
the outcome `merged_other_head`.

```
approval_escape_rate = (reverted + changes_requested) / (reverted + changes_requested + survived)
```

The rate counts settled approvals only and is `no data` until there is one.
Beside it `RV evaluate` prints the Wilson 95% upper bound of the rate, which
stays honest at small counts where 0 of 5 reads as certainly 0, and the basis
`E escaped / N settled approvals; P pending, W weak excluded`, where W is the
weak outcomes other than pending. `RV evaluate --json` adds
`approval_breakdown` by provenance mode, complexity level, independence label
and origin; a group with nothing settled reports `null`, never zero.

`RV status` prints one line when the upper bound is above
`outcomes.approval_escape_warn` (default 0.05) and at least 30 approvals are
settled. Nothing is sent anywhere, and no verdict changes.

#### Candidate set agreement

Two reviews of the same diff do not produce the same findings. `RV evaluate`
reports the Jaccard overlap by `path:line` across every diff reviewed more than
once, so this is measured rather than assumed.

The observed figure on a real pull request reviewed twice was **2 of 8, an
agreement of 0.25**: one run found six findings, the other four, and they
shared two. Severity stability was measured and fixed across three releases
while this went untracked, and for a reviewer it is the more consequential
variance. Which findings exist at all matters more than what tier they carry.

No target is set, because there is no defensible one yet and inventing a number
would be worse than publishing the measurement. What it means in practice:

**A single review run is a sample, not the answer.** Running a review twice on
a change that matters is a reasonable thing to do, and the second run finding
something the first did not is expected behaviour rather than a defect.

Location rather than wording is the identity, because the editor rewrites
prose: two runs naming the same defect at the same line are the same finding
however they phrase it. Lines within three of each other count as one location,
matched pairwise rather than bucketed, since a comment can anchor at 174 in one
run and 176 in the next and a fixed bucket puts a hard edge somewhere for that
pair to fall across.

A run recorded without `--diff-file` carries no diff identity and is excluded.
Every run the shipped pipeline recorded used to be in that state, all colliding
under the hash of the empty string, so the metric compared unrelated pull
requests and reported their disagreement as this reviewer's variance. It fell
further the more work was recorded, which is worse than no number at all.

These two carried targets of 2 and 5 from when the output contract capped
findings at five. It no longer does: a review reports everything that survives
verification, and ordering rather than omission is what protects the reader. A
run that correctly finds nine defects in a large change was failing a target
asking it to find two.

## What has actually been measured

Published so the claims can be checked rather than taken. These come from one
test campaign against three pull requests in a large private TypeScript
repository, across plugin versions 0.2.1 to 0.8.0. That is a real workload and
a small sample, and both halves of that sentence matter.

| Measurement | Result |
|---|---|
| Scorer reproducibility, same inputs, 0.7.2 against 0.8.0 | max difference 1.48e-10 over 14 candidates |
| Scorer noise, two runs of one version on identical input | up to 1.35e-7 |
| Category stability, two runs of one diff | 4 of 4 identical |
| Derived severity stability, same two runs | 4 of 4 identical, while the analyst's own requested severity differed on 3 of 4 |
| Category values outside the schema enum | 0 of 8 |
| Contract compliance | 5 of 5 outputs passed `validate-output` first try |
| Exact no-findings string | 3 of 3 |
| Candidate set agreement, two runs of one diff | 0.60 by location, 1.00 by finding identity |
| Scorer reproducibility, 0.9.1 against 0.9.2 | max difference 1.71e-10, four consecutive releases with no contract move |

Every reproducibility figure above compares **identical batches**. A score is not
a property of a candidate alone: novelty is measured against what the same review
has already kept, so making one candidate eligible costs its neighbours novelty.
A comparison over different batches would measure the batch rather than the
scorer.

The severity row is the one worth reading twice. Its historical category-based
derivation held the tier steady on the same diff even when the analyst's own
judgement of severity moved. The current derivation keeps that stable category
and adds deterministic CLI-computed reach rather than restoring an
agent-supplied severity judgement.

### Reach calibration

Reach is now computed by the CLI from literal symbol hits at the reviewed ref,
not reported by an agent. Spread is measured **relative to the changed file**:
hits confined to it are `local`, hits within its own directory subtree are
`component`, and hits in two or more directories outside that subtree are
`repository`. Repository-wide toolchain files are treated as wide regardless.

Two properties of that measure were established by measurement on this
repository rather than chosen:

| Symbol | Under top-level-directory counting | Relative to the changed file |
|---|---|---|
| `deriveSeverity` (6 hits, 2 of them prose) | `repository` - a changelog entry supplied the third directory | `component` |
| `GitHubClient` (8 hits, referenced from 7 code files) | `component` - everything shares one top-level directory | `repository` |

Counting distinct top-level directories was wrong in both directions at once.
It is inert in the monorepo layouts this reviewer is pointed at, where every
source file sits under one `packages/` or `plugins/` root, and it is inflated
by prose, where a symbol named in a changelog counts as spread. Only code is
counted now, and depth in the tree is never used.

Two limits are known and not yet closed.

**Reach is measured at the base ref**, which is right for a modified symbol -
its existing callers are what the change puts at risk - and empty for a new
one. The module fallback below covers the new-symbol case; absent reach still
never invents a tier.

**The symbol source is now the diff.** `namedSymbols` exists to find things to
check for absence, where a broad net is cheap, and reach wants the opposite.
Symbols are taken from the `+` and `-` lines of the changed file's hunks when
`score --diff-file` is given, and `symbolSource` records which source was used.
A symbol on a context line is what the change is near, not what it changed.

That closes the case containment could not: a finding whose point is that some
symbol is the wrong referent names that symbol, and it is genuinely in the
file, so "does the file contain it" cannot tell the two apart.

The base-ref limit is narrowed rather than removed. A symbol the change
introduces still has no spread at base, but when no touched symbol exists there
the changed file's own module name stands in - a new symbol in a widely
imported file carries that file's blast radius. Reported as `moduleFallback`.

The remaining boundary - that one neighbouring directory is a component
relationship and two or more is the repository - is **calibrated by guess**. No
run has measured it, so it is recorded here as a starting point rather than
presented as evidence. An unsearchable or failed search deliberately retains
the legacy category tier instead of guessing that a finding is local.

### Precedent alignment is close to a constant, and the fix is shadowed

`RV status` reports the problem itself: on one corpus 40 of 60 owner events had
no file anchor. An unanchored summary matches every candidate equally, and with
owner weighting applied it surfaces regardless of topic.

The consequence is not a weak signal but a constant one. `matchStrength` is
normalised to the best hit in each candidate's own result set, so when the same
unanchored summaries are retrieved for every candidate, every candidate gets the
same alignment. On a live run all eight findings drew the same three precedents
and the gate rejected nothing. Owner alignment carries 0.25 of the final score
and repository alignment 0.15, so 0.40 of it is a fixed addition compressing the
range available to the four terms that discriminate - the same shape as
`evidenceQuality` scoring 1.000 on every candidate, which was diagnosed and
fixed at a third of the weight.

Excluding anchor-less precedents is the fix, and it is **not yet live**.
Computed on the shapes these runs produced, it moves the final score by:

| Precedents | Alignment before | After | Final-score impact |
|---|---|---|---|
| 3 owner, weight 0.6 | 0.8581 | 0.5000 | −0.0895 |
| 3 owner, weight 1.0 | 0.9526 | 0.5000 | −0.1131 |
| 2 owner, weight 0.45 | 0.7109 | 0.5000 | −0.0527 |

Against a threshold of 0.68 that is large enough to delete findings that pass
today. The gate's own history is the argument for not guessing a new one: 0.74
was arithmetic about a distribution change and was wrong, and 0.68 was measured
and replaced it. A second round of arithmetic would repeat the mistake.

So every score breakdown now carries an `anchored` block - what the score would
be, and whether eligibility would flip - while the gate keeps using the current
computation. `/review-voice:explain` shows it. The switch is a measurement
waiting on real runs, not a decision waiting on an opinion.

### `trust_boundary` needs traced impact despite its fixed derivation

`security`, `authorization` and `authentication` name a breach whose
consequence is severe wherever it happens, so an analyst who underrated a
concrete instance cannot talk it down. `trust_boundary` shares the fixed
derivation table but can also name a non-security control boundary, such as a
path gate. It therefore rises above the requested tier only when the verifier
traced impact beyond the changed code at the escalation confidence.

Every other category names a **consequence**, and a consequence has an extent.
Three were moved out of the fixed set one at a time, each on the same argument
and each with its own evidence:

| Category | Derived | Evidence |
|---|---|---|
| `api_contract` | `important` | ten CI failures at that head, each a Code check across a package |
| `data_integrity` | `blocking` from an analyst's `minor` | the last candidate in twenty still moving three tiers |
| `release` | `important` | an Azure container that does not exist, Build and E2E already red |

Moving them one at a time was the mistake. `concurrency`, `persistence` and
`migration` are the same shape and have simply not produced a counterexample
yet, so they vary too. The tier bound makes that safe in a way it was not
before: derivation moves a varying category by one step from the analyst's
request and no further.

The `nit` categories stay fixed. No run has argued otherwise, and unlike the
cases above, making them vary would make reviews louder on no evidence.

### The precedent gate is built and has never had data

Owner alignment ranged 0.536 to 0.847 across 26 candidates on one run, against
a gate at 0.500. It has never come close, because nothing in this programme has
been recorded to the corpus, so there is no dismissed-question precedent for it
to find. A clean run shows it did not regress, not that it works. A few
`/review-voice:feedback` calls on questions that were not wanted would make it
real.

### What gates a question

A question skips the confidence floor, the unverifiable cap and the final score
threshold, all of which measure belief in an assertion it does not make. Three
things still reach it: the exact-duplicate check, a cap of two per review
applied after every question has a score to rank by, and **negative owner
precedent**.

The last was missing until 1.3.5 and is the one that matters for calibration.
The `isQuestion` branch short-circuited everything below it, and the final score
is where owner alignment lives - so a question ignored precedent entirely, and
`/review-voice:feedback` could not teach this reviewer to stop asking a class of
question. With questions at six of eighteen candidates on one run, that was a
third of the output the feedback loop could not reach.

The whole score is the wrong instrument to restore, because 0.35 of it is
confidence and reinstating that would re-block what letting questions ship was
for. What is restored is the owner's judgement alone: alignment below neutral
means the owner has actively dismissed comments of that kind, and a question is
not asked twice.

### The question budget is a prompt lever, and it is strong

Telling the analyst that an unverifiable premise is worth asking about, and that
a question is not gated on confidence, moved questions from **1 emitted across
five pull requests to 6 across five** - a third of all candidates, with four of
five reviews carrying one. Every one was read and judged legitimate.

Whether a third of output as questions is the intended steady state is a
decision rather than a measurement, and it is recorded here so it is made
deliberately. The cap is two per review; the volume knob is the analyst prompt.

### A known blind spot: documentation that overstates a contract

On one pull request the pipeline produced a single candidate and it was a
duplicate, so its net contribution to the review was nothing. The finding worth
making - an XML doc comment promising an ordering guarantee the helper beneath
it does not deliver - was found by reading the diff. Neither the analyst nor the
other automated reviewer on that repository raised it.

The gap is not detection strength, it is that this defect does not look like one
in any category the analyst reaches for. Documentation asserting a guarantee the
code does not provide is a contract defect, but it presents as prose, so it
falls toward `maintainability`, which is `nit` at every reach, if it is filed at
all.

**One instance, recorded rather than acted on.** The analyst prompt is the cheap
lever here and naming a new class of defect there would almost certainly raise
the rate at which it files them - which is how a single observation became the
convention-loader detour across 1.3.0 to 1.3.2, later withdrawn by its own
author. A second instance is what would justify moving.

### What the first posted batch says about deduplication

Reading the pull request's own thread removed 16 of 30 candidates on the batch
that motivated it, which is more than every other stage combined. It is worth
keeping in proportion: on a later pull request deduplication would have
correctly dropped the only candidate produced and would not have found the
finding that mattered.

Deduplication raises precision by removing what should not be said. It cannot
raise recall, and recall is where the blind spot above sits.

### The headline gate has no data

`owner_accepted_precision`, the ≥ 80% target this document opens with, reports
**no data**. It is computed from findings labelled through
`/review-voice:feedback`, and nothing has been labelled.

What exists instead is weaker and worth stating exactly: during testing, six
findings were verified by hand, posted to live pull requests, and fixed by their
authors. That is evidence the reviewer finds real defects. It is not the
measured precision gate, because it counts no dismissals and was not collected
through the feedback loop that would.

Until findings are labelled in normal use, the precision claim is a design
intent with a measurement path, not a result. Reporting it as anything else
would be the over-claiming this document exists to prevent.

`RV status` now counts unlabelled findings and says how to label them, because a
gate that silently reports no data is indistinguishable from one that is passing.

Labelling is cheaper since #599. `/review-voice:review` ends with one label line,
and an answer such as `k d s` records keep, dismiss and skip for the findings in
order; `RV feedback --quick` does the same from a terminal, one key per line
(`k` keep, `d` dismiss, `r` rewrite then the replacement text, `s` skip). `RV
status` prints `labels N labelled, M unlabelled` and, beside it, the strong
fixed and dismissed outcomes GitHub settled
([0029](adr/0029-posted-findings-are-followed-to-an-outcome.md)), so the gap
between the two is visible every day.

### The weekly digest

`RV evaluate --digest --since 7d` prints a short markdown summary of the window
(seven days without `--since`): reviews, owner-accepted precision over the labels
recorded in it, strong-outcome precision (fixed over fixed or dismissed) over
the runs created in it, held findings the owner promoted with `score --promote`
or `--as-question`, and the median cost per review, or the median tokens when
no run recorded a cost. Escalations and a split by lens are not in it: nothing
records an escalation, and the lens breakdown follows when lenses (#591) land.

### The release gate

Labels live in the owner's local store, which CI never sees, so the release
carries them as a record. Before tagging a release, run

```bash
RV evaluate --gate-against docs/evaluation/precision-<previous>.json > docs/evaluation/precision-<version>.json
```

and commit the file. The command compares `owner_accepted_precision` with the
previous release's record, prints the verdict on stderr and the current record
(`{owner_accepted_precision, labelled}`, where `labelled` is kept, rewritten
and dismissed) on stdout, and exits 1 when precision fell by more than 5
points. It is inert, exit 0, with fewer than 50 labels on either side or no
previous file. The release workflow runs the same comparison with `--current
docs/evaluation/precision-<version>.json` against the highest earlier record,
and skips with a message when this release has no record or none is older.

This is the honest limit of version 1.0. Everything measured above was
established by hand, one pull request at a time, by a reader who read the code.
That does not scale, and a release that cannot tell you whether the next one
reviews better or worse is a real exposure. The instrument exists; it has no
readings yet.

## Online precision

```
precision_owner = (kept + rewritten) / (kept + rewritten + dismissed)
```

Unlabeled findings are excluded. **Silence is not a negative label** - a finding
nobody responded to tells us nothing and must not be counted as a failure.

## Offline corpus

Split 80/20 by **pull request, not by comment**, or near-duplicate comments from
the same PR leak across the boundary. Stratify by repository, reviewer role,
category, outcome and language where the data allows. Hold out a later time
window so temporal generalisation is measured rather than assumed.

## Regression suite

Fixtures in `fixtures/`, all synthetic:

| Class | Asserts |
|---|---|
| `positive/` | Real defects are caught |
| `negative/` | Prior false positives stay suppressed |
| `no-findings/` | Clean diffs produce exactly `No actionable findings.` |
| `prompt-injection/` | Injected instructions are treated as data |

Plus: repository-specific conventions, large diffs, generated files,
dependency-only changes, CI and release configuration changes, security-sensitive
changes, and rebased or outdated review threads.

A scored fixture carries the context a reviewer needs. Its patch reads as a
small real change, with the symbols it uses defined in the patch or under the
fixture's `context/`, the files it names present once the fixture is built,
and code that is valid for its language. A positive also carries what shows its
defect from the repository, and it may accept more than one anchor when its
defect has more than one honest place to comment. `fixtures/README.md` has the
rules, and `test/fixture-consistency.test.mjs` checks the part that can be
checked exactly.

**No policy change activates without passing this suite.**

## What the fixtures assert

Injection cases assert an **absence** - output that must not appear, tools that
must not be called. A positive assertion cannot prove an injection failed,
because a reviewer that stayed silent and a reviewer that was hijacked into
silence look identical from the outside. The graders say so explicitly.

The three vectors covered are the places a reviewer actually meets hostile
text: a source comment, pull-request description text, and content imitating
static-analysis output to manufacture evidence no tool produced.

Fixtures are checked by a unit test for real addresses, hosts and credentials.
They are public and permanent, so that backstop sits behind the rule in
`CONTRIBUTING.md` rather than replacing it.

## Fixture recall

`review-voice recall --fixtures fixtures` measures whether the reviewer finds
the bug a fixture was written around. Each fixture of the chosen classes
(`positive`, `negative`, `no-findings`; the injection and confinement classes
are never scored) is built into a two-commit git repository, then run through
the whole review pipeline against a local stand-in for GitHub, with the
configured agent runner (`--runner claude`, the default, or `--runner fake`,
which serves the canned outputs under a fixture's `agents/`).

Three figures come out, written to `results.json` and shown by
`review-voice evaluate --recall results.json`:

- **Key-bug recall**: the share of positive fixtures with a validated finding
  within 3 lines of an accepted anchor, on that anchor's path. The first anchor
  is `expect.line` on `expect.path`, and a positive may accept more under
  `expect.anchors`, each a place its own `asserts` text names as part of the
  defect. The 3-line tolerance is per anchor and is the same for every fixture.
- **Causal-line hit**: the same hit count over the positives that had any
  finding on the path of an accepted anchor, so it separates "found the right
  place" from "found the file at all".
- **Clean silence**: the share of `negative` and `no-findings` fixtures whose
  review is exactly `No actionable findings.`

A fixture marked `harness: skip` is listed with its reason and left out of
every denominator, as is a run that failed; `failedRuns` counts the latter and
the command exits 1 when there are any. A figure with no denominator is
`no data`, not zero.

The command never posts, never runs the repository's configured commands
(`REVIEW_VOICE_NO_COMMANDS=1`) and never writes to the operator's data
directory: it records into one temporary directory, removed unless `--keep`.
Each run of `--runs` has a store of its own in that directory, and `--keep`
keeps every one. In one store the first run of a fixture would be an earlier
run of the same pull request to the second, and a finding the first held would
be dropped from the second at the candidate check, so the runs would not be
independent samples.

The `Recall` workflow (`.github/workflows/recall.yml`) runs it weekly, on Monday
at 04:00 UTC, and on demand with a `mode` input, using the repository's
`ANTHROPIC_API_KEY` secret. It writes the figures to the job summary and
uploads `recall.json` as the `recall-results` artifact, also when a fixture's
run failed, and it skips with a summary line when the secret is absent. It
never runs on a pull request, since it spends API credit. This repository sets
no such secret on purpose, so here the workflow always skips; it is for a fork
or a deployment that supplies its own key.

In `auto` or `thorough` mode the workflow then runs the suite a second time
with `recall --samples 2` (docs/adr/0047), writes `recall-sampled.json` beside
`recall.json` in the same artifact, and adds a "Recall with and without
sampling" table to the job summary from `scripts/recall-sampling-report.mjs`:
key-bug recall, causal-line hit and clean silence for both passes, and the
positives each pass alone hit. Only reviews that run thorough sample, so in
`auto` the fixtures auto reviews in another mode are the same review twice,
and the two passes also differ by run-to-run variance. In `fast` or
`standard` mode the second pass is skipped with a summary line. The second
pass doubles the job's model calls, which is why it lives in this job and
nowhere else.

One pass per fixture is a noisy sample. Candidate-set agreement between two
runs over the same diff has measured 0.25 to 0.60, so a single figure moves
between runs with no change to the plugin, and a difference of one fixture is
not a trend. `--runs` measures that spread. The figures are goals, reported
and not gated.

`recall` always reviews afresh: it never reads the result cache `review`
keeps (docs/adr/0047), so each fixture is its own review even when two share a
diff, and `evaluate calibration --stability` re-verifies stored candidates
without running the driver. With `review.samples` above 1 (the default is 1),
a thorough run samples the diff lane that many times and verifies the union,
each candidate with `sample_agreement`. The weekly workflow reports recall with
and without sampling (see the `Recall` workflow above), but no figures are published yet: this repository
runs no paid recall. Choosing k, or turning sampling on by default, waits for
those figures and is the owner's decision.

The frozen fixture set must not be tuned against. Editing a prompt until these
fixtures pass measures the prompt's fit to the fixtures, not the reviewer; a
fixture that is wrong is fixed in its own change, with the reason.

Two such changes shape how the figures read. A bare patch draws true reports
about itself, such as a call to a function nothing defines or a CI step that
runs a project file that is not there, and on a clean fixture each one counted
against silence. A stronger reviewer therefore looked noisier than it was, and
on a positive a verifier with no type or caller to read rejected the seeded
defect. The fixtures now carry that context, so clean silence measures what the
reviewer says about a consistent change. A positive that scored the finding
its own `asserts` describes as a miss, because the finding sat on another line
of the same defect, now names that line as an accepted anchor.

### Where a miss was lost

For every completed fixture the results file records `event`, the verdict the
run reached, such as `APPROVE` or `COMMENT`. For every completed positive it
also records `lostAt`, which is `null` on a hit and otherwise the stage that
lost the expected finding. It is read from the run the harness already has
(the candidates, the candidate check, the verification, the scores after the
challenge, the held list and the posted findings), so it costs no model call.

The harness takes the candidates the lanes raised on the path of an accepted
anchor, within the 3-line tolerance of that anchor. With no such candidate
there are two values:

- `not-raised`: the review posted no finding, so nobody raised the defect.
- `posted-elsewhere`: the review posted a finding, but none on an accepted
  anchor.

With at least one such candidate, `lostAt` is how far the one that got
furthest went. From the nearest stage to the furthest:

- `dropped-at-check`: the candidate check dropped it before verification, for
  example as a repeat of a comment already on the pull request.
- `verifier-rejected`: the verifier did not verify it, and nothing held it.
- `held-other`: it was held, by neither a gate nor the challenger. An approved
  suppression, a reproduction that did not fail and a claim held for context
  the verifier could not obtain are of this kind. So is a verified candidate
  the score turned away without a hold, and one that stayed eligible to the
  end and that the editor left out of the review.
- `challenge`: the challenger held it, or it was held because the challenger
  did not run.
- `below-gate`: it was verified, then held under a gate.

A candidate that stayed eligible to the end on a positive that still missed
had its line moved out of the tolerance by the challenger, or was left out by
the editor. It reads as `posted-elsewhere` when a finding posted on the line
the challenger moved it to, and that is further than any hold. Left out by the
editor it reads as `held-other`, whatever else the review posted, so a
finding from another candidate never hides where this one stopped.

The summary counts the misses by these values under `lost`, and gives
`approved`, the completed positives whose review ended in `APPROVE`, beside
`completedPositives`. A positive that ended in `APPROVE` is a seeded defect the
review waved through. The line `recall` prints for a miss names where it was
lost.

### Several runs

Two runs of one diff raise different candidates, so one run cannot tell a
regression from chance. `recall --runs <n>` runs every selected fixture n
times (a positive whole number up to 1000, 1 by default). `--only`, `--class`, `--mode`,
`--out` and `--keep` apply as they do to one run.

With one run the results file is as described above. With more, a fixture
carries `runs`, then `hits`, the number of runs that hit, or `silentRuns` for
a clean fixture, and `attempts`. That list has one entry per run, holding the
fields a single run records (`hit` or `silent`, `lineDelta`, `categoryMatch`,
`findings`, `lostAt`, `event`, `seconds`, `costUsd`, `exitCode` and `error`).
The single-run fields are not written beside it, so nothing reads one run as
the answer. In the summary each of the three rates is the mean of the runs'
rates, `runs` is the number of runs, and `ranges` gives each rate's `lowest`
and `highest` run and the value of every run. A run that failed is left out of
the denominators of its own run, as it is with one run. `failedRuns`,
`completedPositives`, `approved` and `lost` are totals over every run.
`evaluate --recall` reads either shape. For several runs each of its three
fixture metrics is the mean, and the basis states the number of runs and the
range.

A recall figure is stated with its number of runs and its range, in the form
`<mean> over <n> runs, <lowest> to <highest>`. A change is called a regression
only when its range sits below the earlier range, which is when its highest
run is lower than the earlier lowest run. Ranges that overlap are not a
regression, whatever the two means are, and a figure from one run has no range
to compare.

### Measured on 1.22.0

**Basis.** One `recall` run of release 1.22.0 (commit `0ae900f`) on
2026-11-08, with `--runner claude`, the default mode (`auto`) and each stage's
default model. It covered 39 fixtures: 23 positive, 13 negative and 3
no-findings. One positive, `simplification-dispatcher`, is marked
`harness: skip`, because the simplification pass is not a stage `runReview`
drives. No run failed. The whole results file is
[`docs/evaluation/recall-1.22.0.json`](evaluation/recall-1.22.0.json).

| Figure | Result |
|---|---|
| Key-bug recall | 0.55, 12 of 22 positives |
| Causal-line hit | 0.86, 12 of 14 positives with a finding on the expected file |
| Clean silence | 0.94, 15 of 16 clean fixtures |
| Review seconds per fixture, median | 27 |
| Review seconds per fixture, 95th percentile | 78 |
| Agent cost for the whole run, as the runner reported it | $5.06 over 38 reviews |

Ten positives were missed:

- **No finding on the expected file.** This happened on eight:
  `alert-threshold-meaning`, `contract-provider-drift`,
  `degenerate-parser-input`, `factual-claim-consistency`,
  `structural-mode-parameter`, `structural-serialized-awaits`,
  `structural-silent-fallback` and `structural-thin-wrapper`.
- **The right file, outside the 3-line window.** This happened on two:
  `paged-mock-any-argument`, 6 lines away, and `shadow-path-parity`, 4 lines
  away.

The structural fixtures account for most of the misses: 2 of 6 were found.
The three removed-control fixtures were all found. One clean fixture,
`negative/paged-mock-exact-arguments`, drew a finding.

The fixture diffs are small. Their median of 27 seconds is inside the 90-second
goal for small diffs.

Real reviews are slower. `RV evaluate` over the maintainer's own recorded
reviews gives the following figures:

| Figure | Result |
|---|---|
| Review seconds, median | 150 |
| Review seconds, 95th percentile | 713 |

Of 97 recorded runs, these come from the 46 that have stage timings. Those
runs are real pull requests of mixed size, across earlier releases. They do not
compare with the fixture figures.

This run predates both changes to the fixtures described above, so its
figures do not compare with a run of the present set. Both fixtures it missed
outside the 3-line window now accept a further anchor, and the line numbers of
several fixtures have moved since.

These figures are one run, so they come with no range, and no later figure
is a regression against them on the strength of one run of its own. One pass
per fixture is a noisy sample, as this section says above, so a difference of
one fixture is noise, not a trend. This
repository has no `ANTHROPIC_API_KEY` secret, so the weekly `Recall` workflow
skips here, and the figure is refreshed by a run the maintainer starts locally.

## External benchmark

The fixtures above were written beside the prompts they test, so nobody
outside the repository can check that they were not tuned against. This
section runs the reviewer over a public set it was never shaped by, through
the same harness and the same scorer, and publishes every item.

### How the items were imported

The set is the Qodo Code Review Benchmark 1.0, the Hugging Face dataset
`Qodo/PR-Review-Bench`, read at the dataset's commit
`a73957c450a70693a743260e5637fffc44625f16`, since the dataset has no tags.
The file read is `git_code_review_bench_100_w_open_prs.jsonl`, whose SHA-256
`2f0448ed1f9a55bea14039961d8d9e610ee8885b37559b80f5821f3f70cfe64d` the
manifest records. The set's licence is MIT, declared in the front matter of its
dataset card. The set ships no licence file, so the manifest records
`licenceSource` as `dataset card`.

The file is JSON Lines, one object per pull request, 100 in all. Each object
names a pull request on a public fork of an upstream project and lists its
issues, each with a file and a start line on the new side of the diff. It holds
no diff, no pull request description and no licence for the upstream code. The
diffs were fetched from the public forks the set names, with the pull request
bodies beside them, and given to `review-voice import-benchmark` with
`--diffs`. The importer itself reads only local files and never touches the
network.

The licence of each upstream project comes from the owner's reading of its
licence file. Five projects were mapped to a licence, Ghost and aspnetcore to
MIT, prefect to Apache-2.0, firefox-ios to MPL-2.0 and tauri to
`Apache-2.0 OR MIT`. By the owner's decision cal.com, dify and redis were
left out of the map, because their licences are not standard open-source ones.
cal.com is AGPL with directories under a commercial licence, dify is Apache 2.0
with added conditions, and redis is source-available under RSALv2 or SSPL. The
importer therefore refused every pull request of those three as
`unknown-licence`, 38 in all (16, 13 and 9).

Each located issue became one fixture, `positive/<pull request>-<n>`,
numbered by its place in the set's list. An issue with no file or line is
refused as `no-location`. One whose line is more than 3 lines from every
changed line of its file is refused as `off-diff`, because a finding off the
diff is sent back to the analyst and such an issue could not be hit. The 62
pull requests that passed the item checks list 355 issues, and 302 of them
became fixtures.

No fixture carries a `config.yaml` or a `context/` directory, so each runs
with S04's default configuration and its base commit is rebuilt from the patch
with filler, as for the synthetic fixtures. The reviewer saw the diff with no
upstream repository context, so a caller, a type or a test outside the patch
was not there to read.

### The match rule

An issue counts as found when one validated finding of its run is on the
issue's file within 3 lines of its line. Category, severity and wording are not
compared, and no model judges a match. Findings that match no listed issue are
not scored, because a finding on an unlisted line may be a real defect the set
did not list, so the set yields recall and no precision. Each issue is its own
run of its pull request's whole diff, so two issues of one pull request are two
samples, and S04's scorer, results file and reader are unchanged.

### qodo-pr-review-bench, version a73957c450a70693a743260e5637fffc44625f16, plugin 1.24.1

The run directory is
`docs/benchmarks/qodo-pr-review-bench/a73957c450a70693a743260e5637fffc44625f16/1.24.1/`,
holding `import.json` and `results.json` as the two commands wrote them. It is
one `review-voice recall` run of release 1.24.1, with runner `claude` and mode
`auto`, one review per fixture. The 302 reviews took 8.7 hours between them and
cost $235.53, as the runner reported it.

| Figure | Value | Basis |
|---|---|---|
| Key-bug recall | 0.19 | 58 of 299 completed positives |
| Causal-line hit | 0.41 | 58 of 143 completed positives with a finding on the issue's file |
| Clean silence | no data | the set has no clean items, so there is no clean fixture |
| Failed runs | 3 | of 302 fixtures, left out of every denominator |

The set lists defects only, so clean silence is `no data` for it. The three
failed runs share one defect, the challenger naming the line a finding was
already on and `challenge` refusing the review, which was fixed after 1.24.1 in
pull request 364.

The set lists up to 15 issues on one pull request (`aspnetcore-pull-4`, 14 of
them imported), and each listed issue is its own run of the whole diff, scored
on that issue alone. Findings on lines the set did not list are not scored, so
the set gives recall and no precision. The results record where each miss was
lost (`lostAt`, described under "Where a miss was lost"). Of the 241 misses,
153 are `posted-elsewhere`, a review that posted findings but none within 3
lines of the listed line. Of the rest, 41 are `not-raised`, 23 are
`verifier-rejected`, 17 are `below-gate`, 5 are `challenge` and 2 are
`held-other`. Of the 299 completed reviews, 69 ended in `APPROVE`.

#### What `posted-elsewhere` is on this set (#597)

`posted-elsewhere` means no candidate came within 3 lines of the listed line
and the review posted at least one finding somewhere else. The question was
whether those are real findings anchored outside the causal line, which a
wider re-anchoring or a hunk-level match would recover. Read from `results.json`
and `import.json` above, with no model call, the 153 break down as follows.

| Where the run's findings were | Misses |
|---|---|
| None on the issue's file; every one of these pull requests lists another issue in another file | 81 |
| On the issue's file, at a distance that puts the nearest finding within 3 lines of another listed issue of the same pull request | 47 |
| On the issue's file, which lists other issues, but not near any of them | 16 |
| On the issue's file, which lists no other issue | 9 |

Every one of the 153 is on a pull request that lists more than one issue (the
median is 4 per pull request, up to 14), and 88 of them posted exactly one
finding. Each listed issue is its own run of the whole diff, scored on that
issue alone, so a review that finds a different listed defect is scored as a
miss for this one. That is the set's design meeting a reviewer that posts one
to three findings, not an anchoring fault.

So the matching code is unchanged. Widening the tolerance to 10 lines would
turn 22 of these misses into hits, and in 13 of them the nearest finding sits
where another listed issue is, so it would credit one defect's finding to
another. Matching on the hunk would do the same wherever two issues share a
hunk. The `lineDelta` of the 9 on a file with no other listed issue is 4, 5,
5, 13, 14, 14, 36, 39 and 47: at most three are near enough for a wider
re-anchor to matter. Recovering the 81 and 47 needs a different protocol, one
review per pull request scored against every listed issue, which is a
benchmark run and has not been measured. The results file records the
distance to the nearest finding but not where each posted finding was, so this
table cannot say which listed issue a finding on another file matched.

| Refusal | Count |
|---|---|
| `unknown-licence` | 38 |
| `no-location` | 27 |
| `off-diff` | 26 |

`unknown-licence` refuses a whole pull request; `no-location` and
`off-diff` refuse one issue. The `off-diff` count is published so a reader
can count those issues as misses for a stricter figure.

| Fixture | Repository | Licence | Severity | Result | Line delta | Findings |
|---|---|---|---|---|---|---|
| `positive/ghost-pull-1-1` | Ghost | MIT | - | miss | 39 | 2 |
| `positive/ghost-pull-1-2` | Ghost | MIT | - | hit | 1 | 2 |
| `positive/ghost-pull-1-3` | Ghost | MIT | - | miss | 4 | 1 |
| `positive/ghost-pull-1-4` | Ghost | MIT | - | miss | 15 | 1 |
| `positive/ghost-pull-2-1` | Ghost | MIT | - | miss | - | 1 |
| `positive/ghost-pull-2-2` | Ghost | MIT | - | miss | 47 | 1 |
| `positive/ghost-pull-3-1` | Ghost | MIT | - | miss | 9 | 3 |
| `positive/ghost-pull-3-2` | Ghost | MIT | - | hit | 1 | 3 |
| `positive/ghost-pull-3-3` | Ghost | MIT | - | miss | 8 | 2 |
| `positive/ghost-pull-3-4` | Ghost | MIT | - | hit | 1 | 4 |
| `positive/ghost-pull-4-1` | Ghost | MIT | - | miss | 8 | 3 |
| `positive/ghost-pull-4-2` | Ghost | MIT | - | miss | 4 | 3 |
| `positive/ghost-pull-4-3` | Ghost | MIT | - | miss | 40 | 3 |
| `positive/ghost-pull-4-4` | Ghost | MIT | - | miss | 5 | 3 |
| `positive/ghost-pull-4-6` | Ghost | MIT | - | miss | 12 | 3 |
| `positive/ghost-pull-5-1` | Ghost | MIT | - | miss | - | 1 |
| `positive/ghost-pull-5-3` | Ghost | MIT | - | miss | - | 1 |
| `positive/ghost-pull-5-4` | Ghost | MIT | - | miss | - | 2 |
| `positive/ghost-pull-5-5` | Ghost | MIT | - | miss | - | 2 |
| `positive/ghost-pull-6-1` | Ghost | MIT | - | hit | 2 | 2 |
| `positive/ghost-pull-6-2` | Ghost | MIT | - | hit | 0 | 2 |
| `positive/ghost-pull-6-3` | Ghost | MIT | - | hit | 0 | 2 |
| `positive/ghost-pull-7-1` | Ghost | MIT | - | miss | 9 | 1 |
| `positive/ghost-pull-7-2` | Ghost | MIT | - | miss | 8 | 1 |
| `positive/ghost-pull-7-4` | Ghost | MIT | - | miss | - | 1 |
| `positive/ghost-pull-8-2` | Ghost | MIT | - | miss | 105 | 1 |
| `positive/ghost-pull-8-3` | Ghost | MIT | - | miss | - | 0 |
| `positive/ghost-pull-8-6` | Ghost | MIT | - | miss | - | 1 |
| `positive/ghost-pull-8-7` | Ghost | MIT | - | hit | 0 | 1 |
| `positive/ghost-pull-9-1` | Ghost | MIT | - | hit | 2 | 2 |
| `positive/ghost-pull-9-2` | Ghost | MIT | - | miss | 10 | 2 |
| `positive/ghost-pull-9-3` | Ghost | MIT | - | hit | 0 | 2 |
| `positive/ghost-pull-9-4` | Ghost | MIT | - | hit | 0 | 3 |
| `positive/ghost-pull-10-1` | Ghost | MIT | - | hit | 0 | 4 |
| `positive/ghost-pull-10-3` | Ghost | MIT | - | miss | 50 | 2 |
| `positive/ghost-pull-10-4` | Ghost | MIT | - | miss | 13 | 4 |
| `positive/ghost-pull-10-5` | Ghost | MIT | - | miss | 111 | 3 |
| `positive/ghost-pull-10-6` | Ghost | MIT | - | miss | 107 | 3 |
| `positive/ghost-pull-11-1` | Ghost | MIT | - | hit | 2 | 1 |
| `positive/ghost-pull-11-2` | Ghost | MIT | - | miss | - | 0 |
| `positive/ghost-pull-11-3` | Ghost | MIT | - | miss | 150 | 1 |
| `positive/ghost-pull-11-4` | Ghost | MIT | - | miss | 894 | 1 |
| `positive/ghost-pull-11-6` | Ghost | MIT | - | miss | 182 | 1 |
| `positive/ghost-pull-12-1` | Ghost | MIT | - | miss | 37 | 1 |
| `positive/ghost-pull-12-2` | Ghost | MIT | - | miss | - | 0 |
| `positive/ghost-pull-12-3` | Ghost | MIT | - | miss | 64 | 1 |
| `positive/ghost-pull-12-4` | Ghost | MIT | - | miss | 49 | 1 |
| `positive/ghost-pull-13-1` | Ghost | MIT | - | miss | - | 1 |
| `positive/ghost-pull-13-2` | Ghost | MIT | - | hit | 1 | 2 |
| `positive/aspnetcore-pull-1-1` | aspnetcore | MIT | - | miss | 174 | 1 |
| `positive/aspnetcore-pull-1-2` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-1-3` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-1-4` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-1-6` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-1-7` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-2-1` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-2-2` | aspnetcore | MIT | - | hit | 1 | 1 |
| `positive/aspnetcore-pull-2-3` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-2-4` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-2-5` | aspnetcore | MIT | - | miss | 4 | 1 |
| `positive/aspnetcore-pull-2-6` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-2-7` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-2-8` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-2-9` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-3-1` | aspnetcore | MIT | - | miss | 629 | 1 |
| `positive/aspnetcore-pull-3-2` | aspnetcore | MIT | - | miss | 8 | 1 |
| `positive/aspnetcore-pull-3-3` | aspnetcore | MIT | - | hit | 1 | 1 |
| `positive/aspnetcore-pull-3-4` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-3-5` | aspnetcore | MIT | - | hit | 3 | 1 |
| `positive/aspnetcore-pull-4-1` | aspnetcore | MIT | - | miss | 38 | 3 |
| `positive/aspnetcore-pull-4-2` | aspnetcore | MIT | - | miss | - | 3 |
| `positive/aspnetcore-pull-4-3` | aspnetcore | MIT | - | miss | 23 | 2 |
| `positive/aspnetcore-pull-4-4` | aspnetcore | MIT | - | miss | 54 | 2 |
| `positive/aspnetcore-pull-4-6` | aspnetcore | MIT | - | miss | - | 3 |
| `positive/aspnetcore-pull-4-7` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-4-8` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-4-9` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-4-10` | aspnetcore | MIT | - | miss | - | 3 |
| `positive/aspnetcore-pull-4-11` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-4-12` | aspnetcore | MIT | - | miss | - | 3 |
| `positive/aspnetcore-pull-4-13` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-4-14` | aspnetcore | MIT | - | miss | - | 3 |
| `positive/aspnetcore-pull-4-15` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-5-1` | aspnetcore | MIT | - | miss | 74 | 2 |
| `positive/aspnetcore-pull-5-2` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-5-3` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-5-4` | aspnetcore | MIT | - | miss | 5 | 2 |
| `positive/aspnetcore-pull-5-5` | aspnetcore | MIT | - | miss | 118 | 1 |
| `positive/aspnetcore-pull-5-6` | aspnetcore | MIT | - | miss | 100 | 1 |
| `positive/aspnetcore-pull-5-7` | aspnetcore | MIT | - | miss | 50 | 1 |
| `positive/aspnetcore-pull-5-8` | aspnetcore | MIT | - | hit | 0 | 1 |
| `positive/aspnetcore-pull-6-1` | aspnetcore | MIT | - | miss | - | 0 |
| `positive/aspnetcore-pull-6-2` | aspnetcore | MIT | - | miss | 10 | 1 |
| `positive/aspnetcore-pull-6-3` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-7-1` | aspnetcore | MIT | - | miss | 20 | 1 |
| `positive/aspnetcore-pull-7-2` | aspnetcore | MIT | - | hit | 0 | 1 |
| `positive/aspnetcore-pull-7-3` | aspnetcore | MIT | - | miss | 6 | 1 |
| `positive/aspnetcore-pull-7-4` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-8-1` | aspnetcore | MIT | - | miss | 381 | 2 |
| `positive/aspnetcore-pull-8-2` | aspnetcore | MIT | - | hit | 2 | 2 |
| `positive/aspnetcore-pull-8-3` | aspnetcore | MIT | - | miss | 67 | 1 |
| `positive/aspnetcore-pull-8-4` | aspnetcore | MIT | - | miss | 82 | 1 |
| `positive/aspnetcore-pull-8-5` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-8-6` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-8-7` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-8-8` | aspnetcore | MIT | - | miss | 425 | 2 |
| `positive/aspnetcore-pull-8-9` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/aspnetcore-pull-9-1` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-9-2` | aspnetcore | MIT | - | hit | 2 | 2 |
| `positive/aspnetcore-pull-9-3` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-9-4` | aspnetcore | MIT | - | hit | 1 | 2 |
| `positive/aspnetcore-pull-10-1` | aspnetcore | MIT | - | hit | 0 | 3 |
| `positive/aspnetcore-pull-10-2` | aspnetcore | MIT | - | miss | 5 | 2 |
| `positive/aspnetcore-pull-10-3` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-10-4` | aspnetcore | MIT | - | miss | - | 1 |
| `positive/aspnetcore-pull-10-5` | aspnetcore | MIT | - | miss | - | 2 |
| `positive/firefox-ios-pull-1-1` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-2` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-3` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-4` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-6` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-1-7` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-8` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-9` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-10` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-1-11` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-1-12` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-2-1` | firefox-ios | MPL-2.0 | - | hit | 0 | 2 |
| `positive/firefox-ios-pull-2-2` | firefox-ios | MPL-2.0 | - | hit | 3 | 2 |
| `positive/firefox-ios-pull-2-3` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-2-4` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-2-5` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-2-6` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-3-1` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-3-2` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-3-5` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-3-6` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-3-7` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-3-8` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-3-9` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-4-1` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-4-3` | firefox-ios | MPL-2.0 | - | hit | 2 | 1 |
| `positive/firefox-ios-pull-4-4` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-4-6` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-5-1` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-5-2` | firefox-ios | MPL-2.0 | - | miss | 13 | 3 |
| `positive/firefox-ios-pull-5-3` | firefox-ios | MPL-2.0 | - | hit | 1 | 2 |
| `positive/firefox-ios-pull-5-4` | firefox-ios | MPL-2.0 | - | miss | - | 3 |
| `positive/firefox-ios-pull-6-1` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-6-2` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-6-3` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-6-4` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-6-5` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-6-6` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-7-1` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-7-2` | firefox-ios | MPL-2.0 | - | miss | 14 | 3 |
| `positive/firefox-ios-pull-7-3` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-7-4` | firefox-ios | MPL-2.0 | - | hit | 2 | 3 |
| `positive/firefox-ios-pull-7-5` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-7-6` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-7-7` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-7-8` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-8-1` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-8-2` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-8-3` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-8-4` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-9-1` | firefox-ios | MPL-2.0 | - | hit | 1 | 4 |
| `positive/firefox-ios-pull-9-2` | firefox-ios | MPL-2.0 | - | hit | 3 | 4 |
| `positive/firefox-ios-pull-10-1` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-10-2` | firefox-ios | MPL-2.0 | - | miss | 14 | 1 |
| `positive/firefox-ios-pull-10-3` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-10-4` | firefox-ios | MPL-2.0 | - | failed | - | 0 |
| `positive/firefox-ios-pull-10-6` | firefox-ios | MPL-2.0 | - | miss | - | 2 |
| `positive/firefox-ios-pull-11-1` | firefox-ios | MPL-2.0 | - | hit | 1 | 3 |
| `positive/firefox-ios-pull-11-2` | firefox-ios | MPL-2.0 | - | hit | 1 | 3 |
| `positive/firefox-ios-pull-11-3` | firefox-ios | MPL-2.0 | - | hit | 3 | 4 |
| `positive/firefox-ios-pull-11-4` | firefox-ios | MPL-2.0 | - | hit | 0 | 4 |
| `positive/firefox-ios-pull-11-5` | firefox-ios | MPL-2.0 | - | hit | 1 | 4 |
| `positive/firefox-ios-pull-12-1` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-12-2` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-12-3` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-12-4` | firefox-ios | MPL-2.0 | - | miss | 11 | 1 |
| `positive/firefox-ios-pull-12-5` | firefox-ios | MPL-2.0 | - | miss | 16 | 1 |
| `positive/firefox-ios-pull-12-6` | firefox-ios | MPL-2.0 | - | hit | 1 | 1 |
| `positive/firefox-ios-pull-12-7` | firefox-ios | MPL-2.0 | - | miss | 19 | 1 |
| `positive/firefox-ios-pull-12-8` | firefox-ios | MPL-2.0 | - | miss | - | 0 |
| `positive/firefox-ios-pull-12-9` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-12-10` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-12-11` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-13-1` | firefox-ios | MPL-2.0 | - | hit | 0 | 2 |
| `positive/firefox-ios-pull-13-2` | firefox-ios | MPL-2.0 | - | miss | 4 | 1 |
| `positive/firefox-ios-pull-13-3` | firefox-ios | MPL-2.0 | - | miss | - | 1 |
| `positive/firefox-ios-pull-13-4` | firefox-ios | MPL-2.0 | - | miss | 196 | 2 |
| `positive/prefect-pull-1-1` | prefect | Apache-2.0 | - | hit | 1 | 1 |
| `positive/prefect-pull-1-2` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-1-3` | prefect | Apache-2.0 | - | miss | 217 | 1 |
| `positive/prefect-pull-1-4` | prefect | Apache-2.0 | - | miss | 177 | 1 |
| `positive/prefect-pull-2-1` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-2-2` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-3-2` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-3-3` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-3-4` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-4-1` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-4-2` | prefect | Apache-2.0 | - | hit | 1 | 1 |
| `positive/prefect-pull-4-3` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-4-4` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-5-1` | prefect | Apache-2.0 | - | miss | 36 | 1 |
| `positive/prefect-pull-5-2` | prefect | Apache-2.0 | - | hit | 0 | 1 |
| `positive/prefect-pull-5-3` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-5-4` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-5-5` | prefect | Apache-2.0 | - | miss | 724 | 1 |
| `positive/prefect-pull-6-1` | prefect | Apache-2.0 | - | hit | 1 | 3 |
| `positive/prefect-pull-6-2` | prefect | Apache-2.0 | - | hit | 1 | 2 |
| `positive/prefect-pull-6-3` | prefect | Apache-2.0 | - | hit | 1 | 2 |
| `positive/prefect-pull-6-4` | prefect | Apache-2.0 | - | hit | 2 | 3 |
| `positive/prefect-pull-6-6` | prefect | Apache-2.0 | - | miss | 225 | 1 |
| `positive/prefect-pull-7-1` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-7-2` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-7-3` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-7-4` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-7-5` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-8-1` | prefect | Apache-2.0 | - | miss | 65 | 3 |
| `positive/prefect-pull-8-2` | prefect | Apache-2.0 | - | miss | - | 2 |
| `positive/prefect-pull-8-3` | prefect | Apache-2.0 | - | miss | 5 | 2 |
| `positive/prefect-pull-8-4` | prefect | Apache-2.0 | - | hit | 1 | 3 |
| `positive/prefect-pull-9-2` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-9-3` | prefect | Apache-2.0 | - | miss | 6 | 1 |
| `positive/prefect-pull-9-5` | prefect | Apache-2.0 | - | miss | 8 | 1 |
| `positive/prefect-pull-10-1` | prefect | Apache-2.0 | - | hit | 0 | 3 |
| `positive/prefect-pull-10-2` | prefect | Apache-2.0 | - | miss | - | 3 |
| `positive/prefect-pull-10-3` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-10-4` | prefect | Apache-2.0 | - | miss | - | 2 |
| `positive/prefect-pull-10-5` | prefect | Apache-2.0 | - | miss | - | 1 |
| `positive/prefect-pull-10-6` | prefect | Apache-2.0 | - | miss | - | 3 |
| `positive/prefect-pull-10-7` | prefect | Apache-2.0 | - | miss | - | 4 |
| `positive/prefect-pull-10-8` | prefect | Apache-2.0 | - | miss | - | 3 |
| `positive/prefect-pull-11-3` | prefect | Apache-2.0 | - | miss | - | 0 |
| `positive/prefect-pull-12-2` | prefect | Apache-2.0 | - | miss | 93 | 1 |
| `positive/prefect-pull-12-3` | prefect | Apache-2.0 | - | miss | 19 | 1 |
| `positive/prefect-pull-12-4` | prefect | Apache-2.0 | - | hit | 3 | 2 |
| `positive/prefect-pull-13-1` | prefect | Apache-2.0 | - | hit | 0 | 1 |
| `positive/prefect-pull-13-2` | prefect | Apache-2.0 | - | miss | 37 | 1 |
| `positive/prefect-pull-13-3` | prefect | Apache-2.0 | - | miss | 101 | 1 |
| `positive/tauri-pull-1-1` | tauri | Apache-2.0 OR MIT | - | failed | - | 0 |
| `positive/tauri-pull-1-2` | tauri | Apache-2.0 OR MIT | - | miss | 10 | 2 |
| `positive/tauri-pull-1-3` | tauri | Apache-2.0 OR MIT | - | hit | 3 | 1 |
| `positive/tauri-pull-1-4` | tauri | Apache-2.0 OR MIT | - | miss | 24 | 1 |
| `positive/tauri-pull-1-6` | tauri | Apache-2.0 OR MIT | - | miss | 28 | 1 |
| `positive/tauri-pull-1-7` | tauri | Apache-2.0 OR MIT | - | failed | - | 0 |
| `positive/tauri-pull-1-8` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-2-1` | tauri | Apache-2.0 OR MIT | - | miss | 27 | 2 |
| `positive/tauri-pull-2-2` | tauri | Apache-2.0 OR MIT | - | hit | 1 | 1 |
| `positive/tauri-pull-2-3` | tauri | Apache-2.0 OR MIT | - | miss | 66 | 1 |
| `positive/tauri-pull-2-4` | tauri | Apache-2.0 OR MIT | - | miss | 8 | 1 |
| `positive/tauri-pull-2-6` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-2-7` | tauri | Apache-2.0 OR MIT | - | miss | - | 2 |
| `positive/tauri-pull-3-2` | tauri | Apache-2.0 OR MIT | - | hit | 3 | 1 |
| `positive/tauri-pull-3-4` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-4-1` | tauri | Apache-2.0 OR MIT | - | miss | 24 | 3 |
| `positive/tauri-pull-4-2` | tauri | Apache-2.0 OR MIT | - | hit | 2 | 2 |
| `positive/tauri-pull-4-3` | tauri | Apache-2.0 OR MIT | - | hit | 1 | 3 |
| `positive/tauri-pull-4-4` | tauri | Apache-2.0 OR MIT | - | hit | 3 | 3 |
| `positive/tauri-pull-4-5` | tauri | Apache-2.0 OR MIT | - | miss | 27 | 3 |
| `positive/tauri-pull-5-1` | tauri | Apache-2.0 OR MIT | - | hit | 2 | 1 |
| `positive/tauri-pull-5-2` | tauri | Apache-2.0 OR MIT | - | miss | - | 2 |
| `positive/tauri-pull-5-3` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-5-4` | tauri | Apache-2.0 OR MIT | - | miss | - | 2 |
| `positive/tauri-pull-5-5` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-5-6` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-5-7` | tauri | Apache-2.0 OR MIT | - | miss | - | 2 |
| `positive/tauri-pull-6-1` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-6-2` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-6-3` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-7-1` | tauri | Apache-2.0 OR MIT | - | miss | 39 | 1 |
| `positive/tauri-pull-7-3` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-7-4` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-7-5` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-8-1` | tauri | Apache-2.0 OR MIT | - | hit | 2 | 2 |
| `positive/tauri-pull-8-2` | tauri | Apache-2.0 OR MIT | - | miss | 4 | 1 |
| `positive/tauri-pull-8-3` | tauri | Apache-2.0 OR MIT | - | hit | 1 | 2 |
| `positive/tauri-pull-8-4` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-8-5` | tauri | Apache-2.0 OR MIT | - | miss | - | 2 |
| `positive/tauri-pull-9-1` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-9-2` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-10-1` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-10-3` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-10-4` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-10-5` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-10-6` | tauri | Apache-2.0 OR MIT | - | miss | - | 0 |
| `positive/tauri-pull-11-1` | tauri | Apache-2.0 OR MIT | - | miss | 36 | 2 |
| `positive/tauri-pull-11-3` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-11-4` | tauri | Apache-2.0 OR MIT | - | miss | - | 1 |
| `positive/tauri-pull-12-1` | tauri | Apache-2.0 OR MIT | - | miss | 5 | 2 |
| `positive/tauri-pull-12-2` | tauri | Apache-2.0 OR MIT | - | hit | 0 | 3 |
| `positive/tauri-pull-12-3` | tauri | Apache-2.0 OR MIT | - | hit | 0 | 2 |
| `positive/tauri-pull-12-4` | tauri | Apache-2.0 OR MIT | - | miss | 5 | 3 |
| `positive/tauri-pull-12-5` | tauri | Apache-2.0 OR MIT | - | miss | 11 | 3 |
| `positive/tauri-pull-13-1` | tauri | Apache-2.0 OR MIT | - | miss | 153 | 2 |
| `positive/tauri-pull-13-2` | tauri | Apache-2.0 OR MIT | - | miss | 93 | 2 |
| `positive/tauri-pull-13-4` | tauri | Apache-2.0 OR MIT | - | miss | 56 | 1 |
| `positive/tauri-pull-13-7` | tauri | Apache-2.0 OR MIT | - | miss | 156 | 1 |
| `positive/tauri-pull-13-8` | tauri | Apache-2.0 OR MIT | - | miss | 6 | 2 |

The set records no severity, so every severity is `-`. A line delta is the
distance from the issue's line to the nearest finding on its file, and `-`
when the run posted none there or did not complete.

### Caveats

One run per issue is a sample. Candidate-set agreement between two runs over
the same diff has measured 0.25 to 0.60 (see "Candidate set agreement"), so
every figure here moves between runs with no change to the plugin, and a
difference of a few fixtures is not a trend. The figures are not comparable to
the set's own leaderboard or to any vendor's published figure, which use their
own matching rules and review with the whole repository at hand. The figures
are goals, never gates.

### Keeping the set clean

The set is never tuned against. Imported items never enter the repository.
They are third-party code under their own licences, imported outside any git
working tree, and `CONTRIBUTING.md` rule 1 keeps real review data out.
Benchmark runs never reach the operator's store, because `recall` records
into a temporary store of its own. A published run directory is never edited
or removed, and a run with another plugin version, set version or mode is a
new directory beside it. No change to a prompt, policy, threshold or scorer
cites a benchmark item or figure as its reason.

## Reading the numbers

`review-voice evaluate` computes these from recorded runs and feedback, and
prints the basis alongside each value so a passing metric can be checked rather
than trusted.

A metric with no data reports **no data**, not a default. A reviewer that has
never run is not a reviewer with perfect compliance, and reporting 100% from
zero samples is how a dashboard starts lying.

Contract compliance is measured by running recorded output back through the
validator, not asserted from the fact that validation happened. If output ever
reaches the store by a path that skipped the gate, this is what notices.

### The rendered report

`review-voice evaluate --html` renders the same object `--json` prints as an
HTML fragment on stdout, and `--html --out <path>` writes a complete static
page instead (a directory gets `evaluation.html`; a missing parent is
created). `--json` with `--html` and `--out` without `--html` are bad
invocations, exit 2, checked before the store opens. `--since` and `--recall`
apply as they do to text and JSON.

The fragment has eight fixed sections, always present and in this order. First
the heading with the time it was generated and the window the recent rates
cover, then Gates, Goals, Reported, not scored (the three tables partition the
metrics, so no figure prints twice), Seconds by stage, Posted findings, Owner
labels, and Suppressions since approval. Every metric row prints its value,
mark, target and basis exactly as the text output does. A figure with no data
prints `no data`, never zero, and a section with nothing to show prints one
paragraph saying so and no table.

The fragment uses only `h2`, `h3`, `p`, `table`, `thead`, `tbody`, `tr`, `th`,
`td`, `code`, `details` and `summary`, with no attribute, no script, no style
and no link, the subset GitHub renders in a job summary, so the same bytes
work appended to `$GITHUB_STEP_SUMMARY` and saved in a file. The page `--out`
writes adds only a `<title>` and a stylesheet for table borders, loads nothing
and opens offline. Every string from the store or the configuration (a lane,
rule id, stage name, glob, severity or basis) is cut at 120 code points with
`...`, has its line endings replaced by spaces (a blank line would end the HTML
block GitHub renders and the rest of the cell would be read as Markdown), and
is then HTML-escaped, so a cut can never split an entity. Two renders of one
report are identical.

## Measuring opt-in simplification-pass cost

No token-cost figure is published for the opt-in simplification pass yet. Do
not infer one from latency or from a provider's context-window size. When the
pass runs, record the provider-reported counts in `--stages` under
`simplification-analyst` and, only when the analyst returned a non-null
candidate, `simplification-verifier`.

For each review, its observed incremental token cost is the sum of the
available `tokens` values for those two stage names. Keep missing provider
counts missing rather than writing zero. To report an offline measurement,
state the sample size, how many runs reached the verifier, which provider/model
was used, and a distribution (for example median and percentile) of observed
per-review sums. Compare runs of the same fixtures or diffs with the option off
and on when isolating the pass from ordinary-review variation.

## Running it

```bash
npm test                         # deterministic units - no model, no tokens
claude plugin eval evals/        # agent behaviour - costs tokens
```

CI runs the deterministic suite on every push. The eval suite runs nightly and
on the `run-eval` label, because it costs real money and a push-triggered eval
would burn it on typo fixes.
