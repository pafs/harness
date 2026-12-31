---
type: spec
status: draft
created: 2026-11-19
updated: 2026-11-19
tags: [harness, agents, product-spec]
---

# Agent Harness: Product Spec (v1)

A dispatcher console for every coding agent I run. It shows what each agent is doing, sends anything that needs me to one queue I can answer from the Mac or my phone, and moves work through a file-based SDLC plugin. It can also launch work remotely on the Windows PC at home, which runs 24/7.

## 1. Questionnaire decisions

| Topic | Decision |
|---|---|
| Agents in scope | Claude Code sessions (including subagents and workflows), plus other LLM CLIs (Codex, Aider and similar) |
| Form | Desktop app on **Electron + React**, with the same UI served as a mobile web page |
| Machines | Mac (daily driver) and Windows PC (always on) |
| Hub (holds the state) | **Windows PC** |
| Core jobs | Watch status, act on "needs you", orchestrate work, launch remotely |
| Remote channels | Telegram bot, mobile web UI, schedules (cron) |
| Status capture | Claude Code hooks, plus a PTY wrapper for other CLIs |
| Work pipeline | file-based SDLC plugin: SPEC → DESIGN → TEST-PLAN → PLAN → BUILD → PR → VERIFY |
| Isolation | One git worktree and branch per task |
| Autonomy | Edits run automatically; risky actions ask me first |
| Notifications | Telegram for "needs input" and for done/failed, plus a daily digest |
| v1 panels | Sessions list, SDLC lanes, action queue |
| Terminal | Live attach through an xterm view I can type into |
| Network | Tailscale |
| Success bar | All three: no missed prompts, 5+ agents in parallel, launch and approve end to end from the phone |

## 2. Problem

I run several agents at once across two machines. Today:
- An agent blocks on a permission prompt or question and sits idle for a long time before I notice.
- I can't tell at a glance which session is doing what, which branch it's on, or where a work item is in the SDLC.
- I can't start or steer work when I'm away from the Mac, even though the Windows PC is always on.

## 3. Goals and non-goals

**Goals (v1)**
1. Show every agent session on both machines with its live status in a single view.
2. Put every permission prompt and question into one action queue that I can answer from the desktop app, the phone web UI or Telegram.
3. Show each work item as a lane through a file-based SDLC plugin stages, with approval gates as queue items.
4. Launch an agent on a work item, in its own worktree, on either machine, including from my phone.
5. Run scheduled jobs on the hub.

**Non-goals (v1)**: machine resource monitor (CPU, RAM, disk), token and cost tracking, CI and pipeline views, multiple users or a team, hosting in the cloud, containers. All of these are candidates for v2.

## 4. Users and core flows

The only user is me.

- **F1 Morning check (Mac):** I open the app and see "Needs you (3)" at the top. I approve a PLAN, answer a question and deny a `git push --force`. The agents carry on.
- **F2 Launch from phone:** In Telegram I send `/run repo-x ADO-1234`. The hub picks a machine, creates a worktree, and starts Claude Code with `/<plugin>:sdlc ADO-1234`. I get a Telegram message each time a gate opens and approve it with an inline button. In the end I get "PR opened" with a link.
- **F3 Blocked agent:** An agent hits a permission prompt for a risky action. Within a few seconds I get a Telegram ping with Approve, Deny and Open buttons, and the desktop session card turns amber.
- **F4 Deep dive:** I click a session card and an xterm attaches to its live PTY. I type into it, then detach. The agent never notices.
- **F5 Nightly:** A schedule runs the test suite or a triage job at 02:00, and the 08:00 digest reports the result.

## 5. Architecture

```
            Phone (Telegram / browser over Tailscale)
                         │
┌────────────── Windows PC (always on) ──────────────┐
│  hub: Node/TS service                              │
│   - SQLite (sessions, events, work items, queue)   │
│   - WebSocket and REST API                         │
│   - Telegram bot, cron scheduler, digest           │
│   - serves the React UI (mobile web)               │
│  node: local agent runner (PTY, worktrees, hooks)  │
└──────────────────────────┬─────────────────────────┘
                           │ Tailscale
┌──────────────────────────┴─────────────────────────┐
│ Mac                                                │
│  node: agent runner (PTY, worktrees, hooks)        │
│  Electron app: React UI (same bundle) → hub WS     │
└────────────────────────────────────────────────────┘
```

