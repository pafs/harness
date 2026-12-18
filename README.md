# Harness

A control plane for running several Claude Code agents at once, across machines, without
watching their terminals. Agents run in their own git worktrees. Anything that needs a human
goes to a single queue, which you can answer from the desktop app, a phone or Telegram. That
covers risky tool calls, permission prompts, `AskUserQuestion` and SDLC gates. Everything
else runs unattended.

I built it for my own daily agentic coding: a Mac I work on, plus an always-on Windows PC
that keeps agents running while I'm away. Plain Node 22: no agent framework, no build step,
SQLite through the built-in `node:sqlite`, and three dependencies (`node-pty`, `ws`, Electron).

```
Claude Code ──hook.js──▶ runner.js (each machine) ──▶ hub.js (always-on box) ──▶ desktop / phone / Telegram
              (policy)    (PTY, worktrees, buffer)     (SQLite, queue, cron)
```

## Design decisions and trade-offs

- **Hooks for state, a PTY for control.** Claude Code's hooks (`PreToolUse`, `Stop`,
  `Notification`, …) give exact status without screen-scraping. Agents the harness launches run
  inside a `node-pty` PTY, so an answer from the phone is typed into the real terminal.
  Screen-scraping is used for one thing only: the "trust this folder?" dialog.
- **No approval deadline.** A blocking hook would need a timeout, and a timeout either
  approves without asking you or kills the agent's turn. Launched sessions don't block at all.
  The hook records the queue item and Claude shows its normal prompt, which waits forever,
  until the answer arrives as a keystroke. Sessions you start yourself fall back to a 60-minute
  long-poll and then the normal terminal prompt.
- **`AskUserQuestion` is answered through the hook, not by typing keys.** A `PreToolUse`
  hook can return `updatedInput.answers`, which Claude takes as your answer. This holds even
  when the question's layout changes.
- **The agent can't grant itself privileges.** Stage state comes from markdown frontmatter
  the agent can write itself. So when a stage turns `approved`, the hub only *offers* the
  follow-up grants (for example, PLAN unlocks `git push` and `PR create`), and a human accepts
  them. Grants are limited to the launch's worktree and its own `harness/<item>` branch.
  Force pushes, merges and deploys always ask.
- **Failure modes are explicit.** With the hub down, the hook returns at once and Claude's
  own prompt takes over. The runner buffers up to 5000 events and saves them to disk on a
  failed send or shutdown. Two machines never share a branch. Git through the remote is the
  only sync.
- **Learned from real runs.** These are written up in [`SPEC.md`](SPEC.md) §15:
  - a runner started from inside Claude Code leaks `CLAUDE_CODE_CHILD_SESSION`, which turns
    off transcripts;
  - `PermissionRequest` hooks behave in undocumented ways, so they are display-only;
  - plugins keep running tools after `Stop`.
- **Deliberate shortcuts** are marked in the code with `ponytail:` comments, each naming its
  ceiling.

The design history and the milestones M1–M6 are in [`SPEC.md`](SPEC.md). The rest of this
README is the operator manual.

## Manual

Current state: **M6** (v1). Live session status for Claude Code, an approval queue for risky actions, a Telegram bot, a launcher that starts agents in their own worktree with a live terminal, SDLC lanes with gates and batch grants, schedules, a daily digest, a phone layout, a Gantt timeline per session, a Windows installer, push-to-deploy from the Mac, and `hc`, which mirrors a Claude Code session you start in your own terminal into the app.

