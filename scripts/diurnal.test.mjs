import test from 'node:test'; import assert from 'node:assert/strict';
import { fitShape, shapeAt, applyShape, DIURNAL } from './diurnal.mjs';
const H = 3600e3, t0 = Date.parse('2026-11-20T00:00:00+07:00');
// a forecast flat at 20 while the station measures 30 in the evening (19–22 h Thai) and 17 otherwise, 14 days
const rows = []; for (let d = 0; d < 14; d++) for (let h = 0; h < 24; h++) rows.push({ id: 'a4t:1t', tV: t0 + (d * 24 + h) * H, f: 20, o: h >= 19 && h <= 22 ? 30 : 17 });
test('the shape raises the evening and lowers the rest, with the day mean kept', () => {
  const fit = fitShape(rows), ev = shapeAt(fit, 'a4t:1t', t0 + 20 * H), noon = shapeAt(fit, 'a4t:1t', t0 + 13 * H);
  assert.ok(ev > 0.05 && noon < 0, `evening ${ev}, noon ${noon}`);
  assert.ok(Math.abs(fit.G.reduce((a, v) => a + v, 0)) < 1e-3);
  assert.ok(applyShape(fit, 'a4t:1t', t0 + 20 * H, 20) > 20 && applyShape(fit, 'a4t:1t', t0 + 13 * H, 20) < 20); });
test('a station without rows takes the shape of all stations; no fit changes nothing', () => {
  const fit = fitShape(rows); assert.equal(shapeAt(fit, 'a4t:9t', t0 + 20 * H), DIURNAL.scale * fit.G[20]);
  assert.equal(applyShape(null, 'a4t:1t', t0, 25), 25); assert.equal(applyShape(fit, 'a4t:1t', t0, null), null); });
