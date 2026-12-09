# 0047 - A review is reused on the same inputs, sampled where risk is high, and seeded by lens prechecks

**Status:** Accepted · **Date:** 2026-12-09
**Relates to:** [0022](0022-one-command-drives-a-review.md) - the review driver;
[0025](0025-cost-modes-choose-stages-and-models.md) - modes; [0044](0044-team-lenses-are-selected-by-code-and-answered.md) -
team lenses. Numbered 0047 because 0043 to 0046 may be claimed by other open
pull requests. Part of #597.

## Context

Two runs of one real pull request shared 2 of 8 candidates (candidate-set
agreement 0.25, docs/EVALUATION.md). A person who runs the review again on an
unchanged head sees a different answer and stops trusting either. Recall is the
weak side as well: one analyst answer is one draw, and a known pattern a team
wrote a lens precheck for still reached the review only if the analyst noticed
it.

## Decision

**A completed driver run is reused on the same inputs, a thorough run samples
the diff lane, and a lens precheck may raise a candidate. Every extra candidate
passes the same verification, challenge and confidence floor.**

- **Result cache.** After `prep` (and `carry`, which still handles an
  unchanged pull request scope first), the driver hashes the inputs that decide
  the result: the diff, the selected lenses and their versions, the approved
  policy versions, the plan's mode, sample count and model per stage, the
  plugin version, the configuration file the run read, and whether repository
  commands ran (`REVIEW_VOICE_NO_COMMANDS`). A recorded run with that key is
  returned with a `cached: ...` note, and is then judged and posted as a new run
  would be. A pull request review reuses only a run of the same head, since
  `post` posts only a run of the head it reviewed; a branch review reuses any
  run of the same repository with the key. `--fresh` reviews again, and the
  fresh run is the one reused next.
- **The key is stored with the run** in `provenance_json` as `cacheKey`, beside
  the families, so no migration is needed and `purge` removes it with the run.
  A run a stage did not complete (intent failed, a dispute stayed unsettled) or
  a challenger did not judge (`challenger not run:`, `challenger failed:`) gets
  no key, so the next run can complete it instead of repeating the gap.
- **Evaluation never reads the cache.** `recall` (and so the benchmark) passes
  `fresh`, so each fixture is its own review. `evaluate calibration
  --stability` re-verifies stored candidates and never runs the driver.
- **Sampling.** In `thorough` mode the diff lane runs `review.samples` times
  (1 to 5). The default is 1, no sampling, for now: #597 proposes 2, and
  turning that on changes every thorough-mode run, so it waits for the owner,
  and for the recall runs that measure what it buys. Candidates on one path within 3 lines
  (`AGREEMENT_LINE_TOLERANCE`, the candidate-set agreement rule) are one: each
  earlier candidate pairs with at most one per later sample, and two candidates
  of one sample never merge. Each candidate carries `sample_agreement`, the
  number of samples that raised it. The verifier reads it as where the
  candidate came from, never as a score; nothing in scoring reads it. A lens a
  sample answered `finding` keeps that answer in the union. A sample past the
  first that fails twice costs its recall, with a note, not the review.
- **Sampling by risk** (amended 2026-12-09, with #593's risk score).
  `review.sample_above`, a score above 0 and at most 1, makes any mode sample:
  when the change's risk score reaches it, the diff lane runs
  `review.samples` times, at least 2 (`--samples` still wins). The score is
  the queue's (`riskScore`, ADR 0038 amendment) over the figures `plan` has:
  production lines, decision points, sensitive paths and removed controls,
  weighted by `queue.rank.weights` or the defaults. Age is left out, as a
  review has none, and a missing figure drops its weight, so the score of a
  pull request can differ slightly from its queue line. The plan JSON records
  `sampledByRisk: { score, sample_above }`. A bad value warns and is ignored.
- **Precheck candidates.** A lens precheck with `promote: true` turns each of
  its hits (the fixed-string hits, or the semgrep results when commands run)
  into a candidate with `source: precheck`, the lens's category, its
  `min_tier` as severity (else `minor`), `lens_id`, and an analyst confidence of
  0.5, unless a candidate of the same lens already sits within 3 lines. It goes
  through the candidate check, the verifier, the challenge and the floor. A hit
  without the opt-in stays evidence only, as ADR 0044 decided.

## Not done

- The weekly recall workflow runs a second pass with `recall --samples 2` and
  reports key-bug recall with and without sampling side by side. No figures
  exist yet, since they need paid runs, and choosing k or a default from them is
  the owner's decision.
- The pull request description and thread are not in the key. A pull request
  review reuses only a run of the same head, and an unchanged head is carried
  before the cache is read, so the key matters there for `--full`.

## Rejected

- **Agreement as a score.** A candidate every sample raises can still be wrong,
  and a defect one sample in two finds is the recall sampling is for. It is
  evidence for the verifier and data for `evaluate`, never a weight.
- **A new column for the key.** A migration that adds a column breaks stores
  taken back to an earlier version for testing, and the provenance column
  already holds per-run facts the store reads by key.
- **Caching per stage.** A stage cache would reuse a verifier verdict under a
  different candidate set and make a run neither fresh nor repeatable. The
  whole result is the unit a person compares.
