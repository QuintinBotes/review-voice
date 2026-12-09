# Architecture decision records

Each record closes a design decision. They are numbered, dated, and immutable
once accepted - a reversal is a new record that supersedes an old one, not an
edit.

0001 to 0008 close the eight open decisions the specification left for
implementation, and were reviewed and approved by the owner on 2026-09-16,
which is the gate M1 was waiting on. Later records close decisions that arose
after that gate. 0021 to 0031 make Review Voice a watcher; see
[WATCHER.md](../WATCHER.md).

| # | Decision | Status |
|---|---|---|
| [0001](0001-embedding-implementation.md) | Embedding and retrieval implementation | Accepted |
| [0002](0002-github-auth-model.md) | GitHub authentication model | Accepted, amended 2026-10-06 by 0018 and 2026-10-25 by 0026 |
| [0003](0003-static-analysis-adapters.md) | Static analysis adapter strategy | Accepted, amended 2026-11-08, amended 2026-11-09 (reproductions), amended 2026-11-09 (SARIF), amended 2026-11-10 (configured runners), amended 2026-11-10 (macOS reproductions), amended 2026-11-28 (coverage reports) |
| [0004](0004-outcome-inference-limits.md) | Outcome inference limits | Accepted, amended by 0029, amended 2026-11-08 |
| [0005](0005-data-encryption.md) | Data encryption at rest | Accepted |
| [0006](0006-team-governance.md) | Team and policy governance | Accepted, amended 2026-12-09 by 0049 (team mode) |
| [0007](0007-comment-posting.md) | GitHub comment posting | Accepted, superseded in part by 0010 |
| [0008](0008-policy-sharing.md) | Policy sharing and export | Accepted, amended 2026-12-09 by 0049 (`policy export --pr`) |
| [0009](0009-severity-from-computed-reach.md) | Severity from category and computed reach | Accepted, amended 2026-10-06 and 2026-11-28 |
| [0010](0010-review-verdict-posting.md) | Posting a review with its verdict | Accepted, amended by 0012, 0013, 0017, 0018 and 0028, amended 2026-11-09 by 0035 (a second checked write path, the reply), amended 2026-12-09 by 0048 (the claim check run) |
| [0011](0011-severity-escalation-needs-traced-impact.md) | Severity escalation needs traced impact | Accepted |
| [0012](0012-complex-changes-need-human-approval.md) | Complex changes are raised for a human's approval | Accepted, amended 2026-10-06 (posted body; production-source count; would-have verdict and stale request for changes), amended 2026-11-07 (config read from the base commit), amended 2026-11-11 (`review.first_party_paths`), amended 2026-11-12 (the slash commands read it too, the verdict and the post included), amended 2026-11-28 (an added dependency with an advisory, #546), and by 0020 and 0028 |
| [0013](0013-ci-needs-rerun.md) | CI that needs a rerun holds every event | Accepted, amended 2026-10-06 and by 0028 |
| [0014](0014-verifier-tie-break.md) | A tie-break settles a disputed traced impact | Accepted, amended 2026-10-06 and by 0019 |
| [0015](0015-untraced-document-consumers.md) | A stale document may be reported untraced at nit | Accepted |
| [0016](0016-what-the-verifier-could-not-check.md) | What the verifier could not check | Accepted, amended 2026-11-11 (a hold under the confidence gate caps an approval), amended 2026-11-12 (the owner posts a held minor or nit as a question), amended 2026-11-12 (a verified minor or nit takes the lower floor), amended 2026-11-24 by 0037 (one low floor, materiality) |
| [0017](0017-moving-a-verified-anchor.md) | Moving a verified candidate's anchor | Accepted |
| [0018](0018-read-only-graphql-thread-state.md) | Reading review-thread state through a GraphQL query | Accepted |
| [0019](0019-cross-check-may-raise-through-tie-break.md) | A cross-check may raise a severity only through the tie-break | Accepted |
| [0020](0020-structural-signals-may-opt-into-human-review.md) | Structural signals may opt into human review | Accepted, amended 2026-11-08 (removed controls) |
| [0021](0021-agents-run-in-a-confined-headless-runner.md) | Agents run in a confined headless runner | Accepted, amended 2026-11-09 (the command backend) |
| [0022](0022-one-command-drives-a-review.md) | One command drives a review | Accepted, amended 2026-11-07 (`failure` in the report) |
| [0023](0023-analyst-lanes-are-configured.md) | Analyst lanes are configured, each with its own severity rule | Accepted, amended 2026-11-08 (`when.signals`; security and concurrency analysts) |
| [0024](0024-an-independent-challenge-gates-every-posted-finding.md) | An independent challenge gates every posted finding | Accepted, amended 2026-11-08 (evidence block), amended 2026-11-09 (reproductions), amended 2026-11-10 by 0034 (the challenge family) |
| [0025](0025-cost-modes-choose-stages-and-models.md) | Cost modes choose stages and models | Accepted, amended 2026-11-08 (`auto` and a removed control), amended 2026-11-09 (reproductions), amended 2026-12-09 by 0043 (the model floor) |
| [0026](0026-the-queue-reads-github-search-inside-the-allowlist.md) | The queue reads GitHub search, inside the allowlist | Accepted, amended 2026-11-09 by 0036 (revert search), 2026-11-28 (code search for linked consumers), 2026-12-09 (waiting and teammates' reviews) and 2026-12-09 by 0048 (claims) |
| [0027](0027-one-watcher-remembers-every-head.md) | One watcher remembers every head | Accepted, amended 2026-11-07 (failure statuses, retention) |
| [0028](0028-verdict-policies-are-configurable.md) | Verdict policies for CI and complexity are configurable | Accepted, amended 2026-11-07 (`never_approve`), amended 2026-11-08 (scope block), amended 2026-11-08 (evidence block), amended 2026-11-09 (`never_approve_paths` and `only_approve_paths`), amended 2026-11-09 (`min_posted_tier`, `reading_guide`), amended 2026-11-11 (files left out) |
| [0029](0029-posted-findings-are-followed-to-an-outcome.md) | Posted findings are followed to an outcome | Accepted, amended 2026-11-08, and by 0033 (applied suggestions), amended 2026-11-09 by 0036 (approvals), amended 2026-11-10 by 0035 (replies: questions, the reply row and two metrics) |
| [0030](0030-team-profiles-and-cold-start.md) | Team profiles pool reviewers, and a new install starts from a baseline | Accepted |
| [0031](0031-a-github-action-runs-one-review-per-pull-request-event.md) | A GitHub Action runs one review per pull request event | Accepted, amended 2026-11-07 (config read from the base commit), amended 2026-11-10 (`held_queue` in the job summary) |
| [0032](0032-approved-policies-are-enforced-at-scoring.md) | Approved policies are enforced at scoring | Accepted |
| [0033](0033-committable-suggestions-are-verified-patches.md) | Committable suggestions are verified patches | Accepted |
| [0034](0034-a-cross-family-runner-is-configured-never-detected-into-use.md) | A cross-family runner is configured, never detected into use | Accepted |
| [0035](0035-one-bounded-reply-per-own-finding.md) | One bounded reply per own finding | Accepted |
| [0036](0036-approvals-are-followed-to-an-outcome.md) | Approvals are followed to an outcome | Accepted |
| [0037](0037-confidence-is-a-floor-materiality-is-a-verdict.md) | Confidence is a floor, materiality is a verdict | Accepted |
| [0038](0038-the-queue-reviews-what-concerns-the-team.md) | The queue reviews what concerns the team | Accepted |
| [0039](0039-outcomes-become-precedent.md) | Outcomes become precedent | Accepted |
| [0040](0040-calibration-is-measured-against-labels.md) | Calibration is measured against labels | Accepted |
| [0041](0041-holds-are-recorded-as-data.md) | Holds are recorded as data | Accepted |
| [0042](0042-the-actions-reviews-are-recovered-from-github.md) | The Action's reviews are recovered from GitHub | Accepted, amended 2026-12-09 by 0048 (`sync --team`) |
| [0043](0043-a-model-floor-is-refused-never-raised.md) | A model floor is refused, never raised | Accepted |
| [0044](0044-team-lenses-are-selected-by-code-and-answered.md) | Team lenses are selected by code and answered | Accepted |
| [0046](0046-routing-by-label-and-codeowners-is-a-lookup.md) | Routing by label and CODEOWNERS is a lookup | Accepted |
| [0047](0047-a-review-is-reused-sampled-and-seeded-by-prechecks.md) | A review is reused on the same inputs, sampled where risk is high, and seeded by lens prechecks | Accepted |
| [0048](0048-claims-through-the-check-run-and-pooled-outcomes.md) | Claims through the check run, and pooled outcomes | Accepted |
| [0049](0049-a-team-policy-repository-approved-by-maintainers.md) | A team policy repository, approved by its maintainers | Accepted |
