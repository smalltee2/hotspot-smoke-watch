import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs/promises'; import os from 'node:os'; import path from 'node:path';
import { fitShape, shapeAt, applyShape, diurnalCheck, DIURNAL } from './diurnal.mjs';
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
test('the check gives each issue the fit its run had: issues of 00–03 h Thai time still use the refit of the day before', async () => {
  // the station measures 17 against a forecast of 20 on every hour, except 40 at 20 h Thai on the last evening before the checked
  // day's Thai midnight D. The refit that sees that evening is made at 04:00 on the checked day; an issue at 01:00 cannot have it.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diur-')), D = Date.parse('2026-11-30T00:00:00+07:00'), obs = new Map(), par = { ...DIURNAL, checkDays: 1, winDays: 2, k: 0.01 };
  const iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z', files = new Map();
  for (let t = D - 4 * 24 * H; t < D + 3 * 24 * H; t += H) obs.set(`a4t:1t|${t}`, t === D - 4 * H ? 40 : 17);
  for (let tI = D - 4 * 24 * H; tI < D + 24 * H; tI += H) { const f = `fcst-${iso(tI).slice(0, 13).replace(/-/g, '')}.csv`;
    files.set(f, 'issued_utc,valid_utc,station_id,lead_h,obs_basis,correctedML,correctedPreDS\n' + [1, 24].map(L => `${iso(tI)},${iso(tI + L * H)},a4t:1t,${L},h,20,20`).join('\n') + '\n'); }
  await fs.mkdir(path.join(dir, '2026-11')); for (const [f, txt] of files) await fs.writeFile(path.join(dir, '2026-11', f), txt);
  const { loadRows, fitAt } = await import('./diurnal.mjs'), rows = await loadRows(dir, D - 4 * 24 * H, D + 24 * H, obs, par);
  const early = rows.find(r => r.tI === D + 1 * H && r.L === 24), late = rows.find(r => r.tI === D + 5 * H && r.L === 24);   // both valid in the small hours of the next day
  const fitOld = fitAt(rows, D - 24 * H, par), fitNew = fitAt(rows, D, par);
  assert.notEqual(applyShape(fitOld, 'a4t:1t', early.tV, 20, par), applyShape(fitNew, 'a4t:1t', early.tV, 20, par));
  const k = await diurnalCheck(dir, D + 24 * H, obs, par), want = rows.filter(r => r.tI >= D).reduce((a, r) => a + (applyShape(r.tI < D + 4 * H ? fitOld : fitNew, r.id, r.tV, r.f, par) - r.o) ** 2, 0);
  assert.equal(k.n, rows.filter(r => r.tI >= D).length); assert.ok(late && Math.abs(k.rmse2 - Math.sqrt(want / k.n)) < 2e-3, `${k.rmse2} vs ${Math.sqrt(want / k.n)}`);
  await fs.rm(dir, { recursive: true, force: true }); });
