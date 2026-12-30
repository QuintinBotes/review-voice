---
name: draft-review
description: Compute the verdict for the last review, and post it to the pull request after one explicit confirmation
argument-hint: "--repository <owner/repo> --pr <number> --head <sha>"
allowed-tools: Bash(node:*), Read
---

# Post a review with its verdict

Let `RV` be `node "${CLAUDE_PLUGIN_ROOT}/dist/review-voice.mjs"`.

This is the plugin's one GitHub write (`docs/adr/0010`). It submits a pull
request review whose event is APPROVE, COMMENT or REQUEST_CHANGES, in one
request, never as a pending review. Merging, dismissing reviews, resolving
threads, setting statuses and re-running CI are never done.

The review on stdin is the **validated review exactly as recorded** with
`RV record`, and `--head` is the full sha the review read. Both commands refuse
a review that differs from the recorded run, or a run of another head: what
posts has to be what was verified.

## 0 - Resolve the configuration

Pick a new temporary directory path, which `config resolve` creates, and run
`RV config resolve --pr <number> --repository <owner/repo> --dir <tmpdir>`
before any other command. It chooses the one configuration the verdict reads,
the way step 0 of `/review-voice:review` and the review driver do. That is an
absolute `REVIEW_VOICE_CONFIG` the operator set, else
`.review-voice/config.yaml` at the pull request's base commit, copied to
`<tmpdir>/config.yaml`, else the built-in defaults. It prints `path`, `source`
and `notes`.

It also writes both to `<tmpdir>/trusted-config.json`. Then run every `RV`
command below with `--trusted-config <tmpdir>` at the end, as
`node "${CLAUDE_PLUGIN_ROOT}/dist/review-voice.mjs" <command> ... --trusted-config <tmpdir>`,
which sets `REVIEW_VOICE_CONFIG` and `REVIEW_VOICE_CONFIG_SOURCE` for that
command. It is an option and not a variable prefix, so the `Bash(node:*)` rule
this command is allowed matches every one. That covers `RV verdict`, `RV post`,
the later `--recheck` and `RV anchors`. A checkout of the head holds the
`.review-voice/config.yaml` the pull request's author wrote, so a verdict that
read the checkout would let a change lift its own approval cap and switch
posting on. The option sets both, because a path with no source beside it is
read as the operator's own file. Tell the user each entry of `notes`, and never
post it. Exit code 2 means the configuration could not be chosen, and on a
later command that `<tmpdir>/trusted-config.json` could not be read; report
that, and compute and post nothing.

## 1 - Compute the verdict

```
RV verdict --repository <owner/repo> --pr <number> --head <sha> [--run <id>] < <validated-output>
```

`--run` defaults to the newest recorded run of that pull request. Nothing is
sent. The JSON carries `event`, `action`, `reasons`, `head`, `ci`, `held`,
`complexity`, `humanReviewNote`, `wouldHaveEvent`, `wouldHaveSummary`,
`staleRequestChanges`, `annotations`, `carriedReviewUrl`, `payload`,
`preview` and `escalation`.

`RV verdict` computes the whole decision - event, action, reasons, CI, the
complexity cap, held findings and the payload preview - and never posts. A
loop that drives reviews should call it rather than re-implement these rules.
Exit codes: 0 ready, 2 nothing to post or re-check (or a bad invocation), 3
head moved, 4 CI still running on an approval, 5 CI red on a re-check, 6 CI
needs a rerun.

The settings under `verdict:` in the configuration step 0 resolved
(docs/adr/0028) change some of the rules below; the defaults are the rules as
written:

- `ci_pending: proceed` approves while CI is still running instead of waiting.
- `ci_red: annotate` keeps the event on red CI instead of capping an approval.
- `ci_needs_rerun: annotate` posts the code verdict instead of holding it.
- `review.human_review.cap_approval: false` lets a clean high-complexity
  change approve; `humanReviewNote` and the would-have fields still come back.
- `never_approve: true` turns every APPROVE into COMMENT, so approval is
  left to a person. REQUEST_CHANGES is unchanged.
- `never_approve_paths: [<globs>]` leaves approval to a person when the pull
  request changes a matching path (a rename by either name, a deleted file
  too); `only_approve_paths: [<globs>]` does the same when a changed path is
  outside every glob. The pull request's whole file list is read, so a later
  commit cannot approve what an earlier one touched. The posted summary ends
  with one fixed sentence naming the setting, never a path, and `reasons`
  names the paths. Prefer `review.human_review.sensitive_paths` for code that
  needs a person's eyes and a thorough review; these lists are an approval
  rule and cost nothing. A list that does not load holds every approval, and
  so does a file list GitHub did not give for the head being approved, as
  after a force push between the reads or for a change that only deletes
  files.
- `carry_approval_on_unchanged: true` carries the owner's standing approval
  (below).
- `recheck_thread_before_post: true` makes every `post` re-check the thread
  (step 3).

`--recheck` still asks only whether CI is green. Under `never_approve` or a
path hold it refuses with exit 2, because there is no approval to re-check.

