// Five-field cron (minute hour day-of-month month day-of-week) in the hub's local time.
// Supports *, numbers, a-b, lists and /step. Day-of-week 0 and 7 are Sunday. Like cron, when both
// day fields are restricted a day matches either one.
const FIELDS = [['minute', 0, 59], ['hour', 0, 23], ['day', 1, 31], ['month', 1, 12], ['weekday', 0, 7]];

function field(text, [name, lo, hi]) {
  const set = new Set();
  for (const part of text.split(',')) {
    const m = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`bad ${name} "${part}"`);
    const a = m[1] === '*' ? lo : Number(m[2]), b = m[1] === '*' ? hi : m[3] != null ? Number(m[3]) : m[4] ? hi : a;
    const step = m[4] ? Number(m[4]) : 1;
    if (a < lo || b > hi || a > b || step < 1) throw new Error(`${name} "${part}" is out of range ${lo}-${hi}`);
    for (let v = a; v <= b; v += step) set.add(name === 'weekday' && v === 7 ? 0 : v);
  }
  return set;
}

// Returns a function Date -> boolean; throws on a bad expression.
function cron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron needs 5 fields: minute hour day month weekday');
  const [min, hour, dom, mon, dow] = parts.map((p, i) => field(p, FIELDS[i]));
  const anyDom = parts[2] === '*', anyDow = parts[4] === '*';
  return d => min.has(d.getMinutes()) && hour.has(d.getHours()) && mon.has(d.getMonth() + 1)
    && (anyDom || anyDow ? dom.has(d.getDate()) && dow.has(d.getDay()) : dom.has(d.getDate()) || dow.has(d.getDay()));
}

module.exports = { cron };

if (require.main === module) {
  const assert = require('node:assert/strict');
  const at = (s) => new Date(s); // local time
  assert.equal(cron('0 2 * * *')(at('2026-11-20T02:00:00')), true);
  assert.equal(cron('0 2 * * *')(at('2026-11-20T02:01:00')), false);
  assert.equal(cron('*/15 9-17 * * 1-5')(at('2026-11-20T09:45:00')), true, 'Friday 09:45');
  assert.equal(cron('*/15 9-17 * * 1-5')(at('2026-11-21T09:45:00')), false, 'Saturday');
  assert.equal(cron('0 8 * * 7')(at('2026-11-22T08:00:00')), true, '7 is Sunday');
  assert.equal(cron('0 0 1 * 1')(at('2026-11-23T00:00:00')), true, 'a Monday that is not the 1st: either day field');
  assert.equal(cron('30 6 1,15 * *')(at('2026-11-15T06:30:00')), true);
  for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '5-1 * * * *', 'x * * * *', '*/0 * * * *'])
    assert.throws(() => cron(bad), undefined, bad);
  console.log('schedule ok');
}
