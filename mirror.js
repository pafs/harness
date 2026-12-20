// Standby copy (M13, PLAN-REMOTE.md). One machine is primary (the PC); the standby (the Mac) keeps a
// copy of its code (git bundles: branches as pc/<branch>, uncommitted work as refs/pc/wip/<branch>) and
// of its local data (files git doesn't track, Claude Code memory), plus what it needs to run a hub of
// its own. `hc takeover` makes the standby primary while the PC is down; `hc handback` brings the
// changes back. Both sides run this file inside their runner; the hub relays between them.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');

const home = os.homedir();
const DIR = process.env.HARNESS_MIRROR_DIR || path.join(home, '.harness-mirror');
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
const PROJECTS = path.resolve((process.env.HARNESS_REPOS || path.join(home, 'projects')).split(path.delimiter).filter(Boolean)[0]
  .replace(/^~(?=$|[\\/])/, home));
const FROM = process.env.HARNESS_MIRROR_FROM || ''; // set on the standby: the machine it copies
const AT = (process.env.HARNESS_MIRROR_AT ?? '12:00,17:00').split(',').filter(Boolean); // Europe/Warsaw
const TZ = process.env.HARNESS_MIRROR_TZ || 'Europe/Warsaw';
const HUB_PORT = Number(process.env.HARNESS_MIRROR_HUB_PORT || 7800); // the standby's own hub after takeover
const YOUNG_MS = Number(process.env.HARNESS_MIRROR_YOUNG_MS ?? 30_000); // still being written: next run
const CHUNK = 8 << 20; // per WebSocket message, under the hub's 32 MB limit once base64'd
const TRASH_DAYS = 7;

const roots = () => ({ projects: PROJECTS, claude: CLAUDE_DIR });
const file = f => path.join(DIR, f);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(file(f), 'utf8')); } catch { return d; } };
function writeJson(f, v, mode) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(file(f) + '.tmp', JSON.stringify(v), { mode });
  fs.renameSync(file(f) + '.tmp', file(f));
}
const git = (cwd, ...args) => new Promise((resolve, reject) =>
  execFile('git', ['-C', cwd, '-c', 'user.name=harness', '-c', 'user.email=harness@localhost', ...args],
    { timeout: 600_000, maxBuffer: 256e6 }, (err, out, errOut) =>
      (err ? reject(new Error(`git ${args[0]}: ${(errOut || err.message).trim()}`)) : resolve(out.trim()))));
