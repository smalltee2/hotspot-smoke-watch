// Unit tests of the AIFS ENS reader and its comparison score: node --test scripts/aifs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodeAifs, aifsAt, aifsBlockAt, aifsMet } from './aifs.mjs';
import { score } from './aifs_score.mjs';

const H = 3600e3, nx = 3, ny = 2;
const b64 = (vals, sc) => zlib.deflateSync(Buffer.from(Int16Array.from(vals, v => (Number.isNaN(v) ? -32768 : Math.round(v * sc))).buffer)).toString('base64');
const field = (f, sc) => b64(Array.from({ length: nx * ny }, (_, i) => f(i % nx, Math.floor(i / nx))), sc);
const T0 = Date.UTC(2026, 11, 3);
const doc = { run: T0, lon0: 100, lat0: 10, step: 0.25, nx, ny, members: 51, times: [T0, T0 + 6 * H, T0 + 12 * H], enc: 'deflate-int16',
  scale: { t2: 10, t2sd: 10, u10: 10, v10: 10, ws10: 10, pr: 100, p1: 1 }, oro: field(x => 100 * x, 1),
  fields: { t2: [0, 1, 2].map(k => field(x => 20 + x + 6 * k, 10)), t2sd: [0, 1, 2].map(() => field(() => 1, 10)), u10: [0, 1, 2].map(() => field(() => 1, 10)),
    v10: [0, 1, 2].map(() => field(() => 0, 10)), ws10: [0, 1, 2].map(() => field(() => 1.5, 10)), pr: [null, field(() => 0.5, 100), field(x => (x === 2 ? NaN : 2), 100)], p1: [null, field(() => 40, 1), field(() => 80, 1)] } };

test('decode, time interpolation of instantaneous fields, 6-h blocks for rain', () => {
  const R = decodeAifs(doc);
  assert.equal(aifsAt(R, 't2', 10, 100, T0), 20);
  assert.ok(Math.abs(aifsAt(R, 't2', 10, 100.125, T0 + 3 * H) - 23.5) < 1e-6);   // half way in x (+0.5) and in time (+3)
  assert.equal(aifsAt(R, 't2', 10, 100, T0 + 13 * H), null);                     // beyond the run
  assert.equal(aifsBlockAt(R, 'pr', 10, 100, T0 + 1 * H), 0.5);                  // hour 00-01 lies in the block (0, 6 h]
  assert.equal(aifsBlockAt(R, 'pr', 10, 100, T0 + 6 * H), 0.5);                  // hour 05-06 too
  assert.equal(aifsBlockAt(R, 'pr', 10, 100, T0 + 7 * H), 2);                    // hour 06-07 is in the next block
  assert.equal(aifsBlockAt(R, 'pr', 10, 100.5, T0 + 7 * H), null);               // missing value
  assert.equal(aifsBlockAt(R, 'p1', 10, 100, T0), null);                         // before the run: no block
});

test('met-like object: hourly, the newest run first, the orography as node heights', () => {
  const older = decodeAifs({ ...doc, run: T0 - 24 * H, times: doc.times.map(t => t - 24 * H), fields: { ...doc.fields, t2: doc.fields.t2.map(() => field(() => 10, 10)) } });
  const M = aifsMet([decodeAifs(doc), older], T0 - 24 * H, T0 + 12 * H), n = nx * ny;
  assert.equal(M.times.length, 37); assert.deepEqual(M.grids[0].elev, [0, 100, 200, 0, 100, 200]);
  assert.equal(M.grids[0].data.t2[0], 10);                    // T0 - 24 h: the older run
  assert.equal(M.grids[0].data.t2[24 * n], 20);               // T0: the newer run
  assert.ok(Math.abs(M.grids[0].data.t2[27 * n] - 23) < 1e-6);
  assert.equal(M.grids[0].data.t2[18 * n], 20);               // a gap between runs takes the next held hour
  const M2 = aifsMet([decodeAifs(doc)], T0 - 5 * H, T0 + 6 * H);
  assert.ok(Number.isNaN(M2.grids[0].data.t2[0]) && M2.grids[0].data.t2[5 * n] === 20);   // before the oldest run: missing
  assert.equal(aifsMet([decodeAifs({ ...doc, oro: null })], T0, T0 + 6 * H), null);
});

test('score: same station-hours for both, rain on 6-h totals', () => {
  const V = Date.UTC(2026, 11, 3, 6), iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  const row = (id, ec, ai, pe, pa, p1) => ({ lead_h: '6', valid_utc: iso(V), run_utc: iso(T0), station_id: id, t2_ec_down: ec, t2_ai_down: ai, t2_ai_raw: ai, t2_ai_terrain: ai, ws10_ec: '2', ws10_ai: '3', pr6_ec: pe, pr6_ai: pa, p3_ai: p1 });
  const T = new Map([[`a|${V}`, 20], [`b|${V}`, 20]]), W = new Map([[`a|${V}`, 1]]), R = new Map();
  for (let h = 0; h < 6; h++) { R.set(`a|${V - h * H}`, 1); R.set(`b|${V - h * H}`, 0); }   // a: 6 mm (wet), b: dry
  const S = score([row('a', '21', '19', '0.1', '1', '90'), row('b', '22', '', '1', '0', '10')], T, W, R)[0];
  assert.equal(S.t2.n, 1); assert.equal(S.t2.ec.rmse, 1); assert.equal(S.t2.ai.bias, -1);   // b has no AIFS value: left out for both
  assert.equal(S.ws10.ec.bias, 1); assert.equal(S.ws10.ai.bias, 2);
  assert.equal(S.rain6.n, 2); assert.equal(S.rain6.wet, 1);
  assert.equal(S.rain6.ec.caught, 0); assert.equal(S.rain6.ec.falseAlarmPct, 100);   // 0.6 mm missed at a, 6 mm forecast at dry b
  assert.equal(S.rain6.ai.caught, 1); assert.equal(S.rain6.ai.falseAlarmPct, 0);
  assert.equal(S.rain6.aiP50.caught, 1);
  const old = { ...row('a', '21', '19', '0.1', '1', '90'), issued_utc: iso(T0 + 22 * H) };   // written 22 h after the AIFS run: not compared
  assert.equal(score([old], T, W, R).length, 0);
});

test('met-like object for the IFS code paths: rain as the 6-h block rate, missing fields stay missing', async () => {
  const { sampleMet } = await import('./met.mjs');
  const M = aifsMet([decodeAifs(doc)], T0, T0 + 12 * H);
  assert.deepEqual(M.vars, ['t2', 'pr', 'rh', 'u10', 'v10', 'ws10']);
  assert.ok(Math.abs(sampleMet(M, 10, 100, T0 + 7 * H).ws10 - 1.5) < 1e-6);
  const o = sampleMet(M, 10, 100, T0 + 7 * H);
  assert.ok(Math.abs(o.pr - 2) < 1e-6);             // hour 06-07: the block (6, 12 h]
  assert.ok(Math.abs(sampleMet(M, 10, 100, T0 + 3 * H).pr - 0.5) < 1e-6);
  assert.ok(Math.abs(o.u10 - 1) < 1e-6);
  assert.ok(Number.isNaN(o.rh));                    // no 2d in this run
  assert.ok(Number.isNaN(o.ws));                    // no 100-m wind: a missing input, as in the weather ML's training
  assert.ok(Number.isNaN(M.grids[0].data.pr[0]));             // T0: no block ends there, and no older run: not forecast
  assert.ok(Number.isNaN(sampleMet(M, 10, 100, T0).pr));
});
