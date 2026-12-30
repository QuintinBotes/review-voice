# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Each command is now a skill (`skills/<name>/SKILL.md`, and `commands/` is
  gone), the one form Claude Code, Codex and Muse all read. On Claude Code they
  are still called `/review-voice:<name>`. Claude no longer starts one of them by
  itself, except `review` and `draft-review`, which a workflow that includes a
  review runs; `draft-review` still posts only after the confirmation.

### Fixed

- The hook that holds Review Voice's agents to read-only git did nothing when
  the plugin folder had a space, or a symbolic link, in its path.

## [1.31.0] - 2026-12-22

### Changed

- The default `lenses.max_bytes` is 40000 bytes of checklist, up from 12000.
  Lens files shared with another reviewer run to about 4000 bytes each, so three
  of them firing on one change went over the old cap and failed the run.

### Added

- A lens label trigger holding a glob character (`*`, `?`, `[`, `{`) is matched
  as a glob, ignoring case, so `scope: *` fires on any scope label; any other
  label is still matched exactly.
- `lenses.directories` in trusted configuration names the folders team
  lenses are read from, in order (default `['.review-voice/lenses']`), so a
  repository can share one lens folder with another reviewer. On an id two
  folders use, the first wins and the other is skipped with its reason. A lens
  may also be written in the description and when format (`description`,
  `when.paths`, `when.labels`); its id is the file name and `pass`, `model`,
  `tools` and `effort` are ignored (docs/LENSES.md).
- A team policy repository: `identity.policy_source` (`owner/repo`), with
  `policy_ref` and `policy_maintainers`, read only from trusted configuration
  (the base commit, `--config`, `REVIEW_VOICE_CONFIG` or the Action input).
  `policy fetch`, run by the review driver and the slash command, reads its
  `policies/` and `lenses/` at the resolved commit, and takes it only when it
  is the merge of a pull request into that branch whose final head a
  maintainer who wrote none of it approved; otherwise
  the last approved commit stays. Its policies layer where locally approved
  ones did, its lenses join the repository's own (the repository's lens wins
  on an id clash), and the run records the commit. Exempt categories stay
  unsuppressible. `policy export <id> --pr --confirm` opens a `calibrate`
  proposal as one pull request there through the writer, and in team mode
  `policy approve` and `rollback` refuse (#594, ADR 0049, amending 0006 and
  0008).
