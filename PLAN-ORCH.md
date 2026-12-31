---
type: plan
status: done
created: 2026-12-31
tags: [harness, multi-agent, orchestration, evals]
---

# One task, many agents, checked results: implementation plan (M17)

I give one agent a task such as "test every ticket that is ready for test". It gets the
tickets, starts one agent per ticket in its own worktree and terminal, and stays in charge while
they work. Each result comes back to it as evidence, and it accepts a result only after checking
it. I approve the plan once and read one report at the end.

**Status (2026-12-31): M17 built, `node test.js` passes.** The example hasn't run with real agents
yet. It differs from the plan below in these ways:
- The source command and the orchestrator's re-checks are plain Bash in its own terminal, not
  `hc run`. Every `hc run` is a policy `ask` rule, so each re-check would have waited for me.
- Worktrees are added one at a time per repo: two workers starting together made
  `git worktree add` fail on git's config lock (SPEC.md §15).
- A worker whose result waits for review holds no parallel slot, and an accepted or blocked
  worker is ended, which frees its terminal.
- There's no restart test for the inbox. It's a DB table, so it survives a restart by design.

| Role | What it is | Who checks it |
|---|---|---|
| **Orchestrator** | a normal launch started with `--orchestrate` | me: the plan before it starts, the report at the end |
| **Source** | a command the orchestrator runs with Bash that writes the task list as JSON, e.g. a tracker query | nothing to check: it's deterministic |
| **Worker** | one agent per task, own worktree, own terminal | the hub (the result's shape), then the orchestrator (its content) |

The tracker query, the prompt template and the work's own test steps are not part of this repo.
They live in the repo or config where they're used. Harness provides the mechanics.

## What M15 already gives, and what is missing

| Need | Today (M15) | Gap |
|---|---|---|
| Start a worker | `hc new --detach`, its own worktree, policy on every call | each start is a queue item: 20 tickets means 20 taps |
| How many | `MAX_CHILDREN = 5` launches per parent **ever**, depth 2 | a run of 20 is refused at the 6th; nothing limits how many run **at once** |
| Know a worker finished | `hc wait --idle` blocks one Bash call (max 10 min) | the orchestrator can't wait on 20 workers, and a blocking call isn't "awake" |
| Read the result | `hc result`: the last 1500 characters of the last message | free text; no shape to check |
| A worker stops | a `reply` queue item for **me** | it should go to the orchestrator, not to me |
| The orchestrator stops | a `reply` item for me | while workers run, it's waiting on them, not on me |

## Design choices

1. **The hub wakes the orchestrator, by typing into it.** That's the M8 feedback path
   (`toRunner(.., { t: 'type' })`). When a worker's result is in, the hub types one line into the
   orchestrator: `Worker T-123 finished: fail. Read it with hc result T-123 --json.` If the
   orchestrator is busy, the lines wait in the DB and are typed at its next Stop, several in one
   message. Nothing polls, and the orchestrator's context gets one line per result, not a
   transcript.
2. **The orchestrator's memory is the hub, not its context.** `hc children` lists every worker
   with its status, verdict and the orchestrator's decision. After a compaction or a reboot
   (M12 `--resume`), it reads that instead of remembering.
3. **One approval for the fan-out.** The orchestrator sends the whole plan (`hc plan plan.json`).
   I see one `plan` queue item: the number of workers, each item and its prompt. One tap starts
   them all. A worker the plan didn't list still asks, as today.
4. **The result has a shape, and the hub checks the shape.** A worker ends by writing
   `.harness/result.json`. The hub checks it deterministically before the orchestrator sees it. A
   bad result goes back to the worker (`Result rejected: …`) for up to 3 rounds, the same way a
   failed proof does. The orchestrator checks the **content**: does the evidence prove the claim?
   It re-runs one cheap check itself.
5. **`blocked` is its own verdict.** An expired login, a missing VPN, a machine that slept, or a
   worker that crashed or paused is an infrastructure failure, not a failed task. The hub sets
   `blocked` itself when a worker ends without a result. The report keeps blocked apart from fail,
   and a blocked run is never a regression. (Lesson from the M10 reruns, when a sleeping Mac
   showed up as agent failures.)
6. **Workers draft, they don't publish.** The policy's `external write via MCP` rule already
   asks before any tracker write. Workers put their proposed comment in the result, and the
   report lists every draft. Posting is a separate decision, outside M17.

## The result file

```json
{
  "verdict": "pass | fail | blocked",
  "summary": "one or two sentences",
  "checks": [
    { "id": "AC1", "verdict": "pass", "how": "the command or query that was run", "evidence": "the output that shows it, trimmed" }
  ],
  "blocked": "only for blocked: what stopped it (login, network, environment)",
  "draft": "the comment I would post, if any"
}
```

The plan gives each worker its check ids (`"checks": ["AC1", "AC2"]`, e.g. from the acceptance
criteria). The hub's shape check:
- The file exists and is valid JSON, and `verdict` is one of the three values.
- Every planned check id appears once.
- A `pass`, overall or on one check, has a non-empty `how` and `evidence`.
- `blocked` has a reason.
- The file is at most 64 KB.

It doesn't judge whether the evidence is convincing: that's the orchestrator's job.

## Steps

### Step 1: orchestrator launches and caps (hub.js, hc.js)

- `hc new --orchestrate` (and `orchestrate` in `POST /api/launch`) sets `launches.role = 'orchestrator'`.
- `childOf()` changes:
  - A normal parent keeps 5 launches in total.
  - An orchestrator gets `HARNESS_ORCH_MAX` in total (default 30).
  - At most `HARNESS_ORCH_PARALLEL` (default 3) of its children are `starting`/`running` at once.
  - Depth stays 2, so a worker can still start one reviewer.
- A child over the parallel cap isn't refused. It's stored as `queued` and launched when a slot
  frees, in plan order (`finish()` starts the next one).
- **Done when:** a test orchestrator starts 7 command children with parallel 3. At most 3 run at
  once, all 7 finish, and the 31st start is refused.

### Step 2: the plan item (hub.js, hc.js, ui, telegram.js)

- `hc plan <file>` posts `{ workers: [{ item, repo, prompt, model?, checks? }], parallel? }` to
  `POST /api/launch/<self>/plan`. Only an orchestrator's token may do this.
- A `plan` queue item shows the workers, with each prompt collapsed. It has Approve / Deny on the
  app and in Telegram.
- On allow, the workers are created in order, under the caps from step 1.
- `hc plan` itself doesn't need the `start an agent or command` rule: the plan item is the
  approval. The rule's regex gets `plan` added only if review shows a way around it.
- **Done when:** one tap starts 7 workers, and a worker that isn't in the plan still asks.

### Step 3: results and the shape check (runner.js, launcher.js, hub.js)

- On a worker's Stop, the runner reads `.harness/result.json` if its fingerprint changed (the
  same pattern as `harness_proving`). It sends it on the Stop event as `harness_result`.
