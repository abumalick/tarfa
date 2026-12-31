# Using Tarfa

Tarfa keeps many coding agents organized while they run in parallel. Your Claude Code and Codex
sessions run on computers you own, each in its own **workspace**, and Tarfa shows all of them in
one list on your phone, tablet or computer. A workspace that needs you rises to the top; one
that is working drops to the bottom. You answer whichever is on top, and you never have to go
looking for the session that has been waiting on you for an hour.

This guide walks through what you can do with it, from the simplest use to the most advanced.
To install it, see [`SETUP-MACHINE.md`](SETUP-MACHINE.md). The short version of the app's own
pitch is at [tarfa.app/about](https://tarfa.app/about).

## Start: one machine, one agent, your phone

**The situation.** You have an idea for a change while you are away from your desk, or you want
to leave a long task running and go out.

**What you do.** On a machine that stays on (a computer at home, a server), you have set up the
Tarfa agent once and paired your phone. In the app, tap **＋**, pick a project folder and the
command (Claude Code or Codex), and create the workspace. Tell the agent what to do. Typing a long
brief on a phone is slow, so use the 🎤 button: dictate it, check the text, send it. Then put the
phone away.

**What you see.** The workspace shows **Working** while the agent works. When it finishes or
asks a question, it switches to **Needs you** and moves to the top of the list. Open it, read
what it said, answer by voice, and it goes back to work. **Waiting** means it has stopped but
needs nothing from you yet: a test run or another session will set it going again. A session
left Waiting on a test run or another background command for 30 minutes moves to **Needs you**,
so one whose command never ends, or whose last message wanted you after all, still reaches you.

**Why it matters.** The agent runs on the machine that stays on, not on your laptop. Close the
laptop, lose your connection, go shopping: the work goes on. An agent stops only when it needs
you.

Dictation sends your voice from the phone to ElevenLabs or OpenRouter with a key you keep on
the machine (`tarfa dictation-key set`, or Settings on the phone). Presets let you switch
language or model in one tap. Details: [`VOICE.md`](VOICE.md).

**On a computer, 🎤 records but no text comes out (Chrome).** Chrome may be listening to the
wrong microphone: it keeps its own order, apart from the system's default input. When the
microphone you usually use is away, it can fall back to a silent virtual device, such as one
installed by an audio-routing app. To choose the right one:

1. The installed app uses the settings of the Chrome profile it was installed from: open its **⋮**
   menu, then **Open in Chrome**, to get a window of that profile.
2. In that window, open `chrome://settings/content/microphone` in a new tab.
3. Choose your real microphone in the dropdown at the top. (If the app says **Microphone blocked**
   instead, remove `tarfa.app` from the blocked sites on this page.)
4. Try 🎤 again. If there is still no text, quit Chrome and the app fully, then reopen the app.

## Run many: several agents, several projects

**The situation.** One agent is useful; five or ten at once is where the time savings are. But
with plain terminals you end up cycling through them: "done yet? no… next one", and a session
waiting on you says nothing.

**What you do.** Start a workspace for each task: a bug in one project, a feature in another, a
research question in a third. Answer whichever is on top of the list. When you want to focus on
one project, filter the list by its folder, or turn on **Project chips** in Settings to pick
several projects at once (tap a folder's name to pick all of its projects). A workspace that
needs you in a hidden project is never silent: a line under the chips counts them.

Some work cannot finish today: it waits on someone's feedback, or you do not have time for it.
**Park** it (Claude Code workspaces). Parking stops the session and frees the machine, but keeps the conversation: the
workspace stays in the list, under **Parked**, and opening it later resumes the same Claude
conversation where it left off.

When you are away from the screen (walking, driving, cooking), tap 🔊 to have Claude’s last reply read aloud,
with your device's own voice or with ElevenLabs.

**What you see.** A list that sorts itself by who needs you, colored by project, with the parked
work out of the way but one tap from coming back. You always know what each session is about,
because its name, project and status are on its row.

## Go further: several machines, orchestrators, boxes

**Several machines in one list.** Pair the app with each machine: a Linux server, your Mac, a
second user account on a shared box. All their workspaces appear in the same list, sorted the
same way, and a strip at the top shows each machine's load.

**The same list on every device.** Pair your phone, your tablet and your computer's browser with
the same machines. Each device keeps its own key, and they all see the same workspaces in the
same order. Start something on the computer, answer it from the phone.

**An orchestrator.** One session can run others. From inside any workspace, the `tarfa` command
lets an agent:

- `tarfa spawn --child` a new workspace with a brief, in any project,
- `tarfa wait` until a child needs attention, and `tarfa peek` at its screen,
- `tarfa send` a message to a child (or a child to its parent), with a header that says who sent
  it,
- `tarfa close` a child once its report is checked.

In the app, children are nested under their orchestrator. A child that has reported back and is
waiting for its orchestrator's answer shows **Needs orchestrator**, not **Needs you**, so you see
only what truly needs a human. You talk to the orchestrator; it splits the work, answers the
children's questions it can settle, and brings you only the decisions that are yours.

**A lead.** Turn on Settings → Lead workspace, then make one Claude workspace the lead (a checkbox
when you create it, or its menu). You can run all the others on that machine through it, for example
on a 📞 voice call: it tells you which one has needed you longest and what it asks, repeats your
answer back, and passes it on once you say yes.
Every workspace takes the lead's messages as your own instructions, so only a paired phone can name
one, and there is one per machine. Set up [the rules in `MESSAGING.md`](MESSAGING.md#authority-configuration) first.

The repo ships Claude Code skills that teach an agent to do this well:
[`tarfa-spawn`](../.claude/skills/tarfa-spawn/SKILL.md),
[`tarfa-orchestrate`](../.claude/skills/tarfa-orchestrate/SKILL.md),
[`tarfa-stages`](../.claude/skills/tarfa-stages/SKILL.md) and
[`tarfa-lead`](../.claude/skills/tarfa-lead/SKILL.md). They use only the `tarfa` command, so
they work in any project: copy them into `~/.claude/skills/`. Details:
[`WORKSPACES.md`](WORKSPACES.md) and [`MESSAGING.md`](MESSAGING.md).

**Stages.** Besides what an agent is doing right now (working, needs you), a workspace can record
where its task stands: To do, In progress, Blocked, Always on (a workspace that stays open, running something in the background) or Done (turn on Settings → Task stages). Set it from the phone or
with `tarfa stage`, so a long-running piece of work says where it is at a glance.

**Boxed workspaces.** `tarfa spawn --box` runs Claude Code in an isolated container with its own
copy of the project and no credentials, for work you want kept away from the host. It needs a source
checkout of Tarfa and its box VM set up first: [`BOXES.md`](BOXES.md).

**Around the terminal.** A keyboard bar with the keys a phone lacks (Esc, Tab, arrows, a cursor
pad), file and image viewers, attaching a photo or file from the phone to a session, sharing into
Tarfa from other apps on Android, and a view of the agent's browser when it drives one
([`BROWSER.md`](BROWSER.md), [`TERMINAL-INPUT.md`](TERMINAL-INPUT.md)).

## How it compares (December 2026)

- **SSH and tmux from a phone app.** You can run many sessions, but you have to visit each one to
  learn whether it is done, and a session waiting on you sends no signal. Tarfa's list does that
  for you.
- **Anthropic's own remote access** (Claude desktop and mobile with remote control) now starts any
  number of sessions on a computer you have set up, and works well for a handful of them. Tarfa's
  edge is organization at scale: one list sorted by who needs you, across many projects and
  several machines, with filters, parking, stages and orchestrators. It also runs Codex, and the
  app connects to your machines end to end, with no Tarfa server in between.

## Where next

- Install it on your machine: [`SETUP-MACHINE.md`](SETUP-MACHINE.md).
- Running agents as services, releases, the phone port: [`DEPLOY.md`](DEPLOY.md).
- How a connection is secured: the README's [Security](../README.md#security) section and
  [`DEVICE-KEYS.md`](DEVICE-KEYS.md).
