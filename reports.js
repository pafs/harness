// Scheduled-job reports (part of the runner): what headless scheduled `claude -p` jobs write,
// one folder per day, `HHMM-<job>.md` plus its `.err`. The hub asks; the files stay on this machine.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = process.env.HARNESS_REPORTS || path.join(os.homedir(), 'qa-ai-reports');
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/, FILE_RE = /^(\d{2})(\d{2})-([\w.-]+)\.md$/;
const MAX = 1 << 20;

// The claude error line, without the hook noise that follows it (`Error: Exceeded USD budget (1)`).
function errorOf(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').slice(0, 65536); } catch { return null; }
  const m = text.match(/^Error: .*?(?=SessionEnd hook|$)/m);
  return m ? m[0].trim().slice(0, 300) : null;
}

// ponytail: a full scan of the last `days` folders per call; an index if it ever reaches thousands of files.
function list(days = 120) {
  let dates = [];
  try { dates = fs.readdirSync(DIR).filter(d => DAY_RE.test(d)).sort().reverse().slice(0, days); } catch {}
  const out = [];
  for (const date of dates) {
    let files = [];
    try { files = fs.readdirSync(path.join(DIR, date)); } catch {}
    for (const f of files) {
      const m = f.match(FILE_RE);
      if (!m) continue;
      const full = path.join(DIR, date, f), st = fs.statSync(full);
      out.push({ file: `${date}/${f}`, date, time: `${m[1]}:${m[2]}`, job: m[3], size: st.size, mtime: st.mtimeMs,
        error: errorOf(full.replace(/\.md$/, '.err')) });
    }
  }
  return out.sort((a, b) => b.file.slice(0, 15).localeCompare(a.file.slice(0, 15)) || a.job.localeCompare(b.job));
}

function read(file) {
  const [date, f, extra] = String(file || '').split('/');
  if (extra !== undefined || !DAY_RE.test(date || '') || !FILE_RE.test(f || '')) throw new Error('not a report');
  const full = path.join(DIR, date, f);
  const text = fs.readFileSync(full, 'utf8');
  return { file, text: text.length > MAX ? text.slice(0, MAX) + '\n\n[truncated]' : text, error: errorOf(full.replace(/\.md$/, '.err')) };
}

module.exports = { list, read, DIR };
