// Unit tests of the multi-model ensemble (test) and its fit: node --test scripts/ensemble.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENS, lsq, fitStack, stackValue, pickSet, ensValue, lodoStack, isIdentity, buildEnsemble, ensCheck, ENSFC_HEAD, scorePairs,
  runMs, sigmoid, logitFit, pExceed, exceedValue, fitExceed, probScore, lodoExceed, exceedCheck } from './ensemble.mjs';
import { persistW } from './climblend.mjs';
import { climTables, fitAll, rebuild, camsPub } from './fit_ensemble.mjs';

const H = 3600e3, ln1 = v => Math.log(v + 1);

test('the configured weights are CAMS only or came from the fit (every set has b and a weight per member)', () => {
  for (const b of ENS.blend) { assert.ok(b.from <= b.to); for (const [k, w] of Object.entries(b.sets)) { assert.ok('b' in w); for (const m of k.split('+')) assert.ok(m in w, `${k}: ${m}`); } }
  assert.equal(ENS.blend[0].from, 1); assert.equal(ENS.blend.at(-1).to, ENS.maxLead);
  for (let i = 1; i < ENS.blend.length; i++) assert.equal(ENS.blend[i].from, ENS.blend[i - 1].to + 1);   // no gaps or overlaps
});
test('least squares recovers known coefficients', () => {
  const X = [], y = []; for (let i = 0; i < 200; i++) { const a = Math.sin(i), b = Math.cos(i * 1.7); X.push([1, a, b]); y.push(0.3 + 0.7 * a + 0.2 * b); }
  const w = lsq(X, y, 0); [0.3, 0.7, 0.2].forEach((v, i) => assert.ok(Math.abs(w[i] - v) < 1e-9));
});
test('stacking: identity weights give CAMS back; the fit of a member that carries signal gives it weight', () => {
  assert.equal(stackValue({ b: 0, cams: 1 }, { cams: 42.3, silam: 80 }), 42.3);
  const rows = []; for (let i = 0; i < 500; i++) { const t = 5 + (i % 50) * 2, c = t * 0.6, s = t * 1.1; rows.push({ cams: c, silam: s, O: t }); }
  const w = fitStack(rows, ['cams', 'silam']); assert.ok(w.silam > w.cams, JSON.stringify(w));
  const e = stackValue(w, { cams: 30, silam: 55 }); assert.ok(Math.abs(e - 50) < 3, String(e));
});
test('member sets: the largest fitted set of the members present; without CAMS nothing; no set: CAMS', () => {
  const band = { from: 1, to: 6, sets: { 'cams+silam': { b: 0, cams: 0.5, silam: 0.5 }, 'cams+silam+geos': { b: 0, cams: 0.4, silam: 0.3, geos: 0.3 } } };
  assert.equal(pickSet(band, ['cams', 'silam', 'geos'])[0], 'cams+silam+geos');
  assert.equal(pickSet(band, ['cams', 'silam'])[0], 'cams+silam');
  assert.equal(pickSet(band, ['cams', 'geos']), null);
  assert.equal(pickSet(band, ['silam', 'geos']), null);
  const blend = [band, { from: 7, to: 96, sets: {} }];
  assert.deepEqual(ensValue(3, { cams: 20 }, blend), [20, 'cams']);
  assert.deepEqual(ensValue(3, { silam: 20, geos: 30 }, blend), null);
  assert.deepEqual(ensValue(30, { cams: 20, silam: 80 }, blend), [20, 'cams']);
  const [v, k] = ensValue(3, { cams: 20, silam: 80 }, blend); assert.equal(k, 'cams+silam'); assert.ok(Math.abs(v - (Math.sqrt(21 * 81) - 1)) < 0.06);
});
test('leave-one-day-out: a member that helps on every day passes; one that does not, or too few days, fails', () => {
  const mk = (good, nd = 10) => { const rows = []; for (let d = 0; d < nd; d++) for (let i = 0; i < 400; i++) { const O = 5 + ((i * 7 + d * 13) % 90);
    rows.push({ day: `2026-11-${10 + d}`, O, cams: O * (0.6 + ((i * 3) % 5) / 5), silam: good ? O * (0.95 + ((i * 11) % 3) / 30) : 5 + ((i * 17) % 90) }); } return rows; };
  const g = lodoStack(mk(true), ['cams', 'silam']); assert.ok(g.enough); assert.ok(g.pass); assert.ok(g.oos.rmse < g.base.rmse && g.oos.hit >= g.base.hit && g.oos.fa <= g.base.fa);
  assert.equal(lodoStack(mk(false), ['cams', 'silam']).pass, false);
  const few = lodoStack(mk(true, 3), ['cams', 'silam']); assert.equal(few.enough, false); assert.equal(few.pass, false);
  const r = fitAll(mk(true).map(x => ({ ...x, L: 3 })), [{ from: 1, to: 6, sets: {} }]);
  assert.deepEqual(Object.keys(r.blend[0].sets), ['cams+silam']);   // only the set with rows; cams+geos has none
});
test('the climatology-blend tables are read from update.mjs as configured', () => {
  const t = climTables(fs.readFileSync(new URL('./update.mjs', import.meta.url), 'utf8'));
  for (const m of ['cams', 'silam', 'geos']) { assert.ok(Array.isArray(t[m]) && t[m].length > 1, m); for (const p of t[m]) assert.equal(p.length, 2); }
});
const doc = (name, gen, vals, extra = {}) => { const t0 = Math.floor(gen / H) * H, hours = Array.from({ length: 125 }, (_, j) => t0 + (j - 24) * H);
  return { generated: gen, hours, model: { name, run: t0 - 6 * H }, stations: [
    { id: 1, monitor: true, avg24: false, corr: hours.map(() => vals), corrA: hours.map(() => vals), fc24: hours.map(() => vals), fc24A: hours.map(() => vals) },
    { id: 2, monitor: false, corr: hours.map(() => vals) }, { id: 3, monitor: true, avg24: true, corr: hours.map(() => vals) }], ...extra }; };
