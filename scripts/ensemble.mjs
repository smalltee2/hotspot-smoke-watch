// Multi-model PM2.5 ensemble, TEST (owner, 8 Dec 2026; developer page only, never on the public page).
// One step on top of the three model chains, not a copy of any of them: the members are the station series each chain PUBLISHES
// for the hourly reference monitors, all made by the same update.mjs (CAMS as published: after its climatology blend and, at 25-83 h,
// after the long-lead correction ll where ll is published (owner, 19 Dec 2026: this step runs after scripts/longlead.mjs; where ll's
// daily check fails the published series is the one before ll); data/latest.json; SILAM:
// data/silam/latest.json; GEOS-FP: data/geos/latest.json; corrM, else corrA, else corr, as the page and longrange.mjs read them).
// They are stacked in log space,
//   ln(E+1) = b + Σ wᵢ ln(memberᵢ+1)
// with b and w by lead band and by member set, fitted by scripts/fit_ensemble.mjs (least squares on the hourly reference
// monitors, leave-one-day-out) and pasted into ENS.blend below unchanged. A band keeps non-CAMS weights only where the fit's
// left-out days had a lower RMSE AND at least as many hours above 37.5 µg/m³ caught AND no larger false-alarm share than the
// CAMS published forecast; every other band is CAMS only (b = 0, w_CAMS = 1): the ensemble then equals CAMS there.
// Where a member is missing at an hour (GEOS-FP is one 00 UTC run a day; a chain that failed this hour has no `silam` / `geos`
// entry in latest.json) the weights of the largest fitted set of the members present are used; without CAMS nothing is made.
// Horizon 1–96 h (CFG.camsPubDays, the CAMS public horizon). Low-cost sensors and 24-h-mean stations keep the CAMS series.
// The map stays CAMS's: each model's map correction is applied by the page to its own raw grid (rk-bias files per chain), so a
// per-cell blend of corrected fields would need the page's correction of every member; the station layer is the test.
// Writes   data/ens/latest.json        the CAMS page file with the monitors' series replaced by the ensemble (dataset "ens")
//          data/latest.json `ens`       tells the developer page the data set is there (absent when this step did not run)
//          data/history/YYYY-MM/ensfc-YYYYMMDDTHH.csv   in the runs that write the CAMS climfc log (the first run at :28 of
//                                        every 3rd UTC hour): each member's published value and its hours since its run, the ensemble;
//                                        `cams` is the CAMS series as published (with ll at 25-83 h where it is published) and
//                                        `cams_ll` says whether ll was published in that run (1) or not (0). Files without the
//                                        `cams_ll` column (written before 19 Dec 2026, when this step ran before ll) hold CAMS before
//                                        ll: rowsFromEnsfc skips them, so the daily check and the fit never mix the two series
//          data/state.json `ens`         the daily check (ensCheck): last 14 days of ensfc logs against the measurements
// Passing the check switches nothing on: any public use goes to the owner.
// Chance above 37.5 µg/m³ (TEST, owner 8 Dec 2026, same members and log): P = σ(a + Σ bᵢ ln(memberᵢ+1) + c ln(clim+1)), clim = the
// station climatology's mean for the valid month and hour (data/static/pm-clim.json), by lead band and member set (CAMS alone is a
// set here: it is a statement of uncertainty, not a different forecast). Coefficients only from scripts/fit_ensemble.mjs (ENS.exceed):
// a band without fitted coefficients (too few rows, days or high hours, or left-out days not better than the base rate or not
// reliable) gets no probability (null), never a made-up one. The backtest (17 days, 8 Dec 2026) showed it calibrated but ranking the
// hours no better than CAMS alone (AUC 0.868 vs 0.869 at 24 h): a way to show the uncertainty, not a better forecast. Logged as
// p_exceed in ensfc; the daily check (exceedCheck) gives its Brier score against the base rate and its reliability by bins.
// Run: node scripts/ensemble.mjs   (after the GEOS-FP chain and scripts/longlead.mjs; never fails the job)
import fs from 'node:fs/promises';
import path from 'node:path';
import { dropSpikesHourKeys } from './obsqc.mjs';
import { applySkip, skipLine } from './skiplist.mjs';
import { setClimatology, climFeatures } from './ml2.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const H = 3600e3, BKK = 7 * H;
export const MEMBERS = ['cams', 'silam', 'geos'];
const MNAME = { cams: 'CAMS', silam: 'SILAM', geos: 'GEOS-FP' };
const LOG_LEADS = [...Array.from({ length: 24 }, (_, i) => i + 1), ...Array.from({ length: 24 }, (_, i) => 27 + 3 * i)];   // 1–24 h, then every 3 h to 96
export const ENS = {
  thr: 37.5, maxLead: 96, logLeads: LOG_LEADS, maxSkewH: 2,   // maxSkewH: a member's page file must come from this hour's run (±2 h)
  checkDays: 14, minRows: 2000, minHigh: 50, minDays: 7,
  // lead bands (h, inclusive) and the fitted weights per member set: {"cams+silam": {"b": …, "cams": …, "silam": …}, …}.
  // Only from scripts/fit_ensemble.mjs, never set by hand. An empty `sets` = CAMS only.
  // fit_ensemble.mjs --from-logs, 8 Dec 2026 (375k station-hours, valid 3 Nov – 8 Dec 2026, rebuilt from the fcst/climfc logs; GEOS-FP
  // only 3–6 days): no band and set passed (CAMS+SILAM: fewer high hours caught at every band), so every band is CAMS only.
  blend: [{ from: 1, to: 6, sets: {} }, { from: 7, to: 24, sets: {} }, { from: 25, to: 48, sets: {} }, { from: 49, to: 72, sets: {} }, { from: 73, to: 96, sets: {} }],
  // chance above 37.5: per band, per member set {"a": …, "cams": …, "silam": …, "clim": …} (logistic, fit_ensemble.mjs only); empty = no probability
  // fit_ensemble.mjs --from-logs, 8 Dec 2026 (same rows as above): kept at 1–6 and 7–24 h (CAMS alone and CAMS+SILAM: left-out Brier
  // 0.043–0.072 vs base rate 0.061–0.093, every bin within tolerance); 25–72 h not reliable (0.6–0.8 bin: 47–51 % observed at 68 %),
  // 73–96 h not reliable (0.6–0.8: 23–26 % at 67 %, n 19–22); GEOS-FP sets too few days. No probability where a band is empty.
  exceed: [{"from":1,"to":6,"sets":{"cams":{"a":-20.8818,"cams":4.3495,"clim":1.3658},"cams+silam":{"a":-21.4444,"cams":4.4132,"silam":0.64,"clim":0.8485}}},{"from":7,"to":24,"sets":{"cams":{"a":-18.2355,"cams":3.6506,"clim":1.3204},"cams+silam":{"a":-18.2481,"cams":3.5721,"silam":0.4881,"clim":0.9568}}},{"from":25,"to":48,"sets":{}},{"from":49,"to":72,"sets":{}},{"from":73,"to":96,"sets":{}}],
  // reliability tolerance of the daily check and the fit: a bin of forecast probabilities (width 0.2) with at least relMinN rows (smaller bins say too little) is
  // "not reliable" when its observed share is further than relTol + 2 binomial standard errors from its mean forecast
  relTol: 0.1, relMinN: 10,
};

