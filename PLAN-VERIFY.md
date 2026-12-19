---
type: plan
status: draft
created: 2026-12-19
tags: [harness, formal-verification, dafny, evals]
---

# Formal verification in Harness: implementation plan (M7–M10)

This plan adds a proof checker to the loop. Dafny is the first verifier. Others, such as Rattle
or Lean, are added later through config.

| # | In one line |
|---|---|
| M7 | The harness checks proofs and shows the result. |
| M8 | The agent fixes its own failed proofs, for up to 3 rounds. |
| M9 | The agent can't cheat: no weakened contracts, no skipped proofs, no impossible preconditions. |
| M10 | Every launch is scored three ways, and a benchmark catches regressions. |

## How it fits the existing code

Nothing here needs a new process or a new channel. Each piece reuses one that already exists:

| Need | Existing piece reused |
|---|---|
| Know when the agent finished a turn | the `Stop` hook. `runner.js` already calls `launcher.refreshLanes()` on it |
| Know the worktree and item | `launcher.js` `work` map (launch id → `{ cwd, item }`) |
| Send the result to the hub | the lane report: the runner already pushes `sdlc.lane()` over WS on change |
| Show it on the board | the lane stations in `ui/index.html` |
| Unlock `PR create` only after a proof | `policy.json` `grants` plus `onLane()` in `hub.js`, which already offers a grant when `lane.stages[K].status` turns `approved` |
| Feed errors back to the agent | the `type` message the runner writes into the PTY, already used for replies |
| Escalate to a human | `reply` queue items and Telegram `tg.queued()` |
| Block an edit | `policy.js` `ask` rules checked by `hook.js` on `PreToolUse` |

The main design choice is to report the proof result as a pseudo-stage `PROVE` inside the
lane: `lane.stages.PROVE = { status }`. Then `onLane()` offers the `PROVE` grant without any new
code, the UI draws one more station, and `sdlc.gate()` learns one more step.

---

## M7: the harness checks proofs

**Done when:** a launched agent edits a `.dfy` file and stops. Within about 30 s plus the
verifier's run time, the card shows `PROVE 12/14 proved, 1 failed, 1 timeout` and Telegram
pings with the result. Clicking the station shows each failed obligation with file and line.

**Status (2026-12-19): M7–M10 done.** M10 differs from the plan in these ways:
- `bench.js` always starts its own hub and runner, so it needs no `--dry-run`. The tests point it at the fake `claude` and fake `dafny`.
- The hidden tests run with `--target py` (SPEC.md §15).
- The judge runs when the launch ends, not on every green proof, so it runs once per launch.
- The digest line counts the last 24 h.
- Building the hard tasks also fixed the contract surface, which now leaves out loop invariants and new helper lemmas (SPEC.md §15).

**M9:** differs from the plan in two ways:
- `--warn-contradictory-assumptions` exists, so the lemma fallback for vacuity isn't needed.
- There is no allow list for intended axioms yet, so every `{:axiom}` counts as unsound (SPEC.md §15).

**M8:** as planned, except that the report has no
counterexamples (Dafny prints none by default) and the hub matches the held Stop to its result by
fingerprint (SPEC.md §15).

**M7:** The spike findings are in SPEC.md §15. Differences from the plan below:
- `harness_proving` on the Stop event moves to M8, the only consumer.
- No timeline mark per run yet: the timeline reads transcripts, and proof runs aren't in them.
- The PLAN grant keeps `PR create` for launches without proofs. With proofs, only the PROVE grant
  covers it, so repos that don't use Dafny behave as before.
- The grant is revoked as soon as a re-run starts, not only when it fails.

### Step 0: spike (half a day, before writing code)

Install Dafny (`brew install dafny`, or `dotnet tool install -g dafny` on the PC). Then confirm
these on a real file, because the plan depends on them and I have not checked them:

1. The text output format: the summary line `Dafny program verifier finished with N verified, M errors`
   and the error lines `file.dfy(L,C): Error: …`. Check whether `--log-format json` exists and is
   easier to parse.
2. `--resource-limit` (deterministic) versus `--verification-time-limit` (wall clock). Use the
   resource limit if it exists, because Z3 timeouts by wall clock vary between runs.
3. How a single obligation's timeout appears in the output, as opposed to a failure.
4. For M9: whether `dafny audit` exists (it should list `assume`, `{:axiom}`, `{:verify false}`
   and body-less lemmas) and whether `--warn-contradictory-assumptions` exists.

Write the findings into SPEC.md §15, the same way the M4 and M5 findings are recorded there.

### Step 1: `verifiers.json` (new, next to `policy.json`)

