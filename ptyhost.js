// ptyhost (M12): owns the agents' terminals, so restarting the runner (a deploy) doesn't end them.
// The runner talks to it over a local socket (a named pipe on Windows), one line of JSON per message,
// and reconnects after a restart: it gets each live terminal with its scrollback, and the exit codes of
// those that ended meanwhile. Nothing restarts ptyhost but a reboot; after one, the hub resumes the
// agents with `claude --resume`. Keep this file small and stable: a deploy doesn't reload it.
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERSION = 1; // the runner restarts an idle ptyhost whose version differs
const BUFFER = 256 * 1024;
const sockPath = () => process.env.HARNESS_PTYHOST || (process.platform === 'win32'
  ? `\\\\.\\pipe\\harness-ptyhost-${os.userInfo().username}` : path.join(os.homedir(), '.harness-ptyhost.sock'));

function serve() {
  const pty = require('node-pty');
  const SOCK = sockPath();
  const ptys = new Map(); // id -> { p, meta, buf }
  const exited = []; // { id, code } that ended while no runner was connected
  let client = null;
  const send = m => { if (client && !client.destroyed) client.write(JSON.stringify(m) + '\n'); else if (m.t === 'exit') exited.push(m); };

  function onMessage(m, sock) {
    if (m.t === 'attach') { // one runner at a time: the newest
      if (client !== sock) client?.destroy();
      client = sock;
      return send({ t: 'list', version: VERSION, pid: process.pid, exited: exited.splice(0),
        ptys: [...ptys].map(([id, e]) => ({ id, meta: e.meta, buffer: e.buf, pid: e.p.pid })) });
    }
    if (sock !== client) return;
    if (m.t === 'spawn') {
      try {
        const p = pty.spawn(m.file, m.args, m.opts), e = { p, meta: m.meta || {}, buf: '' };
        ptys.set(m.id, e);
        p.onData(data => { e.buf = (e.buf + data).slice(-BUFFER); send({ t: 'data', id: m.id, data }); });
        p.onExit(({ exitCode }) => { ptys.delete(m.id); send({ t: 'exit', id: m.id, code: exitCode }); });
        send({ t: 'spawned', id: m.id, pid: p.pid });
      } catch (err) { send({ t: 'exit', id: m.id, code: 127, error: String(err.message || err) }); }
      return;
    }
    if (m.t === 'quit' && !ptys.size) process.exit(0);
    const e = ptys.get(m.id);
    if (!e) return;
    if (m.t === 'write' && typeof m.data === 'string') e.p.write(m.data);
    else if (m.t === 'resize' && m.cols > 0 && m.rows > 0) e.p.resize(m.cols, m.rows);
    else if (m.t === 'kill') e.p.kill();
  }

  const server = net.createServer(sock => {
    sock.setEncoding('utf8');
    let rest = '';
    sock.on('data', d => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const l of lines) { try { onMessage(JSON.parse(l), sock); } catch {} }
    });
    sock.on('close', () => { if (client === sock) client = null; });
    sock.on('error', () => {});
  });
  // Another ptyhost already answering: leave it. A socket file nobody answers on is stale.
  const probe = net.connect(SOCK);
  probe.on('connect', () => { probe.destroy(); process.exit(0); });
  probe.on('error', () => {
    if (process.platform !== 'win32') fs.rmSync(SOCK, { force: true });
    server.listen(SOCK, () => {
      if (process.platform !== 'win32') { fs.chmodSync(SOCK, 0o600); fs.writeFileSync(SOCK + '.pid', String(process.pid)); }
      console.log(`[ptyhost] ${process.pid} on ${SOCK}`);
    });
  });
}

module.exports = { sockPath, VERSION };
if (require.main === module) serve();
