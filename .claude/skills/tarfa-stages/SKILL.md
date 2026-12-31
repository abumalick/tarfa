---
name: tarfa-stages
description: Use when asked to set up stages for a project, or when a Tarfa workspace should record where its task stands (to do, in progress, blocked, always on, done). Triggers on "set up stages", "task stage", "always on", "tarfa stage", "mark this workspace as blocked". Writes the rules an agent follows into the project and explains the mechanism.
---

# Tarfa stages

## Overview

A workspace has two separate facts:

- **Activity** is what the agent is doing right now: working, waiting, needs you. Hooks set it
  and nobody should.
- **Stage** is where the task stands: in progress, blocked on someone
  outside, always on (kept open, running in the background), done. **Only an explicit `tarfa stage` call or a phone pick changes it**; no hook
  ever touches it. It stays put across prompts, turns and agent restarts. A workspace nobody staged
  is "In progress"; To do is for work set aside for later.

With Settings → Task stages on (off by default, per device), the phone's home list groups
the rows under one heading per stage, coloured by its kind, with a count, open until the
maintainer folds it: In progress, To do, Blocked, Always on, Done (rows from an agent too old for
stages sit under "No stage", after To do). A thread
sits under its orchestrator's stage; inside a stage, what needs the maintainer sorts first.

## Commands

```bash
tarfa stage "Blocked"       # set this workspace's stage (the one the command runs in)
tarfa stage                 # prints the usage and refuses
```

The name must be one of the stages below (case does not matter; it is stored with the
list's spelling). An unknown name fails and the error lists the valid ones. Re-running with the
current stage is fine: it keeps the time the task entered the stage. It only works from inside a Tarfa workspace.

**The stage never changes the activity.** A turn that ends shows "Needs you" on every stage,
Blocked and Always on included. "Waiting" is for something pending that will set the session going
again: a background command, or a reply from another session. That reply is awaited only while the
`tarfa send` is the turn's last act, so set the stage before the send.

## The stage list

The same five for every project; there is no per-project list:

| Stage | Kind | Means |
|---|---|---|
| To do | active | set aside for later |
| In progress | active | being worked on (the default) |
| Blocked | waiting | waiting on someone outside: a review, QA, a supplier, an answer |
| Always on | waiting | stays open, running something in the background (a watcher, a server, a loop) |
| Done | done | finished |

The kind drives the order on the phone.

## Setting a project up

1. **Write the rules below** into the project's `CLAUDE.md`, or `CLAUDE.local.md` when the
   repo is shared with others and the rules are the maintainer's alone; make sure
   `CLAUDE.local.md` is git-ignored (in a shared repo through `.git/info/exclude`, not the shared
   `.gitignore`). Codex has no local rules file: a workspace running Codex reads `AGENTS.md`, so
   in a shared repo ask before writing there.
2. **Show the maintainer** the rules, and set the current workspace's stage
   (`tarfa stage "In progress"`) to check it works.

### The rules to write

Adapt the external moves to the project's workflow:

```markdown
## Tarfa stages

- When you start work on a task, run `tarfa stage "In progress"`.
- Right after each external move, set the matching stage: PR opened, review requested, or
  waiting on QA or someone outside -> "Blocked"; a workspace kept open to run something in the
  background -> "Always on"; merged, or ticket moved to done ->
  "Done". Work set aside for later -> "To do".
- When the maintainer gives you new work on a task that sits on a waiting stage, set the active
  stage first (`tarfa stage "In progress"`).
- When you need the maintainer (a question, a decision, an approval), ask with the question
  tool.
```

## The phone side (for the maintainer)

With Settings → Task stages on, a workspace shows two pickers for an agent that supports
stages: a stage pill listing the five stages, and an activity pill (Needs you, Waiting,
Working, Parked). Picking a stage moves the row under it and
leaves "Needs you" as it is. An activity set by hand lasts until the next hook changes it. A
"Waiting" pick holds only until the agent's next turn: until
then it suppresses the idle reminders Claude
Code sends after a turn ends, nothing more.
