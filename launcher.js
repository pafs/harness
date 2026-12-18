// Launcher (part of the runner): keeps a WebSocket to the hub, creates a git worktree per
// task, starts Claude Code in a PTY there and streams the terminal both ways.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const pty = require('node-pty');
const sdlc = require('./sdlc');
const timeline = require('./timeline');
const reports = require('./reports');

const home = os.homedir();
const ROOTS = (process.env.HARNESS_REPOS || path.join(home, 'projects'))
  .split(path.delimiter).filter(Boolean).map(r => path.resolve(r.replace(/^~(?=$|[\\/])/, home)));
const CLAUDE = process.env.HARNESS_CLAUDE
  || [path.join(home, '.claude', 'local', 'claude'), path.join(home, '.local', 'bin', 'claude'), path.join(home, '.local', 'bin', 'claude.exe')].find(f => fs.existsSync(f))
  || 'claude';
// Keys typed into Claude Code's permission dialog. ponytail: depends on the dialog layout
// ("1. Yes" first, Esc to refuse); if a Claude Code update changes it, change these.
const KEYS = { allow: '1', deny: '\x1b' };
// Each worktree is a new folder, so Claude asks whether to trust it ("No, exit" is selected first).
// I chose the repo when launching, so the launcher answers: Down to "Yes, I trust this folder", Enter.
// If that layout changes, the worst case is "No, exit": the launch fails visibly.
const TRUST_RE = /trust\s*this\s*folder/i, TRUST_KEYS = ['\x1b[B', '\r'];
// Session markers a parent Claude Code would leak into launched agents (they disable transcripts).
const STRIP_ENV = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'];

const LANE_MS = Number(process.env.HARNESS_LANE_MS || 10_000); // how often sdlc/ is re-read
const ptys = new Map(); // launch id -> pty
const work = new Map(); // launch id -> { cwd, item, last } for lane reports
const ITEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const git = (cwd, ...args) => new Promise((resolve, reject) =>
  execFile('git', ['-C', cwd, ...args], { timeout: 120_000 }, (err, out, errOut) =>
    (err ? reject(new Error(`git ${args[0]}: ${(errOut || err.message).trim()}`)) : resolve(out.trim()))));

const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// Repo name or path -> absolute repo dir, only inside HARNESS_REPOS (text may come from Telegram).
function resolveRepo(repo) {
  if (!repo || /[\0]/.test(repo)) throw new Error('repo required');
  const candidates = path.isAbsolute(repo) ? [path.resolve(repo)] : ROOTS.map(r => path.resolve(r, repo));
  const dir = candidates.find(d => ROOTS.some(r => inside(d, r) && d !== r) && fs.existsSync(path.join(d, '.git')));
  if (!dir) throw new Error(`repo "${repo}" not found under ${ROOTS.join(', ')}`);
  return dir;
}

// Git repos under HARNESS_REPOS for the New task picker, as paths relative to their root ("ws/repos/svc").
// ponytail: walks 3 levels deep (enough for workspace/repos/<submodule>), capped at 500.
function listRepos() {
  const out = [];
  const walk = (root, dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (dir !== root && entries.some(e => e.name === '.git')) out.push(path.relative(root, dir).split(path.sep).join('/'));
    if (depth >= 3 || out.length >= 500) return;
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(root, path.join(dir, e.name), depth + 1);
  };
  for (const r of ROOTS) walk(r, r, 0);
  return { roots: ROOTS, repos: [...new Set(out)].sort((a, b) => a.localeCompare(b)) };
}

