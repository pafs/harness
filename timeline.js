// Builds a session's Gantt timeline from Claude Code's own transcript (runs on the runner, where the
// file lives): turns of the main agent, every sub-agent (from <session>/subagents/agent-*.jsonl and its
// .meta.json) with its tool calls, SDLC stage bands and approval marks.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PLUGIN } = require('./sdlc');

const PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const MAX_TOOLS = 3000; // per agent; ponytail: a huge session drops the oldest ticks, not the bars

const ts = l => Date.parse(l.timestamp) || null;
const read = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(s => { try { return [JSON.parse(s)]; } catch { return []; } });
const text = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '');
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

// /<plugin>:<stage> (typed or via the Skill tool) and writes into sdlc/<folder>/ say which stage runs.
const STAGES = { spec: 'SPEC', design: 'DESIGN', 'test-plan': 'TEST-PLAN', plan: 'PLAN', build: 'BUILD', 'test-build': 'TEST-BUILD',
  pr: 'PR', 'pr-comments': 'PR', verify: 'VERIFY', investigate: 'INVESTIGATE', reopen: 'REOPEN' };
const FOLDERS = { specs: 'SPEC', design: 'DESIGN', 'test-plans': 'TEST-PLAN', plans: 'PLAN', verifications: 'VERIFY', findings: 'INVESTIGATE' };
function stageOf(name, input) {
  const cmd = name === 'Skill' ? `/${input.skill || ''} ${input.args || ''}` : '';
  const m = cmd.match(new RegExp(`/${PLUGIN}:([\\w-]+)\\s*(\\S*)\\s*(M\\d+)?`));
  if (m && STAGES[m[1]]) return STAGES[m[1]] + (m[1].includes('build') || m[1] === 'pr' ? (m[3] ? ' ' + m[3] : '') : '');
  const f = /^(Write|Edit|MultiEdit)$/.test(name) && String(input.file_path || '').match(/[\\/]sdlc[\\/]([\w-]+)[\\/]/);
  return (f && FOLDERS[f[1]]) || null;
}
// Here-doc bodies are file contents or scripts (often mentioning commands as text), not commands run here.
// ponytail: display only; the risk policy still checks the whole command, bodies included.
const stripHeredocs = c => c.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(\n|$)/g, '\n');
function markOf(name, input) {
  const c = name === 'Bash' ? stripHeredocs(String(input.command || '')) : '';
  const seal = c.match(/sdlc\.mjs\s+seal\s+(\S+)/);
  if (seal) return '✓ ' + (path.basename(seal[1]).match(/^[A-Z]+-\d+/)?.[0] || 'approved');
  if (/(^|[;&|(]\s*)(gh\s+pr\s+create|az\s+repos\s+pr\s+create)\b/.test(c)) return 'PR opened'; // a command, not text in a script
  return null;
}
const labelOf = i => String(i.command || i.file_path || i.pattern || i.description || i.skill || i.url || i.query || '').replace(/\s+/g, ' ');

// One transcript file -> its tool calls (with end times), Agent calls it made, and its timestamps.
function scan(lines) {
  const tools = [], pending = new Map(), spawns = [];
  let start = null, end = null, last = '';
  for (const l of lines) {
    const t = ts(l);
    if (t) { start ??= t; end = Math.max(end || 0, t); }
    const content = l.message?.content;
    if (l.type === 'assistant' && Array.isArray(content)) {
      for (const c of content) {
        if (c.type === 'text' && c.text.trim()) last = c.text;
        if (c.type !== 'tool_use') continue;
        const tool = { t, id: c.id, name: c.name, label: clip(labelOf(c.input || {}), 200), stage: stageOf(c.name, c.input || {}), mark: markOf(c.name, c.input || {}) };
        tools.push(tool); pending.set(c.id, tool);
        if (c.name === 'Agent' || c.name === 'Task') spawns.push({ toolUseId: c.id, t, type: c.input?.subagent_type || '', description: c.input?.description || '' });
      }
    }
    if (l.type === 'user' && Array.isArray(content)) for (const c of content) {
      const tool = c.type === 'tool_result' && pending.get(c.tool_use_id);
      if (tool) { tool.end = t; tool.error = !!c.is_error; pending.delete(c.tool_use_id); }
      if (tool && l.toolUseResult?.agentId) tool.agentId = l.toolUseResult.agentId;
    }
  }
  return { tools, spawns, start, end, last };
}

// A human turn starts at a typed prompt or slash command; tool results, meta lines and compaction don't count.
function isPrompt(l) {
  if (l.type !== 'user' || l.isSidechain || l.isMeta || l.isCompactSummary) return false;
  const s = text(l.message?.content).trim();
  return !!s && !/^<(local-command-stdout|local-command-caveat|bash-stdout|task-notification)/.test(s);
}
const promptText = s => (s.match(/<command-name>([^<]+)<\/command-name>[\s\S]*?(?:<command-args>([^<]*)<\/command-args>)?/)
  ? s.replace(/[\s\S]*<command-name>([^<]+)<\/command-name>(?:[\s\S]*?<command-args>([^<]*)<\/command-args>)?[\s\S]*/, (_, n, a) => `${n} ${a || ''}`.trim())
  : s);

function build(file, now = Date.now()) {
  const lines = read(file);
  const main = scan(lines);
  let title = '';
  const turns = [];
  for (const l of lines) {
    if (l.type === 'ai-title' && l.title) title = l.title;
    const t = ts(l);
    if (isPrompt(l)) turns.push({ start: t, end: t, prompt: clip(promptText(text(l.message.content)).trim(), 2000), reply: '' });
    else if (turns.length && t && !l.isSidechain && !l.isMeta && (l.type === 'assistant' || l.type === 'user' || l.subtype === 'turn_duration')) {
      const cur = turns.at(-1);
      cur.end = Math.max(cur.end, t);
      if (l.type === 'assistant' && text(l.message?.content).trim()) cur.reply = clip(text(l.message.content).trim(), 3000);
    }
  }
  if (!title) title = clip(turns[0]?.prompt || path.basename(file, '.jsonl'), 80);

  // Sub-agents: their own files, linked to the Agent call that started them (meta.toolUseId).
  const dir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  const owner = new Map(main.spawns.map(s => [s.toolUseId, { parent: 'main', ...s }]));
  const agents = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^agent-.+\.jsonl$/.test(f)); } catch {}
  for (const f of files) {
    const id = f.slice(6, -6);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${id}.meta.json`), 'utf8')); } catch {}
    const s = scan(read(path.join(dir, f)));
    agents.push({ id, meta, ...s });
    for (const sp of s.spawns) owner.set(sp.toolUseId, { parent: id, ...sp });
  }
  // Agents without meta: the Agent tool result names the agent id.
  const byResult = new Map([main, ...agents].flatMap(a => a.tools.filter(x => x.agentId).map(x => [x.agentId, x.id])));
  const out = agents.map(a => {
    const spawn = owner.get(a.meta.toolUseId || byResult.get(a.id)) || {};
    return {
      id: a.id, parent: spawn.parent || 'main', type: a.meta.agentType || spawn.type || 'agent',
      description: a.meta.description || spawn.description || '', start: a.start, end: a.end,
      running: now - a.end < 90_000, last: clip(a.last.trim(), 3000), tools: a.tools.slice(-MAX_TOOLS).map(slim),
    };
  }).filter(a => a.start).sort((x, y) => x.start - y.start);

  // Stage bands: a new band whenever the stage named by a tool call changes (main or any sub-agent).
  const all = [main, ...agents].flatMap(a => a.tools).sort((x, y) => x.t - y.t);
  const stages = [];
  for (const x of all) if (x.stage && x.stage !== stages.at(-1)?.label) stages.push({ label: x.stage, start: x.t });
  const marks = all.filter(x => x.mark).map(x => ({ t: x.end || x.t, label: x.mark }));

  return {
    title, file, start: main.start, end: Math.max(main.end || 0, ...out.map(a => a.end)), now,
    turns, main: { tools: main.tools.slice(-MAX_TOOLS).map(slim) }, agents: out, stages, marks,
  };
}
const slim = x => ({ t: x.t, end: x.end, name: x.name, label: x.label, error: x.error || undefined });

// Only transcripts under ~/.claude/projects can be read (the hub asks by path).
function resolve(file) {
  const abs = path.resolve(String(file || ''));
  const rel = path.relative(PROJECTS, abs);
  if (!abs.endsWith('.jsonl') || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('not a Claude transcript');
  return abs;
}

// Recent sessions on this machine, newest first: for the History list.
function history(days = 14, limit = 200) {
  const since = Date.now() - days * 86_400_000, out = [];
  let projects = [];
  try { projects = fs.readdirSync(PROJECTS); } catch {}
  for (const p of projects) {
    let files = [];
    try { files = fs.readdirSync(path.join(PROJECTS, p)).filter(f => f.endsWith('.jsonl')); } catch {}
    for (const f of files) {
      const file = path.join(PROJECTS, p, f);
      const st = fs.statSync(file);
      if (st.mtimeMs >= since && st.size > 0) out.push({ file, session_id: f.slice(0, -6), mtime: st.mtimeMs, size: st.size });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, limit).map(h => ({ ...h, ...peek(h.file) }));
}
// Title and cwd from the file's head and tail, without reading a big transcript whole.
function peek(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, n = Math.min(size, 262144);
    const head = Buffer.alloc(n), tail = Buffer.alloc(n);
    fs.readSync(fd, head, 0, n, 0); fs.readSync(fd, tail, 0, n, size - n);
    const parse = b => b.toString('utf8').split('\n').flatMap(s => { try { return [JSON.parse(s)]; } catch { return []; } });
    const first = parse(head), last = parse(tail);
    const title = last.reverse().find(l => l.type === 'ai-title')?.title;
    const prompt = first.find(isPrompt);
    return { title: clip(title || (prompt ? promptText(text(prompt.message.content)).trim() : ''), 100), cwd: first.find(l => l.cwd)?.cwd || '' };
  } finally { fs.closeSync(fd); }
}

// A launch's score from its transcript (M10): the last test command's result (Bash commands matching
// testsRe; Claude marks a non-zero exit as an error) and the tokens it used. Assistant messages repeat
// their usage on every content block, so it counts once per message id.
function score(file, testsRe) {
  const lines = read(file);
  const tests = scan(lines).tools.filter(t => t.name === 'Bash' && testsRe && testsRe.test(t.label));
  const last = tests.at(-1);
  const usage = new Map();
  for (const l of lines) if (l.type === 'assistant' && l.message?.usage) usage.set(l.message.id || l.uuid, l.message.usage);
  let input = 0, output = 0;
  for (const u of usage.values()) {
    input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    output += u.output_tokens || 0;
  }
  return { exec: !last ? 'none' : last.error ? 'fail' : last.end ? 'pass' : 'none', tests: tests.length, cmd: last?.label, tokens: { input, output } };
}

module.exports = { build, resolve, history, score, PROJECTS };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
  const file = path.join(dir, 'S1.jsonl'), sub = path.join(dir, 'S1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const at = s => `2026-11-19T10:${s}Z`;
  const w = (f, ls) => fs.writeFileSync(f, ls.map(l => JSON.stringify(l)).join('\n') + '\n');
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const res = (id, extra = {}) => ({ type: 'user', timestamp: extra.ts, toolUseResult: extra.r, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  w(file, [
    { type: 'user', timestamp: at('00:00'), message: { content: '<command-name>/sdlc:sdlc</command-name>\n<command-args>4821</command-args>' } },
    { type: 'assistant', timestamp: at('00:05'), message: { content: [use('t1', 'Skill', { skill: 'sdlc:spec', args: '4821' })] } },
    { ...res('t1'), timestamp: at('00:06') },
    { type: 'assistant', timestamp: at('01:00'), message: { content: [use('t2', 'Agent', { subagent_type: 'sdlc:critique', description: 'Review SPEC' })] } },
    { ...res('t2'), timestamp: at('03:00'), toolUseResult: { agentId: 'aB' } },
    { type: 'assistant', timestamp: at('04:00'), message: { content: [use('t3', 'Bash', { command: 'node sdlc.mjs seal sdlc/specs/SPEC-4821-x.md' })] } },
    { ...res('t3'), timestamp: at('04:01') },
    { type: 'assistant', timestamp: at('04:10'), message: { content: [use('t5', 'Bash', { command: "python3 - <<'EOF'\nx = 'a && gh pr create --fill'\nEOF" })] } },
    { type: 'assistant', timestamp: at('04:20'), message: { content: [use('t6', 'Bash', { command: 'git push -u origin x && gh pr create --fill' })] } },
    { type: 'assistant', timestamp: at('04:30'), message: { content: [{ type: 'text', text: 'SPEC approved. Next: plan.' }] } },
    { type: 'ai-title', title: 'Ship 4821' },
    { type: 'user', timestamp: at('10:00'), message: { content: 'continue' } },
    { type: 'assistant', timestamp: at('10:10'), message: { content: [use('t4', 'Write', { file_path: '/r/sdlc/plans/PLAN-4821-x.md' })] } },
    { ...res('t4'), timestamp: at('10:11') },
    { type: 'user', timestamp: at('10:12'), isMeta: true, message: { content: 'meta' } },
  ]);
  w(path.join(sub, 'agent-aB.jsonl'), [
    { type: 'user', isSidechain: true, timestamp: at('01:01'), message: { content: 'review it' } },
    { type: 'assistant', timestamp: at('02:00'), message: { content: [use('s1', 'Read', { file_path: '/r/sdlc/specs/SPEC-4821-x.md' })] } },
    { ...res('s1'), timestamp: at('02:01') },
    { type: 'assistant', timestamp: at('02:59'), message: { content: [{ type: 'text', text: 'Two findings.' }] } },
  ]);
  fs.writeFileSync(path.join(sub, 'agent-aB.meta.json'), JSON.stringify({ agentType: 'sdlc:critique', description: 'Review SPEC', toolUseId: 't2' }));
  const tl = build(file, Date.parse(at('59:00')));
  assert.equal(tl.title, 'Ship 4821');
  assert.deepEqual(tl.turns.map(t => [t.prompt, new Date(t.end).toISOString().slice(14, 19)]), [['/sdlc:sdlc 4821', '04:30'], ['continue', '10:11']]);
  assert.equal(tl.turns[0].reply, 'SPEC approved. Next: plan.');
  assert.equal(tl.agents.length, 1);
  assert.deepEqual([tl.agents[0].type, tl.agents[0].parent, tl.agents[0].last, tl.agents[0].running], ['sdlc:critique', 'main', 'Two findings.', false]);
  assert.deepEqual(tl.stages.map(s => s.label), ['SPEC', 'PLAN']);
  assert.deepEqual(tl.marks.map(m => m.label), ['✓ SPEC-4821', 'PR opened'], 'PR text inside a script is not a PR');
  assert.equal(tl.main.tools[0].end, Date.parse(at('00:06')));
  assert.throws(() => resolve('/etc/passwd'));
  assert.equal(resolve(path.join(PROJECTS, 'x', 'y.jsonl')), path.join(PROJECTS, 'x', 'y.jsonl'));
  // score(): the last test command decides exec; usage counts once per message.
  const sf = path.join(dir, 'score.jsonl');
  const bashUse = (id, command) => ({ type: 'assistant', timestamp: at('20:00'), message: { id: 'm-' + id, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, content: [use(id, 'Bash', { command })] } });
  const result = (id, err) => ({ type: 'user', timestamp: at('20:01'), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: err, content: '' }] } });
  fs.writeFileSync(sf, [bashUse('b1', 'dafny test tests.dfy'), result('b1', true), bashUse('b2', 'ls'), result('b2', false),
    bashUse('b3', 'npm test'), result('b3', false), { type: 'assistant', timestamp: at('20:02'), message: { id: 'm-b3', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, content: [{ type: 'text', text: 'Tests pass.' }] } }].map(x => JSON.stringify(x)).join('\n'));
  const tests = /\b(dafny\s+test|npm\s+test)\b/;
  assert.deepEqual(score(sf, tests), { exec: 'pass', tests: 2, tokens: { input: 300, output: 15 } }, 'last test passed; m-b3 counted once');
  fs.writeFileSync(sf, [bashUse('b1', 'dafny test tests.dfy'), result('b1', true)].map(x => JSON.stringify(x)).join('\n'));
  assert.equal(score(sf, tests).exec, 'fail');
  assert.equal(score(sf, /pytest/).exec, 'none');
  fs.rmSync(dir, { recursive: true });
  console.log('timeline ok');
}
