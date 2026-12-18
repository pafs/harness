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
    ask: p.ask.map(r => ({ ...r, toolRe: new RegExp(r.tool), commandRe: r.command && new RegExp(r.command, 'i') })),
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
    if (r.outsideCwd) {
      const f = input.file_path || input.notebook_path;
      if (!f || !e.cwd) continue;
      const abs = path.resolve(e.cwd, f);
      if (inside(abs, e.cwd) || policy.ok.some(d => inside(abs, d))) continue;
    }
    return r.why;
  }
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
  console.log('policy ok');
}
