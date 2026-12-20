---
type: plan
status: draft
created: 2026-12-20
tags: [harness, remote, failover, orchestration]
---

# Remote work and failover in Harness: implementation plan (M11–M16)

The PC (A6) does the work: agents run there. I work from the Mac, the phone or the iPad, and
the Mac keeps a copy recent enough to carry on if the PC is down. Later milestones let scripts
and agents drive other agents, under the same policy as everything else.

| # | In one line |
|---|---|
| M11 | Any agent's terminal, from any device, as if it were local. |
| M12 | A deploy or a reboot of the PC doesn't kill the agents. |
| M13 | The Mac is never more than a day behind the PC, and can take over, hub included, when the PC is down. |
| M14 | Scripts can start, watch, read and type into any terminal: `hc run / wait / capture / send / events`. |
| M15 | Agents can drive other agents, but only through the queue and within limits. |
| M16 | Status for any program, not only Claude, and a split view of several terminals. |

The model is Superlogical's Rex (a terminal whose sessions live on a server, which agents and
scripts can drive). Harness keeps what Rex doesn't have: the policy, the approval queue, the
proofs and the scores.

## How it fits the existing code

| Need | Existing piece reused |
|---|---|
| Relay a terminal to several viewers | the hub's `/term` WebSocket and the replay buffer (`buffers` in `hub.js`) |
| A terminal in my own shell | `hc.js`, which already attaches to the local runner's terminal in raw mode |
| Type into an agent | the `type` message the runner writes into the terminal |
| Know who is working, waiting or done | session status from the hooks, plus the queue |
| Run something every day or every hour | `schedules` and `runSchedule()` in `hub.js` |
| Tell me | Telegram `tg.notify()` and `tg.queued()`, plus the digest |
| Stop an agent from editing a file | `policy.js` `ask` rules checked by `hook.js` on `PreToolUse` |
| Move code between machines | git, which is already on both machines |

`hc [claude args]` keeps its meaning. The new subcommands (`attach`, `ls`, `new`, `run`, `wait`,
`capture`, `send`, `key`, `events`, `sync`, `status`, `takeover`, `handback`) are reserved
words. Anything else still goes to `claude`.

---

## M11: any terminal, from any device

**Done when:** from the Mac's own terminal I can start an agent on A6 and type into it as if it
were local, and on the phone I can answer it with Esc, Ctrl and the arrows.

### Changes

- `hc new <repo> <item> [--on A6] [--mode auto] -- "<prompt>"` calls `POST /api/launch` on the
  hub and attaches.
- `hc attach <id|item>` opens the hub's `/term` in raw mode and sends resize events.
  `ctrl+]` detaches and leaves the agent running.
- `hc ls` lists the launches on every machine with their status (`GET /api/snapshot`).
- These read the hub address and token from `~/.harness-hub` and `~/.harness-token`, or from
  `HARNESS_HUB` and `HARNESS_TOKEN`.
- When several devices are attached, the one that typed last sets the terminal size. The hub
  forwards that device's last `resize`.
- Phone layout: a key bar above the terminal (Esc, Tab, Ctrl, ↑ ↓ ← →, Enter), and a web app
  manifest so the page can be saved to the home screen.
- New launches go to `HARNESS_DEFAULT_MACHINE` (A6) unless `--on` says otherwise.

### Tests

- `hc attach` against the fake claude: typed text arrives, output comes back, `ctrl+]` leaves
  the launch running.
- Two viewers: the size follows the viewer that typed last.

---

## M12: sessions survive deploys and reboots

**Done when:** `node deploy.js` doesn't stop running agents, and after a reboot each agent
resumes in its worktree on its own.

### Today

- The terminals belong to the runner process (`pty.spawn` in `launcher.js`). A runner restart
  ends every launch with "runner restarted".
- The hub's replay buffer is in memory, so it's lost on a hub restart.
- `deploy.js --force` stops the agents.

### Changes

