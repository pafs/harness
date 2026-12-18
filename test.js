// End-to-end self-check: hub + runner + hook.js on spare ports, with a temporary DB.
const { spawn, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
const env = {
  ...process.env, CLAUDE_CODE_CHILD_SESSION: '1', HARNESS_HUB_PORT: '17800', HARNESS_RUNNER_PORT: '17801',
  HARNESS_HUB: 'http://127.0.0.1:17800', HARNESS_TOKEN: 'secret',
  HARNESS_MACHINE: 'test-mac', HARNESS_DB: path.join(dir, 'h.db'),
  HARNESS_REPOS: path.join(dir, 'repos'), HARNESS_CLAUDE: path.join(dir, 'fake-claude'), FAKE_HOOK: path.join(__dirname, 'hook.js'),
  HARNESS_TG_TOKEN: 'tg', HARNESS_TG_CHAT: '42', HARNESS_TG_API: 'http://127.0.0.1:17802', HARNESS_TG_DONE_MIN: '0',
  CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HARNESS_LANE_MS: '200', HARNESS_TICK_MS: '200', HARNESS_REMIND_MIN: '0.02', HARNESS_DIGEST_AT: '',
  HARNESS_REPORTS: path.join(dir, 'reports'),
};

// Fake Telegram Bot API: records calls, hands out queued updates to getUpdates.
const tgCalls = [], tgUpdates = [];
let tgMsgId = 100, tgUpdateId = 1;
const tgServer = require('node:http').createServer((req, res) => {
  let b = '';
  req.on('data', c => { b += c; });
  req.on('end', async () => {
    const method = req.url.split('/').pop(), params = JSON.parse(b || '{}');
    let result = true;
    if (method === 'getUpdates') {
      for (let i = 0; i < 10 && !tgUpdates.length; i++) await sleep(50);
      result = tgUpdates.splice(0);
    } else {
      tgCalls.push({ method, params });
      if (method === 'sendMessage') result = { message_id: ++tgMsgId };
    }
    res.end(JSON.stringify({ ok: true, result }));
  });
}).listen(17802, '127.0.0.1');
const tgPush = u => tgUpdates.push({ update_id: tgUpdateId++, ...u });
async function tgFind(method, pred = () => true) {
  for (let i = 0; i < 40; i++) {
    const c = tgCalls.find(x => x.method === method && pred(x.params));
    if (c) return c.params;
    await sleep(100);
  }
  throw new Error('no telegram call ' + method);
}
const hub = 'http://127.0.0.1:17800';
const procs = [];
const start = f => procs.push(spawn(process.execPath, [path.join(__dirname, f)], { env, stdio: process.env.TEST_VERBOSE ? 'inherit' : 'ignore' }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hook = e => execFileSync(process.execPath, [path.join(__dirname, 'hook.js')], { env, input: JSON.stringify(e) });
const auth = { authorization: 'Bearer secret' };
const snap = async () => (await fetch(hub + '/api/snapshot', { headers: auth })).json();
const decide = (id, status, note) => fetch(`${hub}/api/queue/${id}/decide`, {
  method: 'POST', headers: auth, body: JSON.stringify({ status, note }) });
// Runs hook.js without blocking the test, resolves with its stdout parsed (or null when empty).
const hookAsync = (e, extraEnv = {}) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [path.join(__dirname, 'hook.js')], { env: { ...env, ...extraEnv } });
  let out = '';
  p.stdout.on('data', c => { out += c; });
  p.on('error', reject);
  p.on('close', code => (code === 0 ? resolve(out ? JSON.parse(out).hookSpecificOutput : null) : reject(new Error('exit ' + code))));
  p.stdin.end(JSON.stringify(e));
});
async function pendingFor(tool) {
  for (let i = 0; i < 40; i++) {
    const q = (await snap()).queue.find(x => x.status === 'pending' && x.tool === tool);
    if (q) return q;
    await sleep(100);
  }
  throw new Error('no pending item for ' + tool);
}
const session = async id => (await snap()).sessions.find(s => s.id === id);

async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return;
  throw new Error('timed out waiting for ' + what);
}

