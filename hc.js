#!/usr/bin/env node
// `hc [claude args]`: Claude Code in this terminal, through the local runner's PTY, so the Harness
// app mirrors it (type in either). Without a runner it just runs plain `claude`.
const WebSocket = require('ws');

const PORT = Number(process.env.HARNESS_RUNNER_PORT || 7801);
const args = process.argv.slice(2);
const { stdin, stdout } = process;
const size = () => ({ cols: stdout.columns || 120, rows: stdout.rows || 32 });
const q = new URLSearchParams({ cwd: process.cwd(), args: JSON.stringify(args), ...size() });
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/attach?${q}`);
let opened = false, code = 0;

ws.on('open', () => {
  opened = true;
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', data => ws.send(JSON.stringify({ t: 'input', data })));
  stdout.on('resize', () => ws.send(JSON.stringify({ t: 'resize', ...size() })));
});
ws.on('message', raw => {
  const m = JSON.parse(raw);
  if (m.t === 'out') stdout.write(m.data);
  else if (m.t === 'exit') { code = m.code; if (m.error) console.error(`hc: ${m.error}`); }
});
ws.on('close', () => {
  if (!opened) return;
  if (stdin.isTTY) stdin.setRawMode(false);
  process.exit(code);
});
ws.on('error', () => {
  if (opened) return;
  const p = require('node:child_process').spawn(process.env.HARNESS_CLAUDE || 'claude', args, { stdio: 'inherit' });
  p.on('exit', c => process.exit(c ?? 1));
});