1. **`ptyhost.js` (new):** a small process that owns the terminals. It holds the scrollback,
   listens on a local socket only (a named pipe on Windows, a Unix socket on the Mac), and is
   never restarted by a deploy. The runner connects to it, gets the list of live terminals and
   the buffer of each, and carries on.
2. **Resume after a reboot:** each launch stores its resume command in `launches.resume`,
   `claude --resume <session_id>` in its worktree. When the runner starts, it relaunches the
   launches that were running when the machine went down. The card and Telegram say "resumed
   after reboot".
3. **The hub's buffer** is filled again from `ptyhost` when the runner reconnects.

### Step 0: spike (half a day, before writing code)

On Windows, check that a ConPTY terminal (what `node-pty` uses on Windows) started by
`ptyhost` keeps running when the runner exits, and that a new runner can reconnect to it.
Do the same on macOS. If ConPTY can't be kept alive that way on Windows, M12 shrinks to the
resume after reboot only.

### Tests

- Kill the runner while the fake claude runs: the launch stays running, and output typed
  before and after comes through.
- A reboot: stop `ptyhost` and the runner, start them again. The launch is relaunched with
  `--resume` and the same session id.

---

## M13: the Mac as a standby copy of the PC

**Done when:** the Mac's copy of code and local data is at most a day old (copies at 12:00 and
17:00 Warsaw time), `hc takeover` lets me carry on on the Mac, with its own hub, while the PC is
down, and `hc handback` brings the changes back without losing any.

This is a **standby copy**, not a two-way sync. The PC writes; the Mac keeps a copy. Only one
machine is primary at a time, so there's nothing to merge while both are up. There's no git
history of local files.

### Who writes: one primary machine at a time

```
 Normal                         PC down                       PC back
 ┌──────────┐ 12:00, 17:00  ┌─────┐   ┌──────────┐            ┌──────────┐ copy back ┌─────┐
 │ A6       │ ────────────► │ Mac │   │ A6  ✗    │ ┌─────┐    │ A6       │ ◄──────── │ Mac │
 │ PRIMARY  │               │STAND│   └──────────┘ │ Mac │    │ paused   │  changed  │PRIM.│
 │ epoch 1  │               │ BY  │  hc takeover → │PRIM.│    │ epoch 1  │  files    │ep. 2│
 └──────────┘               └─────┘                │ep. 2│    └──────────┘           └─────┘
                                                   └─────┘     then hc handback → A6 primary, epoch 3
```

- The state is a small file, `~/.harness-mirror/state.json`, on each machine:
  `{ primary, epoch, lastCopy, takeoverManifest }`. The epoch goes up by one at every switch.
- **Taking over is manual.** If the Mac can't reach the hub for 10 minutes, it shows a macOS
  notification: "PC unreachable since 10:02, copy is 47 min old. Run `hc takeover` to work here."
  It never takes over by itself, because the PC might only have lost its network while its
  agents keep running.
- **The epoch prevents conflicting writes.** When the PC comes back and sees that the Mac holds
  a higher epoch, it pauses its agents (stops them without killing them), stops copying, and
  refuses new launches until handback.
- **Guard while both are up:** on the standby machine, a policy rule asks before any Claude
  Write or Edit to a copied path: "A6 is primary; the next copy overwrites this file." Edits I
  make myself in an editor aren't caught, but the copy keeps the version it replaced (see the
  trash folder below).

### Code: git bundles

- At each copy the PC sends the Mac a `git bundle` of each repo's branches over the hub, only
  what changed since the last bundle. Branches arrive as `pc/<branch>`, including the agent branches
  `harness/<item>`. A local branch is never moved.
- Uncommitted work in the agent worktrees comes along as a snapshot: `git stash create`, stored
  as `refs/pc/wip/<branch>`. After a takeover I can carry on with any agent's work where the
  last copy left it.
- Nothing goes through GitHub.

### Local data: a plain copy, PC → Mac

