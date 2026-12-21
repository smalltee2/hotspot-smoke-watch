// OpenAQ late hours (scripts/oaqlate.mjs): which stations are asked, what a reply gives, the pace and the limits of the asking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LATE, lateWanted, pickLate, lateUrl, fetchLate, lateLine } from './oaqlate.mjs';

const H = 3600e3, T = Date.parse('2026-12-21T05:00:00Z'), now = T + 29 * 60e3;   // the run of 05:29Z after the late hour 04Z
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z');
// a measurement as /v3/sensors/{id}/measurements returns it (the same shape as /hours, read by scripts/exclsensors.mjs)
const meas = (t, value) => ({ value, parameter: { id: 2, name: 'pm25', units: 'µg/m³' }, period: { label: 'raw', interval: '01:00:00', datetimeFrom: { utc: iso(t - H) }, datetimeTo: { utc: iso(t) } }, coverage: {} });
const st = (id, o = {}) => ({ id, sensor: id * 10, lat: 18, lon: 99, monitor: false, ...o });

test('lateWanted: only the stations whose newest reading skipped the hour before it', () => {
  const stations = [st(1), st(2), st(3), st(4), st(5), st(6), st(7), st(8, { monitor: true }), st(9, { sensor: null })];
  const obs = new Map([[1, { t: T, v: 20 }], [2, { t: T, v: 20 }], [3, { t: T, v: 20 }], [4, { t: T, v: 20 }], [5, { t: T, v: 20 }], [6, { t: T, v: 20 }],
    [7, { t: T - 4 * H, v: 20 }], [8, { t: T + 3 * 60e3, v: 20 }], [9, { t: T, v: 20 }]]);
  const hist = { 1: [[T - 3 * H, 9], [T - 2 * H, 10]],   // 04Z skipped
    2: [[T - 2 * H, 10], [T - H, 11]],                    // nothing skipped
    3: [[T - 6 * H, 10]],                                 // silent for hours: only the hour before the newest is asked for
    // 4: never seen
    5: [[T - 2 * H, 10]],                                 // 04Z is held by the spike rule: no gap
    6: [[T - 2 * H, 10]],                                 // already asked for this hour
    7: [[T - 6 * H, 10]],                                 // newest reading too old
    8: [[T - 2 * H, 10], [T, 20]],                        // a second run of the hour (the newest hour is kept already): still 04Z
    9: [[T - 2 * H, 10]] };                               // no sensor id
  const w = lateWanted(stations, obs, hist, { 5: { t: T - H, v: 500 } }, now, 3, { 6: T });
  assert.deepEqual(w.map(x => [x.s.id, x.hours]), [[8, [T - H]], [1, [T - H]], [3, [T - H]]]);   // the reference monitor first
  assert.equal(LATE.backH, 1);
  // once the hour is in the history, a later run of the same hour asks for nothing
  hist[1].push([T - H, 12]); assert.deepEqual(lateWanted([st(1)], obs, hist, {}, now, 3).length, 0);
  // an hour older than the age limit of the intake is not asked for
  assert.equal(lateWanted([st(1)], new Map([[1, { t: T - 2 * H, v: 20 }]]), { 1: [[T - 5 * H, 9]] }, {}, now + 40 * 60e3, 3).length, 0);
});

test('pickLate: the reply must hold the newest reading; the value of the hour is the last measurement that rounds to it', () => {
  const o = { t: T, v: 20.2 }, rows = [meas(T - 2 * H, 10), meas(T - H, 15.5), meas(T, 20.2)];
  assert.deepEqual(pickLate(rows, [T - H], o), { ok: true, vals: [{ t: T - H, v: 15.5 }] });
  assert.deepEqual(pickLate(rows.slice(0, 2), [T - H], o), { ok: false, vals: [] });                       // newest reading not in the reply
  assert.deepEqual(pickLate([meas(T - H, 15.5), meas(T, 21)], [T - H], o), { ok: false, vals: [] });       // other value at that time
  assert.deepEqual(pickLate([meas(T - 2 * H, 15.5), meas(T + H, 20.2)], [T - H], o), { ok: false, vals: [] });   // times shifted by an hour: not used
  assert.deepEqual(pickLate([meas(T - 2 * H, 10), meas(T, 20.2)], [T - H], o), { ok: true, vals: [] });    // the station had no value that hour
  assert.deepEqual(pickLate(null, [T - H], o), { ok: false, vals: [] });
  // a sensor reporting every 20 min: the last value from :30 before the hour to :29 after it, as /latest showed at that hour's run
  const sub = [-80, -60, -40, -20, 0].map((m, i) => meas(T + m * 60e3, 10 + i)).concat([meas(T - 100 * 60e3, 3)]);
  assert.deepEqual(pickLate(sub, [T - H], { t: T, v: 14 }), { ok: true, vals: [{ t: T - 40 * 60e3, v: 12 }] });
  // the other shape (a time in `datetime`, as /latest gives it), and rows that are no numbers
  assert.deepEqual(pickLate([{ value: 7, datetime: { utc: iso(T - H) } }, { value: 20.2, datetime: { utc: iso(T) } }, { value: null, datetime: { utc: iso(T - H) } }, { value: 3 }], [T - H], o),
    { ok: true, vals: [{ t: T - H, v: 7 }] });
});

