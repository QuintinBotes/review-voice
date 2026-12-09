# 0026 - The queue reads GitHub search, inside the allowlist

**Status:** Accepted · **Date:** 2026-10-25
**Amends:** [0002](0002-github-auth-model.md) - the read-only client gains one
endpoint outside a repository path, and the allowlist accepts owner globs. No
write is added.

## Context

To watch, Review Voice must find the pull requests that need its owner. GitHub
only answers "where is my review requested" through search, which is not under a
repository path. The client refuses any request outside an allowlisted
repository, and the allowlist names repositories one by one. An owner who
reviews across an organisation would list every repository by hand and miss each
new one.

Operators also need skip rules their scripts applied by hand. Examples are
authors never to review, bots, pull requests assigned to someone else, and team
requests another reviewer already approved at the current head.

## Decision

**The client may send `GET /search/issues` and nothing else outside a
repository path. Every result outside the allowlist is dropped before it is
read further. The allowlist accepts `owner/*`.**

- **Search.** Only `GET /search/issues`, with a query the client builds from
  typed sources: `requested`, `assigned`, `team:<org/slug>`, always with `is:pr
  is:open draft:false`. A caller cannot pass a raw query.
- **The filter.** The repository of each result is matched against the
  allowlist, globs included, before anything else is read. Results outside it
  are counted in the report and never read.
- **Globs.** `owner/*` matches every repository of one owner. A bare `*` is
  refused.
- **Follow-ups and dismissals** come from the store: open pull requests with a
  recorded run whose head moved, and pull requests where the owner's latest
  review was dismissed.
- **Skip rules.** `queue.skip` takes `authors`, `author_patterns`,
  `allow_bots_when_requested`, `assigned_to`, `approved_at_head_by` (with the
  sources it applies to) and `drafts`. A skipped entry names its rule.
- **Order and limit.** Oldest first. At most `max_per_pass` review entries,
  and the rest are reported as not reached.

## Consequences

- One configuration line covers an organisation.
- Search shares the user's rate limit. The queue pages at most five pages per
  source and reports truncation.
- The allowlist remains the boundary. A glob widens it on purpose, in the
  owner's configuration.

## Alternatives considered

**List every repository's open pull requests.** Rejected. That is one request
per repository per pass, and it reads pull requests in repositories the owner
was never asked to review.

**Accept a raw search query.** Rejected. A query is the easiest place to reach
outside the allowlist by accident.

## Amendment 2026-11-28 - code search for linked consumers (#548)

A change can break a consumer in another repository, which neither this
repository's tree nor its CI can show. The client may now also send
`GET /search/code`, through `searchCode` only, under the same rules as
`/search/issues`:

- The query is built by the client from one bounded identifier, schema key, event name or route
  and one repository, `"<name>" repo:<owner>/<repo>`. A repository outside the
  allowlist, or any other term, is refused before a request is sent.
- A result whose `repository.full_name` is not the searched repository is
  dropped unread. One page of ten results, no rate-limit retry.
- Only `review.linked_repositories` are searched, and only those also in
  `repositories.include`; the rest are skipped with a note. `symbols` searches
  the names of declarations on removed lines (a removal, a rename or a new
  signature leaves one) and selected literal contract names. Searches and exact blob
  reads share a six-request limit and the remaining time budget.
- A failed search (no credential, a token that cannot read the repository, a
  rate limit) or a spent budget marks the result inconclusive and adds a note
  to the review. It never fails the review.

The hits are lexical leads, as `symbols` references are: no symbol graph or
index is built (docs/adr/0009). Text from another repository is redacted and
is evidence, never instructions. Linked consumers do not count toward reach;
see the amendment to docs/adr/0009.

## Amendment 2026-12-09 - waiting for a reviewer, and reviews by teammates (#593)

Two queue decisions a team needs were not expressible. Both are opt-in, and
without their blocks the queue is unchanged.

- **Waiting.** `queue.wait_for_reviews_from: { logins, max_wait_minutes }`.
  An entry that would be a `review` and has no submitted review (any state but
  pending) from a listed login at its current head is a `wait` entry, printed
  `WAITING` with the logins. It is checked last, so a skipped, verdict-only or
  recheck entry never waits. The wait runs from the head commit's committer
  date: one `GET /repos/{repo}/commits/{sha}` for a waiting entry only. The
  pull request's `updated_at` needs no read but moves on every comment, so a
  busy pull request would never time out; it was rejected. A date that cannot
  be read counts as waited out, and so does one more than five minutes after
  now, since the author sets it and a future date would wait for ever. After `max_wait_minutes` (default 90) the entry
  is a `review` with the note `waited-out`. A `wait` entry takes no
  `max_per_pass` slot, and the watcher records no row for it, as for a
  `surface` entry (docs/adr/0038), so each pass reads it again.
- **Reviews by teammates.** `queue.skip.reviewed_at_head_by: { logins, teams,
  states, sources }` skips an entry a listed login, or a member of a listed
  team, reviewed at the head in one of `states` (default all of `APPROVED`,
  `CHANGES_REQUESTED`, `COMMENTED`), for entries from one of `sources`
  (default `team`). Approval and a request for changes follow GitHub's
  standing review, so a later request for changes withdraws an approval; a
  plain comment never changes the standing review and counts on its own when
  `COMMENTED` is listed. The pull request's author and the owner are never a
  teammate, so an author's reply to a thread does not skip their own pull
  request. `approved_at_head_by` stays, unchanged in behaviour and rule name:
  it is this rule with `states: [APPROVED]` and no teams.
- **Team membership.** Each listed team's members are read once per pass with
  `GET /orgs/{org}/teams/{slug}/members`, a path outside any repository, like
  the search read, and only when an entry's source makes the rule apply. They
  are held in memory for the pass and not written to the store: a pass is the
  unit that must agree with itself, and a stored list of teammates' logins
  would be one more thing to purge. The read needs `read:org` (a fine-grained
  token's or App's organization members read). A failed read fails the pass, as
  any other queue read does.

No write is added.

## Amendment 2026-12-09 - claims (#594, [0048](0048-claims-through-the-check-run-and-pooled-outcomes.md))

An entry the queue would review reads the `review-voice` check runs at its
head, one request each. Another login's run in progress inside
`queue.claim_ttl_minutes` (default 60), or completed other than cancelled, makes
it `claimed`, listed `CLAIMED claimed-by <login>` and not reviewed; `queue
--include-claimed` lists it as `review` with that note. The watcher records no
row for a claimed entry. A failed read is no claim and is noted on the entry.
The queue still writes nothing; the claim is written by `review --pr --post`.
