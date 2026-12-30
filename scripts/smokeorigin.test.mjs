import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import * as S from './smokeorigin.mjs';
import { sampleMet, unpackMet } from './met.mjs';
import { loadModel } from './model.mjs';

const H = 3600e3, D = 24 * H, P = S.loadPage(), t0 = Date.parse('2027-03-10T00:00:00Z');
// a steady wind over the whole map; u, v in m/s
const wind = (first, nt, u, v) => { const grids = [[96.5, 14.5, 3, 3, 3], [92, 5, 6, 4, 5]].map(([lon0, lat0, step, nx, ny]) => { const n = nx * ny * nt, f = x => new Array(n).fill(x);
  return { lon0, lat0, step, nx, ny, data: { u: f(u), v: f(v), blh: f(1000), cls: f(8), pr: f(0), n2: f(1e-4), t2: f(25), u10: f(u), v10: f(v), rh: f(50), cc: f(0) }, up: { u925: f(u), v925: f(v), u850: f(u), v850: f(v), u700: f(u), v700: f(v), z925: f(700), z850: f(1400), z700: f(3000) } }; });
  return { model: 'test', fetched: first + nt * H, vars: ['u', 'v', 'blh', 'cls', 'pr', 'n2', 't2', 'u10', 'v10', 'rh', 'cc'], times: Array.from({ length: nt }, (_, i) => first + i * H), grids }; };
const fire = (lat, lon, day, frp = 200) => [lat, lon, frp, day + 6.5 * H, 'n', 'NOAA20', 8];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'smo-'));

