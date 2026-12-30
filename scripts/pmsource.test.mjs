import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import * as S from './pmsource.mjs';
import { packDay, SMO_HEADER } from './smokeorigin.mjs';

const H = 3600e3, D = 24 * H, d0 = Date.parse('2027-01-10T00:00:00Z');
const met = (first, nt, u, v) => { const g = (lon0, lat0, step, nx, ny) => { const f = x => new Array(nx * ny * nt).fill(x); return { lon0, lat0, step, nx, ny, data: { u: f(u), v: f(v), blh: f(800), cls: f(8), pr: f(0), n2: f(1e-4) }, up: { u925: f(u), v925: f(v), u850: f(u), v850: f(v), z925: f(700), z850: f(1500) } }; };
  return { model: 't', fetched: first + nt * H, times: Array.from({ length: nt }, (_, i) => first + i * H), grids: [g(96.5, 14.5, 3, 3, 3), g(92, 5, 6, 4, 5)] }; };

test('the daily log: one row per station and day, written once, from the logs alone, in a file the 35-day clean-up leaves', async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'pms-')), m = path.join(h, '2027-01'); fs.mkdirSync(m); const w = met(d0 - D, 48, 3, 0);
  fs.writeFileSync(path.join(m, 'smw-20270109.json'), JSON.stringify(packDay(w, d0 - D)));
  const end = d0 + D - 7 * H, iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z', L = [SMO_HEADER, `${iso(end)},a4t:x,24h_base,4,1,3,0,0,0,0,0,90`, `${iso(end)},a4t:x,24h_windNE,6,1,5,0,0,0,0,0,90`], O = ['hour_end_utc,station_id,pm25'];
  for (let i = 0; i < 24; i++) { L.push(`${iso(end - i * H)},a4t:x,h,${i === 0 ? 9 : 4},1,3,0,0,0,0,0,90`); O.push(`${iso(end - i * H)},a4t:x,${i === 0 ? 44 : 40}`); }
  fs.writeFileSync(path.join(m, 'smo-20270110.csv'), L.join('\n') + '\n'); fs.writeFileSync(path.join(m, 'a4t-20270110.csv'), O.join('\n') + '\n'); const st = { 'a4t:x': { lat: 19.2, lon: 99.9 } };
  assert.deepEqual(await S.updateLog(h, st), { added: [], newest: null }, 'waits for the winds of the whole day');
  fs.writeFileSync(path.join(m, 'smw-20270110.json'), JSON.stringify(packDay(w, d0)));
  assert.deepEqual(await S.updateLog(h, st), { added: ['2027-01-10'], newest: '2027-01-10' }); assert.deepEqual(await S.updateLog(h, st), { added: [], newest: '2027-01-10' });
  const f = S.logFile(h, '2027-01-10'); assert.doesNotMatch(path.basename(f), /\d{8}/); const { rows: [r] } = await S.parseLog(fs.readFileSync(f, 'utf8').trim().split('\n'), st, h);
  assert.equal(r.pm[23], 44); assert.equal(r.pm[0], 40); assert.equal(r.sm[23], 9); assert.equal(r.wd[5], 27, 'a wind to the east comes from the west'); assert.equal(r.ws[5], 3); assert.equal(r.bl[5], 800); assert.deepEqual([r.S, r.lo, r.hi, r.foreign, r.back], [4, 4, 6, 75, 90]);
});
// stations on a line of small distances: a regional level each day, one city with its own dust that thins with the wind
const month = () => { let s = 5; const u = () => (s = (s * 48271) % 2147483647) / 2147483647, R = [];
  for (let d = 0; d < 25; d++) { const reg = 20 + 15 * u(), vent = 500 + 4000 * u(), S = 10 * u(); for (let i = 0; i < 9; i++) R.push({ day: 'd' + String(d).padStart(2, '0'), id: 's' + i, lat: 15 + 0.3 * (i % 3), lon: 100 + 0.3 * Math.floor(i / 3), S: S, vent, PM: reg * (1500 / vent) ** 0.2 + 2 * S + (i === 4 ? 12 * 1500 / vent : 0) + u() }); }
  return R; };
test('step 5: the difference, and a smoke that is half the true size is seen as such', () => {
  const R = month(), a = S.notSmoke(R), b = S.notSmoke(R, 3); assert.ok(Math.abs(a.pm - a.smoke - a.rest) < 1e-9); assert.ok(Math.abs(b.smoke - 3 * a.smoke) < 1e-9); assert.equal(S.notSmoke([{ PM: 5, S: 8 }]).below0, 100);
  const p = S.partial(R, r => r.PM, r => r.S, r => Math.log(r.vent)).x; assert.ok(p > 1.5 && p < 2.5, `slope ${p}`);
});
test('step 6a: finds the city, leaves the others near zero, and its local part falls with the ventilation', () => {
  const I = S.increment(month(), { q: 0.25, r: 150 }), m = id => { const a = I.filter(i => i.o.id === id).map(i => i.local); return a.reduce((x, y) => x + y, 0) / a.length; };
  assert.ok(m('s4') > 5); for (const i of [0, 1, 2, 3, 5, 6, 7, 8]) assert.ok(Math.abs(m('s' + i)) < 1); assert.ok(S.slope(I.filter(i => i.o.id === 's4'), i => i.local, i => Math.log(i.o.vent)) < -2);
  assert.equal(S.increment(month().filter(r => +r.id[1] < 4)).length, 0, 'fewer than 4 monitors around: no background');
});
test('step 6b: high in a fast wind from one side is found, the daily cycle is not taken for a direction', () => {
  const R = []; for (let d = 0; d < 30; d++) { const west = d % 3 === 0; R.push({ day: '2027-01-' + String(d + 1).padStart(2, '0'), pm: Array.from({ length: 24 }, (_, i) => 20 + (i < 8 ? 30 : 0) + (west ? 15 : 0) + (d * 7 + i * 3) % 5), wd: new Array(24).fill(0).map((_, i) => west ? 27 : i < 8 ? 9 : 18), ws: new Array(24).fill(5) }); }
  const C = S.cbpf(R), c = n => C.find(x => x.c === n); assert.equal(C[0].c, 'fast W'); assert.ok(c('fast W').lo > 0.5); assert.ok(c('fast E').p < 0.1, 'the wind of the dusty morning hours is not a source');
});
