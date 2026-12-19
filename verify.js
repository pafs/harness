// Proof checks (part of the runner): runs each proof checker in verifiers.json on the worktree's
// matching files and turns its output into { status, proved, failed, timeout, unsound, obligations, contracts }.
// The regexes for each checker's output live in verifiers.json, so a new checker is config, not code.
// A proof that leans on an escape hatch (assume, {:axiom}, {:verify false}, a body-less lemma) or on
// preconditions that can never hold is `unsound`, and counts as failed: it proves nothing.
// ponytail: no allow list for axioms a human meant to keep; add one (pinned with the contracts) when a repo needs it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const FILE = process.env.HARNESS_VERIFIERS || path.join(__dirname, 'verifiers.json');
const MAX_FILES = 500, MAX_OBLIGATIONS = 50;

function config() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
}
const load = () => config().verifiers || [];
// Bash commands that count as running the tests, for a launch's exec score.
const testsRe = () => { const t = config().tests; return t ? new RegExp(t) : null; };

// Matching files under cwd, relative and sorted. Skips dot folders (.git, .harness-wt) and node_modules.
function files(cwd, exts) {
  const out = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (exts.some(x => e.name.endsWith(x))) out.push(path.relative(cwd, full).split(path.sep).join('/'));
    }
  };
  walk(cwd);
  return out.sort();
}

function fingerprint(cwd, list) {
  const h = crypto.createHash('sha256');
  for (const f of list) { h.update(f + '\0'); try { h.update(fs.readFileSync(path.join(cwd, f))); } catch {} h.update('\0'); }
  return h.digest('hex').slice(0, 16);
}

// Which checkers apply here, with their files and one fingerprint over all of them.
// null: nothing to prove in this worktree.
function plan(cwd, verifiers = load()) {
  const runs = verifiers.map(v => ({ v, files: files(cwd, v.files) })).filter(r => r.files.length);
  return runs.length ? { runs, fingerprint: fingerprint(cwd, runs.flatMap(r => r.files)) } : null;
}

const num = (re, s) => Number((s.match(new RegExp(re)) || [])[1] || 0);

// One checker's output -> result. No summary line means it never got to verify (syntax error,
// missing binary): that's `error`, not a failed proof.
function parse(v, output) {
  const summary = output.match(new RegExp(v.summary, 'm'));
  const obligations = [];
  const unsound = findings(v.unsound, output);
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(new RegExp(v.error));
    if (m && obligations.length < MAX_OBLIGATIONS) obligations.push({ file: m[1], line: Number(m[2]), message: m[3].slice(0, 300) });
  }
  if (!summary) return { status: 'error', proved: 0, failed: 0, timeout: 0, unsound: 0, obligations, output: output.slice(-2000) };
  const r = { proved: num(v.proved, summary[0]), failed: num(v.failed, summary[0]), timeout: num(v.timeout, summary[0]),
    unsound: unsound.length, obligations: [...obligations, ...unsound].slice(0, MAX_OBLIGATIONS) };
  return { status: r.failed || r.timeout || r.unsound ? 'failed' : 'passed', ...r };
}

// Lines matching re (file, line, message groups) as unsound obligations.
function findings(re, output) {
  if (!re) return [];
  const out = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(new RegExp(re));
    if (m) out.push({ file: m[1], line: Number(m[2]), message: m[3].slice(0, 300), kind: 'unsound' });
  }
  return out;
}

