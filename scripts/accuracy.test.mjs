// Unit tests of the public accuracy summary: node --test scripts/accuracy.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACC, band, NEW, addPair, scores, scoreRows } from './accuracy.mjs';

test('Thai PCD bands: upper edges belong to the lower band', () => {
  assert.deepEqual([0, 15, 15.1, 25, 25.1, 37.5, 37.6, 75, 75.1, 300].map(band), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
});
test('sums and scores: band, error, bias, high hours caught and false alarms', () => {
  const a = NEW();
  addPair(a, 10, 12);    // same band (0), −2
  addPair(a, 40, 50);    // both above 37.5: caught, same band (3), −10
  addPair(a, 40, 20);    // false alarm, +20
  addPair(a, 30, 45);    // missed high hour, −15
  const s = scores(a);
  assert.equal(s.n, 4); assert.equal(s.bandRight, 0.5); assert.equal(s.mae, (2 + 10 + 20 + 15) / 4); assert.equal(s.bias, (-2 - 10 + 20 - 15) / 4);
  assert.equal(s.obsMean, (12 + 50 + 20 + 45) / 4);
  assert.equal(s.high, 2); assert.equal(s.caught, 1); assert.equal(s.warned, 2); assert.equal(s.falseAlarms, 1);
  assert.equal(scores(a, 5), null);
});
test('high hours follow the Thai PCD bands: 37.5 is still yellow, orange starts at 37.6', () => {
  const a = NEW(); addPair(a, 37.5, 37.5); addPair(a, 37.6, 37.6);
  const s = scores(a, 1); assert.equal(s.high, 1); assert.equal(s.caught, 1); assert.equal(s.warned, 1);
});
test('log rows: hourly reference monitors only, three horizons, window, one row per station × lead × hour', () => {
  const H = 3600e3, tEnd = Date.parse('2026-11-18T05:00Z'), iso = t => new Date(t).toISOString().slice(0, 16) + 'Z';
  const obs = new Map([['a|2026-11-18T05', 40], ['a|2026-11-18T04', 10], ['b|2026-11-18T05', 40], ['c|2026-11-18T05', 40], ['a|2026-11-10T05', 10]]);
  const row = (id, L, tv, f, x = {}) => ({ station_id: id, lead_h: String(L), valid_utc: iso(tv), obs_basis: 'h', monitor: '1', correctedML: String(f), correctedA: '1', corrected: '1', ...x });
  const rows = [
    row('a', 1, tEnd, 41), row('a', 1, tEnd, 99),          // the repeat is ignored
    row('a', 24, tEnd, 20), row('a', 12, tEnd - H, 12),
    row('a', 48, tEnd, 40),                                 // two days ahead
    row('a', 36, tEnd, 40),                                 // lead not scored
    row('a', 6, tEnd + H, 40),                              // after the newest measured hour
    row('a', 6, Date.parse('2026-11-10T05:00Z'), 10),       // older than 7 days
    row('b', 3, tEnd, 40, { monitor: '0' }),                // low-cost sensor
    row('c', 3, tEnd, 40, { obs_basis: '24' }),             // 24-h-mean feed
    row('b', 3, tEnd, '', { monitor: '', correctedML: '', correctedA: '38' }),   // old row: monitor from the station list, ML missing
  ];
  const m = scoreRows(rows, obs, tEnd, id => id === 'b');
  assert.deepEqual([...m.keys()].sort(), ['a', 'b']);
  const a = m.get('a');
  assert.equal(a.s[0], 1); assert.equal(a.s[7], 1);         // 41 vs 40: caught
  assert.equal(a.l[0], 2); assert.equal(a.l[5], 1); assert.equal(a.l[7], 0); assert.equal(a.l[1], 20 + 2);
  assert.equal(a.d2[0], 1); assert.equal(a.d2[7], 1);      // 40 vs 40 at 48 h: caught
  assert.equal(a.s[0] + a.l[0] + a.d2[0], 4);              // the 36-h row is not counted
  assert.equal(m.get('b').s[0], 1); assert.equal(m.get('b').s[7], 1);
  assert.deepEqual(ACC.horizons, { s: [1, 3, 6], l: [12, 24], d2: [48] });
});
test('daily means: published 24-h mean 24 h and 48 h ahead against the measured 24-h mean (>= 18 hours), not other leads', () => {
  const H = 3600e3, tEnd = Date.parse('2026-11-18T05:00Z'), iso = t => new Date(t).toISOString().slice(0, 16) + 'Z', obs = new Map();
  for (let q = 0; q < 24; q++) obs.set(`a|${new Date(tEnd - q * H).toISOString().slice(0, 13)}`, 20);                 // measured 24-h mean 20
  for (let q = 0; q < 17; q++) obs.set(`b|${new Date(tEnd - q * H).toISOString().slice(0, 13)}`, 40);                 // only 17 hours
  const row = (id, L, f24) => ({ station_id: id, lead_h: String(L), valid_utc: iso(tEnd), obs_basis: 'h', monitor: '1', correctedML: '20', blend24ML: String(f24) });
  const m = scoreRows([row('a', 24, 30), row('a', 48, 22), row('a', 12, 99), row('b', 24, 40)], obs, tEnd);
  const a = m.get('a');
  assert.equal(a.y1[0], 1); assert.equal(a.y1[4], 0); assert.equal(a.y1[1], 10);   // 30 vs 20: other band, error 10
  assert.equal(a.y2[0], 1); assert.equal(a.y2[4], 1);                                // 22 vs 20: same band
  assert.equal(a.l[0], 2);                                                           // the hourly scores are unchanged
  assert.equal(m.get('b')?.y1?.[0] ?? 0, 0);                                         // too few measured hours
});
test('IQAir comparison: US AQI back to µg/m³; our 1-h forecast at the nearest forecast point scored against IQAir', async () => {
  const { scoreIqair, usAqiToPm } = await import('./accuracy.mjs');
  assert.equal(usAqiToPm(50), 9); assert.equal(usAqiToPm(100), 35.4); assert.equal(usAqiToPm(0), 0); assert.ok(Math.abs(usAqiToPm(75) - 22.2) < 0.2);
  const t = Date.parse('2026-11-22T07:00Z'), hr = new Date(t).toISOString().slice(0, 13);
  const fc1 = new Map([[`p1|${hr}`, 30], [`far|${hr}`, 99]]), pts = [{ id: 'p1', lat: 18.80, lon: 98.99 }, { id: 'far', lat: 19.5, lon: 99.5 }];
  const iq = [{ time_utc: '2026-11-22T07:02:00Z', city_id: 'cnx', name: 'Chiang Mai', lat: '18.79', lon: '98.98', aqius: '90' },    // ≈ 31 µg: same band as 30
              { time_utc: '2026-11-22T07:02:00Z', city_id: 'cnx', name: 'Chiang Mai', lat: '18.79', lon: '98.98', aqius: '90' }];   // repeat ignored
  const [c] = scoreIqair(iq, fc1, pts, t - 7 * 864e5, t);
  assert.equal(c.station, 'p1'); assert.equal(c.sea[0], 1); assert.equal(c.sea[4], 1);
  assert.equal(scoreIqair(iq, new Map(), pts, t - 7 * 864e5, t).length, 0);   // no forecast of ours near the city that hour
});
test('low-cost sensors are scored apart (want = false), never in the monitors\' sums', () => {
  const tEnd = Date.parse('2026-11-18T05:00Z'), obs = new Map([['m|2026-11-18T05', 40], ['lc|2026-11-18T05', 40]]);
  const row = (id, mon) => ({ station_id: id, lead_h: '24', valid_utc: '2026-11-18T05:00Z', obs_basis: 'h', monitor: mon, correctedML: '41' });
  const rows = [row('m', '1'), row('lc', '0')];
  assert.deepEqual([...scoreRows(rows, obs, tEnd).keys()], ['m']);
  assert.deepEqual([...scoreRows(rows, obs, tEnd, () => true, new Map(), false).keys()], ['lc']);
});
test('R² and MAPE from the sums', () => {
  const a = NEW(); const F = [10, 20, 30, 40, 50], O = [12, 18, 33, 38, 55];
  F.forEach((f, i) => addPair(a, f, O[i]));
  const mx = F.reduce((s, v) => s + v) / 5, my = O.reduce((s, v) => s + v) / 5;
  const cov = F.reduce((s, f, i) => s + (f - mx) * (O[i] - my), 0), vx = F.reduce((s, f) => s + (f - mx) ** 2, 0), vy = O.reduce((s, o) => s + (o - my) ** 2, 0);
  const S = scores(a);
  assert.ok(Math.abs(S.r2 - cov * cov / (vx * vy)) < 1e-12);
  assert.ok(Math.abs(S.mape - 100 * O.reduce((s, o, i) => s + Math.abs(F[i] - o) / o, 0) / 5) < 1e-9);   // all measured >= 10
  const b = NEW(); addPair(b, 5, 4); addPair(b, 7, 6); addPair(b, 12, 20);
  assert.equal(scores(b).mape, 100 * 8 / 20);                 // only the hour measured >= 10 counts
  const c = NEW(); addPair(c, 10, 10); addPair(c, 20, 10); addPair(c, 30, 10);
  assert.equal(scores(c).r2, null);                           // measurements do not vary: no R²
});
test('calendar-day means: rows valid at 17 UTC, leads 24 and 48, >= 18 measured hours, 30-day window', async () => {
  const { scoreDays } = await import('./accuracy.mjs');
  const H = 3600e3, tEnd = Date.parse('2026-11-26T05:00Z'), day = Date.parse('2026-11-25T17:00Z'), k13 = t => new Date(t).toISOString().slice(0, 13);
  const obs = new Map(); for (let q = 0; q < 24; q++) obs.set(`a|${k13(day - q * H)}`, 20);          // Thai day 25 Nov: 24 hours of 20
  for (let q = 0; q < 17; q++) obs.set(`b|${k13(day - q * H)}`, 20);                                 // only 17 hours: not scored
  const row = (id, L, tv, f, x = {}) => ({ station_id: id, lead_h: String(L), valid_utc: new Date(tv).toISOString().slice(0, 16) + 'Z', obs_basis: 'h', monitor: '1', blend24ML: String(f), ...x });
  const m = scoreDays([row('a', 24, day, 22), row('a', 24, day, 99), row('a', 48, day, 25), row('a', 12, day, 30), row('a', 24, day - 6 * H, 30),
    row('b', 24, day, 22), row('a', 24, day - 40 * 864e5, 22)], obs, tEnd);
  const a = m.get('a');
  assert.equal(a.m1[0], 1); assert.equal(a.m1[2], 2);       // 22 vs 20, the repeat ignored
  assert.equal(a.m2[0], 1); assert.equal(a.m2[2], 5);       // 25 vs 20
  assert.equal(m.get('b'), undefined);
});
test('daily means: without the blend of the station (no fresh value at issue) the mean of the published hourly series is scored', async () => {
  const { scoreDays } = await import('./accuracy.mjs');
  const H = 3600e3, day = Date.parse('2026-12-23T17:00Z'), obs = new Map();
  for (const id of ['a', 'b', 'c']) for (let q = 0; q < 24; q++) obs.set(`${id}|${new Date(day - q * H).toISOString().slice(0, 13)}`, 20);
  const row = (id, x) => ({ station_id: id, lead_h: '24', valid_utc: '2026-12-23T17:00Z', obs_basis: 'h', monitor: '1', blend24: '', blend24A: '', blend24ML: '', blend24Pub: '', ...x });
  const m = scoreDays([row('a', { mean24Pub: '23' }), row('b', { blend24ML: '25', mean24Pub: '23' }), row('c', {})], obs, day + 5 * H);
  assert.equal(m.get('a').m1[2], 3); assert.equal(m.get('b').m1[2], 5);   // the blend comes first
  assert.equal(m.get('c'), undefined);                                     // rows before 22 Dec 2026: no forecast, no score
});
test('NRMSE from the sums', async () => {
  const { nrmseOf } = await import('./accuracy.mjs');
  const a = NEW(); const P = [[10, 12], [22, 18], [30, 33], [41, 38]]; P.forEach(([f, o]) => addPair(a, f, o));
  const rmse = Math.sqrt(P.reduce((s, [f, o]) => s + (f - o) ** 2, 0) / 4), mo = P.reduce((s, [, o]) => s + o, 0) / 4;
  assert.ok(Math.abs(nrmseOf(a) - 100 * rmse / mo) < 1e-9); assert.ok(Math.abs(scores(a).nrmse - 100 * rmse / mo) < 1e-9);
});

test('IQAir comparison: a reference monitor is preferred to a nearer low-cost sensor; IQAir and SEA-HAF are also scored against it', async () => {
  const { scoreIqair } = await import('./accuracy.mjs');
  const t = Date.parse('2026-11-30T07:00Z'), hr = new Date(t).toISOString().slice(0, 13);
  const fc1 = new Map([[`lc|${hr}`, 160], [`mon|${hr}`, 20], [`bad|${hr}`, 300]]);
  const pts = [{ id: 'lc', lat: 18.29, lon: 99.49, mon: false, ok: true }, { id: 'mon', lat: 18.33, lon: 99.52, mon: true }, { id: 'bad', lat: 18.29, lon: 99.50, mon: false, ok: false }];
  const iq = [{ time_utc: '2026-11-30T07:01:00Z', city_id: 'lpg', name: 'Lampang', lat: '18.29', lon: '99.49', aqius: '60' }];
  const [c] = scoreIqair(iq, fc1, pts, t - 7 * 864e5, t, new Map([[`mon|${hr}`, 18]]));
  assert.equal(c.station, 'mon'); assert.equal(c.mon, true); assert.equal(c.sea[0], 1); assert.equal(c.ref[0], 1); assert.equal(c.seaObs[0], 1); assert.equal(c.seaObs[2], 2);
  const [d] = scoreIqair(iq, fc1, pts.filter(p => p.id !== 'mon'), t - 7 * 864e5, t);
  assert.equal(d.station, 'lc'); assert.equal(d.ref[0], 0);                      // no monitor: the sensor that passes its check, never 'bad'
  // a monitor that has not measured in the window (no bias correction, only CAMS) gives way to one that has, and to a passing sensor
  const pts2 = [{ id: 'silent', lat: 18.29, lon: 99.49, mon: true }, ...pts], fc2 = new Map([...fc1, [`silent|${hr}`, 5]]);
  assert.equal(scoreIqair(iq, fc2, pts2, t - 7 * 864e5, t, new Map([[`mon|${hr}`, 18]]))[0].station, 'mon');
  assert.equal(scoreIqair(iq, fc2, pts2.filter(p => p.id !== 'mon'), t - 7 * 864e5, t)[0].station, 'lc');
  assert.equal(scoreIqair(iq, fc2, pts2.filter(p => p.id === 'silent'), t - 7 * 864e5, t)[0].station, 'silent');   // nothing else within reach
});
test('the series after the climatology blend (correctedPub / blend24Pub) is scored where the log has it', () => {
  const H = 3600e3, tEnd = Date.parse('2026-12-07T05:00Z'), iso = t => new Date(t).toISOString().slice(0, 16) + 'Z', obs = new Map();
  for (let q = 0; q < 24; q++) obs.set(`a|${new Date(tEnd - q * H).toISOString().slice(0, 13)}`, 40);
  const row = (id, pub, pub24) => ({ station_id: id, lead_h: '48', valid_utc: iso(tEnd), obs_basis: 'h', monitor: '1', correctedML: '20', blend24ML: '20', correctedPub: pub, blend24Pub: pub24 });
  const m = scoreRows([row('a', '41', '39')], obs, tEnd), a = m.get('a');
  assert.equal(a.d2[7], 1); assert.equal(a.y2[4], 1); assert.equal(a.y2[1], 1);     // 41 vs 40 caught; 39 vs 40: same band, error 1
  for (let q = 0; q < 24; q++) obs.set(`b|${new Date(tEnd - q * H).toISOString().slice(0, 13)}`, 40);
  const b = scoreRows([row('b', '', '')], obs, tEnd).get('b');                       // rows before 7 Dec 2026: empty columns
  assert.equal(b.d2[7], 0); assert.equal(b.y2[1], 20);
});
