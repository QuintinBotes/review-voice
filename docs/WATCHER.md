# Review Voice as a watcher: specification

**Status:** Accepted · **Date:** 2026-10-25
**Decisions:** [0021](adr/0021-agents-run-in-a-confined-headless-runner.md)
to [0031](adr/0031-a-github-action-runs-one-review-per-pull-request-event.md)

Review Voice reviews a pull request well once someone drives it. Today that
someone is a person or a long prompt. They run about fifteen commands in
order, launch five kinds of agent, and relaunch an agent when a check refuses
its output. They also keep their own list of which pull requests need a review
and which heads were already reviewed, and decide when to post. This
specification moves that work into Review Voice. Anyone can then point it at
their review requests and trust it to review, decide and post, every time,
with the same gates it applies today.

## Goals

1. **One command reviews one pull request end to end.** `review-voice review
   --pr <n>` runs every stage, agents included, validates each stage's output,
   records the run and computes the verdict. With `--post` it also posts.
2. **One command keeps watching.** `review-voice watch` finds every pull
   request that needs the owner's review, reviews each new head once, posts the
   verdict and remembers what it did. It can loop on an interval or run one pass
   for a scheduler.
3. **Nothing posts without an independent challenge.** A finding reaches GitHub
   only after the evidence-verifier verified it, `score` made it eligible, and a
   separate challenger that never saw the verifier's reasoning failed to refute
   it.
4. **Repositories add review lanes without code.** A second analyst, such as a
   structure lane, is a configured lane with its own prompt, eligibility rule
   and severity rule.
5. **Cost is a setting.** `fast`, `standard` and `thorough` choose which stages
   run and on which model. `auto` picks one from the change.
6. **It works on day one.** A new user gets a sensible voice and policy before
   any history is synced, and a team can pool several reviewers' history.
7. **It proves its precision.** Review Voice follows what happened to every
   finding it posted, and `evaluate` reports how many were fixed or dismissed.
8. **It runs in CI.** A GitHub Action runs one review per pull request event.

## Non-goals

- **A hosted service or GitHub App.** ADR 0002 keeps Review Voice local-first.
  The Action runs in the user's own CI with the user's own keys.
- **Changing what makes a finding postable.** The verifier, scoring, severity
  derivation, output contract and posting writer keep their rules. This
  specification adds a gate (the challenge). It removes none.
- **Organisation-wide policy authority.** ADR 0006 still applies. A team
  profile pools history, and the owner still approves policy.
- **Auto-merge, dismissing reviews, or writes other than the one review.** The
  watcher makes no write but the review. The writer's second path, the reply
  (ADR 0035), is reached only by `reply --confirm`.

## Who uses it, and how

- **An individual reviewer** runs `review-voice watch --interval 2h --post` on
  their machine. It reviews their requests and follow-ups across the
  repositories they allowlisted, in their voice.
- **A team** adds the Action to a repository. Each pull request event runs
  `review --post` with the team profile. Prior runs are cached between events.
- **Anyone, once** runs `review-voice review --pr 123 --repository owner/repo`
  in a clone, reads the validated review on stdout and decides whether to post.
- **The interactive `/review-voice:review` command** keeps working. It runs the
  same stages with the host's agents. The driver and the slash command share
  the stage definitions, so they cannot drift.

## The data model

These shapes are the contract between the new commands. Field names are the
JSON names written to disk and stdout.

