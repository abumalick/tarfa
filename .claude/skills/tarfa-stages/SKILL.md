---
name: tarfa-stages
description: Use when asked to set up stages for a project, or when a Tarfa workspace should record where its task stands (in progress, in review, QA, blocked, done). Triggers on "set up stages", "task stage", "in review status", "tarfa stage", "mark this workspace as waiting". Sets a project up (a `.tarfa.json` stage list plus rules for the agent) and explains the mechanism.
---

# Tarfa stages

## Overview

A workspace has two separate facts:

- **Activity** is what the agent is doing right now: working, needs you, idle. Hooks set it
  and nobody should.
- **Stage** is where the task stands: in progress, in review, QA testing, blocked on someone
  outside, done. **Only an explicit `tarfa stage` call or a phone pick changes it**; no hook
  ever touches it. It stays put across prompts, turns and agent restarts. A workspace nobody staged
  is "In progress" (the project's first active stage when it has no such stage); To do is for
  work set aside for later.

With Settings → Task stages on (off by default, per device), the phone's home list groups
the rows under one heading per stage, coloured by its kind, with a count, open until the
maintainer folds it: the active stages first (In progress before To do), then the rows with no
stage, then those waiting on others (kind `waiting`) and the finished ones (kind `done`). A thread
sits under its orchestrator's stage; inside a stage, what needs the maintainer sorts first.

## Commands

```bash
tarfa stage "In review"     # set this workspace's stage (the one the command runs in)
tarfa stage                 # prints the usage and refuses
```

The name must be one of the project's stages (case does not matter; it is stored with the
list's spelling). An unknown name fails and the error lists the valid ones. Re-running with the
current stage is fine: it keeps the time the task entered the stage. It only works from inside a Tarfa workspace.

**A turn that ends on a `waiting` stage shows "Waiting", not "Needs you"**, whoever set the
stage. Only a question (the question tool) or a permission prompt lifts it into "Needs you"; a
later `active` or `done` stage ends the turn as usual.

## The stage list: `.tarfa.json`

At the project root:

```json
{
  "stages": [
    { "name": "In progress" },
    { "name": "In review", "kind": "waiting" },
    { "name": "QA testing", "kind": "waiting" },
    { "name": "Blocked", "kind": "waiting" },
    { "name": "Done", "kind": "done" }
  ]
}
```

`kind` is `active` (the default), `waiting` or `done`. It drives the folding and the waiting
mark. The agent reads the file from the workspace's project folder first, then from the main
checkout of its git repo (a git-ignored file is absent from a new worktree). **The first file
that exists wins**, and an invalid one (malformed, an empty list, or two stages with the same
name, case-insensitive) gives the defaults rather than falling through to the next; `tarfa stage`
refusing a name then says which file is invalid. The
main-checkout fallback looks only at the repo root: for a project in a subfolder of a repo, a
git-ignored `.tarfa.json` in the subfolder does not reach its worktrees, so put it at the repo
root (it then covers every project of the repo) or commit it. Without any file the defaults are To do, In progress (active), Review, Blocked (waiting) and
Done (done).

## Setting a project up

1. **Find the stages.** Read the project's workflow docs (a contributing guide, a board's
   column names in `CLAUDE.md`) and propose a list; if there is none, ask the maintainer for
   the stages and which are `waiting` (ball in someone else's court: review, QA, a supplier, an
   admin office) and which `done`. Keep it short: three to six stages.
2. **Write `.tarfa.json`** at the project root.
3. **Keep it out of git** unless the maintainer wants it shared. In your own repo add
   `.tarfa.json` to `.gitignore`; in a repo shared with others prefer `.git/info/exclude`
   (not versioned) over editing the shared `.gitignore`. A team repo may commit it instead; ask.
4. **Write the rules below** into the project's `CLAUDE.md`, or `CLAUDE.local.md` when the
   repo is shared with others and the rules are the maintainer's alone; make sure
   `CLAUDE.local.md` is git-ignored (same exclusion as above). Codex has no local rules file: a
   workspace running Codex reads `AGENTS.md`, so in a shared repo ask before writing there.
5. **Show the maintainer** the file and the rules, and set the first stage of the current
   workspace (`tarfa stage "In progress"`) to check it works.

### The rules to write

Adapt the stage names to the project's list:

```markdown
## Tarfa stages

- When you start work on a task, run `tarfa stage "In progress"`.
- Right after each external move, set the matching stage: PR opened or review requested ->
  "In review"; merged and deployed to the test environment -> "QA testing"; ticket moved to
  done -> "Done".
- When the maintainer gives you new work on a task that sits on a waiting stage, set the active
  stage first (`tarfa stage "In progress"`): while the stage is a waiting one, your turn ends
  stay out of "Needs you".
- When you need the maintainer (a question, a decision, an approval), ask with the question
  tool. Never close a turn on a waiting stage while the real state is "waiting for the
  maintainer": a question written in the closing text stays under its stage, out of "Needs you".
```

## Why the rules say what they say

- *Question tool:* it always raises "Needs you", even on a waiting stage. The known gap is an
  agent that sets a waiting stage and then asks in plain text: it stays out of "Needs you".

## The phone side (for the maintainer)

With Settings → Task stages on, a workspace shows two pickers for an agent that supports
stages: a stage pill listing the project's stages, and an activity pill (Needs you, Working,
Idle, Needs hands, Parked). Picking a `waiting` or `done` stage on a row that needs you also marks it seen,
so it stops reading "Needs you" in one tap. An activity set by hand lasts until the next hook changes it. An "Idle" or such a
pick holds only until the agent's next turn: until then it suppresses the idle reminders Claude
Code sends after a turn ends, nothing more.