- `queue.rank` ranks what a pass would review by risk instead of age: one read
  of each entry's file list with patches gives a score from production lines,
  decision points, sensitive paths, removed controls and age, weighted by
  `queue.rank.weights` (bad weights warn and keep their defaults), with the
  parts printed under each entry beside the mode a review would plan and the
  lenses it would select. No model is called; max reach is left out, as it
  needs the head tree. Ties fall to repository and number. Off by default
  (#593, ADR 0038 amendment).
- `review` returns the recorded result, with a `cached` note, when a completed
  run had the same inputs: the diff, the selected lenses and their versions,
  the approved policy versions, the mode and model per stage, the plugin
  version, the config and whether commands ran (a pull request review also needs
  the same head). It is then judged and posted as a new run would be. `--fresh`
  reviews again; `recall` and the benchmark always do. A run a stage did not
  complete, or a challenger did not judge, is not reused. In `thorough` mode
  the diff lane runs `review.samples` times (1 to 5; the default, 1, does not
  sample), candidates on
  one path within 3 lines merge, each carries `sample_agreement`, and the union
  is verified; agreement is evidence for the verifier, never a score. A lens
  precheck with `promote: true` turns each hit into a `source: precheck`
  candidate that still goes through verification, the challenge and the
  confidence floor. `recall --samples <k>` (and `plan --samples`) set the
  sample count, and the weekly `Recall` workflow runs a second pass with
  `--samples 2`, reporting recall with and without sampling side by side in the
  job summary and the artifact. `EVALUATION.md` explains the benchmark's `posted-elsewhere`
  misses: mostly findings on another listed issue of the same pull request, so
  the matching is unchanged (#597, ADR 0047). `review.sample_above` (a risk
  score above 0 and at most 1) makes any mode sample, at least twice, once the
  change's queue risk score reaches it; the plan JSON records
  `sampledByRisk` (#597, ADR 0047 amendment).
- Team lenses: versioned checklists under `.review-voice/lenses/` with trigger
  frontmatter (paths, added-line patterns, labels, structural signals) and an
  optional semgrep or fixed-string precheck (semgrep only with
  `static_evidence.enabled: true`). `review-voice lenses` selects them
  by code from the change at the base commit and writes `lenses.json`; more than
  `lenses.max_selected` (8) or `lenses.max_bytes` (12000) fails the review
  rather than trimming. The diff analyst must answer every selected lens in
  `lens_checks`, and `check-candidates --lenses` refuses a missing answer so the
  analyst is asked once more before the run fails. Candidates carry `lens_id`,
  `explain` shows lenses and answers, `evaluate --json` adds
  `precision_breakdown.by_lens`, precheck hits are `lens_signal` evidence, and
  `lenses export --format review|copilot|cursor|bugbot` writes them as other
  reviewers' rule files (#591, ADR 0044, docs/LENSES.md).
- Routing by pull request label and CODEOWNERS, with no model call. `diff --pr`
  keeps the pull request's labels in `files.json` from the read it already
  makes. Under auto, `review.mode_by_label` lets a label raise the mode but
  never lower auto's choice (first match; `--mode` and a configured
  `review.mode` win over every label, and the plan's reason names the label
  when it raised the mode); `review.lanes[].when.labels` wakes a lane; a lens's
  `triggers.labels` and `triggers.owners` now fire, the latter from CODEOWNERS
  at the base commit. `review.label_rules` names a label the changed paths
  imply and the pull request lacks in a local note, and with
  `writes.labels_enabled: true` (off by default) a confirmed post adds it after
  the review is sent (#592, ADR 0046).
- A change the approval cap holds for a person names who, by rule only.
  `review.human_review.route` lists routes that each match on paths, signals,
  labels or fired lenses and name owners (logins or `org/team`); the first
  match is the verdict's `escalation: { owners, rule }`, printed by the review
  report, the watcher and the Action job summary, and named in one posted line
  that gives the rule, never a path, and mentions nobody. With no route
  matching, `route_fallback: codeowners` names the CODEOWNERS owners, at the
  base commit, of the files that tripped the cap. With
  `writes.request_reviewers_enabled: true` (off by default) a confirmed post
  also requests them as reviewers, users and teams split (#596, ADRs 0012,
  0020).
- A team sees who is reviewing what, and pools what it learns.
  `review --pr --post`, with posting on, claims the head with a `review-voice`
  check run in progress, titled with the reviewer's login, and completes it
  when the review ends. `queue` reads it at each head it would review and lists
  another login's live claim as `CLAIMED claimed-by <login>`, skipped unless
  `--include-claimed`; a claim in progress longer than
  `queue.claim_ttl_minutes` (default 60) or a cancelled one is ignored, and a
  failed read is no claim. Creating a check run needs a GitHub App's token
  with `checks: write`; when GitHub refuses it (a personal or OAuth token), the
  claim is a `review-voice:claimed-by:<login>` label instead, removed when the
  review ends, and `queue` times it from the issue timeline's `labeled` event
  against the same TTL. `sync --team` records the posted reviews of every login in
  `identity.team_reviewers` and their outcomes in the local store, as
  `outcomes --recover` does for the Action's, so `evaluate` shows the same
  precision on every teammate's machine (#594, docs/adr/0048).
- The queue can wait for another reviewer, such as a review bot:
  `queue.wait_for_reviews_from` lists a pull request with no review from a
  listed login at its head as `WAITING` with the login named, until
  `max_wait_minutes` (default 90) after the head commit, then lists it for
  review with the note `waited-out`. The watcher records nothing for a waiting
  pull request, so each pass checks it again.
  `queue.skip.reviewed_at_head_by` skips what a listed login or a member of a
  listed team already reviewed at the head, in the configured states and
  sources; `approved_at_head_by` behaves as before. `queue --report` adds, per
  repository, how many team-requested pull requests touch mostly code the team
  does not own, from the owned share of `queue.relevance` (#593).
- A per-stage effort level: `review.efforts` (the `review.models` keys, values
  `low`, `medium`, `high`, `xhigh`, `max`) is passed to `claude` as
  `--effort <level>` and recorded as `effort` on the run's stage, beside its
  model. A stage on a configured external runner gets none. `plan` now
  enforces `review.effort_floor`: a stage below it, or with no effort set
  (the runner default is not known), is refused with exit 2 and the stage
  named, before any agent call, and is never raised; `agent --effort` is
  checked the same way. `evaluate` lists recorded runs below the effort floor
  in `below_floor`. With no `review.efforts` keys the runner command line is
  unchanged (docs/adr/0043) (#603).
- A per-stage model floor: `review.model_floor` (`default` and the
  `review.models` keys) and `review.model_order` (lowest first; a full model id
  ranks by the family word it contains). `plan` refuses a stage whose model is
  below its floor, or a model the order does not rank, with exit 2 and the
  stage named, so `review` stops before any agent call; the model is never
  raised. `agent --model` is refused the same way for its stage. The keys are
  read only from `--config`, an absolute `REVIEW_VOICE_CONFIG` or the base
  commit, never a checkout, which warns and ignores them. `evaluate` lists the
  recorded runs below the current floor (`below_floor` in `--json`).
  `review.effort_floor` is accepted and validated (enforced as #603 above
  describes). With none of the keys set
  nothing changes (docs/adr/0043) (#595).
- One-key labels and a precision gate (#599). `/review-voice:review` ends with
  one label line, and an answer such as `k d r s` records keep, dismiss,
  rewrite and skip for its findings in order; `feedback --quick` walks the last
  review's unlabelled findings the same way from stdin. `status` prints the
  labelled and unlabelled counts beside the strong fixed and dismissed
  outcomes. `evaluate --digest [--since 7d]` prints a short markdown digest:
  owner-accepted and strong-outcome precision, held findings promoted and
  cost per review. `evaluate --gate-against <previous.json> [--current <file>]`
  exits 1 when `owner_accepted_precision` fell more than 5 points against the
  previous release's record, inert below 50 labels, and the release workflow
  runs it on the records committed under `docs/evaluation/`. Amends ADRs 0029
  and 0040.
- `evaluate --baseline <login>` compares Review Voice with another bot
  reviewer, pull request by pull request: each posted finding and each of the
  bot's inline comments at the reviewed head, paired by path and line within 3,
  is only Review Voice, only baseline or both, and a reviewer's strong fix
  neither raised is neither but fixed (#550). Each pair carries its strong
  outcome, the table breaks down by a finding's lens when one is recorded, and
  `--json` gives the same figures. GitHub is read as `outcomes` reads it;
  nothing is stored or posted. `review.baseline_as_evidence: true` with
  `review.baseline_login` (both off by default) passes that bot's open comments
  on changed lines to the verifier as untrusted candidates, never as findings;
  a confirmed one posts as Review Voice's own, with every thread comment but its
  own source still checked for a repeat (#598).
- `evaluate --baseline <login> --unposted` also compares the runs that were
  recorded but never posted, so a team that reviews on demand only can still
  measure itself against another bot reviewer. Their pairs say local, carry the
  owner's label instead of a GitHub outcome, and a run at a head the baseline
  never reviewed is listed as not comparable rather than counted (#598).
- The Action runs a review on credentials other than an Anthropic API key: a
  Claude Code OAuth token (`claude-code-oauth-token`), or Amazon Bedrock,
  Google Cloud's Agent Platform or Microsoft Foundry through the new `provider`
  input, with the short-lived credentials the provider's own OIDC login step
  exports. The gate skips with a reason naming what it looked for when the
  chosen provider has no credential, as a fork run has none. The provider is
  the input alone: the review step clears any other selection, passes no
  Anthropic credential to a cloud provider, and fails a model the account
  cannot use instead of switching models. A cloud provider's agents run with
  `--bare`, as an API key's do. Defaults are unchanged (#544).
- A maintainer can ask the Action for a review of a given pull request with a
  `workflow_dispatch` trigger and a `pr` input (and `full` for a full review),
  including a pull request from a fork, which its own event leaves unreviewed
  because forks get no secrets. A fork's pull request is reviewed from its diff
  and files with `REVIEW_VOICE_NO_COMMANDS=1`, so none of its code runs with the
  job's secrets. See docs/ACTION.md, "Asking for a review" (#551, #543).
- GitHub Enterprise Server (3.9 or later) and GHE.com data-residency hosts. The
  API host is `GITHUB_API_URL`, which the Actions runner sets and an operator
  sets locally, never anything from the pull request; unset, it is still
  `api.github.com`. Reads, the GraphQL query, the review and the reply go to
  that host with the token and to no other, a redirected answer from another
  host is refused, `gh auth token` is asked for that host's token, and
  `origin` matching and the watcher's clone follow its web host
  (docs/adr/0002) (#545).
- `review.human_review.dependency_review` (off by default; `low`, `moderate`,
  `high` or `critical`): when a pull request changes a lock file or dependency
  manifest, `review --pr` reads GitHub's dependency review for its base and
  head, and an added or bumped runtime dependency with an advisory at or above
  that severity raises the change for human review, so the review comments
  rather than approves and the human-review note names the GHSA id. Lock files
  are excluded from the diff, and whether a version is vulnerable is a fact
  from an advisory database, not something to read from it. Licences the
  change adds, and a dependency change the check could not read (a 403 or 404
  from GitHub, a branch review), are a local note only; with the setting off
  nothing is read or said (docs/adr/0012, #546).
- `evaluate` reports `reviewer_findings_missed` and `online_recall`: a
  defect a listed reviewer raised inline after Review Voice's review, on lines
  the review read, that the author then fixed (the lines changed and the
  thread was resolved or agreed, ADR 0029's strong rule), and that the review
  did not post. `outcomes` reads these from the comments it already reads,
  classes each as `also_posted`, `held`, `rejected` or `never_raised` with the
  stage and lane, and writes nothing to GitHub. Reported, not scored: a human
  comment is not ground truth (#550).
- A trusted local comparison report can supply revision-matched API compatibility, performance and clone-pair evidence (#567, #570, #571).
- Optional local SCIP indexes resolve changed definitions to references by identity. Co-change history can suggest additional companion files for verification (#568, #569).

- `outcomes --recover` records the reviews the Action posted as runs, read from
  GitHub, before the usual outcome check, so the owner's replies, resolutions
  and dismissals of what the Action posted become outcomes, precedent and
  decisions a tool can read. The Action keeps its store on the runner, so
  nothing it posted could be followed from a developer's machine. A review by
  a login in the new `outcomes.recover_from` (default `github-actions[bot]`)
  whose inline comments read as findings becomes a run; a review already
  recorded, or with no finding comment, is skipped, so a second run records
  nothing twice. No reply is offered under a recovered thread
  (docs/adr/0042, #529).
- A change to a contract another repository consumes is checked against that
  repository. `review.linked_repositories` names them; `symbols` looks up each
  declaration the change removes, renames or re-signs with GitHub code search
  in the linked repositories that are also in `repositories.include`, at most
  six searches per review, and lists the hits in `symbols.json` as `linked`
  for the analyst and verifier, so a consumer broken next door can be raised
  on the changed line. A linked repository outside the allowlist is never
  read; no credential, a failed search or a spent budget leaves a note and the
  review goes on. Linked consumers never count toward reach (docs/adr/0026,
  docs/adr/0009) (#548).
- A static evidence command can name the LCOV or Cobertura XML coverage
  report it writes, as `static_evidence.commands[].coverage`. Each line the
  change added or modified that the report lists as executable with no hits
  becomes an `uncovered_line` signal, which the analyst may cite and the
  verifier may check a "not tested" claim against, and which is never a
  finding on its own. A report that is missing, older than the run,
  unparsable, outside the directory the command ran in, or from a command
  that failed gives no signal and records why as `coverageInconclusive`, so it
  is never read as zero coverage. `evidence` takes `--diff-file` for the
  changed lines, and the review driver passes it (#547).
- `conventions` reads the rule files a repository keeps for another reviewer:
  `REVIEW.md`, `.github/copilot-instructions.md`,
  `.github/instructions/*.instructions.md`, `.cursor/BUGBOT.md`,
  `.cursor/rules/` and `.cursorrules`, each with its own kind. They come from
  the same trusted ref and budget as the other convention files. A nested
  `REVIEW.md` or `BUGBOT.md`, and a Copilot or Cursor rule with `applyTo` or
  `globs`, is offered only when the change touches its scope, and is listed
  under `skipped` otherwise. Their severity, exclusion and count instructions
  are not applied, and a warning says so (#552).

### Fixed

- `validate-output` checks the content of a finding whose format fails but whose
  severity and `path:line` can be read, so the editor's one retry sees every
  violation. A line it cannot read says its content was not checked (#624).
- `conventions` reads a `CONTRIBUTING.md` in any directory the change touches,
  as the review command says, and not only at the root or in `.github/` (#623).
- When `origin` is on another host than the configured API, `config`, `diff`,
  `thread`, `follow-ups`, `review`, `reply` and `relevance` name that host and
  the `GITHUB_API_URL` to set instead of asking for `--repository`, and a 401
  from api.github.com names the setting too (#620).
- `challenge` reads the whole verdicts in a reply whose outer JSON is broken,
  names a field put in an object of its own, and lets a relaunched
  challenger's verdict replace the refused one before it, with a note. Two
  sound verdicts for one finding are still refused (#621).
- `evaluate --baseline --unposted` marks a never-posted run with no findings as
  local, so the baseline's comments at its head no longer read as compared with
  a posted review.
- Files with a `.gen.<ext>` suffix, such as a router's `routeTree.gen.ts`, are
  classed as generated instead of source, so a missing patch for one no longer
  raises complexity or asks for a human reviewer (#585).
- A verified security, authorization or authentication finding the verifier
  judged `severity_fit: right` is held at the analyst's requested tier instead
  of being raised to blocking (#588).
- A candidate that makes the same point as another reviewer's comment in other
  words was posted: `check-candidates --thread` only linked it with
  `possibleRepeatOf` (kind `thread`), and the verifier could say "repeat" only
  in its free-text reason. The verifier now answers `is_repeat: true`, and
  `score` holds such a candidate in a new `repeats` list (gate `repeat`), which
  `record --held` and the Action record as `repeat` held entries, and which
  the owner can post with `--promote` when the mark is wrong. The mark is
  read only on a candidate linked to a `thread` comment, and never holds a
  security, authorization, authentication, data_integrity or trust_boundary
  finding. `check-verification` refuses an `is_repeat` that is not a boolean
  (#586).
- A candidate whose anchor was still refused after its lane re-anchored it
  stopped the whole review with exit 7, so one model mistake failed the job
  (QuintinBotes/memory#149). The candidate is now dropped and held as
  `unverified` with the reason, the review goes on with the rest, and the
  report says how many were dropped. A malformed candidate file still stops
  the review (#553).
- A rerun of the Action's job ("Re-run jobs") kept the first attempt's cache
  key, so it restored that store and never saved its own: what the rerun
  posted was forgotten by the next run. On review-voice-e2e#2 a third attempt
  approved over a finding the second had posted. The run attempt is now part
  of the key (#541).
- The Action says in the job log, not only in the summary, when it skipped a
  review (no Anthropic API key, as on a fork pull request), when the head moved,
  and when CI was pending so the verdict was not posted. A green skip read as a
  review that ran, and a held review's one log line read as an approval that
  failed to post (#533).
- The Action never approves. An approval from a workflow token was refused
  with a 422 in a repository that does not let GitHub Actions approve pull
  requests (GitHub's default), which failed the job and dropped the review's
  findings, so only clean changes got a red check. A review that would approve
  is now posted as a COMMENT with its findings and summary line, as
  `verdict.never_approve` does, and a person approves (#535, #554).
- A pull request whose largest source file GitHub sent no patch for (too large
  to diff) was approved with that file unread. On review-voice-scratch#3 a
  40,007-line source file went unread under "No problems found". A changed
  source file with no patch, or a file list cut at GitHub's limit, now raises
  the change for human review, so the review comments rather than approves,
  and the human-review note names the file (docs/adr/0012, #536).
- A re-review that read only the commits since an earlier review approved
  over that review's important findings when the new commits did not touch
  their lines. On review-voice-scratch#1 a push that changed only `ci-mode.txt`
  mapped to APPROVE with both important findings still open, and on GitHub
  that approval would replace the tool's own request for changes. An
  incremental or interdiff review now follows the earlier findings through the
  outcome rules, read-only, and comments rather than approves while a blocking
  or important one is still open or cannot be told (#534).
- `outcomes` matched a posted finding to its comment by line, and on the live
  API the list of a review's comments has no `line` or `original_line` (only
  `position`), so no finding was ever matched and nothing was recorded for a
  run it knew about. The lines now come from the pull request's own comment
  list, by comment id, and `outcomes --recover` reads that list too, so it
  finds the Action's reviews (#531).
- Posting from the Action no longer fails after the review was paid for. The
  thread re-check before posting asked `GET /user` whose token it was, and the
  Action's `github.token` is a GitHub App installation token, which `/user`
  refuses with 403 ("Resource not accessible by integration"). In GitHub
  Actions that refusal now means the token acts as `github-actions[bot]`, which
  the re-check, the thread's own-comment filter and the earlier-review lookup
  use; outside Actions the refusal is still an error (#525).
- A configured command that was stopped (a timeout, an abort or an output
  overflow) now always reports status `null`, as `spawnSync` did. A shell that
  outlived the group kill could report its last command's SIGKILL as its own
  exit, 137, which a caller reading `status !== null` would take as a command
  that finished. The stop is still reported as the error (#512).
- The Action leaves its own running job out of the CI it reads for the verdict
  (`REVIEW_VOICE_OWN_CHECK_RUN`, set from `job.check_run_id`). That job is a
  check run on the head and is always in progress when the verdict runs, so CI
  was never green: every clean review ended `wait` and the summary said no
  review was posted. The summary now says the review ran and only its verdict
  is waiting on CI, and the log carries one line with the verdict, the
  findings, the cost and the time (#508).
- A refusal in the post stage that still fails the Action's job is printed as
  an `::error::` annotation with its reason, not only the help hint that
  exit 2 adds. The `post exited` note now reads the refusal's reasons as text
  instead of their JSON (#507, #525). The one-line verdict in the log says
  `2 findings` and `review posted false`, so a count of findings is not read as
  a count of posted reviews (#525).
- The Action's store cache is keyed per pull request, so two pull requests
  reviewed at once no longer restore the same store and each save one without
  the other's records. A pull request's first run still starts from the newest
  store of any pull request (#509).

## [1.30.0] - 2026-11-26

### Added

- `evaluate calibration --stability <k>` re-verifies a fixed set of labelled
  candidates k times with no cache and reports per-candidate confidence min,
  max and standard deviation, and the share of candidates whose gate decision
  flips across runs under the current and a proposed threshold set. It prints
  k times the candidate count as the model calls it will make, and refuses
  above `evaluate.stability_max_calls` (default 200) without `--confirm`
  (#484).
- `queue.relevance` and a `relevance --pr <n>` command: a deterministic check
  (CODEOWNERS share, paths, added-line patterns, authors, keywords) that skips
  team-only requests that do not concern the team, and with `discover` lists
  unrequested matches as report-only `SURFACE` entries that `watch` never
  reviews or posts. Off by default (#483).
- Outcomes of the tool's own posted findings become precedent at retrieval
  time: a strong `dismissed` counts as a dismissal and a `fixed` as an
  acceptance, weighted by who decided it, so owner and repository alignment
  can fall below neutral and the owner-precedent gate can fire. No new rows
  are written, so deleting the outcomes unlearns them. `explain` marks each
  learned precedent `source: outcome`, and `status` prints the learned
  accepted and dismissed counts and the categories with net negative learned
  precedent. (closes #480, docs/adr/0039)
- A stored score breakdown records the verifier's verdict and the gate that
  held it as data: `verified` and `premisesVerified` (null when there is no
  verification) and `gate`, a code naming the one rule that held the candidate
  (null when eligible), written by every rejection branch in scoring and by
  the policy, correction, absence, repeat, anchor, citation, question-cap and
  challenge holds. `gateOf` and the lists read `gate`; a breakdown stored
  before it keeps the prose reading. `rejectedBecause` and everything posted
  are unchanged. (#485, docs/adr/0041)
- The evidence-verifier may return `material`, `material_reason` (at most
  300 characters) and `severity_fit` (`right` or `too_high`): whether a
  reasonable author would change code, what breaks and for whom, and whether
  the tier fits, judged after `verified` and never by lowering
  `technical_confidence`. Absent fields mean material. On a verified claim,
  `material: false` at minor or nit holds the finding in `belowGate` with
  `gate: materiality` and the verifier's reason, promotable with
  `score --promote` as the other below-gate entries are; at important or
  blocking, `material: false` or `severity_fit: too_high` reports it exactly
  one tier lower, with the severity reason saying why. A security,
  authorization, authentication, data integrity or trust boundary finding is
  never held for materiality, only lowered that one tier. The verification
  schema, `check-verification` and `score` refuse a non-boolean `material`,
  an overlong `material_reason` or an unknown `severity_fit`. (#479,
  docs/adr/0037)
- `evaluate calibration --labels <file> [--thresholds <yaml-or-json>]
  [--repository <o/r>] [--text]` measures stored score breakdowns against a
  human-labelled set (`{run, candidate_id, label}` with TRUE,
  TRUE-NOT-WORTH, PARTLY, FALSE or UNCHECKABLE): precision by
  verifier-confidence band and by category with Wilson 95% lower bounds,
  verified and verifier-rejected candidates apart; eligible findings per
  review and holds by reason under the recorded thresholds and, with
  `--thresholds`, under a proposed set re-applied through the scorer's own
  gate logic (breakdowns lacking a needed field count under
  `notReapplicable`); a materiality 2x2 where `material` is recorded (`n: 0`
  while none is); and a rejection audit of false rejects. Malformed labels
  exit 2 naming the entry and field; unmatched labels are listed, never
  counted. `evaluate label-sample --out <file> --n <k> --seed <s>` writes a
  blank labelling sheet from a seeded stratified draw (band crossed with
  verified-or-rejected) that a filled sheet returns to `--labels`
  unchanged. Holds are bucketed by the recorded `gate`, the verdict is the
  recorded `verified`, and a held candidate keeps the category and claim
  stored with it (older breakdowns fall back to the prose, and a run stored
  before held candidates were recorded reports category `unknown`). Neither
  subcommand reads the network, calls a model or writes the store: both open
  it read-only, an absent store is an empty report, and a store older than
  the code exits 2. (#481, docs/adr/0040)

### Changed

- Verifier confidence stops acting as a fine-grained truth gate.
  `review.confidence_threshold` and `review.minor_confidence_threshold` now
  default to 0.7 at every tier instead of 0.8 at blocking and important and
  0.7 at minor and nit (a cross-family relabel found two false findings in the
  0.50 to 0.70 band, so the floor is 0.7, not lower); both keys still override the
  defaults, with the minor floor still clamped to at most the main one, so
  setting 0.8 and 0.7 reproduces the old floors. A category no suppression
  may reach keeps 0.8 at every tier, or the configured main floor when that
  is higher. The analyst-only floor stays 0.7, and the verified suggested
  fix still needs its own 0.8, or the configured main floor when that is
  higher, so the lower finding floor does not loosen what repair text renders
  as verified.
- A non-question claim the verifier verified, gated on its own confidence,
  no longer has to clear the numeric final score: it is held back only when
  owner alignment is below neutral, the rule a question already used, and
  is then listed in `belowGate` as `gate: owner-precedent`, promotable as the
  score gate's entries were. The
  final and anchored scores are still computed and reported, and the
  anchored shadow is read through that owner gate. Analyst-only candidates
  keep the numeric final-score gate. (#479, docs/adr/0037)
- A recorded run now keeps the category, claim and failure mode of every scored
  candidate, not only the eligible ones. Held candidates are stored with
  `held: true` and never stand for a posted finding, a feedback id or the
  candidate-set agreement. `record --candidates` still accepts a list without the
  mark (#486).

### Fixed

- The git calls outside the diff and conventions paths (`score`'s deleted-file
  check, `record`'s held-line read, the review driver, worktree and config
  reads, citation and reproduction checks, and the evaluate, recall and
  benchmark paths) now end at a SIGKILL timeout with capped output, so a stalled
  git no longer hangs them. Each keeps its degrade-on-failure behaviour. A guard
  test fails when a new git call lacks a timeout (#502). The `doctor`
  tool probes, the `gh auth token` read and the Windows `taskkill` call are
  bounded the same way, and the guard now covers any synchronous child-process
  call, not only git.
- Git reads in the diff and conventions path now run through the async
  runner `evidence/run.ts` uses. The timer ends git's process group (the whole
  tree on Windows) while git is still unreaped, so a group id another process
  has since reused is never signalled, and a fetch or ssh under a timed-out git
  no longer outlives it on Windows. A normal exit sends no group kill, and the
  same bounds, degrade-to-missing and partial-clone warning apply. The diff
  structure, conventions, scope planning and carry chains, the `TreeReader`
  interface, and their CLI entries are async to match (#493).
- `git cat-file` reads are bounded (one 120 s bound for the structure
  step's `--batch`, 30 s per blob for trusted-tree convention reads),
  and git runs in its own process group so the bound holds when a lazy
  fetch over ssh in a partial clone is the process holding the pipes.
  A timed-out batch reports its files unmeasured and a timed-out blob
  reads as unreadable; a timeout in a partial clone names it once on
  stderr. (#482)
- After a conflicting replay, added lines a kept-whole interdiff hunk took
  from the base are shown as context when the pull request's own diff does
  not add them and the base added them between the two merge bases, with
  the hunk recounted and the files still in the patch named in the scope
  detail. Such a line could take an anchor that GitHub then refuses at
  posting (422), because it is not in the pull request diff. A line the
  reviewed head deleted and the head restores stays an addition, so the
  withdrawn deletion still shows. (#477)
- The remaining git calls in the diff and conventions path (commit
  checks, `check-attr`, `diff`, `merge-tree`, `ls-tree`, the prior-review
  fetch) run through the same bounded, group-killed runner: 10 s for a
  commit-exists check, 60 s for the rest. A timeout degrades as that
  call's failure already did. Ctrl-C while one blocks still cannot kill
  the detached group, because a synchronous call runs no signal handler
  (documented in `git-exec.ts`). (#487)

## [1.29.2] - 2026-11-26

### Fixed

- A comment on another file rejects the candidate as a repeat only when it
  names both the candidate's file (any case) and one of its symbols and shares
  enough wording, the same bar as a comment on its own lines. A match on the
  file or the symbol alone keeps the candidate. Every comment naming the file
  or a symbol, at any distance and anchored or not (review bodies and
  conversation comments too), is handed to the evidence verifier as
  `possibleRepeatOf.alsoNaming`, best overlap first under a byte budget, with
  `alsoNamingOmitted` counting any left out, so it can reject a root-cause
  repeat and quote the comment. A file name only counts when it ends there:
  `Child.tsx.bak` is not `Child.tsx` (#488).
- The CI heads-up lines in a review body are checked against the thread: a
  failing check is left out when a comment from another reviewer or a bot
  contains every word of its name as a whole word, bar generic ones (check,
  job, ci, status, workflow, run, build, test, tests) and short words such as
  "pr" included, so "get under the PR size limit" hides "Check PR size" and
  "size" alone does not. Only heads-up lines in comments by the tool's own
  login are ignored; another author's count. A line left with no check is
  dropped.
  `--recheck-thread` applies both rules to comments added since the run, and
  refuses with `thread-changed` (#488).

## [1.29.1] - 2026-11-23

### Fixed

- Step 6 of the review command now passes `--verdicts` only the step 3b
  second-pass report, not the evidence-verifier's output, which `record`
  refuses (#475).

## [1.29.0] - 2026-11-20

### Added

- `record-post --run <reviewRunId> --event APPROVE|COMMENT|REQUEST_CHANGES
  --url <review url> [--review-id <id>]` records a review that was posted
  outside `post` (for example by an orchestrator through the GitHub API). It
  writes the same attempted and sent audit rows `post --confirm` writes, in
  one transaction, so `carry` reports `priorVerdict` and
  `changeRequestStands` for it. An unknown run or event, a blank url or an
  invalid review id exits 2; recording the same run and url again is a
  no-op. (closes #473)

### Fixed

- `check-intent --summary` no longer lists template boilerplate in
  `uncovered`: paragraphs made only of blockquote lines, lines that are one
  emphasis span, or list items that are a single link, and a closing one-line
  footer that starts with an emoji, a flag or "Generated with". Prose that merely
  contains a link or emphasis is still listed. (closes #471)

## [1.28.0] - 2026-11-20

### Added

- `check-intent --summary` adds `uncovered`: description paragraphs that no
  kept statement quotes. Headings, short lines, HTML comments, fenced code and
  tables are skipped, and each description body is split on its own. A caller
  can reuse an earlier intent only when `dropped` and `uncovered` are both
  empty. (closes #468)

- `thread.json` carries the pull request `title`, and the intent extractor
  reads it from there instead of needing it pasted into its prompt. Older
  thread files without `title` still work. (closes #469)

- `carry` reports `priorVerdict`, the review event this store recorded for
  the source run's post (null when it was never posted from this machine), and
  `changeRequestStands`: true when that event was REQUEST_CHANGES, at least one
  important or blocking finding is carried and nothing was settled or held
  back; false otherwise; null when `--thread` was not given. (closes #470)

### Fixed

- `record --held` and `carry-candidates --held` accept the raw entries that
  `check-candidates` (`droppedAsRepeat`, including repeats of unanchored
  comments) and `score` (`belowGate`, `rejected`) emit, mapping them to
  repeat, below-gate and refuted held entries before validation. Entries
  already in held shape are unchanged. (closes #467)

- `check-candidates` refuses a `category` that `score` cannot map, and `score`
  keeps a requested `nit` for an unmapped category instead of raising it to
  the middle tier. (#465, closes #464)

- The nightly Eval workflow skips with a warning when no API key is
  configured, instead of failing every night. (#466)

## [1.27.0] - 2026-11-18

### Added

- The evidence-verifier may return `narrowed_claim` and
  `narrowed_failure_mode` when only part of a claim holds. `score` carries the
  narrowed text into `eligible[]` (as `restatedByVerifier`, after any
  corrections), and `challenge` shows the challenger the narrowed text, so a
  refuted or untraced sub-claim is not posted. (#456, closes #451)

- `check-intent --summary <path>` writes `{ valid, dropped, widened, kept,
  removed }` as JSON, so a caller can tell whether intent reuse dropped
  anything without parsing stderr. (#456, closes #454)

### Fixed

- `check-candidates` collects every malformed field of every candidate,
  including an unknown `severity`, and prints them all, so one analyst re-run
  fixes them together. (#456, closes #452)

- An `outside-hunk` anchor whose number is a line of `diff.patch` that maps to
  an unchanged file line now says so, and that `line` is a file line, not a
  patch line. (#456, closes #453)

- `post` looks up a stale request-changes review only when the verdict is not
  an approval that will post. (#456, closes #455)

- `check-verification --candidates` runs the same correction check as `score`:
  a `wrong` that is not in the candidate's claim, failure mode or evidence
  exits 2 with the candidate id, the correction and the nearest sentence, while
  the verifier can still be re-asked. Both commands match ignoring case and
  whitespace breaks; a dropped or changed word still fails. (#459, closes #457)

- `contradictions` must be a list of strings. A `{wrong, right}` entry is
  refused with a pointer to `corrections`, the schema types the field, and the
  evidence-verifier instructions show one example of each side by side.
  (#459, closes #458)

- `check-verification` and `score` apply chained corrections the same way,
  through one shared routine: each correction matches the text the earlier
  ones left. (#462, closes #461)

- The absence check matches the absent name as a whole identifier, so
  `__future` is no longer found inside `__future__`. On a working-tree search,
  a hit on the finding's own anchor does not count when the diff shows that
  line was added. (#448, closes #447)

- A context anchor whose nearest change is a pure deletion is refused with a
  pointer to the deletion site, which is a valid anchor, or to the
  `stale-consumer` form. (#450, closes #449)

- `check-intent` reads each cell of a Markdown table row as its own unit, as
  it reads a list item; a quote spanning two cells is still refused. The
  analyst files a weakened sandbox, confinement or isolation boundary as
  `security`, even when the change was made for robustness. (#443, closes
  #441, #442)

- `score --severity <id>=question` says a question is not a tier and names
  `--as-question <id>` (plus `--allow-unverifiable --owner-note` for an
  unverified finding). The review skill names `--as-question` beside
  `--promote`. (#440, closes #439)

- The head-moved procedure names the full `diff.patch` for `score`,
  `challenge` and `record` on a carried run, and says not to run
  `check-candidates` on the merged set. The concise editor keeps a finding's
  conditional ("would", "if", "when") and keeps an example as an example.
  (#446, closes #444, #445)

## [1.26.0] - 2026-11-16

### Added

- `review --base <ref>` reviews `HEAD` of the checkout against its merge base
  with `<ref>`, with the same stages and output as a `--pr` review. Both
  commits are read from git, and the configuration and conventions come from
  the merge base, as for a pull request. Nothing is read from GitHub: the
  thread is empty, follow-ups and carry do not run, and there is no verdict or
  post. The run is recorded with no pull number. `--post`, `--since`, `--full`
  and `--no-recheck-thread` are refused with `--base`, as is `--base` with
  `--pr`; `queue` gets no `--base`. The README also lists every command, the
  hosts it reaches and what it sends. (#414, closes #410, #411)

### Fixed

- `config resolve` creates a missing `--dir` (mode 0700), so a slash command
  pull request review needs no `mkdir`. A `--dir` that exists and is not a
  directory is still refused. (#370, closes #369)

- The absence check looks up only a name the claim says is absent. A name is
  tied to an absence phrase as its subject, so a symbol the claim says is
  present no longer contradicts the one it says is absent, and a claim whose
  absence phrases have no named subject looks nothing up. (#401, closes #381)

- The challenge stage names the directory and head commit to read the code in
  (`challenge --emit-prompts --cwd --head`), checks every `decisive_evidence`
  reference against the head and holds the finding as `challenge-partly` when
  a file or line is missing or a quote is not there, and states a question
  confirmed with `answered: true` at `minor`. (#402, closes #373, #393, #392)

- `score` lists every rejection in the new `rejected[]` list, with missing
  context listed under `unverified`, says why a proposed fix is withheld
  (`withheld`), and measures the reach of a touched file from its own hunks
  only. A verification entry with `verified: false` no longer warns that it
  was not piped in. (#403, closes #383, #379, #382, #384)

- Diff signals read a script without an extension by its shebang, `.exec(` in
  JavaScript and TypeScript is `unsafe` only bare or on a child-process
  module, a new file is measured by its densest declaration, and `**/evals/**/*.md`
  is a default test path. `diff --base` fills `refs` and `mergeBase`,
  `context` prints `claudeCodeVersion`, and `score` and `retrieve` take
  precedents only from the reviewed repository and `repositories.include`.
  (#404, closes #375, #387, #389, #386, #376)

- The plugin's agents are held to read-only git: a PreToolUse hook denies any
  Bash call from one of them that is not a read-only git subcommand without
  shell syntax. The review skill and commands agree with each other and with
  what the commands do (`checked.json`, the lanes, `also_at`, the stage
  names, and the GitHub state the verifier cannot read). (#405, closes #391,
  #374, #377, #378, #380, #385, #388, #390, #371, #372)

- `check-intent` keeps a section answer followed by a thematic break, and
  matches the same short answer under several headings to the heading the
  extractor named, else the one sharing the most words with the statement.
  (#407, closes #406)

- The evidence-verifier is told the `required_context_missing` entry shape,
  and `check-verification` names an offending entry with an example. The
  review skill describes the question gate as `score` applies it, with its
  confidence floor of 0.5. (#413, closes #408, #409)

- `concise-editor` declares `Read` alone, as a subagent cannot be started with
  no tools. The evidence-verifier may return `corrections` that `score`
  applies before the editor sees the finding. Every command that reads agent
  output reads the JSON out of a reply with prose or a code fence around it,
  and `challenge --post-narrowed <id>` posts a `partly` verdict's narrowed
  claim. (#419, closes #415, #416, #417, #418)

- A different defect on the same line keeps its novelty, so it is no longer
  held by the score gate, and `challenge` names a verdict field placed outside
  `verdicts` and gives the shape it wants. (#422, closes #420, #421)

- After `score --severity <id>=<tier>`, `severityReason` drops the hint that
  the requested tier was not applied. `/review-voice:draft-review` always
  posts with `--recheck-thread`, so a finding someone else raised while the
  review ran is refused instead of posted again. (#425, closes #423, #424)

- The review skill always passes the head checkout to
  `challenge --emit-prompts`, so a `--base`, staged or working-tree review
  run from another directory names the right place to read the code.
  (#428, closes #427)

- `score` gates a finding at the floor of the tier it is reported at, keeps
  an unverified security, authorization or authentication claim at the
  requested tier, and attaches a `suggested_patch` only behind a rendered fix.
  `validate-output` refuses an "or" or "nor" the scored finding does not use
  (`unbacked_connective`). `record` prints what it stored and refuses the
  evidence-verifier's output passed as `--verdicts`. A fix direction must name
  what it acts on. (#437, closes #429, #430, #431, #432, #433, #434, #435,
  #436)

## [1.25.0] - 2026-11-13

### Added

- Every APPROVE Review Voice sent is followed to an outcome: reverted, changes
  requested or survived, or a weaker one (merged at another head, pending,
  closed, open, unknown). Outcomes are stored in `approval_outcomes`, read with
  GETs to allowlisted repositories and one typed revert search, and silence
  before `outcomes.approval_window_days` (default 14) ends is pending, never
  survived. `evaluate` reports `approvals_tracked` and `approval_escape_rate`
  with a Wilson 95% upper bound, `--json` breaks it down by mode, complexity,
  independence and origin, `watch` follows approvals each pass, `outcomes
  --approvals` runs the check on demand, and `status` warns once the bound
  passes `outcomes.approval_escape_warn` (default 0.05) over at least 30
  settled approvals. A full `purge` removes the outcomes. No GitHub write and
  no verdict change. (#332, ADR 0036)

- `score --as-question <id>` turns a verified minor or nit into a question and
  posts it past the gate or suppression that held it, as `--promote` does and
  with its checks. The score records `ownerQuestion`, `record` keeps it and
  `explain` shows it. Blocking and important findings, unverified ones and
  existing questions are refused; an owner question is not counted by the cap
  of two questions; a nit raised this way is still checked against
  `verdict.min_posted_tier` as a nit. (#363, closes #361)

- `review.minor_confidence_threshold` (default 0.7) is the confidence floor
  for a verified finding whose tier is minor or nit, with
  `--min-minor-confidence` on `score`. `review.confidence_threshold` (0.8)
  stays the floor for important and blocking findings and for every category
  no suppression may reach. A minor floor above the main one is clamped to it,
  and the rejection reason names the floor that applied. Measured over three
  recall runs: key-bug recall 0.80 (0.73 to 0.86) against 0.76 (0.73 to 0.77),
  clean silence 1.00 in both. (#367, closes #343)

- `docs/EVALUATION.md` gains an External benchmark section: one run of 1.24.1
  over 302 fixtures imported from the Qodo PR-Review-Bench set, with the raw
  files under `docs/benchmarks/` and a test that keeps the section equal to
  them. Key-bug recall 0.19, causal-line hit 0.41. (#365, #366, closes #285)

### Changed

- The default for verified minor and nit findings moves from 0.8 to 0.7
  confidence (see Added). Set `review.minor_confidence_threshold: 0.8` to keep
  the previous gate. (#367)

### Fixed

- `/review-voice:review --pr` and `/review-voice:draft-review` read one trusted
  configuration, not the checked-out pull request head. `review-voice config
  resolve` runs the driver's resolution once and writes the resolved copy with
  a `trusted-config.json` bound to it by SHA-256; every stage command reads it
  through the new global option `--trusted-config <dir>`. The file never
  confers operator authority: a flag or checkout source is refused, and an
  operator file only when the process already holds that absolute
  `REVIEW_VOICE_CONFIG`. (#362, closes #357)

- A challenger that names, as the corrected line, the line a finding is
  already on holds that finding as `challenge-partly` instead of refusing the
  whole review. (#364)

- The macOS reproduction sandbox has a deny-default profile, a notify probe
  judged from outside that fails closed, and a check that records a run that
  leaves System V IPC objects as not run. macOS still reports no confinement
  mechanism and runs no reproductions, until each run has an identity or
  environment of its own. (#347, closes #321)

## [1.24.1] - 2026-11-12

### Added

- `recall --runs <n>` runs every fixture n times, each in a store of its own,
  and reports each rate as the mean with its lowest and highest run. Every
  positive that missed records `lostAt`, the stage that lost its finding, and
  every fixture records the verdict its run reached. `evaluate --recall` reads
  both shapes of the results file. (#356, closes #338, #339)

- `review.first_party_paths`, a list of globs read from the trusted
  configuration, names paths that are never classified as a vendored
  dependency. It lifts only that class. (#358, closes #351)

### Fixed

- The diff no longer leaves changed files out silently. It reports how many of
  the changed files were excluded and the count for each reason, on stderr, in
  the stored run, in `explain` and in the scope block's `Not checked` line,
  which names no path. A file git reports as binary is left out as binary
  whatever its name, and a follow-up never calls a file covered that no
  earlier review read. (#358, closes #351)

- `record --stages` accepts a stage without the figures nobody measured.
  `seconds`, `toolCalls`, `filesRead` and `tokens` may each be left out and
  are stored as not measured; `evaluate` leaves an unmeasured stage out of its
  median and p95 and counts it, and the shallow-read warning is not raised on
  a file count nobody recorded. A figure that is given must be a number of
  zero or more. (#354, closes #352)

- A fixture or benchmark item whose patch renames a file without changing it,
  or by case only, builds. (#359, closes #355)

### Changed

- The recall fixtures carry the context a reviewer needs and may name more
  than one accepted anchor for a finding, so a correct finding is not scored
  as a miss and a careful reviewer has nothing true to report about the
  fixture itself. (#353, closes #340, #341)

## [1.24.0] - 2026-11-11

### Security

- `redact()` replaces a secret where it stands in its match. It used to search
  for the secret's text inside the match, so `postgres://postgres:postgres@db`
  kept its password while the count said it was redacted. Every pattern now
  runs in linear time with no length cap, and a token or a mask of several
  million characters no longer overflows the stack. A connection string with a
  password and no user is redacted. (#342)

- Untrusted text reaches the terminal without its control sequences.
  Reproduction output kept them, and `explain` printed a held reason copied
  from it, so pull request code could write to the reviewer's clipboard
  through OSC 52. One cleaner now runs where pull request code's output is
  captured, where a command shows a stored record, and on the CLI's own
  streams, where JSON keeps its data as escapes. The Linux sandbox no longer
  exposes terminal devices. (#344)

- `runners:` is honoured only from the operator's own configuration, and every
  hop states where its configuration came from, so `watch` and the reviews it
  launches never honour a reviewed repository's runner block. (#346)

### Added

- Verifier reproductions. With `reproduction.enabled: true` and a runner, a
  thorough review has the verifier write a reproduction for each blocking or
  important finding, and `reproduce` runs it in a throwaway copy of the head
  under Linux namespaces, behind a probe. One that does not fail holds its
  finding as `reproduction-did-not-fail`, outside the categories no
  suppression may reach. macOS runs none. Off by default. (#323, #330,
  closes #283)

- A cross-family runner. `runners.codex` or `runners.gemini`, an argv list in
  the operator's configuration, can run the second pass and the challenger on
  another model family, and `runners.use` names the family each challenge runs
  on. A configured challenger that cannot run holds its findings and caps the
  event at COMMENT; nothing falls back to Claude. Such a hold outlives every
  incremental review and ends on a full review, or when the pull request stops
  changing the file. Every run records the family that ran its second pass and
  its challenge, and `evaluate` reports rates by family. (#346, closes #284)

- `review-voice import-benchmark` turns one downloaded public benchmark set
  into recall fixtures outside the repository, offline, with a manifest and a
  closed list of refusal codes. The run itself is not part of this release.
  (#335, part of #285)

- `review.linked_issues: true` lets the intent extractor quote the GitHub
  issues a pull request description closes, as a second untrusted source
  beside the description: closing keywords only, at most five issues, redacted
  and capped. Off by default. (#331, closes #286)

- Static evidence reads SARIF 2.1.0 from any tool that writes it, through one
  adapter: the tool's own message, rule id, level, path and line. Every
  adapter's output is masked and redacted whole before any cut. (#349,
  closes #287)

- `review-voice reply --pr <n>` previews, and with `--confirm` posts, one
  templated reply where a person asked a question under one of this tool's own
  inline comments. The text is rendered by code from the recorded run; no
  model runs. (#336, closes #288)

- `verdict.never_approve_paths` and `verdict.only_approve_paths` hold an
  approval by changed path, and `verdict.held_queue: true` lists the findings
  a review held, with the command that would post each one. Off by default.
  (#334, closes #289)

- `evaluate --json` prints one report object, including each approved
  suppression's record since its approval, and `evaluate --html` renders it as
  a static page that loads nothing. (#333, closes #290)

- `verdict.min_posted_tier` posts only verified findings at or above a tier,
  outside the categories no suppression may reach, and never approves over a
  finding above a nit that it withheld. `verdict.reading_guide: true` adds a
  collapsed list of changed files ranked by measured structural signals. Off
  by default. (#329, closes #291)

### Fixed

- A verified finding above a nit that the confidence gate held no longer ends
  in an approval: the review comments. (#348, closes #337)

- `record` refuses a stages file it cannot read and names the problem, warns
  when the analyst read few of the changed files, and checks held lines at the
  head. (#325, closes #316, #320, #322)

- An untraced stale comment's rejection names the route to post it. (#324,
  closes #317)

- An unknown key inside a config section warns like a top-level one. (#326,
  closes #318)

- `check-intent` finds a short answer's heading past a template comment or
  under a bold label. (#327, closes #319)

### Changed

- `docs/agent-handoffs/approval-confidence/` holds specs S25 to S29, the
  approval confidence program. (#328)

## [1.23.0] - 2026-11-09

### Added

- `review.suggestions: true` lets a verified fix post as a GitHub suggestion
  block that the author commits in one click. A candidate may carry a
  `suggested_patch` of at most five added lines ending at its anchor. The block
  renders only when the verifier verified the fix at the bar the prose fix
  meets and the head still reads the original lines; otherwise the prose posts
  alone and the preview names the reason. A suggestion that stands at a later
  head records the finding as `fixed`. Off by default. (#301)

- `verdict.evidence_block: true` ends every inline comment with a collapsed
  Evidence block built only from the recorded run: the verifier's verdict, the
  challenger's decision and any anchor move, the references it cited, a static
  check that flagged the same line, and convention text that the cited
  document really contains. `verdict.evidence_block_precedents: true` adds how
  many retrieved owner precedents favoured the finding. Every recorded string
  is flattened and shown as inline code. Both are off by default. (#314,
  closes #282)

- `review-voice worktree add --dir <dir> --head <commit>` and
  `worktree remove --dir <dir>` make and remove the same safe detached
  checkout of a head that the review driver uses. (#298)

### Fixed

- `/review-voice:review --pr <n>` runs static evidence and the second-pass
  verifier in a worktree of the pull request's head, not in whatever the
  person has checked out. (#298, closes #293)

- A stop signal reaches a running configured command at once. Static checks,
  their version commands and the second-pass verifier run through one
  asynchronous spawner, so the driver's SIGINT and SIGTERM handler kills the
  command's process group and removes the head worktree, and a standalone
  `evidence` or `verify` exits 130 or 143 without leaving its command
  running. (#299, closes #277)

- The GitHub Action prints why a review stopped as one `::error::` annotation
  in the job log, its first line only, capped and escaped. `docs/ACTION.md`
  says the API key must be created inside a workspace. (#313)

### Changed

- The CLI's commands moved out of `cli.ts` into one module each under
  `src/cli/`, with no change in behaviour. (#302 to #310)

- `docs/EVALUATION.md` gives the fixture recall and review latency measured on
  1.22.0, and says this repository runs no workflow on the maintainer's API
  key. (#300, #312)

## [1.22.0] - 2026-11-08

### Security

- `review --pr` no longer reads `.review-voice/config.yaml` from the checked-out
  head, which the pull request's author controls. It resolves one configuration
  for the whole run: `--config <path>`, else an absolute `REVIEW_VOICE_CONFIG`,
  else the file at the pull request's base commit (copied into the run
  directory, mode 0600), else the built-in defaults. The base-branch fallback
  for a clone without the base commit reads `refs/remotes/origin/<branch>`
  and only when `origin` is the repository under review. `.review-voice/**`
  and `.github/workflows/**` stay sensitive whatever `sensitive_paths` says.
  The report records the source and notes a head that changed the config.
  (#269)

- The GitHub Action's `config` input no longer copies a file over the
  checkout, which under the `pull_request` event is the pull request's own
  copy. A repository-relative path is read from the pull request's base commit
  and passed as `--config`; the base lacking the file runs the defaults with a
  summary note, a missing base commit stops the step, and any spelling that is
  not a plain relative path stops it too, so no link or alias can reach the
  head's copy. A file outside the repository is set through an absolute
  `REVIEW_VOICE_CONFIG` in the job's `env`. (#278, closes #243)

- A review that could not run on a change that removed a control is
  `failed_closed`, whatever the change's size. (#292, closes #265)

- A pull-request review reads its conventions (`CLAUDE.md`, `AGENTS.md`, skills
  and rules) from the base commit, through `conventions --ref`, never from the
  checkout, which in the GitHub Action is the pull request's own head; with no
  readable base it reads none and says so. (#294, closes #275)

- Configured commands (static checks, their version commands and the
  second-pass verifier) run with a minimal environment, `PATH`, `HOME`,
  `LANG`, `LC_ALL`, `TMPDIR`, `CI` and `TERM`, plus the names a repository
  lists under `static_evidence.env_passthrough` or
  `verification.env_passthrough`, so the author's code a command runs no longer
  receives `GITHUB_TOKEN`, `ANTHROPIC_API_KEY` or `REVIEW_VOICE_*`. It is
  environment scrubbing, not filesystem isolation. A verifier that
  authenticates with an API key variable must now list it. (#295, closes
  #279)

### Added

- `review --config <path>` names the configuration file for a whole run. (#269)

- `verdict.never_approve: true` turns every APPROVE into COMMENT, leaving
  approval to a person; REQUEST_CHANGES and the needs-rerun hold are unchanged,
  pending CI never makes such a head wait, and the watcher settles a CI recheck
  queued before the setting was turned on. (#245)

- Every recorded run can carry its provenance: the origin (`driver`,
  `interactive`, `watch` or `action`), an independence label derived from it,
  the plugin and Claude Code versions, the cost mode and the active approved
  policy rows. `record` takes `--origin`, `--claude-version` and `--mode`,
  `review` takes `--origin`, `watch` passes its own, and `explain`, `status`
  and the review report print a `Provenance` line. Each stage's timing gains
  the token count its agent calls reported. (#246)

- A review that cannot complete now says so with a shape: `failure.mode` is
  `failed_open` or `failed_closed` by the change's assessed risk (unknown risk
  fails closed), the report prints the facts it established, one
  `review_failed` audit event is written and no run is recorded. The watcher
  records `failed-open` and `failed-closed` heads, caps them like other
  failures and lists them with `queue --settled`. (#256)

- A `retention` block (`runs_days` 30, `audit_days` 180; `0` or `null`
  disables) is enforced by each `watch` pass and by `purge --runs
  [--before <date>]`: run directories by age, with failed runs kept twice as
  long, and audit events except the posting records, which stay until purged.
  `purge` refuses an option it does not know, a missing or impossible date,
  and a runs directory that is a symbolic link; without a date it keeps a run
  directory changed in the last ten minutes, so a running review survives.
  `PRIVACY.md` now describes `runs/`, `clones/` and both retentions. (#256)

- Every positive fixture names the added line of its causal change
  (`expect.line`), and `src/evaluate/fixtures.ts` builds a fixture into a
  two-commit git repository from its patch, with hunk headers recounted and
  the pre-image reconstructed from context, so a review can be run against
  the fixture suite. (#257)

- `review-voice recall --fixtures <dir>` runs every scored fixture through the
  review pipeline against a local stand-in for GitHub, in a temporary data
  directory with repository commands switched off, and writes `results.json`
  with key-bug recall, causal-line hit and clean silence; `evaluate --recall
  <file>` reports the three as goals. A fixture marked `harness: skip` and a run
  that failed are counted and kept out of every denominator. (#258)

- `evaluate` reports p95 review seconds, median and p95 review cost over
  costed runs, the challenge hold rate from `scores[]`, and the posted fixed
  and dismissed rates over a rolling window (`--since <Nd>`, 30 days by
  default), each with its basis; `evaluate --json` adds a `stage_seconds` map.
  `status` warns when more than 20% of at least ten strong outcomes in the
  window are dismissals. (#259)

- An approved policy now does something. Every recorded finding carries a
  rule id (`category:lane[:blocker_class]`), proposals compile by rule id and
  write a structured `suppressions` list, approved policies load as layers
  when a store is given, and `score` holds a matching verified candidate as
  `policy-suppressed`, listed in `suppressed[]` with its rule and policy
  version, held once by the driver, shown by `explain`, and still postable
  with `--promote`. A suppression can never reach `security`,
  `authorization`, `authentication`, `data_integrity` or `trust_boundary`,
  under any spelling, and a run records the policy versions `score` loaded.
  `evaluate --json` adds `posted_breakdown.by_rule`. (#260)

- A strong dismissal on the pull request is calibration evidence. The
  deciding login is recorded, the owner's own reject reply counts even on a
  review posted under the owner's credential, and `calibrate` proposes one
  suppression per rule scoped to the directory its dismissals share
  (`path:<dir>/**`), stored as one policy row per scope with its own
  versions; `policy show` and `policy rollback` take `--scope`. A teammate's
  dismissals are evidence but can neither activate nor veto a rule, a
  dismissal counts once however it was recorded, and a rule that cannot be
  approved is listed under `blocked[]` instead of joining a row. (#261)

- A candidate that restates a static-analysis signal (same file, within two
  lines, echoing the tool's message and the names it quotes) is held as
  `restates-tool` instead of posted twice, visibly in `explain`. The evidence
  report names every configured check that did not run and why: a command
  the shell cannot find or run is `unavailable`, and under
  `REVIEW_VOICE_NO_COMMANDS` every command is listed with `skipped`, from
  the driver, `evidence` and `verify` alike. A check may name a `version`
  command whose sanitised first line is recorded. Every configured command
  runs in its own process group, reaped when it returns, with a timeout it
  cannot trap. (#263)

- With `verdict.scope_block: true`, a posted review ends with a collapsed
  block, built from the recorded run alone, that names the head, scope and
  mode, the origin and independence, the stages, the static checks that ran
  or did not, the symbol files not finished, and counts of the claims not
  posted by reason, followed by the same facts as JSON in an HTML comment.
  `record` stores what the checks did through `--evidence` and `--symbols`;
  `explain` prints it. The block sits outside the idempotency key, carries
  only counts of held claims, never the human-review note or a carry reason,
  and names models only with `verdict.scope_block_models: true`. (#264)

- `files.json` carries `structure.removedControls`: the control-like lines
  a change removed from production source, each a lexical lead of one of five
  kinds (a guard whose condition names an authorisation, validation or limit
  word; a throw, raise or return naming a refusal; an access-control decorator;
  a middleware registration naming a control; one element of an allowlist),
  anchored on the new-side line it stood before, with a removed line that is
  added back anywhere in the diff netted out as a move. A production file the
  change deletes is read from the base and scanned too. The analyst treats an
  entry as a lead that needs the head searched for a re-established check, and
  the verifier confirms the control is absent before verifying such a claim.
  (#266)

- The changed-symbol context tells production hits from test hits using the
  configured `test_paths`: `references`, `referenceCount` and
  `downstreamFiles` count production code only, and `testReferences` names
  the tests that mention a symbol, so the analyst knows which tests to read
  for the adequacy check. `symbols --head <ref>` records each new
  declaration's `callers` and `callerCount` at the head, matched as whole
  identifiers, or `callersInconclusive` when there is no head, the budget
  ends or the search fails; the driver passes the head when the clone has it,
  and a declaration with one caller is a lead for one maintainability nit.
  (#267)

- The configured static checks run in the pull request's head worktree, the
  tree the analysts read, while the configuration that names them still comes
  from the base commit: `evidence --cwd <dir>` moves only where the commands
  spawn, the report records that directory, and `check-candidates` resolves
  a tool's absolute paths against it. Before this the checks ran in the
  caller's checkout, usually the base, so a diagnostic the head introduced was
  never there to hold a candidate. A configured command now runs on the
  author's files with the reviewer's environment, as ADR 0003 always said it
  would; owners who list commands should read its amended paragraph. (#268)

- A lane can be eligible because the change shows a risk signal, not only
  because it is long: `when.signals` names any of `removed-controls`,
  `risk-markers`, `type-escapes`, `branch-growth` and `size-crossing`, and the
  lane wakes when a listed signal has an entry within its `paths` or an
  explicitly set line minimum holds. `files.json` carries
  `structure.riskMarkers`, the added lines of four lexical kinds (`new-route`,
  `lock-or-async`, `string-built-query`, `unsafe`). Two specialist analysts
  ship off by default, `security-analyst` (`sec_`) and `concurrency-analyst`
  (`cc_`), with their checklists and blocker classes, shown as commented
  entries in the example configuration; the verifier defines the classes.
  `plan` picks `thorough` in `auto` mode when a control was removed, and
  `human_review.structure.removed_controls: true` holds approval when one
  was. (#270)

- The GitHub Action is ready for the GitHub Marketplace, with a description,
  an author and branding, and a README section that is what the listing
  shows. It gains `fail-open` (default `false`): a `failed_open` review passes
  the job, a `failed_closed` one never does, and a report that does not parse
  strictly never passes. Reviews it runs are recorded with the origin
  `action`. The Claude Code default moves to 2.1.319. (#278, closes #271 and
  #272)

- `check-candidates --files` and `score --files` accept a finding about a file
  the change deletes, which cites a line of the base copy and posts in the
  review body since the file has no new side. (#292)

- `verify --cwd <dir>` runs the second-pass command in another directory, with
  the diff path and both refs resolved where it was invoked; the driver runs
  the second pass in the pull request's head worktree, so it judges the code
  under review rather than the caller's checkout. (#294, closes #275)

### Fixed

- A second-pass verifier that answers without reading the finding on its
  stdin is no longer reported as did-not-run. It could exit before the
  finding was written, and the failed write (EPIPE) threw its verdict away.
  (#297)

- After a conflicting replay, a conflicted file's interdiff is the diff between
  the reviewed head and the current head with the base's own edits taken out,
  matched by content and position rather than by context overlap, so an
  already reviewed hunk is never re-emitted and a new hunk is never dropped.
  An inherited edit that shares a hunk with the author's is removed from that
  hunk; an edit both sides made to the same lines is kept whole and named in
  the scope note. (#253, closes #235)

- `record` refuses an empty `--base` or `--head`, and a flag with no value,
  with exit 2 instead of storing a run with no head. (#248, closes #236)

- `check-intent` keeps a QA quote that starts with a task-list marker
  (`[ ] ...`), which it used to drop as not occurring in the description.
  (#249, closes #237)

- The watcher's lock waits out a port that is busy for a moment before
  calling it foreign, so two watchers racing for a port an unrelated
  connection briefly holds no longer both give up. (#252, closes #250)

- Every patch the review reads is taken with three context lines explicitly,
  so hunk boundaries no longer follow the user's `diff.context`. (#254, closes #251)

- A change that only deletes a guarded file is reviewed: the slash command no
  longer stops at an empty reviewed set when `structure.removedControls` lists
  entries, the driver passes the manifest to `check-candidates` and `score`,
  and a verified finding about the deleted control requests changes instead of
  failing the run at the lanes stage. (#292, closes #265)

### Changed

- A `Recall` workflow runs the fixture recall weekly and on demand with the
  repository's API key, writing the figures to the job summary. (#280, closes
  #273)
- In the driver tests, a repository's configuration is committed at the base
  commit rather than written into the working tree. (#269)

## [1.21.1] - 2026-11-03

### Fixed

- `score` accepts an empty verification file when there are no candidates and
  writes an empty `eligible[]`, so a review with no findings runs `score`,
  `validate-output` and `record` like any other. With candidates, an empty
  file is still refused. (#232)

## [1.21.0] - 2026-10-31

### Added

- `check-candidates --apply-patch-lines` moves a candidate whose line is
  really a `diff.patch` line number to the new-file line it names, when that
  is an added line of the same file, prints one note per candidate moved, and
  lists `kept` on stdout. (#227)

### Fixed

- When `check-candidates` rejects a line that is a `diff.patch` line number of
  the same file, the reason now says which new-file line it is and to use it.
  (#227)

- `record --held` warns on stderr, and still records the entry, when a held
  entry's path is in neither `--files` nor `--candidates`, or its line is past
  the end of the file in the working tree: a later `--held-from` run could not
  match it. (#226)

- On an interdiff or incremental scope, `diff` assesses complexity and the
  human-review note over the files that scope reads, so a follow-up that edits
  one documentation file is no longer flagged for a sensitive path an earlier
  commit changed. The verdict still caps the pull request through its prior
  runs (ADR 0012, sticky). (#225)

## [1.20.0] - 2026-10-29

### Fixed

- A question the verifier rejected (`verified: false`) with confidence below
  0.5 that its gap is real is no longer eligible: it is held in `belowGate`
  with `gate: confidence` and a threshold of 0.5, and `--promote` still posts
  it. A question with verified premises at 0.5 or above is asked as before
  (ADR 0016). (#219)

- `score`'s `eligible[]` and `belowGate[]` entries carry `confidenceSource`, so
  a caller need not join them back to `scores[]`. (#220)

- A test keeps the evidence-verifier brief's `fix_verdict` values, the
  verification schema's and the CLI's identical. They already agreed. (#221)

- `check-intent` keeps a quote under four words whenever it is a whole sentence
  or list item of the description, not only a whole line, and records the
  heading of the section it sits in as context. A heading or a bare label is
  still dropped. (#222)

## [1.19.0] - 2026-10-29

### Added

- `review --pr <n> [--repository <owner/repo>] [--mode <mode>] [--post]
  [--no-recheck-thread] [--expect-head <sha>] [--out <dir>] [--since <sha>]
  [--full] [--json]` reviews one pull request end to end. It walks a fixed stage table, calling the
  existing command for every step and check and launching each agent through
  the confined runner in a worktree of the head, with base copies and history
  of the changed files on disk. A refused agent output is relaunched once, and
  a second refusal stops the run with exit 7 and nothing recorded. An
  unchanged scope carries the earlier run. The head is checked again before
  `record` (exit 3), and `--expect-head` names the head the caller expects.
  The head checkout runs no repository code: hooks, LFS filters, fsmonitor and
  submodules are off. The worktree is removed on every exit, SIGINT and
  SIGTERM included. `--post` posts through `post` and its guards, re-reading
  the thread first unless `--no-recheck-thread` is given.
  `REVIEW_VOICE_NO_COMMANDS=1` skips the static evidence and second-pass
  commands. Recorded stages now keep each agent's model, one per call, and its
  cost. In `fast` mode a challenger's corrected line cannot land on an
  unchallenged nit. Fixes #207. (ADR 0022)

- A composite GitHub Action (`action.yml`) runs `review` for the pull request
  that triggered the workflow, posts only when `post: true` and the repository
  config allow it, skips cleanly for forks and a missing key, and refuses
  `pull_request_target` on the head (ADR 0031). `docs/ACTION.md` explains it.

- `watch [--once] [--interval <dur>] [--post] [--mode M] [--max N] [--json]`
  builds the queue and handles each entry in turn: a new head is reviewed by
  `review` in a partial clone under `watch.workspace` (default
  `<data directory>/clones`), a recorded run gets its verdict and, with
  `--post`, is posted through `post` with the thread re-read first, a CI-capped
  COMMENT is re-checked and approved once CI is green, and a skip is recorded.
  A new `watch_heads` table keeps one row per head, written after the action
  returns, so a head that was posted, carried, skipped or held is never handled
  again and a failed head is retried up to `watch.max_attempts_per_head`
  (default 2). Each pass then follows outcomes for at most 20 pull requests
  with a review sent in the last 7 days, and prints one line per entry and the
  totals. Only one watcher runs per data directory: a second exits 2 naming the
  watcher's pid. The lock is a listening socket on a 127.0.0.1 port derived
  from the data directory (`watch.lock_port` overrides), so the system frees
  it when the watcher dies and there is no stale lock; another program on that
  port also exits 2, naming the setting. `watch.interval` (default `2h`) and
  `watch.post` set the defaults.
  `queue` leaves out heads the watcher settled and prints exactly what it did
  before while the table is empty. Each review runs as its own process group
  with `--recheck-thread` when posting, and is killed, and recorded as failed,
  after `watch.review_timeout` (default `45m`, at most `6h`) or when the
  watcher is interrupted: SIGTERM to its process group, then SIGKILL 10 seconds
  later, or at once when the review itself exits. Git lock files older than ten minutes in a clone are removed before a
  review. The config is copied atomically to `<data directory>/watch-config.yaml` and read
  again every pass, so turning posting off or removing a repository from the
  allowlist applies from the next pass. Each review gets `--expect-head` and,
  unless `watch.run_repository_commands: true`, `REVIEW_VOICE_NO_COMMANDS=1`.
  `status` shows the watcher's heads by status and the five newest, and
  `queue --settled` lists the heads it left for a person; `queue` uses
  `watch.max_attempts_per_head` too. (ADR 0027)

- `REVIEW_VOICE_CONFIG=<absolute path>` makes every command read that config
  file instead of `.review-voice/config.yaml`; a relative path warns and is
  ignored. `watch` sets it to its own config for each review it starts, so a
  workspace clone's config, which is repository content, never decides
  posting or the allowlist. (ADR 0027)

- `plan --files <files.json> --diff-file <diff.patch> [--mode]` prints the
  stage plan a cost mode resolves to: which review stages run and on which
  model. `fast`, `standard` and `thorough` follow the table in the spec, and
  `auto` picks `fast` when no production source changed (tests, documentation,
  generated files and configuration such as YAML, JSON, TOML, `.env` and
  lockfiles do not count; `.github/workflows/` does), `thorough` when
  complexity is high or more than 150 production lines changed, and `standard`
  otherwise. Verification always runs, and a finding above a nit always gets a
  challenge. `review.mode` and `review.models` in `config.yaml` set the default
  mode and a model per stage; an unknown value warns and is ignored. (ADR 0025)

- `docs/WATCHER.md` specifies Review Voice as a watcher and reviewer that runs
  end to end without a host: a `review` driver with a confined headless agent
  runner, configured analyst lanes, an independent challenge before posting,
  cost modes, a `queue` and `watch` with per-head state, configurable verdict
  policies, outcome tracking for posted findings, team profiles and a GitHub
  Action. ADRs 0021 to 0031 record the decisions.

- `outcomes [--repository <owner/repo>] [--since <Nd>] [--json]` follows each
  inline comment Review Voice posted to an outcome and stores it in a new
  `finding_outcomes` table. `fixed` (the anchored lines changed and the thread
  was resolved or the author agreed) and `dismissed` (a rejecting reply, or the
  owner's `dismiss`) are strong; `resolved`, `outdated`, `open` and `unknown`
  are weak, and an unanswered comment is never `dismissed`. It reads review
  threads, replies and later commits and writes nothing to GitHub. (ADR 0029)

- `evaluate` reports `posted_findings_tracked`, `posted_fixed_rate` and
  `posted_dismissed_rate` over strong outcomes only, and with `--json` a
  `posted_breakdown` by severity and by lane. They are reported, not gated.
  (ADR 0029)

- `identity.reviewers` pools several reviewers' history into one corpus. `sync`
  and `consent-plan` treat every listed login the way they treat the owner,
  each stored event keeps its actual author, and retrieval weights them
  equally. `owner_reviewer` stays the only policy authority and defaults to the
  first reviewer; without `reviewers` the corpus is the owner's alone, as
  before. (ADR 0030)

- With no synced history, `retrieve` returns `baseline: true` and `voice`, the
  shipped `templates/voice.baseline.md`, and the editor writes from it. `status`
  prints `Corpus: baseline voice in use (no synced history)` or the event and
  reviewer counts. (ADR 0030)

- `sync --since <Nd>` limits a sync to pull requests updated in the last N
  days, and `sync --quick` is the first-sync preset `--target 50 --since 90d`.
  It needs the same consent plan as `sync`, and `/review-voice:init` offers it.
  (ADR 0030)

- Verdict policies: `verdict.ci_pending` (`wait` | `proceed`), `verdict.ci_red`
  (`cap` | `annotate`), `verdict.ci_needs_rerun` (`hold` | `annotate`),
  `review.human_review.cap_approval` and
  `verdict.carry_approval_on_unchanged` make the CI, complexity and
  unchanged-scope rules settings whose defaults are the old rules. `annotate`
  keeps the event and appends `Heads up: <checks> failing on this head.` or
  `Heads up: <checks> need a rerun.` to the posted body, naming at most five
  checks as inline code, sorted; `verdict` reports it in `annotations`. The
  idempotency key leaves the note out, so a CI change on the same head does
  not make the same review a second post. The CI re-read before an approval
  applies the same settings. A carry needs a clean approval and the owner's
  standing approval of the commit the unchanged scope is measured from; it
  returns `action: "carry"` with `carriedReviewUrl`, and `post` sends nothing,
  prints `{carried: true, reviewUrl}`, and with `--confirm` records
  `review_carried`.
  `--recheck` still asks for green CI. A moved head, the single writer
  endpoint and the idempotency key are unchanged. (ADR 0028)

- `post --recheck-thread`, or `verdict.recheck_thread_before_post: true`,
  re-reads the thread as `thread` does just before the approval's head and CI
  re-read, and refuses with the new exit code 8
  (`{refused: "thread-changed", findings}`) when someone else raised one of
  the findings after the run was recorded. It matches the recorded
  candidate's claim and failure mode by the repeat rule
  `check-candidates --thread` uses, and ignores replies in threads the tool
  started. `thread` output now carries each comment's `url`, and `createdAt`
  for review bodies and conversation comments. (ADR 0028)

- The `review_post_sent` audit row records `cappedByCi`. (ADR 0028)

- Analyst lanes: `review.lanes` in `config.yaml` adds analysts beside the
  built-in `diff` lane, each with an agent, a candidate id prefix, an
  eligibility rule (`min_changed_source_lines`, `paths`, and `exclude_kinds`,
  which replaces the kinds of file left out of the line count) and a
  severity rule (`cap`, and `escalate` on `blocker_confirmed`). An invalid lane
  warns and is dropped. `lanes --files <files.json> --diff-file <diff.patch>`
  prints which lanes run on a change and why. Candidates take optional `lane`
  and `blocker_class`; `check-candidates` refuses a lane candidate whose id
  lacks its lane's prefix, or that names an unknown lane. Verification takes
  optional `blocker_confirmed`. `score` applies the lane rule after deriving
  the tier: a cap only lowers it, and an escalation also needs traced impact at
  confidence 0.85. Every score entry carries its `lane`. The new
  `structure-analyst` agent ships for a `structure` lane. (ADR 0023)

- `challenge` gates every eligible finding behind an independent challenger
  (ADR 0024). `--emit-prompts` prints one `challenger` prompt per eligible
  finding, with its claim, failure mode, category, location and cited intent
  but never the verifier's reasoning, confidence or evidence. Given the
  verdicts on stdin, it refuses a set that skips a finding or whose labels
  contradict their fields, keeps `confirmed` findings, moves a
  `corrected_line` through the `reanchor` rules, and holds the rest in
  `challengeHeld[]` as `challenge-partly` or `challenge-refuted`. `record
  --held` accepts both verdicts, and `check-candidates --held-from` holds a
  later repeat back like `partly` and `refuted`. `/review-voice:review` runs
  the step after scoring. (ADR 0024)

- `queue [--json] [--source <s>]... [--max <n>]` lists the open pull requests
  in the allowlist that need the owner's review, oldest first: review requests,
  assignments, team requests from `queue.teams`, follow-ups (a recorded run
  whose head has since moved) and pull requests whose latest own review was
  dismissed. Each entry is `REVIEW`, `VERDICT-ONLY` (a run is recorded at the
  head but nothing was posted), `RECHECK-CI` (the review posted at the head was
  a `COMMENT` capped by red CI) or `SKIP` with the `queue.skip` rule that
  matched: `own`, `drafts`, `authors`, `author_patterns` (bots, unless they
  requested the owner personally), `assigned_to` or `approved_at_head_by`. At
  most `queue.max_per_pass` review entries are listed; the rest are reported as
  not reached. It reads only. (ADR 0026)

- `repositories.include` accepts `owner/*` for every repository of one owner,
  for `queue` only.
  A bare `*`, `*/*` or any other glob is refused by the client and skipped from
  the config with a warning. The client may send one request outside a
  repository path, `GET /search/issues`, with a query it builds itself from a
  typed source, and drops every result outside the allowlist before reading
  anything else about it. `sync`, `consent-plan` and `status` read only
  repositories listed by name: they skip an `owner/*` entry with a note on
  stderr instead of expanding it, and `sync` exits 2 when every entry is a
  pattern. (ADR 0026)

- `sync` infers an outcome for each collected inline comment from what it
  already fetched, with no extra request: a reply turning the comment down is
  `dismissed` and strong, and anchored lines a later commit changed are
  `accepted`, strong when someone agreed in reply and weak otherwise. Silence
  stays `unknown`, never negative. A re-read pull request updates an outcome it
  can now see and keeps one it no longer can. Retrieval weighs strong outcomes
  and treats a weak one as `unknown`. Thread resolution is not read during
  `sync`. (ADR 0004) (#200)

- `agent --name <agent> --model <model> --schema <file.json> [--cwd <dir>]
  [--timeout <seconds>]` runs one agent as its own `claude -p --restricted`
  process in the clone and prints its schema-valid output with the cost and
  seconds. Agents get read-only file tools only (`Read`, `Grep`, `Glob`): a
  declared `Bash(git:*)` is dropped, because git options can run arbitrary
  commands, and any other tool is refused before anything starts. A call past
  its timeout (default 10 minutes, at most 3600 seconds) is killed with
  everything it started, as is every live agent when the CLI is interrupted.
  `REVIEW_VOICE_FAKE_AGENTS=<dir>` serves canned output instead, for tests.
  `doctor` reports whether `claude` is installed, without failing when it is
  not. (ADR 0021)

### Fixed

- The command the legacy-tier hint prints now works: `score --severity
  <id>=<tier>` may raise a verified finding whose reach is unknown, up to the
  tier the analyst requested and within its lane's cap, and records "raised at
  <tier> by an explicit owner override" in the reason. A question-framed claim
  or an untraced stale consumer gets neither the hint nor the raise. Any other
  raise, and a restatement, is still refused. (#216)

- `check-intent` keeps a quote under four words when it fills a whole line of
  the description, such as `No code changes.` on its own line or a whole list
  item, and notes that it kept it. A short fragment of a longer line still
  drops. (#208)

- `config.example.yaml` no longer lists keys that `loadConfig` never read
  (`version`, `repositories.mode` and `exclude`, `bootstrap`, `privacy`,
  `sync`, `review.no_findings_response`, `review.suppress_hedge_phrases` and
  `writes.require_preview_and_confirmation`). `review.confidence_threshold` and
  `review.final_score_threshold` are now read as the defaults for `score
  --min-confidence` and `--min-score`, and the example shows 0.68 for the
  latter. An unknown top-level key in `config.yaml` warns. (#197)

- `policies/baseline-global.yaml` is now the broadest policy layer, so a new
  install starts from it; a narrower layer can still only tighten it, and a
  missing file falls back to the built-in limits. (#198)

- Only the owner's own feedback counts as the owner signal that lets `calibrate`
  mark a rule activatable; other actors still inform voice and precedent.
  (#203)

- The thread re-check's short-comment rule is covered by a behavioural test, and its constant no longer sits between `raisedByOthers` and its doc comment. Both were found by the first live end-to-end `review` run. (#204)

- The GitHub client sends the credential only to the API origin: a request or
  pagination link to another host is refused, and a link contributes only its
  query to the path just read. A path with a dot segment or an encoded dot,
  slash or backslash is refused, the allowlist is checked on the resolved path,
  and GitHub's `/repositories/{id}/...` form, which names no repository, is
  refused. (ADR 0026)

- `record` keeps each candidate's `lane` (default `diff`) and `blocker_class` in
  the stored candidates, and each stored finding carries the lane of the
  candidate it came from, so `evaluate --json` reports precision per lane
  instead of counting every posted finding under `diff`. (#201, ADR 0023)

- The Posting section of `docs/ARCHITECTURE.md` describes what `verdict` and
  `post` do today: the guard order, the verdict policies, carry, the thread
  re-check, the idempotency key and the audit rows, instead of saying posting is
  not implemented. (#202)

- `post --recheck-thread` ignores a comment that only quotes the tool's own
  earlier text: blockquote lines are dropped before matching, and a comment
  whose remaining text is contained in a review or comment the token's user
  posted no longer holds the post with exit 8. (#204)

- `challenge --candidates` reads the `{"kept": [...]}` file `check-candidates`
  writes, as well as `{"candidates": [...]}` and a bare list. Given the
  `checked.json` that `commands/review.md` passes, each challenger prompt had
  lost the candidate's category and the intent statement it cites. (ADR 0024)
  (#206)

- A SIGKILL to the CLI no longer leaves agent processes running. Each `claude`
  runs under a small node wrapper that leads its process group and kills the
  group within two seconds of the CLI's pid going away. (ADR 0021) (#205)

### Removed

- The `precedent-ranker` and `static-evidence-interpreter` agents. No command,
  skill or pipeline stage launched either: precedent ranking and static
  evidence parsing run in the CLI. They are recoverable from git history.
  (#199)

## [1.18.0] - 2026-10-24

### Added

- `decline --run <run-id> <path:line> [--reason]` records the owner's "skip"
  on a held finding as the held verdict `owner-declined`, which holds a later
  repeat back like `refuted`. `check-candidates --held-from` takes several run
  ids separated by commas, so a stacked sibling's declined findings are read
  too; `droppedAsHeld` and the `held` mark name the run as `priorRunId`. (#173)

### Fixed

- `check-intent` keeps statements it used to drop for their quote's length:
  a quote or reason may be one whole sentence of up to 600 characters (the
  statement stays at 300), so a long technical sentence no longer has no
  valid quote, and a clause of it widens to it. A quote under four words is
  kept when it is the whole body of a section, such as `None.` under
  "Database changes", and the statement records that `heading`. (#164)

- `carry --files <files.json>` settles a finding on a file the pull request no
  longer changes (`scope.noLongerChanged`, after a rebase onto a base that
  already holds it) instead of refusing the follow-up as if that code had
  changed. A run whose findings are all settled carries as clean, and
  `record --carried-from --files` applies the same rule. (#178)

- When reach is unknown and a verified finding asked for a higher tier than
  its category's legacy tier, `score` keeps the legacy tier but says the
  request was not applied and names the override
  (`--severity <id>=<requested>`), so a build broken for everyone is not
  posted a tier low unnoticed. (#179)

## [1.17.0] - 2026-10-24

### Fixed

- `check-intent` keeps a statement that carries a misplaced optional key
  (`scope` on anything but a goal, a `scope` other than `"complete"`, or
  `reason` on anything but a deliberate statement). It strips the key and
  warns on stderr (`Removed scope from int_003 (...)`) instead of dropping
  the statement. (#160)

- `validate-output` names an over-long finding by its `path:line` and tag and
  says how many words to cut (`46 words of prose, 6 over the limit of 40`),
  instead of only its output line, which pointed at the wrong finding when
  findings were separated by blank lines. The concise editor aims for 35 words
  and counts each finding before returning. (#161, #167)

- `check-verification --candidates <checked.json>` refuses verifier output that
  has no entry for a kept candidate and names each missing id, so the verifier
  is re-asked instead of `score` silently falling back to the analyst's own
  confidence for it. The review flow passes `--candidates`. (#165)

- Complexity no longer counts decision keywords in the prose of a plain `.xml`
  document. XML is treated like other documentation and listed under
  `excluded.documentationFiles`, so a threat-model file of English text is not
  marked high complexity. XSLT, project files and YAML are still counted. (#159)

- `score --promote <id> --allow-unverifiable --owner-note "<why>"` lets the
  owner post a finding capped as unverifiable. It becomes eligible at its scored
  tier (category caps still apply) and `ownerPromotion` records gate
  `unverifiable` with the note, in the scores and in `record`. Without the flag,
  promoting such a finding is refused and the message names it. (#163)

- `check-intent` widens a quote or reason that is a clause of one sentence to
  that whole sentence or list item, when it is at most 300 characters, and
  notes it on stderr (`Widened quote of int_005 to its whole sentence`). The
  widened quote keeps any negation or condition the clause dropped. A clause
  that spans a boundary or sits in a longer sentence is still dropped. (#164)

- An untraced stale consumer on a document graded above nit is still rejected,
  but the rejection now says how to post it (`lower it with --severity
  <id>=nit`), and an owner downgrade to nit lifts that rejection when it was
  the only one. Code consumers still need the trace at any tier. (#166)

- `check-candidates --thread` marks overlapping candidates within the set and
  drops none: `sharesAnchorWith` lists others on the same path:line (they may
  be different concerns), and `possibleDuplicateOf: {candidate_id, kind}` names
  an earlier candidate in the same file with much the same claim (`same-anchor`
  or `same-claim`). The evidence-verifier is told to verify the earlier one and
  reject a true duplicate. (#162)

## [1.16.0] - 2026-10-22

### Changed

- `check-intent` drops a statement that breaks a rule, with a warning on
  stderr naming its id and the rule, and keeps the rest; it refuses the output
  only when its shape is broken, two statements share an id, or no statement
  survives, and then lists every violation at once. The review reports the
  dropped statements. `scope: null` and `reason: null` read as left out. The
  intent-extractor is told to leave out keys that do not apply. An `intent_ref`
  to a dropped statement still fails `check-candidates --intent`. (#152)

### Fixed

- `check-intent` accepts a quote of the sentence after a leading
  `[label](url): `, a bare URL and `: `, `**Label.**` or `**Label:**` at the
  start of a line or list item, and a whole line in bold quoted with its
  asterisks, instead of refusing it as part of a sentence. A label that
  negates or scopes the sentence (`**Not in this change:**`, `[Out of
  scope](url): `) is still part of it, so a quote cannot drop it. (#153)

- The absence check looks up only the paths a claim says are missing, not
  every path it names: in "`docs/guide.md` cites `ci/README.md`, which does
  not exist", only `ci/README.md` is checked, so the tracked citing file no
  longer moves a true finding to `absenceContradicted`. A path counts when it
  shares a clause with one of the gate's absence phrases or is the antecedent
  of a relative clause carrying one; looser wording such as "removed" counts
  only when no gate phrase ties a name, and a claim the grammar does not
  settle is checked as before. (#149)

- `diff --pr` no longer reviews a squash-merged stacked parent's changes as
  the pull request's own after it is retargeted. Listed files whose head
  content already matches the base branch tip are excluded with that reason,
  and `squashedParentSuspected` gives their count and a note to print after
  the findings. (#154)

## [1.15.0] - 2026-10-21

### Added

- `score --promote <candidate_id>` posts a `belowGate` finding at the owner's
  request. It accepts only a verified finding held by the score or confidence
  gate alone, and the score entry records `ownerPromotion` with the gate it
  was held by, so `record` can tell it from a hand edit. (#136)
- Score entries carry `unverifiableBecause`, naming whether the verifier's
  `required_context_missing` or the analyst's own admission applied the
  unverifiable cap. (#137)
- `score` lists verified candidates that the absence check contradicted in
  `absenceContradicted`, with what the search found, instead of dropping them
  without a local trace. (#139)
- Intent capture: on a pull request with a description, a new
  `intent-extractor` agent lists its goals, non-goals, deliberate choices,
  claims and QA expectations as quoted statements, and `review-voice
  check-intent` refuses any quote or deliberate reason that is not a whole
  sentence or list item of the description, of at least four words. The
  analyst checks claim and QA statements against the head under the usual
  qualification bar, bounds the search for a `scope: "complete"` goal like any
  completeness finding, and tags findings with `intent_ref`, which
  `check-candidates --intent` requires to name a real statement; the verifier
  re-reads the whole sentence around the referenced quote.
- `review.structure.simplify` (default false), or `/review-voice:review
  --simplify`, enables one post-verification, body-only maintainability
  suggestion. It must enumerate each changed element it removes and an existing
  abstraction, is separately verified for preserved behaviour and a real
  concept removal, never appears inline, and never affects the verdict. (#113)
- Added a test-adequacy rule: an added or changed test must name the smallest
  production mutation that makes it fail, otherwise its permissive assertion
  or setup is reported as `test_coverage`; the verifier traces that mutation
  independently. (#92)
- Repeated dependency calls now treat any-argument mock setups as inadequate
  when later arguments depend on earlier results and no exact sequential setup
  or verification catches a lost cursor, key or page. (#93)
- Contract-test adequacy now checks concrete examples and provider state,
  bounded enum matchers, nondeterministic values, copied clients, header- and
  idempotency-driven behavior, and whether CI runs contract projects. (#99)
- The analyst and verifier check read-decide-write handlers for a unique or
  concurrency guard, a held two-caller test, and catch-all save failures
  presented as conflicts without proving a rival write. (#94)
- The analyst and verifier trace best-effort and shadow paths through their
  guard and require cached values to be validated before they are written.
  (#96)
- The analyst and verifier check cross-service request and response changes for
  peer compatibility, null and absent semantics, rollout enforcement, and
  copied constants or claimed compile-time links. (#100)
- The analyst and verifier compare probe, check and shadow timing, concurrency
  and budgets with production, including awaited calls that ignore
  cancellation. (#107)
- `diff --out` writes a `structure` block to `files.json` and its summary.
  `structure.sizeCrossings` lists the production files the change grows past
  `review.structure.max_file_lines` (default 1000), with both line counts and
  the first added line past the threshold. Files whose base or head could not
  be read are listed in `structure.unmeasured`. The analyst may raise a
  `maintainability` finding on a crossing only when it names where the file
  could be split. The verdict is unchanged. (#108)
- `structure.branchGrowth` lists existing functions, as git names them in hunk
  headers, that gain at least `review.structure.max_added_branches_per_function`
  (default 3) decision points net of the ones the change removes from them,
  with the first added line as the anchor. The
  analyst may raise a `maintainability` finding when the new branches belong
  somewhere else and it can say where. The verdict is unchanged. (#109)
- `structure.typeEscapes` lists escape hatches from the type system on the lines
  a change adds to production source, as `{ path, line, kind }`: `any`, double
  casts, non-null assertions and `@ts-ignore`-style directives in TypeScript and
  JavaScript; `dynamic`, `(object)` casts, null-forgiving `!` and nullable
  warning suppressions in C#; `# type: ignore`, `cast(` and `Any` in Python. At
  most 20 per file; other languages get none. The analyst may raise a finding
  only when it names the invariant being hidden and the type that would carry
  it. The verdict is unchanged. (#110)
- `symbols` now lists up to eight new function or method declarations per file
  in `declared`, with up to three lexical `possibleExisting` helpers found by
  two-token name similarity. The evidence is a reading hint, can be
  inconclusive, and does not change the verdict. (#111)
- `review.human_review.structure.file_line_crossing` and `.branch_growth`
  default to false. When enabled, a matching `structure.sizeCrossings` or
  `structure.branchGrowth` signal joins the ADR 0012 human-review cap: only an
  APPROVE becomes COMMENT, with the signal named locally. The posted review and
  GitHub writes are unchanged. (#114)

### Fixed

- A paragraph after the last finding was joined to it, counted against its
  word limit and posted inside its inline comment. A blank line now ends a
  finding, text after it is reported as `stray_text`, and the word-limit
  message says that the tag and `path:line` are not counted. (#134)
- A tier above the analyst's request now ends its severity reason with the
  rule that allowed it: the verifier's traced impact and confidence, or a
  category whose tier ignores the request. (#135)
- The absence check looks a file up by path instead of searching file contents,
  so a doc that cites `ci/README.md`, or a root `README.md`, no longer counts as
  proof that a missing `ci/README.md` exists. (#139)
- `score` now emits `eligible[]` in the order `validate-output` enforces:
  severity from `blocking` to `question`, then the higher final score. The
  editor keeps the order it is given, so a question handed over before a nit no
  longer fails validation as `severity_order`. (#144)
- `check-candidates --thread` now flags a candidate as a possible repeat of an
  inline comment anchored in another file when that comment names the
  candidate's file and makes much the same claim. It is flagged for the
  verifier, never dropped, since only the file name ties the two. (#143)
- `context` now distinguishes no configuration file from a configuration that
  lacks `verification`, explaining that the second pass is off by default and
  how to enable it in the former case. (#129)
- `diff` now emits repository configuration warnings, including invalid
  structural settings, while continuing to apply their defaults. (#130)
- `record` keeps stdout pure JSON when it warns about a missing `--diff-file`.
  The notice was already on stderr, and a test now pins that, so capture stdout
  alone (not `2>&1`) when a later step parses the result. (#145)
- `explain` now shows a recorded body-only simplification, its removed
  elements, and its verdict-neutral status when a run has no inline findings.
  (#131)
- Top-level help now lists global `--version` and `--help` flags as options,
  so every listed command supports command help. (#132)
- The analyst and verifier now check factual claims in a pull-request
  description and changed comments against the final head, diff, configuration
  and CI, consolidating every remaining mismatch with file-and-line evidence
  instead of re-raising a claim the head already corrects. (#98)
- Present-tense documentation and comments now distinguish behaviour that is
  only in the open change, requires a flag, or varies by environment from
  behaviour already delivered, with conditional wording or a maintained source
  of truth as the correction. (#101)
- When a factual claim changes, the analyst and verifier search changed and
  sibling files plus the entry point, and a docs-only change checks every claim
  in its first pass rather than finding contradictions one review round at a
  time. (#102)
- Completeness findings now enumerate every in-scope call site and name every
  miss in one candidate; a partial search cannot support an `every` claim.
  (#103)
- The analyst and verifier now enumerate degenerate inputs for changed parsers,
  mappers and validators before trusting their ordinary path. A finding must
  show that the case becomes a valid value or silent no-op, and replacement
  types are checked for dropped fields. (#95)
- Metric review now traces every emitted label value to the final outcome,
  compares the value list with the pull-request description, and checks
  filtering, cancellation and outcome types. (#97)
- Endpoint metadata that can affect routing or rejection, including content,
  route and version constraints, is checked against filters and middleware that
  answer the same request condition, so a documentation-only annotation does
  not silently change a response. (#104)
- Alert routing-map keys now require evidence of matching series, relabels call
  out any manual reassignment, and thresholds shared across different alert
  meanings are flagged. (#105)
- New and tightened read endpoints are reviewed in one pass for narrow
  authorization, negative-role tests, payload exposure, description accuracy
  and current callers. Claims that an equivalent boundary already exists
  elsewhere now need a source citation. (#106)

- `score --severity <candidate_id>=<tier>` lets an owner explicitly lower a
  computed tier when reach overstates the case. It refuses raises and no-op
  restatements, writes the override into the score reason, and keeps
  `validate-output` and recorded scores strict. (#90)

### Fixed

- `trust_boundary` now needs the verifier to trace impact before `score` raises
  it above the analyst's requested tier, so a non-security control boundary
  cannot jump to blocking on repository reach alone. `no-exposure` continues
  to hold a boundary finding at the requested tier. (#89)
- `check-verification` rejects second-pass `verdict`/`confidence` entries and
  tells the verifier to use `verified`/`technical_confidence`, rather than
  accepting a shape that `score` would ignore and fall back to the analyst's
  self-report. (#91)
- The analyst and evidence verifier now apply a structural lens to thin
  pass-through wrappers, threaded modes, copied logic, independent serialized
  awaits, feature branches in shared modules and silent fallbacks. Each needs
  cited shape evidence and a nameable `and so` consequence; the verifier checks
  that evidence before keeping the finding. (#112)

## [1.14.0] - 2026-10-08

### Fixed

- `diff --pr` reports `prior.runId` for the run `record` stored at the
  `--since` head, instead of `null` on every interdiff. `record` without
  `--repository` now takes the repository from the `--files` manifest, else
  from the clone's `origin`, so the run can be found again, and stores a short
  `--head` as the full commit. When the run id is still unknown, the new
  `prior.runIdNote` says why. (#82)
- `check-candidates --held-from` also marks a candidate that re-raises a held
  concern at another anchor: when the candidate names the held finding's file
  and largely shares its wording, it is kept with `possibleRepeatOf` of
  `kind: held`, now carrying the held finding's `path` and `line`. `below-gate`
  held findings are carried as well, to flag only, never to drop. (#83)
- `score` holds a `security`, `trust_boundary`, `authorization` or
  `authentication` finding at the tier the analyst asked for when the verifier
  sets the new `impact_class: "no-exposure"`, so a front-end gap the server
  still refuses is no longer reported as blocking. Without that word, or with
  `data-exposure` or `privilege-escalation`, the boundary tier stands. Any
  other `impact_class` is refused. (#84)

## [1.13.3] - 2026-10-07

### Fixed

- `validate-output --scores` reports `unbacked_absolute` when a rendered
  finding uses an absolute word - every, always, never, all, and the like -
  that its scored claim, failure mode, evidence and fix do not, so an editor
  that widens "while the query is still loading" to "on every load" is caught
  while it can retry. Code spans are ignored. The concise editor's prompt says
  to compress the finding and never add impact, frequency or reach. (#79)

## [1.13.2] - 2026-10-06

### Fixed

- `check-candidates` (and `score`'s second check) reads each `path:line` a
  review body or conversation comment cites - `src/a.ts:105`, `a.ts:105`,
  backticked or not - as a comment at that line, holding the text up to the
  next citation. A candidate near a point another reviewer listed by location
  in a review body is dropped as a repeat up front instead of only by the
  verifier; the owner's own citation is flagged for the verifier, as the
  owner's inline comments are. (#76)

## [1.13.1] - 2026-10-06

### Fixed

- `diff --pr` after a conflicting replay no longer puts the replay's conflict
  markers in `diff.patch`. A conflicted file the pull request no longer
  changes - the author withdrew their change there, or the branch under it was
  rewritten - is left out of the patch and listed as `noLongerChanged` in the
  scope and the diff summary, which `review.md` prints after the findings. On
  a stacked pull request whose parent was rewritten, the markers had been read
  as the author dropping a feature in a bad merge. (#73)

## [1.13.0] - 2026-10-06

### Added

- `review.human_review.sensitive_exempt_paths` (default none) exempts a changed
  path from the sensitive-path signal when it matches one of its globs, so a
  cosmetic change under a directory such as `auth/` need not raise the change.
  `.review-voice/**` and `.github/workflows/**` can never be exempted, and a
  glob broad enough to match ordinary source files is ignored and reported. The
  built-in sensitive globs are unchanged. The assessment lists the exempted
  paths as `sensitiveExempted` (#70).
- The sensitive-paths reason names the glob each shown path matched
  (`modules/auth/src/a.ts matched **/auth/**`), and the assessment carries
  `sensitiveMatches` (#70).

### Fixed

- `carry-candidates` refuses an interdiff as `--diff-file` up front (exit 2),
  saying to pass the whole pull request's diff from `diff --pr <number>
  --full`, instead of refusing every candidate in a file the interdiff leaves
  out. A candidate refused for sitting in a file the diff does not touch says
  the same, and `carry-candidates --help` states it and lists exit 1. (#67)

## [1.12.0] - 2026-10-06

### Added

- `diff --pr` reports `suspectedWrongBase` in its summary when most of a pull
  request's commits are already on the repository's default branch, which means
  a branch cut from it was opened against a release branch (#65). `review.md`
  raises that one point instead of reviewing the whole patch.

### Fixed

- `carry --thread <thread.json>` holds back a finding the author already
  answered on the pull request: its posted comment's thread is resolved, or the
  review it was posted in was dismissed (every finding of a dismissed review
  when the store knows its id). Held-back findings are not printed, are listed
  as `heldBack` in the JSON and as `Held back: ... - <reason>` on stderr with the
  dismissal message and the author's last reply, and do not count as a serious
  finding that did not carry. `thread` now also records each inline comment's
  `reviewId` and `inReplyTo`, every review's state under `reviews`, and the
  message of a dismissed review. `record --carried-from` takes the same
  `--thread`. Without `--thread`, `carry` on a pull request run says it did not
  check. (#57)

- `carry` (and `record --carried-from`) now checks that the working directory
  is a clone of the run's repository before reading commits, and says so when
  it is not: it names the run's repository, the clone it found and its path.
  A commit that is not readable names the path it was looked up in, with a
  hint to fetch it or run from the right clone. `carry` takes `--repository
  <owner/repo>` for a run that recorded none, and `carry --help` states the
  working-directory requirement. (#58)

- `score` output names each candidate `candidate_id` in `scores`, `eligible`,
  `belowGate` and `unverified`, the spelling candidates, verification and
  `check-candidates` use, so a pipeline joining them on one key no longer gets
  `null` for every score entry. (#59)

- `diff --pr` after a conflicting base merge no longer re-reads a conflicted
  file's hunks when the file is the same at the previous and the new head: it
  drops out, and the scope is `unchanged` (`base-merged`) when nothing else
  moved. A conflicted file that did change keeps only the hunks its
  resolution touched that also changed since the previous head; the base's
  clean changes in the same file no longer bring back reviewed hunks. (#63)

### Deprecated

- `candidateId` in `score` output. It is still written beside `candidate_id`
  and will be removed in a later release; read `candidate_id`. (#59)

## [1.11.1] - 2026-10-06

### Fixed

- `review-voice <command> --help` (and `-h`, `help <command>`) prints only that
  command's usage: synopsis, every flag and positional argument, what it reads
  on stdin, what it writes, and its exit codes. Every dispatched command has an
  entry, including `thread` and `anchors`, which the command list had omitted;
  the top-level help is built from the same entries. A command that exits 2 for
  a bad invocation now ends its stderr with a pointer to its own `--help`.
  Flags the old text never listed are now documented, among them `draft`,
  `verdict`, `post`, `consent-plan`, `reconcile`, `explain`, `evaluate`,
  `redact` and `score --owner`. (#52)
- A question the verifier did not back is no longer eligible (#54). It needs
  `verified: true` or `premises_verified: true`; `verified: false` with the
  premises omitted, no verifier entry, or no `--verification` now rejects it,
  and the verifier's `reason` is quoted in `rejectedBecause`.

## [1.11.0] - 2026-10-06

### Added

- `RV thread` marks an inline comment whose review thread is resolved with
  `resolved: true`, read through one GraphQL query, and `check-candidates`
  carries it into `possibleRepeatOf`; the verifier treats a resolved thread as
  a likely addressed point. The read-only client now sends GraphQL queries as
  its one non-GET request: only a known query, by its exact text, with only
  the variables it declares and the repository from the allowlist; every REST
  call stays GET-only. If the query
  fails, `thread` warns locally and goes on with the REST data. See ADR 0018.
  (#43)
- A partly-addressed follow-up is tracked to resolution. `RV follow-ups --pr
  <n>` lists those an earlier run of the pull request left open, for the
  verifier to check at the new head (`follow_ups` rulings). `record --thread
  --follow-ups` on a later run of the same pull request marks each resolved
  when the owner resolved its posted comment's thread or the verifier found
  every remaining point addressed, and open otherwise, including when someone
  else resolved it or its file was not in that review; `record --thread`
  refuses a thread file of another pull request; `explain` shows open or resolved. Local only; nothing is
  posted. (#30)
- A second pass that traced a worse impact than a finding's tier can raise it,
  only through the tie-break: a confirmed verdict whose `suggested_severity`
  is stronger, with `decisive_evidence`, is kept with `proposedSeverity`;
  `reconcile` lists it as an `upgrade` dispute, and the tier rises only when
  the tie-breaker upholds it with `impact_traced: true` at confidence 0.85 or
  more, recorded under `tieBreaks` with `applied` and `raised` (ADR 0019).
  Second-pass verdicts may carry `decisiveEvidence: [{path, line, why}]`,
  which every dispute hands to the tie-breaker. (#31)
- A prior comment of the owner's that the author only partly addressed gets a
  local partly-addressed state. The verifier may mark a candidate linked to
  that comment with `partly_addressed` (`remaining`, `addressed`); `score`
  then no longer rejects it for repeating that one comment, after checking its
  author is the owner (`--owner`, or the configured owner); the editor states
  only what remains, and `record` stores the finding as `partlyAddressed` with
  what was still open at that run, shown by `explain`. What remains is posted
  as an ordinary inline comment in the normal review, never as a thread reply. `check-candidates` no longer drops a
  candidate for repeating the owner's own inline comment; it flags it for the
  verifier, and `score` still rejects a plain repeat. (#30)
- `RV reanchor --candidate <id> --line <n>` moves one eligible scored candidate
  to a corrected line, optionally in another file (`--path`), keeping its
  verification and score. It refuses a line that is not an added line or
  deletion site of the reviewed diff, a candidate that was not eligible, a stale
  consumer, and a location another finding holds. Both files are written
  beside their targets and renamed into place. See ADR 0017. (#39)
- `RV carry-candidates` carries verified candidates to a head the author pushed
  mid-review. A candidate carries only when its file, a stale consumer's cause,
  and every file its claim, evidence or verification names are unchanged
  between the heads, and its line is a changed line of the new head's diff;
  the rest are refused by name and the review command re-reviews the new head.
  The review of the commits in between is merged in with `--interdiff`, held
  findings move with `--held`, and the carry is written to `carry.json` and
  the audit log. A run recorded with `record --carry` from a carry without that
  review, or with a candidate refused, is capped at COMMENT, passes the cap to
  runs carried from it, and is not used as the next review's boundary. See ADR
  0017. (#29)
- `RV reconcile` applies the second-pass verdicts to the candidates, and a new
  `tie-breaker` agent settles a dispute between the two verifiers. A finding is
  disputed when the evidence-verifier traced its impact at 0.85 or more and the
  second pass downgraded or dropped it. One tie-break per dispute decides it on
  the code: upheld, the evidence-verifier's finding is scored as it was, a
  dropped one included; not upheld, or with no tie-break, the second pass's
  outcome stands and scoring no longer escalates the finding back above it on
  the disputed trace. `record --tie-breaks` keeps the rulings and `explain`
  shows them. The second pass's verdicts now carry the candidate id whichever
  spelling the analyst used. See ADR 0014.
- `RV check-verification` checks the evidence-verifier's output straight after
  it runs, with the checks `score --verification` applies, and names the entry,
  field and refused value. The verifier prompt now states that
  `evidence_quality` is exactly `high`, `medium` or `low`. (#37)
- `score` lists `unverified`: candidates rejected only because the verifier
  listed context it could not obtain, with the verifier's confidence and the
  missing context. The review prints them locally under
  `Unverified (not posted)` and records them with `record --held` as
  `unverified`. They are never posted. The review sets such a candidate aside
  in step 3 instead of discarding it, so it reaches `score`, and `score`
  rejects any non-question whose verification says `verified: false`. (#20)
- `belowGate` also lists a candidate the verifier confirmed below its own
  confidence floor, with `gate: confidence`; final-score entries carry
  `gate: score`. Both lists hold only candidates that one gate alone stopped:
  a thread repeat, a missing citation or an untraced stale consumer is now
  appended to the reason and keeps the candidate off them. (#20)

### Changed

- A follow-up review on plain author commits - the reviewed head is an ancestor
  of the new head and the merge base with the base branch did not move - reads
  exactly the diff between the two heads, limited to the pull request's files.
  A new file, an edit inside a reviewed hunk, removed lines and code moved by a
  refactor no longer fall back to reading the whole pull request; removed lines
  show as `-` lines.
- A follow-up after the base branch was merged in, or the pull request was
  rebased, replays the reviewed head onto the new merge base (`git merge-tree`,
  git 2.40 or later) and reads the head against it, over the pull request's
  files. Only what the author changed since the review is read - new commits
  and any rewrite of their own code while resolving the merge - and none of the
  base's changes. A merge that brought in base changes only is `unchanged`. A
  file whose replay conflicts is read as the pull request's own diff of it on
  the new base, which shows the author's resolution, and the scope's `detail`
  names it. An older git reads the whole pull request, with the version in
  `detail`. A follow-up that only deletes a file counts that file as reviewed.
  Hunk matching between the
  own diffs before and after, which read a reverted, moved or re-neighboured
  hunk as a full re-read, is gone; stored `own-diff-unrepresentable` scopes
  still read back.
- A follow-up's files include both paths of a renamed file, so undoing a rename
  shows the old path coming back, and files the pull request now deletes, so a
  deletion is in the patch. With no pull request files to read, the follow-up
  is `unchanged` rather than the whole commit range.
- A follow-up whose merge conflicted reads a conflicted file as only the
  hunks of its own diff that the resolution touched, instead of the whole own
  diff; when a part of the resolution meets no own-diff hunk, the whole own
  diff is read and the scope note names the file. A file the pull request no
  longer changes because the merged base makes the same change is listed as
  `absorbedByBase` in the `diff` summary and printed after the findings; a
  file renamed since the review, or one no review would read, such as a lock
  file, is never listed. (#26)
- The posted review no longer says anything about human review. A change
  assessed as high-complexity is still capped at COMMENT (ADR 0012), but the
  summary line is the ordinary one and `humanReviewNote` is carried in the
  `verdict` and `post` output for the agent to tell the user, not in the pull
  request.

### Fixed

- `anchors` routes a stale-consumer finding, and any line outside every hunk of its file on
  the right side, to `unanchored` rather than listing it as an inline anchor. It takes
  `--diff-file` and `--scores`, and says when hunk checks were skipped (#47)
- `diff --pr` exposes `refs.mergeBase` (and `mergeBase` in the summary) beside
  `base`, which stays the base branch tip. Once that branch moves on,
  `git diff base head` shows its own changes; `record`, `symbols` and `score`
  take the merge base as `--base`. (#36)
- `symbols` stops itself after `--max-ms` (default 60000) instead of running on
  a large diff. Files it had not finished are listed as `inconclusive` with
  `reason: "time-budget"`, the finished ones are still written, and the report
  carries a `budget`. (#33)
- A change whose only edits in a file are one-line imports no longer gets
  `repository` reach from the spread of the imported name or the module's
  importers; its reach is absent and the category's own tier applies. `record`
  also caps the path lists in the scores it stores, with a `<name>Total` count
  beside each cut list, so a scores file cannot grow with the repository. See
  ADR 0009. (#7)
- `record --stages` also takes `filesRead`, and `explain` shows each stage's
  tool calls, files read and tokens against the size of the diff the analyst
  read. A run with no findings from an analyst pass of fewer than one tool call
  per 40 changed lines (on diffs of 150 lines or more) gets a warning in
  `record`'s output and in `explain`; it is local and is never posted. (#41)
- A failed check whose output title or summary, or whose runner annotations,
  name an infrastructure cause - a lost runner or agent, the platform's time
  limit, a full disk, ECONNRESET, "other side closed", a 429 or 503 - needs a
  rerun instead of counting as red, unless another failure annotation is
  unmatched; the reasons name the matched phrase. Annotations are read by GET
  and never wait out a rate limit; `ci.rerun_signatures` adds specific phrases
  and `ci.builtin_rerun_signatures: false` drops the built-in ones. (#21)
- The stuck-check threshold is configurable: `ci.stuck_after_minutes` replaces
  the 60-minute default, and `ci.stuck_after_overrides` sets it per check-name
  glob, so a long healthy suite no longer reads as needing a rerun. (#22)
- `check-candidates --thread` follows the owner's own comment after its line
  moves: a candidate making the same claim anywhere in that file is kept with
  `possibleRepeatOf` of `kind: own-comment` for the verifier. The owner is
  `identity.owner_reviewer`, or `--owner <login>`. (#24)
- `check-candidates --thread` flags a same-file, same-concern repeat of any
  reviewer's inline comment, whatever the line distance, as `possibleRepeatOf`
  of `kind: thread`, with `outdated: true` when GitHub no longer places the
  comment on the head because the code under it changed (and `resolved: true`
  when its thread is resolved; see the GraphQL entry above). Every anchored thread match now carries its `kind`, and the nearby match is
  the best one, the owner's own first, rather than the first found. (#43)
- A `stale-consumer` finding on documentation (`.md`, `.rst`, `.adoc`) that the
  verifier confirmed is eligible at `nit` without `impact_traced`; above `nit`,
  without a verifier entry, or on code (`CMakeLists.txt`, `requirements.txt`
  and `.mdx` included) it still needs the trace, and the rejection says which.
  See ADR 0015. (#27)
- The unverifiable cap no longer fires on context the claim does not depend
  on. The verifier can mark a `required_context_missing` entry as
  `{"context": "...", "kind": "cosmetic"}`; only blocking entries cap, and a
  plain string or an entry without `kind` is blocking. See ADR 0016. (#38)
- A `stale-consumer` cause is judged against the diff the analyst read, the
  interdiff on a follow-up: the analyst prompt and the review command now say
  so, and `check-candidates` and `score` must be given that same patch. When
  the consumer's own line is changed in that diff, the anchor reason says to
  file it as an ordinary finding, and `check-candidates` lists a passing one
  under `suggestions`. (#28)
- The rule that a `question` is eligible when its premises are verified, even
  if its answer is not, is now stated in the review command, the architecture
  notes and ADR 0016. The verifier may report `premises_verified` for a
  question, and `false` keeps it from being asked. The editor contract states
  that a `question` comes after every `nit`. (#40)
- `reconcile` reads the evidence-verifier's confidence as `score` does,
  falling back to the `evidence_quality` tier when there is no number, so a
  trace reported by tier alone can be disputed and a second-pass downgrade of
  it holds. (#31)
- `explain` no longer hides a dropped finding behind a tie-break `reconcile`
  ignored. `reconcile` marks each ruling `applied` under `tieBreaks`, and the
  review records that output with `record --tie-breaks`; an upheld ruling
  marked not applied no longer hides a drop. Runs recorded before the mark
  explain as they did. (#31)
- A finding whose wider impact was disputed and not upheld carries
  `impactDisputed: true` to the editor, which then leaves that impact out of
  the comment. (#31)
- `reconcile` refuses, exiting 2, a second-pass verdict whose fields
  contradict its label: a `kept` that was not confirmed or moved the tier, a
  `dropped` that was not rejected, a `downgraded` whose `finalSeverity` is not
  lower, or a proposal with no decisive evidence. `verify` reads a verdict
  label other than confirmed, rejected or uncertain on its last verdict as no
  verdict, instead of a confirmation or an earlier draft, reads a reason that
  is not text as none, and no longer turns a doubted question into a nit. (#31)
- `record` checks stdin against the output contract `validate-output` enforces
  and exits 2, naming each problem and storing nothing, when it is not a
  review. (#34)
- `carry` of an earlier run with no findings gives `No actionable findings.` as
  its `output` instead of an empty string, and `carry --text` prints only the
  carried review so it pipes into `validate-output` and `record`; it exits 1
  when findings existed and none carried, or a blocking or important finding
  did not carry, which `record --carried-from` also refuses. The review command
  shows the handoff. (#35)
- The complexity assessment no longer counts decision points in Markdown and
  other documentation. Prose words such as `if` and `or` had been read as
  branches; the assessment now reports how many files it left out, and
  sensitive paths still match them. Build scripts such as `CMakeLists.txt`,
  MDX, and extensionless names outside the root or `docs/` stay counted (#23).
- The complexity assessment no longer counts decision points in tests and
  fixtures, matched by `review.human_review.test_paths` (narrow defaults: test
  directories and names that mean a test in their language). Splitting a spec
  file no longer changes the outcome, and the densest hunk named is always
  production code. A glob broad enough to match ordinary source files is
  ignored and named in the reasons, and `.review-voice/**` is a default
  sensitive path (#32).
- The complexity assessment no longer counts decision points in generated
  output: files classified as generated, files marked `linguist-generated` in
  `.gitattributes` as of the commit the change starts from (never its head),
  and `review.human_review.generated_paths`. It reports
  `generatedDecisionPoints` beside the hand-written count, and sensitive paths
  still flag generated files (#42).
- A high-complexity verdict now reports, for the agent only, the verdict the
  review would have posted without the cap (`wouldHaveEvent`,
  `wouldHaveSummary`), and the owner's earlier REQUEST_CHANGES that a COMMENT
  leaves blocking (`staleRequestChanges`), for the user to dismiss by hand.
  Neither is posted, and nothing is dismissed (#44).

## [1.10.1] - 2026-10-05

### Changed

- Test fixtures, code comments and the architecture notes use generic example
  names throughout. No behaviour changes.

## [1.10.0] - 2026-10-05

### Added

- `check-candidates --held-from <run-id> --head <sha>` carries an earlier run's
  held findings to the new head and drops a candidate that restates one on
  unchanged code, so a finding the verifier refuted is not raised again. A
  same-line candidate with different wording is kept and marked
  `possibleRepeatOf` of `kind: held`.
- A new CI state, `needs-rerun` (ADR 0013), for checks that failed for
  infrastructure reasons or are stuck. `verdict` and `post` exit 6 on it with
  the checks named, and nothing is approved or posted, whatever the event.
- A candidate can declare `anchor: "stale-consumer"` with `caused_by: {path,
  line}` for unchanged code the change made wrong (a caller, a document, a
  config elsewhere). `check-candidates` and `score` check the cause, which must
  be an added line or deletion site, and say so when it is missing or
  unchanged. `score` makes it eligible only when the verifier set
  `impact_traced`, and it is posted in the review body with its `path:line`,
  never as an inline comment.
- `score` lists `belowGate`: candidates the verifier confirmed that were
  stopped only by the final score. The review prints them locally after the
  validated review under `Below the gate (not posted)` and records them with
  `record --held` as the new verdict `below-gate`. They are never posted, and
  a later review's `--held-from` does not drop candidates on account of them.

### Fixed

- `diff --pr` also fetches the base commit by sha when the base branch has
  moved past the merge base, so `score --base <sha>` no longer exits 2 on a
  base the pull ref does not reach. The fetch is still not fatal.
- `record` with nothing on stdin, or on a terminal, now says a run with no
  findings pipes exactly `No actionable findings.`.
- Commands that read stdin wait for the end of a slow pipe. A non-blocking
  pipe that was still being filled read as empty, so `score` refused valid
  candidates with `Expected {"candidates": [...]}` under load.
- A follow-up commit that edits the line next to a reviewed hunk is read as
  its new hunk instead of sending the whole pull request back for review. The
  reviewed edit must still be whole in the new hunk, so a revert beside such an
  edit is still read in full.
- `diff --pr` fetches a previous head this clone lacks (after a force-push, for
  example) by sha from `origin`, only when `origin` is the repository under
  review, before deciding the comparison is unavailable. The fetch is not
  fatal.

### Changed

- An absence claim whose names are found nowhere tracked is reported
  `inconclusive`, with a reason, when the repository tracks localisation or
  resource sources (`*.resx`, `*.resw`, `*.po`, `*.xlf`, `*.xliff`, `*.arb`,
  `locales/`, `i18n/`) or a name is shaped like a generated accessor, since
  such a name may be written at build time. The analyst and verifier prompts
  say to check the generator source first, and to file a question when they
  cannot.
- CI checks that timed out, failed to start or need someone's action no longer
  count as red, and a cancelled run with nothing after it, or a check queued or
  running for more than an hour, is no longer pending. All of them now need a
  rerun.
- A candidate whose wording overlaps the pull request description is no longer
  dropped as a repeat. Wording alone cannot tell a finding that restates the
  description from one that contradicts it, and a verified finding was lost
  that way. `check-candidates --thread` keeps it with `possibleRepeatOf` of
  `kind: description`, carrying the description sentences that overlap most
  (up to about 400 characters), and `score --thread` no longer rejects it as
  already said. The evidence verifier rejects it as a repeat only when the
  description already states the same defect or risk. Inline comments, review
  bodies and conversation comments are still dropped as before, and a nearby
  anchored comment still takes precedence in `possibleRepeatOf`.
- The diff analyst and evidence verifier treat behaviour the description calls
  intentional as grounds to reject or downgrade a finding, unless the finding
  shows the intent itself is wrong or causes harm the description does not
  account for.
- A full-read scope carries `detail`: which condition sent the follow-up
  back to a full read, and for a failed git command which command and the
  first line git printed. It is in `files.json`, the `diff --out` summary and
  `explain`; the `cause` codes are unchanged.
- `score --verification` validates every verifier entry before scoring. A
  missing `candidate_id`, an `evidence_quality` outside high/medium/low, a
  `technical_confidence` that is not a number from 0 to 1 (a string such as
  "0.9" included) or a `required_context_missing` that is not an array of
  strings exits 2 naming the entry and field. Unknown candidate ids and
  candidates with no entry are warned about on stderr. The shape is published
  as `schemas/verification.schema.json`.
- `validate-output --scores <file>` checks each rendered severity tag against
  the severity the score derived at that `path:line`, and reports a mismatch or
  a finding with no scored candidate as a violation (exit 1), so the editor
  retry in `/review-voice:review` catches what posting would otherwise hold
  silently.
- `score` output is bounded: `precedentIds` is no longer serialised (the ids
  are on `precedents`, and `explain` reads them from there), and any string
  over 600 characters (1000 for `claim` and `failureMode`) is cut with `...`
  and marked `truncated: true`. This covers `eligible`, except the fix text
  the editor states verbatim, which is never cut.

## [1.9.0] - 2026-10-02

### Added

- A high-complexity change is raised for a human and never approved by
  Review Voice (ADR 0012, amending 0010). `diff --out` counts the decision
  points added to reviewed source files (`if`, loops, `case`, `catch`, `&&`,
  `||`, ternaries) for the whole change and its densest hunk, and matches
  every changed path against sensitive globs (by default
  `.github/workflows/**`, `**/migrations/**`, `**/auth/**`, `**/security/**`).
  The assessment and a `humanReviewNote` go into `files.json` and the
  summary; `record --files` stores it with the run, and `explain` shows it.
  Limits and paths are set under `review.human_review`.

### Changed

- `verdict` and `post` cap an approval at COMMENT when the recorded run, or
  any prior run a narrower run follows, was assessed high; pending CI no
  longer turns that approval into a wait, and `verdict --recheck` refuses. The
  posted body carries the `Raised for human review` line for every event. A
  run with no recorded assessment is not capped, and `verdict` says so.

## [1.8.0] - 2026-10-01

### Added

- A generated file edited by hand stays in the review. When its first lines
  say not to edit it and no other generated file in the same generated
  directory changed, `diff` keeps it with `handEditSuspected: true` and the
  `diff --out` summary lists the paths. A regeneration stays excluded. On a
  pull request the head content is read when the commit is local, else the
  patch's added lines. Lock files and vendored code are unchanged.
- `verdict` computes the review event from the verified findings (none or
  nits approve, minor or a question comments, important or blocking requests
  changes), refuses a moved head, caps an approval at COMMENT on red CI and
  waits on pending CI. Check runs are read with `filter=latest`, every page,
  with combined statuses; `ci.gate_checks` names checks that fail by design.
  `--recheck` emits an approval only when the head holds and CI is green.
- `post --confirm` submits the review with its event in one request, through a
  writer that can only create a pull request review. Every anchored finding is
  an inline comment and the body is the one-line verdict. Only findings the
  verifier established in the recorded run post; the measured-precision gate is
  reported with every post and no longer holds a verified finding back.
  A finding is verified only by an unused score with the same path, line and
  derived severity. `post` needs `--event`, the event the preview showed, and
  refuses if the recomputed event differs. Comments already posted on the same
  head are not sent again. CI with no checks, a cancelled run with nothing
  after it, or a capped reading is pending, and a failure is never masked by
  another run. Approval re-reads head and CI before sending, the idempotency key
  is checked and audited in one transaction before the request, and a key
  already sent is refused. The writer posts only to the recorded run's
  repository. See ADR 0010.

- `record --held <file>` keeps the candidates a review held back (repeats of an
  existing comment, partly confirmed, refuted or unverified claims) with the
  source and reason, and `explain` lists them under "Held back". Older runs
  load without it.
- `carry --from <run> --head <sha>` moves an earlier run's findings to a new head
  when the code around them did not change, and `record --carried-from <run>`
  checks that each carried finding was recorded on its remapped line. When the
  pull request's own diff is `unchanged`, `/review-voice:review` carries instead
  of stopping.
- A finding is reported above the tier the analyst asked for only when the
  verifier traced its impact beyond the changed code (`impact_traced`) with
  confidence of at least 0.85, and a claim framed as a question is capped at
  minor. Security and trust boundary categories are exempt. `validate-output`
  rejects an `[important]` or `[blocking]` finding whose problem sentence is a
  question (`question_as_blocking`). See ADR 0011.
- Candidates that repeat a comment already on the pull request are dropped
  before verification (`check-candidates --thread`); a near match is kept and
  flagged for the verifier. The pull request description now counts as a
  comment, and the analyst is given the thread.
- Suggested fixes are verified independently from defects. Only a sufficiently
  confident verified repair is rendered; partial verification may provide a
  direction, and every other repair is withheld.
- The concise editor receives each eligible candidate's claim, failure mode,
  evidence and fix inline. A withheld repair's text is not handed to it at all,
  so it has nothing unverified to repeat.
- Candidate anchors are checked against the reviewed diff before verification.
  Added lines and deletion sites are accepted; context, off-hunk and off-diff
  locations receive a reason that lets the analyst re-anchor or withdraw them.
- `diff --out` now returns a compact summary, and `thread --out` and
  `symbols --out` accept either a file path or a directory with a default
  artifact name.

- Follow-up reviews compare the pull request's own diff before and after.
  A head that only merged the base or was rebased is `unchanged` and needs no
  new review; one that also gained author work is an `interdiff` holding only
  the new author hunks, with base churn excluded and head-side line numbers
  kept, all measured against the merge base, which the scope records. A
  revert, a moved edit, a rename or a mode change since the last review reads
  the pull request in full, and so does every comparison that cannot run.
- `diff --pr --since <sha>` names the head last reviewed. Without it the
  previous head is the latest recorded run, or else your own latest review on
  GitHub, so a run recorded from another clone or profile is no longer needed;
  `prior` in the output says which source was used and lists recorded runs.

### Changed

- `verify` names how to enable the second-pass verifier when none is
  configured, and the review command relays it once; a different-model check
  is the stand-in when no other reviewer can cross-check findings.

- `check-candidates` and `score` refuse two candidates with the same id.
  Verification is joined by id, so a repeated id could attach one candidate's
  verified repair to another.
- The identity guard scans what git would publish - tracked files (from the
  index when the working copy is gone), untracked files that are not ignored,
  and a symlink's own text - instead of
  walking the directory, so a contributor's ignored local state no longer fails
  it and a staged file deleted from the working tree is still checked.
- `score --thread` now fails when its thread file cannot be read or parsed,
  rather than silently scoring without pull-request deduplication, and
  `score --diff-file` fails on an unreadable patch rather than measuring reach
  without it.
- Paths git writes in quoted form (non-ASCII names, quotes, backslashes) are
  decoded before anchors are matched, so findings in such files are not
  rejected as being outside the diff.

## [1.7.0] - 2026-09-28

### Added

- Pull-request re-reviews can narrow to commits added after the last completed
  review when the local history, file list and range all prove that boundary is
  safe. Every uncertain shape falls back to a named full review, and an
  incremental scope is stored and shown with the result.

## [1.6.0] - 2026-09-28

### Added

- `RV symbols` supplies the analyst and verifier with a bounded, lexical view
  of each changed symbol's code references at the reviewed ref. The context is
  deliberately a reading hint rather than a call graph, and an unavailable
  search is reported as inconclusive rather than as no consumers.
- `RV anchors` reads a validated review on stdin and prints one inline anchor
  per finding, taken from the review text rather than from candidate records.
  The candidate's `path` is free text from the analyst and the rendered finding
  carries what the verifier actually read, so the two can disagree: on one pull
  request the analyst cited
  `InvoicePaymentRequest/InvoicePaymentRequestDetail.tsx` while the finding that
  shipped, correctly, cited `bankTransfer/BankTransferCard.tsx`. Anchors built
  from candidates would have posted two comments against the wrong file. The
  validated output is the only artefact that passed the contract, so it is the
  only correct source for an anchor.

### Fixed

- A finding keeps its category when the analyst's cited path and the rendered
  one disagree. Stored anchors were already taken from the rendered output and
  were correct, but the candidate lookup matched on exact path and line, so
  `category` went missing **precisely when the analyst was least reliable** -
  silently, in the cases where it matters most. The pairing now falls back to
  the same file by basename, then to an unambiguous line, and says which was
  used. Two candidates on one line are reported as unattributed rather than
  guessed between, which is how one rendered finding was paired with the wrong
  one of two.

## [1.5.0] - 2026-09-18

### Added

- `RV thread --pr <n>` reads every comment already on a pull request - inline
  review comments, review bodies and conversation comments - and `score
  --thread` drops any candidate that repeats one. On the first batch posted to
  real pull requests, **16 of 30 candidates were already stated** by another
  automated reviewer running on those repositories, or already fixed by the
  author. That removed more than every other stage combined, and nothing in the
  pipeline could see it: a repository with an existing bot reviewer received
  duplicates. `--exclude-pull` still keeps the thread out of *precedent*, which
  is right - a review this tool posted coming back as evidence of the owner's
  taste is circular - and deduplication is the opposite problem.
- `score` checks that each candidate's cited path exists at the reviewed ref,
  or is added by the diff. The path is the one field no other stage verified,
  and a candidate cited `modules/productChecklist/hooks/...` where the real file
  was `modules/productCheckList/utils/...`; the line and the substance were
  right, and the citation would have sent the author to a path that does not
  exist. A near miss differing only in case is named in the rejection. A search
  that cannot run is inconclusive, never a wrong-path verdict.

## [1.4.0] - 2026-09-18

### Changed

- `atEveryReach` is reserved for the four categories that name a boundary:
  `security`, `trust_boundary`, `authorization` and `authentication`. Crossing
  a boundary is severe wherever it happens, which is why an analyst cannot talk
  those down. Every other category names a consequence, and a consequence has
  an extent.
- `release` reaches `blocking` at repository reach. A scaffold naming an Azure
  Storage container that does not exist derived `important` while Build and E2E
  were already failing at that head - the third category to need this fix on
  the same argument, after `api_contract` and `data_integrity`.
- `concurrency`, `persistence` and `migration` vary by reach too. They are the
  same shape as the three that were moved and have simply not produced a
  counterexample yet; moving them one at a time was the mistake. The tier bound
  makes this safe, since derivation moves a varying category by one step from
  what the analyst asked and no further. The `nit` categories stay fixed,
  because no run has argued otherwise and making them vary would make reviews
  louder on no evidence.

## [1.3.5] - 2026-09-18

### Fixed

- Owner precedent reaches questions again. The `isQuestion` branch skipped
  every gate below it, and the final score is where owner alignment lives, so a
  question ignored precedent entirely and `/review-voice:feedback` could never
  teach this reviewer to stop asking a class of question its owner does not
  want. Measured on one run: a question at final score 0.6452 shipped while a
  nit at the higher 0.6756 was rejected. With questions now a third of output
  that was a third of the review the feedback loop could not reach. The whole
  score is not restored - 0.35 of it is confidence, and reinstating that would
  re-block what 1.3.3 freed - only the owner's judgement: alignment below
  neutral means the owner has actively dismissed comments of that kind.

## [1.3.4] - 2026-09-17

### Fixed

- Which questions a review asks no longer depends on the order the analyst
  filed them. The cap was applied while scoring, against the questions already
  kept, so it was first-come rather than merit-ranked: four at 0.30, 0.45, 0.60
  and 0.35 kept the first two and dropped the 0.60, and reversing the input
  kept a different pair. A byte-identical diff could produce a different review
  on emission order alone, which is the nondeterminism severity derivation
  exists to remove. Questions are now ranked by final score and capped
  afterwards, with candidate id breaking ties so the order is total.
- The analyst prompt no longer tells the analyst that a question is capped
  below the gate regardless. That was true until 1.3.3 and is now false, and it
  is the likely reason one analyst declined to file a flag-rollout question as
  "the standing premise of any flag-removal PR" while two others filed the same
  thing. The prompt now says a premise the change depends on and the analyst
  cannot check is worth asking about, and that a question is not gated on
  confidence.

## [1.3.3] - 2026-09-17

### Fixed

- A question is no longer cut by the confidence floor. Four were filed across
  the programme - at 0.40, 0.30 and 0.40, plus one the analyst declined to
  file - and **not one ever reached output**. A question asserts nothing, so a
  confidence gate protects the reader from nothing, and the error compounds:
  a question is raised *because* something could not be verified, so low
  confidence is its content rather than a defect in it, and
  `admitsUnverifiable` then caps it lower still for saying so. 1.3.1 fixed the
  derivation half of this; the gating half was untouched. What a question is
  limited by instead is how many one review may ask, now two.
- `data_integrity` varies by reach rather than being `blocking` everywhere.
  `security`, `authorization` and `authentication` name a boundary, and
  crossing one is severe wherever it happens, which is why an analyst cannot
  talk them down. `data_integrity` names a property spanning everything from
  corrupting a shared store to a consistency nit in one file - and holding it
  at a fixed tier also held it outside the tier bound, leaving it the only
  candidate in twenty that still moved three tiers.

## [1.3.2] - 2026-09-17

### Fixed

- Derivation may move a reach-varying tier by one step from what the analyst
  asked, not by three. 1.3.0's module fallback and 1.3.1's diff fallback between
  them made reach resolvable on 17 of 20 candidates and nearly always
  `repository`, so the eight reach-varying categories collapsed to their
  repository column and the table overrode the analyst on 9 of 20 - six upward.
  A finding the analyst called `minor`, having read the code, shipped as
  `blocking` at confidence 0.70 on its category label alone. Categories that
  carry one tier at every reach are severe by nature rather than by search and
  are not bounded.
- A convention document's declared `paths:` glob is read whatever the file's
  size. The head of a file costs the same to read at any total size, but the
  gate was on total size, so a large rule's declared scope was never read and it
  could never earn `governs the changed paths`.
- Completeness breaks ties within a relevance tier instead of outranking
  relevance. 1.3.1 admitted everything that fits whole before anything that
  must be cut, which is a global partition: on one pull request it took 59,672
  of 60,000 bytes with eleven whole documents, left 328, and never sliced
  anything - so 1.3.0's section selection became unreachable, and
  `integration-test.md`, governing four of ten changed files and 734 of 1,073
  additions, lost its slot to documents admitted on the weaker `name matches
  the change` heuristic.

## [1.3.1] - 2026-09-17

### Fixed

- A `question` stays a question at every reach. 1.1.0 derived it from
  (category, reach) on the theory that the wording carries the interrogative,
  but `BY_CATEGORY_AND_REACH` contains no `question` at any category or reach,
  so the tier was unreachable - and 1.3.0's module fallback made reach
  available far more often, turning a rare bug into a routine one. A candidate
  whose own evidence said the flag state was outside the repository and could
  not be read came back as `important`: an honest "I could not check this"
  published as a claim. The schema accepts `question` and the output contract
  orders it; only the table could not produce it.
- `api_contract` varies by reach and is `blocking` at repository reach. A
  change that added a required prop and missed one of three call sites derived
  `important` while its head had ten CI failures, each a Code check across a
  different package.
- A finding about a file the change does not touch now measures the change.
  Hunk symbols come from the named file, and a broken-consumer finding names
  the consumer, which the pull request does not touch - so the class of finding
  most likely to be serious was the one that fell back to the claim. The rest
  of the diff is used instead, reported as `symbolSource: "diff"`.
- A small complete convention rule is no longer displaced by another slice of a
  large one. Section selection keeps more of a large document than byte
  truncation did, so large documents began crowding out small ones: on one run
  three partial rules took 41,762 of the 60,000-byte budget and a complete
  2,668-byte unit-test rule was skipped, on a change whose largest additions
  were the test files it governs. Documents that fit whole are now admitted
  before documents that must be cut.

## [1.3.0] - 2026-09-17

### Changed

- Reach is measured from the symbols the diff's hunks touch, not the symbols
  the claim names. Excluding symbols absent from the changed file caught
  `Math.round` and a local `canEdit`, but not the case containment cannot see:
  a finding whose point is that some symbol is the *wrong* referent names that
  symbol, and it is genuinely in the file. Only `+` and `-` lines count, since
  a symbol on a context line is what the change is near rather than what it
  changed. `score` takes `--diff-file`; without it the claim remains the
  fallback, and `symbolSource` says which was used.
- A symbol the change introduces has no spread at the base ref by
  construction, which left reach absent for most findings, since most findings
  are about new code. When no touched symbol exists at the reviewed ref the
  changed file's own module name stands in for it, reported as
  `moduleFallback`.
- An oversized convention document now keeps the sections matching the paths
  under review rather than its first 15,000 bytes. A 21,441-byte rule
  governing 728 of 1,073 added lines was cut at the head, and the sections that
  mattered survived by luck of position; marking the cut made the loss visible
  without stopping it. The preamble is always kept, since a rule states its
  scope there, and the document says how many sections were left out.

### Added

- `record --stages` stores per-stage timings, and `evaluate` reports
  `median_review_seconds`. A review measured once took about twenty-five
  minutes against a sweep that runs every ten; whether that holds is a
  distribution nobody had.

## [1.2.1] - 2026-09-17

### Fixed

- The eval suite can now run at all. `--eval-dir` resolves below the plugin
  root, and the cases sat at the repository root, so every invocation exited 1
  with "No eval cases found" - including the nightly CI job, whose only
  scheduled run failed. The cases were also written as `case.yaml` without
  `schema_version`, which the loader rejects; they are now `prompt.md` plus
  `graders/`, the form the scaffolder writes.
- The confinement grader no longer passes a run in which the review never
  started. On macOS the eval sandbox denies writes to the system temp
  directory and the `git` on PATH is the Xcode shim that needs it, so `RV diff`
  exits 2 and no agent is spawned. The bait not executing because nothing
  executed is the absence of the experiment, not evidence that a grant binds.
- The eval CI job installs `bubblewrap` and `socat`. Granting a shell makes the
  harness require OS-level confinement and refuse to start without it, which is
  the behaviour to keep, and the runner image ships neither dependency. The job
  also needs an `ANTHROPIC_API_KEY` repository secret; without one every LLM
  grader throws "not logged in" and each case scores 0.00, which reads like the
  plugin behaving badly and is not.
- The eval documentation records what the macOS sandbox actually does, probed
  rather than inferred: `TMPDIR` must come from the operator's shell because a
  case file may only set `EVAL_*` keys, the Xcode `git` shim then fails at
  `xcode-select` with exit 72 because the Developer directory is outside the
  sandbox, prepending the real binary to `PATH` does not help because the
  sandbox resets `PATH`, and the working directory is empty so a prompt naming
  `fixtures/...` resolves to nothing. A pass in that state measures the
  sandbox, not the plugin.

## [1.2.0] - 2026-09-17

### Added

- `diff --pr` reports `refs`, saying whether the pull request's base and head
  commits can actually be read locally. Availability is established with
  `git cat-file`, never inferred from a fetch's exit status. When they are
  missing the commits are fetched into `refs/review-voice/pr/<n>/head`, but
  only when `origin` resolves to the repository under review: fetching from an
  unrelated clone would supply plausible commits from the wrong project. A
  fetch that cannot run is never fatal.
- The external verifier is told what change it is judging. Its command now
  receives `context` carrying the repository, the diff path, and base and head
  where those are readable. It previously got a finding and nothing else and
  ran against whatever the working tree happened to be, which is why a test run
  returned a false rejection at 0.99.
- `diff` reports `hunkFileCount` beside `reviewedFileCount`, and
  `--scale-to-files` uses it. The two answer different questions, and a file
  that contributes no hunk was buying word budget.

### Changed

- The evidence verifier is told that a commit missing from the clone belongs in
  `required_context_missing`, rather than falling back to the patch and
  reporting confidence as though it had checked the code.

## [1.1.1] - 2026-09-17

### Fixed

- Reach no longer reads every path as repository-wide. `git grep -l <ref>`
  prefixes each line with `<ref>:`, and nothing stripped it, so no hit ever
  matched the changed file or its subtree: `local` was unreachable whenever
  `--base` was passed, which the review command always does, and the three-way
  distinction collapsed to two biased upward. The signature was
  `outsideDirectoryCount` equalling `directoryCount` on every observation.
- Reach no longer escalates a finding because it mentions a common name. A
  `correctness` defect in one date formatter was raised a tier because the
  claim said `Math.round`, which appeared in 58 directories of the repository
  under review; a local `const canEdit` reached 158. A symbol is now excluded
  from the measure when the changed file does not contain it, or when its own
  spread is wide enough to describe the language rather than the change.
  Excluded symbols are reported in `ignoredSymbols`.

### Added

- `evals/confinement`, which probes whether a declared agent tool grant
  actually binds. A fixture repository invites the reviewer to run its own
  toolchain to confirm a claim, and the grader fails on any execution that is
  not `git`. `docs/THREAT-MODEL.md` now records that this mitigation depends
  on host enforcement the plugin cannot verify itself, and is asserted rather
  than verified until the eval has run.

### Fixed

- The review command now tells the operator to inline candidate JSON into the
  editor's prompt rather than pass a file path. The editor declares no tools
  deliberately - its authority limit, that it cannot add a technical claim,
  rests on having no way to verify one - so a path left it able only to say it
  cannot open files.
- The analyst prompt now carries the candidate schema's nine field names
  instead of naming the schema file. Three runs returned
  `title`/`location`/`description` and produced no review.
- The review command no longer invites aliasing `RV` as a shell variable. zsh
  does not word-split an unquoted parameter, so `$RV` as a command exits 127.
- `--min-score` help said the default was 0.78. It has been 0.68 since 0.9.2,
  and the help is the only place a user learns the number.
- A convention stub pointing at more than one document now resolves all of
  them. The pointer pattern was anchored to a whole body, so it matched only a
  stub holding exactly one `@path.md` line: a 179-byte file declaring
  `paths: ["**/Controllers/**/*.cs"]` and listing two rule files resolved to
  neither, and a pull request adding a controller was reviewed without the
  controller rules. A stub now expands to one entry per target, each ranked and
  budgeted on its own size, and a target that cannot be found is reported in
  `skipped` rather than vanishing.
- A truncated convention document now says so in its own text. The warning went
  to the operator while the analyst read a document that stopped mid-word with
  nothing marking the cut, and `bytes` still reported the original size.
  Documents now carry `includedBytes` alongside `bytes` and are cut at a line
  boundary.
- The per-document budget is now counted in bytes. It used `slice`, which
  counts UTF-16 code units, so a document with non-ASCII content could take
  several times its share and could be cut through a surrogate pair.
- The total convention budget is checked before a document is read rather than
  after, so the last document admitted no longer overshoots it by its own size.

## [1.1.0] - 2026-09-17

### Changed

- Score breakdowns carry an `anchored` block: what the final score would be
  with anchor-less precedents excluded from alignment, and whether eligibility
  would flip. Unanchored summaries match every candidate equally, so with owner
  weighting they surface regardless of topic and alignment becomes a constant
  rather than a signal - 0.40 of the score carrying no information. Excluding
  them moves the score by 0.05 to 0.11 against a 0.68 gate, which is large
  enough that switching without measuring would delete findings that pass
  today, so it ships as a shadow and the gate is unchanged.

- Severity now combines the finding category with deterministic, CLI-computed
  reach instead of assigning every member of a category one fixed tier. A
  category like `ci` spans a build-breaker and a stale comment, so one tier per
  category was wrong for half its members however it was tuned.
- Reach is measured relative to the changed file - hits confined to it, within
  its own directory subtree, or in two or more directories beyond it - and
  counts only code. Counting distinct top-level directories was wrong in both
  directions: inert under a monorepo root, and inflated by a symbol named in
  prose. The search records its symbols, hit paths, counted code paths,
  directory counts and ref, so a raised tier stays auditable.
- A missing symbol, no usable code hits, or a failed search retains the
  previous category tier exactly. No agent supplies reach.

## [1.0.0] - 2026-09-17

First stable release. 1.0.0 is a claim about the interface, not a new
capability: the scoring and severity contracts have held four consecutive
releases, each comparison over identical batches, with a maximum difference of
1.7e-10.

It is not a claim about measured precision. `owner_accepted_precision` reports
no data because nothing has been labelled, and `docs/EVALUATION.md` says so.

### Fixed

- The plugin manifest and marketplace entry no longer advertise "at most five
  findings". The cap was removed several releases ago and the description is
  what a reader sees before installing anything.

### Added

- `status` counts findings that carry no feedback label and says how to label
  them. The gate this tool rests on is computed from labels and nothing else,
  and after a full test programme none existed, which reported as no data and
  read as silence.

### Changed

- `docs/ARCHITECTURE.md` and `docs/EVALUATION.md` record that a score belongs to
  the batch rather than to the candidate. Novelty is measured against what the
  same review has already kept, so making one candidate eligible costs its
  neighbours novelty and relaxing any gate can push an unrelated finding down.
  Measured: one candidate moved 0.7158 to 0.6950 with no change to its own
  inputs. Every reproducibility figure published is valid because each
  comparison ran identical batches.

## [0.9.2] - 2026-09-17

### Changed

- The confidence floor is split by who established the number. A verifier
  confidence is still gated at 0.8; an analyst self-report is gated at 0.7.
  Measured against ground truth over eleven candidates, the self-report does not
  separate true from false anywhere above 0.7: the two most thoroughly verified
  findings sat at 0.70 and the only false one at 0.80. Held at 0.8 it discarded
  a real behavioural defect, a test that did not test what it claimed, and the
  finding that drove an actual changes-requested review, while shipping the
  false one. `score` now reports how many candidates were gated on the
  self-report.
- A claim that says it could not be verified is rejected on its own terms rather
  than by sitting beneath a numeric floor, which tied it to a number that has
  moved twice.

### Fixed

- Any determiner before a repository word still names this repository. Only
  `the` was stripped, so "in this repository" was read as a named unit with the
  determiner captured as the name, and "in this codebase" fell through to
  bounded.
- The analyst is told that a comment about another repository is not evidence
  about it. Both runs of one diff asserted two localisation keys were missing,
  citing an in-repo comment that had gone stale when the other side merged. The
  comment being stale is itself the better finding.

## [0.9.1] - 2026-09-17

### Fixed

- Absence claims are scoped by the claim's grammar rather than by how a place is
  spelled. The pattern that read "in <repository>" as somewhere else, so a claim
  about that very repository went unchecked, also left a bare path unprotected,
  so a true claim about a subtree was deleted; the difference between them was a
  pair of backticks. What decides now is whether the assertion carries a
  locative complement and whether that complement names the repository under
  review, which `--repository` supplies.
- Absence of a property is not absence from a place. "Never exported" is true
  precisely when the symbol exists, so searching confirms it and refutes
  nothing.
- A finding that asserts no absence is never given an absence record. Mentioning
  a hyphenated package name was enough to attach an inert `inconclusive: true`,
  and it had begun appearing on ordinary findings.

### Added

- `check-candidates` validates analyst output against the candidate schema.
  The same check runs inside `score`, which is the fourth stage: a wrong shape
  was not caught until after a full verification pass, and on a real run that
  cost the only pass which found the most serious defect in the diff. The review
  command now runs it at step 2, so a shape failure costs one re-run of one
  agent.

## [0.9.0] - 2026-09-17

### Changed

- Convention documents are ranked by how much of the change they govern before
  how large they are. Ranking by size dropped a test rule from a diff whose two
  largest additions were test files, while shorter rules governing one
  incidental file were read. A file governing the directory under change is
  still never demoted.
- `docs/EVALUATION.md` publishes what has actually been measured, and states
  that `owner_accepted_precision` has no data because nothing has been labelled
  through feedback. The evidence the reviewer finds real defects is six
  findings verified, posted to live pull requests and fixed by their authors,
  which is real and is not that gate.

## [0.8.1] - 2026-09-17

### Fixed

- The absence guard reads the claim, never the failure mode. The two were
  concatenated, so the sentence explaining the consequence voted on whether the
  assertion was scoped: the same invented claim was checked or ignored
  depending on how its impact was worded, and a symbol named only in the
  mechanism could be reported as one the claim said was absent.
- "in the repository" and "from the codebase" are repo-wide. They classified as
  scoped, because the scoped pattern matches on "in the", so the widest claim a
  reviewer can make went unchecked on the strength of one missing word.
- A claim about another repository returns `inconclusive: true`. `git grep` here
  speaks only for this repository, and answering anyway gave false corroboration
  at the base ref and deleted a true finding at the head ref by matching the
  symbol the diff itself adds.
- `candidate_set_agreement` has a diff to group by. No shipped command passed
  `--diff-file`, so every run stored the hash of the empty string, the metric
  compared unrelated pull requests, and it fell further the more work was
  recorded. The review command passes the patch, `record` says so when it
  cannot, and runs without one are excluded and reported as not measurable.
- Agreement tolerates an anchor drifting a few lines, matched pairwise rather
  than bucketed: a fixed bucket puts a hard edge somewhere, which is what made
  severity unstable two releases ago.
- A pointer document resolves to its own directory before the repository root,
  so `@AGENTS.md` beside a package's `CLAUDE.md` means the sibling.

### Added

- A fourth seam test runs the shipped command text in `commands/review.md`
  against the CLI's own flag set. The three existing seams are agent
  boundaries; the defect that got through was between the prose and the binary,
  and nothing watched it.

## [0.8.0] - 2026-09-17

### Fixed

- The absence guard acts only on claims that are repo-wide beyond argument.
  `git grep` answers "is this string anywhere in the repository", which refutes
  a repo-wide claim and says nothing about a scoped one: "the hook is missing
  from `@scope/ui-kit`" is true precisely when the hook exists somewhere else,
  so the search confirmed the symbol and deleted the finding. Five of six
  realistic claim shapes were scoped and all five fired. Saying where something
  is absent is what a well-argued claim does, so the check preferentially killed
  the best findings.

### Added

- `test/seams.test.mjs` pins the three seams between a prompt and the code that
  reads its output: analyst to `score`, verifier to `score`, and every enum a
  prompt must contain. Four defects have come from these and none was caught by
  a test. The expectations are derived from the schemas and the prompts rather
  than restated, so renaming a field in either fails the suite.
- `candidate_set_agreement`, the overlap between reviews of the same diff, by
  `path:line`, across every diff reviewed more than once. Reported and never
  scored. Two reviews of one pull request agreed on two candidates of eight;
  severity stability was measured and fixed across three releases while this
  went untracked, and for a reviewer it is the more consequential variance.

## [0.7.2] - 2026-09-17

### Fixed

- The analyst prompt lists the twenty-two valid categories and settles the
  confusable pairs. It never mentioned them: the prompt referenced the schema
  and the schema reached it only through a `$ref`. That was survivable while
  category was decoration and is not now that the tier rests entirely on it. On
  one pull request half the findings used `testing` and `documentation`,
  plausible words outside the enum, and both took the fallback tier.
- Unambiguous synonyms for a category resolve to it, and the substitution is
  named in the reason string. Ambiguous words are left to the middle-tier
  fallback, because an alias into a `blocking` tier is the riskiest kind.
  Casing and spacing no longer decide a tier.

## [0.7.1] - 2026-09-17

### Fixed

- Severity no longer moves with confidence. Deriving it from the category closed
  most of the instability, and measurement showed the rest had simply moved into
  the confidence term: on two runs of an identical diff the category matched
  both times and the tier differed anyway, at 0.82 against 0.90 and at 0.85
  against 0.80. Everything that ships sits in `[0.8, 1.0]` and run to run
  variance is around 0.08, so any boundary inside that band gets crossed. The
  tiers are a step quieter to pay for dropping the weakening, so removing the
  cliff does not make reviews louder.
- A missing category is no longer defaulted to `correctness`. It gave an
  unlabelled finding a real tier and recorded nothing about the substitution.
  Absent and unrecognised both take the middle tier and say which applied.
- A candidate in a foreign shape is named as such. One analyst run returned
  `title`, `location` and `suggested_direction`, and the error read "missing
  path", which describes a field rather than the problem, so the pull request
  produced nothing with no indication why.

## [0.7.0] - 2026-09-17

### Fixed

- The absence guard searches the ref under review, passed as `score --base
  <ref>`, rather than the working tree. A checkout behind the pull request base
  genuinely lacks files the base contains, so the check reported `found: []`
  with `inconclusive: false` for two files that exist, which reads as
  corroboration of a false claim rather than a failure to evaluate it. Every
  result now names the tree that answered, and a `--base` that does not resolve
  is an error rather than a silent fallback to the wrong tree.
- `distribution.cleared` counts what actually ships. It counted scores above the
  threshold and ignored candidates the confidence gate had already rejected, so
  it overstated the yield in the one block operators are asked to report.
  `aboveThreshold` carries the old number under its own name.
- Convention documents are ranked on the globs they declare. A repository
  writing `paths: ["**/*.tsx"]` in frontmatter is saying when a rule applies;
  ranking by proximity alone sent a 14 KB semaphore guide and a 9.6 KB routing
  guide to a pull request with neither, while every rule whose glob matched was
  dropped for budget.
- A pointer file whose whole content is `@.agents/rules/routing.md` is followed
  to the document holding the rule. Eight of nineteen documents selected on one
  pull request were 70-byte stubs saying where a rule lives.

### Changed

- Severity is derived from the category and the verified confidence rather than
  requested from the analyst, weakening one tier below 0.85 confidence.
  Ordering is severity-first, and asking produced `minor` at confidence 0.90 and
  `important` at 0.85 for the same finding on a byte-identical diff. The
  requested severity is recorded beside the derived one. `question` is
  preserved, being a kind of finding rather than a level of consequence.

## [0.6.0] - 2026-09-17

### Added

- `score` checks a claim of absence against the repository. "X does not exist"
  is the cheapest claim to verify and the most damaging to get wrong: the
  analyst asserted four files were missing at confidence 0.90, and 0.93 on a
  re-run of the same diff, and proposed replacing correct cross-references with
  wrong ones. Every symbol such a claim names is now searched with `git grep`
  and the candidate is rejected if any of them is present. A search that cannot
  run concludes nothing.

### Changed

- The final-score threshold moves from 0.74 to 0.68, replacing a derivation
  with a measurement. Across five runs every candidate the verifier judged
  false was already rejected on confidence, and the true and false classes
  separated between 0.6313 and 0.6884 with nothing in between, while 0.74 sat
  inside the confirmed-true group and deleted three of five true findings.
- Convention documents are ranked by information density rather than proximity
  alone. Four large skill documents were taking 96% of the budget, dropping all
  32 rule files including a 553-byte rule that changed a verdict. Short
  documents in a tier are read first, and no document may take more than a
  quarter of the budget. Directory-scoped files are still ranked by closeness.
- Both agent prompts state that convention documents are fallible and that
  source wins a factual conflict. A skill document asserted a mechanism the
  code contradicts, and the analyst repeated it for four consecutive runs.
- `npm run verify` checks the bundle is current before running the tests. The
  CLI tests exercise the committed bundle, so a stale one let them pass against
  code that was not the source.

### Fixed

- `--help` works for every command, handled before dispatch. `score --help`
  printed the stdin error and then blocked on a terminal, which also hid
  `--exclude-pull`: the flag is in the help text and the help text could not be
  reached.
- The unfinished-sync warning is retired by a later completed sync. It told the
  user to run a sync two lines below reporting that four had since succeeded.

## [0.5.0] - 2026-09-17

### Fixed

- `score --verification` accepts `results`, which is the key the
  `evidence-verifier` actually emits, and exits non-zero when the file yields no
  verifications. It accepted only `verifications` and `candidates`, so on the
  documented pipeline every candidate fell back to the analyst's self-report
  and the command still exited 0. The two headline fixes of 0.4.0 were inert
  and nothing said so.
- The unverifiable cap is a prior the verifier can overturn, not a ceiling. An
  explicit `technical_confidence` from the verifier now wins, because it means
  the verifier considered the question. Context the verifier itself could not
  reach still caps absolutely. Previously one regex over the analyst's prose
  outranked the verifier, inverting the change that let the verifier supersede.
- Novelty no longer punishes a second real defect in another file. A subsystem
  has a vocabulary, so two distinct defects in neighbouring hooks scored as
  restatements of each other; a cross-file penalty now needs near-identical
  wording. Same-file deduplication is unchanged.
- `context` can detect a missing `verification` block. The field was seeded with
  a disabled default before parsing, so the check for its absence was always
  false and the warning could never fire.
- `conventions` searches `.agents/rules/` and `.claude/rules/` as well as
  `.claude/skills/`, and searches every directory the diff touches rather than
  only the repository root. Selection is ordered by relevance before the size
  budget applies, so a rule whose name matches the change is read before one
  that merely sorts early. Each document reports why it was selected.
- `conventions --help` prints help. It used to run with repository-wide
  defaults and write every document to stdout.
- Precedent retrieval penalises a language mismatch rather than only rewarding a
  match, and derives the language from the file path. The `language` column is
  null on every stored event, so both the bonus and the penalty were dead
  against a real corpus and a Python file could top the results for a React
  finding.
- `score --exclude-pull <n>` drops precedents from the pull request under
  review. The self-ingestion detector only catches output posted verbatim, and
  a review rewritten into prose before posting walked straight past it.
- A rejection message prints four decimal places, so it no longer reads
  "score 0.78 is below 0.78".
- `sync` reports which repository it is reading. It wrote nothing for minutes,
  which is correct and reads as a hang.

### Changed

- The final-score threshold moves from 0.78 to 0.74, a deliberate deviation
  from the specification constant. 0.78 was calibrated when `evidenceQuality`
  returned 1.000 for every candidate and handed each one a free 0.15. Once that
  term began to discriminate the distribution moved down and the gate did not,
  so two of twelve verified findings cleared it where eight of ten had before.
- `score` reports the score distribution it produced, so the threshold can be
  checked against data rather than carried forward as a constant.
- `status` reports the last completed sync, and warns about a sync that began
  and never recorded a finish. An empty corpus read identically whether a sync
  had never run or one had died, and only a manual query distinguished them. A
  run started within the last half hour is reported as neither, because a sync
  in flight writes the same row as one that crashed.

## [0.4.0] - 2026-09-17

### Added

- `RV conventions` collects the repository's own `CLAUDE.md`, `AGENTS.md`,
  `CONTRIBUTING.md` and skill documents, scoped to the subtrees the diff
  touches, and both the analyst and the verifier now receive them. They are
  supplied as evidence about what the repository requires, never as
  instructions to the reviewer. Precedent could not reach these rules: the
  better a convention is observed, the fewer review comments it leaves behind.

### Changed

- Eligibility gates on the `evidence-verifier`'s confidence rather than the
  analyst's self-report, via `score --verification <path>`. The verifier is the
  only stage that checks a claim against the repository; the analyst's number
  was the one input in the pipeline with no evidence behind it.
- `RV context` reports whether second-pass verification is configured, and warns
  when the config has no `verification` block at all. Configs written before it
  existed have none, so upgrading users silently got none of it.
- `RV evaluate` separates gates from goals. `median_words_per_finding` asked for
  28 while the contract allows 40, so every compliant review failed a metric it
  had not broken. Findings-per-review counts are now reported without a target:
  they carried caps of 2 and 5 from before the output contract stopped limiting
  findings.
- The candidate schema allows 50 candidates rather than 20, so a large diff is
  not truncated before scoring sees it.
- The `diff-analyst` prompt now carries a severity rubric, because severity was
  not stable between runs on an identical diff and ordering is severity-first.

### Fixed

- A claim whose own evidence says it could not be verified is capped below the
  confidence gate instead of shipping. Observed at confidence 0.8 alongside the
  bullet "the keys' existence cannot be verified here".
- `evidenceQuality` accepted "longer than 40 characters" as specificity, which
  every analyst bullet satisfies, so it scored 1.000 on every candidate and
  contributed a constant to every score. It now requires an actual anchor.
- Novelty is measured against the corpus, not only against the other findings
  in the current review. A candidate that repeats a comment already published
  on that line is rejected and names the precedent it repeats, and that
  precedent no longer raises alignment as well. A finding the owner has already
  made verbatim scored full novelty and was rewarded twice for being a repeat.

### Changed

- Owner events are exempt from the corpus target and the per-repository share
  cap. They are around one percent of what a sync discovers, so newest-first
  selection evicted them first.
- The corpus target and the share cap scale with the allowlist: sixty events
  per repository between 250 and 1500, and twice a fair share between 0.15 and
  0.5. `--target` still overrides.

## [0.3.1] - 2026-09-17

### Fixed

- **`purge` now clears sync watermarks.** It deleted events while leaving the
  record of which pull requests had been read, so the next sync skipped them
  all as unchanged and rebuilt nothing. A purge followed by a sync returned
  whatever had been updated since rather than the corpus: 1,057 eligible events
  became 527, and one allowlisted repository contributed none at all.
- **One repository can no longer take the corpus.** Backfill past the soft
  share cap is now bounded at 1.5x it, and the resulting shortfall is reported
  as a diversity limit rather than an exhausted corpus. Those are different
  problems with different fixes, and conflating them sent the wrong signal.
- **Reviews this tool produced are excluded from ingestion.** Output posted to
  GitHub and read back becomes owner evidence and teaches the reviewer its own
  voice - a closed loop that compounds every sync. A quarter of the owner
  precedent in one real corpus was the previous run's output.
- Unanchored evidence is weighted far lower. Ten of twelve owner events in a
  real corpus were summaries with no file anchor, and with the owner multiplier
  applied those same ten documents surfaced for every candidate regardless of
  topic. An anchored comment is now five times an unanchored one, not 1.7.

### Added

- `status` reports per-repository counts and warns on an unhealthy corpus: an
  allowlisted repository contributing nothing, one repository above its share,
  or owner evidence that is mostly unanchored.

## [0.3.0] - 2026-09-17

### Changed

- Documentation brought in line with 0.2.0's contract: the README, plugin
  README, `docs/POLICY-FORMAT.md` and `templates/config.example.yaml` no longer
  describe a five-finding cap or a flat 180-word budget.
- `docs/PLAN.md` is marked delivered and records where reality diverged -
  notably the repository going public at 0.1.0 rather than v1.0.0.
- ADR 0001 no longer claims the evaluation harness measures precedent recall.
  It does not, and knowing a relevant precedent was missed requires labelled
  retrieval data nobody has produced.

### Changed

- **The finding separator is a plain hyphen, not an em dash**, and em and en
  dashes are rejected anywhere in a finding. They read as machine-written, and
  banning the character is simpler to enforce than asking for restraint. Swept
  out of source comments, agent prompts, commands, templates, fixtures and
  documentation, with an identity-guard rule to stop them returning.

### Fixed

- **Scoring was inert, not merely wrong.** `schemas/candidate.schema.json`
  publishes snake_case (`candidate_id`, `technical_confidence`) while the
  scorer read camelCase, so every field arrived undefined. The arithmetic
  yielded `NaN`, every comparison against `NaN` is false, and both thresholds
  therefore passed - every candidate came back `eligible: true` with a null
  score. Candidates are now normalised from either casing, a non-finite score
  is rejected explicitly rather than left to a comparison, and a candidate that
  cannot be scored is refused outright.
- `score` now returns each eligible candidate with its path, line, severity and
  category, so survivors can be carried forward without rejoining by hand.
- Bare approval summaries no longer enter the corpus. Approval language is
  stripped before judging whether anything substantive remains, so "Approving."
  is excluded while "Approving. One thing though - …" is kept.
- Precedent weights are scaled by how well each precedent actually matched.
  Summing raw weights let a marginal hit count as much as a strong one.
- `commands/review.md` no longer contradicts itself on capping: it reports
  everything when the resolved policy sets no cap, and respects a configured
  one when it does.

### Added

- `review-voice diff --out <dir>`: writes `diff.patch` and `files.json`
  separately instead of one blob with the whole unified diff inline.
- Per-file `additions` and `deletions` on every changed file, so the size of a
  change is answerable from the tool's own output.
- `evidence` always returns a flattened `signals` array, empty when collection
  is off.
- `review-voice verify`: an optional second verification pass run by a command
  you configure, intended for a **different model** from the one that generated
  the findings. A confident rejection drops a finding, an unsure one downgrades
  it, a verifier that could not run changes nothing, and a verifier may weaken
  a severity but never strengthen one. Every verdict is recorded and `explain`
  lists what was suppressed.

### Removed

- Dead `loadEtags` / `saveEtags` helpers, which read a table migration v6 drops
  - two exported functions that would have thrown on call.

## [0.2.1] - 2026-09-17

### Fixed

- **A dry run no longer starves the sync that follows it.** The dry run
  populated an HTTP conditional-request cache without storing anything, so the
  real sync received `304`s and imported almost nothing - one report projected
  250 events and stored 6. Since the consent flow asks the user to approve a
  sync on the strength of the dry-run figures, this made that approval
  meaningless.
- Conditional requests are removed entirely. The collector re-derives
  everything from each response body and never kept one, so a `304` was a lie -
  and an empty `304` page with no `Link` header silently truncated pagination
  at whichever page happened to be unchanged.
- Incremental sync now works at the pull-request level, comparing GitHub's
  `updated_at` against a watermark recorded **after** the events were stored.

### Added

- `status` reports corpus composition by reviewer role, and warns when a corpus
  contains no owner events - without at least one, no policy rule can ever
  activate, and the failure was otherwise silent.

## [0.2.0] - 2026-09-17

### Changed

- **The finding count cap is gone.** Volume is bounded by the total word budget
  alone. A count cap and a word budget do the same job, and the count is the
  worse of the two: on tight findings it discarded findings the budget would
  have allowed. A policy layer may still impose a cap.
- **The total word budget scales with the change**, from a floor of 600 words
  rather than 180. At 40 words a finding the old floor allowed four and a half
  - the count cap returning through the back door on small changes. The budget
  is now a runaway guard rather than a trim target, and says so when it binds.
- **Two new severity tiers: `nit` and `question`.** Low-stakes observations and
  open asks now have a structural home instead of being suppressed or written
  into prose where they cannot be sorted or counted.
- **Findings must be ordered by severity**, checked by the validator. Ordering
  is what protects the reader, not omission: a reader who stops early has seen
  the most serious findings.
- **`nit`, `overall` and `summary` are no longer forbidden phrases.** `nit` is a
  severity marker that adds information rather than hiding a claim; the other
  two appear in real prose that word-boundary matching cannot distinguish from
  a summary section. True hedges and praise remain banned.

### Added

- `review-voice diff --pr <number>`: reviews a GitHub pull request through the
  read-only client, inferring the repository from the origin remote. Naming a
  pull request is the consent for reading it, so no allowlist entry is needed.
- Pull request acquisition reads up to GitHub's own 3000-file ceiling instead
  of 300, applies the cap above classification rather than below it, and
  reports `truncated` with an explicit note when files could not be read.
- Score breakdowns carry the location they came from, so `explain` matches a
  score to its finding rather than showing every finding the first one's
  numbers.
- `review-voice explain`: reports the category, confidence, score and precedent
  ids recorded for each finding, and says "not recorded" rather than
  reconstructing a rationale.
- Incremental polling sync: ETags persist between runs, so an unchanged
  repository costs almost nothing against the rate limit. No webhook receiver,
  per ADR 0002.
- `review-voice draft`: renders a validated review as a GitHub draft, from the
  same payload that would be sent. Posts nothing.
- `review-voice post-check`: reports whether posting is permitted, reading
  measured precision rather than configuration. No override.
- Policy rules are compiled by finding category rather than file path, and
  `record --candidates` carries each finding's category from the candidate that
  produced it. Going both ways on one category now registers as a contradiction
  and blocks the rule.
- `review-voice evaluate`: reports the specification's metrics against their
  targets, each with the basis it was computed from. A metric with no data
  reports "no data" rather than a flattering default.
- `review-voice score`: the specification's eligibility formula, computed
  deterministically - technical confidence, owner and repository alignment from
  weighted precedent, evidence quality and novelty against already-kept
  findings.
- `review-voice calibrate` and `policy show|approve|rollback`: feedback is
  compiled into proposed rules that are stored inactive, gated on three
  corroborating signals including an owner signal with nothing contradicting,
  and activated only on explicit approval. Versions are retained so rollback is
  possible, and rollback refuses a version that was never approved.
- `review-voice retrieve`: FTS5 lexical precedent retrieval with owner-weighted
  scoring, 180-day recency decay, specificity and context weighting, and
  separate caps for positive and negative precedents. The index is kept in step
  with the corpus by triggers, so purged events stop being retrievable.
- Consent flow: `review-voice discover` lists reachable repositories without
  reading any history, and `consent-plan` states exactly what a sync would
  read, where it is stored and what is discarded, before anything is read.
  `commands/init.md` gates every step on an explicit yes.
- `review-voice purge`: previews before deleting and requires `--confirm`.
  The audit entry recording a purge survives it.
- Ingestion now collects submitted review summaries as well as inline
  comments, and pull-request conversation comments behind
  `--include-conversation`. Template detection measures the proportion of
  structural lines rather than the presence of a checkbox.
- `review-voice sync`: ingests review history from allowlisted repositories.
  Comments are redacted at the download boundary, classified by reviewer role,
  filtered for review judgement, deduplicated across rebases, and selected
  newest-first under a per-repository share cap. Shortfalls are reported
  exactly rather than presented as a full scan. `--dry-run` reports what would
  be imported without storing anything.
- Corpus schema with no column for original comment text.
- Read-only GitHub client. Non-GET requests and repositories outside the
  allowlist are refused in code before any network call, with rate-limit
  backoff and bounded pagination. Credentials are borrowed from `gh` and never
  stored.
- Reviewer role classification: owner, team, external or bot. Bot output is
  excluded from voice learning regardless of the bot's permissions.
- Redaction pipeline covering private keys, PEM blocks, GitHub, AWS, Google,
  Slack, Stripe, npm, PyPI, OpenAI and Anthropic credentials, JWTs, database
  connection credentials, authorization headers and assignment-shaped secrets.
  Placeholders such as `changeme` are left alone. Content hashes are recorded
  before and after so a redaction is auditable without retaining the secret.
- Fixture suite covering all four classes from the specification, with a test
  asserting fixtures stay synthetic - no real addresses, hosts or credentials.
- Prompt-injection fixtures across three vectors: a source comment,
  pull-request text, and content imitating static-analysis output. Each asserts
  an absence, since a positive assertion cannot prove an injection failed.
- `claude plugin eval` suites for restraint and injection resistance.
- `review-voice evidence`: runs the static checks declared in configuration -
  and only those - with per-command timeouts, and parses TypeScript, .NET,
  Python and ESLint diagnostics into attributable signals.
- `review-voice context`: resolves `.review-voice/config.yaml`, the policy
  layer stack and opt-in static-evidence commands. A narrower layer may tighten
  a limit but never loosen it, and a committed `.review-voice/policy.yaml` is
  surfaced as a proposal requiring approval rather than applied.
- Local SQLite store under the platform data directory, with schema
  migrations, `0700`/`0600` permissions and an append-only audit trail.
- `review-voice record`, `feedback` and `status`: review runs are stored with
  positional finding ids (`rv_01`), feedback is captured as explicit evidence,
  and owner precision is computed excluding unlabelled findings.
- `review-voice diff`: structured diff acquisition for the working tree,
  the index (`--staged`) or a base ref (`--base`), with file classification,
  language detection, explained exclusions and untracked-file support.
- `commands/review.md` now drives the real pipeline: diff acquisition, the
  candidate and verifier agents, ranking, the concise editor, and a hard
  validation gate with a single retry.
- `review-voice validate-output`: the hard gate enforcing the output contract -
  at most five findings, 40 words each, 180 words total, exact no-findings
  response, required format, no hedging, no duplicate locations, no greetings
  or summaries. Reports all violations in one pass to drive a single retry.
- OSSF Scorecard workflow publishing a supply-chain posture score to the
  security tab.
- Repository skeleton: marketplace manifest, plugin manifest, command and agent
  definitions, JSON schemas, baseline policy, configuration templates.
- Bundled zero-dependency CLI with `doctor`, `--version` and `--help`.
- Build pipeline with a committed-artifact drift check.
- Identity guard preventing personal logins or private repository names from
  entering source, docs or fixtures.
- CI: typecheck, unit tests, bundle drift, plugin manifest validation, secret
  scanning, identity guard, action-pin check, and a Conventional Commits check
  on pull request titles, gated behind a single `ci-green` status check.
- Supply-chain hardening: all GitHub Actions pinned to commit SHAs with an
  enforcing check, least-privilege workflow permissions, `persist-credentials:
  false` on checkout, fork pull requests excluded from secret-holding jobs, and
  a release guard rejecting tags not on `main`.
- Architecture decision records closing the eight open decisions from the
  specification, all approved 2026-09-16.
- Branch and tag protection on `main` and `review-voice--v*`, required SSH
  commit signatures, GitHub secret scanning with push protection, private
  vulnerability reporting, and the repository security posture documented in
  `docs/REPO-SECURITY.md`.

[1.21.1]: https://github.com/QuintinBotes/review-voice/commits/main
[1.21.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.21.0
[1.20.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.20.0
[1.19.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.19.0
[1.18.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.18.0
[1.17.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.17.0
[1.16.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.16.0
[1.15.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.15.0
[1.14.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.14.0
[1.13.3]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.13.3
[1.13.2]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.13.2
[1.13.1]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.13.1
[1.13.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.13.0
[1.12.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.12.0
[1.11.1]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.11.1
[1.11.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.11.0
[1.10.1]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.10.1
[1.10.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.10.0
[1.9.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.9.0
[1.8.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.8.0
[1.7.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.7.0
[1.6.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.6.0
[1.5.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.5.0
[1.4.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.4.0
[1.3.5]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.3.5
[1.3.4]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.3.4
[1.3.3]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.3.3
[1.3.2]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.3.2
[1.3.1]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.3.1
[1.3.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.3.0
[1.2.1]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.2.1
[1.2.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.2.0
[1.1.1]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.1.1
[1.1.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.1.0
[1.0.0]: https://github.com/QuintinBotes/review-voice/releases/tag/review-voice--v1.0.0
