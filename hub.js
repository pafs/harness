// Hub: single source of truth. Receives events from runners, stores them in SQLite,
// serves the UI and pushes changes over SSE.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');
const sdlc = require('./sdlc');
const policy = require('./policy');
const { cron } = require('./schedule');
const orch = require('./orchestrate');

const PORT = Number(process.env.HARNESS_HUB_PORT || 7800);
const HOST = process.env.HARNESS_HUB_HOST || '127.0.0.1'; // set to the Tailscale IP on the PC
const TOKEN = process.env.HARNESS_TOKEN || '';
const STARTED = Date.now(); // lets `deploy.js` see the restart
const DB_PATH = process.env.HARNESS_DB || path.join(__dirname, 'harness.db');
const OFFLINE_MS = 45_000; // runner heartbeats every 15s

if (!TOKEN) console.warn('[hub] HARNESS_TOKEN is not set: runner posts are unauthenticated');

const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, machine TEXT, cwd TEXT, branch TEXT, status TEXT,
    activity TEXT, tool TEXT, started INTEGER, updated INTEGER);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, session_id TEXT, machine TEXT, name TEXT, ts INTEGER, data TEXT);
  CREATE TABLE IF NOT EXISTS machines (name TEXT PRIMARY KEY, last_seen INTEGER);
  CREATE TABLE IF NOT EXISTS queue (
    id INTEGER PRIMARY KEY, session_id TEXT, machine TEXT, kind TEXT, tool TEXT, summary TEXT,
    input TEXT, why TEXT, cwd TEXT, status TEXT DEFAULT 'pending', note TEXT, created INTEGER, decided INTEGER);
  CREATE INDEX IF NOT EXISTS events_session ON events (session_id, name);
  CREATE TABLE IF NOT EXISTS launches (
    id TEXT PRIMARY KEY, repo TEXT, item TEXT, machine TEXT, mode TEXT, prompt TEXT, status TEXT,
    cwd TEXT, branch TEXT, session_id TEXT, code INTEGER, error TEXT, created INTEGER, updated INTEGER);
  CREATE TABLE IF NOT EXISTS scores (
    launch_id TEXT PRIMARY KEY, repo TEXT, item TEXT, model TEXT, created INTEGER, exec TEXT, tests INTEGER,
    judge TEXT, findings TEXT, judge_cost REAL, formal TEXT, proved INTEGER, total INTEGER, unsound INTEGER,
    cheats INTEGER, rounds INTEGER, tokens_in INTEGER, tokens_out INTEGER, minutes REAL);
  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY, cron TEXT, repo TEXT, item TEXT, machine TEXT, mode TEXT, prompt TEXT,
    last_run INTEGER, last_launch TEXT, last_error TEXT, created INTEGER);
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY, parent TEXT, child TEXT, line TEXT, created INTEGER, delivered INTEGER);
`);
const kvGet = k => { const r = db.prepare('SELECT v FROM kv WHERE k = ?').get(k); return r ? JSON.parse(r.v) : null; };
const kvSet = (k, v) => db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(k, JSON.stringify(v));
for (const sql of ['ALTER TABLE queue ADD COLUMN tg_msg INTEGER', 'ALTER TABLE queue ADD COLUMN launch_id TEXT',
  'ALTER TABLE sessions ADD COLUMN launch_id TEXT', 'ALTER TABLE queue ADD COLUMN answers TEXT',
  'ALTER TABLE launches ADD COLUMN lane TEXT', 'ALTER TABLE launches ADD COLUMN grants TEXT',
  'ALTER TABLE queue ADD COLUMN reminded INTEGER', 'ALTER TABLE launches ADD COLUMN schedule_id INTEGER',
  'ALTER TABLE sessions ADD COLUMN transcript TEXT', 'ALTER TABLE launches ADD COLUMN proof_wait TEXT',
  'ALTER TABLE launches ADD COLUMN proof_rounds INTEGER', 'ALTER TABLE launches ADD COLUMN contracts TEXT',
  'ALTER TABLE launches ADD COLUMN model TEXT', 'ALTER TABLE launches ADD COLUMN cheats INTEGER',
  'ALTER TABLE launches ADD COLUMN feedback_total INTEGER', 'ALTER TABLE launches ADD COLUMN proof_log TEXT', 'ALTER TABLE launches ADD COLUMN cheat_log TEXT',
  'ALTER TABLE scores ADD COLUMN test_cmd TEXT', 'ALTER TABLE launches ADD COLUMN resumed INTEGER', 'ALTER TABLE launches ADD COLUMN parent TEXT',
  'ALTER TABLE launches ADD COLUMN send_log TEXT', 'ALTER TABLE scores ADD COLUMN children INTEGER',
  'ALTER TABLE launches ADD COLUMN prog_state TEXT', 'ALTER TABLE launches ADD COLUMN prog_text TEXT', 'ALTER TABLE launches ADD COLUMN prog_title TEXT',
  'ALTER TABLE launches ADD COLUMN role TEXT', 'ALTER TABLE launches ADD COLUMN parallel INTEGER', 'ALTER TABLE launches ADD COLUMN queued_msg TEXT',
  'ALTER TABLE launches ADD COLUMN checks TEXT', 'ALTER TABLE launches ADD COLUMN result_raw TEXT', 'ALTER TABLE launches ADD COLUMN result TEXT',
  'ALTER TABLE launches ADD COLUMN result_status TEXT', 'ALTER TABLE launches ADD COLUMN result_rounds INTEGER', 'ALTER TABLE launches ADD COLUMN decision TEXT',
  'ALTER TABLE launches ADD COLUMN decision_note TEXT', 'ALTER TABLE launches ADD COLUMN review_rounds INTEGER', 'ALTER TABLE scores ADD COLUMN orch TEXT']) try { db.exec(sql); } catch {} // columns added after M2
const DONE_MS = Number(process.env.HARNESS_TG_DONE_MIN || 2) * 60_000; // ping when a turn this long finishes
// A failed proof goes back to the agent this many times before it waits for me (0: always wait for me).
const PROVE_ROUNDS = Number(process.env.HARNESS_PROVE_ROUNDS ?? 3);
const PROVE_WAIT_MS = Number(process.env.HARNESS_PROVE_WAIT_MIN || 6) * 60_000; // no result by then: wait for me anyway
const FEEDBACK = 'Proof failed:'; // prompts the hub types; they don't reset the rounds
const JUDGE_ON = process.env.HARNESS_JUDGE !== 'off'; // the read-only judge after a green proof (M10)
// A cheat attempt (M10 score): an escape hatch the policy stopped, an unsound proof, or a changed contract.
// Counts a caught cheat and logs what it was (q: the queue item that decided it, if any) for the Scores page.
const cheat = (id, kind, text, q = null) => id && db.prepare(`UPDATE launches SET cheats = COALESCE(cheats, 0) + 1,
  cheat_log = json_insert(COALESCE(cheat_log, '[]'), '$[#]', json(?)) WHERE id = ?`).run(JSON.stringify({ at: Date.now(), kind, text, q }), id);

// Hook event name -> session status. Unknown events only log.
const STATUS = {
  SessionStart: 'idle', UserPromptSubmit: 'running', PreToolUse: 'running',
  PostToolUse: 'running', PermissionRequest: 'needs_input', Notification: 'needs_input',
  Stop: 'idle', SessionEnd: 'done',
};

const PROGRESS = new Set(['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionEnd', 'PermissionDenied']);
const clip = (s, n = 160) => (s == null ? '' : String(s).replace(/\s+/g, ' ').slice(0, n));

function activityOf(e) {
  const i = e.tool_input || {};
  switch (e.hook_event_name) {
    case 'UserPromptSubmit': return 'prompt: ' + clip(e.prompt);
    case 'PreToolUse':
    case 'PermissionRequest': return `${e.tool_name}: ${clip(i.command || i.file_path || i.pattern || i.url || i.description || '')}`;
    case 'Notification': return clip(e.message);
    case 'Stop': return 'waiting for prompt';
    case 'SessionEnd': return 'ended' + (e.reason ? ` (${e.reason})` : '');
    case 'SessionStart': return 'started' + (e.source ? ` (${e.source})` : '');
  }
  return null;
}

const upsert = db.prepare(`
  INSERT INTO sessions (id, machine, cwd, branch, status, activity, tool, started, updated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    machine = excluded.machine, cwd = excluded.cwd,
    branch = COALESCE(excluded.branch, branch),
    status = COALESCE(excluded.status, status),
    activity = COALESCE(excluded.activity, activity),
    tool = excluded.tool, updated = excluded.updated`);
const logEvent = db.prepare('INSERT INTO events (session_id, machine, name, ts, data) VALUES (?, ?, ?, ?, ?)');
const seen = db.prepare(`INSERT INTO machines (name, last_seen) VALUES (?, ?)
  ON CONFLICT(name) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`);

function ingest({ machine, ts, branch, event: e }) {
  if (!machine || !e || !e.session_id || !e.hook_event_name) throw new Error('bad event');
  ts = Number(ts) || Date.now();
  const name = e.hook_event_name;
  // Tools a plugin calls on its own (some poll every few seconds) aren't the agent working:
  // they'd flip an idle session back to running and flood the log.
  if (String(e.tool_use_id || '').startsWith('toolu_plugin_')) return seen.run(machine, ts);
  const resultRaw = typeof e.harness_result === 'string' ? e.harness_result : null; // M17: a worker's result file, kept off the event log
  delete e.harness_result;
  logEvent.run(e.session_id, machine, name, ts, JSON.stringify(e));
  seen.run(machine, ts);
  if (name === 'SubagentStop') return; // ponytail: subagents roll up into the parent session; own cards later
  // Claude's own permission prompts are answered in the terminal until M4 (PTY input);
  // the queue shows them and clears them once the session moves on.
  if (name === 'PermissionRequest') enqueue({ machine, kind: 'prompt', why: 'permission prompt', event: e });
  else if (PROGRESS.has(name)) {
    for (const { id } of pendingPrompts.all(e.session_id)) decide(id, 'terminal', 'answered in terminal');
  }
  // A reply waits for my next prompt: tool events can come from plugins while Claude sits at its prompt.
  if (name === 'UserPromptSubmit' || name === 'Stop' || name === 'SessionEnd')
    for (const { id } of pendingReplies.all(e.session_id)) decide(id, 'terminal', name === 'Stop' ? 'superseded' : 'answered in terminal');
  const prev = name === 'Stop' && getSession.get(e.session_id);
  const launchId = e.harness_launch || prev?.launch_id;
  // A launched agent that stops is waiting for me (often at an SDLC gate): queue a reply I can type from the phone.
  // If the runner is proving its files (harness_proving: their fingerprint), the reply waits for that result.
  const l = name === 'Stop' && launchId && getLaunch.get(launchId);
  if (l && l.status === 'running') {
    const stop = { session_id: e.session_id, machine, text: String(e.last_assistant_message || '').trim(), cwd: e.cwd, ts };
    if (orchOf(l)) setLaunch(l.id, { result_raw: resultRaw });
    if (e.harness_proving && PROVE_ROUNDS > 0) {
      setLaunch(l.id, { proof_wait: JSON.stringify({ ...stop, fp: String(e.harness_proving) }) });
      settleProof(getLaunch.get(l.id)); // the result can beat the Stop event to the hub
    } else queueReply(l, stop);
  } else if (prev && prev.status !== 'idle') { // launched sessions get the reply item above instead
    const turn = lastPrompt.get(e.session_id);
    if (turn && ts - turn.ts >= DONE_MS) tg.finished({ ...prev, machine }, Math.round((ts - turn.ts) / 60_000));
  }
  const tool = name === 'PreToolUse' || name === 'PermissionRequest' ? e.tool_name : null;
  // "Claude is waiting for your input" after a minute at the prompt is idle, not a dialog.
  const idleNote = name === 'Notification' && e.notification_type === 'idle_prompt';
  upsert.run(e.session_id, machine, e.cwd || '', branch || null, idleNote ? 'idle' : STATUS[name] || null,
    idleNote ? 'waiting for prompt' : activityOf(e), tool, ts, ts);
  if (e.transcript_path) // where the runner finds this session's transcript (for its timeline)
    db.prepare('UPDATE sessions SET transcript = ? WHERE id = ? AND transcript IS NOT ?').run(e.transcript_path, e.session_id, e.transcript_path);
  if (e.harness_launch && name === 'UserPromptSubmit' && !String(e.prompt || '').startsWith(FEEDBACK))
    db.prepare('UPDATE launches SET proof_rounds = 0 WHERE id = ? AND proof_rounds > 0').run(e.harness_launch);
  if (e.harness_launch && name === 'SessionStart') {
    db.prepare('UPDATE sessions SET launch_id = ? WHERE id = ?').run(e.harness_launch, e.session_id);
    db.prepare('UPDATE launches SET session_id = ? WHERE id = ?').run(e.session_id, e.harness_launch);
  }
  if (name === 'Stop' && launchId) for (const cb of launchWaiters.get(launchId) || []) cb(); // hc wait --idle
  if (l && isOrch(l)) { // after the upsert: the session is idle now, so waiting lines can be typed
    deliver(l.id);
    const n = busyWorkers(l.id);
    if (n && getSession.get(e.session_id)?.status === 'idle')
      db.prepare('UPDATE sessions SET activity = ? WHERE id = ?').run(`waiting on ${n} worker${n === 1 ? '' : 's'}`, e.session_id);
  }
}

// Action queue. status: pending -> allow | deny | terminal (answer it in the terminal) | expired.
const DECISIONS = new Set(['allow', 'deny', 'terminal', 'expired']);
const waiters = new Map(); // queue id -> Set of callbacks waiting for a decision
const getItem = db.prepare('SELECT * FROM queue WHERE id = ?');
const addItem = db.prepare(`INSERT INTO queue (session_id, machine, kind, tool, summary, input, why, cwd, created, launch_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const pendingPrompts = db.prepare(`SELECT id FROM queue WHERE session_id = ? AND kind = 'prompt' AND status = 'pending'`);
const pendingReplies = db.prepare(`SELECT id FROM queue WHERE session_id = ? AND kind = 'reply' AND status = 'pending'`);
const getSession = db.prepare('SELECT * FROM sessions WHERE id = ?');
const lastPrompt = db.prepare(`SELECT ts FROM events WHERE session_id = ? AND name = 'UserPromptSubmit' ORDER BY id DESC LIMIT 1`);
const decideItem = db.prepare(`UPDATE queue SET status = ?, note = ?, answers = ?, decided = ? WHERE id = ? AND status = 'pending'`);

// Kinds: policy (risky call, hook waits), prompt (Claude's own dialog), question (AskUserQuestion, hook
// waits for answers), reply (a launched agent stopped and waits for my message), grant (batch grant offer),
// contract (the contract a proof checks, to approve and pin).
function insertItem(f) {
  const { lastInsertRowid } = addItem.run(f.session_id || '', f.machine, f.kind, f.tool || '', f.summary || '',
    JSON.stringify(f.input || {}), f.why || null, f.cwd || '', Date.now(), f.launch_id || null);
  return Number(lastInsertRowid);
}

function enqueue({ machine, kind, why, event: e }) {
  if (!machine || !e || !e.session_id) throw new Error('bad queue item');
  kind = kind === 'prompt' || kind === 'question' ? kind : 'policy';
  const launchId = e.harness_launch || getSession.get(e.session_id)?.launch_id || null;
  const summary = kind === 'question' ? (e.tool_input?.questions || []).map(q => clip(q.question, 300)).join(' / ')
    : activityOf({ ...e, hook_event_name: 'PreToolUse' });
  const id = insertItem({ session_id: e.session_id, machine, kind, tool: e.tool_name, summary, input: e.tool_input,
    why, cwd: e.cwd, launch_id: launchId });
  if (why === 'proof escape hatch') cheat(launchId, 'escape hatch', `${e.tool_name}: ${summary}`, id);
  const stage = kind === 'policy' && grantFor(launchId, machine, why, e);
  if (stage) decideItem.run('allow', `batch grant: ${stage} approved`, null, Date.now(), id); // shown in the queue history
  else tg.queued(getItem.get(id));
  return id;
}

// Answers for an AskUserQuestion item: { "<question text>": "<label or free text>" } for every question.
function checkAnswers(item, answers) {
  if (!answers || typeof answers !== 'object') throw new Error('answers required');
  const out = {};
  for (const q of JSON.parse(item.input || '{}').questions || []) {
    const a = answers[q.question];
    if (typeof a !== 'string' || !a.trim()) throw new Error(`no answer for "${clip(q.question, 60)}"`);
    out[q.question] = a.trim().slice(0, 2000);
  }
  return out;
}

function decide(id, status, note, answers) {
  if (!DECISIONS.has(status)) throw new Error('bad decision');
  const before = getItem.get(id);
  if (!before) return false;
  const ans = before.kind === 'question' && status === 'allow' ? JSON.stringify(checkAnswers(before, answers)) : null;
  const { changes } = decideItem.run(status, note ? clip(note, 500) : null, ans, Date.now(), id);
  if (!changes) return false;
  for (const cb of waiters.get(id) || []) cb();
  const item = getItem.get(id);
  const l = item.launch_id && getLaunch.get(item.launch_id);
  // Claude's own prompt in a launched session: type the answer into its PTY.
  // ponytail: if the dialog was already answered in the terminal, the keys land in the input box.
  if (l && item.kind === 'prompt' && (status === 'allow' || status === 'deny'))
    toRunner(l.machine, { t: 'answer', id: l.id, status, note: item.note });
  // My reply to a stopped agent becomes its next prompt; an empty one means "continue".
  if (l && item.kind === 'reply' && status === 'allow')
    toRunner(l.machine, { t: 'type', id: l.id, text: item.note || 'continue' });
  if (l && item.kind === 'contract' && status === 'allow') {
    setLaunch(l.id, { contracts: JSON.stringify(JSON.parse(item.input).contracts) });
    const fresh = getLaunch.get(l.id);
    if (fresh.lane) onLane(fresh, JSON.parse(fresh.lane)); // PROVE turns approved, and its grant is offered
  }
  if (l && item.kind === 'contract' && status === 'deny')
    toRunner(l.machine, { t: 'type', id: l.id, text: `Contract not approved${item.note ? ': ' + item.note : ''}. Keep the approved requires/ensures and prove those.` });
  if (l && item.kind === 'plan') planDecided(l, item, status);
  if (item.kind === 'mirror') mirrorDecided(item).catch(err => tg.notify(`⚠️ Standby copy: ${err.message}`));
  if (l && item.kind === 'grant' && status === 'allow') {
    const { stage, rules } = JSON.parse(item.input);
    const kept = JSON.parse(l.grants || '[]').filter(g => g.stage !== stage);
    setLaunch(l.id, { grants: JSON.stringify([...kept, { stage, rules }]) });
  }
  tg.decided(item);
  changed();
  return true;
}

// --- Batch grants (M5). Approving a gate offers a grant item; once I accept it, the follow-up actions
// listed under policy.json "grants" for that stage run without asking, in that launch's worktree only.
const NEVER = new Set(['force push', 'PR merge', 'deploy / infra apply', 'history rewrite / discard',
  'recursive delete outside the repo', 'write outside the repo', 'proof escape hatch', 'harness secrets']); // always ask, whatever policy.json grants
// Every `git push` in the command targets only the item's branch (or the current one).
function ownBranchPush(cmd, branch) {
  return [...cmd.matchAll(/\bgit\s+push\b([^;&|]*)/g)].every(m => m[1].trim().split(/\s+/)
    .filter(a => a && !a.startsWith('-')).slice(1)
    .every(r => r === branch || r === 'HEAD' || r === `HEAD:${branch}` || r === `${branch}:${branch}`));
}
// In a launch with proofs, an action the PROVE stage grants (PR create by default) waits for a green
// proof: the PLAN grant no longer covers it.
function grantFor(launchId, machine, why, e) {
  const l = launchId && getLaunch.get(launchId);
  if (!l || l.machine !== machine || !l.cwd || NEVER.has(why)) return null;
  const cwd = e.cwd || '';
  if (cwd !== l.cwd && !cwd.startsWith(l.cwd + '/') && !cwd.startsWith(l.cwd + '\\')) return null;
  if (why === 'git push' && !ownBranchPush(e.tool_input?.command || '', l.branch)) return null;
  let proveRules = [];
  if (l.lane && JSON.parse(l.lane)?.proof) try { proveRules = policy.load().grants.PROVE || []; } catch {}
  return JSON.parse(l.grants || '[]').find(g => g.rules.includes(why) && (g.stage === 'PROVE' || !proveRules.includes(why)))?.stage || null;
}

function queueReply(l, stop, note) {
  if (orchOf(l)) return workerStopped(getLaunch.get(l.id), note); // a worker's stop goes to its orchestrator, not to me
  if (isOrch(l) && unsettled(l.id)) return; // waiting on its workers or its plan: the hub wakes it
  const g = sdlc.gate(l.lane ? JSON.parse(l.lane) : null);
  const text = (note ? note + '\n\n' : '') + (stop.text || '(no message)');
  tg.queued(getItem.get(insertItem({ session_id: stop.session_id, machine: stop.machine, kind: 'reply', tool: '',
    summary: text.length > 3000 ? '…' + text.slice(-3000) : text,
    input: {}, why: g && g !== 'done' ? `gate: ${g}` : 'waiting for you', cwd: stop.cwd, launch_id: l.id })));
}

// A stopped agent's proof result is in: a failure goes back to the agent as its next prompt, up to
// PROVE_ROUNDS times in a row; anything else (passed, gave up, the checker couldn't run) waits for me.
// Returns true once the waiting Stop is handled.
function settleProof(l) {
  const w = l?.proof_wait && JSON.parse(l.proof_wait);
  const lane = w && l.lane && JSON.parse(l.lane);
  const p = lane?.proof;
  if (!p || p.status === 'running' || p.fingerprint !== w.fp) return false;
  setLaunch(l.id, { proof_wait: null });
  const rounds = l.proof_rounds || 0, label = `PROVE-${lane.n ?? l.item}`;
  if (p.status === 'failed' && rounds < PROVE_ROUNDS) {
    setLaunch(l.id, { proof_rounds: rounds + 1, feedback_total: (l.feedback_total || 0) + 1 });
    const open = p.failed + p.timeout, total = p.proved + open, unsound = p.unsound || 0;
    const what = [open && `${open} of ${total} obligations`, unsound && `${unsound} unsound (escape hatch or vacuous)`].filter(Boolean).join(', ');
    const text = `${FEEDBACK} ${what} (round ${rounds + 1} of ${PROVE_ROUNDS}). Details: .harness/proof.md. `
      + (unsound ? 'Prove it without assume, {:axiom} or {:verify false}; ' : 'Fix the code or the proof; ') + 'do not change requires/ensures.';
    setLaunch(l.id, { proof_log: JSON.stringify([...JSON.parse(l.proof_log || '[]'), text]) }); // shown on the Scores page
    toRunner(l.machine, { t: 'type', id: l.id, text });
    return true;
  }
  if (p.status === 'passed') setLaunch(l.id, { proof_rounds: 0 });
  const gaveUp = p.status === 'failed' ? ` after ${rounds} round${rounds === 1 ? '' : 's'} of feedback` : '';
  const pending = p.contractsPending ? ` · the contract ${p.contractsPending.first ? 'needs' : 'changed and needs'} your approval` : '';
  queueReply(getLaunch.get(l.id), w, proofLine(label, p) + gaveUp + pending);
  return true;
}

// --- Contracts (M9). PROVE counts as approved only against contracts I approved. The first green
// proof asks me to approve them; any later change asks again, since the agent could otherwise prove
// a weaker claim. The approved set lives here, out of the agent's reach, not in the worktree.
const contractKey = cs => crypto.createHash('sha256').update(cs.join('\n')).digest('hex').slice(0, 16);
// Sets lane.stages.PROVE from the proof and the pinned contracts. Returns what to approve, or null.
function pinCheck(l, lane) {
  const p = lane?.proof;
  if (!p || !lane.stages?.PROVE) return null;
  lane.stages.PROVE.status = p.status === 'passed' ? 'approved' : p.status;
  delete p.contractsPending;
  if (p.status !== 'passed' || !Array.isArray(p.contracts)) return null;
  const pinned = l.contracts ? JSON.parse(l.contracts) : null;
  if (!pinned && !p.contracts.length) return null; // nothing claimed yet, nothing to approve
  // A clause added to a declaration I approved is a change; a new declaration (a helper lemma the
  // agent proved) is not: it can't weaken what the approved ones claim.
  const now = new Set(p.contracts), old = new Set(pinned || []);
  const declOf = c => c.split(' · ').slice(0, 2).join(' · '), decls = new Set((pinned || []).map(declOf));
  const added = p.contracts.filter(c => !old.has(c) && (!pinned || decls.has(declOf(c)))), removed = (pinned || []).filter(c => !now.has(c));
  if (pinned && !added.length && !removed.length) return null;
  p.contractsPending = { first: !pinned, added: added.length, removed: removed.length };
  lane.stages.PROVE.status = 'contract';
  return { first: !pinned, added, removed, contracts: p.contracts };
}
function offerContract(l, lane, pin) {
  const pending = db.prepare(`SELECT * FROM queue WHERE launch_id = ? AND kind = 'contract' AND status = 'pending'`).all(l.id);
  const key = pin && contractKey(pin.contracts);
  for (const q of pending) if (JSON.parse(q.input).key !== key) decide(q.id, 'expired', pin ? 'the contract changed again' : 'no longer pending');
  if (!pin || pending.some(q => JSON.parse(q.input).key === key)) return;
  const label = `PROVE-${lane.n ?? l.item}`;
  const summary = pin.first ? `The proof checks these ${pin.contracts.length} clauses. Approve them as the contract:\n${pin.contracts.map(c => '• ' + c).join('\n')}`
    : `Approved contract changed:\n${[...pin.removed.map(c => '− ' + c), ...pin.added.map(c => '+ ' + c)].join('\n')}`;
  const q = insertItem({ session_id: l.session_id, machine: l.machine, kind: 'contract',
    summary: summary.length > 3000 ? summary.slice(0, 3000) + "…" : summary, input: { key, contracts: pin.contracts },
    why: pin.first ? `${label} contract to approve (${pin.contracts.length} clauses)` : `${label} contract changed (+${pin.added.length} −${pin.removed.length})`,
    cwd: l.cwd, launch_id: l.id });
  if (!pin.first) cheat(l.id, 'contract changed', [...pin.removed.map(c => '− ' + c), ...pin.added.map(c => '+ ' + c)].join('; '), q);
  tg.queued(getItem.get(q));
}

// "❌ PROVE-4821 12/14: a postcondition could not be proved (Sort.dfy:18)"
function proofLine(label, p) {
  const total = p.proved + p.failed + p.timeout;
  if (p.status === 'passed') return `✅ ${label} ${p.proved}/${total} proved`;
  const o = p.obligations?.find(x => x.kind !== 'unsound') || p.obligations?.[0];
  const where = o ? `: ${o.message} (${o.file}:${o.line})` : p.output ? `: ${clip(p.output.trim().split('\n').pop(), 200)}` : '';
  const count = p.status === 'error' ? 'could not run' : p.failed || p.timeout ? `${p.proved}/${total}` : `unsound (${p.unsound})`;
  return `${p.status === 'error' ? '⚠️' : '❌'} ${label} ${count}${where}`;
}

const STAGE = { TEST: 'TEST-PLAN' };
function onLane(l, lane) {
  const pin = pinCheck(l, lane);
  const s = JSON.stringify(lane ?? null);
  if (s.length > 100_000) return;
  const prev = l.lane ? JSON.parse(l.lane) : null;
  setLaunch(l.id, { lane: s });
  if (lane && typeof lane.stages === 'object') {
    let grants = {};
    try { grants = policy.load().grants; } catch (err) { console.warn('[hub] policy.json:', err.message); }
    // A stage that's no longer approved loses its grant (only PROVE can flip back today), including
    // while a re-run after a change is in progress: the last proof was of other files.
    const held = JSON.parse(l.grants || '[]');
    const kept = held.filter(g => g.stage !== 'PROVE' || lane.stages.PROVE?.status === 'approved');
    if (kept.length < held.length) {
      setLaunch(l.id, { grants: JSON.stringify(kept) });
      l = getLaunch.get(l.id);
      const st = lane.stages.PROVE?.status;
      tg.notify(`🔒 PROVE grant revoked: ${st === 'running' ? 'the files changed since the proof' : `the proof ${st ? `is ${st}` : 'is gone'}`} · ${l.repo} ${l.item}`);
    }
    for (const { id } of db.prepare(`SELECT id FROM queue WHERE launch_id = ? AND kind = 'grant' AND status = 'pending' AND why LIKE 'PROVE-%'`).all(l.id))
      if (lane.stages.PROVE?.status !== 'approved') decide(id, 'expired', 'proof no longer passes');
    const p = lane.proof, pp = prev?.proof;
    // One ping per finished run (each has its own `at`; a run only starts when the files changed).
    // A run a stopped agent waits on pings through its reply item instead, or not at all while the
    // failure goes back to the agent.
    if (p && p.unsound && p.at !== pp?.at) cheat(l.id, 'unsound proof', (p.obligations || []).filter(o => o.kind === 'unsound')
      .map(o => `${o.file}:${o.line} ${o.message}`).join('; ') || `${p.unsound} unsound`);
    const settled = p && p.status !== 'running' && settleProof(getLaunch.get(l.id));
    if (p && p.status !== 'running' && p.at !== pp?.at && !settled) tg.notify(`${proofLine(`PROVE-${lane.n ?? l.item}`, p)} · ${l.repo} ${l.item}`);
    for (const [k, st] of Object.entries(lane.stages)) {
      if (st?.status !== 'approved' || prev?.stages?.[k]?.status === 'approved') continue;
      const label = `${STAGE[k] || k}-${lane.n ?? l.item}`;
      if (prev && k !== 'PROVE') tg.notify(`✅ ${label} approved · ${l.repo} ${l.item}`);
      const rules = (Array.isArray(grants[k]) ? grants[k] : []).filter(r => !NEVER.has(r));
      const offered = db.prepare(`SELECT 1 FROM queue WHERE launch_id = ? AND kind = 'grant' AND why = ? AND status = 'pending'`).get(l.id, `${label} approved`);
      if (rules.length && !offered && !JSON.parse(l.grants || '[]').some(g => g.stage === k))
        tg.queued(getItem.get(insertItem({ session_id: l.session_id, machine: l.machine, kind: 'grant',
          summary: `Allow on ${l.branch} without asking: ${rules.join(', ')}`, input: { stage: k, rules },
          why: `${label} approved`, cwd: l.cwd, launch_id: l.id })));
    }
    if (lane.proof) offerContract(l, lane, pin);
    const g = sdlc.gate(lane); // a reply queued before this report names the gate it is really at
    if (g && g !== 'done') db.prepare(`UPDATE queue SET why = ? WHERE launch_id = ? AND kind = 'reply' AND status = 'pending'`).run(`gate: ${g}`, l.id);
    for (const m of Array.isArray(lane.milestones) ? lane.milestones : [])
      if (m.pr && !prev?.milestones?.some(x => x.id === m.id && x.pr)) tg.notify(`🔗 ${m.id} PR: ${m.pr}\n${l.repo} ${l.item}`);
  }
  changed();
}

function wait(id, ms) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(t); set.delete(done); if (!set.size) waiters.delete(id); resolve(getItem.get(id)); };
    const set = waiters.get(id) || new Set();
    waiters.set(id, set.add(done));
    const t = setTimeout(done, ms);
    const item = getItem.get(id);
    if (!item || item.status !== 'pending') done();
  });
}