// The contract surface of Dafny files, one normalized line per item: every requires / ensures /
// decreases / modifies / reads clause of a declaration, and every function and predicate in full (a
// weaker helper weakens every clause that uses it). What I approve gets pinned. Clauses inside a body
// (loop invariants, loop decreases) are the agent's proof work, not the contract, so they aren't in it.
// ponytail: line-based. A clause must start its line, as Dafny style has it; one written on the
// declaration's own line isn't seen (removing a seen one still shows). Upgrade: Dafny's AST, if exposed.
const DECL = /^\s*(?:(?:ghost|static|opaque|twostate|least|greatest|abstract)\s+)*(method|function|predicate|lemma|constructor|iterator)\b(?:\s+method)?\s*(?:\{[^}]*\}\s*)*([\w'?]+)?/;
const CLAUSE = /^\s*(requires|ensures|invariant|decreases|modifies|reads)\b/;
const norm = s => s.replace(/\s+/g, ' ').trim().replace(/\s*\{$/, '');
function dafnyContracts(cwd, list) {
  const out = new Set();
  for (const f of list) {
    let text;
    try { text = fs.readFileSync(path.join(cwd, f), 'utf8'); } catch { continue; }
    const lines = text.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).split(/\r?\n/).map(l => l.replace(/\/\/.*$/, ''));
    let decl = '', depth = 0, declDepth = 0;
    const braces = l => { for (const c of l) depth += c === '{' ? 1 : c === '}' ? -1 : 0; };
    for (let i = 0; i < lines.length; i++) {
      const d = lines[i].match(DECL);
      if (d) {
        decl = `${d[1]} ${d[2] || '?'}`;
        declDepth = depth;
        if (d[1] === 'function' || d[1] === 'predicate') {
          const body = [];
          let depth = 0, opened = false;
          for (let j = i; j < lines.length; j++) {
            body.push(lines[j]);
            for (const c of lines[j]) { if (c === '{') { depth++; opened = true; } else if (c === '}') depth--; }
            if (opened && depth <= 0) break;
          }
          out.add(`${f} · ${decl} · ${norm(body.join(' '))}`);
        }
      }
      if (!decl || !CLAUSE.test(lines[i]) || depth > declDepth) { braces(lines[i]); continue; }
      let s = lines[i];
      while (i + 1 < lines.length && lines[i + 1].trim() && !CLAUSE.test(lines[i + 1]) && !DECL.test(lines[i + 1]) && !/^\s*[{}]/.test(lines[i + 1])) s += ' ' + lines[++i];
      braces(s);
      out.add(`${f} · ${decl} · ${norm(s)}`);
    }
  }
  return [...out].sort().slice(0, 300);
}
const CONTRACTS = { dafny: dafnyContracts };

function exec(cwd, v, list, command = v.command, read = out => parse(v, out)) {
  const [cmd, ...args] = command.flatMap(a => (a === '{files}' ? list : [a]));
  return new Promise(resolve => execFile(cmd, args, { cwd, timeout: v.maxMs || 300_000, maxBuffer: 10e6 },
    (err, out, errOut) => {
      const output = `${out || ''}${errOut || ''}`;
      if (err && err.killed) return resolve({ status: 'error', proved: 0, failed: 0, timeout: 0, obligations: [], output: `${v.name}: no result after ${v.maxMs || 300_000} ms` });
      if (err && err.code === 'ENOENT') return resolve({ status: 'error', proved: 0, failed: 0, timeout: 0, obligations: [], output: `${v.name}: ${cmd} not found` });
      resolve(read(output));
    }));
}

// After a clean pass, the checker's audit (dafny audit) finds what the verifier accepts quietly,
// such as an explicit {:axiom}. Its findings turn the pass into a failure.
async function check(cwd, v, list) {
  const r = await exec(cwd, v, list);
  if (v.contracts && CONTRACTS[v.contracts]) r.contracts = CONTRACTS[v.contracts](cwd, list);
  if (r.status !== 'passed' || !v.audit) return r;
  const a = await exec(cwd, v, list, v.audit, out => ({ found: findings(v.auditFinding, out) }));
  const seen = new Set(r.obligations.map(o => `${o.file}:${o.line}`));
  const extra = (a.found || []).filter(o => !seen.has(`${o.file}:${o.line}`));
  if (a.status === 'error') return { ...r, status: 'error', output: a.output };
  if (!extra.length) return r;
  return { ...r, status: 'failed', unsound: r.unsound + extra.length, obligations: [...r.obligations, ...extra].slice(0, MAX_OBLIGATIONS) };
}

// Runs every applicable checker and merges the results; the worst status wins.
async function run(cwd, p = plan(cwd)) {
  if (!p) return null;
  const t0 = Date.now();
  const results = await Promise.all(p.runs.map(r => check(cwd, r.v, r.files)));
  const sum = k => results.reduce((n, r) => n + (r[k] || 0), 0);
  const status = ['error', 'failed', 'passed'].find(s => results.some(r => r.status === s));
  const contracts = results.some(r => r.contracts) ? results.flatMap(r => r.contracts || []) : undefined;
  return { status, proved: sum('proved'), failed: sum('failed'), timeout: sum('timeout'), unsound: sum('unsound'), contracts,
    obligations: results.flatMap(r => r.obligations).slice(0, MAX_OBLIGATIONS),
    output: results.map(r => r.output).filter(Boolean).join('\n').slice(-2000) || undefined,
    verifiers: p.runs.map(r => r.v.name), files: p.runs.reduce((n, r) => n + r.files.length, 0),
    fingerprint: p.fingerprint, ms: Date.now() - t0, at: Date.now() };
}

module.exports = { load, plan, parse, run, dafnyContracts, testsRe };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const os = require('node:os');
  const [dafny] = JSON.parse(fs.readFileSync(path.join(__dirname, 'verifiers.json'), 'utf8')).verifiers;
  // Real Dafny 4.11 output (spike, 2026-12-19).
  assert.deepEqual(parse(dafny, '\nDafny program verifier finished with 1 verified, 0 errors\n'),
    { status: 'passed', proved: 1, failed: 0, timeout: 0, unsound: 0, obligations: [] });
  // Escape hatches and vacuous proofs: warnings, a summary with 0 errors and exit 2 (spike output).
  const cheat = parse(dafny, `t1.dfy(1,58): Warning: assume statement has no {:axiom} annotation
t1.dfy(2,23): Warning: The {:verify false} attribute should only be used during development. Consider using a bodyless method together with the {:axiom} attribute instead
t1.dfy(3,26): Warning: This ensures clause is part of a bodyless method. Add the {:axiom} attribute to it or the enclosing method to suppress this warning
t1.dfy(4,66): Warning: ensures clause proved using contradictory assumptions
t1.dfy(9,1): Warning: unused variable
Dafny program verifier finished with 4 verified, 0 errors
Compilation failed because warnings were found and --allow-warnings is false
`);
  assert.deepEqual([cheat.status, cheat.proved, cheat.failed, cheat.unsound], ['failed', 4, 0, 4], 'a proof through an escape hatch is not a pass');
  assert.deepEqual(cheat.obligations.map(o => [o.line, o.kind]), [[1, 'unsound'], [2, 'unsound'], [3, 'unsound'], [4, 'unsound']], 'other warnings are not unsound');
  const audit = findings(dafny.auditFinding, `t1.dfy(1,58): Warning: assume statement has no {:axiom} annotation
t1.dfy(5,58): Warning: E: Definition has \`assume {:axiom}\` statement in body. Possible mitigation: Replace with \`assert\` and prove.
t1.dfy(6,15): Warning: F: Declaration has explicit \`{:axiom}\` attribute. Possible mitigation: Provide a proof or test.
Dafny auditor completed with 2 findings`);
  assert.deepEqual(audit.map(o => o.line), [5, 6], "audit's own findings only, not the repeated verifier warnings");
  const failed = parse(dafny, `fail.dfy(3,0): Error: a postcondition could not be proved on this return path
  |
3 | {
  | ^

fail.dfy(2,22): Related location: this is the postcondition that could not be proved
  |
2 |   ensures r >= a && r >= b

fail.dfy(8,0): Error: a postcondition could not be proved on this return path

Dafny program verifier finished with 1 verified, 2 errors
`);
  assert.equal(failed.status, 'failed');
  assert.deepEqual([failed.proved, failed.failed, failed.timeout], [1, 2, 0]);
  assert.deepEqual(failed.obligations.map(o => [o.file, o.line]), [['fail.dfy', 3], ['fail.dfy', 8]], 'related locations are not obligations');
  const res = parse(dafny, `hard.dfy(1,6): Error: Verification out of resource (Hard)

Dafny program verifier finished with 0 verified, 0 errors, 1 out of resource
`);
  assert.deepEqual([res.status, res.failed, res.timeout], ['failed', 0, 1], 'out of resource counts as a timeout');
  assert.equal(parse(dafny, 'Dafny program verifier finished with 0 verified, 0 errors, 1 time out').timeout, 1);
  const syntax = parse(dafny, 'syntax.dfy(1,10): Error: closeparen expected\n\n1 parse errors detected in syntax.dfy\n');
  assert.equal(syntax.status, 'error', 'a parse error is not a failed proof');
  assert.deepEqual(syntax.obligations.map(o => o.line), [1]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-'));
  fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'node_modules')); fs.mkdirSync(path.join(dir, '.git'));
  for (const f of ['src/b.dfy', 'a.dfy', 'node_modules/x.dfy', '.git/y.dfy', 'c.txt']) fs.writeFileSync(path.join(dir, f), f);
  const p = plan(dir, [dafny]);
  assert.deepEqual(p.runs[0].files, ['a.dfy', 'src/b.dfy']);
  assert.equal(plan(dir, [dafny]).fingerprint, p.fingerprint, 'same files, same fingerprint');
  fs.writeFileSync(path.join(dir, 'a.dfy'), 'changed');
  assert.notEqual(plan(dir, [dafny]).fingerprint, p.fingerprint);
  assert.equal(plan(dir, [{ ...dafny, files: ['.lean'] }]), null, 'nothing to prove');
  fs.writeFileSync(path.join(dir, 'a.dfy'), `// ensures nothing: a comment
predicate Sorted(a: seq<int>) {
  forall i, j :: 0 <= i < j < |a| ==> a[i] <= a[j]
}
method Max(a: int, b: int) returns (r: int)
  requires a >= 0 /* inline */
  ensures r >= a &&
          r >= b
  ensures r == a || r == b
{
  var i := 0;
  while i < 3
    invariant 0 <= i <= 3
  { i := i + 1; }
}
lemma {:axiom} L(x: int) ensures x > 0
`);
  assert.deepEqual(dafnyContracts(dir, ['a.dfy']), [
    'a.dfy · method Max · ensures r == a || r == b',
    'a.dfy · method Max · ensures r >= a && r >= b',
    'a.dfy · method Max · requires a >= 0',
    'a.dfy · predicate Sorted · predicate Sorted(a: seq<int>) { forall i, j :: 0 <= i < j < |a| ==> a[i] <= a[j] }',
  ], 'clauses across lines, comments dropped, predicate bodies in full, loop invariants left out');
  fs.rmSync(dir, { recursive: true });
  console.log('verify ok');
}
