// Runner: one per machine. Takes hook events on localhost, adds machine + git branch,
// forwards them to the hub (buffering while it is unreachable) and sends a heartbeat.
// M4 adds PTY spawning and worktrees here.
const http = require('node:http');
const os = require('node:os');
const { execFile } = require('node:child_process');

const PORT = Number(process.env.HARNESS_RUNNER_PORT || 7801);
const HUB = (process.env.HARNESS_HUB || 'http://127.0.0.1:7800').replace(/\/$/, '');
const mirror = require('./mirror');
const hub = () => mirror.hubUrl() || HUB; // this machine's own hub after a takeover (M13)
const TOKEN = process.env.HARNESS_TOKEN || '';
const MACHINE = process.env.HARNESS_MACHINE || os.hostname();
const MAX_QUEUE = 5000;
const WAIT_MS = Number(process.env.HARNESS_WAIT_MIN || 60) * 60_000; // must stay below the hook timeout (install-hooks.js)

// Events the hub hasn't taken yet survive a runner restart in this file.
const path = require('node:path');
const fs = require('node:fs');
const QUEUE_FILE = path.join(__dirname, 'runner-queue.json');
let queue = [];
try { queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')); } catch {}
function saveQueue() {
  try { queue.length ? fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue)) : fs.rmSync(QUEUE_FILE, { force: true }); } catch {}
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { saveQueue(); process.exit(0); });
let flushing = false;

function branchOf(cwd) {
  return new Promise(resolve => {
    if (!cwd) return resolve(null);
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 2000 },
      (err, out) => resolve(err ? null : out.trim() || null));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const auth = TOKEN ? { authorization: `Bearer ${TOKEN}` } : {};

// Puts a risky tool call in the hub's queue and waits for my decision.
// Returns allow | deny | terminal | expired | unreachable.
async function approval(event, why, kind, cancel) {
  const cancelled = () => cancel.aborted;
  let id;
  try {
    const r = await fetch(hub() + '/api/queue', {
      method: 'POST', headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ machine: MACHINE, kind: kind === 'question' ? 'question' : 'policy', why, event }), signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`hub ${r.status}`);
    ({ id } = await r.json());
  } catch (err) {
    console.warn(`[runner] cannot queue approval: ${err.message}`);
    return { status: 'unreachable' };
  }
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline && !cancelled()) {
    try {
      const r = await fetch(`${hub()}/api/queue/${id}/wait?s=25`, { headers: auth, signal: AbortSignal.any([cancel, AbortSignal.timeout(35_000)]) });
      const item = await r.json();
      if (item.status && item.status !== 'pending') return item;
    } catch {
      if (cancelled()) break;
      await sleep(2000); // hub blip: keep waiting, the item is still in its queue
    }
  }
  const note = cancelled() ? 'agent cancelled the call' : 'no answer in time';
  await fetch(`${hub()}/api/queue/${id}/decide`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ status: 'expired', note }), signal: AbortSignal.timeout(5000),
  }).catch(() => {});
  return { status: 'expired', note };
}

function post(pathname, payload) {
  return fetch(hub() + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  }).then(r => { if (!r.ok) throw new Error(`hub ${r.status}`); });
}

async function flush() {
  if (flushing || !queue.length) return;
  flushing = true;
  try {
    while (queue.length) {
      const batch = queue.slice(0, 200);
      await post('/events', batch);
      queue.splice(0, batch.length);
    }
  } catch (err) {
    console.warn(`[runner] hub unreachable, ${queue.length} queued: ${err.message}`);
  } finally {
    saveQueue(); // ponytail: a crash loses events since the last flush (at most ~15 s)
    flushing = false;
  }
}

setInterval(() => {
  post('/heartbeat', { machine: MACHINE }).catch(() => {});
  flush();
}, 15_000);
post('/heartbeat', { machine: MACHINE }).catch(() => {});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s)); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/hook') {
    res.writeHead(204).end(); // answer the hook immediately; never slow the agent down
    let event;
    try { event = await readBody(req); } catch { return; }
    if (event.harness_launch && event.hook_event_name === 'Stop') {
      launcher.refreshLanes();
      const fp = launcher.prove(event.harness_launch);
      if (fp) event.harness_proving = fp; // the hub holds this Stop's reply until that proof is in
      const r = launcher.result(event.harness_launch);
      if (r !== undefined) event.harness_result = r; // a worker's result file (M17), checked by the hub
    }
    const branch = await branchOf(event.cwd);
    queue.push({ machine: MACHINE, ts: Date.now(), branch, event });
    if (queue.length > MAX_QUEUE) queue.shift();
    return flush();
  }
  if (req.method === 'POST' && req.url === '/decide') {
    let b;
    try { b = await readBody(req); } catch { res.writeHead(400); return res.end(); }
    const cancel = new AbortController();
    res.on('close', () => { if (!res.writableFinished) cancel.abort(); }); // hook killed or call interrupted
    const result = await approval(b.event, b.why, b.kind, cancel.signal);
    if (!cancel.signal.aborted) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); }
    return;
  }
  // `hc sync now | status | takeover | handback` (M13). Like /attach, nothing that sends an Origin.
  const mc = req.method === 'POST' && !req.headers.origin && req.url.match(/^\/mirror\/(\w+)$/);
  if (mc && Object.hasOwn(mirror.commands, mc[1])) {
    const out = await mirror.commands[mc[1]]().then(r => [200, r], err => [409, { error: String(err.message || err) }]);
    res.writeHead(out[0], { 'content-type': 'application/json' });
    return res.end(JSON.stringify(out[1]));
  }
  res.writeHead(404); res.end();
}).listen(PORT, '127.0.0.1', () => console.log(`[runner] ${MACHINE} on 127.0.0.1:${PORT} -> ${HUB}`));

// hc.js attaches here to run Claude Code in this folder through a PTY the app can mirror.
// Web pages can open WebSockets to localhost too, so anything that sends an Origin is refused.
const attach = new (require('ws').WebSocketServer)({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://localhost');
  let opts;
  try {
    const cwd = u.searchParams.get('cwd'), args = JSON.parse(u.searchParams.get('args') || '[]');
    if (req.headers.origin || u.pathname !== '/attach') throw new Error('refused');
    if (!path.isAbsolute(cwd || '') || !fs.statSync(cwd).isDirectory()) throw new Error('bad cwd');
    if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) throw new Error('bad args');
    opts = { cwd, args, cols: Number(u.searchParams.get('cols')) || 120, rows: Number(u.searchParams.get('rows')) || 32 };
  } catch {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  attach.handleUpgrade(req, socket, head, client => launcher.here({ client, ...opts }));
});

const launcher = require('./launcher');
launcher.start({ hub, token: TOKEN, machine: MACHINE });
mirror.start({ hub: HUB, token: TOKEN, machine: MACHINE, reconnect: launcher.reconnect });