- The hub runs `checkResult(result, planned)`, with a `__main__` self-check like `verify.js`:
  - **Valid:** the result is stored on the launch and the worker's turn is done. A worker of an
    orchestrator gets no `reply` item for me.
  - **Invalid:** `Result rejected: <what's missing> (round n of 3)` is typed back to the worker.
    `Result rejected:` joins `RESERVED`, so no agent can fake it.
  - **No result after 3 rounds**, or the worker exited, failed or paused: the result becomes
    `blocked` with the reason.
- `hc result <item> --json` returns the stored result and its shape status. Without `--json` it
  prints what it prints today.
- **Done when:** a fake worker's missing evidence is rejected twice and fixed on round 3. A
  crashed worker shows as blocked.

### Step 4: waking the orchestrator (hub.js)

- An `inbox` table holds `(orchestrator, child, line, delivered)`, so it survives a restart.
- A child result, or a child ending, adds a line.
- The lines are delivered when the orchestrator is idle (at once if it is idle now, otherwise at
  its next Stop). They're typed as one message.
- An orchestrator's Stop while any child is `queued`/`running`, or while its inbox isn't empty,
  queues no `reply` for me. The card says `waiting on 3 workers`.
- Once every child is settled and the inbox is empty, its next Stop is the end of the run. That's
  a `reply` item for me, with the report as the summary.