// Fresh branch from the latest origin base, or reuse the task's existing worktree.
async function worktree(repoDir, item) {
  const wt = path.join(repoDir, '..', '.harness-wt', `${path.basename(repoDir)}-${item}`);
  const branch = `harness/${item}`;
  if (fs.existsSync(wt)) return { cwd: wt, branch };
  const remotes = (await git(repoDir, 'remote')).split('\n');
  let base = 'HEAD';
  if (remotes.includes('origin')) {
    await git(repoDir, 'fetch', 'origin');
    base = await git(repoDir, 'rev-parse', '--abbrev-ref', 'origin/HEAD').catch(() => 'origin/main');
  }
  const exists = await git(repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then(() => true, () => false);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  if (exists) await git(repoDir, 'worktree', 'add', wt, branch);
  else await git(repoDir, 'worktree', 'add', '-b', branch, wt, base);
  await submoduleWorktrees(repoDir, wt, branch);
  return { cwd: wt, branch };
}

// A workspace repo (service repos as submodules): give every submodule that's checked out in the main
// clone its own worktree on the same branch, from its latest origin, so one task can change several
// repos and open a PR in each. No re-clone: each is a worktree of the clone that's already there.
// ponytail: all checked-out submodules, not just the ones the task touches; a few seconds per task.
async function submoduleWorktrees(repoDir, wt, branch) {
  if (!fs.existsSync(path.join(repoDir, '.gitmodules'))) return;
  const out = await git(repoDir, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$').catch(() => '');
  const subs = out.split('\n').map(l => l.split(' ').slice(1).join(' ')).filter(p => p && fs.existsSync(path.join(repoDir, p, '.git')));
  await Promise.all(subs.map(async sub => {
    const src = path.join(repoDir, sub), dst = path.join(wt, sub);
    try {
      let base = 'HEAD';
      if ((await git(src, 'remote')).split('\n').includes('origin')) {
        await git(src, 'fetch', 'origin');
        base = await git(src, 'rev-parse', '--abbrev-ref', 'origin/HEAD').catch(() => 'origin/main');
      }
      const has = await git(src, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then(() => true, () => false);
      if (fs.existsSync(dst)) fs.rmdirSync(dst); // the empty folder the parent checkout left (throws if not empty)
      await git(src, 'worktree', 'add', ...(has ? [dst, branch] : ['-b', branch, dst, base]));
    } catch (err) { console.warn(`[runner] submodule ${sub}: ${err.message}`); }
  }));
}

const api = { reportLanes() {} }; // filled in by start()

function start({ hub, token, machine }) {
  let ws = null, backoff = 1000;
  const send = msg => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };

  async function launch({ id, repo, item, mode, prompt, cols = 120, rows = 32 }) {
    try {
      if (!ITEM_RE.test(item || '')) throw new Error('item must be letters, digits, . _ -');
      // No repo: a plain session in the first repos folder (C:\\projects, ~/projects), no worktree or branch.
      const { cwd, branch } = repo ? await worktree(resolveRepo(repo), item) : { cwd: ROOTS[0], branch: null };
      const args = [];
      if (mode === 'auto' || mode === 'ask') args.push('--permission-mode', mode === 'ask' ? 'default' : 'auto');
      if (prompt || repo) args.push(prompt || `/${sdlc.PLUGIN}:sdlc ${item}`);
      const env = { ...process.env, HARNESS_LAUNCH_ID: id };
      for (const k of STRIP_ENV) delete env[k];
      const p = pty.spawn(CLAUDE, args, { name: 'xterm-256color', cols, rows, cwd, env });
      ptys.set(id, p);
      work.set(id, { cwd, item, last: null });
      let early = '', trusted = false;
      p.onData(data => {
        send({ t: 'out', id, data });
        if (trusted || early.length > 200_000) return;
        early += data.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, ' ');
        if (TRUST_RE.test(early)) {
          trusted = true;
          TRUST_KEYS.forEach((k, i) => setTimeout(() => p.write(k), 300 + i * 300));
        }
      });
      p.onExit(({ exitCode }) => { reportLanes(); ptys.delete(id); work.delete(id); send({ t: 'exit', id, code: exitCode }); });
      send({ t: 'launched', id, cwd, branch });
      reportLanes();
    } catch (err) {
      send({ t: 'launch_failed', id, error: String(err.message || err) });
    }
  }

  // `hc`: Claude Code started from my own terminal, in its folder, through a PTY here, so the app
  // mirrors it. The terminal (client) and the app's viewers both type into the same PTY.
  const local = new Map(); // launch id -> { client, info } for hc sessions
  async function here({ client, cwd, args, cols, rows }) {
    const id = crypto.randomUUID();
    const branch = await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => null);
    const env = { ...process.env, HARNESS_LAUNCH_ID: id };
    for (const k of STRIP_ENV) delete env[k];
    let p;
    try { p = pty.spawn(CLAUDE, args, { name: 'xterm-256color', cols, rows, cwd, env }); } catch (err) {
      client.send(JSON.stringify({ t: 'exit', code: 1, error: String(err.message || err) }));
      return client.close();
    }
    const info = { t: 'adopted', id, cwd, branch, repo: path.basename(cwd), item: `hc-${id.slice(0, 4)}` };
    ptys.set(id, p);
    local.set(id, { client, info });
    const toClient = msg => client.readyState === 1 && client.send(JSON.stringify(msg));
    p.onData(data => { send({ t: 'out', id, data }); toClient({ t: 'out', data }); });
    p.onExit(({ exitCode }) => {
      ptys.delete(id); local.delete(id);
      send({ t: 'exit', id, code: exitCode });
      toClient({ t: 'exit', code: exitCode });
      client.close();
    });
    // ponytail: closing the terminal leaves Claude running; the app can still attach or Stop it.
    client.on('message', raw => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'input' && typeof m.data === 'string') p.write(m.data);
      else if (m.t === 'resize' && m.cols > 0 && m.rows > 0) p.resize(Math.min(m.cols, 500), Math.min(m.rows, 200));
    });
    send(info);
  }
  api.here = here;

  // Sends each launch's SDLC lane when it changed (or after a reconnect, when last is reset).
  function reportLanes() {
    for (const [id, w] of work) {
      let lane;
      try { lane = sdlc.lane(w.cwd, w.item); } catch (err) { lane = { error: String(err.message) }; }
      const s = JSON.stringify(lane);
      if (s !== w.last && ws && ws.readyState === 1) { w.last = s; send({ t: 'lane', id, lane }); }
    }
  }
  setInterval(reportLanes, LANE_MS).unref();
  api.reportLanes = reportLanes;

  function onMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    // The hub asks for a session's timeline or the list of recent sessions; transcripts live on this machine.
    // Scheduled-job reports live here too.
    const ASK = { repos: () => listRepos(), history: () => timeline.history(), timeline: () => timeline.build(timeline.resolve(m.file)),
      reports: () => reports.list(), report: () => reports.read(m.file) };
    if (Object.hasOwn(ASK, m.t)) {
      let data, error;
      try { data = ASK[m.t](); } catch (err) { error = String(err.message || err); }
      return send({ t: 'reply', req: m.req, data, error });
    }
    const p = ptys.get(m.id);
    if (m.t === 'launch') return launch(m);
    if (!p) return;
    if (m.t === 'input' && typeof m.data === 'string') p.write(m.data);
    else if (m.t === 'resize' && m.cols > 0 && m.rows > 0) p.resize(Math.min(m.cols, 500), Math.min(m.rows, 200));
    else if (m.t === 'answer' && KEYS[m.status]) {
      p.write(KEYS[m.status]);
      // A denial note becomes Claude's next instruction once the dialog has closed.
      if (m.status === 'deny' && m.note) setTimeout(() => p.write(String(m.note).replace(/[\r\n]+/g, ' ') + '\r'), 400);
    } else if (m.t === 'type' && typeof m.text === 'string') {
      // A reply to Claude's last message: one line, then Enter on its own so it isn't taken as a pasted newline.
      p.write(m.text.replace(/[\r\n]+/g, ' '));
      setTimeout(() => p.write('\r'), 150);
    } else if (m.t === 'kill') p.kill();
  }

  function connect() {
    const url = `${hub.replace(/^http/, 'ws')}/runner?machine=${encodeURIComponent(machine)}&token=${encodeURIComponent(token)}`;
    const sock = ws = new WebSocket(url);
    let retried = false;
    // Node's WebSocket fires only "error" (no "close") when the connect itself fails.
    const retry = () => {
      if (retried) return;
      retried = true;
      if (ws === sock) ws = null;
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 5000);
    };
    sock.onopen = () => {
      backoff = 1000;
      for (const { info } of local.values()) send(info); // hc sessions started while the hub was away
      send({ t: 'hello', ptys: [...ptys.keys()] });
      for (const w of work.values()) w.last = null;
      reportLanes();
    };
    sock.onmessage = ev => onMessage(ev.data);
    sock.onclose = retry;
    sock.onerror = retry;
  }
  connect();
}

// The runner calls this when a launched session stops, so its reply item names the current gate.
const refreshLanes = () => api.reportLanes();
const here = opts => api.here(opts);

module.exports = { start, resolveRepo, refreshLanes, listRepos, worktree, here };