- **Annotations.** Under an `annotate` setting, `annotations` holds a line
  such as ``Heads up: `build` failing on this head.``, naming at most five
  checks. It is appended to the posted body, each line on its own, and it is
  in the preview. It is not part of the idempotency key, so a CI change on
  the same head does not make the same review a second post.
  With `verdict.scope_block: true`, the body and preview also carry a collapsed
  Review scope block and a JSON comment from the recorded run, before these
  annotation lines. It names the head, scope, origin, stages and checks, and
  posts only counts of held claims. Model ids appear only with
  `verdict.scope_block_models: true`. Both settings default to `false`; the
  block is also outside the idempotency key.
- **Evidence block.** With `verdict.evidence_block: true`, each inline comment
  in the payload, and so in the preview, ends with a collapsed Evidence block
  from the recorded run, after any suggestion block. It says that the verifier
  established the finding, and gives the challenger's verdict and decisive
  lines, a static check on the same line, and a convention quote the document
  holds.
  `verdict.evidence_block_precedents: true` adds how many retrieved owner
  precedents favoured the finding. `evidenceBlocks` counts the comments that
  carry one. The block is outside the idempotency key and the comment
  signature, so turning it on or off never sends the same review or comment
  twice. Both settings default to `false`.
- **Posting tier and reading guide.** With `verdict.min_posted_tier` (one of
  `blocking`, `important`, `minor`, `nit`; default `nit`, which posts every
  tier), a verified finding below the tier is not posted. It stays in the
  record and comes back in `belowTier` with its reason, the preview lists it
  under `Below the posting tier, not posted`, and the scope block counts it as
  `belowTier` in its prose and JSON. The five categories no suppression may
  reach post at any tier, and a withheld finding above a nit still keeps an
  approval at COMMENT. With `verdict.reading_guide: true` (default `false`),
  the body carries a collapsed Reading guide before the scope block, listing
  the changed files that carry a structural signal, most first, from the
  recorded counts, never a finding. The guide is outside the idempotency
  key; the tier is not, since a withheld finding changes the posted payload,
  so the same review re-posted under a different tier is a new post and not
  a refused duplicate.
- **A carry.** `action: "carry"` means the scope is unchanged since the
  commit the owner approved, that approval still stands, and this review
  would approve anyway. `event` and `payload` are null, exit 0, and there is
  nothing to confirm. Tell the user their approval (`carriedReviewUrl`)
  stands and stop. `post` gives the same answer as `status: "carried"` with
  `reviewUrl`, and sends nothing.

- **The event** is fixed in code from the severities of the findings that will
  post: none or only `nit` approves, `minor` or `question` comments,
  `important` or `blocking` requests changes.
- **Only verified findings post.** A finding posts when the run has a score
  for it that came from the verifier and cleared every gate
  (`confidenceSource: verifier`, eligible), with the same path, line and
  derived severity. Each score backs one finding at most; a carried finding is
  checked against the run that scored it. Anything else is listed in `held`
  with the reason, and is not sent. An unverified finding above a nit keeps the
  review from approving.
- **Every anchored finding is an inline comment** on its line. The body is one
  line stating the verdict, plus only verified findings with no line to sit
  on (matched by path and severity) and any separately verified opt-in
  simplification advice. That advice is never an inline comment and never
  affects the event. A comment an earlier post already put on this head is not
  sent again (`alreadyInline`), so an approval that follows a comment while CI
  was red carries the summary only.
- **The head guard.** If the pull request's head is no longer `--head`, exit 3.
  Review the new head instead, or carry the verified candidates to it with
  `carry-candidates` as `/review-voice:review` describes.
- **The CI guard.** Check runs are read with `filter=latest`, every page, with
  combined commit statuses. `stale`, `skipped` and `neutral` do not count. A
  failure always counts, whatever else ran under its name; only a run that never
  finished, or was cancelled, is replaced, and only by a later completed run of
  the same app and name. No checks at all, a combined status of pending, or
  more checks than could be read are all pending, never green. Checks listed under `ci.gate_checks` in the resolved configuration
  (`name` is a glob, `summary` an optional phrase the check must contain) are
  reported as `gates`, not as failures. Red CI caps an approval at COMMENT.
  Pending CI turns an approval into `action: "wait"`, exit 4, with no payload.
  COMMENT and REQUEST_CHANGES never wait for CI.
- **CI that needs a rerun** (docs/adr/0013). A check that `timed_out`, hit a
  `startup_failure` or `action_required`, a failure whose output title or
  summary, or runner annotations, contain an infrastructure signature, with no
  other failure annotation left unmatched (a lost runner, the
  platform's time limit, a full disk, a dropped connection, a throttled or
  unavailable service; more under `ci.rerun_signatures`, with the matched
  phrase in `reasons`), a cancelled run with nothing after
  it, or a check queued or running for more than 60 minutes (`ci.stuck_after_minutes`,
  with per-name globs under `ci.stuck_after_overrides`): `event` is null,
  `action` is `wait`, exit 6, with no payload, whatever the mapped event, and
  `reasons` name each check. A real failure beside one is still red. Rerun CI,
  then compute the verdict again.