export const ln1 = v => Math.log(Math.max(0, v) + 1);
const r1 = v => Math.round(v * 10) / 10;
export const setKey = ms => MEMBERS.filter(m => ms.includes(m)).join('+');
export const bandOf = (L, blend = ENS.blend) => blend.find(b => L >= b.from && L <= b.to) || null;
export const isIdentity = (blend = ENS.blend) => blend.every(b => !Object.keys(b.sets || {}).length);

/** the weights to use for the members present (an array of names, CAMS among them): the band's set with the most members, all of
 *  them present (ties: MEMBERS order); null = CAMS only */
export function pickSet(band, present) {
  if (!band || !present.includes('cams')) return null;
  let best = null;
  for (const [k, w] of Object.entries(band.sets || {})) { const ms = k.split('+'); if (!ms.every(m => present.includes(m))) continue;
    if (!best || ms.length > best[0].split('+').length) best = [k, w]; }
  return best;
}
/** ensemble value from the weights {b, cams, silam, …} and the members' values {cams: …, …} */
export const stackValue = (w, vals) => { let y = w.b || 0; for (const m of MEMBERS) if (w[m]) y += w[m] * ln1(vals[m]); return Math.max(0, r1(Math.exp(y) - 1)); };
/** -> [value, set key] at lead L; CAMS's own value (set 'cams') where no fitted set applies; null without CAMS */
export function ensValue(L, vals, blend = ENS.blend) {
  if (vals.cams == null || !Number.isFinite(vals.cams)) return null;
  const present = MEMBERS.filter(m => vals[m] != null && Number.isFinite(vals[m])), p = pickSet(bandOf(L, blend), present);
  return p ? [stackValue(p[1], vals), p[0]] : [vals.cams, 'cams'];
}

