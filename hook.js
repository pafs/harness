// Claude Code hook. Forwards every event to the local runner for status.
// On PreToolUse it also checks the risk policy locally: a risky call waits for my
// decision in the Harness queue, and falls back to the terminal prompt ("ask") when
// the queue can't answer. AskUserQuestion in sessions the harness launched (or everywhere with
// HARNESS_QUESTIONS=all) is answered from the queue too: the answers go back as updatedInput.answers.
// Never exits non-zero.
const PORT = Number(process.env.HARNESS_RUNNER_PORT || 7801);
const WAIT_MS = Number(process.env.HARNESS_WAIT_MIN || 60) * 60_000;
const runner = `http://127.0.0.1:${PORT}`;

const send = (path, body, ms) => fetch(runner + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(ms),
});

function output(decision, reason, extra) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason, ...extra },
  }));
}

const ask = async body => {
  try {
    const r = await send('/decide', JSON.stringify(body), WAIT_MS + 60_000);
    if (r.ok) return await r.json();
  } catch {}
  return { status: 'unreachable' };
};

async function main(raw) {
  let event;
  try { event = JSON.parse(raw); } catch { return send('/hook', raw, 1500).catch(() => {}); }
  // Sessions started by the Harness launcher carry their launch id, linking session <-> PTY.
  if (process.env.HARNESS_LAUNCH_ID) event.harness_launch = process.env.HARNESS_LAUNCH_ID;
  await send('/hook', JSON.stringify(event), 1500).catch(() => {});
  if (event.hook_event_name !== 'PreToolUse') return;

  // A question I'd rather answer from my phone. Anything but an answer shows the normal dialog.
  if (event.tool_name === 'AskUserQuestion' && (process.env.HARNESS_LAUNCH_ID || process.env.HARNESS_QUESTIONS === 'all')) {
    const result = await ask({ event, why: 'question', kind: 'question' });
    if (result.status === 'allow' && result.answers)
      output('allow', 'Answered in Harness', { updatedInput: { ...event.tool_input, answers: result.answers } });
    return;
  }

  let why;
  try { why = require('./policy').check(event); }
  catch (err) { return output('ask', `Harness policy.json is invalid (${err.message}); confirm manually`); }
  if (!why) return;

  const result = await ask({ event, why });
  if (result.status === 'allow') return output('allow', 'Approved in Harness' + (result.note ? `: ${result.note}` : ''));
  if (result.status === 'deny') return output('deny', 'Denied in Harness' + (result.note ? `: ${result.note}` : ''));
  const via = result.status === 'unreachable' ? 'Harness unreachable' : result.status === 'expired' ? 'no answer in Harness' : 'sent to terminal';
  output('ask', `Harness policy: ${why} (${via})`);
}

let s = '';
process.stdin.on('data', c => { s += c; });
process.stdin.on('end', () => main(s).catch(() => {}).finally(() => process.exit(0)));
