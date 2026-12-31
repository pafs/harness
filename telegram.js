// Telegram bot on the hub: pings for queue items and finished turns, inline buttons to
// decide, /status and /queue. Only HARNESS_TG_CHAT is served. Messages are plain text
// (no parse_mode), so text coming from agents can't inject markup.
const API = (process.env.HARNESS_TG_API || 'https://api.telegram.org').replace(/\/$/, '');
const TOKEN = process.env.HARNESS_TG_TOKEN || '';
const CHAT = process.env.HARNESS_TG_CHAT || '';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const project = cwd => (cwd || '').split(/[\\/]/).filter(Boolean).pop() || '?';
const RESULT = { allow: '✅ approved', deny: '⛔ denied', terminal: '⌨️ sent to terminal', expired: '⌛ expired' };
const DONE = { question: { allow: '✅ answered' }, reply: { allow: '✅ sent' }, grant: { allow: '✅ granted', deny: '⛔ not granted' } };
const resultOf = q => DONE[q.kind]?.[q.status] || RESULT[q.status] || q.status;
const ICON = { needs_input: '🟠', running: '🔵', idle: '⚪', stale: '🟣', failed: '🔴', done: '🟢' };

// Prompts in sessions the harness launched can be answered remotely (keys typed into the PTY).
const answerable = q => q.kind !== 'prompt' || !!q.launch_id;
const questions = q => (q.kind === 'question' && JSON.parse(q.input || '{}').questions) || [];

function itemText(q) {
  const where = `${project(q.cwd)} · ${q.machine}`;
  if (q.kind === 'question') {
    const qs = questions(q).map((x, i) => `${qs_n(i)}${x.question}\n${(x.options || []).map((o, j) => `  ${j + 1}. ${o.label}${o.description ? ' — ' + o.description : ''}`).join('\n')}`);
    return `❓ Question\n${where}\n\n${qs.join('\n\n')}\n\nTap an option, or reply to this message with your own answer.`;
  }
  if (q.kind === 'reply') return `💬 Waiting for you${q.why && q.why !== 'waiting for you' ? ` (${q.why})` : ''}\n${where}\n\n${q.summary}\n\nReply to this message to answer, or tap Continue.`;
  if (q.kind === 'grant') return `🔑 ${q.why}\n${where}\n\n${q.summary}`;
  if (q.kind === 'contract') return `📜 ${q.why}\n${where}\n\n${q.summary}\n\nReply to this message to refuse with a note for the agent.`;
  if (q.kind === 'plan') return `🧭 ${q.why}\n${where}\n\n${q.summary}\n\nReply to this message to refuse with a note for the orchestrator.`;
  const head = q.kind === 'prompt' ? '🔔 Permission prompt' : `⚠️ Needs approval: ${q.why}`;
  const tail = answerable(q) ? 'Reply to this message to deny with a note.' : 'Answer it in the terminal.';
  return `${head}\n${where}\n\n${q.summary}\n\n${tail}`;
}
const qs_n = i => (i ? `Q${i + 1}. ` : '');

const terminalBtn = q => [{ text: '⌨️ Answer in terminal', callback_data: `d:${q.id}:terminal` }];
function buttons(q) {
  if (!answerable(q)) return { inline_keyboard: [[{ text: 'Dismiss', callback_data: `d:${q.id}:terminal` }]] };
  if (q.kind === 'question') return { inline_keyboard: [
    ...questions(q).flatMap((x, i) => (x.options || []).map((o, j) =>
      [{ text: `${questions(q).length > 1 ? `Q${i + 1}: ` : ''}${o.label}`.slice(0, 60), callback_data: `a:${q.id}:${i}:${j}` }])),
    terminalBtn(q)] };
  if (q.kind === 'reply') return { inline_keyboard: [[{ text: '▶️ Continue', callback_data: `d:${q.id}:allow` }], terminalBtn(q)] };
  if (q.kind === 'grant') return { inline_keyboard: [[{ text: '✅ Grant', callback_data: `d:${q.id}:allow` }, { text: '⛔ Keep asking', callback_data: `d:${q.id}:deny` }]] };
  if (q.kind === 'contract') return { inline_keyboard: [[{ text: '✅ Approve contract', callback_data: `d:${q.id}:allow` }, { text: '⛔ Refuse', callback_data: `d:${q.id}:deny` }]] };
  if (q.kind === 'plan') return { inline_keyboard: [[{ text: '✅ Start workers', callback_data: `d:${q.id}:allow` }, { text: '⛔ Refuse', callback_data: `d:${q.id}:deny` }]] };
  return { inline_keyboard: [[{ text: '✅ Approve', callback_data: `d:${q.id}:allow` }, { text: '⛔ Deny', callback_data: `d:${q.id}:deny` }], terminalBtn(q)] };
}

