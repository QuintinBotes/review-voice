---
name: feedback
description: Record feedback on a finding - keep, dismiss, rewrite, or never flag
argument-hint: "--quick | <rv_NN> <keep|dismiss|rewrite|raise-severity|lower-severity|repo-specific|never-flag> [--reason <text>] [--replacement <text>]"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

# Record feedback

Run `node "${CLAUDE_PLUGIN_ROOT}/dist/review-voice.mjs" feedback <the arguments the person gave>`.

This is the highest-weight signal the system has. Explicit owner feedback
outranks anything inferred from history.

## Finding ids

Ids are **positional**: `rv_01` is the first finding of the most recent review,
`rv_02` the second. They are not printed alongside the findings, because the
output contract allows no text beyond the findings themselves.

If the user does not give an id, or gives one that does not exist, run
`review-voice status` to list the ids of the last review and show them the
findings so they can pick. Do not guess which finding they meant.

To address an older review, use `<review-run-id>:rv_NN`.

## Actions

| Action | Meaning |
|---|---|
| `keep` | Useful and correctly framed |
| `dismiss` | Not useful, not correct, or out of scope |
| `rewrite` | Right problem, wrong wording - requires `--replacement` |
| `raise-severity` / `lower-severity` | Impact was mis-stated |
| `repo-specific` | Valid only under this repository's conventions |
| `never-flag` | Suppress this class of finding |

## One-key labels

`feedback --quick` walks the findings of the last review that carry no label
yet and reads one key per finding: `k` keep, `d` dismiss, `r` rewrite (the next
line is the replacement text), `s` skip. It reads stdin, so in this session do
not run it bare. When the person answers the label line `/review-voice:review`
prints (such as `k d s r`), take their keys in finding order and run
`feedback <rv_NN> keep|dismiss|rewrite` for each, with `--replacement` for a
rewrite (ask for the wording if they gave none). `s`, a missing key, or no
answer records nothing.

A finding with no response stays **unlabeled**. Silence is never a negative
label - do not record one on the user's behalf, and do not prompt them to
label everything beyond the one label line.