const hashFile = f => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(f).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const inside = (f, dir) => { const r = path.relative(dir, f); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
// Claude Code names a project's folder under ~/.claude/projects after its full path this way.
// ponytail: not documented; a name that matches no folder is reported, never guessed.
const ccName = p => p.replace(/[^A-Za-z0-9]/g, '-');

// --- What is copied: mirror.json on the primary, written when I approve the discovery proposal.
// { repos: [paths under projects], include: ["root:glob"], exclude: [patterns], maxFileMB, known: [top-level folders] }
// A file is copied when an include matches, no exclude does, git doesn't track it (tracked files travel as
// bundles) and it isn't on the NEVER list. A git repo that isn't listed isn't copied as files.
const globRe = g => new RegExp('^' + g.split(/(\*\*\/|\*\*|\*|\?)/).map(t => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[t]
  ?? t.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('') + '$');
function matcher(cfg) {
  const inc = (cfg.include || []).map(s => ({ root: s.slice(0, s.indexOf(':')), re: globRe(s.slice(s.indexOf(':') + 1)) }));
  const exc = (cfg.exclude || []).map(p => p.endsWith('/') ? { dir: globRe(p.slice(0, -1)) } : p.includes('/') ? { full: globRe(p) } : { base: globRe(p) });
  return {
    excluded: (rel, isDir) => {
      const segs = rel.split('/'), dirs = isDir ? segs : segs.slice(0, -1);
      return exc.some(x => x.full ? x.full.test(rel) : x.dir ? dirs.some(s => x.dir.test(s)) : !isDir && x.base.test(segs.at(-1)));
    },
    included: (root, rel) => inc.some(x => x.root === root && x.re.test(rel)),
  };
}
// Never copied, whatever mirror.json says: .git (bundles), Claude's credentials and per-machine settings
// (settings.json, plugins/ with its install paths, skills/synced/ that Claude keeps in sync itself), the
// hub's own files (they travel through /api/mirror/db and /config), this folder.
const never = (root, rel) => /(^|\/)\.git(\/|$)/.test(rel) || /(^|\/)(harness\.db(-\w+)?|\.harness-token|\.harness-telegram|\.harness-mirror)(\/|$)/.test(rel)
  || rel.endsWith('.harness-tmp') || (root === 'claude' && /^(\.credentials\.json|settings(\.local)?\.json|plugins\/|skills\/synced\/)/.test(rel));
const wanted = (cfg, root, rel) => !!cfg && Object.hasOwn(roots(), root) && !never(root, rel) && !rel.split('/').includes('..')
  && matcher(cfg).included(root, rel) && !matcher(cfg).excluded(rel, false);
const absOf = (root, rel) => path.join(roots()[root], ...rel.split('/'));

// Every file in scope with size, mtime and SHA-256 (cached by size + mtime). Paths use "/" on both OSes.
async function scan(cfg) {
  const m = matcher(cfg), repos = new Set(cfg.repos || []), max = (cfg.maxFileMB || 20) * 1e6, now = Date.now();
  const cache = readJson('hash-cache.json', {}), fresh = {}, entries = [], big = [];
  for (const [root, base] of Object.entries(roots())) {
    const walk = async (dir, tracked) => {
      let list;
      try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      const rel0 = path.relative(base, dir).split(path.sep).join('/');
      if (dir !== base && list.some(e => e.name === '.git')) {
        if (root !== 'projects' || !repos.has(rel0)) return;
        tracked = new Set((await git(dir, 'ls-files', '-z').catch(() => '')).split('\0').filter(Boolean).map(f => `${rel0}/${f}`));
      }
      for (const e of list) {
        const rel = rel0 ? `${rel0}/${e.name}` : e.name, abs = path.join(dir, e.name);
        if (never(root, rel)) continue;
        if (e.isDirectory()) { if (!m.excluded(rel, true)) await walk(abs, tracked); continue; }
        // ponytail: symlinks are skipped, not copied as links
        if (!e.isFile() || m.excluded(rel, false) || !m.included(root, rel) || tracked?.has(rel)) continue;
        const st = await fsp.stat(abs).catch(() => null);
        if (!st) continue;
        if (st.size > max) { big.push(`${root}:${rel}`); continue; }
        const mtime = Math.round(st.mtimeMs);
        if (now - mtime < YOUNG_MS) { entries.push({ root, rel, size: st.size, mtime, young: true }); continue; }
        const c = cache[abs];
        const sha = c && c.size === st.size && c.mtime === mtime ? c.sha : await hashFile(abs).catch(() => null);
        if (!sha) continue;
        fresh[abs] = { size: st.size, mtime, sha };
        entries.push({ root, rel, size: st.size, mtime, sha });
      }
    };
    await walk(base, null);
  }
  writeJson('hash-cache.json', fresh);
  return { entries, big };
}

// Folders the memory of a project can be named after on this machine: home, the projects root and
// folders up to 3 levels under it. Returns { name: rel } with rel "" for the root and "~" for home.
function projectNames() {
  const out = { [ccName(home)]: '~', [ccName(PROJECTS)]: '' };
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') {
      const abs = path.join(dir, e.name);
      out[ccName(abs)] = path.relative(PROJECTS, abs).split(path.sep).join('/');
      walk(abs, depth + 1);
    }
  };
  walk(PROJECTS, 1);
  return out;
}

