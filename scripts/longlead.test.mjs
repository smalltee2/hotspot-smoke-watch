// Unit tests of the long-lead correction: node --test scripts/longlead.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { features, trainLL, predictLL, NAMES, NAMES0, LL, PUB, pubW, leadPair, llAt, llSeries, silamAt, checkPairs, patchFcst, thaiMidnight, SIL_NEWER_H, silamOffset, silamKeys, LL5, joinRow, trainRows5, ll5Lines } from './longlead.mjs';
import { highScore } from './ml2.mjs';

test('features: ln(1+x) inputs, SILAM missing as NaN, local hour of the valid time', () => {
  const c = { valid_utc: '2026-12-02T05:00Z', forecast: '20', raw: '8', clim_mean: '30', clim_p90: '45', lead_h: '48' };
  const x = features(c, { forecast: '50', raw: '60' }); assert.equal(x.length, NAMES.length);
  assert.ok(Math.abs(x[0] - Math.log(21)) < 1e-9); assert.ok(Math.abs(x[2] - Math.log(51)) < 1e-9); assert.equal(x[6], 48);
  assert.ok(Math.abs(x[7] - Math.sin(12 * Math.PI / 12)) < 1e-9);          // 05 UTC = 12 h Thai time
  assert.ok(Number.isNaN(features(c, null)[2])); assert.equal(NAMES0.length, NAMES.length - 2);
});
test('a forecast that is half the measured value: both models learn to raise it; too few rows or days give no model', () => {
  const rows = []; let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let d = 0; d < 10; d++) for (let i = 0; i < 400; i++) { const o = 10 + 70 * rnd(), f = o / 2, t = Date.UTC(2026, 10, 20 + d, i % 24);
    rows.push({ x: features({ valid_utc: new Date(t).toISOString().slice(0, 13) + ':00Z', forecast: f, raw: f / 2, clim_mean: 25, clim_p90: 40, lead_h: 48 }, { forecast: o * 1.5, raw: o * 2 }), y: o, tValid: t }); }
  const M = trainLL(rows); assert.ok(M && M.m && M.m0);
  const p = predictLL(M, features({ valid_utc: '2026-12-01T05:00Z', forecast: 30, raw: 15, clim_mean: 25, clim_p90: 40, lead_h: 48 }, { forecast: 90, raw: 120 }));
  assert.ok(Math.abs(p.ll - 60) < 8, `ll ${p.ll}`); assert.ok(Math.abs(p.ll0 - 60) < 8, `ll0 ${p.ll0}`);
  assert.equal(predictLL(M, features({ valid_utc: '2026-12-01T05:00Z', forecast: 30, raw: 15, clim_mean: 25, clim_p90: 40, lead_h: 48 }, null)).ll, null);   // no SILAM row: only the control
  assert.equal(trainLL(rows.slice(0, 100)), null); assert.equal(trainLL(rows.filter(r => r.tValid < Date.UTC(2026, 10, 23))), null); assert.ok(LL.minDays >= 7);
});

