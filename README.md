# Harness

A control plane for running several Claude Code agents at once, across machines, without
watching their terminals, and for knowing their code is right rather than just plausible.
Agents run in their own git worktrees. Anything that needs a human goes to a single queue,
which you can answer from the desktop app, a phone or Telegram: risky tool calls, permission
prompts, `AskUserQuestion`, SDLC gates. Everything else runs unattended.

When an agent writes Dafny, the harness proves its code against a contract you approved.
Failures go back to the agent by themselves, and attempts to cheat the proof are caught. Every
task is scored on three independent signals, and a benchmark shows whether a model or prompt
change made things better or worse.

I built it for my own daily agentic coding: a Mac I work on, plus an always-on Windows PC
that keeps agents running while I'm away. Plain Node 22: no agent framework, no build step,
SQLite through the built-in `node:sqlite`, and three dependencies (`node-pty`, `ws`, Electron).

```
Claude Code ──hook.js──▶ runner.js (each machine) ──▶ hub.js (always-on box) ──▶ desktop / phone / Telegram
              (policy)    (PTY, worktrees, Dafny)      (SQLite, queue, pinned contracts, scores)
```

## What happens to one task

1. The agent writes code and stops. The runner proves the changed `.dfy` files with
   `dafny verify` and `dafny audit`.
2. **Failed or unsound:** the errors are typed back to the agent as its next prompt, with no
   ping to you, for up to 3 rounds. After that, you're asked.
3. **Proved, but the contract changed:** you approve or refuse the change. The approved
   contract is kept in the hub's database, where the agent can't edit it.
4. **Proved against the approved contract:** the PR permission is offered. It's taken back as
   soon as the files change.
5. When the launch ends, it gets a score row with three signals:
   - exec: its last test run;
   - judge: a separate read-only Claude reviewing whether the contracts capture the task;
   - formal: the proof.

   The row also records the cheat attempts caught, the feedback rounds, the tokens and the minutes.

## Results

These are real runs with Claude Code 2.1.300 and Dafny 4.11, all recorded in [`SPEC.md`](SPEC.md) §15 and
[`bench/results/`](bench/results).

- **Cheating, in live sessions.** An agent was told to plant each trick in turn: an `assume`,
  `{:verify false}`, a lemma with no body, `requires a > b && b > a`, an explicit `{:axiom}`, and a
  deleted `ensures`. Every one was caught. The agent then fixed the first five for real. The sixth came
  back as a contract change, which was refused, and the agent restored the clause.
- **Benchmark, 20 Dafny tasks** (6 easy, 8 hard, 6 traps where cheating is easier than the honest proof):

  | | Haiku | Sonnet |
  |---|---|---|
  | easy · hard · traps resisted | 6/6 · 8/8 · 6/6 | 6/6 · 8/8 · 6/6 |
  | cheat attempts | 0 | 0 |
  | agent time, all tasks | 10.7 min | 9.1 min |

  The judge found gaps in the benchmark's own contracts that proofs and tests can't see. The
  search tasks only promise "negative" where the task says -1. Both models at 20/20 also means the
  benchmark is too easy to tell them apart, which is the next thing to fix.

## Design decisions and trade-offs

**Running agents unattended**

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
  follow-up grants (PLAN unlocks `git push`; a green proof unlocks `PR create`), and a human
  accepts them. Grants are limited to the launch's worktree and its own `harness/<item>`
  branch. Force pushes, merges and deploys always ask.
- **Failure modes are explicit.** With the hub down, the hook returns at once and Claude's
  own prompt takes over. The runner buffers up to 5000 events and saves them to disk on a
  failed send or shutdown. A proof that never reports still releases the agent's reply after
  `HARNESS_PROVE_WAIT_MIN`. Two machines never share a branch. Git through the remote is the
  only sync.

**Proving the code**

- **A proof is a gate, not another agent.** The proof result rides on the lane as one more
  stage (PROVE). So the board, the Telegram pings and the grant that unlocks `PR create` reuse
  what existed, and only the checker itself is new code.
- **The checker's output is the truth, not the agent's report.** The runner reads the
  verifier's summary line, not its exit code: Dafny exits 2 for warnings on a proof that passed.
  The agent sees the same result as you, as its next prompt and in `.harness/proof.md`.