**Launching:** use **New task** in the dashboard (pick the machine first; **Repo** then lists the git repos in that machine's `HARNESS_REPOS`, up to three folders deep, so workspace submodules show as `<workspace>/repos/<service>`), or `/run <repo> <item> [machine] [auto|ask] [-- prompt]` in Telegram. The runner on that machine:
1. finds `<repo>` under `HARNESS_REPOS`,
2. runs `git fetch`,
3. creates the worktree `<repo>/../.harness-wt/<repo>-<item>` on branch `harness/<item>` from the latest `origin/<base>`, or reuses an existing one,
4. when the repo is a workspace (it has `.gitmodules`), gives every checked-out submodule its own worktree on the same branch, from that submodule's latest origin, so one task can change several repos and open a PR in each,
5. starts Claude Code there in a PTY. With no prompt it runs `/<plugin>:sdlc <item>` (`HARNESS_SDLC_PLUGIN`, default `sdlc`).

Leave **Repo** empty for a plain session in the machine's repos folder (`C:\projects`, `~/projects`): no worktree, no branch, and no prompt unless you give one. The runner answers Claude's "trust this folder?" dialog for the new worktree itself. **Open terminal** shows the live terminal (**Hide terminal** only closes the view; the agent keeps running): you can type on the desktop, while phones watch read-only. Permission prompts in launched sessions can be approved or denied from the queue or Telegram, and the hub types the answer into the terminal. One item can be active on only one machine at a time. To get the same live terminal for a session you start yourself, run it with `hc` (see Setup).

**Approvals:** `hook.js` checks each tool call against `policy.json`. A risky call (git push, PR create, deploy, publish, `rm -rf` outside the repo, writes outside the repo, MCP writes) waits in the Harness queue until you choose Approve, Deny (the optional note goes to the agent) or Answer in terminal. If nobody answers within `HARNESS_WAIT_MIN` (60), or the runner or hub is down, Claude shows its normal terminal prompt. Claude's own permission prompts in sessions you started yourself appear in the queue, but you answer them in that terminal, unless you started them with `hc`: those count as launched sessions.

**SDLC lanes (launched items):** every 10 s the runner reads the item's `sdlc/` folder in its worktree. The work number is the last run of digits in the item name, so `ADO-4821` reads `SPEC-4821-*.md`. The lane shows SPEC → DESIGN (full depth) → TEST-PLAN (when `test_plan: yes`) → PLAN → M1..Mn → VERIFY, with the current stage highlighted. Telegram pings when a stage is approved and when a milestone gets a `**PR:**` line.

**Scheduled jobs tab:** every report the headless scheduled `claude -p` jobs wrote (`<HARNESS_REPORTS>/<date>/HHMM-<job>.md`) on each connected machine, newest first and grouped by day, filterable by job. A run whose `.err` holds a claude `Error:` line shows as failed. Click a run to read it.

**Gates:**
- **Replies:** when a launched agent stops, the queue shows its last message as a reply item labelled with the current gate (for example `gate: PLAN in_review`). Send types your text into its terminal as the next prompt; Continue sends "continue". In Telegram, reply to the message, or tap Continue.
- **Questions:** when a launched agent uses AskUserQuestion, the question waits in the queue with its options. Your answers go back to Claude through the hook (`updatedInput.answers`), so no keys are typed. Set `HARNESS_QUESTIONS=all` to do the same for sessions you started yourself.

**Batch grants:** when a stage turns approved, the hub offers the follow-up actions listed under `grants` in `policy.json` (by default, PLAN gives `git push` and `PR create`). Once you tap Grant, those calls run without asking, but only from that launch's worktree, and `git push` only to its own `harness/<item>` branch. Force push, PR merge, deploys, history rewrites and anything outside the repo always ask. The grant ends with the launch.

**Session timeline:** click any session or launch card, whatever its status, or pick one from **History** (every transcript on the connected machines from the last 14 days, including sessions from before Harness). This opens a Gantt chart:
- the main agent's turns, with orange segments for time spent waiting on you
- one row per sub-agent, with its role and task, nested under the agent that started it
- a tick for each tool call (hover for the command; failed calls are red)
- stage bands from `/<plugin>:*` commands and writes into `sdlc/`
- marks for approvals (`sdlc.mjs seal`) and opened PRs

Click a bar for the prompt and reply, or the sub-agent's final message. Idle gaps longer than 5 minutes are folded. The runner reads only files under `~/.claude/projects`.

**Schedules:** fill in **Repeat** in New task (a cron expression in the hub's local time, e.g. `0 2 * * *`), or send `/schedule add 0 2 * * * <repo> <item> [machine] [auto|ask] [-- prompt]` in Telegram. Each run launches `<item>-MMDD-HHMM`, so it gets a fresh worktree from the latest origin. The dashboard lists schedules with Run now and Remove. If the hub is down when a run is due, that run is skipped. Old run worktrees aren't cleaned up yet.

**Digest and reminders:** at `HARNESS_DIGEST_AT` (08:00) Telegram gets the last 24 hours: launches by outcome, failures, where each SDLC item stands, PR links, open queue items and schedule runs. `/digest` sends it now. An item still pending after `HARNESS_REMIND_MIN` (15) minutes is sent again once.

**Telegram:** the hub pings you for every queue item, with Approve, Deny and Answer in terminal buttons. Reply to a ping to deny it with a note. It also pings when a turn of `HARNESS_TG_DONE_MIN` (2) minutes or longer finishes. Commands: `/status`, `/queue`, `/run`, `/logs <item>` (recent tool calls and Claude's last message), `/stop <item>` (asks you to confirm), `/schedule list|add|rm`, `/digest`. Setup:
1. Create a **new** bot with @BotFather. Don't reuse the Claude Telegram plugin's bot, because two pollers on one token conflict.
2. Start the hub with `HARNESS_TG_TOKEN=<bot token>` and message the bot. It replies with your chat id.
3. Restart the hub with `HARNESS_TG_CHAT=<chat id>` as well. From then on, every other chat is ignored.

The dashboard asks for the token once (the contents of `~/.harness-token`) and remembers it.

Ports: runner `127.0.0.1:7801` on each machine, hub `:7800`.

Requires Node 22.13 or later (it uses the built-in `node:sqlite`). Run `npm install` on every machine. The dependencies are `node-pty` (runner), `ws` and xterm (hub), and Electron (desktop app). A `postinstall` step makes node-pty's macOS helper executable.

While the hub is unreachable, the runner buffers hook events (up to 5000) and sends them when it's back. The buffer is saved to `runner-queue.json` when a send fails and when the runner is stopped, so a restart doesn't lose it; a crash can lose the last ~15 s.

## Setup

Pick one shared token and use it everywhere: `HARNESS_TOKEN=<long random string>`.

**Windows PC (hub + runner)**: on the Mac, `npm run pack:win` builds `dist/harness-windows.zip`. Unzip it on the PC into the folder Harness should live in (e.g. `C:\Users\<you>\harness-windows`; add `harness.db` there to keep schedules and history), then double-click **Install Harness.cmd**. Run it from the unzipped folder, not from inside the zip. To unzip over an existing install, use `Expand-Archive -Path <zip> -DestinationPath <folder> -Force`: Explorer's Extract All adds a nested folder. It runs `setup-windows.ps1`:
It installs whatever is missing (Node LTS, Git, gh and Tailscale through winget, and Claude Code through its native installer), runs `tailscale up` and `gh auth login` when needed, and warns if Claude isn't signed in. It asks for the Harness token and, optionally, the Telegram bot token and chat id (saved in `~\.harness-token` and `~\.harness-telegram`). Then it installs the hook, runs the self-checks, opens port 7800 to Tailscale only (one admin prompt), turns off sleep on AC power, and adds `harness.cmd` to the Startup folder. Finally it starts the hub and runner. On the PC the runner looks for repos in `C:\projects` (it creates the folder; set `HARNESS_REPOS` to change it). Git is set up to fetch `git@github.com:` submodules over HTTPS with the gh sign-in unless you have an SSH key. Running it again is safe. `powershell -ExecutionPolicy Bypass -File start-harness.ps1` restarts both (plain `.\start-harness.ps1` is blocked by Windows' default execution policy); it stops every running `hub.js`/`runner.js` first; logs go to `hub.log` and `runner.log` (plus `*.err.log`).

**Mac (runner + app)**: Tailscale must be connected, or the PC's `100.x` address doesn't answer.
```sh
HARNESS_TOKEN=... HARNESS_HUB=http://<pc tailscale ip>:7800 node runner.js
node install-hooks.js
npm install && HARNESS_HUB=http://<pc tailscale ip>:7800 npm run app
```
Or double-click `Start Harness.command`, which starts the runner (unless one is already up) and the app.

**`hc` instead of `claude`:** `node hc.js [claude args]` (alias it: `alias hc="node ~/projects/HARNESS/hc.js"`) runs Claude Code in the current folder through the runner's PTY. It works like `claude` in your terminal and also shows up in the app as a launch you can attach to and type into. Closing the terminal leaves Claude running (Stop it from the app). Without a runner it runs plain `claude`.

**Updating the PC:** after the first install, run `npm run deploy:win -- http://<pc tailscale ip>:7800` on the Mac (or set `HARNESS_HUB`). It sends Harness's code files to the hub, which writes them, runs `npm install` when `package-lock.json` changed, and restarts the hub and runner (about 10 s). It never touches `harness.db` or the token files. It refuses while agents are running on the PC, since the restart stops them; add `--force` to restart anyway. `deploy.js` waits until the hub reports a new start time and says how long the restart took.

**Known issue (2026-11-20):** the files arrive, but the PC has not yet restarted itself after a deploy. Until that's fixed, restart by hand on the PC with the `start-harness.ps1` command above. The restart's output goes to `restart.log` in the Harness folder.

From a phone on Tailscale, open `http://<pc tailscale ip>:7800`.

`install-hooks.js` adds the hook to `~/.claude/settings.json` next to your existing hooks and saves a `.bak-*` copy first. New Claude Code sessions pick it up.

## Env

| Var | Default | Used by |
|---|---|---|
| `HARNESS_TOKEN` | none (unauthenticated) | hub, runner |
| `HARNESS_HUB_HOST` / `HARNESS_HUB_PORT` | `127.0.0.1` / `7800` | hub |
| `HARNESS_DB` | `./harness.db` | hub |
| `HARNESS_HUB` | `http://127.0.0.1:7800` | runner, app |
| `HARNESS_MACHINE` | hostname | runner |
| `HARNESS_RUNNER_PORT` | `7801` | runner, hook, `hc` |
| `HARNESS_WAIT_MIN` | `60` | runner, hook |
| `HARNESS_POLICY` | `./policy.json` | hook, hub (grants) |
| `HARNESS_QUESTIONS` | launched sessions only | hook (`all`: queue AskUserQuestion everywhere) |
| `HARNESS_LANE_MS` | `10000` | runner (how often `sdlc/` is re-read) |
| `HARNESS_TG_TOKEN` / `HARNESS_TG_CHAT` | none (bot off) | hub |
| `HARNESS_TG_DONE_MIN` | `2` | hub |
| `HARNESS_DIGEST_AT` | `08:00` (empty: off) | hub |
| `HARNESS_REMIND_MIN` | `15` | hub |
| `HARNESS_DEFAULT_MACHINE` | the only connected runner | hub (`/run` without a machine, so set it to the PC) |
| `HARNESS_REPOS` | `~/projects`; `C:\projects` when started by `start-harness.ps1` (`:`-separated, `;` on Windows) | runner |
| `HARNESS_SDLC_PLUGIN` | `sdlc` | runner (default prompt `/<plugin>:sdlc <item>`, timeline stage bands) |
| `HARNESS_REPORTS` | `~/qa-ai-reports` | runner (the Scheduled jobs tab) |
| `HARNESS_CLAUDE` | `~/.claude/local/claude`, `~/.local/bin/claude`, else `claude` | runner (also finds `~\.local\bin\claude.exe` from the native Windows installer; for an npm install, set the full path); `hc` runs it (default `claude`) when no runner is up |

## Test

`node test.js` (Mac or Linux: its fake `claude` is a shebang script) runs the hub, the runner, the hook and `hc.js` end to end on spare ports and prints `ok`. `node policy.js` checks the policy rules, `node sdlc.js` checks the `sdlc/` reader, `node schedule.js` checks the cron parser, and `node timeline.js` checks the transcript reader.