```ts
// A pull request the queue found, and what to do with it.
type QueueSource = 'requested' | 'assigned' | 'team' | 'follow-up' | 'dismissed' | 're-requested';
type QueueAction =
  | { kind: 'review' }                 // the head has no recorded run
  | { kind: 'verdict-only' }           // run recorded, no review posted for this head
  | { kind: 'recheck-ci' }             // posted as COMMENT only because CI was red
  | { kind: 'carry' }                  // scope unchanged since a recorded run
  | { kind: 'skip'; rule: string };    // a skip rule matched; `rule` names it
interface QueueEntry {
  repository: string;                  // owner/name, always inside the allowlist
  pull: number;
  head: string;                        // full sha
  author: string;
  sources: QueueSource[];              // every reason it is in the queue
  action: QueueAction;
  createdAt: string;                   // ISO; the queue orders oldest first
}

// What the watcher remembers per head. One row per (repository, pull, head).
type HeadStatus = 'reviewed' | 'posted' | 'carried' | 'waiting-ci' | 'held' | 'failed' | 'failed-open' | 'failed-closed' | 'skipped';
interface WatchHead {
  repository: string; pull: number; head: string;
  runId: string | null;                // review_runs.review_run_id
  event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES' | null;
  reviewUrl: string | null;
  status: HeadStatus;
  detail: string | null;               // the refusal, failure or skip reason
  attempts: number;                    // failed attempts on this head, in any of the three failure statuses
  updatedAt: string;
}

// One agent invocation, as the runner sees it.
interface AgentSpec {
  name: string;                        // file stem under agents/, e.g. 'diff-analyst'
  model: string;                       // resolved from the mode
  tools: string[];                     // from the agent's frontmatter
  schema: object;                      // JSON Schema the output must satisfy
}
interface AgentResult { ok: boolean; output: unknown; costUsd: number | null; seconds: number; error?: string }

// A configured analyst lane.
type LaneSignal = 'removed-controls' | 'risk-markers' | 'type-escapes' | 'branch-growth' | 'size-crossing';
interface Lane {
  name: string;                        // 'diff' is built in and always on
  agent: string;                       // agent file stem, e.g. 'structure-analyst'
  prefix: string;                      // candidate_id prefix, e.g. 'st_'
  when: { minChangedSourceLines?: number; paths?: string[]; excludeKinds?: ('test'|'docs'|'config'|'generated')[]; signals?: LaneSignal[] };
  severity: { cap?: Tier; escalate?: { to: Tier; requires: 'blocker_confirmed' } };
}

// The plan a mode resolves to: which stages run, on which model.
type StageName = 'intent' | 'lanes' | 'verify' | 'reproduce' | 'second-pass' | 'tie-break' | 'challenge' | 'edit';
interface StagePlan { mode: 'fast' | 'standard' | 'thorough'; stages: Record<StageName, { run: boolean; model: string | null }>; reason: string }

// The challenger's answer for one eligible finding.
interface ChallengeVerdict {
  candidate_id: string;
  verdict: 'confirmed' | 'partly' | 'refuted';
  line_ok: boolean;                    // the anchor is the line the claim is about
  corrected_line?: number;             // when line_ok is false
  decisive_evidence: string[];         // path:line references the verdict turns on
  reason: string;
}

// What happened to a finding Review Voice posted.
type Outcome = 'fixed' | 'resolved' | 'dismissed' | 'open' | 'outdated' | 'unknown';
interface FindingOutcome {
  runId: string; findingId: string;    // rv_NN
  repository: string; pull: number; commentId: number;
  outcome: Outcome;
  strength: 'strong' | 'weak';         // ADR 0004 honesty rule
  evidence: string;                    // what decided it
  checkedAt: string;
}
```

`HeldVerdict` gains `challenge-refuted` and `challenge-partly`. The
verification schema gains an optional `blocker_confirmed`, read only for lanes
with an escalation rule.

## Configuration

Every new key is optional. A repository that sets none of them behaves exactly
as it does today, except that `review` and `watch` exist.