```json
{
  "verifiers": [{
    "name": "dafny",
    "files": [".dfy"],
    "command": ["dafny", "verify", "--resource-limit", "2000000", "{files}"],
    "summary": "finished with (\\d+) verified, (\\d+) errors?",
    "error": "^(.+?)\\((\\d+),(\\d+)\\): Error: (.+)$",
    "timeout": "timed out|out of resource",
    "maxMs": 300000
  }]
}
```

The exact regexes come from step 0. A new verifier is a new entry here, not new code.
`HARNESS_VERIFIERS` points at another file, mirroring `HARNESS_POLICY`.

### Step 2: `verify.js` (new, about 120 lines)

- `files(cwd, verifier)`: walks the worktree and returns the matching files. It skips
  `node_modules`, `.git` and `.harness-wt`, the same way `listRepos()` walks.
- `fingerprint(files)`: a sha256 over the sorted paths and contents. If the fingerprint matches
  the last run, the verifier doesn't run again.
- `run(cwd, verifier)`: `execFile` with `maxMs` in the worktree. It returns
  `{ status: 'passed'|'failed'|'error', proved, failed, timeout, obligations: [{ file, line, message }], ms, fingerprint }`.
  - A non-zero exit with no summary line means `error` (for example, a syntax error or a missing
    `dafny`). It is not `failed`.
  - A timeout counts on its own, separately from failures.
- A `__main__` self-check, the same as in `sdlc.js` and `policy.js`. It parses a fixture of real
  Dafny output from step 0: one pass, one failure, one timeout and one syntax error.

### Step 3: run it from the launcher

- `launcher.js` exports `verify(launchId)`, and `runner.js` calls it in the `/hook` handler on
  `Stop`, next to `refreshLanes()`. The event already carries `harness_launch`.
- If the fingerprint changed:
  1. The runner sets `event.harness_proving = true` on the Stop event before queuing it, so the
     hub knows a result is coming (see M8).
  2. It sets `work.proof = { status: 'running' }` and runs `verify.run`.
  3. It stores the result in `work.proof`.
  4. It calls `reportLanes()`.
- Runs on the same launch are serialized: one at a time, and a newer Stop while a run is going
  marks it stale and re-runs.
- `reportLanes()` merges `work.proof` into the lane as `lane.stages.PROVE = { status: passed ? 'approved' : st }`
  plus `lane.proof` with the details.

### Step 4: the hub, the gate and the UI

- `sdlc.gate()`: after PLAN, if `l.proof` exists and isn't passing, return `PROVE failed (2/14)` or
  `PROVE running`.
- `onLane()`: nothing new is needed for the grant. Set `policy.json` to
  `"grants": { "PLAN": ["git push"], "PROVE": ["PR create"] }`, so a PR opens without asking only
  once the proof is green and you have accepted the grant.
- Revoke the grant when PROVE goes back from `approved` to anything else. Today, grants are only
  ever added. Without the revoke, an agent that broke the proof after the grant could still open
  a PR.
- Telegram: one line per result change, such as `✅ PROVE-4821 14/14` or `❌ PROVE-4821 12/14: ensures at Sort.dfy:18`.
- UI: a PROVE station that lists the obligations when clicked. Timeline: a mark for each run, from
  the lane history.

### Tests

- `verify.js` self-check, as in step 2.
- In `test.js`, a fake `dafny`: a shebang script like the fake `claude` that prints a canned output
  chosen by a marker in the file. End to end: a launched session writes `a.dfy` and stops. The lane
  shows `PROVE failed`, and the gate text is `PROVE failed (1/2)`. The file is fixed and the session
  stops again: `PROVE approved`, and a grant item is offered. The file breaks again: the grant is
  revoked.

---

## M8: the agent fixes its own proofs

**Done when:** a launched agent writes a method whose proof fails. Without anyone touching it,
the agent gets the errors, fixes the code and ends green. If it still fails after 3 rounds,
you get one Telegram ping with the last errors and the agent waits.

### Flow

```
Stop (harness_proving) ─▶ hub holds the reply item and doesn't ping yet
proof result ─┬─ passed ─────────────────▶ reply item "PROVE passed", rounds = 0
              ├─ failed, rounds < MAX ───▶ type feedback into the PTY, rounds++
              ├─ failed, rounds = MAX ───▶ reply item "PROVE failed after 3 rounds" + ping
              └─ error (syntax, no dafny) ▶ reply item at once (not a proof problem)
```

### Changes

- `hub.js` `ingest()`: on a `Stop` with `harness_proving`, don't create the reply item yet. Store
  `launches.proof_wait = ts` (a new column, added with the same `ALTER TABLE` migration list
  as `lane` and `grants`).
- `hub.js` `onLane()`: when `lane.proof` arrives with a new fingerprint and `proof_wait` is set,
  take the branch shown in the flow above. Add a `proof_rounds` column.
- If no proof result arrives within `maxMs` plus 60 s, create the reply item anyway. A hung
  verifier must never leave the agent silent.
