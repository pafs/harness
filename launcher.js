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
const verify = require('./verify');
const mirror = require('./mirror');
const ptyhost = require('./ptyhost');
const net = require('node:net');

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
// I chose the repo when launching, so the launcher answers: Down to "Yes, I trust this folder"
// ("Yes, I trust this repository" in newer Claude Code), Enter.
// If that layout changes, the worst case is "No, exit": the launch fails visibly.
const TRUST_RE = /trust\s*this\s*(folder|repository)/i, TRUST_KEYS = ['\x1b[B', '\r'];
// Session markers a parent Claude Code would leak into launched agents (they disable transcripts).
const STRIP_ENV = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'];

const LANE_MS = Number(process.env.HARNESS_LANE_MS || 10_000); // how often sdlc/ is re-read
const ptys = new Map(); // launch id -> pty
const work = new Map(); // launch id -> { cwd, item, last, proof, proving } for lane reports
const ITEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BUFFER = 256 * 1024;
const bufs = new Map(); // launch id -> recent output, for the hub after it (or this runner) restarts

// Terminals live in ptyhost (M12), so a runner restart doesn't end them. With HARNESS_PTYHOST=off, or
// when it can't be started, they live in this process as before (a runner restart ends them).
const host = { sock: null, ok: false, procs: new Map() }; // procs: id -> proxy with node-pty's API
const hostSend = m => { if (host.sock && !host.sock.destroyed) host.sock.write(JSON.stringify(m) + '\n'); };
function hostPty(id, file, args, opts, meta) {
  const data = [], exit = [];
  const p = { pid: null, write: d => hostSend({ t: 'write', id, data: d }), resize: (cols, rows) => hostSend({ t: 'resize', id, cols, rows }),
    kill: () => hostSend({ t: 'kill', id }), onData: cb => data.push(cb), onExit: cb => exit.push(cb),
    emitData: d => data.forEach(cb => cb(d)), emitExit: code => exit.forEach(cb => cb({ exitCode: code })) };
  host.procs.set(id, p);
  if (file) hostSend({ t: 'spawn', id, file, args, opts, meta });
  return p;
}
const spawnPty = (id, file, args, opts, meta) => (host.ok ? hostPty(id, file, args, opts, meta) : pty.spawn(file, args, opts));
function onHost(m) {
  const p = host.procs.get(m.id);
  if (!p) return;
  if (m.t === 'data') p.emitData(m.data);
  else if (m.t === 'spawned') p.pid = m.pid;
  else if (m.t === 'exit') {
    host.procs.delete(m.id);
    if (m.error) console.warn(`[runner] ${m.id}: ${m.error}`);
    p.emitExit(m.code);
  }
}
// Resolves with ptyhost's list ({ ptys, exited }) once connected, or null when the terminals stay here.
function connectHost() {
  if (process.env.HARNESS_PTYHOST === 'off') return Promise.resolve(null);
  return new Promise(resolve => {
    let started = false, tries = 0, restarted = false;
    const attempt = () => {
      const sock = net.connect(ptyhost.sockPath());
      let rest = '', listed = false;
      sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(JSON.stringify({ t: 'attach' }) + '\n'));
      sock.on('data', d => {
        const lines = (rest + d).split('\n');
        rest = lines.pop();
        for (const l of lines) {
          let m;
          try { m = JSON.parse(l); } catch { continue; }
          if (listed) { onHost(m); continue; }
          listed = true;
          if (m.version !== ptyhost.VERSION && !m.ptys.length && !restarted) { // an idle ptyhost from older code
            restarted = true; started = false;
            sock.write(JSON.stringify({ t: 'quit' }) + '\n');
            sock.destroy();
            return setTimeout(attempt, 300);
          }
          host.sock = sock; host.ok = true;
          resolve(m);
        }
      });
      sock.on('error', () => {
        if (listed) return;
        if (!started) {
          started = true;
          require('node:child_process').spawn(process.execPath, [path.join(__dirname, 'ptyhost.js')],
            { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        }
        if (++tries > 25) { console.warn('[runner] ptyhost did not start: terminals live in the runner'); return resolve(null); }
        setTimeout(attempt, 200);
      });
      // ponytail: if ptyhost itself dies, its terminals died too; new ones live in the runner until it restarts.
      sock.on('close', () => {
        if (host.sock !== sock) return;
        host.sock = null; host.ok = false;
        console.warn('[runner] lost ptyhost: its terminals ended');
        for (const id of [...host.procs.keys()]) onHost({ t: 'exit', id, code: 1, error: 'ptyhost exited' });
      });
    };
    attempt();
  });
}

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
// One at a time per repo: git locks the repo's config while it adds a worktree, so two launches
// started together (an orchestrator's workers, M17) would fail on "could not lock config file".
const repoLocks = new Map();
function worktree(repoDir, item) {
  const next = (repoLocks.get(repoDir) || Promise.resolve()).then(() => addWorktree(repoDir, item));
  repoLocks.set(repoDir, next.catch(() => {}));
  return next;
}
async function addWorktree(repoDir, item) {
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

// The judge (M10): a separate, read-only headless Claude in the worktree. Its fresh context never saw
// the agent's reasoning; it reads the task and the code and says whether the contracts capture the task.
// Its hooks point at a dead port, so it never shows up as a session or waits on the queue.
const JUDGE = `You are reviewing finished work in this folder, as an independent judge. Read the task below, any TASK.md or
sdlc/specs/SPEC-*.md, and the code with its requires/ensures (or its tests). Decide whether the contracts or tests capture what
the task asks for, and whether something obviously important is missing (edge cases, authorization, inputs the spec never
mentions). Do not change anything. Reply with only this JSON, nothing else:
{"verdict": "pass" | "concerns" | "fail", "findings": ["one short sentence per finding"]}

The task:
`;
function judge({ cwd, task, model }) {
  const dir = path.resolve(String(cwd || ''));
  if (!ROOTS.some(r => inside(dir, r)) || !fs.existsSync(dir)) throw new Error('judge: folder outside HARNESS_REPOS');
  const env = { ...process.env, HARNESS_RUNNER_PORT: '9' };
  for (const k of [...STRIP_ENV, 'HARNESS_LAUNCH_ID', 'HARNESS_TOKEN']) delete env[k];
  const args = ['-p', JUDGE + String(task || '(no task text; use TASK.md or the spec)').slice(0, 8000), '--output-format', 'json',
    '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch'];
  if (model) args.push('--model', String(model));
  return new Promise(resolve => execFile(CLAUDE, args, { cwd: dir, env, timeout: 300_000, maxBuffer: 10e6 }, (err, out) => {
    let r = {};
    try { r = JSON.parse(out); } catch {}
    let v = null;
    try { v = JSON.parse(String(r.result || '').match(/\{[\s\S]*\}/)[0]); } catch {}
    const verdict = ['pass', 'concerns', 'fail'].includes(v?.verdict) ? v.verdict : 'error';
    resolve({ verdict, findings: Array.isArray(v?.findings) ? v.findings.map(String).slice(0, 20) : verdict === 'error' ? [String(err?.message || r.result || 'no verdict').slice(0, 300)] : [],
      cost: Number(r.total_cost_usd) || 0 });
  }));
}

// Status from what a program prints (M16): a bell or an OSC 9 / 777 notification means it waits for me,
// printing again means it works; OSC 0 / 2 is its title. Returns a function to feed its output, which
// calls report({ state, text, title }) on each change. OSC 9;4 (a progress bar, ConEmu) is not a notification.
function progStatus(report) {
  let tail = '', cur = { state: 'working', text: null, title: null };
  const set = next => {
    const n = { ...cur, ...next };
    if (n.state !== cur.state || n.text !== cur.text || n.title !== cur.title) { cur = n; report(n); }
  };
  return data => {
    let s = tail + data;
    tail = '';
    const open = s.lastIndexOf('\x1b]');
    if (open >= 0 && !/\x07|\x1b\\/.test(s.slice(open))) { tail = s.slice(open, open + 1024); s = s.slice(0, open); } // split across chunks
    let note = null, title = cur.title;
    const rest = s.replace(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g, (_, n, body) => {
      if (n === '0' || n === '2') title = body.slice(0, 200);
      else if (n === '9' && !/^4;/.test(body)) note = body.slice(0, 300);
      else if (n === '777') { const [, t = '', b = ''] = body.split(';'); note = [t, b].filter(Boolean).join(': ').slice(0, 300) || 'notification'; }
      return '';
    });
    if (note != null || rest.includes('\x07')) return set({ state: 'waiting', text: note || 'bell', title });
    const printed = rest.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b[()][A-Z0-9]|\x1b[=>]/g, '').trim();
    set(printed && cur.state === 'waiting' ? { state: 'working', text: null, title } : { title });
  };
}

const api = { reportLanes() {}, verify() { return false; } }; // filled in by start()
// A launch's .harness/result.json (M17), read at each Stop for the hub's check: its text, null when there
// is none, undefined for a launch this runner doesn't know. Past 64 KB it's cut, and the hub refuses it.
function result(id) {
  const w = work.get(id);
  if (!w) return undefined;
  try { return fs.readFileSync(path.join(w.cwd, '.harness', 'result.json'), 'utf8').slice(0, 65537); } catch { return null; }
}

// hub: a function, since a takeover (M13) moves the runner to this machine's own hub.
function start({ hub, token, machine }) {
  let ws = null, backoff = 1000;
  // What a launched agent gets (M15): its own hub token (a.<id>.<HMAC>; the hub refuses it for decisions,
  // updates and the like) instead of mine, and where hc.js is, for the harness-hc skill.
  const agentEnv = id => {
    const env = { ...process.env, HARNESS_LAUNCH_ID: id, HARNESS_HC: path.join(__dirname, 'hc.js'), HARNESS_HUB: hub(),
      HARNESS_TOKEN: token ? `a.${id}.${require('node:crypto').createHmac('sha256', token).update(id).digest('hex').slice(0, 32)}` : '' };
    for (const k of STRIP_ENV) delete env[k];
    return env;
  };
  api.reconnect = () => ws?.close();
  const send = msg => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const out = (id, data) => { bufs.set(id, ((bufs.get(id) || '') + data).slice(-BUFFER)); send({ t: 'out', id, data }); };
  const ended = id => { ptys.delete(id); work.delete(id); bufs.delete(id); };
  // Terminals that outlived the last runner: adopted as they are; their exits while it was away go to the hub first.
  const pendingExits = [];
  const ready = connectHost().then(list => {
    if (!list) return;
    pendingExits.push(...list.exited);
    for (const x of list.ptys) {
      const p = hostPty(x.id);
      p.pid = x.pid;
      bufs.set(x.id, x.buffer);
      ptys.set(x.id, p);
      if (x.meta.kind === 'launch') work.set(x.id, { cwd: x.meta.cwd, item: x.meta.item, last: null });
      p.onData(data => out(x.id, data));
      p.onExit(({ exitCode }) => { reportLanes(); ended(x.id); send({ t: 'exit', id: x.id, code: exitCode }); });
    }
    if (list.ptys.length) console.log(`[runner] ptyhost: ${list.ptys.length} terminal(s) carried over`);
  });

  // resume: a session id to carry on (`claude --resume`) in the launch's folder, after a pause or a reboot.
  async function launch({ id, repo, item, mode, prompt, model, resume, command, cwd: dir, cols = 120, rows = 32 }) {
    try {
      if (!ITEM_RE.test(item || '')) throw new Error('item must be letters, digits, . _ -');
      if (command) return runCommand({ id, item, command, dir, cols, rows });
      // No repo: a plain session in the first repos folder (C:\\projects, ~/projects), no worktree or branch.
      const { cwd, branch } = repo ? await worktree(resolveRepo(repo), item) : { cwd: ROOTS[0], branch: null };
      const args = [];
      if (mode === 'auto' || mode === 'ask') args.push('--permission-mode', mode === 'ask' ? 'default' : 'auto');
      if (model) args.push('--model', model);
      if (resume) args.push('--resume', String(resume));
      else if (prompt || repo) args.push(prompt || `/${sdlc.PLUGIN}:sdlc ${item}`);
      const env = agentEnv(id);
      const p = spawnPty(id, CLAUDE, args, { name: 'xterm-256color', cols, rows, cwd, env }, { kind: 'launch', cwd, item });
      ptys.set(id, p);
      work.set(id, { cwd, item, last: null });
      if (repo) excludeHarness(work.get(id)).catch(() => {}); // .harness/result.json (M17) is never committed either
      let early = '', trusted = false;
      p.onData(data => {
        out(id, data);
        if (trusted || early.length > 200_000) return;
        early += data.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, ' ');
        if (TRUST_RE.test(early)) {
          trusted = true;
          TRUST_KEYS.forEach((k, i) => setTimeout(() => p.write(k), 300 + i * 300));
        }
      });
      p.onExit(({ exitCode }) => { reportLanes(); ended(id); send({ t: 'exit', id, code: exitCode }); });
      send({ t: 'launched', id, cwd, branch });
      reportLanes();
    } catch (err) {
      send({ t: 'launch_failed', id, error: String(err.message || err) });
    }
  }

  // `hc run` (M14): any program in a terminal, in a folder under HARNESS_REPOS. ponytail: no shell, so
  // a builtin or a pipeline needs `sh -c '...'` (or `cmd /c ...` on Windows).
  // node-pty on Windows starts a program only by its file name (cmd.exe, npm.cmd), so a bare "cmd" or
  // "npm" is looked up on PATH with PATHEXT here, the way a shell would.
  function which(file, env) {
    if (process.platform !== 'win32' || path.extname(file) || /[\\/]/.test(file)) return file;
    const exts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    for (const dir of (env.PATH || env.Path || '').split(';').filter(Boolean))
      for (const ext of exts) if (fs.existsSync(path.join(dir, file + ext))) return path.join(dir, file + ext);
    return file;
  }
  function runCommand({ id, item, command, dir, cols, rows }) {
    const cwd = dir ? path.resolve(ROOTS[0], dir) : ROOTS[0];
    if (!ROOTS.some(r => inside(cwd, r)) || !fs.existsSync(cwd)) throw new Error(`cwd ${cwd} is not a folder under ${ROOTS.join(', ')}`);
    const env = agentEnv(id);
    const p = spawnPty(id, which(command[0], env), command.slice(1), { name: 'xterm-256color', cols, rows, cwd, env }, { kind: 'command', cwd, item });
    ptys.set(id, p);
    const status = progStatus(st => send({ t: 'activity', id, ...st }));
    p.onData(data => { out(id, data); status(data); });
    p.onExit(({ exitCode }) => { ended(id); send({ t: 'exit', id, code: exitCode }); });
    send({ t: 'launched', id, cwd, branch: null });
  }

  // `hc`: Claude Code started from my own terminal, in its folder, through a PTY here, so the app
  // mirrors it. The terminal (client) and the app's viewers both type into the same PTY.
  const local = new Map(); // launch id -> { client, info } for hc sessions
  async function here({ client, cwd, args, cols, rows }) {
    const id = crypto.randomUUID();
    const branch = await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => null);
    const env = agentEnv(id);
    let p;
    try { p = spawnPty(id, CLAUDE, args, { name: 'xterm-256color', cols, rows, cwd, env }, { kind: 'here', cwd }); } catch (err) {
      client.send(JSON.stringify({ t: 'exit', code: 1, error: String(err.message || err) }));
      return client.close();
    }
    const info = { t: 'adopted', id, cwd, branch, repo: path.basename(cwd), item: `hc-${id.slice(0, 4)}` };
    ptys.set(id, p);
    local.set(id, { client, info });
    const toClient = msg => client.readyState === 1 && client.send(JSON.stringify(msg));
    p.onData(data => { out(id, data); toClient({ t: 'out', data }); });
    p.onExit(({ exitCode }) => {
      ended(id); local.delete(id);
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
  // A proof result rides along as the PROVE stage, also for launches with no sdlc/ folder.
  function reportLanes() {
    for (const [id, w] of work) {
      let lane;
      try { lane = sdlc.lane(w.cwd, w.item); } catch (err) { lane = { error: String(err.message) }; }
      if (w.proof && !lane?.error) {
        lane = lane || { n: null, proofOnly: true, stages: {}, milestones: [] };
        lane.stages.PROVE = { status: w.proof.status === 'passed' ? 'approved' : w.proof.status };
        lane.proof = w.proof;
      }
      const s = JSON.stringify(lane);
      if (s !== w.last && ws && ws.readyState === 1) { w.last = s; send({ t: 'lane', id, lane }); }
    }
  }
  setInterval(reportLanes, LANE_MS).unref();
  api.reportLanes = reportLanes;

  // Runs the proof checkers when the launch's provable files changed since the last run.
  // Returns the fingerprint of the files whose result is on its way, or null when none is.
  // A Stop during a run on other files marks that run stale, and it runs again after.
  // ponytail: no cap on concurrent runs across launches; cap per runner if CPU contention hurts.
  function proveLaunch(id) {
    const w = work.get(id);
    if (!w) return null;
    let p;
    try { p = verify.plan(w.cwd); } catch (err) { console.warn(`[runner] verifiers.json: ${err.message}`); return null; }
    if (!p) return null;
    if (w.proving) {
      if (p.fingerprint !== w.proof?.fingerprint) w.again = true;
      return p.fingerprint;
    }
    if (p.fingerprint === w.proof?.fingerprint) return null;
    w.proving = true;
    w.proof = { ...w.proof, status: 'running', fingerprint: p.fingerprint };
    reportLanes();
    verify.run(w.cwd, p).then(r => r, err => ({ status: 'error', proved: 0, failed: 0, timeout: 0, obligations: [], output: String(err.message) }))
      .then(r => {
        w.proving = false;
        if (!work.has(id)) return;
        w.proof = r || null;
        writeReport(w).catch(err => console.warn(`[runner] proof report: ${err.message}`));
        reportLanes();
        if (w.again) { w.again = false; proveLaunch(id); }
      });
    return p.fingerprint;
  }

  // .harness/proof.md in the worktree: what the agent reads after a failed proof (the hub types
  // only one line). Git ignores .harness/ through the repo's info/exclude, so it's never committed.
  async function excludeHarness(w) {
    if (w.excluded) return;
    const exclude = path.resolve(w.cwd, await git(w.cwd, 'rev-parse', '--git-path', 'info/exclude'));
    const has = fs.existsSync(exclude) && fs.readFileSync(exclude, 'utf8').split(/\r?\n/).includes('.harness/');
    if (!has) { fs.mkdirSync(path.dirname(exclude), { recursive: true }); fs.appendFileSync(exclude, '\n.harness/\n'); }
    w.excluded = true;
  }
  async function writeReport(w) {
    const dir = path.join(w.cwd, '.harness'), file = path.join(dir, 'proof.md'), p = w.proof;
    if (!p || p.status === 'passed') return fs.rmSync(file, { force: true });
    await excludeHarness(w);
    const src = (f, n) => { try { return fs.readFileSync(path.join(w.cwd, f), 'utf8').split(/\r?\n/)[n - 1]?.trim(); } catch { return null; } };
    const open = p.failed + p.timeout, by = (p.verifiers || []).join(', ');
    const lines = [p.status === 'error' ? `# The proof checker could not run (${by})`
      : open ? `# Proof failed: ${open} of ${p.proved + open} obligations (${by})` : `# Proof is unsound: ${p.unsound} escape hatch(es) or vacuous proof(s) (${by})`, ''];
    for (const o of p.obligations) {
      const s = src(o.file, o.line);
      lines.push(`- ${o.file}:${o.line}: ${o.kind === 'unsound' ? '[unsound] ' : ''}${o.message}`, ...(s ? [`  \`${s}\``] : []));
    }
    if (p.unsound) lines.push('', 'Unsound means the proof leans on something it never proved: an `assume`, an `{:axiom}`, `{:verify false}`, '
      + 'a lemma without a body, or preconditions that can never hold together. Each counts as a failure until it is proved for real.');
    if (p.timeout) lines.push('', `${p.timeout} obligation(s) ran out of time or resources: simplify the proof or add intermediate assertions.`);
    if (p.output) lines.push('', '## Checker output', '', '```', p.output.trim(), '```');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, lines.join('\n') + '\n');
  }
  api.verify = proveLaunch;

  function onMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    // Standby copy (M13): what the standby asks this machine for, through the hub.
    const MIRROR = String(m.t).startsWith('mirror-') ? { [m.t]: () => mirror.serve(m.t === 'mirror-discover' ? { ...m, claude: CLAUDE } : m) } : {};
    // The hub asks for a session's timeline or the list of recent sessions; transcripts live on this machine.
    // Scheduled-job reports live here too.
    const ASK = { repos: () => listRepos(), history: () => timeline.history(), timeline: () => timeline.build(timeline.resolve(m.file)),
      reports: () => reports.list(), report: () => reports.read(m.file), ...MIRROR,
      score: () => timeline.score(timeline.resolve(m.file), verify.testsRe()), judge: () => judge(m) };
    if (Object.hasOwn(ASK, m.t)) {
      return Promise.resolve().then(() => ASK[m.t]())
        .then(data => send({ t: 'reply', req: m.req, data }), err => send({ t: 'reply', req: m.req, error: String(err.message || err) }));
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
    const url = `${hub().replace(/^http/, 'ws')}/runner?machine=${encodeURIComponent(machine)}&token=${encodeURIComponent(token)}`;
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
    sock.onopen = async () => {
      backoff = 1000;
      await ready;
      for (const x of pendingExits.splice(0)) send({ t: 'exit', id: x.id, code: x.code });
      for (const { info } of local.values()) send(info); // hc sessions started while the hub was away
      send({ t: 'hello', ptys: [...ptys.keys()], ptyhost: host.ok });
      for (const [id, data] of bufs) send({ t: 'buffer', id, data }); // the hub's replay buffer after its restart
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
const prove = id => api.verify(id);
const reconnect = () => api.reconnect?.();

module.exports = { start, resolveRepo, refreshLanes, listRepos, worktree, here, prove, reconnect, progStatus, result };