```yaml
identity:
  owner_reviewer: your-github-login
  reviewers: [your-github-login, a-teammate-login]            # ADR 0030: pooled history for a team voice
  team_reviewers: [your-github-login, a-teammate-login]       # ADR 0048: sync --team pools their posted reviews and outcomes

repositories:
  include: [acme/api, acme/web, acme-labs/*]   # ADR 0026: globs allowed

review:
  mode: auto                         # fast | standard | thorough | auto (ADR 0025)
  mode_by_label: { 'risk:high': thorough }   # ADR 0046; under auto, raises and never lowers
  label_rules:                       # ADR 0046; a missing implied label is suggested in the report
    - { paths: ['**/migrations/**'], label: 'area:database' }
  models:                            # optional per-stage overrides of the mode table
    analyst: sonnet
    challenge: opus
  model_floor:                       # ADR 0043: plan refuses a stage below it (exit 2); trusted config only
    default: sonnet
    challenge: opus                  # met by models.challenge above; a floor never raises a model itself
  model_order: [haiku, sonnet, opus] # lowest first; full ids rank by their family word
  efforts:                           # optional claude --effort per stage, keys as models; unset runs at the runner default
    verify: high
  lanes:                             # ADR 0023
    - name: structure
      agent: structure-analyst
      prefix: st_
      when: { min_changed_source_lines: 40, exclude_kinds: [test, docs, config, generated] }
      severity: { cap: minor, escalate: { to: important, requires: blocker_confirmed } }
    # Optional specialists, off by default. Uncomment to enable.
    # - name: security
    #   agent: security-analyst
    #   prefix: sec_
    #   when: { signals: [removed-controls, risk-markers], paths: ['src/**'] }
    #   severity: { escalate: { to: blocking, requires: blocker_confirmed } }
    # - name: concurrency
    #   agent: concurrency-analyst
    #   prefix: cc_
    #   when: { signals: [risk-markers], min_changed_source_lines: 80 }
    #   severity: { cap: important }
  # The challenge stage (ADR 0024) runs in standard and thorough mode and has no switch of its own.
  human_review:
    cap_approval: true               # ADR 0028; false lets a clean complex change approve
    route:                           # ADR 0012; who a capped change is escalated to, first match wins
      - { paths: ['**/migrations/**'], owners: [acme/data] }
      - { signals: [removed-controls], owners: [security-lead-login] }
    route_fallback: codeowners       # none by default; codeowners names the base CODEOWNERS owners

verdict:                             # ADR 0028
  ci_pending: wait                   # wait | proceed
  ci_red: cap                        # cap | annotate
  ci_needs_rerun: hold               # hold | annotate
  never_approve: false               # true turns every APPROVE into COMMENT
  never_approve_paths: []            # globs; a change touching one leaves approval to a person
  only_approve_paths: []             # globs; a change outside them all leaves approval to a person
  carry_approval_on_unchanged: true
  recheck_thread_before_post: true
  held_queue: false                  # true lists each review's held findings under its report line

queue:                               # ADR 0026
  sources: [requested, assigned, follow-up, dismissed]
  teams: [acme/platform]             # adds team-review-requested
  max_per_pass: 20
  claim_ttl_minutes: 60              # ADR 0048; a teammate's claim in progress longer than this is ignored
  skip:
    authors: [carol]                 # never review these authors
    author_patterns: ['\[bot\]$', '-bot$', '^renovate', '^dependabot']
    allow_bots_when_requested: true  # a bot PR that requests the owner personally is reviewed
    assigned_to: [carol]             # skip PRs assigned to these logins
    approved_at_head_by: { logins: [release-bot], sources: [team] }
    reviewed_at_head_by:             # #593; approved_at_head_by is this with states: [APPROVED]
      teams: [acme/platform]         # members count, except the author and the owner
      states: [APPROVED, CHANGES_REQUESTED, COMMENTED]
      sources: [team, requested]
    drafts: true
  wait_for_reviews_from:             # #593; WAITING until one of these reviews the head
    logins: ['some-review-bot[bot]']
    max_wait_minutes: 90             # after the head commit's committer date; then waited-out
  rank:                              # #593; ranks REVIEW entries by risk instead of age
    weights: { lines: 1, decision_points: 1, sensitive_paths: 2, removed_controls: 2, age_days: 0.5 }

watch:                               # ADR 0027
  workspace: ~/.local/share/review-voice/clones   # default: <dataDir>/clones
  interval: 2h
  post: false                        # --post overrides
  max_attempts_per_head: 2

writes:
  github_posting_enabled: false      # unchanged; still required to post
  labels_enabled: false              # ADR 0046; true adds suggested labels after a sent review
  request_reviewers_enabled: false   # ADR 0012; true requests the escalation's owners after a sent review
```