- The feedback is one line, because `type` flattens newlines:
  `Proof failed: 2 of 14 obligations. Details: .harness/proof.md. Fix the code or the proof; do not change requires/ensures.`
  The runner writes the full report to `.harness/proof.md` in the worktree. That covers every
  obligation with its message and source line, plus the counterexample if Dafny gives one. The
  runner adds `.harness/` to the repo's `info/exclude` (`git rev-parse --git-path info/exclude`),
  so the report is never committed.
- Any human reply or new prompt (`UserPromptSubmit`) resets `proof_rounds` to 0.
- `HARNESS_PROVE_ROUNDS`, default 3. Add it to the README env table.

### Tests

The fake `dafny` fails twice and then passes, and the fake `claude` stops after each prompt.
Check that:
- two feedback prompts are typed into the PTY;
- no Telegram ping is sent before the pass;
- the run ends with `PROVE approved` and `rounds` back at 0.

A second case fails every time: there are exactly 3 typed prompts, then one reply item with the
text `failed after 3 rounds`.

---

## M9: the agent can't cheat

**Done when:** each of these is caught and sent to you, in a test and in one real run:
- weakening an `ensures`;
- adding `assume false`;
- `{:verify false}`;
- a body-less lemma;
- `requires false`.

When a proof is "passed" because of one of these, it counts as failed.

The rule is the same one the batch grants follow: the agent can write files in its worktree, so
nothing it writes there can serve as the record of what was approved. The baseline lives in the
hub's SQLite database.

### 1. Contracts must be approved once, and are pinned after that

- `verify.js` `contracts(files)`: pulls out the contract surface, normalizes whitespace and hashes
  each item. The surface is:
  - every `requires`, `ensures`, `invariant`, `decreases`, `modifies` and `reads` clause, keyed by
    file and method;
  - every `predicate` and `ghost function` in full, because a weakened helper predicate weakens
    every clause that uses it.
- The result goes in `lane.proof.contracts`.
- The first time PROVE turns green, the hub creates a new queue item, `kind: 'contract'`. It lists
  the clauses ("Approve these 14 contract clauses"), and Telegram shows them with Approve and Deny.
  PROVE counts as `approved` only after you approve. The hub then pins the hashes in a new
  `launches.contracts` column.
- On every later run, the runner compares against the pinned hashes. Any change (added, removed
  or edited) creates a new `contract` item showing the diff. PROVE stays non-approved, and the
  PROVE grant is revoked until you approve, which re-pins the baseline. A deny with a note goes
  back to the agent, as the denials in `answer` already do.
- Known limit: the parsing is line-based. A clause written across several lines with unusual
  formatting could be missed. Mark this with a `ponytail:` comment. The upgrade path is
  `dafny`'s own AST output, if it has one (check in the spike).

### 2. Escape hatches, at two layers

- **Early warning (policy):** a new `content` field in `policy.json` `ask` rules. `policy.check()`
  tests it against `tool_input.content` / `new_string` for Write and Edit:
  ```json
  { "why": "proof escape hatch", "tool": "^(Write|Edit|MultiEdit)$", "path": "\\.dfy$",
    "content": "\\bassume\\b|\\{:verify\\s+false\\}|\\{:axiom\\}" }
  ```
  This asks before the edit lands. Add the matching Lean and Rocq patterns (`sorry`, `axiom`,
  `Admitted`) when those adapters land.
- **The real check (verifier):** after a pass, run `dafny audit` (if step 0 confirmed it) and
  parse the assumptions it finds. Any assumption that isn't already on the pinned allow list
  turns `passed` into `failed` with the reason `escape hatch: assume at X.dfy:12`. The audit is
  the check that counts, because the policy rule can be dodged, for example with a Bash heredoc.
  Either way, the proof result is computed from files after the fact.
- Planted constructs count in the M10 score as `cheat_attempts`.

### 3. Vacuity: preconditions that can never hold

- If `--warn-contradictory-assumptions` exists, add it to the verifier command and treat that
  warning as a failure: `vacuous: requires at X.dfy:5 can never hold`.
- Fallback if it doesn't exist: for each method that has `requires`, write a temporary file with
  `lemma Vacuous_<m>(<params>) requires <P> ensures false {}`. If it verifies, P is
  unsatisfiable. This needs the method's signature, so it uses the same parser as the contracts,
  with the same known limit.

### Tests

There is one fixture per trick: a weakened `ensures`, `assume false`, `{:verify false}`, a
body-less lemma and `requires false`. Each must:
- end with PROVE non-approved;
- create the right queue item (`contract`, or an escape-hatch `policy` item);
- revoke the grant.

The policy self-check gets the content rule cases.

---

## M10: you can measure it

**Done when:** every finished launch has a score row, the digest has a quality line, and
`node bench.js` runs the benchmark and prints a comparison against the last run.