/** solves A·w = the last column of A (k × k+1, changed in place); Gaussian elimination with pivoting */
function solve(A) { const k = A.length;
  for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]];
    for (let r = c + 1; r < k; r++) { const f = A[r][c] / A[c][c]; for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j]; } }
  const w = new Array(k).fill(0); for (let i = k - 1; i >= 0; i--) { let s = A[i][k]; for (let j = i + 1; j < k; j++) s -= A[i][j] * w[j]; w[i] = s / A[i][i]; }
  return w;
}
/** least squares with a small ridge (normal equations): X rows, y -> coefficients */
export function lsq(X, y, ridge = 1e-3) {
  const k = X[0].length, A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
  for (let r = 0; r < X.length; r++) { const x = X[r]; for (let i = 0; i < k; i++) { for (let j = 0; j < k; j++) A[i][j] += x[i] * x[j]; A[i][k] += x[i] * y[r]; } }
  for (let i = 0; i < k; i++) A[i][i] += ridge;
  return solve(A);
}
export const sigmoid = z => 1 / (1 + Math.exp(-z));
/** logistic regression by Newton's method with a small ridge: X rows, y in {0, 1} -> coefficients */
export function logitFit(X, y, iter = 30, ridge = 1e-3) {
  const k = X[0].length; let w = new Array(k).fill(0);
  for (let it = 0; it < iter; it++) { const A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
    for (let r = 0; r < X.length; r++) { const x = X[r]; let z = 0; for (let i = 0; i < k; i++) z += w[i] * x[i]; const p = sigmoid(z), q = p * (1 - p), g = p - y[r];
      for (let i = 0; i < k; i++) { for (let j = 0; j < k; j++) A[i][j] += q * x[i] * x[j]; A[i][k] += g * x[i]; } }
    for (let i = 0; i < k; i++) { A[i][i] += ridge; A[i][k] += ridge * w[i]; }
    const d = solve(A); let mx = 0; w = w.map((v, i) => { mx = Math.max(mx, Math.abs(d[i])); return v - d[i]; }); if (mx < 1e-8) break; }
  return w;
}
/** chance above thr from the coefficients {a, cams, …, clim}, the members' values and ln(clim+1); null without the climatology */
export const pExceed = (w, vals, lc) => { if (!Number.isFinite(lc)) return null; let z = (w.a || 0) + (w.clim || 0) * lc; for (const m of MEMBERS) if (w[m]) z += w[m] * ln1(vals[m]); return sigmoid(z); };
/** -> [probability, set key] at lead L, or null (no fitted coefficients for the band and the members present, no CAMS or no climatology) */
export function exceedValue(L, vals, lc, ex = ENS.exceed) {
  if (vals.cams == null || !Number.isFinite(vals.cams) || !Number.isFinite(lc)) return null;
  const present = MEMBERS.filter(m => vals[m] != null && Number.isFinite(vals[m])), p = pickSet(bandOf(L, ex), present);
  return p ? [pExceed(p[1], vals, lc), p[0]] : null;
}
/** logistic fit on rows [{cams, …, lc, O}] for the members ms -> {a, cams, …, clim} (4 decimals, as printed) */
export function fitExceed(rows, ms, thr = ENS.thr) {
  const c = logitFit(rows.map(r => [1, ...ms.map(m => ln1(r[m])), r.lc]), rows.map(r => (r.O > thr ? 1 : 0))), w = { a: +c[0].toFixed(4) };
  ms.forEach((m, i) => { w[m] = +c[i + 1].toFixed(4); }); w.clim = +c[ms.length + 1].toFixed(4); return w;
}
/** pairs [[p, y], …] -> Brier score, base-rate Brier (always forecasting the observed share), reliability by bins of 0.2 */
export function probScore(pairs, f = ENS) {
  const n = pairs.length, rate = pairs.reduce((s, [, y]) => s + y, 0) / Math.max(1, n);
  const brier = pairs.reduce((s, [p, y]) => s + (p - y) ** 2, 0) / Math.max(1, n), baseBrier = rate * (1 - rate);
  const bins = [0, 0.2, 0.4, 0.6, 0.8].map(lo => { const rs = pairs.filter(([p]) => p >= lo && (p < lo + 0.2 || (lo === 0.8 && p <= 1)));
    const m = rs.length ? rs.reduce((s, [p]) => s + p, 0) / rs.length : null, obs = rs.length ? rs.reduce((s, [, y]) => s + y, 0) / rs.length : null;
    const tol = m == null ? null : f.relTol + 2 * Math.sqrt(m * (1 - m) / rs.length), ok = rs.length < f.relMinN || Math.abs(obs - m) <= tol;
    return { lo, hi: +(lo + 0.2).toFixed(1), n: rs.length, p: m == null ? null : +m.toFixed(3), obs: obs == null ? null : +obs.toFixed(3), ok }; });
  return { n, rate: +rate.toFixed(4), brier: +brier.toFixed(4), baseBrier: +baseBrier.toFixed(4), reliable: bins.every(b => b.ok), bins };
}
/** rows of one band with the members ms and the climatology -> leave-one-day-out logistic fit; passes (coefficients kept) when
 *  there are enough rows, days and high hours and the left-out forecast beats the base rate (lower Brier) and is reliable */