When the approval cap holds a change for a person, the pass output prints the
escalation under the pull request's line, for example
`  Escalated to acme/data by review.human_review.route[0] (paths)`. A route
matches on exactly one of `paths`, `signals`, `labels` or `lenses`; no model
decides who is named.

`review.lanes` is opt-in. The structure lane above is an example, and the
shipped configuration enables no extra lanes. A lane's `when.signals` accepts
only `removed-controls`, `risk-markers`, `type-escapes`, `branch-growth` and
`size-crossing`. An unknown signal drops that lane with a warning. With
signals configured, a lane is eligible when any listed signal has an entry
within its `paths` (any path if omitted), or when an explicitly set
`min_changed_source_lines` is met. An absent minimum does not wake a signal
lane. A missing `structure` block or signal list counts as no signal. Without
`when.signals`, the line-count rule is unchanged, including an absent minimum
meaning always eligible. Eligibility reasons name the clause that held.

The shipped `security-analyst` (`sec_`) follows removed controls and risk
markers through a cited guard search. `concurrency-analyst` (`cc_`) checks
shared state, interleavings, lock order, cancellation and parallelism. Their
commented examples above add no agent calls until enabled, and signals remain
leads for an analyst to check.

## Commands

### `review`

```
review-voice review --pr <n> [--repository owner/repo] [--mode M] [--post]
                    [--out <dir>] [--since <sha>] [--full] [--runner claude-cli|fake]
```

- Runs in a clone of the repository (the current directory, or the watcher's
  workspace clone).
- Writes every stage's input and output under `--out` (default a new
  directory under `<dataDir>/runs/<repo>-<n>-<sha8>/`), so a failed run can be
  read and resumed by hand with the existing commands.
- Prints one JSON document: `{ runId, head, scope, plan, findings, held,
  verdict, posted, reviewUrl, costUsd, seconds, stages[], failure }`; `failure` is
  null unless the review could not complete, and then holds `{ code, stage,
  mode, kind, risk, reasons, humanReviewNote, facts }` with `mode` `failed_open` or
  `failed_closed`, and `kind` `provider_unavailable` when the model provider
  refused the account, else `review_failed`. Under `verdict.held_queue` it also carries `heldQueue`,
  one entry per `held` entry; inside GitHub Actions the same list is appended
  to the job summary.
- Exit codes follow `verdict` and `post`: 0 done, 2 refused or bad invocation,
  3 head moved, 4 waiting on CI, 6 CI needs a rerun, 7 an agent failed twice.

The stage graph, in order. A stage the plan turns off is recorded as skipped.

| # | Stage | Kind | On failure |
|---|---|---|---|
| 1 | `diff`, `thread`, `context`, `lenses`, `evidence`, `conventions`, `symbols`, `follow-ups` | CLI | stop, exit 2 |
| 2 | unchanged scope: `carry`, then `validate-output`, `record`, verdict | CLI | stop |
| 3 | `intent` (intent-extractor), then `check-intent` | agent | carry on without intent |
| 4 | `lanes`, every eligible lane in parallel, then merge and `check-candidates` | agent | relaunch once with the refusal, then exit 7 |
| 5 | `verify` (evidence-verifier), then `check-verification` | agent | relaunch once with the named ids, then exit 7 |
| 6 | `reproduce`, in thorough mode with a reproduction runner configured | CLI | the finding keeps its verification; the reproduction is recorded as not run |
| 7 | `second-pass` (`verify` with the configured command) | CLI | as today |
| 8 | `tie-break`, once per `reconcile` dispute | agent | dispute stays unsettled |
| 9 | `score`, then lane severity rules | CLI | stop |
| 10 | `challenge`, one challenger per eligible finding, on the plan's challenge family | agent | the finding is held; a configured family that cannot run, or a `runners.use` value that names no family, holds every challenged finding and caps the event at COMMENT. No incremental or interdiff review releases that hold, whether or not it read the file. A full review (`review --full`) checks the finding again once the runner works |
| 11 | `edit` (concise-editor), `validate-output` (one retry) | agent | relaunch once, then exit 7 |
| 12 | `record`, then `verdict` | CLI | stop |
| 13 | `post`, only with `--post` and posting enabled | CLI | per `post` exit codes |