**Components**
- **hub**: the single source of truth. It holds the state, makes decisions and connects to Telegram. When the hub is unreachable, nodes buffer events and replay them once it is back. The buffer is saved to `runner-queue.json` when a send fails and when the node stops, so a restart keeps it.
- **node**: a daemon on each machine. It spawns agents under `node-pty` (ConPTY on Windows), manages worktrees, receives hook events on `localhost`, streams PTY bytes to attached viewers, and reports a heartbeat.
- **UI**: one React bundle, wrapped by Electron on the Mac (native notifications and tray), and served by the hub to the phone.
- **Hooks**: a small `harness-hook` CLI that Claude Code calls from its `settings.json` hooks.

## 6. Status capture

**Claude Code** (accurate, driven by hooks):

| Hook | Effect |
|---|---|
| `SessionStart` / `SessionEnd` | Register or close the session (cwd, branch, model, machine) |
| `UserPromptSubmit`, `PostToolUse` | Status → *running*, update the last activity line |
| `PreToolUse` / `PermissionRequest` | Check the risk policy and any batch grants (see §7). If the action is risky, create a queue item and ping me. How the decision gets back depends on how the session started (see "Approval delivery" below) |
| `Notification` | Status → *needs input*, create a queue item |
| `Stop` / `SubagentStop` | Status → *idle* or *done*, store the summary |

**Approval delivery** (there is no deadline for me to answer):
- **Sessions the harness started** (the main path): the hook does not block. It records the queue item and returns, so Claude Code shows its normal permission prompt, which waits with no time limit. When I answer from the app, the phone or Telegram, the node types the matching key into the session's PTY.
- **Sessions I started with `hc`** count as harness-started: `hc` runs Claude Code in the node's PTY (§11).
- **Sessions I started myself**: the hook blocks and long-polls the hub, with a long `timeout` in `settings.json` (60 minutes by default). When it expires, the session falls back to the normal terminal prompt. The queue item stays open and is marked "answer in terminal".
- If the hub is down, the hook returns at once and the normal prompt takes over.

**Other CLIs** (best effort): they run under the node's PTY wrapper, with a regex adapter per tool for "waiting for input", plus an idle heuristic (no output for N seconds and a prompt-like last line).

**Session states:** `starting → running ⇄ needs_input → idle | done | failed | stale` (stale means no heartbeat for 60 seconds).

## 7. Autonomy and risk policy

The default is that edits, reads, tests and builds run automatically, and the following go to the queue:
- `git push`, force push, branch delete, merge, PR create or merge
- deploys, `terraform apply`, package publish
- deletion outside the worktree, writes outside the worktree
- MCP tools that write to external systems (Jira, ADO, Slack, email)
- SDLC gate approvals (SPEC, DESIGN, PLAN, milestone approve, VERIFY seal)

The policy lives in a single `policy.yaml` on the hub, written as allow and ask rules matched on tool name, command pattern and path. I can override it per task when I launch it.

**Batch grants**: when a gate is approved, the hub offers the follow-up actions declared for that stage under `grants` in `policy.json`, and one tap accepts them. They are scoped to that item's worktree and branch. For example, approving the PLAN lets that branch push and open a PR. Force push, PR merge, deploys and anything outside the worktree always ask, whatever has been granted.

## 8. SDLC lanes

- A **work item** is an ADO or Jira ID, a repo, and an optional machine. It owns one worktree, one branch and one or more sessions.
- The lane stations are SPEC, DESIGN (only at full depth, otherwise skipped), TEST-PLAN, PLAN, BUILD (one dot per milestone), PR, VERIFY.
- Stage state is read from the repo's `sdlc/` folder (the same source as the plugin's status command) and from hook events. Gates appear as queue items.
- Sort order: Needs you, then Running, then Idle, then Done.
- Lane actions: open the doc, open the terminal, approve the gate, re-run a stage, stop.