// A fake `claude` for the launcher: prints its args, reports hook events like the real one,
// then echoes keystrokes (raw mode) and exits with code 3 on "q".
function setupLauncherFixtures() {
  fs.writeFileSync(env.HARNESS_CLAUDE, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const hook = e => execFileSync(process.execPath, [process.env.FAKE_HOOK], { input: JSON.stringify({ session_id: 'L-sess', cwd: process.cwd(), ...e }) });
console.log('ARGS ' + JSON.stringify(process.argv.slice(2)) + ' CHILD=' + (process.env.CLAUDE_CODE_CHILD_SESSION || '-'));
process.stdin.setRawMode(true);
// Like the real one: ask whether to trust the folder, with "No, exit" selected; wait for Down + Enter.
console.log('Is this a project you trust?\\n> No, exit\\n  Yes, I trust this folder');
let keys = '';
process.stdin.on('data', function trust(d) {
  keys += d;
  if (keys.includes('\\x1b[B\\r')) { process.stdin.off('data', trust); main(); }
  else if (keys.includes('\\r')) process.exit(9);
});
const fs = require('node:fs');
const plan = s => '---\\nid: PLAN-1\\nstatus: ' + s + '\\n---\\n### M1 — Do it\\n**Implementation status:** pending\\n';
function main() {
// SDLC state of work number 1 (item T-1): SPEC approved, PLAN in review.
fs.mkdirSync('sdlc/specs', { recursive: true }); fs.mkdirSync('sdlc/plans', { recursive: true });
fs.writeFileSync('sdlc/specs/SPEC-1-demo.md', '---\\nid: SPEC-1\\nstatus: approved\\ndepth: light\\ntitle: Demo work\\n---\\n');
fs.writeFileSync('sdlc/plans/PLAN-1-demo.md', plan('in_review'));
hook({ hook_event_name: 'SessionStart' });
hook({ hook_event_name: 'PermissionRequest', tool_name: 'WebFetch', tool_input: { url: 'https://example.dev' } });
console.log('READY');
process.stdin.on('data', d => {
  d = String(d);
  console.log('GOT ' + JSON.stringify(d));
  if (d === 'S') hook({ hook_event_name: 'Stop', last_assistant_message: 'PLAN-1 is ready. Approve it?' });
  if (d === 'P') fs.writeFileSync('sdlc/plans/PLAN-1-demo.md', plan('approved'));
  if (d.includes('q')) process.exit(3);
});
}
`, { mode: 0o755 });
  const git = (...a) => execFileSync('git', a, { stdio: 'ignore' });
  const origin = path.join(dir, 'origin.git'), demo = path.join(env.HARNESS_REPOS, 'demo');
  fs.mkdirSync(env.HARNESS_REPOS);
  git('init', '--bare', '-b', 'main', origin);
  git('clone', origin, demo);
  git('-C', demo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init');
  git('-C', demo, 'push', 'origin', 'HEAD:main');
  // A workspace repo with demo as a submodule at repos/demo.
  const wsOrigin = path.join(dir, 'ws-origin');
  git('init', '-b', 'main', wsOrigin);
  git('-C', wsOrigin, '-c', 'protocol.file.allow=always', 'submodule', 'add', origin, 'repos/demo');
  git('-C', wsOrigin, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'ws');
  git('-c', 'protocol.file.allow=always', 'clone', '--recurse-submodules', wsOrigin, path.join(env.HARNESS_REPOS, 'ws'));
}

async function waitUp(url) {
  for (let i = 0; i < 50; i++) {
    try { await fetch(url); return; } catch { await sleep(100); }
  }
  throw new Error('not up: ' + url);
}

(async () => {
  setupLauncherFixtures();
  start('hub.js'); start('runner.js');
  await waitUp(hub + '/api/snapshot');
  await sleep(300);

  const id = 'sess-1', cwd = __dirname;
  hook({ session_id: id, cwd, hook_event_name: 'SessionStart', source: 'startup' });
  await sleep(300);
  let s = await session(id);
  assert.equal(s.status, 'idle');
  assert.equal(s.machine, 'test-mac');

  hook({ session_id: id, cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  await sleep(300);
  s = await session(id);
  assert.equal(s.status, 'running');
  assert.equal(s.tool, 'Bash');
  assert.equal(s.activity, 'Bash: npm test');

  hook({ session_id: id, cwd, hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' });
  await sleep(300);
  assert.equal((await session(id)).status, 'needs_input');

  hook({ session_id: id, cwd, hook_event_name: 'Stop' });
  await sleep(300);
  s = await session(id);
  assert.equal(s.status, 'idle');
  assert.equal(s.activity, 'waiting for prompt');
  hook({ session_id: id, cwd, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  await sleep(300);
  assert.equal((await session(id)).status, 'idle', 'the idle reminder is not a dialog');

  hook({ session_id: id, cwd, hook_event_name: 'PreToolUse', tool_name: 'mcp__plugin_x__tick', tool_use_id: 'toolu_plugin_abc', tool_input: {} });
  await sleep(300);
  assert.equal((await session(id)).status, 'idle', "a plugin's own tool calls don't wake the session");

  hook({ session_id: id, cwd, hook_event_name: 'SessionEnd', reason: 'exit' });
  await sleep(300);
  assert.equal((await session(id)).status, 'done');

  // --- M2: risk policy + action queue ---
  const pre = (command, session_id = 'sess-2') => ({ session_id, cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

  assert.equal(await hookAsync(pre('npm test')), null, 'safe call passes through silently');

  let out = hookAsync(pre('git push origin main'));
  let q = await pendingFor('Bash');
  assert.equal(q.why, 'git push');
  assert.equal((await session('sess-2')).status, 'needs_input');
  assert.equal((await decide(q.id, 'allow')).status, 200);
  assert.equal((await out).permissionDecision, 'allow');
  assert.equal((await decide(q.id, 'deny')).status, 409, 'cannot decide twice');

  out = hookAsync(pre('gh pr create --fill'));
  q = await pendingFor('Bash');
  await decide(q.id, 'deny', 'not yet, tests first');
  let r = await out;
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /tests first/);

  out = hookAsync(pre('git push -f'));
  q = await pendingFor('Bash');
  await decide(q.id, 'terminal');
  assert.equal((await out).permissionDecision, 'ask');

  // Agent cancels the call (hook killed): the item expires instead of hanging around.
  const killed = spawn(process.execPath, [path.join(__dirname, 'hook.js')], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  killed.stdin.end(JSON.stringify(pre('git merge main')));
  q = await pendingFor('Bash');
  killed.kill();
  await sleep(500);
  assert.equal((await snap()).queue.find(x => x.id === q.id).status, 'expired');

  r = await hookAsync(pre('git push'), { HARNESS_RUNNER_PORT: '17999' });
  assert.equal(r.permissionDecision, 'ask', 'no runner: fall back to the terminal prompt');

  // Claude's own prompt: shown in the queue, cleared when the session moves on.
  hook({ session_id: 'sess-3', cwd, hook_event_name: 'PermissionRequest', tool_name: 'WebFetch', tool_input: { url: 'https://x.dev' } });
  q = await pendingFor('WebFetch');
  assert.equal(q.kind, 'prompt');
  hook({ session_id: 'sess-3', cwd, hook_event_name: 'PostToolUse', tool_name: 'WebFetch', tool_input: {} });
  await sleep(300);
  assert.equal((await snap()).queue.find(x => x.id === q.id).status, 'terminal');

  assert.equal((await fetch(hub + '/api/snapshot')).status, 401, 'API needs the token');

  // --- M3: Telegram ---
  out = hookAsync(pre('git push origin feature', 'sess-4'));
  q = await pendingFor('Bash');
  let msg = await tgFind('sendMessage', p => p.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `d:${q.id}:allow`);
  assert.match(msg.text, /Needs approval: git push/);
  assert.equal(msg.parse_mode, undefined, 'plain text only');
  tgPush({ callback_query: { id: 'cb0', data: `d:${q.id}:allow`, message: { chat: { id: 99 } } } }); // stranger
  await tgFind('answerCallbackQuery', p => p.callback_query_id === 'cb0');
  assert.equal((await snap()).queue.find(x => x.id === q.id).status, 'pending', 'other chats cannot decide');
  tgPush({ callback_query: { id: 'cb1', data: `d:${q.id}:allow`, message: { chat: { id: 42 } } } });
  assert.equal((await out).permissionDecision, 'allow');
  const { tg_msg } = (await snap()).queue.find(x => x.id === q.id);
  const edit = await tgFind('editMessageText', p => p.message_id === tg_msg);
  assert.match(edit.text, /approved/);

  out = hookAsync(pre('npm publish', 'sess-4'));
  q = await pendingFor('Bash');
  await tgFind('sendMessage', p => p.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `d:${q.id}:allow`);
  await sleep(100);
  const msgId = (await snap()).queue.find(x => x.id === q.id).tg_msg;
  tgPush({ message: { chat: { id: 42 }, text: 'bump the version first', reply_to_message: { message_id: msgId } } });
  r = await out;
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /bump the version/);

  tgPush({ message: { chat: { id: 42 }, text: '/status' } });
  assert.match((await tgFind('sendMessage', p => /^Machines:/.test(p.text))).text, /test-mac/);

  hook({ session_id: 'sess-5', cwd, hook_event_name: 'UserPromptSubmit', prompt: 'do it' });
  await sleep(200);
  hook({ session_id: 'sess-5', cwd, hook_event_name: 'Stop' });
  await tgFind('sendMessage', p => /finished a \d+m turn/.test(p.text));

  // --- M4: launcher, PTY, terminal relay, prompt answers ---
  await until(async () => (await snap()).machines.some(x => x.connected), 'runner WebSocket');
  const launchReq = body => fetch(hub + '/api/launch', { method: 'POST', headers: auth, body: JSON.stringify(body) });
  let res = await launchReq({ repo: 'demo', item: 'T-1', machine: 'test' }); // "test" matches runner "test-mac"
  assert.equal(res.status, 200);
  const L = await res.json();
  const ws = new WebSocket(`ws://127.0.0.1:17800/term?id=${L.id}&token=secret`);
  let screen = '';
  ws.onmessage = ev => { screen += ev.data; };
  await until(() => screen.includes('READY'), 'fake claude output');
  assert.match(screen, /ARGS \["\/sdlc:sdlc T-1"\] CHILD=-/, 'prompt passed, session markers stripped');
  const live = (await snap()).launches.find(x => x.id === L.id);
  assert.equal(live.status, 'running');
  assert.equal(live.branch, 'harness/T-1');
  assert.equal(execFileSync('git', ['-C', live.cwd, 'rev-parse', '--abbrev-ref', 'HEAD']).toString().trim(), 'harness/T-1');
  assert.equal((await launchReq({ repo: 'demo', item: 'T-1', machine: 'test-mac' })).status, 400, 'one active launch per item');

  q = await pendingFor('WebFetch');
  assert.equal(q.launch_id, L.id, 'prompt linked to its launch');
  assert.equal((await session('L-sess')).launch_id, L.id);
  await decide(q.id, 'allow');
  await until(() => screen.includes('GOT "1"'), 'approve typed into the PTY');

  // --- M5: lanes, replies, questions, batch grants ---
  const launchOf = async () => (await snap()).launches.find(x => x.id === L.id);
  await until(async () => (await launchOf()).lane?.includes('PLAN'), 'lane reported');
  let lane = JSON.parse((await launchOf()).lane);
  assert.equal(lane.stages.SPEC.status, 'approved');
  assert.equal(lane.stages.PLAN.status, 'in_review');
  assert.equal(lane.title, 'Demo work');

  ws.send(JSON.stringify({ t: 'input', data: 'S' })); // the agent stops at the PLAN gate
  q = await pendingFor('');
  assert.equal(q.kind, 'reply');
  assert.equal(q.why, 'gate: PLAN in_review');
  assert.match(q.summary, /Approve it\?/);
  // Plugins can run tools while Claude sits at its prompt: that doesn't answer the reply.
  hook({ session_id: 'L-sess', cwd: live.cwd, hook_event_name: 'PermissionDenied', tool_name: 'mcp__x__tick', harness_launch: L.id });
  await sleep(300);
  assert.equal((await snap()).queue.find(x => x.id === q.id).status, 'pending');
  msg = await tgFind('sendMessage', p => p.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `d:${q.id}:allow`);
  assert.match(msg.text, /Waiting for you \(gate: PLAN in_review\)/);
  await sleep(100);
  tgPush({ message: { chat: { id: 42 }, text: 'approve, M1 first', reply_to_message: { message_id: (await snap()).queue.find(x => x.id === q.id).tg_msg } } });
  await until(() => screen.includes('GOT "approve, M1 first"') && screen.includes('GOT "\\r"'), 'reply typed into the PTY, then Enter');

  // AskUserQuestion in a launched session: answered from Telegram, back to Claude as updatedInput.answers.
  const askQ = { question: 'Which depth?', header: 'Depth', multiSelect: false, options: [{ label: 'light' }, { label: 'full' }] };
  const askEv = { session_id: 'L-sess', cwd: live.cwd, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [askQ] } };
  assert.equal(await hookAsync(askEv), null, 'outside launched sessions the dialog shows as usual');
  out = hookAsync(askEv, { HARNESS_LAUNCH_ID: L.id });
  q = await pendingFor('AskUserQuestion');
  assert.equal(q.kind, 'question');
  assert.equal((await decide(q.id, 'allow')).status, 400, 'answers required');
  await tgFind('sendMessage', p => p.reply_markup?.inline_keyboard?.[1]?.[0]?.callback_data === `a:${q.id}:0:1`);
  tgPush({ callback_query: { id: 'cb2', data: `a:${q.id}:0:1`, message: { chat: { id: 42 } } } });
  r = await out;
  assert.equal(r.permissionDecision, 'allow');
  assert.deepEqual(r.updatedInput, { questions: [askQ], answers: { 'Which depth?': 'full' } });

  // PLAN approved -> grant offer -> granted pushes and PR creation run without asking, in this worktree only.
  const push = (command, cwd = live.cwd) => ({ session_id: 'L-sess', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
  ws.send(JSON.stringify({ t: 'input', data: 'P' }));
  await tgFind('sendMessage', p => /PLAN-1 approved · demo T-1/.test(p.text));
  q = await pendingFor('');
  assert.equal(q.kind, 'grant');
  assert.match(q.summary, /harness\/T-1 .*git push, PR create/);
  await decide(q.id, 'allow');
  assert.deepEqual(JSON.parse((await launchOf()).grants), [{ stage: 'PLAN', rules: ['git push', 'PR create'] }]);
  const lid = { HARNESS_LAUNCH_ID: L.id };
  r = await hookAsync(push('git push -u origin harness/T-1'), lid);
  assert.equal(r.permissionDecision, 'allow');
  assert.match(r.permissionDecisionReason, /batch grant: PLAN approved/);
  assert.equal((await hookAsync(push('gh pr create --fill --base main'), lid)).permissionDecision, 'allow');
  for (const [cmd, cwd] of [['git push origin main'], ['git push -f'], ['gh pr merge 1'], ['git push', __dirname]]) {
    out = hookAsync(push(cmd, cwd), lid);
    q = await pendingFor('Bash');
    assert.equal(q.status, 'pending', `${cmd} in ${cwd || 'worktree'} still asks`);
    await decide(q.id, 'deny');
    await out;
  }

  ws.send(JSON.stringify({ t: 'input', data: 'q' }));
  await until(async () => (await snap()).launches.find(x => x.id === L.id).status === 'failed', 'exit code 3 -> failed');
  await tgFind('sendMessage', p => /demo T-1 failed/.test(p.text));
  ws.close();

  res = await launchReq({ repo: '../../etc', item: 'X-1', machine: 'test-mac' });
  const bad = await res.json();
  await until(async () => (await snap()).launches.find(x => x.id === bad.id).status === 'failed', 'repo outside roots refused');
  assert.match((await snap()).launches.find(x => x.id === bad.id).error, /not found under/);
  assert.equal((await launchReq({ repo: 'demo', item: '../x', machine: 'test-mac' })).status, 400, 'item is validated');

  tgPush({ message: { chat: { id: 42 }, text: '/run demo T-2 test-mac -- say hi' } });
  await tgFind('sendMessage', p => /Launching demo T-2 on test-mac/.test(p.text));
  await until(async () => (await snap()).launches.some(x => x.item === 'T-2' && x.status === 'running'), '/run launch');
  const t2 = (await snap()).launches.find(x => x.item === 'T-2');
  assert.equal(t2.prompt, 'say hi');
  await fetch(`${hub}/api/launch/${t2.id}/kill`, { method: 'POST', headers: auth });
  await until(async () => (await snap()).launches.find(x => x.id === t2.id).status === 'stopped', 'kill -> stopped, not failed');
  await tgFind('sendMessage', p => /demo T-2 stopped/.test(p.text));

  // --- M6: schedules, /logs, /stop, digest, reminders ---
  const api = (p, method = 'GET', b) => fetch(hub + p, { method, headers: auth, body: b && JSON.stringify(b) });
  assert.equal((await api('/api/schedules', 'POST', { cron: '0 25 * * *', repo: 'demo', item: 'nightly' })).status, 400, 'bad cron refused');
  const sch = await (await api('/api/schedules', 'POST', { cron: '0 0 1 1 *', repo: 'demo', item: 'nightly', machine: 'test-mac', prompt: 'run tests' })).json();
  assert.equal(sch.cron, '0 0 1 1 *');
  const run = await (await api(`/api/schedules/${sch.id}/run`, 'POST')).json();
  assert.match(run.item, /^nightly-\d{4}-\d{4}$/, 'each run gets its own item');
  assert.equal(run.schedule_id, sch.id, 'launch remembers its schedule');
  await until(async () => (await snap()).launches.find(x => x.id === run.id).status === 'running', 'scheduled launch runs');
  assert.equal((await snap()).schedules.find(x => x.id === sch.id).last_launch, run.id);

  tgPush({ message: { chat: { id: 42 }, text: '/schedule add 30 6 * * 1-5 demo standup ask -- summarise yesterday' } });
  const added = await tgFind('sendMessage', p => /Schedule #\d+ added: 30 6 \* \* 1-5 → demo standup/.test(p.text));
  tgPush({ message: { chat: { id: 42 }, text: '/schedule add 61 * * * * demo x' } });
  await tgFind('sendMessage', p => /Could not add: minute "61"/.test(p.text));
  const sid = added.text.match(/#(\d+)/)[1];
  assert.equal((await snap()).schedules.find(x => x.id === Number(sid)).mode, 'ask');
  tgPush({ message: { chat: { id: 42 }, text: `/schedule rm ${sid}` } });
  await tgFind('sendMessage', p => p.text === `Schedule #${sid} removed.`);

  tgPush({ message: { chat: { id: 42 }, text: '/logs demo T-1' } });
  assert.match((await tgFind('sendMessage', p => /^demo T-1 · test-mac · failed/.test(p.text))).text, /WebFetch|Last message/);
  tgPush({ message: { chat: { id: 42 }, text: `/stop ${run.item}` } });
  await tgFind('sendMessage', p => p.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `k:${run.id}`);
  tgPush({ callback_query: { id: 'cb3', data: `k:${run.id}`, message: { chat: { id: 42 } } } });
  await until(async () => (await snap()).launches.find(x => x.id === run.id).status === 'stopped', '/stop stops it');

  tgPush({ message: { chat: { id: 42 }, text: '/digest' } });
  const dg = (await tgFind('sendMessage', p => /Harness digest/.test(p.text))).text;
  assert.match(dg, /🔴 2 failed/);
  assert.match(dg, /demo T-1: PLAN in_review|demo T-1: M1 pending/);

  out = hookAsync(pre('git push origin x', 'sess-6'));
  q = await pendingFor('Bash');
  await tgFind('sendMessage', p => /^⏰ Still waiting/.test(p.text) && p.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `d:${q.id}:allow`);
  await decide(q.id, 'deny');
  await out;

  // --- Timeline: the runner reads the transcript (main turns + sub-agents), the hub adds waits ---
  const proj = path.join(dir, 'claude', 'projects', '-demo'), tfile = path.join(proj, 'sess-tl.jsonl');
  fs.mkdirSync(path.join(proj, 'sess-tl', 'subagents'), { recursive: true });
  const jl = (f, ls) => fs.writeFileSync(f, ls.map(x => JSON.stringify(x)).join('\n') + '\n');
  const T = n => new Date(Date.now() - 600_000 + n * 1000).toISOString();
  jl(tfile, [
    { type: 'user', timestamp: T(0), cwd: '/demo', message: { content: 'plan 4821' } },
    { type: 'assistant', timestamp: T(5), message: { content: [{ type: 'tool_use', id: 'u1', name: 'Agent', input: { subagent_type: 'sdlc:critique', description: 'Review PLAN' } }] } },
    { type: 'user', timestamp: T(60), toolUseResult: { agentId: 'x1' }, message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'done' }] } },
    { type: 'assistant', timestamp: T(61), message: { content: [{ type: 'text', text: 'Reviewed.' }] } },
  ]);
  jl(path.join(proj, 'sess-tl', 'subagents', 'agent-x1.jsonl'), [
    { type: 'user', isSidechain: true, timestamp: T(6), message: { content: 'go' } },
    { type: 'assistant', timestamp: T(30), message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/demo/sdlc/plans/PLAN-4821-x.md' } }] } },
    { type: 'user', timestamp: T(31), message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'x' }] } },
  ]);
  hook({ session_id: 'sess-tl', cwd: '/demo', transcript_path: tfile, hook_event_name: 'SessionStart' });
  out = hookAsync({ ...pre('git push', 'sess-tl'), transcript_path: tfile });
  q = await pendingFor('Bash');
  await decide(q.id, 'deny');
  await out;
  assert.equal((await session('sess-tl')).transcript, tfile);
  const tl = await (await api(`/api/timeline?machine=test-mac&file=${encodeURIComponent(tfile)}`)).json();
  assert.equal(tl.turns.length, 1);
  assert.equal(tl.turns[0].reply, 'Reviewed.');
  assert.deepEqual(tl.agents.map(a => [a.id, a.type, a.description, a.parent, a.tools.length]), [['x1', 'sdlc:critique', 'Review PLAN', 'main', 1]]);
  assert.equal(tl.waits.length, 1, 'time waiting on me comes from the queue');
  assert.equal(tl.session.id, 'sess-tl');
  assert.equal((await api(`/api/timeline?machine=test-mac&file=${encodeURIComponent('/etc/passwd')}`)).status, 400, 'only transcripts');
  const hist = await (await api('/api/history')).json();
  assert.ok(hist.some(h => h.session_id === 'sess-tl' && h.machine === 'test-mac' && h.known && h.title === 'plan 4821'));

  // Scheduled-job reports: listed newest first, a failed run carries claude's error line, reads stay in the folder.
  fs.mkdirSync(path.join(env.HARNESS_REPORTS, '2026-12-05'), { recursive: true });
  fs.mkdirSync(path.join(env.HARNESS_REPORTS, '2026-12-04'));
  fs.writeFileSync(path.join(env.HARNESS_REPORTS, '2026-12-05', '0700-slack-digest.md'), '# Slack\n- one');
  fs.writeFileSync(path.join(env.HARNESS_REPORTS, '2026-12-05', '0800-regression-risk.md'), '');
  fs.writeFileSync(path.join(env.HARNESS_REPORTS, '2026-12-05', '0800-regression-risk.err'), 'Error: Exceeded USD budget (1)SessionEnd hook failed');
  fs.writeFileSync(path.join(env.HARNESS_REPORTS, '2026-12-04', '1800-daily-digest.md'), 'old');
  const runs = await (await api('/api/reports')).json();
  assert.deepEqual(runs.map(r => [r.file, r.job, r.time, r.machine]), [
    ['2026-12-05/0800-regression-risk.md', 'regression-risk', '08:00', 'test-mac'],
    ['2026-12-05/0700-slack-digest.md', 'slack-digest', '07:00', 'test-mac'],
    ['2026-12-04/1800-daily-digest.md', 'daily-digest', '18:00', 'test-mac']]);
  assert.equal(runs[0].error, 'Error: Exceeded USD budget (1)');
  assert.equal(runs[1].error, null);
  const rep = await (await api('/api/report?machine=test-mac&file=2026-12-05%2F0700-slack-digest.md')).json();
  assert.equal(rep.text, '# Slack\n- one');
  for (const bad of ['../h.db', '2026-12-05/../../h.db', '2026-12-05/0800-regression-risk.err'])
    assert.equal((await api(`/api/report?machine=test-mac&file=${encodeURIComponent(bad)}`)).status, 400, 'only reports: ' + bad);

  const repos = await (await api('/api/repos?machine=test')).json();
  assert.ok(repos.repos.includes('demo') && repos.roots.length, 'repo picker lists the runner\'s repos');
  assert.equal((await snap()).defaultMachine, 'test-mac', 'the only runner is the default');

  // No repo: a plain session in the repos folder, no worktree, no prompt.
  const R = await (await launchReq({ machine: 'test-mac' })).json();
  await until(async () => (await snap()).launches.find(x => x.id === R.id)?.cwd, 'root launch');
  const rl = (await snap()).launches.find(x => x.id === R.id);
  assert.deepEqual([rl.repo, rl.cwd, rl.branch || null], ['root', env.HARNESS_REPOS, null]);
  assert.match(rl.item, /^task-/);

  // A launch on a workspace puts every checked-out submodule on the task branch too.
  const W = await (await launchReq({ repo: 'ws', item: 'W-1', machine: 'test-mac', prompt: 'x' })).json();
  await until(async () => (await snap()).launches.find(x => x.id === W.id)?.cwd, 'workspace launch');
  const wcwd = (await snap()).launches.find(x => x.id === W.id).cwd;
  assert.equal(execFileSync('git', ['-C', path.join(wcwd, 'repos', 'demo'), 'branch', '--show-current']).toString().trim(), 'harness/W-1', 'submodule on the task branch');

  // hc: Claude started from my own terminal runs in the runner's PTY; the app sees and types into it.
  const hcDir = path.join(env.HARNESS_REPOS, 'demo');
  const hc = spawn(process.execPath, [path.join(__dirname, 'hc.js'), 'hi'], { cwd: hcDir, env });
  let hcOut = '';
  hc.stdout.on('data', d => { hcOut += d; });
  await until(() => hcOut.includes('ARGS ["hi"]'), 'hc output in its terminal');
  const hcLaunch = async () => (await snap()).launches.find(x => x.mode === 'terminal' && x.status === 'running');
  await until(hcLaunch, 'hc launch on the hub');
  const H = await hcLaunch();
  assert.deepEqual([H.repo, H.cwd, H.machine], ['demo', fs.realpathSync(hcDir), 'test-mac']);
  const hv = new WebSocket(`ws://127.0.0.1:17800/term?id=${H.id}&token=secret`);
  let hvScreen = '';
  hv.onmessage = ev => { hvScreen += ev.data; };
  await until(() => hv.readyState === 1, 'app attached to hc');
  hv.send(JSON.stringify({ t: 'input', data: '\x1b[B\r' })); // the app answers the trust dialog
  await until(() => hcOut.includes('READY') && hvScreen.includes('READY'), 'app input reaches the PTY, output reaches both');
  const fromWeb = new (require('ws'))(`ws://127.0.0.1:17801/attach?cwd=${encodeURIComponent(hcDir)}`, { origin: 'https://evil.example' });
  assert.equal(await new Promise(r => { fromWeb.on('open', () => r('open')); fromWeb.on('error', () => r('refused')); }), 'refused', 'web pages cannot start Claude');
  hc.stdin.write('q');
  assert.equal(await new Promise(r => hc.on('exit', r)), 3, 'hc exits with Claude\'s code');
  hv.close();

  const m = (await snap()).machines.find(x => x.name === 'test-mac');
  assert.ok(m && m.online, 'machine online');

  // Code updates: only Harness's own files, refused while an agent runs on the hub's machine.
  const upd = b => api('/api/update', 'POST', b);
  assert.equal((await upd({ files: { 'harness.db': 'eA==' } })).status, 400, 'never the db');
  assert.equal((await upd({ files: { '../x.js': 'eA==' } })).status, 400, 'never outside');
  assert.match((await (await upd({ files: { 'ui/x.txt': 'eA==' } })).json()).error, /agent\(s\) running on test-mac/);
  const okUpd = await (await upd({ files: { 'ui/x.txt': 'aGk=' }, force: true })).json();
  assert.deepEqual([okUpd.written, okUpd.restart], [1, false]);
  assert.equal(fs.readFileSync(path.join(__dirname, 'ui', 'x.txt'), 'utf8'), 'hi');
  fs.rmSync(path.join(__dirname, 'ui', 'x.txt'));

  // Unauthenticated posts are rejected.
  assert.equal((await fetch(hub + '/events', { method: 'POST', body: '{}' })).status, 401);

  // Hook never fails, even with no runner listening.
  execFileSync(process.execPath, [path.join(__dirname, 'hook.js')], { env: { ...env, HARNESS_RUNNER_PORT: '17999' }, input: '{}' });

  console.log('ok');
})().catch(err => { console.error(err); process.exitCode = 1; })
  .finally(() => { procs.forEach(p => p.kill()); tgServer.close(); fs.rmSync(dir, { recursive: true, force: true }); });