- **Done when:** the orchestrator gets one typed line per result, batched while it is busy. A
  restart in the middle of a run loses no line.

### Step 5: the orchestrator's decisions (hc.js, hub.js)

- `hc children` prints item, status, verdict, decision and rounds, one line each (`--json` too).
- `hc verdict <item> accept|reject '<reason>'` records the orchestrator's decision on a worker's
  result.
- A reject types `Result rejected by the orchestrator: <reason>` into the worker, if it's still
  running, for up to 2 rounds. After that the result stays rejected.
- The decision and reason show on the worker's card and in its score detail. The run's score row
  adds `accepted`, `rejected`, `blocked`, `shape_rounds` and `review_rounds`. These numbers say
  how often the orchestrator overturned a worker, which is the measure of whether the second
  check earns its cost.
- **Done when:** a reject goes back to the worker, the second result is accepted, and the score
  row counts both.

### Step 6: the skill, an example and a public demo

- `skills/harness-orchestrate/SKILL.md`:
  - Write the source command's output into the worktree.
  - Build one self-contained prompt per task, with the result file format and the check ids.
  - `hc plan`, then end the turn. Don't wait in a loop: the hub wakes you.
  - For each result: read it, re-run one cheap check from `checks[].how` with `hc run`, then
    `hc verdict`.
  - At the end, write the report: a table per task, blocked tasks listed apart, and the drafts.
- `examples/orchestrate-bench.sh` is a public run with no work data. The orchestrator gets the
  six easy benchmark tasks. Each worker proves one. The result's evidence is the proof summary
  line, and the orchestrator re-checks it by running `dafny verify` on the worker's branch.
- **Done when:** that example runs end to end on the Mac and the PC. A worker told to claim a
  pass without proving it is caught: by the proof if it changed a `.dfy` file, or by the
  orchestrator's re-run if it only wrote a result.

### Step 7: tests and docs

- `test.js`: every "Done when" above, with the fake `claude` and command children.
- `SPEC.md` §14 gets an M17 row and §15 the findings.
- The README gets one section and the diagram one box.

## Risks and open points

- **Load per machine.** Every worker is a Claude Code process plus a worktree. A workspace with
  submodules gets a worktree per submodule, and those aren't cleaned up yet (SPEC §15). Parallel
  3 is a guess; measure memory and disk on the PC in step 6.
- **Shared local resources.** Workers that start the same local services (ports, emulators,
  sign-in sessions) collide even in separate worktrees. Parallel 1 for such repos is the safe
  default until a port per worker exists. Set it per plan (`parallel`).
- **The orchestrator's own judgment is an LLM's.** The M10 judge flagged the same gap 4/4 and 0/4
  in different runs. The shape check and the re-run of one real check are what keep this honest.
  The orchestrator's opinion alone is not evidence. A different model for the orchestrator than
  for the workers is a cheap improvement (`--model`).
- **Typing into a busy orchestrator.** Lines are typed only at a Stop, never mid-turn, the same
  rule the M8 feedback follows.
- **Cost.** 20 workers at about one session each. The run's score row has the token totals, so
  the cost of one run is known after the first.
- **Out of scope:** posting drafts, scheduling a run (M6 schedules can start an orchestrator
  later as-is), workers on other CLIs, a run view in the UI beyond the counts on the card.
