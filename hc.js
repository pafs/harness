#!/usr/bin/env node
// `hc [claude args]`: Claude Code in this terminal, through the local runner's PTY, so the Harness
// app mirrors it (type in either). Without a runner it just runs plain `claude`.
// `hc new|attach|ls`: agents on any machine, through the hub (HARNESS_HUB or ~/.harness-hub).
// `hc sync now|status|takeover|handback`: the standby copy (M13), through the local runner.
// `hc run|wait|capture|send|key|events`: scripts drive terminals (M14), through the hub.
// `hc plan|children|verdict`, `hc result --json`: an orchestrator and its workers (M17).
const WebSocket = require('ws');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = Number(process.env.HARNESS_RUNNER_PORT || 7801);
const args = process.argv.slice(2);
const { stdin, stdout } = process;
const size = () => ({ cols: stdout.columns || 120, rows: stdout.rows || 32 });
const DETACH = '\x1d'; // ctrl+]

const home = f => { try { return fs.readFileSync(path.join(os.homedir(), f), 'utf8').trim(); } catch { return ''; } };
// After a takeover (M13) this machine runs its own hub; its address is in the standby state.
const mirrorHub = () => { try { const s = JSON.parse(fs.readFileSync(path.join(process.env.HARNESS_MIRROR_DIR || path.join(os.homedir(), '.harness-mirror'), 'state.json'), 'utf8')); return s.primary === s.self && s.hub; } catch { return ''; } };
const HUB = (mirrorHub() || process.env.HARNESS_HUB || home('.harness-hub') || 'http://127.0.0.1:7800').replace(/\/$/, '');
const TOKEN = process.env.HARNESS_TOKEN || home('.harness-token');
const die = msg => { console.error(`hc: ${msg}`); process.exit(1); };
async function api(url, body) {
  const res = await fetch(HUB + url, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${TOKEN}` },
    body: body && JSON.stringify(body) }).catch(err => die(`hub ${HUB} unreachable: ${err.cause?.code || err.message}`));
  const j = await res.json().catch(() => ({}));
  if (!res.ok) die(j.error || `hub answered ${res.status}`);
  return j;
}

// Raw terminal <-> a socket. send(data) / sendSize() frame it for the other side; ctrl+] detaches.
function pipe(ws, { send, sendSize, onMessage, onClose, detach }) {
  ws.on('open', () => {
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', data => {
      const i = detach ? data.indexOf(DETACH) : -1;
      if (i >= 0) { if (i) send(data.slice(0, i)); return ws.close(); }
      send(data);
    });
    stdout.on('resize', sendSize);
    sendSize();
  });
  ws.on('message', onMessage);
  ws.on('close', (code, reason) => {
    if (stdin.isTTY) stdin.setRawMode(false);
    onClose(code, String(reason));
  });
}

async function attach(id, title) {
  const ws = new WebSocket(`${HUB.replace(/^http/, 'ws')}/term?id=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  ws.on('error', err => die(`attach: ${err.message}`));
  console.error(`hc: attached to ${title} (ctrl+] detaches, the agent keeps running)`);
  pipe(ws, {
    detach: true,
    send: data => ws.send(JSON.stringify({ t: 'input', data })),
    sendSize: () => ws.send(JSON.stringify({ t: 'resize', ...size() })),
    onMessage: raw => stdout.write(String(raw)),
    onClose: (code, reason) => { console.error(`\r\nhc: detached${reason ? ` (${reason})` : ''}`); process.exit(0); },
  });
}

// "T-1", "demo T-1" or an id prefix, the way the hub's /logs finds a launch.
function find(launches, words) {
  const all = [...launches].sort((a, b) => (b.status === 'running') - (a.status === 'running') || b.created - a.created);
  const [w0, w1] = words.map(w => w.toLowerCase());
  return all.find(l => l.item.toLowerCase() === (w1 || w0) && (!w1 || l.repo.toLowerCase() === w0))
    || (!w1 && all.find(l => l.id.startsWith(w0))) || null;
}

// For `hc key`: key names -> what the terminal receives.
const KEYS = { enter: '\r', esc: '\x1b', escape: '\x1b', tab: '\t', backspace: '\x7f', space: ' ',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', home: '\x1b[H', end: '\x1b[F' };
function keyOf(name) {
  const k = String(name).toLowerCase(), m = k.match(/^ctrl\+(.)$/);
  if (m) return String.fromCharCode(m[1].toUpperCase().charCodeAt(0) & 0x1f);
  if (Object.hasOwn(KEYS, k)) return KEYS[k];
  die(`unknown key "${name}": ctrl+<key>, ${Object.keys(KEYS).join(', ')}`);
}
const ms = t => { const m = String(t).match(/^(\d+(?:\.\d+)?)(s|m|h)?$/); if (!m) die(`bad duration "${t}" (30s, 10m, 1h)`); return m[1] * { s: 1e3, m: 6e4, h: 36e5 }[m[2] || 's']; };
const strip = s => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]/g, '').replace(/\r(?!\n)/g, '');
// A launch by id prefix or label/item, running ones first.
async function launchOf(word) {
  if (!word) die('which launch? an id prefix or a label');
  const l = find((await api('/api/snapshot')).launches, [word]);
  return l || die(`no launch matches "${word}"`);
}
// Flags before `--`, the rest after it.
function parse(rest, flags) {
  const dash = rest.indexOf('--'), opts = dash >= 0 ? rest.slice(0, dash) : rest, after = dash >= 0 ? rest.slice(dash + 1) : [], pos = [], o = {};
  for (let i = 0; i < opts.length; i++) {
    if (flags.bool?.includes(opts[i])) o[opts[i].slice(2)] = true;
    else if (flags.value?.includes(opts[i])) o[opts[i].slice(2)] = opts[++i];
    else pos.push(opts[i]);
  }
  return { o, pos, after };
}

const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; };
// node:http, not fetch: a first copy can take longer than fetch waits for an answer.
function mirror(cmd) {
  const req = require('node:http').request(`http://127.0.0.1:${PORT}/mirror/${cmd}`, { method: 'POST' }, res => {
    let s = '';
    res.on('data', c => { s += c; });
    res.on('end', () => {
      let j = {};
      try { j = JSON.parse(s); } catch {}
      if (res.statusCode !== 200) die(j.error || `runner answered ${res.statusCode}`);
      console.log(j.text);
    });
  });
  req.on('error', () => die(`no runner on port ${PORT}`));
  req.end();
}
const commands = {
  sync: ([what]) => (what === 'now' ? mirror('now') : die('usage: hc sync now')),
  status: () => mirror('status'),
  takeover: () => mirror('takeover'),
  handback: () => mirror('handback'),
  async run(rest) {
    const { o, after } = parse(rest, { value: ['--on', '--label', '--cwd'] });
    if (!after.length) die('usage: hc run [--on machine] [--label name] [--cwd dir] -- <command> [args]');
    const l = await api('/api/launch', { machine: o.on, label: o.label, cwd: o.cwd, command: after });
    console.log(`${l.id}  ${l.item}  on ${l.machine}`);
  },
  async wait(rest) { // exits with the command's exit code, or 1 on timeout; --idle: until an agent stops for a prompt
    const { o, pos } = parse(rest, { value: ['--for'], bool: ['--idle'] });
    const l = await launchOf(pos[0]), end = o.for ? Date.now() + ms(o.for) : Infinity;
    for (let cur = l; ;) {
      if (!['starting', 'running'].includes(cur.status)) process.exit(cur.code ?? 1);
      if (o.idle && cur.idle) process.exit(0);
      if (Date.now() >= end) { console.error(`hc: ${l.item} still ${cur.status} after ${o.for}`); process.exit(1); }
      cur = await api(`/api/launch/${l.id}/wait?s=${Math.max(1, Math.min(55, Math.ceil((end - Date.now()) / 1000)))}${o.idle ? '&idle=1' : ''}`);
    }
  },
  async capture(rest) {
    const { o, pos } = parse(rest, { bool: ['--trim'] });
    const l = await launchOf(pos[0]);
    const r = await fetch(`${HUB}/api/launch/${l.id}/buffer`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(err => die(err.message));
    const text = await r.text();
    stdout.write(o.trim ? strip(text).replace(/\s+$/, '') + '\n' : text);
  },
  async send(rest) {
    const { o, pos } = parse(rest, { bool: ['--submit'] });
    if (pos.length < 2) die("usage: hc send [--submit] <id|label> 'text'");
    const l = await launchOf(pos[0]);
    await api(`/api/launch/${l.id}/send`, { text: pos.slice(1).join(' '), submit: !!o.submit });
  },
  async result(rest) { // what an agent said last; --json: a worker's result file as the hub checked it
    const { o, pos } = parse(rest, { bool: ['--json'] });
    const l = await launchOf(pos[0]);
    if (o.json) return console.log(JSON.stringify(await api(`/api/launch/${l.id}/result?json=1`), null, 2));
    console.log((await api(`/api/launch/${l.id}/result`)).last || '(no message yet)');
  },
  async plan([file]) { // an orchestrator's workers, as one item for me to approve
    if (!file) die('usage: hc plan <plan.json>   ({"workers": [{"item", "repo", "prompt", "checks"?, "model"?}], "parallel"?})');
    let plan;
    try { plan = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { die(`${file}: ${err.message}`); }
    const r = await api('/api/plan', Array.isArray(plan) ? { workers: plan } : plan);
    console.log(`plan #${r.id} with ${r.workers} worker(s) waits for approval. End your turn: the hub types the answer, and each result, into this terminal.`);
  },
  async children(rest) { // an orchestrator's workers: yours, or those of <id|item>
    const { o, pos } = parse(rest, { bool: ['--json'] });
    const id = pos[0] ? (await launchOf(pos[0])).id : process.env.HARNESS_LAUNCH_ID || die('which launch? an id prefix or a label');
    const list = await api(`/api/launch/${id}/children`);
    if (o.json) return console.log(JSON.stringify(list, null, 2));
    for (const c of list) console.log([c.item.padEnd(24), c.status.padEnd(8), (c.verdict || '–').padEnd(8), (c.decision || '–').padEnd(7),
      `rounds ${c.rounds}/${c.review}`, c.cwd || ''].join('  '));
    if (!list.length) console.log('no children');
  },
  async verdict([word, decision, ...note]) { // the orchestrator's decision on a worker's result
    if (!['accept', 'reject'].includes(decision)) die("usage: hc verdict <id|item> accept|reject ['reason']");
    const l = await launchOf(word), r = await api(`/api/launch/${l.id}/verdict`, { decision, note: note.join(' ') });
    console.log(r.sentBack ? `${l.item}: rejected, sent back to the worker` : `${l.item}: ${decision}ed`);
  },
  async key([word, ...names]) {
    if (!names.length) die('usage: hc key <id|label> <key> [key...]   (ctrl+c, enter, esc, up, ...)');
    const l = await launchOf(word);
    await api(`/api/launch/${l.id}/send`, { data: names.map(keyOf).join('') });
  },
  async events(rest) { // one line per status change, until interrupted
    const { o } = parse(rest, { bool: ['--json'] });
    const r = await fetch(`${HUB}/api/events`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(err => die(err.message));
    if (!r.ok) die(`hub answered ${r.status}`);
    let buf = '';
    for await (const chunk of r.body) {
      buf += Buffer.from(chunk).toString();
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const p of parts) {
        const line = p.split('\n').find(x => x.startsWith('data: '));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        console.log(o.json ? JSON.stringify(ev) : `${new Date(ev.at).toTimeString().slice(0, 8)}  ${ev.type.padEnd(6)} ${ev.status.padEnd(8)} ${ev.repo} ${ev.item} on ${ev.machine}${ev.type === 'done' ? ` (code ${ev.code ?? '–'})` : ''}`);
      }
    }
  },
  async ls() {
    const { launches, machines } = await api('/api/snapshot');
    const on = new Set(machines.filter(m => m.connected).map(m => m.name));
    for (const l of launches) console.log([l.id.slice(0, 8), l.status.padEnd(8), `${l.machine}${on.has(l.machine) ? '' : ' (offline)'}`.padEnd(18),
      `${l.repo} ${l.item}`.padEnd(32), ago(l.updated)].join('  '));
    if (!launches.length) console.log('no launches');
  },
  async attach(words) {
    if (!words.length) die('usage: hc attach <id|item|repo item>');
    const l = find((await api('/api/snapshot')).launches, words);
    if (!l) die(`no launch matches "${words.join(' ')}"`);
    attach(l.id, `${l.repo} ${l.item} on ${l.machine}`);
  },
  async new(rest) {
    const dash = rest.indexOf('--');
    const prompt = dash >= 0 ? rest.slice(dash + 1).join(' ') : undefined;
    const opts = dash >= 0 ? rest.slice(0, dash) : rest, pos = [], b = {};
    for (let i = 0; i < opts.length; i++) {
      if (opts[i] === '--on') b.machine = opts[++i];
      else if (opts[i] === '--mode') b.mode = opts[++i];
      else if (opts[i] === '--model') b.model = opts[++i];
      else if (opts[i] === '--detach') b.detach = true;
      else if (opts[i] === '--orchestrate') b.orchestrate = true;
      else pos.push(opts[i]);
    }
    if (pos.length > 2) die('usage: hc new [repo] [item] [--on machine] [--mode auto|ask] [--model m] [--orchestrate] [--detach] [-- prompt]');
    [b.repo, b.item] = pos;
    const { detach, ...req } = b;
    const l = await api('/api/launch', { ...req, prompt });
    if (detach) return console.log(`${l.id}  ${l.repo} ${l.item}  on ${l.machine}`); // for scripts and agents: hc wait, hc result
    attach(l.id, `${l.repo} ${l.item} on ${l.machine}`);
  },
};

if (commands[args[0]]) commands[args[0]](args.slice(1));
else {
  const q = new URLSearchParams({ cwd: process.cwd(), args: JSON.stringify(args), ...size() });
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/attach?${q}`);
  let opened = false, code = 0;
  ws.on('open', () => { opened = true; });
  pipe(ws, {
    send: data => ws.send(JSON.stringify({ t: 'input', data })),
    sendSize: () => ws.send(JSON.stringify({ t: 'resize', ...size() })),
    onMessage: raw => {
      const m = JSON.parse(raw);
      if (m.t === 'out') stdout.write(m.data);
      else if (m.t === 'exit') { code = m.code; if (m.error) console.error(`hc: ${m.error}`); }
    },
    onClose: () => { if (opened) process.exit(code); },
  });
  ws.on('error', () => {
    if (opened) return;
    const p = require('node:child_process').spawn(process.env.HARNESS_CLAUDE || 'claude', args, { stdio: 'inherit' });
    p.on('exit', c => process.exit(c ?? 1));
  });
}
