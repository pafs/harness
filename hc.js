#!/usr/bin/env node
// `hc [claude args]`: Claude Code in this terminal, through the local runner's PTY, so the Harness
// app mirrors it (type in either). Without a runner it just runs plain `claude`.
// `hc new|attach|ls`: agents on any machine, through the hub (HARNESS_HUB or ~/.harness-hub).
// `hc sync now|status|takeover|handback`: the standby copy (M13), through the local runner.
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
      else pos.push(opts[i]);
    }
    if (pos.length > 2) die('usage: hc new [repo] [item] [--on machine] [--mode auto|ask] [-- prompt]');
    [b.repo, b.item] = pos;
    const l = await api('/api/launch', { ...b, prompt });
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