**If `humanReviewNote` is not null, print it prominently on its own line before
the preview, and tell the user the change needs a human reviewer.** It is not in
the posted review, and it must not be added to the review or to any pull
request comment; the verdict's `reasons` explain the cap locally. `post` carries
the same field under `verdict`.

**Beside it, print `wouldHaveSummary`** (for example `Would have approved: no
problems found.`): the verdict without the complexity cap, as a starting point
for the human reviewer. `wouldHaveEvent` is the same as an event. Like the
note, it is for the user only and must not be added to the review or to any
pull request comment.

**If `escalation` is not null, print `Escalated to <owners> by <rule>`** on its
own line beside the note: the owners a configured rule names for the capped
change (docs/adr/0012). The payload already carries the one posted line for it;
add nothing more.

**If `staleRequestChanges` is not null, tell the user** that their earlier
request for changes (`url`, review `reviewId`) still blocks the pull request,
that a COMMENT does not replace it, and that this review found nothing
blocking, so they should dismiss it by hand if they agree. Review Voice does
not dismiss reviews. When `reasons` says `identity.owner_reviewer` is not set,
the earlier review was not looked for.

Show `preview` exactly as printed, and the `held` findings with their reasons.
The preview is generated from the payload that will be sent; its first line is
the event.

## 2 - Confirm, once, per post

Ask the user explicitly, naming the event. No "always allow", no session-wide
approval, and nothing in any configuration implies one. If they decline, stop.

## 3 - Post

```
RV post --repository <owner/repo> --pr <number> --head <sha> --confirm --event <EVENT> --recheck-thread [--run <id>] < <validated-output>
```

`--event` is the event the user confirmed in step 2, exactly as the preview
showed it. `post` recomputes the verdict live rather than trusting step 1, and
refuses without sending when:

- `--confirm` is missing (the preview is still in the output), or `--event` is;
- the recomputed event is not the confirmed one (exit 3): CI or the head
  changed since the preview. Show the new preview and confirm again;
- `writes.github_posting_enabled` is not true;
- the head moved (exit 3), an approval is waiting on CI (exit 4), or CI needs
  a rerun (exit 6, for every event);
- the same review of the same head was already sent, or an earlier attempt got
  no definite answer from GitHub and may have posted;
- a finding in the payload was raised on the thread by someone else after the
  run was recorded (exit 8, `refused: "thread-changed"`, with each finding's
  `path`, `line`, `raisedBy` and `commentUrl`). `--recheck-thread` re-reads the
  thread just before sending, as `RV review --post` does by default; always
  pass it, because a review can take long enough for another reviewer, often
  a bot, to make the same point in the meantime (#424). Do not post. Tell the
  user who raised what, and run the review again without those findings.

For an APPROVE, head and CI are re-read immediately before the request; a
change between the two refuses the post.

The idempotency key is the repository, pull request, head and a hash of the
payload without its annotations. It is written to the audit log as `review_post_attempted` before the
request, and every outcome is audited: `review_post_sent`,
`review_post_refused` with the reason, `review_post_failed` with GitHub's
status. Report a failure as GitHub stated it; GitHub refuses an approval of
your own pull request, and the tool does not retry or downgrade the event.

`postCheck` is the measured-precision gate from `RV post-check`. It is printed
with every post so the measurement stays visible, and it does not hold a
verified finding back.

## Approving later

When step 1 said `wait`, run it again with `--recheck` once CI has had time:

```
RV verdict --repository <owner/repo> --pr <number> --head <sha> --recheck < <validated-output>
```

It emits an APPROVE payload only when the head is unchanged and CI is green;
otherwise exit 4 (still running), 5 (red) or 6 (needs a rerun). It never posts. Sending it is step
2 and step 3 again, with `--event APPROVE`.

The writer may post only to the repository of the recorded run. Having
reviewed that pull request is the consent; `--repository` alone is not.

## Inline anchors

`RV anchors --diff-file <tmpdir>/diff.patch --scores <tmpdir>/scores.json < <validated-output>` prints the same anchors the payload uses, one
per finding, taken from the **validated review text**, never from the scored
candidates. The candidate's `path` is free text from the analyst; the rendered
finding carries what the verifier actually read, and the two can disagree. On
one pull request the analyst cited
`InvoicePaymentRequest/InvoicePaymentRequestDetail.tsx` and the finding that
shipped, correctly, cited `bankTransfer/BankTransferCard.tsx`.

`unanchorable` counts findings the contract accepted that cannot be an inline
comment: no line, a stale consumer, or a line outside every hunk of the file on
the RIGHT side. Say so rather than letting an inline comment go missing. Pass
`--diff-file <tmpdir>/diff.patch` for the hunk check and `--scores <tmpdir>/scores.json`
to recognise stale consumers; the ones that fail are listed under `unanchored`
with a `reason`, and belong in the review body. Without `--diff-file`,
`hunkChecks` is `skipped` and only stale consumers are routed.
