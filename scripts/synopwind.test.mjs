import test from 'node:test';
import assert from 'node:assert/strict';
import { stuck, rowsOf, krigeTo, correct, foldOf, SW } from './synopwind.mjs';
const H = 3600e3, T0 = Date.UTC(2026, 11, 11);
test('stuck: one value over all reports before the issue; later reports do not count', () => {
  const same = Array.from({ length: SW.stuckN }, (_, i) => [T0 + i * H, 0]), by = new Map([['1', same], ['2', [...same.slice(1), [T0 + 99 * H, 2]]], ['3', [...same, [T0 + 500 * H, 3]]]]);
  assert.deepEqual([...stuck(by, T0 + 200 * H)], ['1', '3']); assert.deepEqual([...stuck(by, T0 + 600 * H)], ['1']);
});
test('rowsOf: the last report used is at least 1 h before the issue, y only where measured', () => {
  const O = new Map([['48327|' + T0, 9], ['48327|' + (T0 - 2 * H), 1.5], ['48327|' + (T0 + 3 * H), 1]]), pos = new Map([['48327', { lat: 18.8, lon: 99, alt: 312 }]]);
  const r = rowsOf([3, 6].map(L => ({ issued_utc: '2026-12-11T00:00Z', valid_utc: `2026-12-11T0${L}:00Z`, wmo: '48327', lead_h: L, ws_ecmwf: '2.5', ws100_ecmwf: '', t2_ecmwf: '20' })), pos, O);
  assert.equal(r[0].x.at(-1), 1.5); assert.equal(r[0].y, -1.5); assert.ok(Number.isNaN(r[1].y)); assert.ok(Number.isNaN(r[0].x[9]));
});
test('correct: learns a steady error, and a station never sees its own reports in the map value', () => {
  const ids = Array.from({ length: 40 }, (_, i) => String(48300 + i)), mk = (tI, L, id, i, y) => ({ id, tI, tValid: tI + L * H, lead: L, hloc: 7, ws: 3, y, fold: foldOf(id), lat: 14 + (i % 8) * 0.5, lon: 99 + Math.floor(i / 8) * 0.5, x: [L, 0, 1, 0, 1, 14 + (i % 8) * 0.5, 99 + Math.floor(i / 8) * 0.5, 50, 3 + (tI / H % 7) / 7, NaN, 25, NaN, NaN] });
  const run = odd => { const past = [], tI = T0 + 9 * 864e5; for (let d = 0; d < 9; d++) for (const L of [3, 6]) ids.forEach((id, i) => past.push(mk(T0 + d * 864e5, L, id, i, i === 5 ? odd : -1))); return correct(past, ids.map((id, i) => mk(tI, 3, id, i, NaN)), tI); };
  const a = run(-1), b = run(4); assert.ok(Math.abs(a.mix_map[0] + 1) < 0.1 && Math.abs(a.mix_st[0] + 1) < 0.1, `${a.mix_map[0]}`); assert.ok(Math.abs(a.mix_map[5] - b.mix_map[5]) < 1e-9); assert.notEqual(a.mix_st[5], b.mix_st[5]);
  assert.deepEqual(krigeTo([], [{ lat: 1, lon: 1 }]), [0]);
});
