// Reads a work item's SDLC state from its worktree's sdlc/ folder (frontmatter
// status of each artifact, plus the PLAN's milestone lines), the same files the SDLC plugin's status command reads.
// The plugin's namespace (`/<ns>:spec`, `/<ns>:sdlc`): HARNESS_SDLC_PLUGIN, default `sdlc`.
const PLUGIN = process.env.HARNESS_SDLC_PLUGIN || 'sdlc';
// ponytail: reads frontmatter `status:` only; a sealed-then-edited artifact (approved-stale) still
// shows approved. Run `sdlc.mjs verify` here if that matters.
const fs = require('node:fs');
const path = require('node:path');

// Lane key -> folder; file names are <KEY>-<NNNN>-<slug>.md.
const DIRS = { SPEC: 'specs', DESIGN: 'design', TEST: 'test-plans', PLAN: 'plans', VERIFY: 'verifications' };

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (m) for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*?)\s*$/); // top-level keys only
    if (kv) out[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

// ### M1 — title, then **Implementation status:** x and **PR:** url under it.
function milestones(text) {
  const out = new Map();
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^###\s+(M\d+)\b\s*[—–-]?\s*(.*)$/);
    if (h) { // the QE lane repeats "### M1" headings: keep the first entry
      cur = out.get(h[1]) || { id: h[1], title: h[2].slice(0, 120), status: 'pending' };
      out.set(h[1], cur);
      continue;
    }
    if (/^#{1,3}\s/.test(line)) { cur = null; continue; }
    const st = cur && line.match(/^\*\*Implementation status:\*\*\s*(\S+)/);
    if (st) cur.status = st[1];
    const pr = cur && line.match(/^\*\*PR:\*\*\s*(\S+)/);
    if (pr) cur.pr = pr[1];
  }
  return [...out.values()];
}

// The work number is the item's last run of digits ("ADO-4821" -> "4821"). null: no SDLC state.
function lane(cwd, item) {
  const n = (String(item || '').match(/\d+/g) || []).pop();
  const root = path.join(cwd, 'sdlc');
  if (!n || !fs.existsSync(root)) return null;
  const out = { n, stages: {}, milestones: [] };
  for (const [key, dir] of Object.entries(DIRS)) {
    let file;
    try { file = fs.readdirSync(path.join(root, dir)).find(f => f.startsWith(`${key}-${n}-`) && f.endsWith('.md')); } catch {}
    if (!file) continue;
    const text = fs.readFileSync(path.join(root, dir, file), 'utf8');
    const fm = frontmatter(text);
    out.stages[key] = { status: fm.status || 'draft', file: `sdlc/${dir}/${file}` };
    if (key === 'SPEC') Object.assign(out, { title: fm.title || '', depth: fm.depth || 'light', testPlan: fm.test_plan === 'yes' });
    if (key === 'PLAN') out.milestones = milestones(text);
  }
  return out;
}

// The proof checkers' state (lane.proof, from verify.js) as gate text, or null once it passes.
function proveGate(p) {
  if (!p) return null;
  if (p.status === 'passed') return p.contractsPending ? `PROVE contract ${p.contractsPending.first ? 'to approve' : 'changed'}` : null;
  if (p.status === 'failed' && (p.failed || p.timeout || !p.unsound)) return `PROVE failed (${p.proved}/${p.proved + p.failed + p.timeout})`;
  if (p.status === 'failed') return `PROVE unsound (${p.unsound})`;
  return `PROVE ${p.status}`;
}

// The first stage that isn't finished, as text: "PLAN in_review", "PROVE failed (1/2)", "M2 pr_open", "done".
// A proof counts after the PLAN: a milestone's PR waits for it.
function gate(l) {
  if (!l?.stages) return null;
  if (l.proofOnly) return proveGate(l.proof) || 'done';
  const order = ['SPEC', l.depth === 'full' && 'DESIGN', l.testPlan && 'TEST', 'PLAN'].filter(Boolean);
  for (const k of order) {
    const st = l.stages[k]?.status;
    if (st !== 'approved') return `${k === 'TEST' ? 'TEST-PLAN' : k} ${st || 'not started'}`;
  }
  const p = proveGate(l.proof);
  if (p) return p;
  const m = l.milestones.find(x => x.status !== 'pr_merged');
  if (m) return `${m.id} ${m.status}`;
  if (l.testPlan && l.stages.VERIFY?.status !== 'approved') return `VERIFY ${l.stages.VERIFY?.status || 'not started'}`;
  return 'done';
}

module.exports = { lane, gate, PLUGIN };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-'));
  const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
  assert.equal(lane(dir, 'ADO-77'), null, 'no sdlc folder');
  put('sdlc/specs/SPEC-77-x.md', '---\nid: SPEC-77\nstatus: approved\ndepth: light\ntest_plan: no\ntitle: "Turn it on"\nsource_work:\n  status: nested-ignored\n---\n# x\n');
  assert.equal(gate(lane(dir, 'ADO-77')), 'PLAN not started');
  put('sdlc/plans/PLAN-77-x.md', '---\nid: PLAN-77\nstatus: approved\n---\n## Milestones\n### M1 — First (AB#1)\n**Implementation status:** pr_merged\n**PR:** https://x/pr/1\n### M2 — Second\n**Implementation status:** pr_open\n## QE lane\n### M1\nstatus: waiting\n');
  const l = lane(dir, 'ADO-77');
  assert.equal(l.title, 'Turn it on');
  assert.deepEqual(l.milestones.map(m => [m.id, m.status, m.pr]), [['M1', 'pr_merged', 'https://x/pr/1'], ['M2', 'pr_open', undefined]]);
  assert.equal(gate(l), 'M2 pr_open');
  assert.equal(lane(dir, 'ADO-78').stages.SPEC, undefined, 'other work numbers are ignored');
  l.proof = { status: 'failed', proved: 12, failed: 1, timeout: 1 };
  assert.equal(gate(l), 'PROVE failed (12/14)');
  l.proof = { status: 'passed' };
  assert.equal(gate(l), 'M2 pr_open');
  assert.equal(gate({ proofOnly: true, stages: {}, proof: { status: 'running' } }), 'PROVE running');
  assert.equal(gate({ proofOnly: true, stages: {}, proof: { status: 'passed' } }), 'done');
  assert.equal(gate({ proofOnly: true, stages: {}, proof: { status: 'failed', proved: 4, failed: 0, timeout: 0, unsound: 2 } }), 'PROVE unsound (2)');
  assert.equal(gate({ proofOnly: true, stages: {}, proof: { status: 'passed', contractsPending: { first: true } } }), 'PROVE contract to approve');
  fs.rmSync(dir, { recursive: true });
  console.log('sdlc ok');
}