export function lodoExceed(rows, ms, f = ENS) {
  rows = rows.filter(r => Number.isFinite(r.lc));
  const days = [...new Set(rows.map(r => r.day))].sort(), high = rows.filter(r => r.O > f.thr).length;
  const enough = days.length >= f.minDays && rows.length >= f.minRows && high >= f.minHigh;
  if (!enough) return { n: rows.length, days: days.length, high, enough, pass: false, w: null, oos: null };
  const out = [];
  for (const d of days) { const w = fitExceed(rows.filter(r => r.day !== d), ms, f.thr); for (const r of rows) if (r.day === d) out.push([pExceed(w, r, r.lc), r.O > f.thr ? 1 : 0]); }
  const oos = probScore(out, f);
  return { n: rows.length, days: days.length, high, enough, oos, pass: oos.brier < oos.baseBrier && oos.reliable, w: fitExceed(rows, ms, f.thr) };
}
/** stacking fit on rows [{cams, silam, …, O}, …] for the members ms -> weights {b, cams, …} (3 decimals, as printed) */
export function fitStack(rows, ms) {
  const c = lsq(rows.map(r => [1, ...ms.map(m => ln1(r[m]))]), rows.map(r => ln1(r.O))), w = { b: +c[0].toFixed(3) };
  ms.forEach((m, i) => { w[m] = +c[i + 1].toFixed(3); }); return w;
}
/** pairs [[forecast, measured], …] -> RMSE, high hours caught (both > thr), forecast high hours, measured high hours, false-alarm share */
export function scorePairs(pairs, thr = ENS.thr) { let se = 0, hit = 0, fc = 0, high = 0;
  for (const [F, O] of pairs) { se += (F - O) ** 2; const hi = O > thr; high += hi; if (F > thr) { fc++; hit += hi; } }
  return { n: pairs.length, rmse: Math.sqrt(se / Math.max(1, pairs.length)), hit, fc, high, fa: (fc - hit) / Math.max(1, fc) }; }
export const beats = (s, base) => s.rmse < base.rmse && s.hit >= base.hit && s.fa <= base.fa;

/** rows [{cams, silam, …, O, day}, …] of one band, all with the members ms -> leave-one-day-out: each day forecast with the
 *  weights fitted on the other days; passes when the pooled left-out forecast beats CAMS (published) on RMSE, high hours caught and
 *  false-alarm share, on at least minRows rows, minHigh measured high hours and minDays days. w = the weights on all rows. */
export function lodoStack(rows, ms, f = ENS) {
  const days = [...new Set(rows.map(r => r.day))].sort(), base = scorePairs(rows.map(r => [r.cams, r.O]), f.thr);
  const enough = days.length >= f.minDays && rows.length >= f.minRows && base.high >= f.minHigh;
  if (!enough) return { days: days.length, base, oos: base, enough, pass: false, w: null };
  const out = [];
  for (const d of days) { const w = fitStack(rows.filter(r => r.day !== d), ms); for (const r of rows) if (r.day === d) out.push([stackValue(w, r), r.O]); }
  const oos = scorePairs(out, f.thr);
  return { days: days.length, base, oos, enough, pass: beats(oos, base), w: fitStack(rows, ms) };
}