test('published weight: 0 to 24 h, linear to 1 at 36 h, 1 to 72 h, linear back to 0 at 84 h', () => {
  assert.deepEqual([0, 12, 24].map(pubW), [0, 0, 0]);
  assert.equal(pubW(25), 1 / 12); assert.equal(pubW(30), 0.5); assert.equal(pubW(35), 11 / 12);
  assert.deepEqual([36, 48, 60, 72].map(pubW), [1, 1, 1, 1]);
  assert.equal(pubW(78), 0.5); assert.deepEqual([84, 96].map(pubW), [0, 0]); assert.deepEqual([PUB.from, PUB.full, PUB.to, PUB.end], [24, 36, 72, 84]);
});
test('leads between the trained leads: the two neighbours, linear; outside: the nearest', () => {
  assert.deepEqual(leadPair(30), [36, 36, 0]); assert.deepEqual(leadPair(42), [36, 48, 0.5]); assert.deepEqual(leadPair(60), [48, 60, 1]); assert.deepEqual(leadPair(80), [72, 72, 0]);
  const pred = x => ({ ll: x[6] * 1, ll0: 0 });   // a model whose value is its lead input
  assert.equal(llAt(pred, new Array(9).fill(1), 42).v, 42); assert.equal(llAt(pred, new Array(9).fill(1), 27).v, 36); assert.equal(llAt(pred, new Array(9).fill(1), 79).v, 72);
});
const T0 = Date.UTC(2026, 11, 17, 4), HR = 3600e3;
const station = (n = 100) => ({ id: 'a4t:x', monitor: true, avg24: false, raw: new Array(n).fill(10), corr: new Array(n).fill(20), fc24: new Array(n).fill(20), corrA: new Array(n).fill(20), fc24A: new Array(n).fill(20) });
const hours = Array.from({ length: 100 }, (_, j) => T0 + (j - 24) * HR), clim = () => [Math.log(31), Math.log(51)];
test('series: leads <= 24 h unchanged, the blend over 24-36 h, ll at 36-72 h on the key the page shows; the 24-h mean follows', () => {
  const o = station(), pred = x => ({ ll: isFinite(x[2]) ? 50 : null, ll0: 40 }), sil = t => ({ forecast: 30, raw: 30 });
  const r = llSeries(o, hours, 24, sil, clim, pred); assert.equal(r.key, 'A');
  for (let L = 0; L <= 24; L++) assert.equal(r.corr[24 + L], 20);
  assert.equal(r.corr[24 + 30], 35); assert.equal(r.corr[24 + 27], 27.5); assert.equal(r.corr[24 + 36], 50); assert.equal(r.corr[24 + 72], 50); assert.equal(r.corr[24 + 75], 42.5);
  assert.equal(o.corrA[24 + 48], 20);                                      // the input is not changed
  assert.ok(r.fc24[24 + 24] === 20 && r.fc24[24 + 60] === 50 && r.fc24[24 + 30] > 20 && r.fc24[24 + 30] < 35);
  assert.equal(r.nSil, r.n);
});
test('ll0 where the SILAM input is missing (no SILAM run this hour, or no value at that hour)', () => {
  const o = station(), pred = x => ({ ll: isFinite(x[2]) ? 50 : null, ll0: 40 });
  let r = llSeries(o, hours, 24, silamAt(null, []), clim, pred); assert.equal(r.corr[24 + 48], 40); assert.equal(r.nSil, 0);
  const so = { corr: hours.map((t, j) => j === 24 + 48 ? null : 30), raw: hours.map(() => 30) };
  r = llSeries(o, hours, 24, silamAt(so, hours), clim, pred); assert.equal(r.corr[24 + 48], 40); assert.equal(r.corr[24 + 47], 50); assert.equal(r.n - r.nSil, 1);
  assert.equal(llSeries(o, hours, 24, silamAt(so, hours), () => [NaN, NaN], pred), null);   // no climatology: no row in the log, so no ll
});
test('the daily check: ll (ll0 where ll is empty) against the forecast before ll, by highScore; fails when ll is the worse', () => {
  const dayEnd = thaiMidnight(Date.UTC(2026, 11, 17, 5)), rows = [], obs = new Map(); let s = 11; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  assert.equal(dayEnd, Date.UTC(2026, 11, 16, 17));
  for (let d = 1; d <= 14; d++) for (let i = 0; i < 1800; i++) { const t = dayEnd - d * 864e5 + (i % 24) * HR, id = 's' + Math.floor(i / 24), o = 10 + 60 * rnd();
    obs.set(`${id}|${new Date(t).toISOString().slice(0, 13)}`, o);
    rows.push({ valid_utc: new Date(t).toISOString().slice(0, 13) + ':00Z', station_id: id, lead_h: '48', forecast: String(o * 0.6), ll: i % 10 ? String(o * 0.95) : '', ll0: String(o * 0.9) }); }
  const P = checkPairs(rows, obs, dayEnd); assert.equal(P.length, 14 * 1800);
  assert.equal(P.filter(p => Math.abs(p[2] - p[0] * 0.9) < 1e-9).length, 14 * 180);   // the rows without ll use ll0
  const k = highScore(P, LL.thr); assert.equal(k.ok, true, JSON.stringify(k));
  assert.equal(highScore(P.map(([o, a, b, t]) => [o, b, a, t]), LL.thr).ok, false);
  assert.equal(checkPairs(rows, obs, dayEnd - 7 * 864e5).length, 7 * 1800);           // only valid hours before the day end, 14 days back
});
test('fcst log: correctedPub / blend24Pub of this issue at the leads ll changed, monitors only', () => {
  const txt = 'issued_utc,valid_utc,station_id,lead_h,monitor,correctedPub,blend24Pub\n' +
    'I,V,a4t:x,24,1,,\nI,V,a4t:x,48,1,,\nI,V,ls:1,48,0,,\nJ,V,a4t:x,48,1,,\n';
  const pub = new Map([['a4t:x', { corr: hours.map((_, j) => j), fc24: hours.map((_, j) => j + 0.5) }]]);
  const r = patchFcst(txt, 'I', pub, 24); assert.equal(r.n, 1);
  assert.deepEqual(r.txt.split('\n').slice(1, 5), ['I,V,a4t:x,24,1,,', 'I,V,a4t:x,48,1,72,72.5', 'I,V,ls:1,48,0,,', 'J,V,a4t:x,48,1,,']);
});
test('fcst log: mean24Pub follows the published hourly series where ll changed it', () => {
  const txt = 'issued_utc,valid_utc,station_id,lead_h,monitor,correctedPub,blend24Pub,mean24Pub\nI,V,a4t:x,24,1,,,9\nI,V,a4t:x,48,1,,,9\n';
  const r = patchFcst(txt, 'I', new Map([['a4t:x', { corr: hours.map((_, j) => j), fc24: null }]]), 24);
  assert.deepEqual(r.txt.split('\n').slice(1, 3), ['I,V,a4t:x,24,1,,,9', 'I,V,a4t:x,48,1,72,,60.5']);   // mean of 49 … 72; no blend: that column stays empty
});
test('SILAM pairing (owner, 18 Dec 2026): the same issue hour or 1 h newer, never older or 2 h newer; same valid hour, CAMS lead', () => {
  const I = Date.UTC(2026, 11, 18, 5), m = 60e3; assert.equal(SIL_NEWER_H, 1);
  assert.equal(silamOffset(I + 31 * m, I + 58 * m), 0);                            // CAMS run 05:31, SILAM chain 05:58
  assert.equal(silamOffset(I + 59 * m, I + 63 * m), 1);                            // CAMS 05:59, SILAM 06:03 (run #2607): accepted
  assert.equal(silamOffset(I + 59 * m, I + 121 * m), null);                        // 2 h newer: refused
  assert.equal(silamOffset(I + 10 * m, I - 5 * m), null);                          // older than the CAMS run: refused
  assert.equal(silamOffset(I, NaN), null);
  // the log join: the same issue first, then the run 1 h newer at the same valid hour with its lead 1 h shorter
  assert.deepEqual(silamKeys({ issued_utc: '2026-12-18T05:00Z', valid_utc: '2026-12-20T05:00Z', station_id: 'a4t:x', lead_h: '48' }),
    ['2026-12-18T05:00Z|2026-12-20T05:00Z|a4t:x|48', '2026-12-18T06:00Z|2026-12-20T05:00Z|a4t:x|47']);
  // publish: the SILAM series of the run 1 h newer is read at the same valid hour; the lead input stays the CAMS lead
  const H = 3600e3, hours = Array.from({ length: 90 }, (_, j) => I + j * H), silHours = hours.slice(1);
  const so = { id: 'a4t:x', corr: silHours.map((_, i) => 100 + i), raw: silHours.map(() => 5) }, seen = [];
  const o = { id: 'a4t:x', monitor: 1, corr: hours.map(() => 20), raw: hours.map(() => 10) };
  const r = llSeries(o, hours, 0, silamAt(so, silHours), () => [Math.log(31), Math.log(46)], x => { seen.push(x.slice()); return { ll: 40, ll0: 30 }; });
  assert.equal(r.nSil, r.n); assert.equal(r.corr[48], 40);
  const x48 = seen.find(x => x[6] === 48 && Math.abs(x[2] - Math.log(1 + 100 + 47)) < 1e-9);   // valid I + 48 h = SILAM index 47 (its lead 47)
  assert.ok(x48, 'SILAM value of the same valid hour at CAMS lead 48');
});