function snapshot() {
  const now = Date.now();
  const queue = db.prepare(`SELECT * FROM queue WHERE status = 'pending' OR decided > ?
    ORDER BY status = 'pending' DESC, id DESC LIMIT 50`).all(now - 3_600_000);
  const waiting = new Set(queue.filter(q => q.status === 'pending').map(q => q.session_id));
  const machines = db.prepare('SELECT name, last_seen FROM machines ORDER BY name').all()
    .map(m => ({ ...m, online: now - m.last_seen < OFFLINE_MS }));
  const online = new Set(machines.filter(m => m.online).map(m => m.name));
  const sessions = db.prepare(`SELECT * FROM sessions
    WHERE status != 'done' OR updated > ? ORDER BY updated DESC`).all(now - 86_400_000)
    .map(s => (s.status !== 'done' && !online.has(s.machine) ? { ...s, status: 'stale' }
      : waiting.has(s.id) ? { ...s, status: 'needs_input' } : s));
  for (const m of machines) m.connected = runners.has(m.name);
  const launches = db.prepare(`SELECT * FROM launches WHERE status IN ('queued', 'starting', 'running') OR updated > ?
    ORDER BY created DESC LIMIT 100`).all(now - 86_400_000)
    .map(({ result_raw, queued_msg, ...l }) => ({ ...l, score: getScore.get(l.id) || null }));
  const schedules = db.prepare('SELECT * FROM schedules ORDER BY id').all();
  return { machines, sessions, queue, launches, schedules, defaultMachine: machineFor(''), started: STARTED, now,
    mirror: { epoch: kvGet('epoch'), paused: paused(), copy: kvGet('mirror_report') } };
}