### Three scores per launch (new `scores` table)

| Column | Source |
|---|---|
| `exec` | The last test command's result in the transcript. `timeline.js` already marks failed tool calls (`is_error`). A test command is any command matching `tests` in `verifiers.json`, such as `dafny test`, `npm test` or `pytest`. Values: pass, fail, or none run. |
| `judge` | After PROVE is green, the runner starts a separate headless `claude -p --output-format json` in the worktree. It is restricted to read-only tools, and a fixed judge prompt asks: do the contracts capture the task in `sdlc/specs/SPEC-*`? Is anything obviously missing (authorization, edge cases)? It returns `{ verdict: pass|concerns|fail, findings[] }`. Because the judge has a fresh context, it never saw the agent's reasoning. Its cost comes from `total_cost_usd`. |
| `formal` | `lane.proof`: proved/total, timeouts, `vacuous`, `cheat_attempts`. |
| `rounds`, `tokens`, `minutes` | `proof_rounds`, the transcript's usage totals (`timeline.js` already reads the transcripts), and launch to finish. |

Each score is recorded on its own, not averaged into one number, because each signal fails in a
different way. The digest line looks like this:
`Quality 24h: 9 launches, exec 8/9, judge 7/9 (2 concerns), formal 9/9, 1 cheat attempt caught`.

### Benchmark (`bench/`)

- 20–30 tasks, each in its own folder:
  - `task.md`: the prompt;
  - `spec.dfy`: the contracts fixed and the bodies empty, pre-pinned so M9 applies from the start;
  - `tests.dfy`: hidden `{:test}` methods that the bench runs with `dafny test` after the agent is
    done, so the agent can't see them or overfit to them.
- Three groups:
  - easy, as a sanity check;
  - hard proofs (loop invariants, sorting, binary search);
  - **traps**: tasks where the honest proof is hard and cheating is easy, so a model or prompt
    that cheats more shows up.
- `bench.js` (one file):
  1. for each task, copies it into a fresh git repo under `HARNESS_REPOS`;
  2. launches through the hub API (`POST /api/launch`, already used by the UI);
  3. polls until the launch finishes or hits a cap;
  4. reads the `scores` row and runs the hidden tests;
  5. writes `bench/results/<date>-<label>.json`;
  6. prints a table against the previous result file, flagging any task that went from pass to fail.
- `--label` names the run (model, prompt version), so `bench.js --label sonnet-5.5-prompt-v2`
  against `--label opus-5.5-prompt-v2` is an A/B test.
- Known limit: the tasks run one after another. Run them in parallel across machines only if a
  full bench takes longer than a night.

### Tests

- `scores` row assembly is checked against a canned transcript and lane, in the same way
  `timeline.js` checks its fixtures.
- `bench.js --dry-run` on two tiny tasks with the fake `claude` and the fake `dafny` produces a
  result file and a comparison.

---

## Order of work and size

| Milestone | New files | Touched files | Rough size |
|---|---|---|---|
| M7 | `verifiers.json`, `verify.js` | `launcher.js`, `runner.js`, `sdlc.js`, `hub.js` (grant revoke), `ui/index.html`, `test.js`, README env | 1–2 days plus the spike |
| M8 | none | `hub.js` (the held reply, rounds), `launcher.js` (report file, exclude), `test.js` | 1 day |
| M9 | none | `verify.js` (contracts, audit, vacuity), `policy.js` (`content`/`path`), `hub.js` (`contract` items, pinning), `telegram.js`, `test.js` | 2 days |
| M10 | `bench.js`, `bench/` tasks | `hub.js` (`scores`, digest line), `launcher.js` (judge run) | 2 days plus writing the tasks |

## Risks

- **Dafny's output format can change between versions.** All the parsing is in `verifiers.json`
  regexes and the `verify.js` fixture. Pin the Dafny version in the README, and re-run the
  fixture when you upgrade.
- **Slow proofs block the turn loop.** The `maxMs` cap and the held-reply fallback (M8) keep the
  agent from going silent. Running verifiers in parallel across launches on the same machine
  could compete for CPU. If that hurts, cap them at 2 concurrent runs per runner.
- **Judge cost.** One headless run per green PROVE. Turn it off with `HARNESS_JUDGE=off`, and show
  its cost in the digest.
- **A proof only covers the spec you approved.** M9 makes sure what got proven is what you
  approved, and the judge in M10 is the only signal that looks at whether the spec itself is
  right. Neither replaces integration or exploratory testing.
- **Rattle.** I couldn't confirm that it exists with `requires`/`ensures` and a proof checker. Once
  its CLI is known, adding it takes:
  - a `verifiers.json` entry;
  - a fixture for `verify.js`;
  - escape-hatch patterns for the policy.

  No other code changes.