test('country of a fire: inside, near the coast, outside', () => {
  const c = (a, o) => S.CTRY[S.ctryIndex(P, a, o)];
  assert.equal(c(19.17, 99.9), 'THA'); assert.equal(c(21, 97.5), 'MMR'); assert.equal(c(20, 102), 'LAO'); assert.equal(c(12.5, 105), 'KHM'); assert.equal(c(14, 108.5), 'VNM'); assert.equal(c(24, 101), 'CHN');
  assert.equal(c(9, 94), 'OTH');
});
test('the parts of the countries add up to the smoke of the page model, and follow the wind', () => {
  const met = wind(t0 - D, 72, 6, 0), M = S.joinWinds([met], ['u', 'v', 'blh', 'cls', 'pr', 'n2', 'u925', 'v925']); M.sample = (a, o, t) => sampleMet(M, a, o, t);
  const hots = S.toHots([fire(19.2, 97.2, t0), fire(19.2, 99.0, t0, 80)]), r = S.runVariant(P, 'base', hots, M, t0 + 30 * H, t0 + 12 * H);   // 97.2°E is Myanmar, 99.0°E Thailand
  const snap = r.sim.snaps[r.sim.hours.indexOf(t0 + 15 * H)], o = new Float64Array(S.CTRY.length); S.addAt(snap, 19.2, 100, r.srcC, o);
  const whole = loadModel().concAt(snap, 19.2, 100), sum = o.reduce((a, b) => a + b, 0); assert.ok(whole > 0); assert.ok(Math.abs(sum - whole) < 1e-6 * whole);
  assert.ok(o[0] > 0 && o[1] > 0 && Math.abs(o[0] + o[1] - sum) < 1e-9 * sum);
  const w = new Float64Array(S.CTRY.length); S.addAt(snap, 19.2, 96.4, r.srcC, w); assert.equal(w.reduce((a, b) => a + b, 0), 0);   // nothing upwind
  const g = { lon0: 100, lat0: 19.2, step: 0.25, nx: 2, ny: 2 }, G = S.CTRY.map(() => new Float64Array(4)); S.addGrid(snap, r.srcC, G, g);
  const gs = G.reduce((a, q) => a + q[0], 0); assert.ok(Math.abs(gs - whole) < 0.03 * whole, `${gs} ${whole}`);
});
test('no fire is dropped and no group lies in two countries', () => {
  const hots = S.toHots(Array.from({ length: 4000 }, (_, i) => fire(12 + (i % 80) * 0.12, 97 + Math.floor(i / 80) * 0.2, t0 - (i % 5) * D, 10))), f = h => P.clusterSources(h, 0.1, 7.17, true, true).reduce((a, s) => a + s.n, 0);
  const g = S.groupFires(P, hots, t0 + 12 * H); assert.equal(g.S.reduce((a, s) => a + s.n, 0), f(hots)); assert.equal(g.S.length, g.srcC.length);
});
test('winds: the archived day reads back, days join, a gap stops the look-back', () => {
  const dir = tmp(), met = wind(t0 - 2 * D - 7 * H, 90, 2.5, -1.2); met.fetched = t0 + 5 * H;
  assert.deepEqual(S.archiveWinds(met, dir), ['20270309', '20270308']); assert.deepEqual(S.archiveWinds(met, dir), []);
  const now = wind(t0 - D + 5 * H, 60, 1, 1), old = S.loadWindDays(dir, now.times[0], 6, now), J = S.joinWinds([...old, now], ['u', 'v', 'z925']);
  assert.equal(old.length, 2); assert.equal(J.times[0], t0 - 2 * D); assert.equal(J.times.at(-1), now.times.at(-1)); assert.equal(J.grids[0].data.u[0], 2.5); assert.equal(J.grids[0].data.v[0], -1.2); assert.equal(J.grids[0].data.u.at(-1), 1); assert.equal(J.grids[1].data.z925[0], 700);
  fs.rmSync(path.join(dir, '2027-03', 'smw-20270309.json')); assert.equal(S.loadWindDays(dir, now.times[0], 6, now).length, 0);
  fs.rmSync(dir, { recursive: true });
});
test('the whole step: log rows, file, look-back; a far fire of 4 days ago arrives', () => {
  const dir = tmp(), nowT = t0 + 20 * H, met = wind(t0 - 2 * D, 100, 2, 0); met.fetched = t0 + 12 * H;
  fs.mkdirSync(path.join(dir, '2027-03'), { recursive: true }); for (const k of [3, 4, 5]) fs.writeFileSync(path.join(dir, '2027-03', `smw-${new Date(t0 - k * D).toISOString().slice(0, 10).replace(/-/g, '')}.json`), JSON.stringify(S.packDay(wind(t0 - k * D, 24, 2, 0), t0 - k * D)));
  fs.writeFileSync(path.join(dir, '2027-03', 'hot-20270306.csv'), `time_utc,lat,lon,frp_mw,conf,sat,igbp\n2027-03-06T06:30Z,19.2,94.5,3000,n,NOAA20,8\n`);
  const r = S.smokeOrigin({ met, hot: [fire(19.2, 100.2, t0, 5), fire(19.2, 100.2, t0 - 3 * 864e5, 5)], histDir: dir, stations: [{ id: 'x', lat: 19.2, lon: 100.3 }], now: nowT, logDay: '2027-03-10', sampleMet, page: P });
  assert.equal(r.file.lookbackH, 120); assert.deepEqual(r.file.missingDays, ['20270305', '20270307', '20270308']); assert.equal(r.file.variants, 6); assert.equal(r.file.fires, 2, 'an older row of the run is not counted beside the archive'); assert.equal(r.rows.length, 6 + 24);
  const day = r.rows.find(x => x[2] === '24h_base'), i = S.SMO_HEADER.split(',').indexOf('mmr'); assert.ok(day[i] > 0, 'smoke of the fire of 6 March in Myanmar'); assert.equal(r.rows[0].length, S.SMO_HEADER.split(',').length);
  const hrs = r.rows.filter(x => x[2] === 'h'), mean = hrs.reduce((a, x) => a + x[3], 0) / 24; assert.ok(Math.abs(mean - day[3]) < 0.15 * day[3] + 0.02, `${mean} ${day[3]}`);
  fs.rmSync(dir, { recursive: true });
});
test('ranges of the shares; none below 0.5 µg/m³', () => {
  const w = S.packWindow([[[3, 0.1], [1, 0.1]], [[2, 0.1], [2, 0.1]]]); assert.deepEqual(w.v, [[30, 1], [10, 1]]); assert.deepEqual(w.lo, [[50, 0], [25, 0]]); assert.deepEqual(w.hi, [[75, 0], [50, 0]]);
});
test('PSCF and CWT point at the cells the dirty air crossed', () => {
  const tr = []; for (let i = 0; i < 40; i++) { const dirty = i % 4 === 0; tr.push({ pm: dirty ? 100 : 10, pts: [[19.2, 99.2], dirty ? [20.2, 97.2] : [17.2, 101.2]] }); }
  const R = S.pscfCwt(tr, { q: 0.7 }), c = (a, o) => R.cells.find(x => x.lat === a && x.lon === o); assert.ok(c(20.25, 97.25).cwt > 3 * c(17.25, 101.25).cwt); assert.equal(c(17.25, 101.25).pscf, 0);
});
test('scores: PM2.5 that follows the modelled smoke', () => {
  const smo = [], obs = new Map(); for (let d = 0; d < 12; d++) { const t = t0 + d * D; smo.push({ t, id: 'a', kind: '24h_base', smoke: d, c: [d / 2, d / 2, 0, 0, 0, 0, 0], back: 90 }); obs.set(`a|${t}`, 20 + 3 * d); }
  const r = S.scoreRows(smo, obs); assert.equal(r.n, 12); assert.ok(r.rMedian > 0.999); assert.equal(r.share.THA, 50);
});