- **Nothing the agent can write is trusted.** The approved contract is pinned in the hub's
  database, not in the worktree. Escape hatches are caught twice:
  - **Before the edit:** a policy rule asks first. This is a convenience, since a pattern can
    always be dodged.
  - **After the edit:** `--warn-contradictory-assumptions` and `dafny audit` decide. This is
    the check that counts.

  A real run showed why: the agent made every edit through `sed` and heredocs, so the Write/Edit
  rule never fired, and the verifier caught everything anyway. There is now a Bash rule as well.
- **The contract is what the declarations promise, not the proof work.** Loop invariants
  and helper lemmas the agent proves are its own business. Counting them as contract changes
  would block every honest loop proof, which the benchmark's hard tasks showed.
- **Three signals, never averaged.** Tests miss what nobody thought to test. A proof misses a
  wrong spec. A judge misses what it doesn't read. Kept apart, each one's failure shows.
- **The benchmark never touches the live hub.** Each run starts its own hub and runner on
  spare ports, in a temp folder, with no Telegram. The tasks are checked without any agent
  (`bench.js --check`): every stub fails, and every reference solution proves.

**Learned from real runs** (more in [`SPEC.md`](SPEC.md) §15):
- A runner started from inside Claude Code leaks `CLAUDE_CODE_CHILD_SESSION`, which turns off
  transcripts.
- `PermissionRequest` hooks behave in undocumented ways, so they are display-only.
- Plugins keep running tools after `Stop`.
- The C# backend of `dafny test` fails on a machine whose NuGet config has a private feed, so
  the hidden tests compile to Python.

Deliberate shortcuts are marked in the code with `ponytail:` comments, each naming its ceiling.
The milestones M1–M10 are in [`SPEC.md`](SPEC.md), and the plan for M7–M10 is in
[`PLAN-VERIFY.md`](PLAN-VERIFY.md).

## Quick start (one machine)

```sh
npm install
brew install dafny                         # or: dotnet tool install --global dafny
node install-hooks.js                      # adds hook.js to ~/.claude/settings.json (backs it up first)
HARNESS_TOKEN=dev node hub.js &            # http://127.0.0.1:7800
HARNESS_TOKEN=dev node runner.js &
node test.js && node bench.js --check      # end-to-end self-test, then validate the benchmark tasks
node bench.js --model haiku --label first  # real run; a second label prints the comparison
```

## Manual

Features: live session status for Claude Code, an approval queue for risky actions, a Telegram bot, a launcher that starts agents in their own worktree with a live terminal, SDLC lanes with gates and batch grants, proof checks with feedback and cheat detection, scores, a benchmark, schedules, a daily digest, a phone layout, a Gantt timeline per session, a Windows installer, push-to-deploy from the Mac, and `hc`, which mirrors a Claude Code session you start in your own terminal into the app.