// ---------------------------------------------------------------- logs
export const parseCSV = txt => { const L = txt.trim().split('\n'); if (L.length < 2) return []; const h = L[0].split(',');
  return L.slice(1).map(l => { const v = l.split(','), o = {}; h.forEach((k, i) => o[k] = v[i]); return o; }); };
export async function logFiles(dir, re) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name))) if (re.test(f)) out.push(path.join(dir, e.name, f));
  return out.sort(); }
const stampDay = f => { const m = /-(\d{4})(\d{2})(\d{2})/.exec(path.basename(f)); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN; };
/** measured hourly PM2.5: Map "station_id|YYYY-MM-DDTHH" (UTC hour end) -> µg/m³, the Air4Thai archive first, then the run logs, without
 *  the instrument spikes the pipeline drops (as fit_clim_blend.mjs, accuracy.mjs, perf.mjs) */
export async function loadObs(dir, from = 0) {
  const obs = new Map(), keep = f => !(stampDay(f) < from - 2 * 864e5);
  for (const f of (await logFiles(dir, /^a4t-\d{8}\.csv$/)).filter(keep)) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { const v = +r.pm25;
    if (r.pm25 !== '' && r.pm25 != null && isFinite(v)) obs.set(`${r.station_id}|${r.hour_end_utc.slice(0, 13)}`, v); }
  for (const f of (await logFiles(dir, /^obs-\d{8}T\d{2}\.csv$/)).filter(keep)) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { const v = +r.obs_pm25, t = Date.parse(r.time_utc);
    if (r.obs_pm25 === '' || r.obs_pm25 == null || !isFinite(v) || !isFinite(t)) continue; const k = `${r.station_id}|${new Date(Math.round(t / H) * H).toISOString().slice(0, 13)}`; if (!obs.has(k)) obs.set(k, v); }
  dropSpikesHourKeys(obs);
  await applySkip(obs, dir);   // sensors judged faulty and the hours the run's checks decided against (scripts/skiplist.mjs, owner 21 Dec 2026)
  return obs;
}
export const ENSFC_HEAD = 'issued_utc,valid_utc,station_id,lead_h,cams,cams_run_h,silam,silam_run_h,geos,geos_run_h,ens,ens_set,clim_mean,p_exceed,cams_ll';
/** ensfc rows -> fit rows {cams, silam?, geos?, O, L, day}, measured value matched; the published members as logged. Rows without
 *  `cams_ll` (files of the step before 19 Dec 2026, CAMS before ll) are skipped: their CAMS is not the series published now */
export function rowsFromEnsfc(recs, obs) {
  const out = [];
  for (const r of recs) { if (r.cams_ll == null) continue; const O = obs.get(`${r.station_id}|${r.valid_utc.slice(0, 13)}`); if (O == null || r.cams === '' || r.cams == null) continue;
    const o = { O, L: +r.lead_h, day: new Date(Date.parse(r.valid_utc) + BKK).toISOString().slice(0, 10), cams: +r.cams, ens: r.ens === '' ? null : +r.ens,
      lc: r.clim_mean !== '' && r.clim_mean != null && isFinite(+r.clim_mean) ? Math.log(+r.clim_mean + 1) : NaN, p: r.p_exceed === '' || r.p_exceed == null ? null : +r.p_exceed };
    for (const m of ['silam', 'geos']) if (r[m] !== '' && r[m] != null && isFinite(+r[m])) o[m] = +r[m];
    out.push(o); }
  return out;
}

/** The daily check: the last `days` verified days of the ensfc logs (valid time in [dayEnd − days, dayEnd)), the ensemble against
 *  the CAMS published value on the same rows. ok = enough rows and high hours, the ensemble differs from CAMS somewhere, and it
 *  catches at least as many hours above 37.5 with no larger false-alarm share and no larger RMSE. Never switches anything on. */