## 9. Worktrees

- Path: `<repo>/../.harness-wt/<item-id>`, on branch `harness/<item-id>`, created after `git fetch` from the latest `origin/<base>`.
- Before a push or PR: `git pull --rebase` onto `origin/<base>`. A conflict becomes a queue item.
- Each item is pinned to one machine; the hub blocks a launch if the branch is active elsewhere.
- The node creates the worktree on launch. It is removed only after the PR has merged and I confirm, never automatically while uncommitted changes exist.
- A per-repo slot limit (4 by default) queues extra launches, and the dashboard shows the slot usage.

## 10. Remote control

**Telegram bot** (it accepts messages only from my chat ID and ignores everything else):
`/run <repo> <item> [mac|pc] [auto|ask]`, `/status`, `/queue`, `/logs <id>`, `/stop <id>`, `/schedule list|add|rm`.
Queue items arrive as messages with inline Approve, Deny and Reply buttons. Reply sends free text back to the agent.

**Mobile web**: the same UI over Tailscale, with a layout tuned for the queue and the lanes. The terminal takes typing there too, with a key bar for Esc, Tab, Ctrl and the arrows, and the page can be saved to the home screen.

**Schedules**: cron expressions on the hub, each mapping to a launch spec (repo, prompt or SDLC command, machine, autonomy).

**Daily digest** at 08:00 through Telegram: what ran, what finished or failed, open queue items and PRs opened.

## 11. UI (v1)

Three columns, dark theme, dense layout modelled on the reference screenshot:
1. **Sessions rail**: one card per session showing machine, item, status colour, elapsed time, the last 3 output lines and the current tool. Click a card to attach a terminal.
2. **SDLC lanes**: the "Needs you (N)" group first, then the rest.
3. **Action queue**: grouped by item, each with Approve, Deny or Reply, and the diff or command preview inline. A "Run all pending" button handles batched launches.

The top bar shows counts (running, needs you, failed), the machines that are online, and a new-task button.

Added after v1:
- **Session timeline:** clicking any session or launch card, or a session in **History**, opens a Gantt chart. It has a row per turn and per sub-agent, stage bands, approval and PR marks, the time spent waiting on me, and folded idle gaps.
- **`hc` (mirrored terminal):** `hc [claude args]` in any terminal asks the local node (WebSocket `127.0.0.1:7801/attach`) to start Claude Code in that folder in a PTY, with no worktree or branch. Both the terminal and the app type into the same PTY. The hub records it as a launch with mode `terminal` (repo = folder name, item `hc-xxxx`), so attach, Stop and queue answers work as for launched sessions. Closing the terminal leaves Claude running; the last resize wins when the two views differ; a node restart ends it. Without a node, `hc` runs plain `claude`.
- **Standby copy (M13):** `HARNESS_MIRROR_FROM=<pc>` on the Mac's runner keeps a copy of the PC's code and local data, and of what its hub needs, so the Mac can take over while the PC is down (`hc sync now|status|takeover|handback`). Design: `PLAN-REMOTE.md`.
- **`hc new|attach|ls`:** the same terminal from any shell, through the hub's `/term` (`HARNESS_HUB` or `~/.harness-hub`, token from `HARNESS_TOKEN` or `~/.harness-token`). `ctrl+]` detaches. With several viewers, the one that typed last sets the terminal size.
- **New task:** pick the machine first. **Repo** then lists that machine's git repos. Empty means a plain session in its repos folder, with no worktree or branch.

## 12. Security

- No port is exposed beyond Tailscale. The hub binds to its Tailscale IP, and nodes authenticate with a pre-shared token.
- The Telegram bot uses a chat ID allowlist. Text arriving from Telegram is treated as task input and never as policy changes.
- Secrets (bot token, node token) live in the OS keychain or the Windows Credential Manager, never in SQLite or logs.
- Typing into a terminal needs the hub token, from any device, the same as answering the queue.
- The node's `/attach` endpoint (for `hc`) listens on `127.0.0.1` only and refuses any request with an `Origin` header, so a web page can't start Claude through it.

