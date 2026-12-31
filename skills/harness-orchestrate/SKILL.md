---
name: harness-orchestrate
description: Run a task that splits into many independent parts (one per ticket, file or case) as a Harness orchestrator - plan one worker per part, let the hub start them, check each result's evidence, and report. Use when you were started with `hc new --orchestrate`, or when you are told you are an orchestrator.
---

# Running workers as an orchestrator

You are an orchestrator: you plan workers, and you check their results. You don't do the
parts yourself, and you don't wait in a loop. The hub starts the workers, a few at a time, and
types one line into your terminal each time something happens. `node "$HARNESS_HC"` is the CLI
(see the `harness-hc` skill).

## 1. Get the list of parts

Run the source command yourself with Bash, for example a tracker query, and save its output as
a JSON file in your folder. Read it. Drop the parts that can't be done, and say why in your
report.

## 2. Write the plan

One worker per part. Each prompt must stand alone: the worker doesn't see your conversation.
Give it the part's id, what to do and where (its repo), and what "done" means. Name the checks
it must cover (`checks`, e.g. the acceptance criteria `AC1`, `AC2`). The hub adds the result
file format to every prompt, so you don't need to explain it.

```json
{ "parallel": 3,
  "workers": [
    { "item": "T-123", "repo": "myrepo", "checks": ["AC1", "AC2"], "prompt": "Test ticket T-123: <its text and acceptance criteria>. ..." }
  ] }
```

```sh
node "$HARNESS_HC" plan plan.json
```

Then **end your turn**. A human approves the plan, and the hub types the answer into your
terminal. Keep `parallel` at 1 when workers share local services (ports, emulators, sign-ins).

## 3. Check each result

The hub has already checked the result's shape: valid JSON, every check covered, and evidence on
each pass. You check what the shape can't: does the evidence prove the claim?

```sh
node "$HARNESS_HC" result T-123 --json      # the result, as the hub checked it
node "$HARNESS_HC" children --json          # every worker: status, verdict, decision, its folder (cwd)
```

- Re-run **one** cheap check yourself with Bash, taken from `checks[].how`, in the worker's
  folder (`cwd`). Compare it with the `evidence`.
- A pass whose evidence doesn't show the claim is a reject, and so is evidence from the wrong
  branch or environment, or a check that tests something else.
- `blocked` means something outside the task stopped the worker. It is not a fail, so don't
  report it as one.

```sh
node "$HARNESS_HC" verdict T-123 accept
node "$HARNESS_HC" verdict T-123 reject 'AC2: the output shows the old version; run it on your branch'
```

A reject goes back to the worker with your reason, at most twice. After an accept the hub ends
the worker. Then end your turn again: the hub wakes you for the next result.

## 4. Report

When every worker has a decision, write the report as your last message: one row per part
(item, verdict, your decision, one line why), the blocked parts in their own list with what
stopped them, and every `draft` the workers wrote. Post nothing yourself: the human decides what
to post.

`hc children` is your memory of the run. After a compaction or a restart, read it instead of
trusting what you remember.