export async function ensCheck(dir, dayEnd, obs, days = ENS.checkDays) {
  const from = dayEnd - days * 864e5, recs = [];
  for (const f of await logFiles(dir, /^ensfc-\d{8}T\d{2}\.csv$/)) { if (!(stampDay(f) >= from - 5 * 864e5 && stampDay(f) < dayEnd)) continue;
    for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { const t = Date.parse(r.valid_utc); if (t >= from && t < dayEnd && r.ens !== '') recs.push(r); } }
  const all = rowsFromEnsfc(recs, obs), rows = all.filter(r => r.ens != null);
  const sum = rs => { const a = scorePairs(rs.map(r => [r.cams, r.O])), b = scorePairs(rs.map(r => [r.ens, r.O])), nDiff = rs.filter(r => Math.abs(r.ens - r.cams) > 0.05).length;
    const decided = rs.length >= ENS.minRows && a.high >= ENS.minHigh;
    return { n: rs.length, high: a.high, nDiff, hitC: a.hit, hitE: b.hit, faC: +a.fa.toFixed(3), faE: +b.fa.toFixed(3), rmseC: +a.rmse.toFixed(2), rmseE: +b.rmse.toFixed(2), decided,
      ok: decided && nDiff > 0 && b.hit >= a.hit && b.fa <= a.fa && b.rmse <= a.rmse }; };
  return { days, dayEnd, ...sum(rows), bands: ENS.blend.map(b => ({ from: b.from, to: b.to, ...sum(rows.filter(r => r.L >= b.from && r.L <= b.to)) })), exceed: exceedCheck(all) };
}
/** the daily check of the chance above 37.5 on the same rows: Brier score against the base rate, reliability by bins (ENS.relTol) */
export function exceedCheck(rows, f = ENS) {
  const rs = rows.filter(r => r.p != null && Number.isFinite(r.p)), s = probScore(rs.map(r => [r.p, r.O > f.thr ? 1 : 0]), f), high = rs.filter(r => r.O > f.thr).length;
  const decided = rs.length >= f.minRows && high >= f.minHigh;
  return { ...s, high, decided, ok: decided && s.brier < s.baseBrier && s.reliable };
}
export function exceedText(k) {
  if (!k) return 'no check yet';
  if (!k.n) return 'no probabilities in the ensfc logs of these days yet';
  return `${k.n} station-hours, ${k.high} above ${ENS.thr}: Brier ${k.brier} vs base rate ${k.baseBrier}; reliability ` + k.bins.filter(b => b.n).map(b => `${b.lo}–${b.hi}: ${Math.round(b.obs * 100)} % observed at ${Math.round(b.p * 100)} % (n ${b.n})${b.ok ? '' : ' NOT RELIABLE'}`).join(', ') +
    ' -> ' + (!k.decided ? 'too few rows or high hours to judge' : k.ok ? 'reliable and better than the base rate' : !k.reliable ? 'not reliable' : 'no better than the base rate');
}
export function checkText(k) {
  if (!k) return 'no check yet';
  const pc = x => Math.round(x * 100) + ' %';
  return `${k.days} d, ${k.n} station-hours at hourly reference monitors, ${k.high} above ${ENS.thr}, ${k.nDiff} differing from CAMS: caught ${k.hitE} ensemble vs ${k.hitC} CAMS, false alarms ${pc(k.faE)} vs ${pc(k.faC)}, RMSE ${k.rmseE} vs ${k.rmseC} -> ` +
    (!k.decided ? 'too few rows or high hours to judge' : !k.nDiff ? 'the ensemble equals CAMS (weights CAMS only)' : k.ok ? 'passes (nothing is switched on: any public use goes to the owner)' : 'does not pass');
}

// ---------------------------------------------------------------- the step
const best = s => s.corrM || s.corrA || s.corr || null;
/** a run time as written in the page files: ms, or "YYYYMMDD" / "YYYYMMDDHH" (UTC; SILAM and GEOS-FP name their runs by date) */
export const runMs = r => { if (typeof r === 'number' && Number.isFinite(r)) return r; const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?$/.exec(String(r ?? ''));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0)) : null; };
const series = s => { const k = s.corrM ? 'M' : s.corrA ? 'A' : ''; return { corr: s['corr' + k], fc24: s['fc24' + k] }; };
/** The ensemble of the page files: cams = data/latest.json, others = {silam: doc, geos: doc} (absent = missing member).
 *  -> { stations (the CAMS stations, the monitors' series replaced), rows (ensfc log rows), nSt, nH, sets (count by set) } */
