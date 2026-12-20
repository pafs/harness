#!/bin/sh
# fix-ci: a push failed CI; one agent fixes it, a second model reviews the fix in its own launch, and a
# PR is opened only through the queue (the policy's PR create rule, or the PR grant).
#   examples/fix-ci.sh <repo> <branch> [run id]     (needs gh; runs anywhere hc reaches the hub, also inside an agent)
set -eu
repo=$1 branch=$2
run=${3:-$(gh run list --branch "$branch" --status failure --limit 1 --json databaseId -q '.[0].databaseId')}
[ -n "$run" ] || { echo "no failed run on $branch"; exit 0; }
hc() { node "${HARNESS_HC:-$(dirname "$0")/../hc.js}" "$@"; }
log=$(gh run view "$run" --log-failed | tail -n 150)
fix=fix-ci-$run review=review-ci-$run

hc new "$repo" "$fix" --detach -- "CI run $run failed on branch $branch. The failing part of its log:

$log

Check out $branch's changes (git merge $branch), find the cause and fix it. Run the failing tests until they pass, then commit. Don't open a PR yet."
hc wait "$fix" --idle --for 60m

hc new "$repo" "$review" --model opus --detach -- "Review the fix for CI run $run on branch harness/$fix: git diff $branch...harness/$fix.
Is it a fix for the cause, not a workaround that hides the failure (a skipped test, a loosened assertion)? Change nothing.
End with one line: VERDICT: approve, or VERDICT: changes followed by what to change."
hc wait "$review" --idle --for 30m
verdict=$(hc result "$review")

case $verdict in
  *"VERDICT: approve"*) hc send --submit "$fix" "The review approved your fix. Push your branch and open a PR for it." ;;
  *) hc send --submit "$fix" "The review asked for changes: $(printf '%s' "$verdict" | tail -n 20 | tr '\n' ' ')" ;;
esac
echo "$fix: $(printf '%s' "$verdict" | grep -o 'VERDICT: [a-z]*' | tail -n 1)"
