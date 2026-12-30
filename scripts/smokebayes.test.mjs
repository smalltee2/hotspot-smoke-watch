import test from 'node:test';
import assert from 'node:assert/strict';
import * as B from './smokebayes.mjs';

const D = 24 * 3600e3;
// a month with a known answer: plumes of three countries with moving centres, a regional weather level, winds that are off by about 0.5°
function month(seed, k, amp = 1) { const R = B.rng(seed), C = [[18.5, 99.3, 220, 30], [20.5, 97.6, 260, 30], [20, 102.3, 250, 22]], z = [0, 0, 0], reg = {}, rows = [];
  const st = Array.from({ length: 45 }, (_, i) => ({ s: 's' + i, lat: 15 + 5.5 * R.u(), lon: 98 + 5 * R.u(), a: 22 + 7 * R.n() }));
  for (let d = 0; d < 24; d++) { const mv = C.map((_, c) => { z[c] = 0.7 * z[c] + 0.71 * R.n(); return [0.8 * R.n(), 0.8 * R.n(), 0.5 * R.n(), 0.5 * R.n()]; });
    for (const s of st) { const r = Math.floor(s.lon / 3) + ':' + Math.floor(s.lat / 3); if (reg[r]?.d !== d) reg[r] = { d, v: 0.7 * (reg[r]?.v || 0) + 5 * R.n() };
      const f = e => [...C.map((c, i) => { const y = (s.lat - c[0] - mv[i][0] - e * mv[i][2]) * 111, x = (s.lon - c[1] - mv[i][1] - e * mv[i][3]) * 105; return amp * c[3] * Math.exp(0.6 * z[i] - (x * x + y * y) / (2 * c[2] * c[2])); }), 0, 0, 0, 0];
      rows.push({ s: s.s, r, d, x: f(0), y: s.a + reg[r].v + f(1).reduce((a, v, i) => a + v * k[i], 0) + 6 * R.n() }); } }
  return rows; }
const TRUE = [0.6, 2, 1.4, 1, 1, 1, 1], sum = rows => B.PRIOR && [0, 1, 2, 3, 4, 5, 6].map(c => rows.reduce((a, r) => a + r.x[c], 0));

test('finds the factors and the shares of a month with a known answer, and unseen days are then described better', () => {
  const rows = month(3, TRUE), F = B.fit(rows, { n: 1000 }), f = B.factors(F.samples), x = sum(rows), T = x.reduce((a, v, c) => a + v * TRUE[c], 0), sh = B.shares(x, F.samples);
  assert.ok(f[0].med < 1 && f[1].med > 1.3, `factors ${f.slice(0, 3).map(o => o.med.toFixed(2))}`);
  let as = 0, fi = 0; sh.forEach((o, c) => { const t = 100 * x[c] * TRUE[c] / T; assert.ok(o.lo - 2 <= t && t <= o.hi + 2, `${o.c}: ${t.toFixed(0)} not in ${o.lo.toFixed(0)}–${o.hi.toFixed(0)}`); as += Math.abs(o.model - t); fi += Math.abs(o.mean - t); });
  assert.ok(fi < as / 2); assert.ok(Math.abs(sh.reduce((a, o) => a + o.mean, 0) - 100) < 0.01); assert.ok(F.eta > 0 && F.eta <= 1);
  const h = B.heldOut(rows); assert.ok(h.fitted.rmse < h.asis.rmse && h.fitted.rmse < h.none.rmse);
});
test('a country without smoke, and a month without smoke, stay at the prior', () => {
  const f = B.factors(B.fit(month(4, TRUE), { n: 1000 }).samples)[4]; assert.ok(f.hi / f.lo > 5, 'nothing was measured about Vietnam');
  const g = B.factors(B.fit(month(4, TRUE, 0.003), { n: 1500 }).samples)[1]; assert.ok(g.lo < 0.45 && g.hi > 2.2 && g.med > 0.6 && g.med < 1.6, JSON.stringify(g));
});
test('the same rows give the same answer', () => { const r = month(5, TRUE), a = B.fit(r, { n: 50 }), b = B.fit(r, { n: 50 }); assert.deepEqual(a.samples, b.samples); });
test('rows from the logs: day means only, enough look-back, a measured value; too little smoke is said', () => {
  const t = Date.parse('2027-03-01T17:00:00Z'), l = (id, kind, back) => `2027-03-01T17:00Z,${id},${kind},9,4,5,0,0,0,0,0,${back}`, st = { a: { lat: 19, lon: 99.9 }, b: { lat: 19, lon: 99.9 } };
  const R = B.buildRows([l('a', '24h_base', 120), l('a', 'h', 120), l('a', '24h_windNE', 120), l('b', '24h_base', 120), l('a', '24h_base', 40)], new Map([[`a|${t}`, 80]]), st);
  assert.deepEqual(Object.keys(R), ['base', 'windNE']); assert.equal(R.base.length, 1); assert.deepEqual(R.base[0].x, [4, 5, 0, 0, 0, 0, 0]); assert.equal(R.base[0].d, (t + 7 * 3600e3) / D); assert.equal(R.base[0].y, 80);
  assert.match(B.tooLittle(R.base), /^1 station-days on 1 days/); assert.equal(B.tooLittle(month(3, TRUE)), null);
});