// --- The primary's side, asked through the hub (runner message t: 'mirror-*').
const config = () => readJson('mirror.json', null);
async function serve(m) {
  const cfg = config();
  switch (m.t) {
    case 'mirror-config': return cfg;
    case 'mirror-manifest': { // macRoots: the standby's { projects, home } to name its memory folders
      if (!cfg) throw new Error('no mirror.json: run discovery first');
      const { entries, big } = await scan(cfg);
      const names = projectNames(), map = {}, unmatched = new Set();
      const mac = m.macRoots || {};
      for (const [n, rel] of Object.entries(names))
        map[n] = ccName(rel === '~' ? mac.home : rel ? `${mac.projects}/${rel}` : mac.projects);
      for (const e of entries) {
        const mm = e.root === 'claude' && e.rel.match(/^projects\/([^/]+)\/(.*)$/);
        e.mac = !mm ? e.rel : map[mm[1]] ? `projects/${map[mm[1]]}/${mm[2]}` : null;
        if (mm && !map[mm[1]]) unmatched.add(mm[1]);
      }
      const top = fs.readdirSync(PROJECTS, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
      return { entries: entries.filter(e => e.mac), big, unmatched: [...unmatched], repos: cfg.repos || [], map,
        newFolders: top.filter(f => !(cfg.known || []).includes(f)) };
    }
    case 'mirror-read': { // a chunk of a file in scope, or of a bundle in out/
      const f = m.root === '@out' ? file(path.join('out', path.basename(m.rel))) : wanted(cfg, m.root, m.rel) && absOf(m.root, m.rel);
      if (!f) throw new Error(`not in the copy: ${m.root}:${m.rel}`);
      const fd = await fsp.open(f);
      try {
        const size = (await fd.stat()).size, len = Math.min(CHUNK, Math.max(0, size - m.offset));
        const buf = Buffer.alloc(len);
        await fd.read(buf, 0, len, m.offset);
        return { size, data: buf.toString('base64') };
      } finally { await fd.close(); }
    }
    case 'mirror-done': fs.rmSync(file(path.join('out', path.basename(m.file))), { force: true }); return true;
    case 'mirror-bundle': return bundle(cfg, m.repo, m.haves || []);
    // Handback: the standby writes its changes back here, a chunk at a time, into a temp file first.
    case 'mirror-write': {
      const f = m.root === '@in' ? file(path.join('in', path.basename(m.rel))) : wanted(cfg, m.root, m.rel) && absOf(m.root, m.rel);
      if (!f) throw new Error(`not in the copy: ${m.root}:${m.rel}`);
      const tmp = f + '.harness-tmp';
      fs.mkdirSync(path.dirname(f), { recursive: true });
      if (m.offset === 0) fs.writeFileSync(tmp, '');
      fs.appendFileSync(tmp, Buffer.from(m.data || '', 'base64'));
      if (!m.done) return true;
      if (m.root !== '@in' && fs.existsSync(f)) aside(f, m.conflict ? 'conflicts' : 'trash', m.root, m.rel);
      fs.renameSync(tmp, f);
      if (m.mtime) fs.utimesSync(f, new Date(), new Date(m.mtime));
      return true;
    }
    case 'mirror-delete': {
      if (!wanted(cfg, m.root, m.rel)) throw new Error(`not in the copy: ${m.root}:${m.rel}`);
      const f = absOf(m.root, m.rel);
      if (fs.existsSync(f)) aside(f, 'trash', m.root, m.rel);
      return true;
    }
    case 'mirror-fetch': { // the standby's branches, as mac/<branch>
      if (!(cfg?.repos || []).includes(m.repo)) throw new Error(`repo ${m.repo} is not in the copy`);
      const b = file(path.join('in', path.basename(m.file)));
      try { await git(absOf('projects', m.repo), 'fetch', '-q', b, '+refs/heads/*:refs/remotes/mac/*'); } finally { fs.rmSync(b, { force: true }); }
      return true;
    }
    case 'mirror-discover': return discover(m.claude);
    case 'mirror-config-write': { // what I approved
      const c = m.config;
      if (!c || !Array.isArray(c.repos) || !Array.isArray(c.include)) throw new Error('bad mirror config');
      writeJson('mirror.json', { repos: c.repos.map(String), include: c.include.map(String), exclude: (c.exclude || []).map(String),
        maxFileMB: Number(c.maxFileMB) || 20, known: (c.known || []).map(String) });
      return true;
    }
    case 'mirror-config-add': { // new top-level folders I approved (or chose to ignore)
      const c = { ...cfg, known: [...new Set([...(cfg.known || []), ...m.folders])] };
      if (!m.ignore) for (const f of m.folders) {
        if (fs.existsSync(path.join(PROJECTS, f, '.git'))) c.repos = [...new Set([...c.repos, f])];
        else c.include = [...new Set([...c.include, `projects:${f}/**`])];
      }
      writeJson('mirror.json', c);
      return true;
    }
  }
  throw new Error(`unknown ${m.t}`);
}

// A file the copy replaces or deletes goes to trash/<date>/ (kept 7 days), or to conflicts/<date>/.
function aside(f, where, root, rel) {
  const dst = file(path.join(where, day(), root, ...rel.split('/')));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.renameSync(f, fs.existsSync(dst) ? `${dst}.${Date.now()}` : dst);
}
function pruneTrash() {
  let days = [];
  try { days = fs.readdirSync(file('trash')); } catch {}
  for (const d of days) if (Date.now() - Date.parse(d) > TRASH_DAYS * 86_400_000) fs.rmSync(file(path.join('trash', d)), { recursive: true, force: true });
}

// A bundle of the repo's branches and of the uncommitted work in each of its worktrees (git stash create,
// as refs/harness/wip/<branch>), without what the standby already has. ponytail: stash create leaves
// untracked files out; they come with the file copy if mirror.json includes them.
async function bundle(cfg, repo, haves) {
  if (!(cfg?.repos || []).includes(repo)) throw new Error(`repo ${repo} is not in the copy`);
  const dir = absOf('projects', repo);
  const seen = new Set();
  for (const block of (await git(dir, 'worktree', 'list', '--porcelain')).split(/\n\n+/)) {
    const wt = block.match(/^worktree (.+)$/m)?.[1], br = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
    if (!wt || !br) continue;
    const sha = await git(wt, 'stash', 'create').catch(() => '');
    if (sha) { await git(dir, 'update-ref', `refs/harness/wip/${br}`, sha); seen.add(br); }
  }
  for (const r of (await git(dir, 'for-each-ref', '--format=%(refname)', 'refs/harness/wip')).split('\n').filter(Boolean))
    if (!seen.has(r.slice('refs/harness/wip/'.length))) await git(dir, 'update-ref', '-d', r);
  const refs = Object.fromEntries((await git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/harness/wip'))
    .split('\n').filter(Boolean).map(l => l.split(' ')));
  const known = [];
  for (const h of haves) if (/^[0-9a-f]{40}$/.test(h) && await git(dir, 'cat-file', '-e', `${h}^{commit}`).then(() => true, () => false)) known.push(h);
  const name = `${crypto.randomUUID()}.bundle`, out = file(path.join('out', name));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  try { await git(dir, 'bundle', 'create', out, '--branches', '--glob=refs/harness/wip/*', ...(known.length ? ['--not', ...known] : [])); }
  catch (err) { if (/empty bundle/i.test(err.message)) return { refs }; throw err; }
  return { refs, file: name, size: fs.statSync(out).size };
}

// The first run: a read-only Claude surveys the disk and proposes what to copy. Its answer is checked
// against what's really there; if it gives none, the proposal is every repo plus Claude's memory.
const DISCOVER = `MIRROR DISCOVERY. You are helping set up a backup copy of this machine's work to a second machine.
Survey the folder you are in (the projects folder) and ~/.claude. Do not change anything. Propose:
- repos: the git repos worth copying (paths relative to this folder); their tracked files travel through git
- include: files git does not track that hold state rather than build output, as "projects:<glob>" or "claude:<glob>":
  memory folders, .env files, .claude/state, local SQLite files, notes, and folders that are not repos but hold work (a wiki)
- exclude: build output and caches (node_modules/, bin/, obj/, dist/, .venv/, ...)
Reply with only this JSON: {"repos": [...], "include": [...], "exclude": [...], "notes": ["one line per thing worth knowing"]}`;
const DEFAULTS = { include: ['claude:projects/*/memory/**', 'claude:CLAUDE.md', 'claude:skills/**', 'claude:agents/**', 'claude:commands/**'],
  exclude: ['node_modules/', 'bin/', 'obj/', 'dist/', '.venv/', '.harness-wt/', '*.log'], maxFileMB: 20 };
async function discover(claude) {
  const all = require('./launcher').listRepos().repos;
  let v = {};
  try {
    const out = await new Promise(resolve => execFile(claude, ['-p', DISCOVER, '--output-format', 'json', '--allowedTools',
      'Read,Grep,Glob,Bash(ls:*),Bash(dir:*),Bash(du:*),Bash(git status:*),Bash(git ls-files:*)',
      '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch'],
    { cwd: PROJECTS, env: { ...process.env, HARNESS_RUNNER_PORT: '9', HARNESS_TOKEN: '' }, timeout: 600_000, maxBuffer: 10e6 }, (err, o) => resolve(o)));
    v = JSON.parse(String(JSON.parse(out).result || '').match(/\{[\s\S]*\}/)[0]);
  } catch {}
  const strs = a => (Array.isArray(a) ? a.map(String) : []);
  const repos = strs(v.repos).filter(r => all.includes(r));
  const top = fs.readdirSync(PROJECTS, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
  return {
    repos: repos.length ? repos : all,
    include: [...new Set([...strs(v.include).filter(s => /^(projects|claude):./.test(s)), ...DEFAULTS.include])],
    exclude: [...new Set([...DEFAULTS.exclude, ...strs(v.exclude)])], maxFileMB: DEFAULTS.maxFileMB,
    notes: strs(v.notes).slice(0, 20), known: top, byAgent: !!v.repos,
  };
}

// --- The standby's side.
let ctx = null; // { hub, token, machine, reconnect }: set by start()
let busy = null;
const state = () => readJson('state.json', { primary: FROM, epoch: 1 });
const isPrimary = () => !!ctx && state().primary === ctx.machine;
// The hub this machine's runner and `hc` use: its own after a takeover.
const hubUrl = () => (isPrimary() && state().hub) || ctx?.hub;

// node:http, not fetch: fetch gives up on a response that takes over 5 minutes (a first bundle can).
function hubCall(p, body, base = ctx.hub) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').request(base + p, { method: body ? 'POST' : 'GET', timeout: 900_000,
      headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks), json = () => JSON.parse(buf);
        if (res.statusCode < 300) return resolve({ buf, json });
        let e = null;
        try { e = json().error; } catch {}
        reject(new Error(e || `hub ${res.statusCode}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('hub timed out')));
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
const ask = async msg => (await hubCall('/api/mirror/ask', { machine: FROM, msg })).json();
async function download(root, rel, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = dst + '.harness-tmp';
  fs.writeFileSync(tmp, '');
  for (let off = 0, size = 1; off < size;) {
    const c = await ask({ t: 'mirror-read', root, rel, offset: off });
    size = c.size;
    const buf = Buffer.from(c.data, 'base64');
    if (!buf.length && off < size) throw new Error(`${rel} shrank while copying`);
    fs.appendFileSync(tmp, buf);
    off += buf.length;
  }
  return tmp;
}
async function upload(root, rel, src, extra = {}) {
  const size = fs.statSync(src).size, fd = fs.openSync(src);
  try {
    for (let off = 0; off === 0 || off < size;) {
      const len = Math.min(CHUNK, size - off), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, off);
      await ask({ t: 'mirror-write', root, rel, offset: off, data: buf.toString('base64'), done: off + len >= size, ...extra });
      off += len;
      if (!len) break;
    }
  } finally { fs.closeSync(fd); }
}

// One copy, primary -> standby: files, then code, then the hub's database and config.
async function pull() {
  if (isPrimary()) throw new Error(`this machine is primary since the takeover: run hc handback first`);
  const macRoots = { projects: PROJECTS.split(path.sep).join('/'), home: home.split(path.sep).join('/') };
  let man;
  try { man = await ask({ t: 'mirror-manifest', macRoots }); } catch (err) {
    if (!/no mirror\.json/.test(err.message)) throw err;
    const d = await (await hubCall('/api/mirror/discover', { machine: FROM })).json();
    return { text: `nothing copied yet: ${FROM} has no mirror.json; discovery ${d.status}${d.id ? ` (queue #${d.id})` : ''}: approve its proposal in the queue` };
  }
  const copied = readJson('copied.json', {}), seen = new Set(), kept = [];
  let sent = 0;
  for (const e of man.entries) {
    const key = `${e.root}:${e.mac}`, dst = absOf(e.root, e.mac);
    seen.add(key);
    if (e.young) continue;
    const cur = copied[key], st = fs.statSync(dst, { throwIfNoEntry: false });
    if (cur && cur.sha === e.sha && st && st.size === cur.size && Math.round(st.mtimeMs) === cur.mtime) continue;
    if (st && await hashFile(dst) === e.sha) { copied[key] = { sha: e.sha, size: st.size, mtime: Math.round(st.mtimeMs), pc: e.rel }; continue; }
    if (st && !cur) { kept.push(key); continue; } // this machine's own file, which the copy never wrote: never replaced
    const tmp = await download(e.root, e.rel, dst);
    if (await hashFile(tmp) !== e.sha) { fs.rmSync(tmp); continue; } // changed while copying: next run
    if (st) aside(dst, 'trash', e.root, e.mac);
    fs.renameSync(tmp, dst);
    fs.utimesSync(dst, new Date(), new Date(e.mtime));
    copied[key] = { sha: e.sha, size: e.size, mtime: e.mtime, pc: e.rel };
    sent++;
  }
  let removed = 0;
  for (const key of Object.keys(copied)) if (!seen.has(key)) {
    const [root, ...rest] = key.split(':'), f = absOf(root, rest.join(':'));
    if (never(root, rest.join(':'))) { delete copied[key]; continue; } // now never copied: this machine's file again, left alone
    if (fs.existsSync(f)) { aside(f, 'trash', root, rest.join(':')); removed++; }
    delete copied[key];
  }
  writeJson('copied.json', copied);
  const errors = [];
  for (const repo of man.repos) await pullRepo(repo).catch(err => errors.push(`${repo}: ${err.message}`));
  await pullHub();
  pruneTrash();
  const s = { ...state(), lastCopy: Date.now(), map: man.map, self: ctx.machine, from: FROM };
  writeJson('state.json', s);
  const report = { machine: ctx.machine, from: FROM, at: s.lastCopy, files: Object.keys(copied).length, repos: man.repos.length, sent, removed,
    big: man.big.length, unmatched: man.unmatched, errors, newFolders: man.newFolders, kept };
  await hubCall('/api/mirror/report', report).catch(() => {});
  return { ...report, text: `copied: ${sent} file(s) sent, ${removed} removed, ${report.files} files and ${report.repos} repos in the copy`
    + (kept.length ? `, ${kept.length} kept as they are here (this machine's own, differing): ${kept.slice(0, 5).join(', ')}${kept.length > 5 ? ', …' : ''}` : '')
    + (man.big.length ? `, ${man.big.length} over maxFileMB skipped` : '') + (man.unmatched.length ? `, memory of ${man.unmatched.length} project(s) not matched` : '')
    + (errors.length ? `\nerrors: ${errors.join('; ')}` : '') };
}

async function pullRepo(repo) {
  const dir = absOf('projects', repo);
  if (!fs.existsSync(path.join(dir, '.git'))) { fs.mkdirSync(dir, { recursive: true }); await git(dir, 'init', '-q'); }
  const mine = async () => Object.fromEntries((await git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/pc', 'refs/pc/wip'))
    .split('\n').filter(Boolean).map(l => l.split(' ')));
  const fetchBundle = async haves => {
    const r = await ask({ t: 'mirror-bundle', repo, haves });
    if (r.file) {
      const tmp = await download('@out', r.file, file(path.join('in', r.file)));
      try { await git(dir, 'fetch', '-q', tmp, '+refs/heads/*:refs/remotes/pc/*', '+refs/harness/wip/*:refs/pc/wip/*'); }
      finally { fs.rmSync(tmp, { force: true }); await ask({ t: 'mirror-done', file: r.file }).catch(() => {}); }
    }
    return r.refs;
  };
  let refs;
  try { refs = await fetchBundle([...new Set(Object.values(await mine()))]); }
  catch (err) { if (!/prerequisite|bad object|missing/i.test(err.message)) throw err; refs = await fetchBundle([]); }
  // Refs whose commits came earlier (or that were deleted) are set straight; a local branch is never touched.
  const want = Object.fromEntries(Object.entries(refs).map(([r, sha]) =>
    [r.startsWith('refs/heads/') ? `refs/remotes/pc/${r.slice(11)}` : `refs/pc/wip/${r.slice('refs/harness/wip/'.length)}`, sha]));
  const have = await mine();
  for (const [r, sha] of Object.entries(want)) if (have[r] !== sha) await git(dir, 'update-ref', r, sha).catch(() => {});
  for (const r of Object.keys(have)) if (!want[r]) await git(dir, 'update-ref', '-d', r);
}

async function pullHub() {
  const r = await hubCall('/api/mirror/db');
  fs.mkdirSync(file('hub'), { recursive: true });
  fs.writeFileSync(file('hub/harness.db.tmp'), r.buf, { mode: 0o600 });
  fs.renameSync(file('hub/harness.db.tmp'), file('hub/harness.db'));
  writeJson('hub/config.json', await (await hubCall('/api/mirror/config')).json(), 0o600);
}

// The standby becomes primary: its own hub from the last copy, the next epoch, the PC told so (and
// told again every minute until it hears it, so it pauses its agents when it comes back).
async function takeover() {
  if (isPrimary()) throw new Error('already primary');
  const s = state();
  if (!s.lastCopy || !fs.existsSync(file('hub/harness.db'))) throw new Error('no copy yet: run hc sync now first');
  writeJson('takeover.json', readJson('copied.json', {}));
  fs.copyFileSync(file('hub/harness.db'), file('hub/live.db'));
  const cfg = readJson('hub/config.json', {});
  const log = fs.openSync(file('hub/hub.log'), 'a');
  const p = spawn(process.execPath, [path.join(__dirname, 'hub.js')], { detached: true, stdio: ['ignore', log, log], env: {
    ...process.env, HARNESS_DB: file('hub/live.db'), HARNESS_HUB_PORT: String(HUB_PORT),
    HARNESS_HUB_HOST: process.env.HARNESS_MIRROR_HUB_HOST || '127.0.0.1', HARNESS_TOKEN: cfg.token || ctx.token,
    HARNESS_TG_TOKEN: cfg.tg?.token || '', HARNESS_TG_CHAT: cfg.tg?.chat || '', HARNESS_MACHINE: ctx.machine, HARNESS_DEFAULT_MACHINE: ctx.machine } });
  p.unref();
  const hub = `http://127.0.0.1:${HUB_PORT}`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(hub + '/api/snapshot', { headers: { authorization: `Bearer ${cfg.token || ctx.token}` } }).then(r => r.ok, () => false)) break;
    await new Promise(r => setTimeout(r, 200));
  }
  const next = { ...s, primary: ctx.machine, epoch: s.epoch + 1, hub, hubPid: p.pid, takeoverAt: Date.now() };
  writeJson('state.json', next);
  await tellEpoch();
  // My hub starts from the PC's database, which may hold the PC's epoch from an earlier handback.
  await hubCall('/api/mirror/epoch', { epoch: next.epoch, primary: next.primary }, hub).catch(() => {});
  ctx.reconnect();
  return { text: `${ctx.machine} is primary (epoch ${next.epoch}), hub on ${hub}; the copy was ${ago(s.lastCopy)} old` };
}
const tellEpoch = () => { const s = state(); return hubCall('/api/mirror/epoch', { epoch: s.epoch, primary: s.primary }).then(r => r.json(), () => null); };

// Back to the PC: files changed here since the takeover, branches as mac/<branch>, the rows my hub
// added, then the PC is primary at the next epoch and resumes its paused agents.
async function handback() {
  const s = state();
  if (!isPrimary()) throw new Error('not primary: nothing to hand back');
  if (!await fetch(ctx.hub + '/api/snapshot', { headers: { authorization: `Bearer ${ctx.token}` }, signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false))
    throw new Error(`${FROM}'s hub (${ctx.hub}) is unreachable`);
  try { process.kill(s.hubPid); } catch {}
  for (let i = 0; i < 50 && await fetch(s.hub + '/api/snapshot').then(() => true, () => false); i++) await new Promise(r => setTimeout(r, 200));
  const cfg = await ask({ t: 'mirror-config' });
  const T = readJson('takeover.json', {}), back = Object.fromEntries(Object.entries(s.map || {}).map(([pc, mac]) => [mac, pc]));
  const pcRel = (root, rel, t) => {
    if (t?.pc) return t.pc;
    const mm = root === 'claude' && rel.match(/^projects\/([^/]+)\/(.*)$/);
    return !mm ? rel : back[mm[1]] ? `projects/${back[mm[1]]}/${mm[2]}` : null;
  };
  const mine = await scan(cfg);
  const P = Object.fromEntries((await ask({ t: 'mirror-manifest', macRoots: { projects: PROJECTS.split(path.sep).join('/'), home: home.split(path.sep).join('/') } }))
    .entries.map(e => [`${e.root}:${e.mac}`, e]));
  const M = {}, out = { sent: 0, deleted: 0, conflicts: [], skipped: [] };
  for (const e of mine.entries) M[`${e.root}:${e.rel}`] = e;
  for (const [key, e] of Object.entries(M)) {
    const t = T[key];
    const sha = e.sha || await hashFile(absOf(e.root, e.rel));
    if (t && t.sha === sha) continue; // unchanged here
    const rel = pcRel(e.root, e.rel, t), p = P[key];
    if (!rel || /[<>:"|?*\\]|[. ]$/.test(rel.split('/').pop())) { out.skipped.push(key); continue; }
    if (p && p.sha === sha) continue; // the same on both
    const conflict = !!p && (!t || p.sha !== t.sha);
    await upload(e.root, rel, absOf(e.root, e.rel), { mtime: e.mtime, conflict });
    if (conflict) out.conflicts.push(`${e.root}:${rel}`); else out.sent++;
  }
  for (const [key, t] of Object.entries(T)) if (!M[key] && P[key]?.sha === t.sha) {
    const [root] = key.split(':');
    await ask({ t: 'mirror-delete', root, rel: t.pc });
    out.deleted++;
  }
  for (const repo of cfg.repos || []) {
    const dir = absOf('projects', repo);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    const pcTips = (await git(dir, 'for-each-ref', '--format=%(objectname)', 'refs/remotes/pc')).split('\n').filter(Boolean);
    const name = `${crypto.randomUUID()}.bundle`, b = file(path.join('out', name));
    fs.mkdirSync(path.dirname(b), { recursive: true });
    try { await git(dir, 'bundle', 'create', b, '--branches', ...(pcTips.length ? ['--not', ...pcTips] : [])); }
    catch (err) { if (/empty bundle/i.test(err.message)) continue; throw err; }
    await upload('@in', name, b);
    fs.rmSync(b, { force: true });
    await ask({ t: 'mirror-fetch', repo, file: name });
  }
  const merged = await (await hubCall('/api/mirror/merge', { rows: rowsSince(s.takeoverAt) }, ctx.hub)).json();
  if (out.conflicts.length) await hubCall('/api/mirror/conflict', { machine: FROM, files: out.conflicts });
  writeJson('state.json', { ...s, primary: FROM, epoch: s.epoch + 1, hub: undefined, hubPid: undefined, takeoverAt: undefined });
  await tellEpoch();
  fs.rmSync(file('takeover.json'), { force: true });
  ctx.reconnect();
  return { ...out, merged, text: `${FROM} is primary again (epoch ${s.epoch + 1}): ${out.sent} file(s) sent, ${out.deleted} deleted, `
    + `${out.conflicts.length} conflict(s)${out.conflicts.length ? ' (kept in conflicts/ on ' + FROM + ', see the queue)' : ''}, `
    + `${Object.values(merged).reduce((a, b) => a + b, 0)} hub row(s) merged` + (out.skipped.length ? `, skipped: ${out.skipped.join(', ')}` : '') };
}

// Rows my hub created since the takeover, for the PC's database.
function rowsSince(t) {
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(file('hub/live.db'), { readOnly: true });
  try {
    const q = (table, col) => d.prepare(`SELECT * FROM ${table} WHERE ${col} >= ?`).all(t);
    return { launches: q('launches', 'created'), sessions: q('sessions', 'started'), queue: q('queue', 'created'),
      scores: q('scores', 'created'), events: q('events', 'ts') };
  } finally { d.close(); }
}

const ago = t => { const m = Math.round((Date.now() - t) / 60_000); return m < 90 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };
function status() {
  const s = state(), copied = readJson('copied.json', {});
  if (!FROM) return { text: 'no standby copy on this machine (HARNESS_MIRROR_FROM is not set)' };
  return { ...s, text: `${isPrimary() ? `primary since takeover (epoch ${s.epoch}), hub ${s.hub}` : `standby of ${FROM} (epoch ${s.epoch})`} · `
    + (s.lastCopy ? `copy ${ago(s.lastCopy)} old · ${Object.keys(copied).length} files` : 'no copy yet') };
}

// The most recent 12:00 / 17:00 in Warsaw before now, as a timestamp.
function lastSlot(now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now).map(p => [p.type, Number(p.value)]));
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const offset = wall - Math.floor(now / 1000) * 1000, midnight = Date.UTC(parts.year, parts.month - 1, parts.day);
  const slots = [-1, 0].flatMap(d => AT.map(a => midnight + d * 86_400_000 + (Number(a.split(':')[0]) * 60 + Number(a.split(':')[1])) * 60_000 - offset));
  return Math.max(0, ...slots.filter(x => x <= now));
}

const run = async (fn, ...a) => {
  if (busy) throw new Error(`a ${busy} is already running`);
  busy = fn.name;
  try { return await fn(...a); } finally { busy = null; }
};
const commands = { now: () => run(pull), status: async () => status(), takeover: () => run(takeover), handback: () => run(handback) };

// The standby's clock: a copy after each slot (or at the next connect after a missed one), the epoch
// told to the PC while primary, and a notification when the PC has been unreachable for 10 minutes.
let unreachableSince = null, notified = false;
function start(c) {
  ctx = c;
  if (!FROM) return;
  setInterval(async () => {
    const s = state();
    if (isPrimary()) return tellEpoch();
    const up = await fetch(ctx.hub + '/api/snapshot', { headers: { authorization: `Bearer ${ctx.token}` }, signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false);
    if (!up) {
      unreachableSince ??= Date.now();
      if (!notified && Date.now() - unreachableSince > 10 * 60_000) {
        notified = true;
        const msg = `${FROM} unreachable since ${new Date(unreachableSince).toTimeString().slice(0, 5)}, copy is ${s.lastCopy ? ago(s.lastCopy) : 'missing'} old. Run hc takeover to work here.`;
        console.warn(`[mirror] ${msg}`);
        if (process.platform === 'darwin') execFile('osascript', ['-e', `display notification ${JSON.stringify(msg)} with title "Harness"`], () => {});
      }
      return;
    }
    unreachableSince = null; notified = false;
    if (AT.length && !busy && (s.lastCopy || 0) < lastSlot()) run(pull).then(r => console.log(`[mirror] ${r.text}`), err => console.warn(`[mirror] ${err.message}`));
  }, Number(process.env.HARNESS_MIRROR_TICK_MS || 60_000)).unref();
}

// Standby guard (policy): a Write or Edit to a file the next copy would overwrite is asked first.
function guard(abs) {
  const s = readJson('state.json', null);
  if (!s?.from || s.primary === s.self) return null;
  const copied = readJson('copied.json', {});
  for (const [root, base] of Object.entries(roots())) {
    if (!inside(abs, base)) continue;
    if (copied[`${root}:${path.relative(base, abs).split(path.sep).join('/')}`]) return `standby copy: ${s.primary} is primary; the next copy overwrites this file`;
  }
  return null;
}

module.exports = { serve, start, commands, hubUrl, guard, lastSlot, globRe, matcher, ccName };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const m = matcher({ include: ['projects:**', 'claude:projects/*/memory/**'], exclude: ['node_modules/', '*.log', 'a/b/c.txt'] });
  assert.ok(m.included('projects', 'x/.env') && m.included('claude', 'projects/-a-b/memory/m.md') && !m.included('claude', 'projects/-a-b/x.jsonl'));
  assert.ok(m.excluded('x/node_modules', true) && m.excluded('x/node_modules/y.js', false) && m.excluded('x/run.log', false) && m.excluded('a/b/c.txt', false));
  assert.ok(!m.excluded('x/y.js', false) && !m.excluded('x/logs', true));
  assert.ok(never('projects', 'r/.git/config') && never('claude', '.credentials.json') && never('claude', 'settings.json') && !never('claude', 'skills/settings.json'));
  assert.ok(never('projects', 'HARNESS/harness.db') && never('projects', 'x/.harness-token'));
  assert.ok(never('claude', 'plugins/installed_plugins.json') && never('claude', 'skills/synced/x/manifest.json') && !never('claude', 'skills/mine/SKILL.md'));
  assert.equal(ccName('/Users/me/projects/Transformers'), '-Users-me-projects-Transformers');
  assert.equal(ccName('C:\\Users\\me\\projects\\x.y'), 'C--Users-me-projects-x-y');
  // 12:00 and 17:00 in Warsaw (CET, UTC+1 in December).
  assert.equal(new Date(lastSlot(Date.parse('2026-12-20T12:30:00Z'))).toISOString(), '2026-12-20T11:00:00.000Z');
  assert.equal(new Date(lastSlot(Date.parse('2026-12-20T10:30:00Z'))).toISOString(), '2026-12-19T16:00:00.000Z');
  assert.equal(new Date(lastSlot(Date.parse('2026-07-01T15:05:00Z'))).toISOString(), '2026-07-01T15:00:00.000Z', 'CEST, UTC+2');
  console.log('mirror ok');
}
