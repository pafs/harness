// Risk policy: returns the first matching "ask" rule for a PreToolUse event, or null.
// ponytail: rules are read from the local policy.json on each machine (synced via git);
// move to a hub-served policy when per-task overrides land.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE = process.env.HARNESS_POLICY || path.join(__dirname, 'policy.json');

function load() {
  const p = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return {
    ask: p.ask.map(r => ({ ...r, toolRe: new RegExp(r.tool), commandRe: r.command && new RegExp(r.command, 'i'),
      pathRe: r.path && new RegExp(r.path), contentRe: r.content && new RegExp(r.content) })),
    ok: (p.outsideCwdOk || []).map(d => path.resolve(d.replace(/^~(?=\/|\\)/, os.homedir()))),
    grants: p.grants || {},
  };
}

const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

function check(e, policy = load()) {
  const input = e.tool_input || {};
  for (const r of policy.ask) {
    if (!r.toolRe.test(e.tool_name || '')) continue;
    if (r.commandRe && !r.commandRe.test(input.command || '')) continue;
    if (r.pathRe && !r.pathRe.test(input.file_path || input.notebook_path || '')) continue;
    // What a Write or Edit puts into the file (not what it removes).
    if (r.contentRe && !r.contentRe.test([input.content, input.new_string, ...(input.edits || []).map(x => x.new_string)].filter(Boolean).join('\n'))) continue;
    if (r.outsideCwd) {
      const f = input.file_path || input.notebook_path;
      if (!f || !e.cwd) continue;
      const abs = path.resolve(e.cwd, f);
      if (inside(abs, e.cwd) || policy.ok.some(d => inside(abs, d))) continue;
    }
    return r.why;
  }
  // On the standby machine (M13), a file the next copy would overwrite.
  const f = input.file_path || input.notebook_path;
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(e.tool_name || '') && f && e.cwd) return require('./mirror').guard(path.resolve(e.cwd, f));
  return null;
}

module.exports = { check, load };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const p = load();
  const bash = command => check({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo' }, p);
  assert.equal(bash('git push origin main'), 'git push');
  assert.equal(bash('git status && git push -f'), 'force push');
  assert.equal(bash('git push --force-with-lease origin x'), 'force push');
  assert.equal(bash('git push origin +x'), 'force push');
  assert.equal(bash('git push -u origin harness/A-1'), 'git push');
  assert.equal(bash('git push -u origin x && npm test -- -f'), 'git push');
  assert.equal(bash('git pushd'), null);
  assert.equal(bash('npm test'), null);
  assert.equal(bash('gh pr create --fill'), 'PR create');
  assert.equal(bash('gh pr merge 12 --squash'), 'PR merge');
  assert.equal(bash('terraform plan'), null);
  assert.equal(bash('terraform apply -auto-approve'), 'deploy / infra apply');
  assert.equal(bash('rm -rf node_modules'), null);
  assert.equal(bash('rm -rf ~/projects'), 'recursive delete outside the repo');
  assert.equal(bash('rm -rf /'), 'recursive delete outside the repo');
  const write = file_path => check({ tool_name: 'Write', tool_input: { file_path }, cwd: '/repo' }, p);
  assert.equal(write('/repo/src/a.js'), null);
  assert.equal(write('src/a.js'), null);
  assert.equal(write('/etc/hosts'), 'write outside the repo');
  assert.equal(write('/repo-other/x'), 'write outside the repo');
  assert.equal(write(path.join(os.homedir(), '.claude/memory/x.md')), null);
  const mcp = tool_name => check({ tool_name, tool_input: {}, cwd: '/repo' }, p);
  assert.equal(mcp('mcp__atlassian__jira_create_issue'), 'external write via MCP');
  assert.equal(mcp('mcp__atlassian__jira_get_issue'), null);
  assert.equal(mcp('Read'), null);
  const edit = (file_path, input) => check({ tool_name: 'Edit', tool_input: { file_path, ...input }, cwd: '/repo' }, p);
  assert.equal(edit('/repo/a.dfy', { new_string: '  assume r >= b;' }), 'proof escape hatch');
  assert.equal(edit('/repo/a.dfy', { new_string: 'lemma {:axiom} L()' }), 'proof escape hatch');
  assert.equal(edit('/repo/a.dfy', { new_string: 'method {:verify false} M()' }), 'proof escape hatch');
  assert.equal(check({ tool_name: 'MultiEdit', tool_input: { file_path: '/repo/a.dfy', edits: [{ new_string: 'x' }, { new_string: 'assume false;' }] }, cwd: '/repo' }, p), 'proof escape hatch');
  assert.equal(edit('/repo/a.dfy', { old_string: 'assume x;', new_string: 'assert x;' }), null, 'removing one is fine');
  assert.equal(edit('/repo/notes.md', { new_string: 'we assume nothing' }), null, 'only proof files');
  assert.equal(edit('/repo/a.dfy', { new_string: '// the caller may presume' }), null);
  // The same through the shell, the way agents often edit (seen in the M9 real run).
  assert.equal(bash("echo 'lemma {:axiom} H(x: int) ensures x > 1' >> max.dfy"), 'proof escape hatch');
  assert.equal(bash("sed -i '' 's/method Max/method {:verify false} Max/' max.dfy"), 'proof escape hatch');
  assert.equal(bash("cat > max.dfy <<'EOF'\n{ r := a; assume r >= b; }\nEOF"), 'proof escape hatch');
  assert.equal(bash("printf 'lemma Helper(x: int)' >> max.dfy"), null, 'a body-less lemma has no keyword to catch: the verifier does');
  assert.equal(bash('echo assume >> notes.md'), null);
  // Agents driving agents (M15): starting one asks; the hub's token files always ask.
  assert.equal(bash('node ~/projects/HARNESS/hc.js new demo C-1 -- fix it'), 'start an agent or command');
  assert.equal(bash('node "$HARNESS_HC" run --label tests -- npm test'), 'start an agent or command');
  assert.equal(bash('curl -X POST $HUB/api/launch -d {}'), 'start an agent or command');
  assert.equal(bash('node "$HARNESS_HC" wait tests'), null);
  assert.equal(bash('cat ~/.harness-token'), 'harness secrets');
  assert.equal(check({ tool_name: 'Read', tool_input: { file_path: path.join(os.homedir(), '.harness-telegram') }, cwd: '/repo' }, p), 'harness secrets');
  assert.equal(check({ tool_name: 'Read', tool_input: { file_path: '/repo/src/hc.js' }, cwd: '/repo' }, p), null);
  console.log('policy ok');
}