function create({ snapshot, decide, launch, item, itemByMsg, setMsg, findLaunch, kill, recent, digest, addSchedule, removeSchedule, getLaunch }) {
  const off = { queued() {}, decided() {}, finished() {}, exited() {}, notify() {} };
  if (!TOKEN) { console.log('[tg] HARNESS_TG_TOKEN not set, Telegram is off'); return off; }

  async function call(method, params) {
    const r = await fetch(`${API}/bot${TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 65_000 : 10_000),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(`${method}: ${j.description}`);
    return j.result;
  }
  const send = (text, extra = {}) => (!CHAT ? Promise.resolve(null)
    : call('sendMessage', { chat_id: CHAT, text: text.slice(0, 4000), ...extra })
      .catch(err => { console.warn('[tg]', err.message); return null; }));

  const answersText = q => (q.answers ? '\n' + Object.values(JSON.parse(q.answers)).map(a => '• ' + a).join('\n') : '');
  const notify = text => send(text);

  // Answers collected from buttons until every question of an item has one.
  // ponytail: in memory; a hub restart mid-way loses the taps already made (tap again).
  const partial = new Map();
  function answer(q, i, text) {
    const qs = questions(q);
    if (!qs[i]) return 'Unknown question';
    const got = { ...partial.get(q.id), [qs[i].question]: text };
    const left = qs.filter(x => !got[x.question]).length;
    if (left) { partial.set(q.id, got); return `Got it, ${left} more to answer`; }
    partial.delete(q.id);
    return decide(q.id, 'allow', null, got) ? '✅ answered' : 'Already decided';
  }

  async function queued(q, reminder) {
    const age = reminder ? `⏰ Still waiting (${Math.round((Date.now() - q.created) / 60_000)}m)\n` : '';
    const msg = await send(age + itemText(q), { reply_markup: buttons(q) });
    if (msg) setMsg(q.id, msg.message_id);
  }

  function decided(q) {
    if (!q.tg_msg || !CHAT) return;
    call('editMessageText', {
      chat_id: CHAT, message_id: q.tg_msg, reply_markup: { inline_keyboard: [] },
      text: `${itemText(q).split('\n\n').slice(0, 2).join('\n\n')}\n\n→ ${resultOf(q)}${q.note ? ': ' + q.note : ''}${answersText(q)}`.slice(0, 4000),
    }).catch(err => console.warn('[tg]', err.message));
  }

  const exited = l => send(l.status === 'stopped' ? `⏹ ${l.repo} ${l.item} stopped · ${l.machine}`
    : l.status === 'exited' ? `🏁 ${l.repo} ${l.item} exited · ${l.machine}`
    : `🔴 ${l.repo} ${l.item} failed · ${l.machine}\n${l.error || `exit code ${l.code}`}`);

  const finished = (s, minutes) =>
    send(`🏁 ${project(s.cwd)} finished a ${minutes}m turn\n${s.branch || 'no branch'} · ${s.machine}\n\n${s.activity || ''}`.trim());

  function status() {
    const { machines, sessions, queue } = snapshot();
    const live = sessions.filter(s => s.status !== 'done');
    const pending = queue.filter(q => q.status === 'pending').length;
    const lines = [
      `Machines: ${machines.map(m => `${m.online ? '🟢' : '🔴'} ${m.name}`).join('  ') || 'none'}`,
      `Needs you: ${pending}${pending ? '  (/queue)' : ''}`, '',
      ...live.map(s => `${ICON[s.status] || '•'} ${project(s.cwd)}${s.branch ? ` (${s.branch})` : ''} · ${s.machine}\n   ${s.activity || ''}`),
    ];
    if (!live.length) lines.push('No live sessions.');
    return lines.join('\n');
  }

  async function handle(u) {
    if (u.callback_query) {
      const c = u.callback_query;
      if (String(c.message?.chat?.id) !== CHAT) return call('answerCallbackQuery', { callback_query_id: c.id, text: 'Not allowed' });
      const [kind, id, a, b] = String(c.data || '').split(':');
      let text = 'Already decided';
      if (kind === 'd' && decide(Number(id), a, null)) text = resultOf({ ...item(Number(id)) });
      if (kind === 'k') { // confirmed /stop
        const l = getLaunch(id);
        text = l && kill(l) ? '⏹ stopping' : 'Not running';
      }
      if (kind === 'a') {
        const q = item(Number(id));
        const opt = q?.status === 'pending' && questions(q)[Number(a)]?.options?.[Number(b)];
        if (opt) text = answer(q, Number(a), opt.label);
      }
      return call('answerCallbackQuery', { callback_query_id: c.id, text });
    }
    const m = u.message;
    if (!m || typeof m.text !== 'string') return;
    const chat = String(m.chat.id);
    if (chat !== CHAT) {
      console.log(`[tg] message from chat ${chat} ignored (HARNESS_TG_CHAT=${CHAT || 'unset'})`);
      // Setup help only while no chat is configured; once set, other chats get silence.
      if (!CHAT) await call('sendMessage', { chat_id: chat, text: `Set HARNESS_TG_CHAT=${chat} on the hub and restart it to use this chat.` });
      return;
    }
    const reply = m.reply_to_message && itemByMsg(m.reply_to_message.message_id);
    if (reply) {
      if (reply.status !== 'pending' || !answerable(reply)) return send('That item is already decided (or is a terminal prompt).');
      if (reply.kind === 'question') { // free text answers the first question without an answer yet
        const i = questions(reply).findIndex(x => !partial.get(reply.id)?.[x.question]);
        return send(answer(reply, i, m.text));
      }
      if (reply.kind === 'reply') return send(decide(reply.id, 'allow', m.text) ? '✅ Sent to the agent.' : 'Already decided.');
      if (reply.kind === 'grant') return send('Use the buttons on the grant message.');
      return send(decide(reply.id, 'deny', m.text) ? '⛔ Denied with your note.' : 'Already decided.');
    }
    const cmd = m.text.trim().split(/\s+/)[0].replace(/@.*$/, '');
    if (cmd === '/status') return send(status());
    if (cmd === '/queue') {
      const pending = snapshot().queue.filter(q => q.status === 'pending');
      if (!pending.length) return send('Nothing waiting.');
      for (const q of pending.reverse()) await queued(q);
      return;
    }
    if (cmd === '/run') {
      // /run <repo> <item> [machine] [auto|ask] [-- prompt]
      const [head, ...rest] = m.text.trim().split(/\s+--\s+/);
      const [, repo, item, ...opts] = head.split(/\s+/);
      if (!repo || !item) return send('Usage: /run <repo> <item> [machine] [auto|ask] [-- prompt]\nWithout a prompt it runs /<plugin>:sdlc <item>.');
      const mode = opts.find(o => o === 'auto' || o === 'ask');
      const machine = opts.find(o => o !== mode);
      try {
        const l = launch({ repo, item, machine, mode, prompt: rest.join(' -- ') || undefined });
        return send(`🚀 Launching ${repo} ${item} on ${l.machine}\nbranch harness/${item}${l.mode ? ` · ${l.mode}` : ''}`);
      } catch (err) {
        return send(`Could not launch: ${err.message}`);
      }
    }
    if (cmd === '/logs' || cmd === '/stop') {
      const arg = m.text.trim().split(/\s+/).slice(1).join(' ');
      const l = findLaunch(arg);
      if (!l) return send(`Usage: ${cmd} <item> or ${cmd} <repo> <item>${arg ? `\nNo launch matches "${arg}".` : ''}`);
      const head = `${l.repo} ${l.item} · ${l.machine} · ${l.status}`;
      if (cmd === '/stop') return l.status !== 'running' ? send(`${head}\nNot running.`)
        : send(`Stop ${head}?`, { reply_markup: { inline_keyboard: [[{ text: '⏹ Stop it', callback_data: `k:${l.id}` }]] } });
      const { acts, last } = recent(l);
      return send(`${head}\n\n${acts.join('\n') || 'No activity yet.'}${last ? `\n\nLast message:\n${last}` : ''}`);
    }
    if (cmd === '/digest') return send(digest());
    if (cmd === '/schedule') {
      // /schedule list | add <min> <hour> <day> <month> <weekday> <repo> <item> [machine] [auto|ask] [-- prompt] | rm <id>
      const [head, ...rest] = m.text.trim().split(/\s+--\s+/);
      const [, sub, ...args] = head.split(/\s+/);
      if (sub === 'add') {
        const [repo, it, ...opts] = args.slice(5);
        const mode = opts.find(o => o === 'auto' || o === 'ask');
        try {
          const s = addSchedule({ cron: args.slice(0, 5).join(' '), repo, item: it, machine: opts.find(o => o !== mode), mode, prompt: rest.join(' -- ') || undefined });
          return send(`⏰ Schedule #${s.id} added: ${s.cron} → ${s.repo} ${s.item}${s.machine ? ' on ' + s.machine : ''}`);
        } catch (err) { return send(`Could not add: ${err.message}`); }
      }
      if (sub === 'rm') return send(removeSchedule(Number(args[0])) ? `Schedule #${args[0]} removed.` : `No schedule #${args[0] || '?'}.`);
      const list = snapshot().schedules;
      return send(list.length ? list.map(s => `#${s.id}  ${s.cron}  ${s.repo} ${s.item}${s.machine ? ' · ' + s.machine : ''}${s.last_error ? `\n   last run failed: ${s.last_error}` : ''}`).join('\n')
        : 'No schedules.\nAdd one: /schedule add 0 2 * * * <repo> <item> [machine] [auto|ask] [-- prompt]');
    }
    return send('Commands:\n/run <repo> <item> [machine] [auto|ask] [-- prompt]\n/status: machines and live sessions\n/queue: re-send pending approvals\n/logs <item>: what an agent did lately\n/stop <item>: stop a launch\n/schedule list | add <cron> <repo> <item> ... | rm <id>\n/digest: the daily summary now\n\nReply to an approval message to deny it with a note.');
  }

  (async () => {
    if (!CHAT) console.warn('[tg] HARNESS_TG_CHAT not set: message the bot to learn your chat id');
    let offset = 0;
    for (;;) {
      try {
        const updates = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
        for (const u of updates) {
          offset = u.update_id + 1;
          await handle(u).catch(err => console.warn('[tg]', err.message));
        }
      } catch (err) {
        console.warn('[tg] poll:', err.message);
        await sleep(5000);
      }
    }
  })();

  return { queued, decided, finished, exited, notify };
}

module.exports = { create };