1. **List what changed.** The PC runner lists every file in scope with its size, modification
   time and SHA-256. The Mac compares that list with its own and requests only the files that
   differ, through the hub over Tailscale.
2. **Write safely.** Each file is written to a temporary name and then renamed. A file that
   changed in the last 30 seconds waits for the next run.
3. **Keep a short safety net.** A file the copy replaces or deletes on the Mac moves to
   `~/.harness-mirror/trash/<date>/` and is kept for 7 days. After that it's gone, so there's no
   long-lived archive of files or secrets.
4. **Match the memory folders.** Claude Code names each project's memory folder after the
   project's full path, which differs between the machines. The copy matches them by project,
   computing the name the way Claude Code does and checking it against the folders that exist.

What's copied is set on the PC in `mirror.json`.

**Discovery on the first run.** There's no hand-written list to start from. The first `mirror`
run starts a read-only Claude launch on the PC (`Read`, `Grep`, `Glob` and listing commands only)
that surveys the disk and proposes the list:
- the repos under the repos folder, with their size
- per repo, the files git ignores or doesn't track that look like state rather than build
  output: memory folders, `.env` files, `.claude/state`, local SQLite files, notes
- folders that aren't repos but hold work, such as a wiki
- what to exclude: build output, caches, and anything over `maxFileMB`
- the Claude Code memory folders, matched to projects

The proposal arrives as a queue item with options: copy everything it found, only the repos, or
an edited list. Approving it writes `mirror.json`; nothing is copied before that. Later runs
report new top-level folders as a queue item, and copy them only once approved.

A first proposal might look like this:

```json
{
  "roots": {
    "projects": { "pc": "C:\\Users\\<you>\\projects", "mac": "~/projects" },
    "claude": { "pc": "C:\\Users\\<you>\\.claude", "mac": "~/.claude" }
  },
  "include": [
    "projects:**  (files git ignores or doesn't track, and folders that aren't repos)",
    "claude:projects/*/memory/**", "claude:CLAUDE.md", "claude:skills/**", "claude:agents/**", "claude:commands/**"
  ],
  "exclude": ["node_modules/", "bin/", "obj/", "dist/", ".venv/", ".harness-wt/", "*.log"],
  "maxFileMB": 50
}
```

The `include` entries are written out as text to show the intent; the real format is settled
in the spike.

These are never copied, whatever `mirror.json` says:
- `.git` folders, which travel as bundles
- Claude Code's credentials, and its `settings.json`, since it holds paths specific to each machine
- the hub's files, except through the hub section below

### A hub on the Mac while the PC is down

Each copy also brings what the Mac needs to run its own hub:
- **The database:** `VACUUM INTO` makes a consistent copy of the live `harness.db` into a
  separate file, which the copy sends. The live database is never touched. The Mac hub keeps the
  queue, schedules, pinned contracts and scores.
- **The hub's config:** `~/.harness-token` and `~/.harness-telegram` are read on the PC, never
  changed there, and stored on the Mac under `~/.harness-mirror/hub/`.
- The code, `policy.json` and `verifiers.json` are already in the repo.

`hc takeover` starts the Mac hub from that copy and points the Mac runner at it. The Mac hub
polls Telegram only after takeover: two hubs reading the same bot would steal each other's
updates.

On handback, the rows the Mac hub created during the outage (launches, queue items, scores,
schedule runs) are appended to the PC's database with new ids. The PC's own rows from before
the outage are kept. Then the Mac hub stops.

### Differences between Mac and Windows

| Issue | What the copy does |
|---|---|
| File names Windows can't hold (`:`, `?`, and similar) | Skipped and reported; this only matters for the copy back |
| Paths longer than Windows' limit | Needs long paths turned on in Windows; checked once at setup |
| Symlinks | Copied as links to the Mac; reported on the copy back |
| Line endings | Files are copied byte for byte |
| Renames that only change letter case | Applied as a rename |

### Handback after an outage