test('fetchLate: one fixed address a station and hour, paced, stopped by the time budget and by 3 failures in a row', async () => {
  let clk = 0; const slept = [], urls = [];
  const want = [1, 2, 3, 4, 5].map(i => ({ s: st(i), o: { t: T, v: 20 }, hours: [T - H] }));
  const reply = { 10: [meas(T - H, 11), meas(T, 20)], 20: [meas(T, 20)], 30: [meas(T - H, 11), meas(T + H, 20)], 40: [meas(T - H, 44), meas(T, 20)], 50: [meas(T - H, 55), meas(T, 20)] };
  const io = { oaq: 'https://x/v3', headers: { 'X-API-Key': 'k' }, clock: () => clk, sleep: async ms => { slept.push(ms); clk += ms; }, budgetMs: 5 * 60e3,
    get: async (url, opt) => { urls.push(url); clk += 300; assert.equal(opt.headers['X-API-Key'], 'k'); const id = +url.match(/sensors\/(\d+)\//)[1]; return { json: async () => ({ results: reply[id] }) }; } };
  const r = await fetchLate(want, io);
  assert.equal(urls[0], 'https://x/v3/sensors/10/measurements?datetime_from=2026-12-21T01:00:00.000Z&datetime_to=2026-12-21T06:00:00.000Z&limit=1000');
  assert.equal(urls[0], lateUrl('https://x/v3', 10, T + 3 * 60e3));   // the address depends on the hour of the newest reading only
  assert.deepEqual([...r.vals], [[1, [{ t: T - H, v: 11 }]], [4, [{ t: T - H, v: 44 }]], [5, [{ t: T - H, v: 55 }]]]);
  assert.deepEqual(r.n, { asked: 5, got: 3, unlike: 1, none: 1, failed: 0 }); assert.deepEqual(r.asked, [1, 2, 3, 4, 5]); assert.equal(r.stopped, '');
  assert.deepEqual(slept, [750, 750, 750, 750, 750]);   // 1.05 s from one request's start to the next: under 60 a minute
  assert.equal(lateLine(want, r), "OpenAQ late hours: 5 stations skipped an hour, 5 asked: recovered 3 values (3 for 04Z), 1 with no measurement in that hour, 1 replies without the station's newest reading (not used), 0 failed");
  assert.equal(lateLine([], null), 'OpenAQ late hours: no station skipped an hour');
  // 255 stations after a late hour: inside the 5 minutes
  clk = 0; const many = Array.from({ length: 255 }, (_, i) => ({ s: st(1), o: { t: T, v: 20 }, hours: [T - H] }));
  const m = await fetchLate(many, io); assert.equal(m.n.asked, 255); assert.equal(m.stopped, ''); assert.ok(clk < 4.6 * 60e3);
  // a slow source: the loop stops at its budget, what it got is kept
  clk = 0; const slow = await fetchLate(many, { ...io, get: async url => { clk += 5000; return { json: async () => ({ results: reply[10] }) }; } });
  assert.equal(slow.stopped, 'time budget'); assert.ok(slow.n.asked < 70 && slow.n.asked > 50 && clk < 5.2 * 60e3);
  // the source down: 3 failed requests and no more
  clk = 0; const logs = []; const down = await fetchLate(many, { ...io, log: l => logs.push(l), get: async () => { throw new Error('HTTP 500'); } });
  assert.deepEqual(down.n, { asked: 0, got: 0, unlike: 0, none: 0, failed: 3 }); assert.equal(down.stopped, '3 failed requests in a row'); assert.equal(logs.length, 3);
  assert.match(lateLine(many, down), /0 asked: recovered 0 values, .* 3 failed; stopped: 3 failed requests in a row$/);
});

test('update.mjs takes the recovered hour through the spike rule, into the history and the filters before the newest reading', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('./update.mjs', import.meta.url), 'utf8');
  const iLate = src.indexOf('for (const L of lateIn.get(s.id) || [])'), iNew = src.indexOf('if (!vet(s, o, true)) return;');
  assert.ok(iLate > 0 && iNew > iLate, 'the recovered hour is checked before the newest reading');
  assert.match(src.slice(iLate, iNew), /!vet\(s, L, false\)/);
  const kLate = src.indexOf("updateAll(s, L.t, L.v, raw, 'h')"), kNew = src.indexOf('updateAll(s, o.t, o.v, raw, kind)');
  assert.ok(kLate > 0 && kNew > kLate, 'the recovered hour updates the filters before the newest reading');
  assert.match(src, /L\.t <= state\.kf\[s\.id\]\.t/);   // never into a filter that already holds a newer value
  assert.match(src, /budget: \{ optionalMin: 16, fallbackMin: 6, lateMin: 5 \}/);
});