export function buildEnsemble(cams, others, blend = ENS.blend, leads = ENS.logLeads, clim = () => NaN, exceed = ENS.exceed) {
  const hours = cams.hours, t0 = Math.floor(cams.generated / H) * H, jNow = hours.findIndex(t => t >= t0), iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  const runOf = { cams: runMs(cams.camsIssued) ?? cams.generated }, mem = {};
  const llPub = cams.longlead?.generated === cams.generated && cams.longlead.published ? 1 : 0;   // ll in this CAMS series (scripts/longlead.mjs ran before)
  for (const [m, d] of Object.entries(others)) { if (!d) continue; runOf[m] = runMs(d.model?.run) ?? d.generated;
    const byId = new Map(); for (const s of d.stations || []) { const v = best(s); if (v) byId.set(String(s.id), new Map(d.hours.map((t, j) => [t, v[j]]))); } mem[m] = byId; }
  const logL = new Set(leads), rows = [], sets = {}; let nSt = 0, nH = 0, nPS = 0;
  const stations = cams.stations.map(o => {
    if (!o.monitor || o.avg24 || jNow < 0) return o; const { corr, fc24 } = series(o); if (!corr) return o;
    const id = String(o.id), out = corr.slice(), d = new Array(corr.length).fill(0), pEx = new Array(corr.length).fill(null); let n = 0, nP = 0;
    for (let j = jNow + 1; j < hours.length; j++) { const L = Math.round((hours[j] - hours[jNow]) / H); if (L > ENS.maxLead) break;
      const vals = { cams: corr[j] }; for (const m of Object.keys(mem)) { const v = mem[m].get(id)?.get(hours[j]); if (v != null) vals[m] = v; }
      const e = ensValue(L, vals, blend); if (!e) continue; sets[e[1]] = (sets[e[1]] || 0) + 1;
      if (e[0] !== corr[j]) { d[j] = e[0] - corr[j]; out[j] = e[0]; n++; }
      const lc = clim(id, hours[j]), p = exceedValue(L, vals, lc, exceed); if (p) { pEx[j] = Math.round(p[0] * 100); nP++; }
      if (logL.has(L)) rows.push([iso(t0), iso(hours[j]), id, L, ...MEMBERS.flatMap(m => vals[m] == null ? ['', ''] : [vals[m], Math.round((hours[j] - runOf[m]) / H)]), e[0], e[1],
        Number.isFinite(lc) ? r1(Math.exp(lc) - 1) : '', p ? +p[0].toFixed(3) : '', llPub]); }
    if (nP) nPS++;
    if (!n) return nP ? { ...o, pEx } : o;
    nSt++; nH += n;
    let f24 = fc24; if (fc24) { f24 = fc24.slice(); for (let j = jNow + 1; j < fc24.length; j++) { if (fc24[j] == null) continue; let s = 0; for (let q = Math.max(0, j - 23); q <= j; q++) s += d[q];
      if (s) f24[j] = Math.max(0, r1(fc24[j] + s / 24)); } }
    // every corrected series the page may show gets the ensemble (the assimilation switch of the developer page shows corr)
    const r = { ...o, corr: out, ...(fc24 ? { fc24: f24 } : {}), ...(nP ? { pEx } : {}) }; if (o.corrA) { r.corrA = out; if (fc24) r.fc24A = f24; } if (o.corrM) { r.corrM = out; if (fc24) r.fc24M = f24; }
    return r; });
  return { stations, rows, nSt, nH, nP: nPS, sets, runOf, llPub };
}

const readJSON = async p => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; } };
const writeJSON = async (p, o) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p + '.tmp', JSON.stringify(o)); await fs.rename(p + '.tmp', p); };
const say = (m, kind = 'notice') => { console.log('ensemble (test): ' + m); if (process.env.GITHUB_ACTIONS) console.log(`::${kind} title=Ensemble (test)::${m}`); };