Once the PC is back, `hc handback` copies the Mac's changes since the takeover to the PC. A
change is found by comparing with the file list saved at takeover (`takeoverManifest`), so no
history is needed.

| What changed after the last copy | Result on the PC |
|---|---|
| Only the Mac changed the file | The Mac's version is copied |
| Only the PC changed it, in the minutes before it went down | The PC's version is kept |
| Both changed it | The Mac's version is used. The PC's version goes to `~/.harness-mirror/conflicts/`, and a queue item asks me to compare |

Code goes back the same way: bundles of the Mac's branches arrive on the PC as `mac/<branch>`.
Then the PC becomes primary at the next epoch, resumes its paused agents, and the scheduled
copies run PC → Mac again.

### When it runs

- At **12:00 and 17:00 Warsaw time** (`Europe/Warsaw`, whatever the machines' own time zones).
  Each run only sends what changed, so it's cheap. The longest gap is overnight, from 17:00 to
  12:00, so the copy is never more than a day old.
- `hc sync now` runs it at once: before leaving with the Mac, for example.
- A new schedule kind, `mirror`, sits next to the agent schedules. It doesn't start an agent,
  except for the discovery launch on the first run.
- If the Mac is off or asleep at a scheduled time, the copy runs when it next connects.
- `hc status` on the Mac shows how old the copy is: "copy 3 h old · 3 repos · 1,204 files".
  The digest warns if a scheduled copy was missed, and conflicts go to Telegram.

### Tests

Two fake machines with their own folders, on one host:
- Discovery: the first run starts the read-only launch, its proposal is a queue item, and
  nothing is copied before it's approved.
- A scheduled copy: changed files arrive, unchanged ones aren't sent, a replaced file lands in
  the trash folder, an excluded path never arrives.
- Code: an agent branch and its uncommitted work arrive as `pc/…` and `refs/pc/wip/…`.
- A takeover: the Mac gets epoch 2 and starts its hub from the copied database, with the
  launches and schedules it had. The PC comes back, sees the higher epoch and pauses its
  launches.
- On handback, a launch created on the Mac hub appears in the PC's database.
- A handback with one file changed only on the Mac, one only on the PC, and one on both: the
  file changed on both ends up in `conflicts/` with a queue item.
- The standby guard: a Write to a copied path on the standby machine is asked.

---

## M14: scripts drive terminals

**Done when:** a shell script can start a command on A6, wait for it, read its output and type
into another terminal, with no screen scraping.

| Command | What it does | Built on |
|---|---|---|
| `hc run [--on A6] [--label tests] [--cwd DIR] -- make test` | Any command in a new terminal, not only Claude | the launch path in the runner, with the command in place of `claude` |
| `hc wait <id\|label> [--for 10m]` | Exits with the command's exit code, or 1 on timeout | the launch `finish()` event |
| `hc capture <id> [--trim]` | Prints the screen and the scrollback | the hub's replay buffer |
| `hc send [--submit] <id> 'text'` | Types text, and with `--submit` presses Enter | the `type` message |
| `hc key <id> ctrl+c` | Presses a key | the `type` message with the key's escape sequence |
| `hc events [--json]` | One JSON line per status change | a typed version of the hub's `/stream` |

- Labels are unique among running launches, so `hc wait tests` works.
- Scripts are plain shell or Node. There's no scripting language of its own.

### Tests

- `hc run -- sh -c 'exit 3'` followed by `hc wait` exits with 3.
- `hc capture` returns what the command printed, `hc send --submit` reaches the fake claude,
  and `hc events --json` prints a `done` line.

---

## M15: agents drive agents, under policy

**Done when:** an agent can start another agent, wait for it and read its result, but can't get
past the queue, the limits or a proof.

### Changes

- A skill teaches Claude the `hc` commands from M14, with examples: start a sub-agent on A6 and
  wait for it, run the tests in a separate terminal and read the failures, send a fix request to
  the agent that broke CI.
- **Guardrails:**
  - An agent's `hc run` or `hc new` is a policy `ask` rule. It goes through the queue, unless a
    stage grant covers it.
  - Child launches are capped in depth (2) and count (5 per parent). Each child inherits its
    parent's mode and policy, and has its own worktree.
  - The lane shows the lineage: parent → children.
  - An agent can never decide a queue item, its own or a child's. The hub refuses decisions that
    come from an agent's token.
  - `hc send` to another agent's terminal is logged on both launches. It can't start with the
    texts the harness uses for its own feedback (`Proof failed:`, `Contract not approved:`), so
    an agent can't forge them.
  - Every child launch gets its own scores row, and the parent's row counts its children.
- **Example to ship:** `fix-ci`. A push fails CI, a Claude launch fixes it, a second model
  reviews the fix in its own launch, and a PR is opened only through the existing PR grant.

### Tests

- A child launch from an agent is queued. After approval it runs with the parent's mode, and the
  lane shows the lineage.
- A third level of children, or a sixth child, is refused with a reason.
- A decision sent with an agent's token is refused.
- `hc send` with `Proof failed:` at the start is refused.

---

## M16: status for any program, and a split view (optional)

- Status from what programs already print: the terminal bell, the OSC 9 and OSC 777
  notification codes some programs send, the terminal title, and the program exiting. These map
  to working, waiting and done, so a long build or a dev server shows on the board like an agent.
- Split view in the UI: two or four terminals side by side, using the existing terminal
  component, with the layout saved per browser.

### Tests

- A command that prints a bell shows as waiting. One that exits shows as done with its code.

---

## Order of work and size

| # | Files | Size |
|---|---|---|
| M11 | `hc.js`, `ui/index.html`, a little of `hub.js` | 1 day |
| M13 | `mirror.js` (new), `runner.js`, `hub.js` (schedule kind `mirror`, database merge on handback), `hc.js`, `policy.json` | 4 days |
| M12 | `ptyhost.js` (new), `launcher.js`, `runner.js`, `hub.js` | 2–3 days, after the spike |
| M14 | `hc.js`, `hub.js`, `launcher.js` (any command) | 1–2 days |
| M15 | `policy.json`, `hub.js`, a skill file, `launcher.js` (lineage) | 2 days |
| M16 | `launcher.js`, `ui/index.html` | 1 day |

M13 comes before M12. The standby copy is what protects the work when the PC is down; M12 makes
day-to-day use smoother.

## Risks

- **Keeping terminals alive on Windows (M12).** If ConPTY terminals can't outlive the runner,
  M12 shrinks to the resume after reboot. The spike decides this first.
- **Split brain (M13).** Two machines acting as primary would mean conflicting edits. Takeover is
  manual, and the epoch makes the old primary pause when it comes back. Edits made outside Claude
  on the standby machine aren't guarded, but the copy keeps them in the trash folder for 7 days.
- **Memory folder names (M13).** Claude Code's naming of project folders is not documented. The
  copy checks the computed name against the folders that exist, and reports projects it can't
  match instead of guessing.
- **Secrets in transit (M13).** `.env` files, the hub token and the Telegram config travel through
  the hub over Tailscale. They're already on both disks, or needed there for the Mac hub; the copy
  adds no archive of them beyond the 7-day trash folder.
- **Merging the two databases on handback (M13).** Appending the Mac hub's rows needs new ids and
  care with rows that point at each other (a queue item's launch). It's tested with a real outage
  in the fake setup before anything else in handback.
- **Agents with power over other agents (M15).** This is the largest new surface. Every action
  goes through the queue by default, and the limits are enforced by the hub, not by the skill's
  instructions.

## Decisions

1. Which folders: the first run's discovery proposes them, and I approve the list.
2. When: at 12:00 and 17:00 Warsaw time, plus `hc sync now` on demand.
3. The Mac hub: each copy brings what it needs (database, token, Telegram config), so the Mac
   can run its own hub while the PC is down.