// days 4–5 silent shadow (owner, 19 Dec 2026): pooled training rows, the ll5fc lines, the check pairs at 72–96 h
const c5row = (iss, L, st = 'a4t:x', f = 20) => { const tI = Date.parse(iss.replace('Z', ':00Z')), tv = new Date(tI + L * HR).toISOString().slice(0, 13) + ':00Z';
  return { issued_utc: iss, valid_utc: tv, station_id: st, lead_h: String(L), forecast: String(f), raw: '15', clim_mean: '30', clim_p90: '50' }; };
test('days 4-5 shadow: pooled training rows are climfc at 36-72 h plus cams5 at 72-96 h, measured and past only, within LL.days', () => {
  assert.deepEqual(LL5.leads, [72, 84, 96]); assert.equal(LL5.minRows, 1000); assert.equal(LL5.minDays, 3); assert.equal(LL5.checkDays, 21); assert.equal(LL.checkDays, 14);   // 14 days of ll5fc (about 1,375 rows a day) cannot hold highScore's 20,000 rows assert.deepEqual(LL5.gbm, LL.gbm); assert.deepEqual(LL.leads, [36, 48, 60, 72]);
  const now = Date.UTC(2026, 11, 19, 3, 40), obs = new Map(), sil = new Map();
  const mk = (iss, L) => { const c = c5row(iss, L); const r = joinRow(c, obs, sil); return r; };
  for (const L of [24, 36, 72, 84, 96, 108]) { const c = c5row('2026-12-10T00:00Z', L); obs.set(`a4t:x|${c.valid_utc.slice(0, 13)}`, 33); }
  const ll = [24, 36, 72].map(L => mk('2026-12-10T00:00Z', L)), c5 = [72, 84, 96, 108].map(L => mk('2026-12-10T00:00Z', L));
  const fut = mk('2026-12-18T00:00Z', 84), unmeas = mk('2026-12-11T01:00Z', 84), old = mk('2026-11-10T00:00Z', 84); old.y = 20;   // valid after now / no measurement / older than LL.days
  const tr = trainRows5(ll, [...c5, fut, unmeas, old], now);
  assert.deepEqual(tr.map(r => r.lead), [36, 72, 72, 84, 96]);
  assert.ok(tr.every(r => r.y === 33 && r.tValid < now && r.tValid > now - LL.days * 864e5));
  assert.equal(unmeas.y, null); assert.ok(!tr.includes(fut) && !tr.includes(unmeas) && !tr.includes(old));
  // the SILAM row of the same issue, valid hour and station joins (lead 96 included), lead stays an input
  sil.set(`2026-12-10T00:00Z|${c5row('2026-12-10T00:00Z', 96).valid_utc}|a4t:x|96`, { forecast: '60', raw: '70' });
  const j = joinRow(c5row('2026-12-10T00:00Z', 96), obs, sil); assert.ok(Math.abs(j.x[2] - Math.log(61)) < 1e-9); assert.equal(j.x[6], 96); assert.equal(j.y, 33);
});
test('days 4-5 shadow: ll5fc lines keep the cams5 forecast before any correction, ll empty where SILAM is missing', () => {
  const obs = new Map(), sil = new Map([[`2026-12-19T03:00Z|${c5row('2026-12-19T03:00Z', 84).valid_utc}|a4t:x|84`, { forecast: '50', raw: '50' }]]);
  const rows = [joinRow(c5row('2026-12-19T03:00Z', 84, 'a4t:x', 23.4), obs, sil), joinRow(c5row('2026-12-19T03:00Z', 96, 'a4t:x', 18), obs, sil)];
  const L = ll5Lines(rows, x => ({ ll: isFinite(x[2]) ? 41.2 : null, ll0: 35.5 }));
  assert.deepEqual(L, ['issued_utc,valid_utc,station_id,lead_h,forecast,ll,ll0', '2026-12-19T03:00Z,2026-12-22T15:00Z,a4t:x,84,23.4,41.2,35.5', '2026-12-19T03:00Z,2026-12-23T03:00Z,a4t:x,96,18,,35.5']);
});
test('days 4-5 shadow: the check pairs are the measured ll5fc rows at 72-96 h of the 14 days before the day end, ll0 where ll is empty', () => {
  const dayEnd = thaiMidnight(Date.UTC(2026, 11, 19, 4)), obs = new Map(), rows = [];
  for (const [L, ll, dv] of [[72, '40', 1], [84, '', 2], [96, '45', 3], [60, '40', 1], [108, '40', 1], [84, '41', 15], [84, '41', 0]]) {
    const tv = dayEnd - dv * 864e5 + 3 * HR, iso = new Date(tv).toISOString().slice(0, 13) + ':00Z', st = `s${L}-${dv}`;
    rows.push({ issued_utc: '', valid_utc: iso, station_id: st, lead_h: String(L), forecast: '20', ll, ll0: '30' }); obs.set(`${st}|${iso.slice(0, 13)}`, 50); }
  const P = checkPairs(rows, obs, dayEnd, LL.checkDays, LL5.leads);
  assert.deepEqual(P.map(p => p[2]), [40, 30, 45]); assert.ok(P.every(p => p[0] === 50 && p[1] === 20 && p[3] < dayEnd));
  assert.deepEqual(checkPairs(rows, obs, dayEnd).map(p => p[2]), [40, 40]);   // the ll check keeps its own leads (36-72 h: the rows at 72 and 60 h)
});
