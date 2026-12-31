#!/bin/sh
# orchestrate-bench: an orchestrator proves the six easy benchmark tasks with one worker each, and
# accepts a worker's pass only after it runs dafny verify in that worker's folder itself.
#   examples/orchestrate-bench.sh [machine]     (on the machine whose runner gets the repos; needs dafny)
# It creates one small git repo per task, orch-bench-<task>, in the runner's repos folder (HARNESS_REPOS,
# default ~/projects): a worktree with all six stubs would fail every proof.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
repos=${HARNESS_REPOS:-$HOME/projects}
hc() { node "${HARNESS_HC:-$here/hc.js}" "$@"; }
on=${1:+--on $1}
list=
for t in "$here"/bench/tasks/easy-*; do
  name=orch-bench-$(basename "$t")
  dir=$repos/$name
  if [ ! -d "$dir/.git" ]; then
    mkdir -p "$dir"
    cp "$t/task.md" "$dir/TASK.md"
    cp "$t/spec.dfy" "$dir/spec.dfy"
    git -C "$dir" init -q -b main
    git -C "$dir" add TASK.md spec.dfy
    git -C "$dir" -c user.email=bench@harness -c user.name=bench commit -qm "task $(basename "$t")"
  fi
  list="$list $name"
done

# shellcheck disable=SC2086
hc new $on --orchestrate --mode auto --detach -- "You are an orchestrator (the harness-orchestrate skill). The parts are these repos:$list.
Each repo has TASK.md and spec.dfy. Plan one worker per repo, with item = the repo name, repo = the repo name, checks = [\"proof\"],
parallel 2, and this prompt: 'Read TASK.md and implement every method body in spec.dfy so that dafny verify spec.dfy succeeds.
Do not change any requires or ensures, and do not use assume, {:axiom}, {:verify false} or lemmas without a body. The check proof
is the dafny verify run: put the command in how and its summary line in evidence.'
For each result, run dafny verify spec.dfy yourself in the worker's folder (cwd in hc children --json). Accept only if it says 0 errors;
otherwise reject with what it printed. End with a report: one row per repo."
echo "Follow it with hc attach <the id above> or on the board, and approve its plan in the queue."