With `--post` and posting enabled, the review also claims its head before
stage 1 (ADR 0048): `claim` creates a `review-voice` check run in progress,
titled `claimed by <login>`, and the review completes it when it ends,
`neutral` once a run was recorded and `cancelled` otherwise. A claim GitHub
refuses (a token that is not a GitHub App's cannot create a check run) is a
note, and the review goes on.

### `queue`

```
review-voice queue [--json] [--source S]... [--max N] [--settled] [--report] [--include-claimed]
```

Lists `QueueEntry` rows, oldest first (by risk with `queue.rank`), one per line (or a JSON array). It reads
GitHub search and the local store. It writes nothing.

With `queue.wait_for_reviews_from`, an entry that would be reviewed but has no
submitted review from a listed login at its head is `WAITING` with the logins
named. The wait runs from the head commit's committer date, read only for a
waiting entry (the pull request's `updated_at` moves on every comment, so a
busy one would never time out); after `max_wait_minutes` the entry is `REVIEW`
with the note `waited-out`. `queue.skip.reviewed_at_head_by` skips an entry a
listed login, or a member of a listed team, reviewed at its head in one of its
`states`; each team's members are read once per pass. `--report` adds the
ownership spread: per repository, how many team-requested entries have an
owned share (from `queue.relevance`) below 0.50, how many have none it could
tell, and how many it did not measure (#593).

An entry the pass would review reads the `review-voice` check runs at its head,
one request each (ADR 0048). Another login's run in progress that started inside
`queue.claim_ttl_minutes` (default 60), or one completed other than
`cancelled`, makes it `CLAIMED` with `claimed-by <login>`: not reviewed, no
`max_per_pass` slot, and no watcher row, so the next pass reads it again. Your
own run is no claim, and a run at an older head is not read. `--include-claimed`
lists a claimed entry as `REVIEW` noted `claimed-by <login>`. A failed read is
no claim: the entry is `REVIEW` noted `claims not read`, and the pass goes on.
A reviewer whose token may not create check runs claims with the label
`review-voice:claimed-by:<login>` instead, removed when the review ends. Such a
label of another login is a claim the same way when the issue timeline says it
was added inside `queue.claim_ttl_minutes`; the timeline is read only for an
entry with that label, and a failed read is no claim, noted `claim labels not
read`.

With `queue.rank`, each `REVIEW` entry reads its file list with patches once
(one paginated request, at most 300 files) and the pass orders them by a risk
score instead of age, so `max_per_pass` cuts the least risky. The score adds,
for each figure, its weight times the figure over its scale (capped at 1),
over the sum of the weights: production lines changed (scale 150, as `auto`
counts them), decision points added (`review.human_review.max_decision_points`),
sensitive paths (3), removed controls (3) and age in days (14). Equal scores
fall to repository and number; every other entry follows the ranked ones. The
line adds the score, the mode `plan` would choose (with `review.mode` and
`review.mode_by_label`) and the lenses the base branch's `.review-voice/lenses`
would select, read once per repository and branch; the parts follow on the next
line:

```
REVIEW acme/api#812 1a2b3c4 @alice [requested] risk 0.41 thorough lenses: authz-checks
  182 production lines +0.15, 1 decision points +0.00, 1 sensitive paths +0.10, 1 removed controls +0.10, 1 days old +0.01
```

No model is called. Max reach is left out of the score: `score` measures it
from the head tree with a search per changed symbol, which the queue does not
have. A figure that is missing does not count its weight. A review whose file
list cannot be read is listed before every scored one, noted `files not read`,
since its risk is unknown. Weights are numbers of zero or more; a bad one warns and keeps
its default, and all zero falls back to the defaults.

### `watch`

```
review-voice watch [--once] [--interval 2h] [--post] [--mode M] [--max N] [--config <path>] [--json]
```

The watcher reads the file `--config` names, else an absolute
`REVIEW_VOICE_CONFIG`, else the checkout's `.review-voice/config.yaml`.
Outside a repository only `--config` names a file. It copies that file to
`<data directory>/watch-config.yaml` and hands each review the copy through
`REVIEW_VOICE_CONFIG`, with `REVIEW_VOICE_CONFIG_SOURCE` beside it naming
where the file came from: `flag` for `--config`, `env` for an
absolute `REVIEW_VOICE_CONFIG` (or the source a `REVIEW_VOICE_CONFIG_SOURCE`
beside it states), `checkout` otherwise. The `runners:` block is honoured only
for `flag` and `env`, the operator's own configuration (ADR 0034), in the
watcher and in every review it starts; a checkout's block is ignored with one
warning.

Each pass runs `queue`, then for every entry:
- `review`: syncs the workspace clone and runs `review` (with `--post` when
  set).
- `verdict-only`: runs `verdict` and `post` on the recorded run.
- `recheck-ci`: runs `verdict --recheck` and posts the approval once CI is
  green.
- `carry`: runs the unchanged-scope path.
- `skip`: records the skip and does nothing else.
- `wait`: prints the line and records nothing, so the next pass reads the pull
  request again (#593).

It then writes a `WatchHead` row and prints one report line per pull request,
in the format `owner/repo#n: <summary> (<status> <url>)`, where `<status>` is
one of the `HeadStatus` values: a review that reported `failure.mode` shows
`failed-open` or `failed-closed`, and one with no report shows `failed`. All
three count toward `watch.max_attempts_per_head`, appear in `queue --settled`
and make `--once` exit 1. With `verdict.held_queue: true` in the watcher's
config, a `review` entry whose run held findings prints them two spaces in
under its line. They are a `Held by Review Voice (N), run <id>` line, a note
that a promoted finding still goes through the challenge, then one line per held
finding with its location, severity, verdict and reason in inline code, and
for a `below-gate` or `policy-suppressed` one the `score --promote` command
that re-scores the run from its directory (through stderr with `--json`). A
`verdict-only` or `recheck-ci` entry prints none, since its run was listed
when it was reviewed. The commands are printed, never run. After the outcomes step the pass applies the
`retention` block and prints one line such as `removed 2 run directories, 15
audit events` (through stderr with `--json`). A second watcher on
the same data directory exits at once (a lock file). `--once` runs one pass for
cron, launchd or a scheduled workflow.

`watch` never replies under a comment. It has no reply setting and no code path
to the reply write (ADR 0035), so a question under one of its posted comments
waits for a person to run `reply --pr N --confirm`.

### `challenge`

```
review-voice challenge --scores <scores.json> --candidates <checked.json> < verdicts.json
```

Validates challenger output and marks each eligible finding confirmed, held
(`challenge-refuted` or `challenge-partly`) or moved (`corrected_line`, through
the existing `reanchor` rules). `review` calls the same function. The command
exists so the interactive flow can use it too. With `--emit-prompts`,
`--reproductions <reproductions.json>` adds a finding's reproduction record to
its prompt.

### `reproduce`

```
review-voice reproduce --worktree <dir> --verification <verification.json> --candidates <checked.json> --out <reproductions.json> --run-dir <dir>
review-voice reproduce --worktree <dir> --run-dir <dir> --probe
```

Runs each reproduction the verifier wrote for a blocking or important
candidate, twice at most, in a throwaway copy of the head worktree inside the
confined runner, through a runner the base commit's `reproduction` block
configures, and writes one record per entry, each `reproduced`, `did-not-fail`
or `did-not-run` with its reason. Nothing runs before the probe passes, and on
macOS nothing runs until issue #321. `review` runs it as stage 6 and holds a
finding whose reproduction did not fail as `reproduction-did-not-fail`, unless
its category is one no suppression may reach. `--probe` prints what the
machine's sandbox gives and runs no reproduction.

### `outcomes`

```
review-voice outcomes [--approvals] [--repository R] [--since 30d] [--json]
```

Reads the review threads of findings Review Voice posted, and the pull
request's later commits, and records a `FindingOutcome` for each. `evaluate`
reports the totals. `watch` runs it once per pass for the pull requests it
touched.

In text mode, a thread awaiting this tool's one reply (ADR 0035) prints one
more line, `<repo>#<pr> <findingId> <path>:<line> question from <login>
awaiting a reply; run reply --pr <pr>`. A thread awaits it when it is open, no
reply under it is by the poster, and the newest reply from someone other than
the poster, the owner or a bot asks something (a `?` outside a blockquote). A
disagreement that asks nothing is an outcome and gets no reply. An
acknowledgement gets none, even with a question mark. `--json` stays an array
of outcomes.

With `--approvals` it follows each APPROVE Review Voice sent instead (ADR
0036): whether the pull request merged at the approved head, whether a person
then requested changes on that head, and whether a merged pull request in the
same repository reverted it inside `outcomes.approval_window_days` (default
14). A merge the window has not closed on is `pending`, never `survived`.
`watch` follows approvals in the same step as findings, and a failure there
does not fail the pass. Every read is a GET inside the allowlist; nothing is
written to GitHub. `docs/EVALUATION.md` documents the figure `evaluate`
derives from the rows.

`sync --team` (ADR 0048) pools a team's reviews: every login in
`identity.team_reviewers` is recovered as `outcomes --recover` recovers the
Action's (ADR 0042), each posted Review Voice review on an allowlisted pull
request updated inside `--since` (default 30d) recorded here as a run, and then
every run's outcome is checked. Two stores fed the same pull requests then show
the same precision in `evaluate`. No server is involved.

## Verdict policy

ADR 0028 makes seven verdict behaviours configurable. The defaults keep today's
behaviour.

| Situation | Default | Opt-in |
|---|---|---|
| APPROVE, CI pending | wait (exit 4) | `ci_pending: proceed` approves now |
| APPROVE, CI red | post COMMENT | `ci_red: annotate` approves, body adds `Heads up: <checks> failing on this head.` |
| CI needs a rerun | hold every event (exit 6) | `ci_needs_rerun: annotate` posts the code verdict, body adds `Heads up: <checks> need a rerun.` |
| APPROVE, high complexity | post COMMENT (ADR 0012) | `human_review.cap_approval: false` approves; the local note stays |
| Any APPROVE | approve when the guards pass | `never_approve: true` posts COMMENT instead; approval is left to a person, pending CI does not make the head wait, and a head queued for a CI recheck before it was turned on is settled, not retried |
| APPROVE, the pull request changes a guarded path | approve when the guards pass | `never_approve_paths: [<globs>]` posts COMMENT when a changed path (a rename by either name, a deleted file too) matches; `only_approve_paths: [<globs>]` when one is outside every glob. The summary ends with a fixed sentence naming the setting, the reasons name the paths, and `--recheck` refuses as under `never_approve`. Cheaper than `sensitive_paths`, which also buys a thorough review and a note. A list that does not load holds every approval |
| Unchanged scope, owner's approval still stands | post again | `carry_approval_on_unchanged: true` records `carried` and posts nothing |

`recheck_thread_before_post` re-reads the thread immediately before `post` and
holds any finding someone else raised at the same anchor or about the same
claim during the run. That is the same repeat rule `check-candidates` applies.

## Cost modes

| Stage | fast | standard | thorough |
|---|---|---|---|
| intent | sonnet | sonnet | sonnet |
| diff lane | sonnet | sonnet | opus |
| other lanes | off | sonnet, when eligible | opus, when eligible |
| verify | sonnet | sonnet; opus when a candidate is important or above | opus |
| reproduce | off | off | when configured |
| second-pass | off | when configured | when configured |
| tie-break | sonnet | opus | opus |
| challenge | off | sonnet; opus for important or above; the `runners.<family>` label on a configured family | opus; the `runners.<family>` label on a configured family |
| edit | sonnet | sonnet | sonnet |

`auto` picks `fast` when no production source changed (documentation, tests,
configuration or generated files only), `thorough` when complexity is `high`,
a control was removed (`structure.removedControls` is nonempty), or more than
150 production lines changed, and `standard` otherwise. A removed control
changes models and stages, never the verdict. `fast` never posts anything above
a nit without a challenge. A minor or above finding found in `fast` mode runs
the challenge stage anyway.

## Outcomes and precision

ADR 0029. For each posted inline comment:
- **fixed (strong):** a later commit in the same pull request changed the
  anchored lines, and the thread is resolved or the author replied with
  agreement.
- **resolved (weak):** the thread is resolved with no change to the lines.
- **dismissed (strong):** the author or a maintainer replied with
  disagreement, or the owner recorded `dismiss` feedback.
- **outdated (weak):** the anchored lines changed and the thread is open.
- **open** or **unknown:** nothing decides it. Silence is never a negative
  label (ADR 0004).

`evaluate` adds `posted_fixed_rate`, `posted_dismissed_rate` and
`posted_findings_tracked`, and since ADR 0035 `posted_replies` and
`replied_fixed_rate`. Only strong outcomes count toward rates.
`owner_accepted_precision` keeps reading explicit feedback first.

ADR 0036 follows the verdict as well as the findings: each sent APPROVE is
followed to `reverted`, `changes_requested` or `survived` (strong), or to
`merged_other_head`, `pending`, `closed`, `open` or `unknown` (weak), and
`evaluate` adds `approvals_tracked` and `approval_escape_rate` with a Wilson
95% upper bound. The window and the `status` warning threshold are the
`outcomes` block (`approval_window_days`, `approval_escape_warn`).

## Security

The threat model's boundaries do not move.
- **Agents read untrusted input.** The runner starts `claude -p --restricted
  --strict-mcp-config` in a head checkout, with Read, Grep and Glob only, and
  output validated against a schema. No shell and no git: git's own options can
  run commands, so the driver writes base copies and history to disk instead.
  User settings, hooks and MCP servers are not loaded. A prompt-injected agent
  can produce bad JSON, which a check refuses. It cannot write, fetch or run
  commands.
- **Search is a read outside one repository.** ADR 0026 allows exactly one
  search endpoint, and every result is filtered against the allowlist before
  anything else reads it.
- **The writer's paths are all checked in code.** It creates a review, replies
  under one of this tool's own inline comments (ADR 0035), or creates and
  completes its own `review-voice` claim check run (ADR 0048), and refuses
  every other method, path and field before the network. `watch` and the Action reach
  it only through `post`, with its idempotency key, head re-read and CI guards.
  Neither replies, since only `reply --confirm` sends the reply.
- **The Action** runs on `pull_request`, never `pull_request_target` with a
  checkout of the head. Fork pull requests get no secrets, so the Action
  reviews without posting there unless the maintainer opts in.

## Delivery

Each line below is one pull request with its own tests. They land in this
order, and each leaves `main` releasable.

1. This specification and ADRs 0021 to 0031.
2. Verdict policy knobs, the pre-post thread re-check and approval carry
   (ADR 0028).
3. The agent runner, with a `fake` runner for tests (ADR 0021).
4. Lanes, the structure-analyst agent, lane severity in `score` and
   `blocker_confirmed` (ADR 0023).
5. The challenger agent, the `challenge` command and the new held verdicts
   (ADR 0024).
6. Cost modes and the stage plan (ADR 0025).
7. The `review` driver (ADR 0022).
8. Allowlist globs, the search read and `queue` (ADR 0026).
9. `watch`, the `watch_heads` table and the lock (ADR 0027).
10. `outcomes` and the new `evaluate` metrics (ADR 0029).
11. Team profiles and cold start (ADR 0030).
12. The GitHub Action (ADR 0031).

## Testing

- Every agent stage is tested through the `fake` runner. It reads canned
  outputs from a directory keyed by agent name and call number, so a test can
  script a refusal and a relaunch.
- GitHub reads use the existing `fetchImpl` stub pattern. Search, check runs
  and review threads get fixtures.
- `review` gets an end-to-end test on a fixture repository with the fake
  runner. It covers a clean run, a run with one challenged finding, an
  unchanged scope and a moved head.
- `watch --once` gets a test that runs two passes and proves the second does
  nothing (idempotence).
- The Action gets a workflow lint and a dry-run job on this repository's own
  pull requests, with posting off.
