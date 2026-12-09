# 0043 - A model floor is refused, never raised

**Status:** Accepted · **Date:** 2026-12-09
**Amends:** [0025](0025-cost-modes-choose-stages-and-models.md) - cost modes
choose stages and models. **Relates to:**
[0034](0034-a-cross-family-runner-is-configured-never-detected-into-use.md) -
trusted configuration for runners. Closes #595.

## Context

`review.models` accepts any model for any stage, and `agent --model haiku`
runs. The mode table uses Sonnet or Opus, so an under-powered stage enters only
through an override, but nothing stopped one. A team sharing the review loop
needs to say "no stage below this model" and have the CLI hold to it, and the
pull request under review must not be able to change that bar.

## Decision

**`review.model_floor` names the weakest model each stage may run on. `plan`
refuses a stage below it, and never raises the stage to meet it.**

- **Keys.** `model_floor` maps `default` and the `review.models` keys
  (`intent`, `analyst`, `lanes`, `verify`, `tie-break`, `challenge`, `edit`) to
  a model. A stage uses its own key, `analyst` falls back to `lanes`, and every
  stage falls back to `default`.
- **Order.** `model_order` lists models lowest first (default `haiku`,
  `sonnet`, `opus`). A model ranks as the entry it equals, else as the lowest
  entry that is one of its words, so `claude-sonnet-4-5` is a `sonnet`. A new
  model needs a config line, not a release. While a floor applies, a model the
  order does not rank is refused.
- **Checked where the plan is made.** `plan` checks the weakest model each
  stage can run on: the stage model (in `standard` a minor finding is verified
  and challenged on it), the challenge model above a nit in `fast`, and the
  other lanes' model only when a lane beside the diff lane is configured. A
  stage below its floor exits 2 with `plan: refused, stage <key>: ...` first on
  stderr and prints no plan. `prep` runs `plan` before any agent, so `review`
  stops with exit 2 and the stage named, having called no model. `agent
  --model` checks its agent's stage the same way.
- **Trusted configuration only.** The three keys are read from `--config` (the
  Action's input included), an absolute `REVIEW_VOICE_CONFIG`, or the base
  commit's copy. A checkout, which on a pull request review is the head its
  author wrote, can neither set nor reorder them: its keys warn and are
  ignored. This is the `runners:` rule (0034) widened by one source, the base
  commit, because a floor only restricts what this machine runs.
- **`evaluate`.** With a floor set, `evaluate` counts the recorded runs whose
  Claude stages ran a model below the floor as it is now, and lists the newest
  20 with each stage (`below_floor` in `--json`). A stage on a configured
  runner is the operator's choice and is not judged.
- **Effort.** `effort_floor` (`low`, `medium`, `high`, `xhigh`, `max`, the
  Claude CLI's `--effort` levels) is validated and loaded, but no stage sets
  an effort and no run records one, so `plan` warns that it cannot check it
  rather than refusing every run or passing in silence.
- **Invalid values** warn and are ignored, as every other key does. With none
  of the keys set, nothing changes.

## Rejected

- **Raise a stage to its floor.** The run would no longer match its
  configuration, and an override someone set on purpose would be overruled
  with only a note. A refusal names the stage and the fix.
- **Floor read from any configuration.** A checked-out head could reorder the
  models, putting `haiku` above `opus`, and pass any floor.

## Consequences

- A floor above the mode's default needs a matching `review.models` entry:
  `verify: opus` with no override refuses every `standard` run, by design.
- An external runner (0034) is not checked against the floor; it is configured
  only by the operator.
- An effort floor needs a per-stage effort setting, passed to the runner and
  recorded, before it can be enforced. That is a separate decision.
