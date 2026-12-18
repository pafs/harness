// Adds the harness hook to ~/.claude/settings.json next to any existing hooks.
// Backs the file up first and is safe to run twice.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PermissionRequest', 'PermissionDenied', 'Notification', 'Stop', 'SubagentStop'];
// PreToolUse may wait for my decision (runner HARNESS_WAIT_MIN, 60 min by default), so it gets a longer timeout.
const TIMEOUT = { PreToolUse: 3900 };
const file = process.env.CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const command = `node "${path.join(__dirname, 'hook.js')}"`;

const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${Date.now()}`);

settings.hooks ||= {};
let added = 0;
for (const ev of EVENTS) {
  const groups = (settings.hooks[ev] ||= []);
  const timeout = TIMEOUT[ev] || 5;
  const mine = groups.flatMap(g => g.hooks || []).find(h => h.command === command);
  if (mine) { mine.timeout = timeout; continue; }
  groups.push({ hooks: [{ type: 'command', command, timeout }] });
  added++;
}

fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
console.log(`${file}: added harness hook to ${added} event(s), timeouts up to date`);
