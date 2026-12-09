# 0048 - Claims through the check run, and pooled outcomes

**Status:** Accepted, amended 2026-12-09 (a claim label when the check run is refused) · **Date:** 2026-12-09
**Amends:** [0010](0010-review-verdict-posting.md) and
[0035](0035-one-bounded-reply-per-own-finding.md) - the writer gains a third
and fourth checked request, the claim check run;
[0026](0026-the-queue-reads-github-search-inside-the-allowlist.md) - the queue
reads one more thing per entry it would review;
[0042](0042-the-actions-reviews-are-recovered-from-github.md) - recovery reads
teammates' logins as well as the Action's. Part of #594 (a and d).

## Context

A team that rotates the reviewer role runs Review Voice on several machines,
each with its own store. Two people could review the same pull request at
once, since nothing one machine does is visible to another's queue. And each
store learned only from the reviews posted from it, so precedent (0039) and
`evaluate`'s precision were one person's, not the team's. GitHub already holds
both facts: who is reviewing a head, and every review Review Voice posted. No
server is added to share them.

## Decision

**A review claims its head with a check run, and the queue reads it.**

- **The claim.** `review --pr --post`, with `writes.github_posting_enabled`
  on, creates a check run named `review-voice` at the head, `in_progress`,
  titled `claimed by <login>` with the authenticated login, before the first
  stage. When the review ends it completes that run, keeping the title:
  `neutral` once a run was recorded, `cancelled` when the review stopped
  before one. It is the internal `claim` command, so the driver's injected
  GitHub reaches it as it reaches `post`. The claim is best effort: a write
  GitHub refuses is a note in the report, and the review goes on; posting off,
  or a login that cannot be read (the Action's installation token), writes
  nothing. No row is stored: GitHub is the record.
- **The writer.** `ReviewWriter` stays the one place a write is. It admits two
  more requests: `POST /repos/{o}/{r}/check-runs` with exactly `name:
  review-voice`, a full `head_sha`, `status: in_progress` and an `output` of
  a `claimed by <login>` title and a bounded summary; and `PATCH
  /repos/{o}/{r}/check-runs/{id}` with exactly `status: completed`, a
  `neutral` or `cancelled` conclusion and the same kind of output. Any other
  method, path or field is refused before the network. GitHub lets an
  application update only its own check runs, so the PATCH cannot touch CI.
- **The read.** For each entry `queue` would otherwise review, one `GET
  /repos/{o}/{r}/commits/{head}/check-runs?check_name=review-voice&filter=all`.
  A run whose title names another login is a claim when it is in progress and
  started inside `queue.claim_ttl_minutes` (default 60), or completed with any
  conclusion but `cancelled`. The entry is then `CLAIMED` with `claimed-by
  <login>`, takes no `max_per_pass` slot, and the watcher records no row for
  it, so a claim that lapses or is cancelled is read again next pass. `queue
  --include-claimed` lists it as `REVIEW` with the note instead. A run by the
  authenticated login is no claim, so a person's own interrupted review never
  holds them back. Runs at an older head are not read: a push ends a claim. A
  failed read is no claim, and the entry is `REVIEW` noted `claims not read`,
  so a failure can only lead to a review, never abort the pass.
- **The label fallback** (amended 2026-12-09, the owner's answer to #594's
  open question). When GitHub refuses the check run with 403 or 404, as it
  does for a personal or OAuth token, `claim` adds the label
  `review-voice:claimed-by:<login>` to the pull request instead, through the
  writer's existing label path with exactly `{ labels }`, still only with
  posting on. When the review ends, recorded or not, the label is removed with
  `DELETE /repos/{o}/{r}/issues/{n}/labels/review-voice:claimed-by:<login>`, no
  body; the writer admits a DELETE on that path only, for a label of exactly
  that form, so it can remove no other label. One already gone is no error.
  The check run stays the first choice: it is tied to a head, and its title
  carries the login without a write to the pull request itself.
- **Reading a label claim.** A label carries no time, so `queue` reads the
  issue timeline (`GET .../issues/{n}/timeline`) only for an entry that
  carries a `review-voice:claimed-by:` label of another login, and only after
  no check run claimed it. The latest `labeled` event of that label inside
  `queue.claim_ttl_minutes` makes it a claim, shown and handled as a check-run
  claim is. Past the TTL, by the authenticated login, or with no `labeled`
  event, it claims nothing. A failed timeline read is no claim, noted
  `claim labels not read`.

**`sync --team` pools the team's reviews and their outcomes.**

- `identity.team_reviewers: [logins]` lists the team. `sync --team` runs the
  recovery of 0042 with those logins in place of `outcomes.recover_from`:
  each of their reviews on an allowlisted pull request updated inside
  `--since` (default 30d), with inline comments written as findings, is
  recorded here as a run with `review_post_attempted` and `review_post_sent`
  rows marked `recovered: true`. Then the ordinary outcome check runs over
  every run in the store. A review already named by a sent row, posted from
  here or recovered before, is skipped, so a person's own reviews posted from
  this machine are not recorded twice, and a second sync records nothing new.
- Two stores fed the same pull requests hold the same recovered runs and the
  same outcomes, so `evaluate` reports the same precision on both. The rows
  are the rows recovery already writes, so retention and `purge --all` cover
  them as they cover the Action's: `purge --all` removes the runs and
  outcomes, and the audit rows stay until retention removes them, as for any
  posted review. While they stay, a later sync takes those reviews as known.
- An invalid `identity.team_reviewers` (not a list of logins) warns and is
  ignored; `sync --team` without it is a bad invocation.

## Consequences

- Creating a check run needs a token GitHub allows to: a GitHub App's
  installation or user token with `checks: write`. A classic or fine-grained
  personal access token, and `gh`'s OAuth token, are refused, and the claim is
  then the label, which needs write access to the pull request's labels. The
  read works with any token that can read the repository.
- A label claim is not tied to a head: a push does not end it, the end of the
  review or the TTL does. A review killed before it ends leaves the label,
  which lapses after `queue.claim_ttl_minutes` and can be removed by hand.
  Anyone who can label the pull request can write one; like a check run
  claim, it only keeps a pull request out of a queue.
- A claim's login is the text of a title, and anyone who can create a check
  run on the repository can write one. It only ever keeps a pull request out
  of a queue, which `--include-claimed` undoes; it never posts or approves.
- Recovered teammates' runs carry no category or provenance, as the Action's
  do (0042), so their precedent matches on path and text only. Outcomes are
  read against this machine's owner, so where an owner's own reply decided
  one, two machines with different owners can still differ.

## Rejected

- **A pull request label as the only claim.** Any token with write access can
  set one, but a label is not tied to a head, so a push would not end it, and
  it needs `issues: write` beside the review write. It is kept as the fallback
  for a token that may not create check runs.
- **A shared store or server for outcomes.** Exact, but it is a service to run
  and secure. GitHub already has every review and reply.
