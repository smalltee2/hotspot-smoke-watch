// Unit tests of the long-lead shadow correction: node --test scripts/longlead.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { features, trainLL, predictLL, NAMES, NAMES0, LL } from './longlead.mjs';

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
