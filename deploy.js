// Pushes this folder's code to the hub's machine (the PC) and restarts Harness there.
//   node deploy.js [hub url] [--force]     (default: HARNESS_HUB, token from HARNESS_TOKEN or ~/.harness-token)
// --force restarts even while agents are running on that machine (they are stopped).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
const force = args.includes('--force');
const hub = (args.find(a => !a.startsWith('--')) || process.env.HARNESS_HUB || '').replace(/\/$/, '');
if (!hub) { console.error('usage: node deploy.js http://<pc tailscale ip>:7800 [--force]'); process.exit(2); }
const tokenFile = path.join(os.homedir(), '.harness-token');
const token = process.env.HARNESS_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '');

// The same set as `npm run pack:win`: code, config and docs; no db, logs, node_modules or tests' output.
const top = fs.readdirSync(__dirname).filter(f => /\.(js|ps1|cmd|md)$/.test(f) || ['package.json', 'package-lock.json', 'policy.json', 'verifiers.json'].includes(f));
const files = {};
for (const f of top) files[f] = fs.readFileSync(path.join(__dirname, f)).toString('base64');
for (const dir of ['ui', 'app']) for (const f of fs.readdirSync(path.join(__dirname, dir)))
  files[`${dir}/${f}`] = fs.readFileSync(path.join(__dirname, dir, f)).toString('base64');
const skills = fs.readdirSync(path.join(__dirname, 'skills')).map(d => `skills/${d}/SKILL.md`).filter(f => fs.existsSync(path.join(__dirname, f)));
for (const f of [...skills, ...fs.readdirSync(path.join(__dirname, 'examples')).map(f => `examples/${f}`)])
  files[f] = fs.readFileSync(path.join(__dirname, f)).toString('base64');

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const started = () => fetch(hub + '/api/snapshot', { headers, signal: AbortSignal.timeout(3000) })
  .then(r => r.json()).then(j => j.started ?? null, () => undefined); // undefined: hub down

(async () => {
  const before = await started();
  const r = await fetch(hub + '/api/update', {
    method: 'POST', headers,
    body: JSON.stringify({ files, force }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`deploy failed: ${j.error || r.status}`); process.exit(1); }
  console.log(`${j.written} files sent to ${hub}`);
  if (!j.restart) return console.log('not a Windows hub: restart it yourself');
  for (let i = 0; i < 60; i++) { // npm install can make the first restart after a dependency change slow
    await new Promise(r => setTimeout(r, 2000));
    const now = await started();
    if (now !== undefined && now !== before) return console.log(`restarted after ${(i + 1) * 2} s`);
  }
  console.error('no restart seen in 2 min: on the PC run powershell -ExecutionPolicy Bypass -File start-harness.ps1 and check hub.err.log');
  process.exit(1);
})().catch(err => { console.error(`deploy failed: ${err.message}`); process.exit(1); });