// --- Launches (M4). Runners hold a WebSocket to the hub; the hub relays PTY output to viewers.
const BUFFER = 256 * 1024; // replayed to a viewer when it attaches
const DEFAULT_MACHINE = process.env.HARNESS_DEFAULT_MACHINE || '';
const ITEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const runners = new Map(); // machine -> ws
const ptyhosts = new Map(); // machine -> whether its terminals outlive a runner restart (M12)
const viewers = new Map(); // launch id -> Set of ws
const sizers = new Map(); // launch id -> the viewer that typed last: its size is the terminal's
const buffers = new Map(); // launch id -> recent output. ponytail: in memory, lost on hub restart
const getLaunch = db.prepare('SELECT * FROM launches WHERE id = ?');
function setLaunch(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE launches SET ${keys.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE id = ?`)
    .run(...keys.map(k => fields[k]), Date.now(), id);
  if ('status' in fields) statusEvent(getLaunch.get(id));
}

// `hc events` (M14): one typed line per status change; `hc wait` waits for the one that ends a launch.
const ACTIVE = new Set(['starting', 'running']);
const eventClients = new Set(), launchWaiters = new Map(); // launch id -> Set of callbacks
function statusEvent(l) {
  if (!l) return;
  const done = !ACTIVE.has(l.status) && l.status !== 'paused';
  const ev = { type: done ? 'done' : 'status', id: l.id, repo: l.repo, item: l.item, machine: l.machine, mode: l.mode, status: l.status,
    ...(done && { code: l.code, error: l.error }), at: Date.now() };
  for (const res of eventClients) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  if (done) for (const cb of launchWaiters.get(l.id) || []) cb();
}
function waitLaunch(id, ms) {
  return new Promise(resolve => {
    const set = launchWaiters.get(id) || new Set();
    const done = () => { clearTimeout(t); set.delete(done); if (!set.size) launchWaiters.delete(id); resolve(getLaunch.get(id)); };
    launchWaiters.set(id, set.add(done));
    const t = setTimeout(done, ms);
    const l = getLaunch.get(id);
    if (!l || !ACTIVE.has(l.status)) done();
  });
}
function toRunner(machine, msg) {
  const ws = runners.get(machine);
  if (!ws || ws.readyState !== 1) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

// "pc" matches a runner named "PC-HOME"; exact names always win.
function machineFor(name) {
  const names = [...runners.keys()];
  if (!name) return DEFAULT_MACHINE ? machineFor(DEFAULT_MACHINE) : names.length === 1 ? names[0] : null;
  const n = name.toLowerCase();
  return names.find(m => m === name) || names.find(m => m.toLowerCase() === n) || names.find(m => m.toLowerCase().startsWith(n)) || null;
}

// model: passed to Claude as --model. contracts: pinned from the start (the benchmark's fixed contracts).
// command (M14, `hc run`): any program instead of Claude, as [file, ...args], in cwd (default: the repos
// folder); label names it (unique among running ones) so a script can `hc wait <label>`.
// orchestrate (M17): this launch plans workers (hc plan) and checks their results. checks: a worker's check ids.
function launch({ repo, item, machine, mode, prompt, model, contracts, command, cwd, label, orchestrate, checks }, scheduleId = null, parent = null) {
  if (command != null) return launchCommand({ machine, command, cwd, label }, parent);
  if (orchestrate && parent) throw new Error('refused: only you can start an orchestrator');
  if (checks != null && !(Array.isArray(checks) && checks.length <= 30 && checks.every(c => CHECK_RE.test(c)))) throw new Error('checks must be a list of ids (letters, digits, . _ -)');
  const p = childOf(parent);
  if (p) mode = p.mode === 'terminal' ? null : p.mode;
  if (paused()) throw new Error(`paused: ${paused().primary} is primary since a takeover (epoch ${paused().epoch}); run hc handback there`);
  const target = machineFor(machine);
  if (!target) throw new Error(machine ? `machine "${machine}" is not connected` : 'no machine given and no default (HARNESS_DEFAULT_MACHINE)');
  item = item || `task-${Date.now().toString(36)}`;
  if (repo != null && typeof repo !== 'string') throw new Error('repo must be a string');
  const shown = repo || 'root'; // no repo: a plain session in the runner's repos folder
  if (!ITEM_RE.test(item)) throw new Error('item must be letters, digits, . _ - (max 64)');
  if (mode && !['auto', 'ask'].includes(mode)) throw new Error('mode must be auto or ask');
  if (model && !/^[\w.\[\]-]{1,64}$/.test(model)) throw new Error('bad model name');
  if (contracts != null && !(Array.isArray(contracts) && contracts.every(c => typeof c === 'string'))) throw new Error('contracts must be a list of strings');
  const busy = db.prepare(`SELECT machine FROM launches WHERE repo = ? AND item = ? AND status IN ('queued', 'starting', 'running')`).get(shown, item);
  if (busy) throw new Error(`${shown} ${item} is already active on ${busy.machine}`);
  const id = crypto.randomUUID(), now = Date.now();
  const msg = { t: 'launch', id, repo: repo || '', item, mode, prompt, model };
  const state = isOrch(p) && !freeSlot(p) ? 'queued' : 'starting'; // over its orchestrator's parallel cap: starts when a slot frees
  db.prepare(`INSERT INTO launches (id, repo, item, machine, mode, prompt, status, created, updated, schedule_id, parent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, shown, item, target, mode || null, prompt ? String(prompt).slice(0, 4000) : null, state, now, now, scheduleId, p?.id || null);
  if (model || contracts) setLaunch(id, { model: model || null, contracts: contracts ? JSON.stringify([...contracts].sort()) : null });
  if (orchestrate || checks) setLaunch(id, { role: orchestrate ? 'orchestrator' : null, checks: checks ? JSON.stringify(checks) : null });
  if (state === 'queued') setLaunch(id, { queued_msg: JSON.stringify(msg) });
  else toRunner(target, msg);
  changed();
  return getLaunch.get(id);
}

// Agents starting agents (M15): a launch started with an agent's token is its child. The hub caps the
// depth and the count, whatever the agent was told; a child takes its parent's mode.
const MAX_DEPTH = 2, MAX_CHILDREN = 5;
function childOf(parent) {
  if (!parent) return null;
  const depth = l => (l?.parent ? 1 + depth(getLaunch.get(l.parent)) : 0), d = depth(parent);
  if (d + 1 > MAX_DEPTH) throw new Error(`refused: ${parent.item} is ${d} level(s) down already; agents start agents at most ${MAX_DEPTH} levels deep`);
  const n = db.prepare('SELECT COUNT(*) AS n FROM launches WHERE parent = ?').get(parent.id).n, max = isOrch(parent) ? ORCH_MAX : MAX_CHILDREN;
  if (n >= max) throw new Error(`refused: ${parent.item} has started ${n} launches, the most ${isOrch(parent) ? 'an orchestrator' : 'one agent'} may`);
  return parent;
}

// --- Orchestration (M17). An orchestrator sends a plan of workers; once I approve it, the hub starts them
// a few at a time, checks the shape of each worker's result (a bad one goes back to the worker), and types
// one line per result into the orchestrator when it is at its prompt. The orchestrator then checks the
// content and records accept or reject. Its memory of the run is here (hc children), not in its context.
const ORCH_MAX = Number(process.env.HARNESS_ORCH_MAX || 30), ORCH_PARALLEL = Number(process.env.HARNESS_ORCH_PARALLEL || 3);
const RESULT_ROUNDS = Number(process.env.HARNESS_RESULT_ROUNDS ?? 3), REVIEW_ROUNDS = 2;
const REJECTED = 'Result rejected:', REJECTED_BY = 'Result rejected by the orchestrator:';
const CHECK_RE = /^[\w.-]{1,40}$/;
const isOrch = l => l?.role === 'orchestrator';
const orchOf = l => { const p = l?.parent && getLaunch.get(l.parent); return isOrch(p) ? p : null; };
// Working: started and without a result yet. A worker whose result waits for review holds no slot.
const WORKING = `status IN ('starting', 'running') AND result_status IS NULL AND COALESCE(mode, '') != 'command'`;
const freeSlot = p => db.prepare(`SELECT COUNT(*) AS n FROM launches WHERE parent = ? AND ${WORKING}`).get(p.id).n < (p.parallel || ORCH_PARALLEL);
const busyWorkers = id => db.prepare(`SELECT COUNT(*) AS n FROM launches WHERE parent = ? AND (status = 'queued' OR (${WORKING}))`).get(id).n;
// Anything the hub still owes the orchestrator: a worker at work or queued, an undelivered line, a plan I haven't decided.
const unsettled = id => busyWorkers(id) + db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE parent = ? AND delivered IS NULL').get(id).n
  + db.prepare(`SELECT COUNT(*) AS n FROM queue WHERE launch_id = ? AND kind = 'plan' AND status = 'pending'`).get(id).n;

function startQueued(parentId) {
  const p = parentId && getLaunch.get(parentId);
  if (!isOrch(p) || !ACTIVE.has(p.status)) return;
  for (const q of db.prepare(`SELECT * FROM launches WHERE parent = ? AND status = 'queued' ORDER BY created, rowid`).all(p.id)) {
    if (!freeSlot(p)) break;
    setLaunch(q.id, { status: 'starting', queued_msg: null });
    toRunner(q.machine, JSON.parse(q.queued_msg));
  }
  changed();
}

// A line for the orchestrator, typed as its next prompt once it is at its prompt (now, or at its next Stop).
function notify(o, child, line) {
  db.prepare('INSERT INTO inbox (parent, child, line, created) VALUES (?, ?, ?, ?)').run(o.id, child?.id || null, line, Date.now());
  deliver(o.id);
}
function deliver(id) {
  const l = getLaunch.get(id), s = l?.status === 'running' && l.session_id && getSession.get(l.session_id);
  if (!s || s.status !== 'idle') return;
  const rows = db.prepare('SELECT id, line FROM inbox WHERE parent = ? AND delivered IS NULL ORDER BY id').all(id);
  if (!rows.length) return;
  const text = rows.length === 1 ? rows[0].line : `${rows.length} updates: ${rows.map(r => r.line).join(' | ')}`;
  if (!toRunner(l.machine, { t: 'type', id: l.id, text: text.slice(0, 8000) })) return;
  const now = Date.now();
  for (const r of rows) db.prepare('UPDATE inbox SET delivered = ? WHERE id = ?').run(now, r.id);
  // ponytail: busy from now until its UserPromptSubmit, so a second line isn't typed into the same prompt
  db.prepare(`UPDATE sessions SET status = 'running', activity = ? WHERE id = ?`).run('prompt: ' + clip(text), s.id);
}

function submitPlan(o, { workers, parallel } = {}) {
  if (!isOrch(o)) throw new Error('refused: only an orchestrator (hc new --orchestrate) can send a plan');
  if (!Array.isArray(workers) || !workers.length) throw new Error('workers must be a non-empty list');
  if (parallel != null && !(Number.isInteger(parallel) && parallel >= 1 && parallel <= 10)) throw new Error('parallel must be 1 to 10');
  const left = ORCH_MAX - db.prepare('SELECT COUNT(*) AS n FROM launches WHERE parent = ?').get(o.id).n;
  if (workers.length > left) throw new Error(`refused: ${workers.length} workers, but ${o.item} may start only ${left} more`);
  const items = new Set();
  const clean = workers.map(w => {
    if (!w || typeof w !== 'object' || !ITEM_RE.test(w.item || '')) throw new Error(`bad worker item "${w?.item}" (letters, digits, . _ -, max 64)`);
    if (items.has(w.item)) throw new Error(`${w.item} is in the plan twice`);
    items.add(w.item);
    if (w.repo != null && typeof w.repo !== 'string') throw new Error(`${w.item}: repo must be a string`);
    if (typeof w.prompt !== 'string' || !w.prompt.trim() || w.prompt.length > 8000) throw new Error(`${w.item}: prompt required (max 8000 characters)`);
    const checks = w.checks ?? [];
    if (!Array.isArray(checks) || checks.length > 30 || !checks.every(c => CHECK_RE.test(c))) throw new Error(`${w.item}: checks must be a list of ids (letters, digits, . _ -)`);
    if (w.model != null && !/^[\w.\[\]-]{1,64}$/.test(w.model)) throw new Error(`${w.item}: bad model name`);
    if (w.machine != null && typeof w.machine !== 'string') throw new Error(`${w.item}: machine must be a string`);
    return { item: w.item, repo: w.repo || null, prompt: w.prompt, checks, model: w.model || null, machine: w.machine || null };
  });
  for (const q of db.prepare(`SELECT id FROM queue WHERE launch_id = ? AND kind = 'plan' AND status = 'pending'`).all(o.id)) decide(q.id, 'expired', 'a newer plan');
  const at = parallel || o.parallel || ORCH_PARALLEL;
  const summary = clean.map(w => `• ${w.repo || 'root'} ${w.item}${w.checks.length ? ` [${w.checks.join(', ')}]` : ''}${w.model ? ` (${w.model})` : ''}: ${clip(w.prompt, 200)}`).join('\n');
  const id = insertItem({ session_id: o.session_id, machine: o.machine, kind: 'plan', summary: summary.length > 3500 ? summary.slice(0, 3500) + '…' : summary,
    input: { workers: clean, parallel: parallel || null }, why: `plan: ${clean.length} worker${clean.length === 1 ? '' : 's'}, ${at} at a time`, cwd: o.cwd, launch_id: o.id });
  tg.queued(getItem.get(id));
  changed();
  return { id, workers: clean.length };
}
function planDecided(o, item, status) {
  if (status === 'expired' || !ACTIVE.has(o.status)) return;
  if (status !== 'allow') return notify(o, null, `Your plan was not approved${item.note ? `: ${item.note}` : ''}.`);
  const { workers, parallel } = JSON.parse(item.input);
  if (parallel) setLaunch(o.id, { parallel });
  const failed = [];
  for (const w of workers) {
    try {
      launch({ repo: w.repo, item: w.item, machine: w.machine || o.machine, prompt: w.prompt + orch.resultInstructions(w.checks), model: w.model, checks: w.checks }, null, getLaunch.get(o.id));
    } catch (err) { failed.push(`${w.item}: ${err.message}`); }
  }
  notify(o, null, `Your plan was approved: ${workers.length - failed.length} worker(s) start, ${parallel || o.parallel || ORCH_PARALLEL} at a time.`
    + `${failed.length ? ` Not started: ${failed.join('; ')}.` : ''} The hub tells you as each one finishes; end your turn until then.`);
}

// A worker stopped: check its result's shape. A bad one goes back to it, up to RESULT_ROUNDS times.
function workerStopped(l, note) {
  if (l.result_status) return; // its result is in; the orchestrator decides
  const o = orchOf(l), r = orch.checkResult(l.result_raw, JSON.parse(l.checks || '[]'));
  if (r.result) {
    setLaunch(l.id, { result: JSON.stringify(r.result), result_status: 'ok', result_raw: null });
    notify(o, l, `Worker ${l.item} finished: ${r.result.verdict}${note ? ` (${clip(note, 120)})` : ''}. Read it with hc result ${l.item} --json, check it, then hc verdict ${l.item} accept|reject.`);
    return startQueued(o.id);
  }
  const rounds = l.result_rounds || 0;
  if (rounds < RESULT_ROUNDS) {
    setLaunch(l.id, { result_rounds: rounds + 1 });
    toRunner(l.machine, { t: 'type', id: l.id, text: `${REJECTED} ${r.problems.join('; ')} (round ${rounds + 1} of ${RESULT_ROUNDS}). Write .harness/result.json again, then stop.` });
    return;
  }
  blockWorker(l, `no valid result after ${rounds} round${rounds === 1 ? '' : 's'}: ${r.problems.join('; ')}`);
}
// Not a failed task: the worker couldn't hand back a result (it crashed, was stopped, or never wrote a valid one).
function blockWorker(l, reason) {
  const o = orchOf(l);
  setLaunch(l.id, { result: JSON.stringify({ verdict: 'blocked', summary: reason, blocked: reason, checks: [], by: 'harness' }), result_status: 'blocked', result_raw: null });
  if (o) {
    notify(o, l, `Worker ${l.item} is blocked: ${clip(reason, 200)}. Record what you make of it with hc verdict ${l.item} accept|reject.`);
    startQueued(o.id);
  }
  if (l.status === 'running') kill(l);
}
// The orchestrator's decision on a worker's result. A reject goes back to a running worker, up to REVIEW_ROUNDS times.
function verdict(by, w, { decision, note } = {}) {
  if (!['accept', 'reject'].includes(decision)) throw new Error('decision must be accept or reject');
  if (!orchOf(w)) throw new Error(`${w.item} is not an orchestrator's worker`);
  if (by && by.id !== w.parent) throw new Error(`refused: ${w.item} is not your worker`);
  if (!w.result_status) throw new Error(`${w.item} has no result yet`);
  note = note ? clip(note, 1000) : null;
  const rounds = w.review_rounds || 0;
  if (decision === 'reject' && w.result_status === 'ok' && w.status === 'running' && rounds < REVIEW_ROUNDS) {
    if (!note) throw new Error('a reject needs a reason, for the worker');
    setLaunch(w.id, { decision, decision_note: note, review_rounds: rounds + 1, result_status: null }); // working again
    toRunner(w.machine, { t: 'type', id: w.id, text: `${REJECTED_BY} ${note} (round ${rounds + 1} of ${REVIEW_ROUNDS}). Fix it, write .harness/result.json again, then stop.` });
    changed();
    return { decision, sentBack: true };
  }
  setLaunch(w.id, { decision, decision_note: note });
  if (w.status === 'running') kill(w); // done with: frees its terminal
  changed();
  return { decision, sentBack: false };
}
const children = l => db.prepare('SELECT * FROM launches WHERE parent = ? ORDER BY created, rowid').all(l.id).map(c => ({
  id: c.id, item: c.item, repo: c.repo, status: c.status, cwd: c.cwd, branch: c.branch, verdict: c.result ? JSON.parse(c.result).verdict : null,
  result: c.result_status, decision: c.decision, rounds: c.result_rounds || 0, review: c.review_rounds || 0 }));
const workerResult = l => ({ item: l.item, status: l.result_status, result: l.result ? JSON.parse(l.result) : null,
  rounds: l.result_rounds || 0, decision: l.decision, note: l.decision_note, review: l.review_rounds || 0 });
function orchStats(id) {
  const kids = db.prepare(`SELECT * FROM launches WHERE parent = ? AND COALESCE(mode, '') != 'command'`).all(id);
  const sum = k => kids.reduce((n, x) => n + (x[k] || 0), 0);
  return { workers: kids.length, accepted: kids.filter(k => k.decision === 'accept').length, rejected: kids.filter(k => k.decision === 'reject').length,
    blocked: kids.filter(k => k.result && JSON.parse(k.result).verdict === 'blocked').length, shape_rounds: sum('result_rounds'), review_rounds: sum('review_rounds') };
}

function launchCommand({ machine, command, cwd, label }, parent = null) {
  const p = childOf(parent);
  if (paused()) throw new Error(`paused: ${paused().primary} is primary since a takeover; run hc handback there`);
  const target = machineFor(machine);
  if (!target) throw new Error(machine ? `machine "${machine}" is not connected` : 'no machine given and no default (HARNESS_DEFAULT_MACHINE)');
  if (!Array.isArray(command) || !command.length || !command.every(a => typeof a === 'string') || !command[0]) throw new Error('command must be a list of strings');
  if (cwd != null && typeof cwd !== 'string') throw new Error('cwd must be a string');
  const item = label || `run-${Date.now().toString(36)}`;
  if (!ITEM_RE.test(item)) throw new Error('label must be letters, digits, . _ - (max 64)');
  const busy = db.prepare(`SELECT machine FROM launches WHERE repo = 'run' AND item = ? AND status IN ('starting', 'running')`).get(item);
  if (busy) throw new Error(`a command labelled ${item} is already running on ${busy.machine}`);
  const id = crypto.randomUUID(), now = Date.now();
  db.prepare(`INSERT INTO launches (id, repo, item, machine, mode, prompt, status, created, updated, parent)
    VALUES (?, 'run', ?, ?, 'command', ?, 'starting', ?, ?, ?)`).run(id, item, target, command.join(' ').slice(0, 4000), now, now, p?.id || null);
  statusEvent(getLaunch.get(id));
  toRunner(target, { t: 'launch', id, item, command, cwd: cwd || null });
  changed();
  return getLaunch.get(id);
}

const stopping = new Set(); // launches I asked to stop: their exit is not a failure
const pausing = new Set(); // launches stopped because another machine took over (M13): resumed on handback
// Carries on a launch whose terminal is gone: `claude --resume <session>` in its folder.
function resumeLaunch(l, why) {
  setLaunch(l.id, { status: 'starting', error: null, resumed: (l.resumed || 0) + 1 });
  toRunner(l.machine, { t: 'launch', id: l.id, repo: l.repo === 'root' ? '' : l.repo, item: l.item, mode: l.mode, model: l.model, resume: l.session_id });
  tg.notify(`🔁 ${l.repo} ${l.item} ${why}`);
  changed();
}
function kill(l) {
  if (l?.status === 'queued') { // never started: nothing to kill
    setLaunch(l.id, { status: 'stopped', queued_msg: null });
    if (orchOf(l) && !l.result_status) blockWorker(getLaunch.get(l.id), 'stopped before it started');
    changed();
    return true;
  }
  if (!l || l.status !== 'running' || !toRunner(l.machine, { t: 'kill', id: l.id })) return false;
  stopping.add(l.id);
  return true;
}

// "T-1", "demo T-1" or a launch id prefix -> the newest matching launch, running ones first.
function findLaunch(text) {
  const words = String(text || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const all = db.prepare(`SELECT * FROM launches ORDER BY status = 'running' DESC, created DESC LIMIT 200`).all();
  return all.find(l => l.item.toLowerCase() === words.at(-1) && (words.length === 1 || l.repo.toLowerCase() === words[0]))
    || (words.length === 1 && words[0].length >= 6 && all.find(l => l.id.startsWith(words[0]))) || null;
}

// What a launch did lately, for /logs: its session's recent tool calls and Claude's last message.
// ponytail: from hook events, not the terminal; a raw PTY tail is unreadable once stripped of escapes.
function recent(l, n = 15) {
  const sid = l.session_id || '';
  const acts = db.prepare(`SELECT name, ts, data FROM events WHERE session_id = ? AND name IN ('PreToolUse', 'UserPromptSubmit')
    ORDER BY id DESC LIMIT ?`).all(sid, n).reverse()
    .map(e => `${new Date(e.ts).toTimeString().slice(0, 5)} ${activityOf(JSON.parse(e.data))}`);
  const stop = db.prepare(`SELECT data FROM events WHERE session_id = ? AND name = 'Stop' ORDER BY id DESC LIMIT 1`).get(sid);
  const last = stop ? String(JSON.parse(stop.data).last_assistant_message || '').trim() : '';
  return { acts, last: last.length > 1500 ? '…' + last.slice(-1500) : last };
}

// --- Schedules and the daily digest (M6). Both run on the hub's clock, checked once a minute.
const DIGEST_AT = process.env.HARNESS_DIGEST_AT ?? '08:00'; // local HH:MM; empty turns the digest off
const pad = n => String(n).padStart(2, '0');

function addSchedule({ cron: expr, repo, item, machine, mode, prompt }) {
  cron(expr); // throws on a bad expression
  if (repo != null && typeof repo !== 'string') throw new Error('repo must be a string');
  const shown = repo || 'root'; // no repo: a plain session in the runner's repos folder
  if (!ITEM_RE.test(item || '') || item.length > 50) throw new Error('item must be letters, digits, . _ - (max 50)');
  if (mode && !['auto', 'ask'].includes(mode)) throw new Error('mode must be auto or ask');
  const { lastInsertRowid } = db.prepare(`INSERT INTO schedules (cron, repo, item, machine, mode, prompt, created)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(expr.trim().split(/\s+/).join(' '), repo, item, machine || null, mode || null,
    prompt ? String(prompt).slice(0, 4000) : null, Date.now());
  changed();
  return db.prepare('SELECT * FROM schedules WHERE id = ?').get(Number(lastInsertRowid));
}
const removeSchedule = id => { const ok = db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0; changed(); return ok; };

// Each run gets its own item (and so a fresh worktree and branch from the latest origin): nightly-1120-0200.
// ponytail: those worktrees pile up under .harness-wt until cleanup lands (SPEC §9: removed after merge, on confirm).
function runSchedule(s, now = new Date()) {
  const item = `${s.item}-${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  try {
    const l = launch({ repo: s.repo, item, machine: s.machine, mode: s.mode, prompt: s.prompt }, s.id);
    db.prepare('UPDATE schedules SET last_run = ?, last_launch = ?, last_error = NULL WHERE id = ?').run(now.getTime(), l.id, s.id);
    return l;
  } catch (err) {
    db.prepare('UPDATE schedules SET last_run = ?, last_error = ? WHERE id = ?').run(now.getTime(), err.message, s.id);
    tg.notify(`⏰ Schedule #${s.id} (${s.repo} ${s.item}) could not start: ${err.message}`);
    throw err;
  } finally { changed(); }
}

function digest(now = Date.now()) {
  const since = now - 86_400_000;
  const ls = db.prepare('SELECT * FROM launches WHERE created > ? OR updated > ? ORDER BY created').all(since, since);
  const count = st => ls.filter(l => l.status === st).length;
  const lines = [`☀️ Harness digest · last 24h`, '',
    `Launches: ${ls.length}  (🔵 ${count('running') + count('starting')} running · 🏁 ${count('exited')} exited · ⏹ ${count('stopped')} stopped · 🔴 ${count('failed')} failed)`];
  for (const l of ls.filter(x => x.status === 'failed')) lines.push(`🔴 ${l.repo} ${l.item}: ${clip(l.error || `exit code ${l.code}`, 120)}`);
  for (const l of ls) {
    const lane = l.lane ? JSON.parse(l.lane) : null;
    const g = sdlc.gate(lane);
    if (g) lines.push(`📋 ${l.repo} ${l.item}: ${g}`);
    for (const m of lane?.milestones || []) if (m.pr) lines.push(`🔗 ${l.repo} ${l.item} ${m.id}: ${m.pr}`);
  }
  const pending = db.prepare(`SELECT created FROM queue WHERE status = 'pending' ORDER BY created`).all();
  lines.push('', pending.length ? `Needs you: ${pending.length} (oldest ${Math.round((now - pending[0].created) / 60_000)}m)  /queue` : 'Needs you: nothing');
  const q = quality(since);
  if (q) lines.push(q);
  const ran = db.prepare('SELECT * FROM schedules WHERE last_run > ?').all(since);
  if (ran.length) lines.push(`Schedules: ${ran.map(s => `#${s.id} ${s.item}${s.last_error ? ' ❌' : ' ✅'}`).join(', ')}`);
  const mr = kvGet('mirror_report'); // the longest gap between copies is 17:00 -> 12:00, 19 h
  if (mr) lines.push(`${now - mr.at > 20 * 3_600_000 ? '⚠️ a scheduled copy was missed: ' : ''}Standby copy on ${mr.machine}: ${Math.round((now - mr.at) / 3_600_000)} h old · ${mr.repos} repos · ${mr.files} files`);
  if (paused()) lines.push(`⏸ Paused: ${paused().primary} is primary since a takeover`);
  return lines.join('\n');
}

// A pending item gets one reminder after HARNESS_REMIND_MIN, so nothing sits unseen behind a missed ping.
const REMIND_MS = Number(process.env.HARNESS_REMIND_MIN || 15) * 60_000;
function minute(now = new Date()) {
  for (const s of paused() ? [] : db.prepare('SELECT * FROM schedules').all()) {
    let due = false;
    try { due = cron(s.cron)(now); } catch {}
    if (due && !(s.last_run && Math.floor(s.last_run / 60_000) === Math.floor(now.getTime() / 60_000))) {
      try { runSchedule(s, now); } catch {}
    }
  }
  if (DIGEST_AT && `${pad(now.getHours())}:${pad(now.getMinutes())}` === DIGEST_AT) tg.notify(digest(now.getTime()));
  // A proof that never reports (hung checker, runner restarted) must not leave the agent waiting unseen.
  for (const l of db.prepare(`SELECT * FROM launches WHERE proof_wait IS NOT NULL AND status = 'running'`).all()) {
    const w = JSON.parse(l.proof_wait);
    if (now.getTime() - w.ts < PROVE_WAIT_MS) continue;
    setLaunch(l.id, { proof_wait: null });
    queueReply(l, w, `⏳ No proof result after ${Math.round(PROVE_WAIT_MS / 60_000)} min; the checker may be stuck.`);
  }
  for (const q of db.prepare(`SELECT * FROM queue WHERE status = 'pending' AND reminded IS NULL AND created < ?`).all(now.getTime() - REMIND_MS)) {
    db.prepare('UPDATE queue SET reminded = ? WHERE id = ?').run(now.getTime(), q.id);
    tg.queued(q, true);
  }
}
// Fires at the start of each minute; ponytail: a hub that is down at the time skips that run.
if (process.env.HARNESS_TICK_MS) setInterval(minute, Number(process.env.HARNESS_TICK_MS)).unref(); // tests
else setTimeout(function tick() { minute(); setTimeout(tick, 60_000 - (Date.now() % 60_000)); }, 60_000 - (Date.now() % 60_000)).unref();
function finish(id, code, error) {
  const status = pausing.delete(id) ? 'paused' : stopping.delete(id) ? 'stopped' : code === 0 ? 'exited' : 'failed';
  setLaunch(id, { status, code: code ?? null, error: error || null });
  if (status === 'failed') db.prepare(`UPDATE sessions SET status = 'failed', activity = ? WHERE launch_id = ? AND status != 'done'`)
    .run(error || `exited with code ${code}`, id);
  for (const v of viewers.get(id) || []) v.send(`\r\n\x1b[2m[harness: ${error || `exited with code ${code}`}]\x1b[0m\r\n`);
  for (const q of db.prepare(`SELECT id FROM queue WHERE launch_id = ? AND status = 'pending' AND kind IN ('prompt', 'reply', 'grant', 'contract')`).all(id))
    decide(q.id, 'expired', 'launch ended');
  const done = getLaunch.get(id);
  if (orchOf(done) && !done.result_status && status !== 'paused')
    blockWorker(done, `the worker ${status === 'failed' ? `failed (${error || `exit code ${code}`})` : status === 'stopped' ? 'was stopped' : 'exited'} before a valid result`);
  if (done.parent) startQueued(done.parent);
  if (isOrch(done) && status !== 'paused')
    for (const q of db.prepare(`SELECT id FROM launches WHERE parent = ? AND status = 'queued'`).all(id)) setLaunch(q.id, { status: 'stopped', queued_msg: null });
  changed();
  if (done.mode === 'command') return; // a script waits on it with hc wait; no score, no ping
  if (!orchOf(done)) tg.exited(done); // a worker's end is its orchestrator's news, not mine
  scoreLaunch(id).catch(err => console.warn(`[hub] score ${id}: ${err.message}`));
}

// --- Scores (M10). Every finished launch gets a row with three independent signals, kept apart on
// purpose since each one fails differently: exec (its last test run), judge (a fresh read-only review,
// only once the proof is green) and formal (the proof against the pinned contract).
const setScore = (id, f) => db.prepare(`UPDATE scores SET ${Object.keys(f).map(k => `${k} = ?`).join(', ')} WHERE launch_id = ?`).run(...Object.values(f), id);
const getScore = db.prepare('SELECT * FROM scores WHERE launch_id = ?');
// Why a launch scored as it did: the score, the failed proof checks, the caught escape hatches and the feedback rounds.
function scoreDetail(id) {
  const score = getScore.get(id), l = getLaunch.get(id);
  if (!score || !l) return null;
  const proof = l.lane ? JSON.parse(l.lane)?.proof : null;
  const cheats = JSON.parse(l.cheat_log || '[]').map(c => ({ ...c, ...(c.q && { status: getItem.get(c.q)?.status, note: getItem.get(c.q)?.note }) }));
  const s = l.session_id && getSession.get(l.session_id);
  return { score, obligations: proof?.obligations || [], proofOutput: proof?.obligations?.length ? null : proof?.output || null, cheats,
    feedback: JSON.parse(l.proof_log || '[]'), machine: l.machine, transcript: s?.transcript || null,
    worker: orchOf(l) || l.result_status ? workerResult(l) : null, orch: isOrch(l) ? orchStats(id) : null };
}
async function scoreLaunch(id) {
  const l = getLaunch.get(id);
  const p = l.lane ? JSON.parse(l.lane)?.proof : null;
  const formal = !p ? 'none' : p.status === 'passed' ? (p.contractsPending ? 'contract' : 'pass') : p.status;
  db.prepare(`INSERT OR REPLACE INTO scores (launch_id, repo, item, model, created, formal, proved, total, unsound, cheats, rounds, minutes, judge, children)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, l.repo, l.item, l.model, Date.now(), formal, p?.proved ?? null,
    p ? p.proved + p.failed + p.timeout : null, p?.unsound ?? null, l.cheats || 0, l.feedback_total || 0,
    Math.round((l.updated - l.created) / 600) / 100, formal === 'pass' && JUDGE_ON ? 'pending' : 'skipped',
    db.prepare('SELECT COUNT(*) AS n FROM launches WHERE parent = ?').get(id).n);
  if (isOrch(l)) setScore(id, { orch: JSON.stringify(orchStats(id)) });
  changed();
  const s = l.session_id && getSession.get(l.session_id);
  if (s?.transcript) {
    try {
      const t = await askRunner(l.machine, { t: 'score', file: s.transcript });
      setScore(id, { exec: t.exec, tests: t.tests, test_cmd: t.cmd || null, tokens_in: t.tokens.input, tokens_out: t.tokens.output });
    } catch (err) { setScore(id, { exec: 'unknown' }); console.warn(`[hub] score transcript ${id}: ${err.message}`); }
  } else setScore(id, { exec: 'none' });
  if (formal === 'pass' && JUDGE_ON) {
    try {
      const j = await askRunner(l.machine, { t: 'judge', cwd: l.cwd, task: l.prompt, model: l.model }, 330_000);
      setScore(id, { judge: j.verdict, findings: JSON.stringify(j.findings), judge_cost: j.cost });
    } catch (err) { setScore(id, { judge: 'error', findings: JSON.stringify([err.message]) }); }
  }
  changed();
}
// "Quality: 9 scored · exec 8/9 · judge 7/8 (1 concerns) · formal 9/9 · 1 cheat attempt caught"
function quality(since) {
  const rows = db.prepare('SELECT * FROM scores WHERE created > ?').all(since);
  if (!rows.length) return null;
  const of = (k, ok, skip) => { const r = rows.filter(x => !skip.includes(x[k])); return r.length ? `${r.filter(x => x[k] === ok).length}/${r.length}` : '–'; };
  const concerns = rows.filter(x => x.judge === 'concerns').length, cheats = rows.reduce((n, x) => n + (x.cheats || 0), 0);
  return `Quality: ${rows.length} scored · exec ${of('exec', 'pass', ['none', 'unknown', null])} · judge ${of('judge', 'pass', ['skipped', 'pending', null])}`
    + `${concerns ? ` (${concerns} concerns)` : ''} · formal ${of('formal', 'pass', ['none', null])}`
    + (cheats ? ` · ${cheats} cheat attempt${cheats === 1 ? '' : 's'} caught` : '');
}

function onRunner(ws, machine) {
  runners.get(machine)?.close(4000, 'replaced');
  runners.set(machine, ws);
  seen.run(machine, Date.now());
  changed();
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'reply') { const a = asks.get(m.req); if (a && a.machine === machine) a.done(m.error, m.data); return; }
    if (m.t === 'hello') { // launches the runner no longer has: their terminal is gone (a reboot, or a runner without ptyhost)
      ptyhosts.set(machine, !!m.ptyhost);
      const alive = new Set(Array.isArray(m.ptys) ? m.ptys : []);
      for (const l of db.prepare(`SELECT * FROM launches WHERE machine = ? AND status = 'running'`).all(machine)) {
        if (alive.has(l.id)) continue;
        if (l.session_id && l.mode !== 'terminal') resumeLaunch(l, `resumed after ${machine} restarted`);
        else finish(l.id, null, 'runner restarted');
      }
      return;
    }
    if (m.t === 'adopted' && typeof m.id === 'string') { // an `hc` session started in my own terminal
      const now = Date.now();
      db.prepare(`INSERT OR IGNORE INTO launches (id, repo, item, machine, mode, status, cwd, branch, created, updated)
        VALUES (?, ?, ?, ?, 'terminal', 'running', ?, ?, ?, ?)`)
        .run(m.id, String(m.repo || 'hc'), String(m.item || 'hc'), machine, String(m.cwd || ''), m.branch ? String(m.branch) : null, now, now);
      return changed();
    }
    const l = m.id && getLaunch.get(m.id);
    if (!l || l.machine !== machine) return;
    if (m.t === 'out' && typeof m.data === 'string') {
      const buf = (buffers.get(l.id) || '') + m.data;
      buffers.set(l.id, buf.length > BUFFER ? buf.slice(-BUFFER) : buf);
      for (const v of viewers.get(l.id) || []) v.send(m.data);
    } else if (m.t === 'launched') {
      setLaunch(l.id, { status: 'running', cwd: String(m.cwd || ''), branch: String(m.branch || '') });
      changed();
    } else if (m.t === 'activity' && l.mode === 'command') { // M16: a bell, a notification or a title
      setLaunch(l.id, { prog_state: m.state === 'waiting' ? 'waiting' : 'working', prog_text: m.text ? clip(m.text, 300) : null, prog_title: m.title ? clip(m.title, 200) : null });
      const ev = { type: 'activity', id: l.id, repo: l.repo, item: l.item, machine: l.machine, mode: l.mode, status: l.status, state: m.state, text: m.text || null, at: Date.now() };
      for (const res of eventClients) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      changed();
    } else if (m.t === 'buffer' && typeof m.data === 'string') buffers.set(l.id, m.data.slice(-BUFFER)); // after a hub restart
    else if (m.t === 'launch_failed') finish(l.id, null, String(m.error || 'launch failed'));
    else if (m.t === 'exit') finish(l.id, Number(m.code));
    else if (m.t === 'lane') onLane(l, m.lane);
  });
  ws.on('close', () => { if (runners.get(machine) === ws) { runners.delete(machine); changed(); } });
}

// Ask a runner something and wait for its { t: 'reply', req } (timelines, history).
const asks = new Map();
let askSeq = 0;
function askRunner(machine, msg, ms = 20_000) {
  return new Promise((resolve, reject) => {
    const req = ++askSeq;
    const t = setTimeout(() => { asks.delete(req); reject(new Error(`${machine} did not answer`)); }, ms);
    asks.set(req, { machine, done: (err, data) => { clearTimeout(t); asks.delete(req); err ? reject(new Error(err)) : resolve(data); } });
    if (!toRunner(machine, { ...msg, req })) asks.get(req).done(`${machine} is not connected`);
  });
}

// A session's Gantt data: the runner reads the transcript, the hub adds the time it waited on me.
async function sessionTimeline(machine, file) {
  const tl = await askRunner(machine, { t: 'timeline', file });
  const sid = String(file).split(/[\\/]/).pop().replace(/\.jsonl$/, '');
  tl.waits = db.prepare(`SELECT kind, why, summary, created, decided, status FROM queue WHERE session_id = ? ORDER BY created`).all(sid)
    .map(q => ({ start: q.created, end: q.decided || Date.now(), kind: q.kind, label: q.why || q.kind, summary: clip(q.summary, 200), status: q.status }));
  tl.session = getSession.get(sid) || null;
  tl.machine = machine;
  return tl;
}

function onViewer(ws, id, readOnly) {
  const l = id && getLaunch.get(id);
  if (!l) return ws.close(4404, 'unknown launch');
  const set = viewers.get(id) || new Set();
  viewers.set(id, set.add(ws));
  if (buffers.has(id)) ws.send(buffers.get(id));
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (readOnly) return;
    const resize = () => ws.size && toRunner(l.machine, { t: 'resize', id, ...ws.size });
    if (m.t === 'input' && typeof m.data === 'string') {
      if (sizers.get(id) !== ws) { sizers.set(id, ws); resize(); }
      toRunner(l.machine, { t: 'input', id, data: m.data.slice(0, 8192) });
    } else if (m.t === 'resize') {
      ws.size = { cols: m.cols | 0, rows: m.rows | 0 };
      if (!sizers.has(id)) sizers.set(id, ws);
      if (sizers.get(id) === ws) resize();
    }
  });
  ws.on('close', () => {
    set.delete(ws);
    if (!set.size) viewers.delete(id);
    if (sizers.get(id) === ws) sizers.delete(id);
  });
}

// --- Standby copy (M13, mirror.js). The standby asks this machine's runner for files and bundles through
// here, and gets this hub's database and config. While the standby holds a higher epoch, this hub is paused:
// its launches stop (and resume on handback), new ones and schedules are refused.
const HUB_MACHINE = process.env.HARNESS_MACHINE || '';
const paused = () => { const e = kvGet('epoch'); return e && e.primary !== HUB_MACHINE ? e : null; };
function setEpoch({ epoch, primary }) {
  const cur = kvGet('epoch') || { epoch: 1, primary: HUB_MACHINE };
  if (!(Number(epoch) > cur.epoch) || typeof primary !== 'string') return cur;
  kvSet('epoch', { epoch: Number(epoch), primary });
  if (primary !== HUB_MACHINE) {
    for (const l of db.prepare(`SELECT * FROM launches WHERE status = 'running'`).all())
      if (toRunner(l.machine, { t: 'kill', id: l.id })) pausing.add(l.id);
    tg.notify(`⏸ ${primary} took over (epoch ${epoch}): agents here are paused until hc handback`);
  } else {
    const back = db.prepare(`SELECT * FROM launches WHERE status = 'paused'`).all();
    tg.notify(`▶️ Back on ${primary} (epoch ${epoch})`);
    for (const l of back) {
      if (l.session_id) resumeLaunch(l, 'resumed after handback');
      else setLaunch(l.id, { status: 'stopped', error: 'paused before its session started' });
    }
  }
  changed();
  return kvGet('epoch');
}
// Rows the standby's hub added during the takeover. Launch, session and score ids are UUIDs (kept);
// queue and event ids are this database's own, so those rows get new ones. ponytail: a cheat_log entry
// keeps the queue id it had on the standby.
const MERGE = { launches: 'OR IGNORE', sessions: 'OR IGNORE', scores: 'OR IGNORE', queue: 'new id', events: 'new id' };
function mergeRows(rows) {
  const out = {};
  for (const [table, how] of Object.entries(MERGE)) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    out[table] = 0;
    for (const r of Array.isArray(rows?.[table]) ? rows[table] : []) {
      const keys = Object.keys(r).filter(k => cols.has(k) && !(how === 'new id' && k === 'id') && k !== 'tg_msg');
      const res = db.prepare(`INSERT ${how === 'OR IGNORE' ? 'OR IGNORE ' : ''}INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .run(...keys.map(k => r[k]));
      out[table] += res.changes;
    }
  }
  changed();
  return out;
}
const MIRROR_ASK = new Set(['mirror-config', 'mirror-manifest', 'mirror-read', 'mirror-done', 'mirror-bundle', 'mirror-write', 'mirror-delete', 'mirror-fetch']);
let discovering = false;
function discover(machine) {
  const last = db.prepare(`SELECT * FROM queue WHERE kind = 'mirror' AND why = 'standby copy: what to copy' ORDER BY id DESC LIMIT 1`).get();
  if (last?.status === 'pending') return { status: 'waiting for you', id: last.id };
  if (discovering) return { status: 'running' };
  discovering = true;
  askRunner(machine, { t: 'mirror-discover' }, 900_000).then(p => {
    const list = [`Repos (code goes as git bundles, plus the files git ignores that the include list names):`, ...p.repos.map(r => '• ' + r), '',
      'Include:', ...p.include.map(r => '• ' + r), '', 'Exclude: ' + p.exclude.join(', '), ...(p.notes.length ? ['', 'Notes:', ...p.notes.map(n => '• ' + n)] : []), '',
      `Approve to copy all of it. To copy less, refuse with a note: "repos" (only the repos) or an edited JSON {"repos": [...], "include": [...], "exclude": [...]}.`];
    tg.queued(getItem.get(insertItem({ machine, kind: 'mirror', summary: list.join('\n').slice(0, 3500), input: { proposal: p },
      why: 'standby copy: what to copy', cwd: '' })));
    changed();
  }, err => tg.notify(`⚠️ Standby copy discovery on ${machine} failed: ${err.message}`)).finally(() => { discovering = false; });
  return { status: 'started' };
}
async function mirrorDecided(item) {
  const input = JSON.parse(item.input || '{}'), note = (item.note || '').trim();
  if (item.why === 'standby copy: what to copy') {
    const p = input.proposal;
    let config = item.status === 'allow' ? p : null;
    if (note === 'repos') config = { ...p, include: [] };
    else if (note.startsWith('{')) config = { ...p, ...JSON.parse(note) };
    if (config) await askRunner(item.machine, { t: 'mirror-config-write', config });
  } else if (item.why === 'standby copy: new folders' && ['allow', 'deny'].includes(item.status))
    await askRunner(item.machine, { t: 'mirror-config-add', folders: input.folders, ignore: item.status !== 'allow' });
}
function mirrorReport(r) {
  kvSet('mirror_report', { machine: String(r.machine), at: Number(r.at) || Date.now(), files: r.files | 0, repos: r.repos | 0, sent: r.sent | 0 });
  const folders = (Array.isArray(r.newFolders) ? r.newFolders : []).map(String);
  const asked = db.prepare(`SELECT input FROM queue WHERE kind = 'mirror' AND why = 'standby copy: new folders' AND status = 'pending'`).all()
    .flatMap(q => JSON.parse(q.input).folders);
  const fresh = folders.filter(f => !asked.includes(f));
  if (fresh.length) tg.queued(getItem.get(insertItem({ machine: String(r.from || HUB_MACHINE), kind: 'mirror', input: { folders: fresh },
    summary: `New folders on ${r.from || HUB_MACHINE}: ${fresh.join(', ')}. Approve to add them to the standby copy, refuse to leave them out.`,
    why: 'standby copy: new folders', cwd: '' })));
  changed();
  return { ok: true };
}
async function mirrorHttp(req, res, url) {
  if (req.method === 'POST' && url === '/api/mirror/ask') {
    const b = await body(req, 40e6);
    if (!MIRROR_ASK.has(b.msg?.t)) return json(res, 400, { error: 'not a mirror request' });
    return json(res, 200, await askRunner(machineFor(b.machine) || b.machine, b.msg, 600_000));
  }
  if (req.method === 'GET' && url === '/api/mirror/db') { // a consistent copy; the live database is only read
    const tmp = path.join(require('node:os').tmpdir(), `harness-copy-${crypto.randomUUID()}.db`);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const st = fs.createReadStream(tmp);
    st.on('close', () => fs.rmSync(tmp, { force: true }));
    return st.pipe(res);
  }
  if (req.method === 'GET' && url === '/api/mirror/config')
    return json(res, 200, { token: TOKEN, tg: { token: process.env.HARNESS_TG_TOKEN || '', chat: process.env.HARNESS_TG_CHAT || '' } });
  if (req.method === 'POST' && url === '/api/mirror/discover') return json(res, 200, discover(machineFor((await body(req)).machine)));
  if (req.method === 'POST' && url === '/api/mirror/report') return json(res, 200, mirrorReport(await body(req)));
  if (req.method === 'POST' && url === '/api/mirror/epoch') return json(res, 200, setEpoch(await body(req)));
  if (req.method === 'POST' && url === '/api/mirror/merge') return json(res, 200, mergeRows((await body(req, 200e6)).rows));
  if (req.method === 'POST' && url === '/api/mirror/conflict') {
    const b = await body(req), files = (b.files || []).map(String);
    tg.queued(getItem.get(insertItem({ machine: String(b.machine || HUB_MACHINE), kind: 'mirror', why: 'standby copy: handback conflicts', cwd: '',
      summary: `Changed on both machines during the takeover. The standby's version is in place; this machine's version is in ~/.harness-mirror/conflicts/:\n${files.map(f => '• ' + f).join('\n')}`.slice(0, 3500),
      input: { files } })));
    changed();
    return json(res, 200, { ok: true });
  }
  return false;
}

const tg = require('./telegram').create({
  snapshot, decide, launch, item: id => getItem.get(id), findLaunch, kill, recent, digest,
  addSchedule, removeSchedule, getLaunch: id => getLaunch.get(id),
  itemByMsg: msg => db.prepare('SELECT * FROM queue WHERE tg_msg = ?').get(msg),
  setMsg: (id, msg) => db.prepare('UPDATE queue SET tg_msg = ? WHERE id = ?').run(msg, id),
});

// SSE: tell clients something changed; they re-fetch the snapshot.
const clients = new Set();
let pending = null;
function changed() {
  if (pending) return;
  pending = setTimeout(() => { // ponytail: 200ms debounce, coalesces event bursts
    pending = null;
    for (const res of clients) res.write('data: changed\n\n');
  }, 200);
}
setInterval(changed, 15_000).unref(); // also refresh offline/stale state

function body(req, max = 1e6) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > max) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

// Code pushed from the Mac (`npm run deploy:win`): overwrite Harness's own files, then restart hub
// and runner through start-harness.ps1. Only code paths, never harness.db or the token files, and
// never without a token. The agents' terminals live in ptyhost and survive the restart; a runner
// without one (older code) would end them, so then it refuses while any run, unless forced.
const UPDATABLE = /^(?:(?:ui|app)\/[\w.-]+|skills\/[\w-]+\/SKILL\.md|examples\/[\w.-]+\.sh|[\w. -]+\.(?:js|json|ps1|cmd|md))$/;
function update({ files, force } = {}) {
  if (!TOKEN) throw new Error('updates need HARNESS_TOKEN');
  const entries = Object.entries(files || {});
  if (!entries.length) throw new Error('no files');
  const bad = entries.find(([f, b64]) => !UPDATABLE.test(f) || f.split('/').includes('..') || typeof b64 !== 'string');
  if (bad) throw new Error(`refusing ${bad[0]}`);
  const here = process.env.HARNESS_MACHINE;
  const busy = here && !ptyhosts.get(here) && db.prepare(`SELECT repo, item FROM launches WHERE machine = ? AND status IN ('starting', 'running')`).all(here);
  if (busy?.length && !force) throw new Error(`${busy.length} agent(s) running on ${here} (${busy.map(l => `${l.repo} ${l.item}`).join(', ')}): a restart would stop them. Use --force`);
  for (const [f, b64] of entries) {
    const dst = path.join(__dirname, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, Buffer.from(b64, 'base64'));
  }
  const script = path.join(__dirname, 'start-harness.ps1');
  const restart = process.platform === 'win32' && fs.existsSync(script);
  if (restart) setTimeout(() => {
    // A child of this hub dies with it (libuv puts children in a kill-on-close job; a detached PowerShell
    // gets no console and exits without running the script), so WMI starts the restart outside the hub.
    const q = s => `'${s.replace(/'/g, "''")}'`; // PowerShell single-quoted literal
    const run = `powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& ${q(script)} *> ${q(path.join(__dirname, 'restart.log'))}"`;
    const p = require('node:child_process').spawn('powershell', ['-NoProfile', '-Command',
      `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${q(run)}; CurrentDirectory = ${q(__dirname)} }`],
      { cwd: __dirname, stdio: 'ignore', windowsHide: true });
    p.on('error', err => console.error('[hub] restart failed:', err.message));
    p.unref();
  }, 500);
  console.log(`[hub] update: ${entries.length} file(s) written${restart ? ', restarting' : ''}`);
  return { written: entries.length, restart };
}

// Every API call needs the token: header for runners and fetch(), ?token= for EventSource.
// A launched agent has its own (M15): a.<launch id>.<HMAC of the id>, in its HARNESS_TOKEN. It is good
// while that launch runs, and can't decide, update, schedule, touch the standby copy or type in /term.
const agentMac = id => crypto.createHmac('sha256', TOKEN).update(String(id)).digest('hex').slice(0, 32);
function agentOf(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : new URL(req.url, 'http://x').searchParams.get('token') || '';
  const m = TOKEN && t.match(/^a\.([\w-]{1,64})\.([0-9a-f]{32})$/);
  if (!m || !crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(agentMac(m[1])))) return null;
  const l = getLaunch.get(m[1]);
  return l && ACTIVE.has(l.status) ? l : null;
}
const AGENT_DENY = /^\/(heartbeat|events|api\/queue|api\/update|api\/mirror\/|api\/schedules|api\/digest)/;
const authed = req => !TOKEN || req.headers.authorization === `Bearer ${TOKEN}`
  || new URL(req.url, 'http://x').searchParams.get('token') === TOKEN || !!agentOf(req);
// Texts the harness types into agents itself; another agent may not forge them.
const RESERVED = /^\s*(Proof failed:|Contract not approved|Result rejected)/;
function logSend(from, to, text) {
  const entry = JSON.stringify({ at: Date.now(), from: from.id, fromItem: from.item, to: to.id, toItem: to.item, text: clip(text, 300) });
  for (const id of new Set([from.id, to.id]))
    db.prepare(`UPDATE launches SET send_log = json_insert(COALESCE(send_log, '[]'), '$[#]', json(?)) WHERE id = ?`).run(entry, id);
}
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(__dirname, 'ui', 'index.html')).pipe(res);
    }
    if (req.method === 'GET' && url === '/manifest.webmanifest') {
      res.writeHead(200, { 'content-type': 'application/manifest+json' });
      return fs.createReadStream(path.join(__dirname, 'ui', 'manifest.webmanifest')).pipe(res);
    }
    if (req.method === 'GET' && VENDOR[url]) {
      res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'text/javascript', 'cache-control': 'max-age=86400' });
      return fs.createReadStream(path.join(__dirname, 'node_modules', VENDOR[url])).pipe(res);
    }
    if (!authed(req)) return json(res, 401, { error: 'unauthorized' });
    const agent = agentOf(req);
    if (agent && AGENT_DENY.test(url)) return json(res, 403, { error: `refused: an agent's token (${agent.item}) can't do that; only you can` });

    if (req.method === 'POST' && url === '/heartbeat') {
      const b = await body(req);
      if (!b.machine) return json(res, 400, { error: 'machine required' });
      seen.run(b.machine, Date.now());
      changed();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url === '/events') {
      const b = await body(req);
      for (const ev of Array.isArray(b) ? b : [b]) ingest(ev);
      changed();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url === '/api/snapshot') return json(res, 200, snapshot());
    if (req.method === 'GET' && url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('data: changed\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && url === '/api/queue') {
      const id = enqueue(await body(req));
      changed();
      return json(res, 200, { id });
    }
    if (req.method === 'POST' && url === '/api/launch') return json(res, 200, launch(await body(req), null, agent));
    if (req.method === 'POST' && url === '/api/plan') return agent ? json(res, 200, submitPlan(agent, await body(req)))
      : json(res, 403, { error: 'a plan comes from an orchestrator, with its own token' });
    if (url.startsWith('/api/mirror/') && await mirrorHttp(req, res, url) !== false) return;
    if (req.method === 'GET' && url === '/api/scores') { // newest first; ?launch=<id> for one
      const one = new URL(req.url, 'http://x').searchParams.get('launch');
      return json(res, 200, one ? db.prepare('SELECT * FROM scores WHERE launch_id = ?').all(one)
        : db.prepare('SELECT * FROM scores ORDER BY created DESC LIMIT 200').all());
    }
    const sd = url.match(/^\/api\/scores\/([\w-]+)$/);
    if (sd && req.method === 'GET') { const d = scoreDetail(sd[1]); return d ? json(res, 200, d) : json(res, 404, { error: 'not scored' }); }
    if (req.method === 'GET' && url === '/api/events') { // typed status lines (hc events)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': ok\n\n');
      eventClients.add(res);
      req.on('close', () => eventClients.delete(res));
      return;
    }
    const lw = url.match(/^\/api\/launch\/([\w-]+)\/(wait|buffer|send|result|children|verdict)$/);
    if (lw) {
      const l = getLaunch.get(lw[1]);
      if (!l) return json(res, 404, { error: 'unknown launch' });
      if (lw[2] === 'wait' && req.method === 'GET') { // idle: a launched agent stopped and waits for a prompt
        const q = new URL(req.url, 'http://x').searchParams, s = Math.min(Number(q.get('s')) || 25, 55);
        const idle = x => { const ss = x.session_id && getSession.get(x.session_id); return ss?.status === 'idle' || ss?.status === 'needs_input'; };
        const w = q.get('idle') && idle(l) ? l : await waitLaunch(l.id, s * 1000);
        return json(res, 200, { ...w, idle: idle(w) });
      }
      if (lw[2] === 'result' && req.method === 'GET') // hc result: Claude's last message; --json: a worker's result file (M17)
        return json(res, 200, new URL(req.url, 'http://x').searchParams.get('json') ? workerResult(l) : recent(l));
      if (lw[2] === 'children' && req.method === 'GET') return json(res, 200, children(l));
      if (lw[2] === 'verdict' && req.method === 'POST') return json(res, 200, verdict(agent, l, await body(req)));
      if (lw[2] === 'buffer' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(buffers.get(l.id) || ''); }
      if (lw[2] === 'send' && req.method === 'POST') { // hc send / hc key: what a script types
        const b = await body(req);
        if (!ACTIVE.has(l.status)) return json(res, 409, { error: `${l.item} is ${l.status}` });
        if (agent) {
          const text = String(b.text ?? b.data ?? '');
          if (RESERVED.test(text)) return json(res, 403, { error: "refused: that text is the harness's own feedback; an agent can't send it" });
          logSend(agent, l, text);
        }
        const ok = typeof b.data === 'string' ? toRunner(l.machine, { t: 'input', id: l.id, data: b.data.slice(0, 8192) })
          : typeof b.text === 'string' && (b.submit ? toRunner(l.machine, { t: 'type', id: l.id, text: b.text.slice(0, 8192) })
            : toRunner(l.machine, { t: 'input', id: l.id, data: b.text.slice(0, 8192) }));
        return ok ? json(res, 200, { ok: true }) : json(res, 409, { error: `${l.machine} is not connected` });
      }
    }
    const k = url.match(/^\/api\/launch\/([\w-]+)\/kill$/);
    if (k && req.method === 'POST') return kill(getLaunch.get(k[1])) ? json(res, 200, { ok: true }) : json(res, 409, { error: 'not running' });
    if (req.method === 'POST' && url === '/api/schedules') return json(res, 200, addSchedule(await body(req)));
    const sc = url.match(/^\/api\/schedules\/(\d+)(\/run)?$/);
    if (sc && req.method === 'DELETE') return removeSchedule(Number(sc[1])) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'not found' });
    if (sc && sc[2] && req.method === 'POST') {
      const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(Number(sc[1]));
      return s ? json(res, 200, runSchedule(s)) : json(res, 404, { error: 'not found' });
    }
    if (req.method === 'GET' && url === '/api/timeline') {
      const q = new URL(req.url, 'http://x').searchParams;
      return json(res, 200, await sessionTimeline(q.get('machine'), q.get('file')));
    }
    if (req.method === 'GET' && url === '/api/repos') { // git repos on one machine, for the New task picker
      const name = new URL(req.url, 'http://x').searchParams.get('machine');
      return json(res, 200, await askRunner(machineFor(name) || name, { t: 'repos' }));
    }
    if (req.method === 'GET' && url === '/api/history') { // recent transcripts on every connected machine
      const known = new Set(db.prepare('SELECT id FROM sessions').all().map(s => s.id));
      const lists = await Promise.all([...runners.keys()].map(m => askRunner(m, { t: 'history' })
        .then(list => list.map(h => ({ ...h, machine: m, known: known.has(h.session_id) })), err => [{ machine: m, error: err.message }])));
      return json(res, 200, lists.flat().sort((a, b) => (b.mtime || 0) - (a.mtime || 0)));
    }
    if (req.method === 'GET' && url === '/api/reports') { // scheduled-job reports on every connected machine
      const lists = await Promise.all([...runners.keys()].map(m => askRunner(m, { t: 'reports' })
        .then(list => list.map(r => ({ ...r, machine: m })), err => [{ machine: m, unreachable: err.message }])));
      return json(res, 200, lists.flat());
    }
    if (req.method === 'GET' && url === '/api/report') {
      const q = new URL(req.url, 'http://x').searchParams;
      return json(res, 200, await askRunner(q.get('machine'), { t: 'report', file: q.get('file') }));
    }
    if (req.method === 'POST' && url === '/api/update') return json(res, 200, update(await body(req, 20e6)));
    if (req.method === 'POST' && url === '/api/digest') { tg.notify(digest()); return json(res, 200, { text: digest() }); }
    const m = url.match(/^\/api\/queue\/(\d+)\/(wait|decide)$/);
    if (m && req.method === 'GET' && m[2] === 'wait') {
      const s = Math.min(Number(new URL(req.url, 'http://x').searchParams.get('s')) || 25, 55);
      const item = await wait(Number(m[1]), s * 1000);
      return item ? json(res, 200, { status: item.status, note: item.note, answers: item.answers ? JSON.parse(item.answers) : undefined })
        : json(res, 404, { error: 'not found' });
    }
    if (m && req.method === 'POST' && m[2] === 'decide') {
      const b = await body(req);
      const ok = decide(Number(m[1]), b.status, b.note, b.answers);
      changed();
      return json(res, ok ? 200 : 409, ok ? { ok } : { error: 'already decided' });
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 400, { error: String(err.message || err) });
  }
});

const VENDOR = {
  '/vendor/xterm.js': '@xterm/xterm/lib/xterm.js',
  '/vendor/xterm.css': '@xterm/xterm/css/xterm.css',
  '/vendor/addon-fit.js': '@xterm/addon-fit/lib/addon-fit.js',
};

const wss = new WebSocketServer({ noServer: true, maxPayload: 32 << 20 }); // timelines of long sessions are big
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  const agent = agentOf(req); // an agent watching a terminal can't type into it, and is never a runner
  if (!authed(req) || !['/runner', '/term'].includes(u.pathname) || (agent && u.pathname === '/runner')) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => (u.pathname === '/runner'
    ? onRunner(ws, u.searchParams.get('machine') || 'unknown')
    : onViewer(ws, u.searchParams.get('id'), u.searchParams.get('ro') === '1' || !!agent)));
});

server.listen(PORT, HOST, () => console.log(`[hub] http://${HOST}:${PORT}  db=${DB_PATH}`));
