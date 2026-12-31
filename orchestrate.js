// Orchestration (M17): what a worker is told to hand back, and the hub's check of its shape.
// The shape check is deterministic and doesn't judge the evidence: that's the orchestrator's job.
const VERDICTS = ['pass', 'fail', 'blocked'];
const MAX_BYTES = 65536;
const str = s => typeof s === 'string' && s.trim().length > 0;

// Appended to every planned worker's prompt, so the format doesn't depend on the orchestrator's wording.
function resultInstructions(checks = []) {
  return `\n\nWhen you are done, write .harness/result.json (it is never committed) and stop:
{"verdict": "pass|fail|blocked", "summary": "one or two sentences",
 "checks": [{"id": "...", "verdict": "pass|fail|blocked", "how": "the command or query you ran", "evidence": "the output that shows it, trimmed"}],
 "blocked": "only for blocked: what stopped you (login, network, environment)", "draft": "a comment to post, if any"}
${checks.length ? `Cover each of these checks exactly once: ${checks.join(', ')}. ` : ''}A pass needs how and evidence. `
    + 'Use blocked, not fail, when something outside the task stopped you. Do not post anything anywhere: put it in draft.';
}

// raw: the file's text (null when there is none). planned: the check ids the plan gave this worker.
// Returns { result } or { problems: [...] }.
function checkResult(raw, planned = []) {
  if (raw == null) return { problems: ['there is no .harness/result.json'] };
  if (Buffer.byteLength(raw) > MAX_BYTES) return { problems: ['.harness/result.json is over 64 KB'] };
  let r;
  try { r = JSON.parse(raw); } catch (err) { return { problems: [`.harness/result.json is not valid JSON (${err.message})`] }; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { problems: ['.harness/result.json must be a JSON object'] };
  const p = [];
  if (!VERDICTS.includes(r.verdict)) p.push('verdict must be pass, fail or blocked');
  if (!str(r.summary)) p.push('summary is missing');
  if (r.verdict === 'blocked' && !str(r.blocked)) p.push('a blocked result needs "blocked": what stopped it');
  const checks = Array.isArray(r.checks) ? r.checks : (p.push('checks must be a list'), []);
  for (const id of planned) {
    const n = checks.filter(c => c?.id === id).length;
    if (n !== 1) p.push(n ? `check ${id} appears ${n} times` : `check ${id} is missing`);
  }
  for (const c of checks) {
    if (!c || typeof c !== 'object' || !str(c.id)) { p.push('every check needs an id'); continue; }
    if (!VERDICTS.includes(c.verdict)) p.push(`check ${c.id}: verdict must be pass, fail or blocked`);
    else if (c.verdict === 'pass' && !(str(c.how) && str(c.evidence))) p.push(`check ${c.id}: a pass needs how and evidence`);
  }
  if (r.verdict === 'pass') {
    if (!checks.some(c => c?.verdict === 'pass')) p.push('a pass needs at least one passed check with how and evidence');
    const notPassed = checks.filter(c => c && c.verdict !== 'pass').map(c => c.id);
    if (notPassed.length) p.push(`verdict is pass but ${notPassed.join(', ')} did not pass`);
  }
  return p.length ? { problems: p } : { result: r };
}

module.exports = { checkResult, resultInstructions, VERDICTS };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const ok = { verdict: 'pass', summary: 'works', checks: [{ id: 'AC1', verdict: 'pass', how: 'npm test', evidence: '3 passed' }] };
  assert.deepEqual(checkResult(JSON.stringify(ok), ['AC1']).result, ok);
  assert.deepEqual(checkResult(null).problems, ['there is no .harness/result.json']);
  assert.match(checkResult('{nope').problems[0], /not valid JSON/);
  assert.match(checkResult('x'.repeat(MAX_BYTES + 1)).problems[0], /over 64 KB/);
  assert.deepEqual(checkResult(JSON.stringify(ok), ['AC1', 'AC2']).problems, ['check AC2 is missing']);
  const noEvidence = { ...ok, checks: [{ id: 'AC1', verdict: 'pass', how: 'npm test', evidence: ' ' }] };
  assert.deepEqual(checkResult(JSON.stringify(noEvidence), ['AC1']).problems,
    ['check AC1: a pass needs how and evidence'], 'a claimed pass without evidence is rejected');
  const mixed = { ...ok, checks: [...ok.checks, { id: 'AC2', verdict: 'fail', how: 'x', evidence: 'y' }] };
  assert.deepEqual(checkResult(JSON.stringify(mixed)).problems, ['verdict is pass but AC2 did not pass']);
  assert.deepEqual(checkResult(JSON.stringify({ ...mixed, verdict: 'fail' })).problems, undefined, 'a fail may carry passed checks');
  assert.deepEqual(checkResult(JSON.stringify({ verdict: 'blocked', summary: 'no VPN', checks: [] })).problems,
    ['a blocked result needs "blocked": what stopped it']);
  assert.ok(checkResult(JSON.stringify({ verdict: 'blocked', summary: 'no VPN', blocked: 'login expired', checks: [] })).result);
  assert.deepEqual(checkResult(JSON.stringify({ ...ok, checks: [ok.checks[0], ok.checks[0]] }), ['AC1']).problems, ['check AC1 appears 2 times']);
  assert.match(resultInstructions(['AC1', 'AC2']), /exactly once: AC1, AC2/);
  console.log('orchestrate.js ok');
}
