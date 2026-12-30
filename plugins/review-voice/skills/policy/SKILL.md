---
name: policy
description: Show, approve, or roll back review policies
argument-hint: "<show|approve <policy-id>|rollback <version>|fetch|export <policy-id>>"
allowed-tools: Bash(node:*), Read
disable-model-invocation: true
---

# Policy management

Run `node "${CLAUDE_PLUGIN_ROOT}/dist/review-voice.mjs" policy <the arguments the person gave>`.

- `show` - every version, which is active, and the provenance of each rule.
- `approve <policy-id>` - activate a proposal. Refuses any rule that has not
  met the evidence bar.
- `rollback <version>` - reactivate a previously approved version. Refuses a
  version that was never approved, since activating something nobody agreed to
  is worse than refusing.
- `fetch` - in team mode (`identity.policy_source`), bring the policy
  repository to its last maintainer-approved commit.
- `export <policy-id>` - in team mode, with the pull request option `help
  policy` names, show the pull request that would propose this policy in the
  policy repository. Only after the user confirms, run it again with
  `--confirm` to open it. In team mode `approve` and `rollback` refuse: a
  maintainer's review of that pull request is the approval.

When showing policies, display each rule with its supporting evidence. A rule
that cannot show its provenance is a bug, not a policy.

Old versions are retained rather than overwritten - rollback is only possible
if the thing being rolled back to still exists.