async function main() {
  const t0_ = Date.now(), DATA = process.env.HSW_DATA || path.join(ROOT, 'data'), HIST = path.join(DATA, 'history');
  const cams = await readJSON(path.join(DATA, 'latest.json'));
  if (!cams?.hours?.length || !cams.stations) return say('no data/latest.json from the CAMS run: skipped', 'warning');
  const others = {};
  for (const m of ['silam', 'geos']) { const e = cams[m]; if (!e?.file) continue; const d = await readJSON(path.join(ROOT, e.file).replace(path.join(ROOT, 'data'), DATA));
    if (d?.model?.name === MNAME[m] && Math.abs(d.generated - cams.generated) <= ENS.maxSkewH * H) others[m] = d; }
  const nClim = setClimatology(await readJSON(path.join(ROOT, 'data', 'static', 'pm-clim.json')));
  const r = buildEnsemble(cams, others, ENS.blend, ENS.logLeads, (id, t) => climFeatures(id, t)[0]);
  const state = (await readJSON(path.join(DATA, 'state.json'))) || null;
  // the daily check, once per Thai day, on the days verified so far
  const now = cams.generated, today = new Date(now + BKK).toISOString().slice(0, 10), dayEnd = Date.parse(today + 'T00:00:00+07:00');
  let check = state?.ens?.check || null;
  if (state && state.ens?.checkDay !== today) try {
    const obs = await loadObs(HIST, dayEnd - (ENS.checkDays + 1) * 864e5);
    console.log(`ensemble (test): ${skipLine(obs.skip)}`);
    check = await ensCheck(HIST, dayEnd, obs); say(`daily check: ${checkText(check)}`); say(`chance above ${ENS.thr}, daily check: ${exceedText(check.exceed)}`);
    // the CAMS run's state may have been rewritten meanwhile: read it again, add only this key
    const cur = (await readJSON(path.join(DATA, 'state.json'))) || state; cur.ens = { checkDay: today, check }; await writeJSON(path.join(DATA, 'state.json'), cur);
  } catch (e) { say(`daily check failed: ${e.message}`, 'warning'); }
  const info = { members: ['cams', ...Object.keys(others)], camsLL: !!r.llPub, runs: r.runOf, identity: isIdentity(), blend: ENS.blend, check, sets: r.sets, nStations: r.nSt, nHours: r.nH,
    exceed: { thr: ENS.thr, fitted: !isIdentity(ENS.exceed), coef: ENS.exceed, nStations: r.nP } };
  const doc = { ...cams, stations: r.stations, model: { name: 'Ensemble', test: true, members: info.members } }; delete doc.runlog;
  for (const m of ['silam', 'geos', 'cams5']) delete doc[m];
  doc.ens = info;   // members, weights, checks: shown on the developer page (ensNoteText in index.html)
  await writeJSON(path.join(DATA, 'ens', 'latest.json'), doc);
  const lat = (await readJSON(path.join(DATA, 'latest.json'))) || cams;
  lat.ens = { file: 'data/ens/latest.json', generated: cams.generated, t1: cams.hours.at(-1), members: info.members, identity: info.identity, ok: !!check?.ok };
  await writeJSON(path.join(DATA, 'latest.json'), lat);
  // the log, in the runs that wrote the CAMS climfc log of this hour (the first run at :28 of every 3rd UTC hour), once
  const iso = new Date(now).toISOString(), stamp = iso.slice(0, 13).replace(/[-:]/g, ''), dir = path.join(HIST, iso.slice(0, 7));
  const logNow = await fs.access(path.join(dir, `climfc-${stamp}.csv`)).then(() => true, () => false), f = path.join(dir, `ensfc-${stamp}.csv`);
  const wrote = logNow && r.rows.length > 0 && await fs.access(f).then(() => false, () => true);
  if (wrote) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(f, ENSFC_HEAD + '\n' + r.rows.map(x => x.join(',')).join('\n') + '\n'); }
  console.log(`ensemble (test): members ${info.members.join(', ')} (CAMS as published, ${r.llPub ? 'with' : 'without'} the long-lead correction ll at 25–83 h); ${r.nSt} monitors, ${r.nH} hours differ from CAMS (${info.identity ? 'weights CAMS only' : 'fitted weights'}); sets ${JSON.stringify(r.sets)}; chance above ${ENS.thr} at ${r.nP} monitors (${nClim} with a climatology); ` +
    `${wrote ? `log ensfc-${stamp}.csv ${r.rows.length} rows` : logNow ? `ensfc-${stamp}.csv already written` : 'no log this run (not a climfc hour)'}; ${((Date.now() - t0_) / 1e3).toFixed(1)} s`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { say(`failed: ${e.message}`, 'warning'); process.exitCode = 0; });
