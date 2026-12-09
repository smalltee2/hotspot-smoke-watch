import { test } from 'node:test'; import assert from 'node:assert/strict';
import { dayStats, verdict, step, wxqcDrop, wxqcSeasonDrop, cleanWx, judgeDays, WXQC, WXQC_REF } from './wxqc.mjs';
const H = 3600e3, t0 = Date.parse('2026-12-01T00:00:00+07:00') + H;   // hour ending 01:00 Thai time
const day = (f, g) => Array.from({ length: 24 }, (_, i) => [t0 + i * H, f(i), g(i)]);
const cyc = (i, a, m) => m + a * Math.sin((i - 9) / 24 * 2 * Math.PI);
test('a sound temperature sensor is clean, a damped one or one heated by the sun is bad', () => {
  assert.equal(verdict('t2', dayStats('t2', day(i => cyc(i, 5, 27) + 1, i => cyc(i, 4.5, 26)))), 'clean');
  assert.equal(verdict('t2', dayStats('t2', day(i => cyc(i, 1.5, 27), i => cyc(i, 4.5, 24)))), 'bad');          // range 3 °C against 9 °C
  assert.equal(verdict('t2', dayStats('t2', day(i => cyc(i, 9, 31), i => cyc(i, 4, 26)))), 'bad');              // daily max 14 °C above ECMWF
  assert.equal(verdict('t2', dayStats('t2', day(i => cyc(i, 4.5, 21), i => cyc(i, 4.5, 26)))), 'clean');        // a pure −5 °C offset is not a fault
});
test('humidity: a gross offset or a stuck value is bad, saturation at 99-100 % is not stuck', () => {
  assert.equal(verdict('rh', dayStats('rh', day(i => 8 + (i % 2), i => cyc(i, 15, 75)))), 'bad');
  assert.equal(dayStats('rh', day(i => (i < 14 ? 99 : 80 - i), i => (i < 14 ? 95 : 70))).run, 1);           // 14 h at 99 %: not a stuck run
  assert.equal(verdict('rh', dayStats('rh', day(i => cyc(i, 15, 70), i => cyc(i, 15, 75)))), 'clean');
});
test('wind: stuck at one value is bad, calm hours are not counted as stuck, too fast is bad', () => {
  assert.equal(verdict('ws', dayStats('ws', day(() => 1, i => 0.5 + i / 20))), 'bad');
  assert.equal(dayStats('ws', day(() => 0.2, i => 0.5 + i / 20)).run, 0);
  assert.equal(verdict('ws', dayStats('ws', day(i => 6 + (i % 3) / 2, i => 1 + (i % 4) / 4))), 'bad');
  assert.equal(verdict('ws', dayStats('ws', day(i => 1 + (i % 3) / 3, i => 1.2 + (i % 4) / 4))), 'clean');
  assert.equal(verdict('ws', dayStats('ws', day(() => 1, () => null))), null);   // no ECMWF pairs: not judged
});
test('hysteresis: left out after 2 bad of 3 days, back after 3 clean days, a mid day resets the clean count', () => {
  const Q = {}, d = n => `2026-12-${String(n).padStart(2, '0')}`;
  assert.equal(step(Q, 'a4t:1t', 'rh', d(1), 'bad'), null);
  assert.equal(step(Q, 'a4t:1t', 'rh', d(2), 'clean'), null);
  assert.equal(step(Q, 'a4t:1t', 'rh', d(3), 'bad'), 'flagged');
  assert.equal(step(Q, 'a4t:1t', 'rh', d(3), 'clean'), null);                       // a day already judged is ignored
  const drop = wxqcDrop(Q), since = Date.parse(d(1) + 'T00:00:00+07:00');
  assert.ok(drop('a4t:1t', 'rh', since + H) && !drop('a4t:1t', 'rh', since) && !drop('a4t:1t', 'ws', since + H) && !drop('a4t:2t', 'rh', since + H));
  for (const [n, v] of [[4, 'clean'], [5, 'clean'], [6, 'mid'], [7, 'clean'], [8, 'clean']]) assert.equal(step(Q, 'a4t:1t', 'rh', d(n), v), null);
  assert.equal(step(Q, 'a4t:1t', 'rh', d(9), 'clean'), 'restored');
  const drop2 = wxqcDrop(Q), end = Date.parse(d(10) + 'T00:00:00+07:00');
  assert.ok(drop2('a4t:1t', 'rh', end) && !drop2('a4t:1t', 'rh', end + H));         // the closed period still covers the older archives
  assert.equal(WXQC.flagBad, 2); assert.equal(WXQC.restoreClean, 3);
});
test('cleanWx: only the variables left out, the direction with the speed; judgeDays on maps', () => {
  const drop = (id, v) => id === 'a4t:2t' && (v === 'ws' || v === 'wd'), w = { ws: 6.7, wd: 333, t2: 27.1, rh: 8 };
  assert.deepEqual(cleanWx(drop, 'a4t:2t', 0, w), { ws: null, wd: null, t2: 27.1, rh: 8 });
  assert.equal(cleanWx(drop, 'a4t:3t', 0, w), w); assert.equal(cleanWx(() => true, 'a4t:2t', 0, w), null);
  const Q = {}, obs = new Map([['a4t:9t', []]]), ec = new Map();
  for (let k = 0; k < 3; k++) for (let i = 0; i < 24; i++) { const t = t0 + (k * 24 + i) * H; obs.get('a4t:9t').push([t, { t2: null, rh: 8, ws: null }]); ec.set(`a4t:9t|${t}`, { rh: 70 + i }); }
  const ev = judgeDays(Q, obs, ec, '2026-12-03');
  assert.deepEqual(ev.map(e => [e.id, e.v, e.ev, e.day]), [['a4t:9t', 'rh', 'flagged', '2026-12-02']]);
});
test('reference list: always left out whatever the verdicts, only the listed variables, each with its evidence', () => {
  const drop = wxqcDrop({}, { 'a4t:5t': { t2: 'x', rh: 'y' } });
  assert.ok(drop('a4t:5t', 't2', 0) && drop('a4t:5t', 'rh', 1e13) && !drop('a4t:5t', 'ws', 0) && !drop('a4t:5t', 'wd', 0) && !drop('a4t:6t', 't2', 0));
  assert.ok(wxqcDrop({})('a4t:96t', 't2', 0) && wxqcDrop({})('a4t:96t', 'rh', 0) && !wxqcDrop({})('a4t:96t', 'ws', 0));   // the default list
  for (const [id, x] of Object.entries(WXQC_REF)) { assert.match(id, /^a4t:\d+t$/); for (const [k, why] of Object.entries(x)) { assert.ok(['t2', 'rh', 'ws'].includes(k)); assert.ok(why.length > 40); } }
});

test('season-store drop: before the first judged day, every row of a station-variable ever flagged', () => {
  const t0 = Date.parse(WXQC.judgedFrom + 'T00:00:00+07:00'), D = 864e5;
  const Q = { out: { 'a4t:1t|t2': { since: t0 + 5 * D } }, periods: [['a4t:2t', 'ws', t0 + D, t0 + 3 * D]] };
  const drop = wxqcSeasonDrop(Q, {});
  assert.equal(drop('a4t:1t', 't2', t0 - D), true);    // unjudged era, flagged now
  assert.equal(drop('a4t:1t', 't2', t0 + 2 * D), false); // judged clean then
  assert.equal(drop('a4t:1t', 't2', t0 + 6 * D), true);  // flagged
  assert.equal(drop('a4t:2t', 'wd', t0 - D), true);     // closed period, unjudged era; wd follows ws
  assert.equal(drop('a4t:2t', 'ws', t0 + 4 * D), false);
  assert.equal(drop('a4t:3t', 't2', t0 - D), false);    // never flagged
  assert.equal(drop('a4t:1t', 'pr', t0 - D), false);    // rain is not a sensor variable here
});
