# 0049 - A team policy repository, approved by its maintainers

**Status:** Accepted · **Date:** 2026-12-09
**Amends:** [0006](0006-team-governance.md) - in team mode the policy
authority is the policy repository's maintainers, not one owner;
[0008](0008-policy-sharing.md) - `policy export --pr` opens a proposal as a
pull request there; and
[0044](0044-team-lenses-are-selected-by-code-and-answered.md), as lenses also
come from the policy repository. The writer gains its sixth write
([0010](0010-review-verdict-posting.md)). Part of #594 (b and c).

## Context

ADR 0006 made one owner the sole policy authority and left multi-maintainer
governance open: "it needs a trust root this architecture does not have". A
team that rotates the reviewer role needs one set of policies and lenses that
every reviewer's run applies, changed by the team's own review, not one
person's local approval. GitHub already has the trust root a team uses for
code: a repository, pull requests and approving reviews.

## Decision

**`identity.policy_source` names a repository whose merged, maintainer-approved
`policies/` and `lenses/` every reviewer's run applies.**

- **Trusted configuration only.** `identity.policy_source` (`owner/repo`),
  `policy_ref` (a branch, tag or commit; default the default branch's head)
  and `policy_maintainers` (logins or `org/team` slugs) are read only from the
  base commit's configuration, `--config`, an absolute `REVIEW_VOICE_CONFIG`
  or the Action's input. A pull request's own configuration that names them is
  ignored with a warning: whoever names the policy source decides what the
  review is held to, as whoever names a runner decides what runs (0034).
- **Fetch.** `policy fetch`, run by the review driver after it resolves the
  configuration and by the slash command's step 0, resolves the ref to a commit
  and reads `policies/` and `lenses/` at that commit through the read-only
  client and the contents endpoint, the read CODEOWNERS already uses. At most
  200 files of 64 KiB, three directories deep; a fetch that reaches the file
  cap says so. The snapshot is kept under the
  data directory; `current.json` names the repository, ref, commit, the pull
  request and the approving maintainer, and is replaced only once the files
  are written. `profiles/` is not read: there is no profile file format yet
  (0030 deferred per-reviewer profiles).
- **Approval is a maintainer's review of the merged code, verified when
  fetching.** The commit at the ref counts as approved only if
  `GET /repos/{repo}/commits/{sha}/pulls` names a merged pull request whose
  `merge_commit_sha` is that commit and, when the ref is a branch, whose base
  is that branch; containing the commit is not enough. On it, one of
  `policy_maintainers` (a team's members read once) must have a standing
  approving review, counted as GitHub counts it, whose `commit_id` is the pull
  request's final head: an approval of an earlier head does not cover what was
  pushed after it. Nobody who opened the pull request or authored or committed
  one of its commits (`/pulls/{n}/commits`) can be that maintainer. A commit
  pushed without a pull request, or merged without such a review, is refused:
  the last approved snapshot stays in use and the run says why. With none, no
  team policy applies.
- **Layering.** The snapshot's `policies/*.yaml`, in the format `calibrate`
  writes (`scope`, `suppressed_patterns`, `suppressions`), are layered where
  the owner's approved policies were (0032), after the shipped baseline and
  before the repository's own configuration; a path policy keeps its scope's
  glob. In team mode locally approved rows are not loaded, and `policy
  approve` and `policy rollback` refuse and point at `policy export --pr`. The
  run records the commit it applied with its policy versions, as
  `{ scopeType: policy_source, scopeKey: <repo>@<ref>, policyId: <sha>,
  version: <pull request> }`.
- **Exempt categories stay unsuppressible.** A suppression of security,
  authorization, authentication, data integrity or trust boundary, under any
  alias, is dropped with a warning when the snapshot is loaded, and `score`
  still ignores one that reaches it (0032). The policy repository cannot say
  otherwise.
- **Lenses.** `lenses` adds the snapshot's `lenses/*.md` after the
  repository's own `.review-voice/lenses`. On an id both use, the repository's
  lens wins, as the narrower checklist, and the team one is listed as skipped
  with that reason. The same caps apply to the union.
- **Export.** `calibrate` still proposes locally. `policy export <id> --pr`
  shows the branch, file and pull request it would write; with `--confirm` and
  `writes.github_posting_enabled` it makes three writes through
  `ReviewWriter`: the branch `review-voice/policy-<id>` from the base branch
  (`{ ref, sha }`), the proposal as `policies/global.yaml` or
  `policies/path-<slug>.yaml` on that branch (`{ message, content, branch,
  sha? }`), and one pull request (`{ title, head, base, body }`). Each payload
  is checked exactly; the writer writes no other branch, no other path, and
  never merges. The body names the maintainers without mentioning them.

## Consequences

- One merge in the policy repository reaches every reviewer on their next run,
  and every run records the commit it was held to.
- A fetch costs three or four reads when nothing changed, and when the commit
  moved, the approval reads (pull requests, members, commits, reviews) and one
  per file.
- Trust rests on the approval check above. Branch protection on the policy
  repository is still worth having, but it is not what the fetch relies on.
  The check reads the pull request that introduced the commit at the ref, not
  every earlier commit: a commit pushed straight to the branch and followed by
  an approved pull request is taken with it. Branch protection that requires
  pull requests closes that gap.
- The maintainers' tie-break, when they disagree, is the policy repository's
  own review rules. No single owner keeps a veto.
- Reading a team's members needs `read:org` on the token.

## Alternatives considered

**Trust the policy repository's branch protection and fetch only the
protected default branch or a pinned commit.** Simpler, but Review Voice
cannot read protection settings without admin rights, so it would trust a
setting it cannot see. The pull request check costs two or three reads.

**Store fetched policies as local approved rows.** Rejected: a row with a
local approval it never had would blur whose approval a run relied on.

**Keep the owner as the only authority and import team policies as
proposals (0008).** Every reviewer approving every change is the friction a
rotating team cannot carry, and their stores drift apart.