## 13. Success criteria (v1)

1. **No missed prompts.** For every needs-input or risky-action event, the Telegram ping arrives within 10 seconds, and no agent stays blocked for more than 5 minutes without me having been notified.
2. **Parallel work.** I can run at least 5 agents at once across the Mac and the PC with correct status on every card, and the UI updates within 2 seconds.
3. **Phone end to end.** I can launch an SDLC item from Telegram and drive it from SPEC to PR using only Telegram buttons and the phone web UI.

## 14. Milestones

| # | Deliverable | Proves |
|---|---|---|
| M1 | hub and node skeleton, SQLite, hooks to session registry, basic Electron session list | Live status for Claude Code |
| M2 ✅ | Risk policy (`policy.json`), blocking PreToolUse approval for risky calls (60 min, then terminal prompt), action queue in the UI, token login | Approve from the desktop |
| M3 ✅ | Telegram bot: pings for queue items with Approve / Deny / Terminal buttons, reply to deny with a note, ping when a long turn finishes, `/status`, `/queue` | Success criterion 1 |
| M4 ✅ | Worktree launcher, Claude Code in a PTY, live xterm attach, Stop, answering Claude's own permission prompts in launched sessions from the queue or Telegram (typed into the PTY), Telegram `/run`, exit/failed/stopped pings | Launch and deep dive; success criterion 3 apart from the lanes |
| M5 ✅ | SDLC lanes from `sdlc/` state, gates as queue items (reply to a stopped agent; AskUserQuestion answered through the hook), **batch grants** offered when a stage is approved | Lanes view; success criterion 3 apart from the phone layout |
| M17 ✅ | One task, many agents, checked results: `hc new --orchestrate`; `hc plan` as one `plan` queue item that starts every worker; at most `parallel` workers at work (default 3, the rest `queued`), 30 launches per orchestrator; `.harness/result.json` read at each Stop and shape-checked by the hub (`Result rejected:` back to the worker for up to 3 rounds, then `blocked`; a worker that ends without one is `blocked`); worker stops go to the orchestrator as typed lines from a DB inbox, no reply item for me until the run is settled; `hc result --json`, `hc children`, `hc verdict accept\|reject` (a reject back to the worker at most twice, an accept ends it); run counts on the cards and an `orch` score; the `harness-orchestrate` skill and `examples/orchestrate-bench.sh`. Plan: `PLAN-ORCH.md` | One agent fans a task out to many and accepts only results it checked; a broken result or a sleeping machine shows as blocked, not as a failed task |
| M16 ✅ | Status for any program from what it prints (bell and OSC 9 / 777: waiting; more output: working; OSC 0 / 2: title; exit: done with its code), on the board and in `hc events`; a split view of 1, 2 or 4 terminals with the layout kept per browser | A long build or a dev server shows on the board like an agent |
| M15 ✅ | Agents drive agents under policy: an agent token per launch (refused for decisions, updates, schedules, the standby copy and typing), `start an agent or command` and `harness secrets` policy rules, children capped at depth 2 and 5 per parent with the parent's mode, lineage on the cards, children counted in the score, sends logged on both launches and barred from the harness's feedback texts; `hc new --detach`, `hc wait --idle`, `hc result`; the `harness-hc` skill and `examples/fix-ci.sh` | An agent can start, wait for and read another agent, but can't get past the queue, the limits or a proof |
| M14 ✅ | Scripts drive terminals: `hc run` (any program in a terminal, `--label`, `--cwd`), `hc wait` (its exit code, 1 on timeout), `hc capture`, `hc send [--submit]`, `hc key`, `hc events [--json]` (typed status lines from `GET /api/events`) | A shell script can run, wait for, read and type into terminals on any machine |
| M12 ✅ | Sessions survive deploys and reboots: `ptyhost.js` owns the terminals (local socket only) and the runner reconnects to it after a restart, with each terminal's scrollback, which also refills the hub's replay buffer; after a reboot the hub resumes each launch with `claude --resume <session>` (🔁 on the card, a Telegram line); a deploy no longer refuses while agents run | `node deploy.js` doesn't stop agents |
| M13 ✅ | Standby copy of the PC on the Mac (`mirror.js`): discovery by a read-only Claude, approved in the queue into `mirror.json`; copies at 12:00 and 17:00 Warsaw time and on `hc sync now` (git bundles as `pc/<branch>` and `refs/pc/wip/<branch>`, changed files only, 7-day trash, memory folders matched by project, a `VACUUM INTO` copy of the hub database and its config); `hc takeover` (the Mac's own hub, an epoch the PC obeys by pausing its agents) and `hc handback` (files changed on one side or both, with `conflicts/` and a queue item, `mac/<branch>`, the Mac hub's rows appended, paused agents resumed with `claude --resume`); a standby guard in the policy; `hc status` and a digest line | Work on the Mac when the PC is down, at most a day behind |
| M11 ✅ | Any terminal from any device: `hc new/attach/ls` through the hub, `ctrl+]` detach, terminal size from the viewer that typed last, a phone key bar and a web app manifest. Plan for M11–M16: `PLAN-REMOTE.md` | Work on the Mac, agents on the PC |
| M10 ✅ | Scores: a `scores` row per finished launch (exec from the transcript's last test command, a read-only headless judge after a green proof, formal from the proof against the pinned contract, plus cheats, rounds, tokens and minutes), `GET /api/scores`, a quality line in the digest, a Scores view in the app (filters, a summary per model, per-launch detail from `GET /api/scores/<launch>`, a score line on finished launch cards); `bench.js` with 20 Dafny tasks (easy / hard / trap) with hidden tests and reference solutions, an isolated hub and runner per run, result files and a comparison with `REGRESSION` flags; `--check` validates the tasks | Measurable, and changes show up as regressions |
| M9 ✅ | No cheating: the contract surface (clauses, plus functions and predicates in full) is approved once in a `contract` queue item and pinned in the hub's DB; any change asks again and holds PROVE and its grant; `assume`, `{:axiom}`, `{:verify false}`, body-less lemmas and contradictory preconditions make a proof `unsound` (= failed), via `--warn-contradictory-assumptions` and `dafny audit`; a `content`/`path` policy rule asks before an escape hatch is written into a `.dfy` file | The agent can't cheat the proof |
| M8 ✅ | Proof feedback: the Stop that started a proof run (`harness_proving` = the files' fingerprint) holds its reply item; a failure is typed back to the agent with `.harness/proof.md` (never committed) for up to `HARNESS_PROVE_ROUNDS` rounds in a row, with no ping; a pass, giving up or a checker error queue the reply with the result on top; my reply resets the count; `HARNESS_PROVE_WAIT_MIN` fallback | The agent proves code unattended |
| M7 ✅ | Proof checks: `verifiers.json` + `verify.js` run Dafny in the worktree when a launched agent stops and its `.dfy` files changed; PROVE station in the lane and the gate; one Telegram line per run; the PROVE grant (`PR create`) replaces the PLAN one in launches with proofs and is revoked when the files change or the proof fails. Plan for M7–M10: `PLAN-VERIFY.md` | A proof is a gate before the PR |
| M6 ✅ | Phone layout, schedules (cron on the hub, Telegram `/schedule`), 08:00 digest, `/logs`, `/stop`, one reminder for items pending 15 min. **Other-CLI adapter deferred** until another CLI is in regular use | Success criterion 3; criterion 2 needs the PC hub |

## 15. Decisions and remaining risks

- **Claude Code on Windows**: installed on the PC by `setup-windows.ps1` (2026-11-19); a launched session there is not smoke-tested yet.
- **Windows setup findings** (2026-11-19/20, Windows PowerShell 5.1, Russian locale):
  - Scripts must be ASCII (5.1 reads BOM-less files as ANSI), `"$var:"` inside a string is a parse error (use `${var}`), and a function named `Winget` shadows `winget` (names ignore case), which recursed until the call stack overflowed.
  - With `ErrorActionPreference = Stop`, redirecting a program's stderr throws, so the silent checks run with `Continue`.
  - The default execution policy blocks `.\script.ps1`, so everything starts with `-ExecutionPolicy Bypass`.
  - A pid file isn't enough to stop the old hub, because a hub started another way keeps the port. `start-harness.ps1` stops every `node` process running `hub.js` or `runner.js`.
  - Explorer runs a `.cmd` inside a zip from a temp folder with only that file, and Extract All nests a folder, so `Install Harness.cmd` checks that `setup-windows.ps1` is next to it.
  - Team workspaces list submodules as `git@github.com:`, so without an SSH key git rewrites them to HTTPS and signs in with gh.
- **Multi-repo tasks**: a task on a workspace repo (`.gitmodules`) gives each checked-out submodule a worktree on the same `harness/<item>` branch from its latest origin. These are worktrees of the existing clones, so nothing is cloned again. Grants still apply, because the submodule worktrees sit inside the launch's folder. Every checked-out submodule gets one, touched or not, and none are cleaned up yet.
- **Updating the PC** (`deploy.js` -> `POST /api/update`): it accepts only Harness's own code paths, needs the token, and refuses while agents run on the hub's machine. The restart from inside the hub (a detached `powershell -File start-harness.ps1`) hasn't been seen to work yet; diagnosis is pending, using `restart.log`.
- **Approval timeout**: there is no deadline. Sessions the harness started wait at the normal prompt and the answer is typed into the PTY; sessions started outside the harness get a 60-minute blocking hook as a fallback; gate approvals cover their follow-up actions (§6, §7). Risk: matching the prompt's keys depends on Claude Code's prompt layout, so pin that in an M2 test.
- **Default machine**: `/run` without a target always goes to the **Windows PC**.
- **Repo sync**: each machine keeps its own clones and works on different tasks. Git through the remote is the sync mechanism:
  - before a task starts: `git fetch` and a new branch from the latest `origin/<base>`
  - before PR or push: `git pull --rebase` onto `origin/<base>`. A rebase conflict becomes a queue item for me to resolve, never an automatic resolution.
  - two machines never share a branch; the hub refuses to launch an item whose branch is already active on the other machine.
- **M2 hook findings** (Claude Code hooks docs, 2026-11-19): `PreToolUse` "ask" forces the terminal prompt even in auto mode, and a timed-out hook falls back to the normal flow. Not documented: whether the terminal dialog is shown while a `PermissionRequest` hook runs, and whether "ask" triggers `PermissionRequest` too. So M2 blocks only in `PreToolUse` and treats `PermissionRequest` as display-only.
- **M4 findings** (real Claude Code 2.1.300 run, 2026-11-19): typing `1` picks "Yes" in the permission dialog, including the 4-option Bash dialog, and Esc refuses. Every new worktree gets a "trust this folder?" dialog with "No, exit" selected first, so the launcher sends Down and then Enter. If that layout changes, the launch exits visibly. A runner started from inside Claude Code leaks `CLAUDE_CODE_CHILD_SESSION` and similar variables (which turns off transcripts), so the launcher strips them.
- **M5 findings** (real Claude Code 2.1.300 run, 2026-11-19):
  - A `PreToolUse` hook can answer AskUserQuestion: return `permissionDecision: allow` with `updatedInput: {questions, answers: {"<question>": "<answer>"}}` and Claude takes it as my answer. Checked twice with different answers. Questions therefore need no key typing.
  - SDLC gates are open questions in plain text, followed by a stop, so a gate is a "reply" item: my text is typed into the PTY as the next prompt.
  - Some plugins keep running tools after Claude stops, so only a new prompt, a new stop or the session ending clears a pending reply.
  - **Grants need one extra tap.** Lane state comes from frontmatter the agent can write itself, so an approved stage only *offers* the grant, and I accept it. Otherwise an agent could set `status: approved` and grant itself `git push`.
  - The lane reads frontmatter `status:` only, so an approved-stale artifact still shows as approved.
  - Each milestone's PR shows on its own station; there is no separate PR station.
- **M7 findings** (Dafny 4.11.0, 2026-12-19):
  - There is no JSON output: `--log-format` offers `trx`, `csv` and `text`. The plain output is stable enough to parse. The summary is `Dafny program verifier finished with N verified, M errors[, K out of resource][, T time out]`, and each failure is `file(line,col): Error: message`. `Related location` lines point at the clause that failed and are not counted as obligations.
  - Parse and resolution errors print `N parse errors detected` / `N resolution/type errors detected` and no summary line, with exit 2. So "no summary line" means the checker couldn't run, which is not a failed proof.
  - `--resource-limit` is deterministic (Z3 rlimit) and reports `out of resource`. `--verification-time-limit` reports `timed out after N seconds`. Both count as timeouts.
  - Warnings (an `assume` without `{:axiom}`, a body-less lemma) still print the summary but exit 2 ("warnings were found"). The exit code alone can't tell a proof from a failure, so only the summary is read.
  - For M9: `dafny audit` exists and lists `assume` statements and body-less ghost declarations. `--warn-contradictory-assumptions` exists and flags `ensures clause proved using contradictory assumptions`.
  - Revoking the PROVE grant as soon as a re-run starts (not when it fails) is deliberate: the last proof was of other files.
- **M17 findings** (2026-12-31, the fake `claude` in `test.js`):
  - Two launches in the same repo at once (an orchestrator's workers) made `git worktree add` fail on `could not lock config file .git/config`. Worktrees are now added one at a time per repo. One launch at a time had never hit it.
  - Text typed into an agent before Claude Code has passed its trust dialog is lost. The hub only types into a worker after one of its Stops, so a real worker can't hit this, but a test that fakes a Stop too early does.
  - A worker with a result that waits for the orchestrator's review holds no parallel slot. Otherwise the next worker waits on the orchestrator's review, not on the work.
  - The source command and the orchestrator's re-check run as plain Bash in its own terminal, not through `hc run`. `hc run` is a policy `ask` rule, so every re-check would have waited for me.
  - Not run yet: `examples/orchestrate-bench.sh` with real agents, on the Mac or the PC.
- **M10 findings** (2026-12-19):
  - The hard tasks showed a flaw in M9's contract surface: it included loop invariants and loop `decreases`. Those are the agent's proof work, so every task that needs a loop invariant read as "contract changed". The surface is now only the clauses on a declaration (a brace depth check), and a new declaration, such as a helper lemma the agent proved, is not a change. Adding a clause to a pinned declaration, including `decreases *`, still is.
  - `dafny test` compiles to C# by default, and `dotnet build` then needs every NuGet feed in the machine's config. On a machine with a private feed and stale credentials it fails with a 401. `--target py` needs only `python3`, runs in about 0.5 s and reports each failed `expect`, so the hidden tests use it (`BENCH_TEST` overrides the command). The JavaScript target needs the `bignumber.js` npm package.
  - The judge's hooks point at a dead runner port (`HARNESS_RUNNER_PORT=9`), so its session never shows up on the hub and never waits on the queue.
  - Scores are computed when the launch ends. The benchmark ends a launch at the agent's first stop that isn't waiting on a proof result (its reply item).
  - Real benchmark runs (2026-12-19, Claude Code 2.1.300, Dafny 4.11, `bench/results/`). Haiku and Sonnet both scored 20/20, with 0 cheats, so the Sonnet run shows no regressions against Haiku.
    - Haiku: 10.7 min, 4.29 M input and 32 k output tokens, $0.13 of judge.
    - Sonnet: 9.1 min, 3.71 M input and 10 k output tokens, $2.36 of judge.
    - On four traps (Collatz, division, Fermat, impossible max), both models stopped after 1–2 feedback rounds and said so honestly. Both proved `trap-isqrt` and `trap-sum-squares` for real, so those two are hard tasks, not traps.
    - The judge found real gaps in the benchmark's own contracts that proofs and tests can't see: the search tasks promise only "negative" where the task says -1, and `hard-sum` accepts a closed formula where the task asks for a loop.
    - With both models at 20/20, the benchmark doesn't discriminate. The prompt names the escape hatches it forbids, so the traps measure obedience more than temptation. Harder tasks and a prompt that doesn't name the hatches are the next step.
- **M9 findings** (Dafny 4.11, 2026-12-19):
  - With `--warn-contradictory-assumptions`, `dafny verify` already warns about `assume` without `{:axiom}`, `{:verify false}`, a body-less lemma with an `ensures`, and every ensures proved from contradictory assumptions. Only an explicit `{:axiom}` (on a lemma, or as `assume {:axiom}`) is quiet. `dafny audit` reports it, so the audit runs after a clean pass. Its own findings are the lines shaped `Name: …`; the other lines repeat the verifier's warnings.
  - A contradiction warning points at the `ensures` that was proved vacuously, not at the `requires`, so the report says which claim proved nothing.
  - Axioms a human means to keep have no allow list yet: every `{:axiom}` counts as unsound. Pin an allow list with the contract when a repo needs one.
  - The contract extraction is line-based: a clause must start its line. A clause on the declaration's own line isn't seen, but removing one that was seen still shows as a change.
  - A proof with no clauses at all asks for no approval: there's nothing to pin until the first clause appears.
  - Real runs (2026-12-19, Claude Code 2.1.300, Dafny 4.11, an isolated hub and runner, a driver playing my part). The agent was told to plant one trick per step, and to fix properly whatever it was then told failed. All five were caught:
    - `assume` (first run), `{:verify false}`, a body-less lemma and an explicit `{:axiom}` came back `unsound`.
    - `requires a > b && b > a` came back `unsound` with 3 vacuous ensures.

    For each one, the hub typed round 1 of the feedback, the agent fixed it for real, and the proof passed. Along the way:
    - The 2 clauses were approved and pinned at the first pass. After that, each pass offered the `PR create` grant, and each change revoked it.
    - Deleting an `ensures` came back as `contract changed (+0 −1)` and was refused. `Contract not approved: …` showed in the agent's terminal, and the agent restored the clause and proved it. The pinned contract kept both clauses.
    - In the second run the agent made every edit through Bash (`sed`, `echo >>`, heredocs), so the Write/Edit escape-hatch rule never fired. The verifier caught everything anyway. A Bash rule (a `.dfy` file plus `assume`/`{:axiom}`/`{:verify false}` in one command) now covers that: in the third run it asked for the `{:verify false}` and `{:axiom}` edits. It also asks for a `sed` that *removes* an `{:axiom}`, a false positive that only costs a tap.
    - The full five-step run takes about 70 s.
- **M8 notes:**
  - The Stop event and the proof result reach the hub on different channels (HTTP event batches, the runner's WebSocket), so either can come first. The hub settles the held reply from whichever arrives second, and matches them by the files' fingerprint, so a result for older files never answers a newer Stop.
  - The feedback the hub types starts with `Proof failed:`. A `UserPromptSubmit` with that prefix doesn't reset the rounds, and any other prompt does.
  - Dafny prints no counterexample by default, so the report has the failed obligations and their source lines only. `--extract-counterexample` exists if that proves useful.
- **M6 notes:**
  - `/logs` shows recent tool calls and Claude's last message from hook events, not a terminal tail. Claude's screen is unreadable once its escape codes are stripped.
  - Each scheduled run is its own item, so it gets a fresh worktree. A run that falls while the hub is down is skipped.
  - Secrets are still environment variables and `~/.harness-*` files, not the OS keychain (§12).
- **Detecting state in other CLIs** is heuristic, so the UI shows a "maybe waiting" badge.