test('buildEnsemble: CAMS-only weights leave the page file as CAMS; fitted weights change only the monitors to 96 h; log rows', () => {
  const g = Date.UTC(2026, 11, 8, 6, 30), cams = doc('CAMS', g, 20, { camsIssued: g - 3 * H }), sil = doc('SILAM', g, 60);
  const id = buildEnsemble(cams, { silam: sil }, ENS.blend.map(b => ({ ...b, sets: {} })));
  assert.equal(id.nSt, 0); assert.deepEqual(id.stations, cams.stations); assert.ok(id.rows.length > 0);
  const r0 = id.rows[0]; assert.equal(r0[3], 1); assert.equal(r0[4], 20); assert.equal(r0[5], 4); assert.equal(r0[6], 60); assert.equal(r0[7], 7); assert.equal(r0[8], ''); assert.equal(r0[10], 20); assert.equal(r0[11], 'cams');
  assert.equal(id.rows[0].length, ENSFC_HEAD.split(',').length);
  const blend = ENS.blend.map(b => ({ ...b, sets: { 'cams+silam': { b: 0, cams: 0.5, silam: 0.5 } } }));
  const e = buildEnsemble(cams, { silam: sil }, blend), s = e.stations[0], jNow = 24, ev = Math.round((Math.sqrt(21 * 61) - 1) * 10) / 10;
  assert.equal(e.nSt, 1); assert.equal(s.corrA[jNow], 20); assert.equal(s.corrA[jNow + 1], ev); assert.equal(s.corr[jNow + 96], ev); assert.equal(s.corrA[jNow + 97], 20);
  assert.ok(Math.abs(s.fc24A[jNow + 24] - (20 + (1 - persistW(24)) * (ev - 20))) < 0.1);   // the 24-h mean follows the hourly change by its forecast share
  assert.equal(e.stations[1], cams.stations[1]); assert.equal(e.stations[2], cams.stations[2]);   // low-cost sensor and 24-h station: CAMS
  assert.equal(cams.stations[0].corrA[jNow + 1], 20);   // the CAMS file itself is not changed
});
test('ensCheck: the ensemble against CAMS published over the logs; equal to CAMS never passes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ens-')), dayEnd = Date.parse('2026-12-08T00:00:00+07:00'), lines = [], obs = new Map();
  for (let h = 0; h < 24 * 10; h++) for (let s = 0; s < 12; s++) { const tv = dayEnd - 24 * 10 * H + h * H, O = 10 + ((h * 5 + s * 7) % 60), iso = new Date(tv).toISOString().slice(0, 13);
    obs.set(`st${s}|${iso}`, O); lines.push([iso + ':00Z', iso + ':00Z', `st${s}`, 3, O + 8, 3, O, 3, '', '', O + 1, 'cams+silam', '', '', 1].join(',')); }
  fs.mkdirSync(path.join(dir, '2026-12')); fs.writeFileSync(path.join(dir, '2026-12', 'ensfc-20261205T00.csv'), ENSFC_HEAD + '\n' + lines.join('\n') + '\n');
  const k = await ensCheck(dir, dayEnd, obs); assert.ok(k.decided); assert.ok(k.ok); assert.ok(k.rmseE < k.rmseC); assert.equal(k.bands[0].n, k.n);
  fs.writeFileSync(path.join(dir, '2026-12', 'ensfc-20261205T00.csv'), ENSFC_HEAD + '\n' + lines.map(l => { const v = l.split(','); v[10] = v[4]; v[11] = 'cams'; return v.join(','); }).join('\n') + '\n');
  const k2 = await ensCheck(dir, dayEnd, obs); assert.equal(k2.nDiff, 0); assert.equal(k2.ok, false);
  // a file of the step before 19 Dec 2026 (no cams_ll column: CAMS before ll) is never mixed in
  const oldHead = ENSFC_HEAD.split(',').slice(0, -1).join(',');
  fs.writeFileSync(path.join(dir, '2026-12', 'ensfc-20261205T00.csv'), oldHead + '\n' + lines.map(l => l.split(',').slice(0, -1).join(',')).join('\n') + '\n');
  assert.equal((await ensCheck(dir, dayEnd, obs)).n, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('ensfc: cams_ll says whether the CAMS series of the run carries ll (longlead.mjs of the same latest.json)', () => {
  const g = Date.UTC(2026, 11, 8, 6, 30), i = ENSFC_HEAD.split(',').indexOf('cams_ll'), sets = ENS.blend.map(b => ({ ...b, sets: {} }));
  assert.equal(buildEnsemble(doc('CAMS', g, 20, { longlead: { generated: g, published: true } }), {}, sets).rows[0][i], 1);
  assert.equal(buildEnsemble(doc('CAMS', g, 20, { longlead: { generated: g, published: false } }), {}, sets).rows[0][i], 0);
  assert.equal(buildEnsemble(doc('CAMS', g, 20, { longlead: { generated: g - H, published: true } }), {}, sets).rows[0][i], 0);   // stale
});
test('fit_ensemble --from-logs: CAMS at 25–83 h is rebuilt with ll (llfc, blended by pubW), as published', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensfit-')), m = path.join(dir, '2026-12'), iss = '2026-12-10T00Z', v = h => `2026-12-${String(10 + Math.floor(h / 24)).padStart(2, '0')}T${String(h % 24).padStart(2, '0')}Z`;
  fs.mkdirSync(m);
  fs.writeFileSync(path.join(m, 'climfc-20261210T00.csv'), 'issued_utc,valid_utc,station_id,lead_h,forecast,clim_mean\n' + [24, 36, 48, 96].map(L => [iss, v(L), 's1', L, 10, ''].join(',')).join('\n') + '\n');
  fs.writeFileSync(path.join(m, 'llfc-20261210T00.csv'), 'issued_utc,valid_utc,station_id,lead_h,forecast,ll,ll0\n' + [iss, v(36), 's1', 36, 10, 30, 25].join(',') + '\n' + [iss, v(24), 's1', 24, 10, 99, 99].join(',') + '\n');
  const r = await rebuild(dir, {}), at = L => r.get(`${iss}|${v(L)}|s1`)?.cams;
  assert.equal(at(24), 10); assert.equal(at(36), 30); assert.equal(at(48), undefined); assert.equal(at(96), 10);   // 48 h: no llfc row, left out
  assert.equal(camsPub(10, 30, 40), 25); assert.equal(camsPub(10, 78, 40), 25); assert.equal(camsPub(10, 84, 40), 10);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('scores: high is above 37.5, not at it', () => {
  const s = scorePairs([[37.5, 37.5], [37.6, 37.6], [40, 20]]); assert.equal(s.high, 1); assert.equal(s.hit, 1); assert.equal(s.fc, 2);
  assert.equal(isIdentity([{ from: 1, to: 2, sets: {} }]), true); assert.ok(ln1(0) === 0);
});

// ---- chance above 37.5 (logistic)
const rng = (seed => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)(7);
const synth = (nd = 10, per = 800) => { const rows = []; for (let d = 0; d < nd; d++) for (let i = 0; i < per; i++) {
  const lc = Math.log(10 + 30 * rng() + 1), c = Math.exp(lc + 1.2 * (rng() - 0.4)) - 1, p = sigmoid(-12 + 2.5 * Math.log(c + 1) + 0.8 * lc);
  rows.push({ day: `2026-11-${10 + d}`, cams: c, lc, O: rng() < p ? 50 : 20, ptrue: p }); } return rows; };
test('logistic fit recovers known coefficients; the probability is a sigmoid of the inputs', () => {
  const rows = synth(10, 3000), w = fitExceed(rows, ['cams']);
  assert.ok(Math.abs(w.cams - 2.5) < 0.4 && Math.abs(w.clim - 0.8) < 0.6 && Math.abs(w.a + 12) < 2, JSON.stringify(w));
  const X = [[1, 0], [1, 1], [1, 2], [1, 3]], c = logitFit(X.concat(X, X), [0, 0, 1, 1, 0, 1, 0, 1, 0, 0, 1, 1]); assert.ok(c[1] > 0);
  assert.equal(pExceed({ a: 0, cams: 0, clim: 0 }, { cams: 5 }, 1), 0.5);
  assert.equal(pExceed({ a: 0, cams: 1, clim: 0 }, { cams: 5 }, NaN), null);   // no climatology: no probability
  assert.ok(Math.abs(pExceed({ a: -1, cams: 2, clim: 0.5 }, { cams: 9 }, Math.log(4)) - sigmoid(-1 + 2 * Math.log(10) + 0.5 * Math.log(4))) < 1e-12);
});
test('no fitted coefficients for a band: no probability (null), never a made-up one', () => {
  const ex = [{ from: 1, to: 6, sets: { cams: { a: -10, cams: 2, clim: 1 } } }, { from: 7, to: 96, sets: {} }];
  assert.equal(exceedValue(10, { cams: 50 }, Math.log(21), ex), null);
  assert.equal(exceedValue(3, { silam: 50 }, Math.log(21), ex), null);
  const [p, k] = exceedValue(3, { cams: 50, silam: 10 }, Math.log(21), ex); assert.equal(k, 'cams'); assert.ok(p > 0 && p < 1);
});
test('reliability: a calibrated forecast passes; one far off in a bin is "not reliable"; Brier against the base rate', () => {
  const rows = synth(10, 2000), good = probScore(rows.map(r => [r.ptrue, r.O > 37.5 ? 1 : 0]));
  assert.ok(good.reliable); assert.ok(good.brier < good.baseBrier);
  const bad = probScore(rows.map(r => [Math.min(1, r.ptrue * 2.5 + 0.3), r.O > 37.5 ? 1 : 0]));
  assert.equal(bad.reliable, false); assert.ok(bad.bins.some(b => !b.ok));
  const v = lodoExceed(rows, ['cams']); assert.ok(v.enough); assert.ok(v.pass, JSON.stringify(v.oos));
  const few = lodoExceed(synth(3, 2000), ['cams']); assert.equal(few.enough, false); assert.equal(few.pass, false); assert.equal(few.w, null);
  const k = exceedCheck(rows.map(r => ({ ...r, p: r.ptrue }))); assert.ok(k.decided); assert.ok(k.ok);
  assert.equal(exceedCheck(rows.map(r => ({ ...r, p: null }))).n, 0);
});
test('buildEnsemble: the chance above 37.5 per monitor-hour (percent) where the band has coefficients, logged as p_exceed', () => {
  const g = Date.UTC(2026, 11, 8, 6, 30), cams = doc('CAMS', g, 40, { camsIssued: g }), ex = [{ from: 1, to: 6, sets: { cams: { a: -10, cams: 2, clim: 1 } } }, { from: 7, to: 96, sets: {} }];
  const e = buildEnsemble(cams, {}, ENS.blend.map(b => ({ ...b, sets: {} })), ENS.logLeads, () => Math.log(21), ex), s = e.stations[0], p = sigmoid(-10 + 2 * Math.log(41) + Math.log(21));
  assert.equal(s.pEx[25], Math.round(p * 100)); assert.ok(s.pEx[30] != null); assert.equal(s.pEx[24], null); assert.equal(s.pEx[31], null); assert.equal(s.corrA, cams.stations[0].corrA);
  const head = ENSFC_HEAD.split(','), r = e.rows[0]; assert.equal(r[head.indexOf('p_exceed')], +p.toFixed(3)); assert.equal(r[head.indexOf('clim_mean')], 20);
  assert.equal(e.rows.find(x => x[3] === 7)[head.indexOf('p_exceed')], '');
});
test('run times: ms or the date names of the SILAM / GEOS-FP runs', () => {
  assert.equal(runMs(5), 5); assert.equal(runMs('20261208'), Date.UTC(2026, 11, 8)); assert.equal(runMs('2026120812'), Date.UTC(2026, 11, 8, 12)); assert.equal(runMs(undefined), null);
});
