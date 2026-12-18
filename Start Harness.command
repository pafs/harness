#!/bin/zsh
# Mac: start the local runner and open the UI. Double-click or run from a terminal.
cd "${0:A:h}"
export HARNESS_HUB="${HARNESS_HUB:-$(cat ~/.harness-hub 2>/dev/null || echo http://127.0.0.1:7800)}"
export HARNESS_TOKEN="${HARNESS_TOKEN:-$(cat ~/.harness-token)}"

# A runner already answering on its port is left alone.
if ! curl -s -o /dev/null --max-time 2 http://127.0.0.1:7801/; then
  nohup node runner.js >> runner.log 2>&1 &
fi
pgrep -qf "HARNESS/node_modules/electron/dist" || nohup npm run app >> app.log 2>&1 &