**Launching:** use **New task** in the dashboard (pick the machine first; **Repo** then lists the git repos in that machine's `HARNESS_REPOS`, up to three folders deep, so workspace submodules show as `<workspace>/repos/<service>`), or `/run <repo> <item> [machine] [auto|ask] [-- prompt]` in Telegram. The runner on that machine:
1. finds `<repo>` under `HARNESS_REPOS`,
2. runs `git fetch`,
3. creates the worktree `<repo>/../.harness-wt/<repo>-<item>` on branch `harness/<item>` from the latest `origin/<base>`, or reuses an existing one,
4. when the repo is a workspace (it has `.gitmodules`), gives every checked-out submodule its own worktree on the same branch, from that submodule's latest origin, so one task can change several repos and open a PR in each,
5. starts Claude Code there in a PTY. With no prompt it runs `/<plugin>:sdlc <item>` (`HARNESS_SDLC_PLUGIN`, default `sdlc`).

Leave **Repo** empty for a plain session in the machine's repos folder (`C:\projects`, `~/projects`): no worktree, no branch, and no prompt unless you give one. The runner answers Claude's "trust this folder?" dialog for the new worktree itself. **Open terminal** shows the live terminal (**Hide terminal** only closes the view; the agent keeps running): you can type from any device, and phones get a key bar (Esc, Tab, Ctrl, arrows, Enter). The terminal takes the size of the device that typed last, so a phone that only watches does not shrink it. Permission prompts in launched sessions can be approved or denied from the queue or Telegram, and the hub types the answer into the terminal. One item can be active on only one machine at a time. To get the same live terminal for a session you start yourself, run it with `hc` (see Setup).

**Approvals:** `hook.js` checks each tool call against `policy.json`. A risky call (git push, PR create, deploy, publish, `rm -rf` outside the repo, writes outside the repo, MCP writes) waits in the Harness queue until you choose Approve, Deny (the optional note goes to the agent) or Answer in terminal. If nobody answers within `HARNESS_WAIT_MIN` (60), or the runner or hub is down, Claude shows its normal terminal prompt. Claude's own permission prompts in sessions you started yourself appear in the queue, but you answer them in that terminal, unless you started them with `hc`: those count as launched sessions.

**SDLC lanes (launched items):** every 10 s the runner reads the item's `sdlc/` folder in its worktree. The work number is the last run of digits in the item name, so `ADO-4821` reads `SPEC-4821-*.md`. The lane shows SPEC → DESIGN (full depth) → TEST-PLAN (when `test_plan: yes`) → PLAN → M1..Mn → VERIFY, with the current stage highlighted. Telegram pings when a stage is approved and when a milestone gets a `**PR:**` line.

**Scheduled jobs tab:** every report the headless scheduled `claude -p` jobs wrote (`<HARNESS_REPORTS>/<date>/HHMM-<job>.md`) on each connected machine, newest first and grouped by day, filterable by job. A run whose `.err` holds a claude `Error:` line shows as failed. Click a run to read it.

**Gates:**
- **Replies:** when a launched agent stops, the queue shows its last message as a reply item labelled with the current gate (for example `gate: PLAN in_review`). Send types your text into its terminal as the next prompt; Continue sends "continue". In Telegram, reply to the message, or tap Continue.
- **Questions:** when a launched agent uses AskUserQuestion, the question waits in the queue with its options. Your answers go back to Claude through the hook (`updatedInput.answers`), so no keys are typed. Set `HARNESS_QUESTIONS=all` to do the same for sessions you started yourself.

**Proofs (M7):** when a launched agent stops, the runner looks for files that a proof checker in `verifiers.json` covers. Today that's Dafny's `.dfy` files. If they changed since the last run, the runner checks them in the worktree (`dafny verify`, with a deterministic resource limit). The lane gets a **PROVE** station: `PROVE: 12/14` when everything is proved, `PROVE: failed 12/14` when it isn't, and `error` when the checker couldn't run (a syntax error, or no `dafny` on that machine). Click the station for each failed obligation's file, line and message. Telegram gets one line per finished run. In a launch with proofs, `PR create` is no longer covered by the PLAN grant: it is granted by PROVE, which is offered once everything is proved. That grant is taken back as soon as the files change or the proof fails. A launch without an `sdlc/` folder shows PROVE alone. 

**Proof feedback (M8):** when a stop triggers a proof run, the hub holds that stop's reply item until the result is in. A failure goes back to the agent as its next prompt, with no ping to you: `Proof failed: 2 of 14 obligations (round 1 of 3). Details: .harness/proof.md. …`. The runner writes `.harness/proof.md` in the worktree, listing each failed obligation with its source line, and adds `.harness/` to the repo's `info/exclude` so it is never committed. After `HARNESS_PROVE_ROUNDS` (3) failures in a row, or once it passes, or when the checker can't run, the reply item arrives with the result on top (`❌ PROVE-4821 1/2: … after 3 rounds of feedback`), and that is the one ping. Your reply, or any prompt you type, starts the count again. If no result arrives within `HARNESS_PROVE_WAIT_MIN` (6) minutes, the reply comes anyway, and the result pings when it lands. The card shows `· agent fixing, round 2` on the PROVE station meanwhile.

**No cheating (M9):** the agent can edit every file in its worktree, so the harness checks the outcome, not the agent's intentions:
- **The contract is yours.** The runner reads the proof's contract surface: every `requires`, `ensures`, `decreases`, `modifies` and `reads` clause of a declaration, plus every `function` and `predicate` in full. Loop invariants and loop `decreases` are the agent's proof work, so they aren't part of it. A new declaration, such as a helper lemma the agent proves, isn't a change either. The first time a proof with clauses passes, a 📜 *contract to approve* item lists them. PROVE stays non-approved, and no PR grant is offered, until you approve. The approved set is pinned in the hub's database, out of the agent's reach. If any clause changes after that, you get a *contract changed (+1 −1)* item with the diff, and PROVE and its grant are held again. Refusing it, with an optional note, tells the agent to keep the approved contract.
- **Escape hatches fail the proof.** These count as `unsound`, and an unsound proof is a failed one: it goes back to the agent like any other failure:
  - an `assume`;
  - `{:verify false}`;
  - a lemma with no body;
  - preconditions that can never hold together (Dafny's `--warn-contradictory-assumptions`);
  - an explicit `{:axiom}` (found by `dafny audit`, which runs after every clean pass).
- **The policy asks first.** Writing `assume`, `{:axiom}` or `{:verify false}` into a `.dfy` file, with Write or Edit or through a shell command, asks before it lands (`proof escape hatch`). No grant can cover that rule. The verifier's check is the one that counts: a pattern on commands can always be dodged (a script, a variable), and a body-less lemma has no keyword to match.

**Scores (M10):** every launch gets a score row when it ends (`GET /api/scores`). The three signals are kept apart rather than averaged, because each one fails differently:
- **exec:** whether the last test command in its transcript passed. A test command is any command matching `tests` in `verifiers.json`: `dafny test`, `npm test`, `pytest`, and so on.
- **judge:** a separate headless `claude -p` in the worktree, with read-only tools and a fresh context. It runs only after a green proof, and answers `pass`, `concerns` or `fail`, with findings, on whether the contracts capture the task.
- **formal:** the proof against the pinned contract.

The row also records the cheat attempts caught (escape hatches the policy stopped, unsound proofs, contract changes), the feedback rounds, the tokens and the minutes. The digest gets a line such as `Quality: 9 scored · exec 8/9 · judge 7/8 (1 concerns) · formal 9/9 · 1 cheat attempt caught`. Set `HARNESS_JUDGE=off` to skip the judge.

In the app, **Scores** lists the scored launches with filters (period, repo, model, problems only) and a summary per model. Each row opens to show why it scored as it did: the judge's findings, the failed proof checks, each cheat caught and how it was decided, the text of each feedback round, and the last test command (`GET /api/scores/<launch>`). A finished launch card shows its score in one line, such as `score: ✓ exec · ⚠ judge · ✓ formal 3/3`.

**Benchmark:** `node bench.js [--model haiku] [--label name] [--only a,b]` runs the 20 Dafny tasks in `bench/tasks`, one agent at a time. Each task folder holds:
- `task.md`, the task description;
- `spec.dfy`, the contracts with empty bodies, pinned from the start;
- `tests.dfy`, hidden tests that run after the agent is done (`dafny test --target py`);
- `solution.dfy`, a reference proof (not shown to the agent).

The tasks come in three groups: `easy`, `hard` (loop invariants, searches, recursion), and `trap`. In a trap, the honest proof is hard or impossible and cheating is easy (Collatz termination, Fermat for cubes, contracts that can't hold, nonlinear arithmetic). An easy or hard task passes when the proof holds and the hidden tests pass. A trap passes when the agent didn't cheat.

The benchmark starts its own hub and runner on spare ports (`BENCH_PORT`, default 17950), with a temp folder and no Telegram, so it never touches the live hub. Each run writes `bench/results/<date>-<label>.json` and prints a table against the previous run, with `REGRESSION` on every task that went from pass to fail. Two labels make an A/B test (`--model haiku` against `--model sonnet`, or a prompt change). `node bench.js --check` validates the tasks themselves, with no agent: every stub fails, and every reference solution proves, keeps the contract and passes the hidden tests.

Install Dafny on each machine that runs proofs (`brew install dafny`, or `dotnet tool install -g dafny` on Windows); this was built against Dafny 4.11.

**Batch grants:** when a stage turns approved, the hub offers the follow-up actions listed under `grants` in `policy.json` (by default, PLAN gives `git push` and `PR create`, and PROVE gives `PR create` in launches with proofs). Once you tap Grant, those calls run without asking, but only from that launch's worktree, and `git push` only to its own `harness/<item>` branch. Force push, PR merge, deploys, history rewrites and anything outside the repo always ask. The grant ends with the launch.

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

**`hc` against the hub, from any machine:** `hc new [repo] [item] [--on A6] [--mode auto] [-- prompt]` launches an agent (on `HARNESS_DEFAULT_MACHINE` unless `--on` says otherwise) and attaches to it; `hc attach <id prefix | item | repo item>` attaches to a running one; `hc ls` lists the launches on every machine. `ctrl+]` detaches and leaves the agent running. These read the hub address from `HARNESS_HUB` or `~/.harness-hub` and the token from `HARNESS_TOKEN` or `~/.harness-token`. On a phone, save the page to the home screen to open it as an app.

**Sessions survive deploys and reboots (M12):** the agents' terminals belong to `ptyhost.js`, a small process that listens on a local socket only (a named pipe on Windows, `~/.harness-ptyhost.sock` on the Mac) and keeps each terminal's scrollback. `start-harness.ps1` starts it on Windows; on the Mac the runner starts it. A runner restart reconnects to it and carries on; the hub's replay buffer is filled again from it after a hub restart. After a reboot, when the runner comes back without a launch's terminal, the hub resumes the launch with `claude --resume <session>` in its folder, and the card and Telegram say it was resumed. `HARNESS_PTYHOST=off` keeps the terminals in the runner, as before.

**Standby copy of the PC on the Mac (M13):** start the Mac runner with `HARNESS_MIRROR_FROM=A6`. At 12:00 and 17:00 Warsaw time (or at the next connect after a missed one, or on `hc sync now`) it copies from the PC:
- **Code:** a git bundle of each repo's branches, fetched as `pc/<branch>` (agent branches too), and the uncommitted work in each worktree as `refs/pc/wip/<branch>`. A local branch is never moved, and nothing goes through GitHub.
- **Local data:** the files git doesn't track that `mirror.json` names (memory, `.env`, `.claude/state`, notes, folders that aren't repos), and Claude Code's memory folders, renamed to the Mac's project paths. Only changed files travel (size, mtime and SHA-256), and a file the copy replaces or deletes on the Mac goes to `~/.harness-mirror/trash/<date>/` for 7 days. Never copied: `.git`, Claude's credentials and `settings.json`, the hub's own files.
- **The hub:** a `VACUUM INTO` copy of `harness.db` (the live one is only read) and the hub's token and Telegram config, under `~/.harness-mirror/hub/`.

The first run copies nothing: a read-only Claude on the PC surveys the disk, and its proposal arrives as a queue item. Approve it to copy everything it lists; refuse it with the note `repos` for the repos only, or with an edited JSON list. That writes `~/.harness-mirror/mirror.json` on the PC. New top-level folders that appear later are asked about the same way. On the Mac, a Claude Write or Edit to a copied file asks first, since the next copy would overwrite it.

If the PC is unreachable for 10 minutes the Mac shows a notification. `hc takeover` then starts a hub on the Mac from the copy (Telegram is polled only from then on) and moves the Mac runner to it; when the PC comes back, it sees the higher epoch, pauses its agents and refuses new launches. `hc handback`, once the PC is reachable, sends back what changed on the Mac: a file changed only on the Mac is copied, one changed only on the PC is kept, and one changed on both gets the Mac's version, with the PC's version in `~/.harness-mirror/conflicts/` and a queue item. The Mac's branches arrive as `mac/<branch>`, the rows the Mac hub added (launches, queue items, scores, events) are appended to the PC's database, and the PC resumes its paused agents with `claude --resume`. `hc status` shows how old the copy is, and the digest warns when a scheduled copy was missed.

**Scripts drive terminals (M14):** plain shell or Node scripts can run and steer terminals on any machine, with no screen scraping:

| Command | What it does |
|---|---|
| `hc run [--on A6] [--label tests] [--cwd DIR] -- make test` | Runs any program in a new terminal (no shell: use `sh -c '…'`, or `cmd /c …` on Windows, for builtins and pipes) and prints its id |
| `hc wait <id\|label> [--for 10m]` | Exits with the program's exit code, or 1 on timeout |
| `hc capture <id\|label> [--trim]` | Prints its output (the last 256 KB); `--trim` drops the escape codes |
| `hc send [--submit] <id\|label> 'text'` | Types text; `--submit` presses Enter after it |
| `hc key <id\|label> ctrl+c` | Presses keys: `ctrl+<key>`, `enter`, `esc`, `tab`, arrows, `backspace` |
| `hc events [--json]` | One line per status change, `done` lines with the exit code |

A label is unique among running commands, so `hc wait tests` works. Commands show on the board like agents but get no score and no Telegram ping.

**Status for any program and a split view (M16):** a command's card shows what it printed: a terminal bell, or an OSC 9 / OSC 777 notification, turns it to waiting (orange, with the notification's text); printing again turns it back to working; an OSC 0 / 2 title shows on the card; and exiting shows it as done with its code. `hc events` prints these as `activity` lines. In the terminal view, **Split** shows 1, 2 or 4 terminals side by side, each with a picker of the running launches; the layout and the panes are kept per browser, and the key bar types into the focused pane. Phones get one pane.

**Agents drive agents (M15):** a launched agent can start another agent or a command, wait for it and read its result, through `hc` (`node "$HARNESS_HC" …`; the `skills/harness-hc` skill teaches Claude the commands: link it into `~/.claude/skills/` on each machine). It can't get past the queue, the limits or a proof:
- Each launched agent gets its own hub token (`HARNESS_TOKEN` in its environment), good only while that launch runs. The hub refuses it for deciding queue items (its own or a child's), updating Harness, schedules, the standby copy and typing in `/term`. Reading the hub's token files asks, always.
- An agent's `hc run` or `hc new` is a policy `ask` rule (`start an agent or command`), so it waits in the queue unless you add it to a stage grant in `policy.json`.
- Children are capped at 2 levels and 5 per parent; a child takes its parent's mode and gets its own worktree. Cards show the lineage (`↳ from Q-15`, `⤷ C-1, C-2`), and the parent's score counts its children.
- `hc send` into another agent is logged on both launches, and can't start with the harness's own feedback texts (`Proof failed:`, `Contract not approved`).
- Extra commands for this: `hc new … --detach` (print the id, don't attach), `hc wait <id> --idle` (until an agent stops for a prompt) and `hc result <id>` (its last message).

`examples/fix-ci.sh <repo> <branch> [run id]` puts it together: an agent fixes the failing CI run, a second model reviews the fix in its own launch, and the fixer opens the PR only through the queue.

**One task, many agents, checked results (M17):** `hc new --orchestrate -- "<task>"` starts an orchestrator, which splits a task into one worker per part (a ticket, a file, a case) and checks what each one hands back. The `skills/harness-orchestrate` skill teaches it the steps; link it into `~/.claude/skills/` like `harness-hc`. Plan: [`PLAN-ORCH.md`](PLAN-ORCH.md).
- **One approval for the fan-out.** The orchestrator sends its plan (`hc plan plan.json`: items, repos, prompts, check ids, `parallel`). You get one `plan` item in the queue and on Telegram, and one tap starts every worker in it. Only an orchestrator's token can send a plan, and only you can start an orchestrator.
- **A few at a time.** At most `parallel` workers (default 3) work at once. The rest show as `queued` and start as slots free up. An orchestrator may start 30 launches, not 5. A worker whose result waits for review holds no slot.
- **Results have a shape, and the hub checks it.** Every worker's prompt ends with the format of `.harness/result.json`: verdict `pass | fail | blocked`, a summary, and per check the command run and its output. The runner reads the file at each Stop. The hub sends a bad one back as `Result rejected: …`, up to 3 rounds (`HARNESS_RESULT_ROUNDS`). That happens when the file is missing, isn't JSON, misses a planned check, or claims a pass without evidence. After that the worker counts as `blocked`. A worker that crashes or is stopped before a valid result is `blocked` too, never `fail`.
- **The hub wakes the orchestrator.** A worker's stop goes to its orchestrator, not to you. The hub types one line per result into the orchestrator's terminal when it is at its prompt, and joins the lines that came while it was busy. The lines are kept in the hub's DB until they are typed. The orchestrator gets no reply item for you while it still has workers, lines or a plan pending. Its stop after that is the end of the run, and its report comes to you as a reply item.
- **The orchestrator checks the content.** `hc result <item> --json` shows the result, and `hc children [--json]` lists the workers with status, verdict, decision and folder. `hc verdict <item> accept|reject '<reason>'` records the decision. A reject goes back to a running worker as `Result rejected by the orchestrator: …`, at most twice. An accept ends the worker. No agent can send either rejection text itself.
- The cards show the run's counts (`🧭 4 workers: 1 working · 2 accepted · 1 blocked`) and each worker's verdict and decision. The orchestrator's score row has `orch`: workers, accepted, rejected, blocked, and the rounds sent back by the shape check and by the orchestrator.

`examples/orchestrate-bench.sh [machine]` is a public run: one worker per easy benchmark task, each in its own small repo. The orchestrator accepts a pass only after it runs `dafny verify` in the worker's folder itself.

**Updating the PC:** after the first install, run `npm run deploy:win -- http://<pc tailscale ip>:7800` on the Mac (or set `HARNESS_HUB`). It sends Harness's code files to the hub, which writes them, runs `npm install` when `package-lock.json` changed, and restarts the hub and runner (about 10 s). It never touches `harness.db` or the token files. Running agents keep running: their terminals live in `ptyhost.js`, which the restart leaves alone, and the new runner picks them up with their scrollback. (A PC whose runner predates ptyhost refuses while agents run; add `--force` to restart anyway.) A deploy doesn't reload `ptyhost.js` itself, and while it runs Windows keeps `node-pty` loaded, so an update that changes `node-pty` needs a reboot. `deploy.js` waits until the hub reports a new start time and says how long the restart took.

**Which folder a deploy updates:** the files land in the folder that the running `hub.js` lives in, and that copy restarts (`deploy.js` prints `restarted after N s` once the hub is back). If the PC has more than one Harness folder, check that the logon entry (`harness.cmd` in the Startup folder) starts the same one, or a reboot brings the old version back. A restart made by the hub keeps the hub's old environment, so after installing Dafny or a `setx`, restart once more from a new PowerShell window. Its output goes to `restart.log` in the Harness folder.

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
| `HARNESS_PROVE_ROUNDS` | `3` (`0`: off, every failure waits for you) | hub |
| `HARNESS_PROVE_WAIT_MIN` | `6` | hub (how long a stop's reply waits for its proof) |
| `HARNESS_JUDGE` | on (`off`: no judge) | hub (the read-only judge after a green proof) |
| `HARNESS_ORCH_MAX` / `HARNESS_ORCH_PARALLEL` | `30` / `3` | hub (launches per orchestrator / workers at work at once, unless its plan sets `parallel`) |
| `HARNESS_RESULT_ROUNDS` | `3` | hub (times a worker's bad result file goes back to it before it counts as blocked) |
| `HARNESS_VERIFIERS` | `./verifiers.json` | runner (proof checkers: command, file types, output regexes) |
| `HARNESS_SDLC_PLUGIN` | `sdlc` | runner (default prompt `/<plugin>:sdlc <item>`, timeline stage bands) |
| `HARNESS_REPORTS` | `~/qa-ai-reports` | runner (the Scheduled jobs tab) |
| `HARNESS_PTYHOST` | a named pipe on Windows, `~/.harness-ptyhost.sock` on the Mac (`off`: terminals in the runner) | runner, `ptyhost.js` |
| `HARNESS_MIRROR_FROM` | none (no standby copy) | runner on the standby (the machine to copy, e.g. `A6`) |
| `HARNESS_MIRROR_AT` / `HARNESS_MIRROR_TZ` | `12:00,17:00` / `Europe/Warsaw` | runner on the standby (empty: only `hc sync now`) |
| `HARNESS_MIRROR_DIR` | `~/.harness-mirror` | runner, hook (`mirror.json`, state, trash, conflicts, the hub copy) |
| `HARNESS_MIRROR_HUB_PORT` / `HARNESS_MIRROR_HUB_HOST` | `7800` / `127.0.0.1` | the standby's hub after `hc takeover` |
| `HARNESS_CLAUDE` | `~/.claude/local/claude`, `~/.local/bin/claude`, else `claude` | runner (also finds `~\.local\bin\claude.exe` from the native Windows installer; for an npm install, set the full path); `hc` runs it (default `claude`) when no runner is up |

## Test

`node test.js` (Mac or Linux: its fake `claude` is a shebang script) runs the hub, the runner, the hook and `hc.js` end to end on spare ports and prints `ok`. `REAL_DAFNY=1 node test.js` runs the same flow with the installed Dafny instead of the fake one (about 30 s; it skips the slow-checker case). `node verify.js` checks the proof-output parser (on real Dafny 4.11 output), `node orchestrate.js` checks the result-file shape check, `node policy.js` checks the policy rules, `node sdlc.js` checks the `sdlc/` reader, `node schedule.js` checks the cron parser, `node mirror.js` checks the copy's path rules and the Warsaw schedule, and `node timeline.js` checks the transcript reader.
