---
name: harness-hc
description: Start other agents or commands on any Harness machine, wait for them, read their output and type into them, with the `hc` CLI. Use when a task splits into parts another agent can do, when tests should run in their own terminal, or when one agent's work needs another's review.
---

# Driving other terminals with `hc`

You run inside Harness. `node "$HARNESS_HC" <command>` talks to the hub with your own token, so the
hub knows you started what you start. The limits are the hub's, not yours to work around:

- Every `run` or `new` waits in my queue until I approve it (or a stage grant covers it).
- You can start at most 5 launches, and agents you start can start their own, two levels deep.
- A child gets your permission mode and its own worktree.
- You can't decide queue items, yours or a child's, and you can't send the harness's own feedback
  texts (`Proof failed:`, `Contract not approved:`). Everything you type into another agent is logged.

## Commands

| Command | What it does |
|---|---|
| `node "$HARNESS_HC" new <repo> <item> [--on A6] [--model m] --detach -- "<prompt>"` | Starts an agent in its own worktree (branch `harness/<item>`); prints its id |
| `node "$HARNESS_HC" run [--on A6] [--label tests] [--cwd DIR] -- <program> [args]` | Runs any program in a terminal (no shell: use `sh -c '…'` for pipes) |
| `node "$HARNESS_HC" wait <id\|label> [--for 10m] [--idle]` | Waits until it ends (exit code) or, with `--idle`, until an agent stops for a prompt |
| `node "$HARNESS_HC" result <id\|item>` | Prints an agent's last message |
| `node "$HARNESS_HC" capture <id\|label> --trim` | Prints a terminal's output |
| `node "$HARNESS_HC" send --submit <id\|item> 'text'` | Types a message into another agent and presses Enter |
| `node "$HARNESS_HC" key <id\|label> ctrl+c` | Presses keys |
| `node "$HARNESS_HC" ls` | Lists the launches on every machine |

## Examples

A sub-agent for a separate part, then its answer:

```sh
node "$HARNESS_HC" new myrepo ADO-123-api --detach -- "Add the /health endpoint described in TASK.md. Commit when the tests pass."
node "$HARNESS_HC" wait ADO-123-api --idle --for 60m
node "$HARNESS_HC" result ADO-123-api
```

The tests in their own terminal, then the failures:

```sh
node "$HARNESS_HC" run --label tests --cwd myrepo -- npm test
node "$HARNESS_HC" wait tests --for 20m || node "$HARNESS_HC" capture tests --trim | tail -n 80
```

A fix request to the agent whose change broke CI:

```sh
node "$HARNESS_HC" send --submit ADO-123-api "CI fails on your branch: <the failing test and its message>. Fix it and push."
```

Give each agent a self-contained prompt: it doesn't see your conversation.
