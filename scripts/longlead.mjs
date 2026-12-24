// Long-lead PM2.5 correction `ll`: PUBLISHED at the hourly reference monitors from 17 Dec 2026 (owner's approval after shadow test #198),
// in the CAMS run's station series only, while its daily check passes. It ran as a shadow test from 1 Dec 2026.
// Why: beyond 24 h the published station forecast has only the fading Kalman bias (48 h, 21 Nov – 1 Dec 2026 at the hourly reference
// monitors: bias −4.9 µg/m³, 41 of 1038 hours >= 37.5 caught). Idea taken from Aurora (Bodnar et al., Nature 641, 2025): a correction
// trained for the long leads themselves, on forecasts as they were issued, with a second model's forecast among its inputs.
// Shadow test #198 (issued 2–16 Dec 2026, 34,815 pairs, 100 hourly reference monitors, leads 36/48/60/72 h), pooled, against the
// published forecast of the same rows: RMSE 18.09 → 14.17 µg/m³ (Δ −3.93, 95 % day-block CI −4.50 … −3.31), hours above 37.5 caught
// 1122 → 2099 of 8073, false-alarm share 53 → 42 %, bias −9.2 → −2.9; better at every lead. ll0 (without SILAM): RMSE 14.30, caught
// 1802, false alarms 43 %.
// Every run: gradient-boosted trees (scripts/mlcore.mjs) are trained on the CAMS climfc rows of the last LL.days days whose valid
// hour has been measured (past only), target the measured µg/m³, inputs ln(1+x) of the CAMS-chain forecast, raw CAMS, the SILAM-chain
// forecast, raw SILAM and the station climatology (mean, 90th percentile), the lead and the local hour of the valid time. Two models:
// with SILAM (ll) and without (ll0: used where the SILAM input of that issue, station and hour is missing).
//  * log (unchanged since the shadow test): in the runs that wrote a climfc-*.csv (every 3 h) both are applied to that run's rows at
//    leads LL.leads and written to data/history/YYYY-MM/llfc-<stamp>.csv; its `forecast` column is the forecast BEFORE ll (the
//    climfc value), so the test and the check below can be rerun at any time.
//  * publish (every run, after the SILAM chain): the CAMS series of every hourly reference monitor (data/latest.json, the key the page
//    shows: corrM, else corrA, else corr; the 24-h means moved by the mean change inside their window times the share of the
//    forecast in them, 1 − persistence weight, since 24 Dec 2026: shiftFc24 in climblend.mjs) becomes P = (1 − w)·F + w·LL at lead L, with w = 0 to 24 h (the current chain stays), rising linearly to 1 at 36 h, 1 to
//    72 h, falling linearly to 0 at 84 h (the model is trained and tested only to 72 h; the ramp keeps the series without a step where
//    the CAMS read reaches past 72 h). LL at a lead between the trained leads is the model's value at the two neighbouring trained
//    leads, interpolated linearly (at 25–35 h the value at 36 h, at 73–83 h the value at 72 h); the inputs are the same as in the
//    climfc log, read from the published series of this hour's CAMS and SILAM runs. SILAM is used only when data/silam/latest.json is
//    of this run's hour or up to SIL_NEWER_H = 1 h newer (owner, 18 Dec 2026; silamOffset, the one rule for the publish step and the
//    log join of loadRows); otherwise ll0. A SILAM file 1 h newer is the second run of an hour whose SILAM chain started after the
//    clock hour turned (the scheduled :52 and push runs): the same FMI run (silam.py ran earlier in the same job), the same
//    measurements (HSW_HTTP_CACHE) and the same filter state, only its hour axis starts 1 h later. Its value at the same VALID hour
//    is the input; the lead stays the CAMS lead (the series being corrected). Older SILAM files and 2 h or more newer are refused. The fcst log of this hour gets the published value in correctedPub / blend24Pub (what the page
//    shows, as for the climatology blend), so the accuracy card and the performance page score what was published.
//  * check (once a Thai day, state.longlead): over the last LL.checkDays days of llfc rows (valid hours before Thai midnight, leads
//    36–72 h, hourly reference monitors), ll (ll0 where ll is empty) against `forecast` by highScore of scripts/ml2.mjs, the gate rule
//    of the PM2.5 corrections (owner, 12 Dec 2026): higher ETS for hours above 37.5 µg/m³ with the 95 % lower bound of the difference
//    above 0 (bootstrap of whole Thai days), no larger RMSE, frequency bias no further from 1, and enough rows. ll is published only
//    while it passes; when it fails the page goes back to the current forecast by itself. There is no hand-set initial state: the
//    first run computes the check from the logs (which then hold the 14 days of the approved test). Don't loosen it by hand.
//  * days 4–5, SILENT shadow (owner, 19 Dec 2026; log only, nothing published, the ll above and its llfc log unchanged): in the runs
//    that wrote a cams5-*.csv (every 3 h; update.mjs, the CAMS hours after the published horizon, leads 72/84/96 h) a second pair of
//    the same models (`V2`: the same inputs, gbm settings, trainLL / predictLL / features) is trained on a POOLED set: the CAMS climfc
//    rows at LL.leads plus the cams5 rows, both joined to the SILAM climfc row of the same issue / valid hour / station (silamKeys;
//    SILAM climfc reaches 108 h), lead an input, measured past hours of the last LL.days days only, LL5.minRows / minDays (the cams5
//    log only started on 3 Dec 2026). Applied to this run's cams5 rows and written to data/history/YYYY-MM/ll5fc-<stamp>.csv
//    (`forecast` = the cams5 value before any correction). The daily check line ("long-lead days 4-5 (shadow) check") scores ll5fc of
//    the last LL5.checkDays days at 72–96 h by highScore, log only (state.longlead5 only remembers the day). Judged when it has
//    >= 20,000 measured rows (highScore's minimum); using it on any page goes to the owner. The window is 21 days, not the 14 of the
//    ll check (22 Dec 2026): the log gets about 1,375 rows a day (8 issues, 19-21 Dec 2026: 1,372-1,379), so 14 days hold at most
//    about 19,250 rows and the check could never have reached its 20,000; the minimum itself is unchanged.
//    Walk-forward backtest (issued 3–16 Dec 2026, 14,888 measured station-hours at 72–96 h, against the cams5 forecast): ETS 0.050 →
//    0.154 (95 % lower bound of the difference 0.041), RMSE 19.6 → 14.8 µg/m³, hours above 37.5 caught 340 → 1034 of 3519,
//    false-alarm share 48 → 44 %, frequency bias 0.19 → 0.52; highScore "better" but not decided (n < 20,000).
// Not for SILAM or GEOS-FP: ll is a correction OF the CAMS-chain forecast (its target series and first input), trained and tested
// only for it, with SILAM as one of its inputs; their own series are not changed. The map (gridded) long leads are not changed.
// While ll is published, CFG.climBlend.cams stays zero at 25–84 h (both would correct the same bias; the blend's fit ran on the
// uncorrected forecast): if the CAMS run logged an active climatology blend, ll is not published this run.
// 72 h is in the CAMS climfc log (and so here) only for the runs between a CAMS refresh of the same UTC day and midnight (now
// 09–21 UTC): CAMS is read every 12 h to the end of the third day after the request (Open-Meteo forecast_days=4), so the runs of
// 00, 03 and 06 UTC still hold the series read the evening before, which ends before +72 h.
// Run: node scripts/longlead.mjs            (after silam_chain.mjs, before the site is built; never fails the job)
//      node scripts/longlead.mjs --replay [historyDir]   walk-forward scores on the logs (each day trained on the days before it)
//      node scripts/longlead.mjs --check [historyDir]    the daily check on the logs to the last Thai midnight
//      node scripts/longlead.mjs --check5 [historyDir]   the days 4–5 shadow check (ll5fc) on the logs to the last Thai midnight
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeEngine } from './mlcore.mjs';
import { dropSpikesHourKeys } from './obsqc.mjs';
import { applySkip, skipLine } from './skiplist.mjs';
import { highScore, setClimatology, climFeatures } from './ml2.mjs';
import { shiftFc24 } from './climblend.mjs';

export const LL = { leads: [36, 48, 60, 72], days: 30, minDays: 7, minRows: 3000, thr: 37.5, checkDays: 14,
  gbm: { nTrees: 200, depth: 4, lr: 0.06, minLeaf: 150, bins: 32, subsample: 0.8, lambda: 1, maxRows: 200000 } };
// days 4–5 shadow (cams5 rows): its leads, and fewer rows and days to train on (the cams5 log started on 3 Dec 2026)
export const LL5 = { ...LL, leads: [72, 84, 96], minRows: 1000, minDays: 3, checkDays: 21 };   // checkDays: see above (14 days cannot hold 20,000 rows)
// the published weight of ll by lead (h): 0 to `from`, linear to 1 at `full`, 1 to `to`, linear to 0 at `end`
export const PUB = { from: 24, full: 36, to: 72, end: 84 };
export const NAMES = ['lnF', 'lnRaw', 'lnFs', 'lnRawS', 'lnClim', 'lnP90', 'lead', 'sinH', 'cosH'], NAMES0 = NAMES.filter(n => !/S$|Fs$/.test(n));
const H = 3600e3, ln1 = v => (v == null || v === '' || !isFinite(+v) ? NaN : Math.log(Math.max(0, +v) + 1));
const r1 = v => Math.round(v * 10) / 10;
const parse = txt => { const L = txt.trim().split('\n'); if (L.length < 2) return []; const h = L[0].split(','); return L.slice(1).map(l => { const v = l.split(','), o = {}; h.forEach((k, i) => o[k] = v[i]); return o; }); };
const k13 = t => new Date(t).toISOString().slice(0, 13);
/** the SILAM run may be issued up to this many hours after the CAMS run it is paired with (owner, 18 Dec 2026), never before it */
export const SIL_NEWER_H = 1;
/** hours the SILAM run (its issue hour or run time, ms) is newer than the CAMS issue hour tIss (ms), or null when it may not be used */
export function silamOffset(tIss, tSil) { if (!Number.isFinite(tIss) || !Number.isFinite(tSil)) return null;
  const k = Math.round((Math.floor(tSil / H) * H - Math.floor(tIss / H) * H) / H); return k >= 0 && k <= SIL_NEWER_H ? k : null; }
/** the keys "issued|valid|station|lead" of the SILAM climfc rows that may pair with a CAMS climfc row, in order of preference
 *  (same issue hour first): the same valid hour, the SILAM lead shorter by the hours its run is newer */
export function silamKeys(c) { const tI = Date.parse(c.issued_utc.replace('Z', ':00Z')), out = [];
  for (let k = 0; k <= SIL_NEWER_H; k++) if (silamOffset(tI, tI + k * H) === k) out.push(`${k13(tI + k * H)}:00Z|${c.valid_utc}|${c.station_id}|${+c.lead_h - k}`);
  return out; }

/** one climfc row of the CAMS chain (+ the SILAM row of the same issue, valid hour, station and lead, or null) -> inputs */
export function features(c, s) { const tv = Date.parse(c.valid_utc.replace('Z', ':00Z').replace(/:00:00:00Z$/, ':00:00Z')), hl = (new Date(tv).getUTCHours() + 7) % 24;
  return [ln1(c.forecast), ln1(c.raw), s ? ln1(s.forecast) : NaN, s ? ln1(s.raw) : NaN, ln1(c.clim_mean), ln1(c.clim_p90), +c.lead_h, Math.sin(hl * Math.PI / 12), Math.cos(hl * Math.PI / 12)]; }
const sub0 = x => NAMES.map((n, j) => NAMES0.includes(n) ? x[j] : null).filter(v => v !== null);

/** rows [{x, y, tValid}] -> { m, m0 } (null when too few rows or days); predict with predictLL */
export function trainLL(rows, cfg = LL) {
  const days = new Set(rows.map(r => Math.floor(r.tValid / 864e5))).size; if (rows.length < cfg.minRows || days < cfg.minDays) return null;
  const e = makeEngine(NAMES, 2), e0 = makeEngine(NAMES0, 2);
  const m = e.trainGBM(rows.filter(r => isFinite(r.x[2])), 'longlead', cfg.gbm), m0 = e0.trainGBM(rows.map(r => ({ ...r, x: sub0(r.x) })), 'longlead', cfg.gbm);
  return m0 ? { m, m0, e, e0, n: rows.length, days } : null;
}
export function predictLL(M, x) { const r1_ = v => +Math.max(0, v).toFixed(1);
  return { ll: M.m && isFinite(x[2]) ? r1_(M.e.predictExpert(M.m, { x })) : null, ll0: r1_(M.e0.predictExpert(M.m0, { x: sub0(x) })) }; }

/** weight of ll in the published series at lead L (h) */
export function pubW(L) {
  if (!(L > PUB.from) || !(L < PUB.end)) return 0;
  if (L < PUB.full) return (L - PUB.from) / (PUB.full - PUB.from);
  return L <= PUB.to ? 1 : (PUB.end - L) / (PUB.end - PUB.to);
}
/** the trained leads around L and the share of the second: [La, Lb, f]; outside the trained leads the nearest one (f = 0) */
export function leadPair(L, leads = LL.leads) {
  if (L <= leads[0]) return [leads[0], leads[0], 0]; if (L >= leads[leads.length - 1]) return [leads[leads.length - 1], leads[leads.length - 1], 0];
  for (let k = 1; k < leads.length; k++) if (L <= leads[k]) return [leads[k - 1], leads[k], (L - leads[k - 1]) / (leads[k] - leads[k - 1])];
}
/** the value of ll at lead L from the inputs x (x[6] is replaced by the trained leads around L); ll0 where ll is null
 *  pred(x) -> { ll, ll0 }.  -> { v, sil } (sil: the model with SILAM was used) */
export function llAt(pred, x, L) {
  const [La, Lb, f] = leadPair(L), at = Lx => { const q = x.slice(); q[6] = Lx; const p = pred(q); return { v: p.ll ?? p.ll0, sil: p.ll != null }; };
  const a = at(La); if (!(f > 0)) return a; const b = at(Lb); return { v: a.v * (1 - f) + b.v * f, sil: a.sil && b.sil };
}

/** One hourly reference monitor of data/latest.json (CAMS). hours, jNow: the page's hour axis and the index of the issue hour;
 *  silAt(t) -> { forecast, raw } of the SILAM run of the same hour at valid time t, or null; climAt(t) -> [ln(C+1), ln(P90+1)];
 *  pred(x) -> { ll, ll0 }. -> { key, corr, fc24, n, nSil } with new arrays (key: '' / 'A' / 'M', the series the page shows), or null. */
export function llSeries(o, hours, jNow, silAt, climAt, pred) {
  const key = o.corrM ? 'M' : o.corrA ? 'A' : '', arr = o['corr' + key]; if (!arr) return null;
  const out = arr.slice(), d = new Array(arr.length).fill(0); let n = 0, nSil = 0;
  for (let j = jNow + 1; j < arr.length && j < hours.length; j++) {
    const L = j - jNow, w = pubW(L); if (!(w > 0) || arr[j] == null) continue;
    const F = o.corrM?.[j] ?? o.corrA?.[j] ?? o.corr?.[j], [lc, lp] = climAt(hours[j]); if (F == null || !Number.isFinite(lc)) continue;   // as the climfc log
    const c = { valid_utc: k13(hours[j]) + ':00Z', forecast: F, raw: o.raw?.[j] ?? '', clim_mean: r1(Math.exp(lc) - 1), clim_p90: Number.isFinite(lp) ? r1(Math.exp(lp) - 1) : '', lead_h: L };
    const p = llAt(pred, features(c, silAt(hours[j])), L); if (!Number.isFinite(p.v)) continue;
    const P = Math.max(0, r1((1 - w) * arr[j] + w * p.v)); d[j] = P - arr[j]; out[j] = P; n++; nSil += p.sil; }
  if (!n) return null;
  return { key, corr: out, fc24: shiftFc24(o['fc24' + key], d, jNow, o), n, nSil };
}
/** silAt for one station of the SILAM page file (null when there is none) */
export function silamAt(so, silHours) {
  if (!so) return () => null; const idx = new Map(silHours.map((t, i) => [t, i]));
  return t => { const i = idx.get(t); if (i == null) return null; const f = so.corrM?.[i] ?? so.corrA?.[i] ?? so.corr?.[i]; return f == null ? null : { forecast: f, raw: so.raw?.[i] ?? '' }; };
}

async function files(dir, re) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name))) if (re.test(f)) out.push(path.join(dir, e.name, f));
  return out.sort(); }
const tValid = r => Date.parse(r.valid_utc.length === 17 ? r.valid_utc.replace('Z', ':00Z') : r.valid_utc);

/** the measured hourly PM2.5 of the logs: Map "station|YYYY-MM-DDTHH" (hour end, UTC) -> µg/m³, spikes dropped */
export async function loadObs(hist) {
  const obs = new Map();
  for (const f of await files(hist, /^a4t-\d{8}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const v = +r.pm25; if (r.pm25 !== '' && isFinite(v)) obs.set(`${r.station_id}|${r.hour_end_utc.slice(0, 13)}`, v); }
  for (const f of await files(hist, /^obs-\d{8}T\d{2}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const v = +r.obs_pm25, t = Date.parse(r.time_utc);
    if (r.obs_pm25 === '' || !isFinite(v) || !isFinite(t)) continue; const k = `${r.station_id}|${k13(Math.round(t / H) * H)}`; if (!obs.has(k)) obs.set(k, v); }
  dropSpikesHourKeys(obs);
  await applySkip(obs, hist);   // sensors judged faulty and the hours the run's checks decided against (scripts/skiplist.mjs, owner 21 Dec 2026)
  return obs;
}
/** the SILAM climfc rows: Map "issued|valid|station|lead" -> row (read once, shared by ll and the days 4–5 shadow) */
export async function loadSilam(hist) { const sil = new Map();
  for (const f of await files(path.join(hist, 'silam'), /^climfc-\d{8}T\d{2}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) sil.set(`${r.issued_utc}|${r.valid_utc}|${r.station_id}|${r.lead_h}`, r);
  return sil; }
/** one CAMS row (climfc or cams5 columns) joined with its SILAM row, with the measured value where there is one */
export function joinRow(c, obs, sil) { const tv = tValid(c), o = obs.get(`${c.station_id}|${k13(tv)}`);
  return { c, x: features(c, silamKeys(c).map(k => sil.get(k)).find(Boolean) || null), y: o ?? null, tValid: tv, tIssued: tValid({ valid_utc: c.issued_utc }), lead: +c.lead_h }; }
/** all climfc rows of the leads wanted, CAMS joined with SILAM, with the measured value where there is one */
export async function loadRows(hist, obs = null, sil = null) {
  obs = obs || await loadObs(hist); sil = sil || await loadSilam(hist);
  const rows = [];
  for (const f of await files(hist, /^climfc-\d{8}T\d{2}\.csv$/)) for (const c of parse(await fs.readFile(f, 'utf8'))) {
    if (!LL.leads.includes(+c.lead_h) || !isFinite(+c.forecast)) continue; rows.push(joinRow(c, obs, sil)); }
  return rows;
}
/** the cams5 rows (CAMS days 4–5, leads LL5.leads) of the files named after a day from `fromDay` (UTC ms) on, joined as loadRows */
export async function loadRows5(hist, obs, sil, fromDay = -Infinity) {
  const rows = [];
  for (const f of await files(hist, /^cams5-\d{8}T\d{2}\.csv$/)) { const m = /cams5-(\d{4})(\d{2})(\d{2})T/.exec(f); if (Date.UTC(+m[1], +m[2] - 1, +m[3]) < fromDay) continue;
    for (const c of parse(await fs.readFile(f, 'utf8'))) if (LL5.leads.includes(+c.lead_h) && isFinite(+c.forecast)) rows.push(joinRow(c, obs, sil)); }
  return rows;
}
/** the pooled training set of the days 4–5 shadow model: climfc rows at LL.leads and cams5 rows at LL5.leads whose valid hour lies in
 *  (now − days, now) and was measured (past only) */
export function trainRows5(llRows, c5Rows, now, days = LL.days) {
  const ok = leads => r => r.y != null && r.tValid < now && r.tValid > now - days * 864e5 && leads.includes(r.lead);
  return [...llRows.filter(ok(LL.leads)), ...c5Rows.filter(ok(LL5.leads))];
}
/** the ll5fc lines (header first) of this issue's cams5 rows: forecast = the cams5 value before any correction */
export function ll5Lines(rows, pred) { const out = ['issued_utc,valid_utc,station_id,lead_h,forecast,ll,ll0'];
  for (const r of rows) { const p = pred(r.x); out.push([r.c.issued_utc, r.c.valid_utc, r.c.station_id, r.lead, r.c.forecast, p.ll ?? '', p.ll0].join(',')); }
  return out; }
const score = (P, O, thr = LL.thr) => { let se = 0, b = 0, hi = 0, fc = 0, hit = 0; for (let i = 0; i < O.length; i++) { se += (P[i] - O[i]) ** 2; b += P[i] - O[i]; const h = O[i] > thr, f = P[i] > thr; hi += h; fc += f; hit += h && f; }
  const n = Math.max(1, O.length); return `RMSE ${Math.sqrt(se / n).toFixed(2)}, bias ${(b / n >= 0 ? '+' : '') + (b / n).toFixed(1)}, caught ${hit} of ${hi}, FA ${(100 * (fc - hit) / Math.max(1, fc)).toFixed(0)} %`; };

/** Thai midnight (UTC ms) at or before t */
export const thaiMidnight = t => Math.floor((t + 7 * H) / 864e5) * 864e5 - 7 * H;
/** the pairs of the daily check from llfc rows: [measured, forecast (before ll), ll (ll0 where ll is empty), valid time] for the valid
 *  hours in [dayEnd − days, dayEnd) that were measured */
export function checkPairs(rows, obs, dayEnd, days = LL.checkDays, leads = LL.leads) {
  const from = dayEnd - days * 864e5, out = [];
  for (const r of rows) { const tv = tValid(r); if (!(tv >= from && tv < dayEnd) || !leads.includes(+r.lead_h)) continue;
    const o = obs.get(`${r.station_id}|${k13(tv)}`), F = r.forecast === '' ? NaN : +r.forecast, P = r.ll !== '' && r.ll != null ? +r.ll : r.ll0 === '' ? NaN : +r.ll0;
    if (o == null || !Number.isFinite(F) || !Number.isFinite(P)) continue; out.push([o, F, P, tv]); }
  return out;
}
/** the daily check over the llfc logs: highScore (1 = the forecast before ll, 2 = ll) + { days, dayEnd } */
export async function llCheck(hist, dayEnd, obs, days = LL.checkDays, name = 'llfc', leads = LL.leads) {
  const rows = [], re = new RegExp(`^${name}-(\\d{4})(\\d{2})(\\d{2})T\\d{2}\\.csv$`);
  for (const f of await files(hist, re)) { const m = re.exec(path.basename(f)), t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    if (t < dayEnd - (days + 6) * 864e5 || t > dayEnd) continue; rows.push(...parse(await fs.readFile(f, 'utf8'))); }
  return { days, dayEnd, ...highScore(checkPairs(rows, obs, dayEnd, days, leads), LL.thr) };
}
/** the days 4–5 shadow check over the ll5fc logs (log only) */
export const ll5Check = (hist, dayEnd, obs, days = LL5.checkDays) => llCheck(hist, dayEnd, obs, days, 'll5fc', LL5.leads);
export const check5Line = k => `long-lead days 4-5 (shadow) check (${k.days} days to ${new Date(k.dayEnd + 7 * H).toISOString().slice(0, 10)} Thai midnight, leads ${LL5.leads[0]}–${LL5.leads[LL5.leads.length - 1]} h, ${k.n} station-hours, ${k.nDays} days): ` +
  `forecast → ll5: ETS ${k.ets1} → ${k.ets2} (95 % lower bound of the difference ${k.etsLo ?? '–'}), RMSE ${k.rmse1} → ${k.rmse2}, frequency bias ${k.bias1} → ${k.bias2}, ` +
  `caught ${k.hit1} → ${k.hit2} of ${k.high}, false alarms ${Math.round(100 * k.fa1)} → ${Math.round(100 * k.fa2)} %: ${k.ok ? 'better' : k.decided ? 'not better' : 'too few rows to judge'} (log only, nothing published)`;
export const checkLine = k => `long-lead check (${k.days} days to ${new Date(k.dayEnd + 7 * H).toISOString().slice(0, 10)} Thai midnight, leads ${LL.leads[0]}–${LL.leads[LL.leads.length - 1]} h, ${k.n} station-hours, ${k.nDays} days): ` +
  `forecast → ll: ETS ${k.ets1} → ${k.ets2} (95 % lower bound of the difference ${k.etsLo ?? '–'}), RMSE ${k.rmse1} → ${k.rmse2}, frequency bias ${k.bias1} → ${k.bias2}, ` +
  `caught ${k.hit1} → ${k.hit2} of ${k.high}, false alarms ${Math.round(100 * k.fa1)} → ${Math.round(100 * k.fa2)} %: ${k.ok ? 'passes, ll published' : k.decided ? 'fails, ll not published' : 'too few rows, ll not published'}`;

/** mean of the hourly series over the 24 h ending at index j (>= 18 values), as the mean24Pub column of update.mjs; '' where there is none */
export const mean24 = (arr, j) => { let s = 0, n = 0; for (let q = Math.max(0, j - 23); q <= j; q++) if (arr?.[q] != null) { s += arr[q]; n++; } return n >= 18 ? Math.round(s / n * 10) / 10 : ''; };
/** the fcst log of this issue: the published value at the leads ll changed (correctedPub, blend24Pub, mean24Pub) -> rows changed */
export function patchFcst(txt, issued, pub, jNow) {
  const L = txt.split('\n'), h = L[0].split(','), ci = k => h.indexOf(k), iI = ci('issued_utc'), iS = ci('station_id'), iL = ci('lead_h'), iM = ci('monitor'), iP = ci('correctedPub'), iB = ci('blend24Pub'), iD = ci('mean24Pub');
  if ([iI, iS, iL, iM, iP, iB].some(i => i < 0)) return { txt, n: 0 }; let n = 0;
  for (let q = 1; q < L.length; q++) { if (!L[q]) continue; const v = L[q].split(','); if (v.length !== h.length || v[iI] !== issued || v[iM] !== '1') continue;
    const p = pub.get(v[iS]), lead = +v[iL]; if (!p || !(pubW(lead) > 0)) continue; const j = jNow + lead;
    if (p.corr[j] == null) continue; v[iP] = p.corr[j]; v[iB] = p.fc24?.[j] ?? v[iB]; if (iD >= 0) v[iD] = mean24(p.corr, j); L[q] = v.join(','); n++; }
  return { txt: L.join('\n'), n };
}

async function replay(hist) {
  const rows = (await loadRows(hist)).filter(r => r.y != null), days = [...new Set(rows.map(r => Math.floor(r.tIssued / 864e5)))].sort();
  const out = [];
  for (const d of days) { const tr = rows.filter(r => r.tValid < d * 864e5 && r.tValid > (d - LL.days) * 864e5), M = trainLL(tr); if (!M) continue;   // issued that day; trained on hours measured before it
    for (const r of rows.filter(r => Math.floor(r.tIssued / 864e5) === d)) out.push({ ...r, ...predictLL(M, r.x) }); }
  console.log(`walk-forward replay: ${out.length} rows, issue days ${new Set(out.map(r => Math.floor(r.tIssued / 864e5))).size} of ${days.length}`);
  for (const L of [...LL.leads, 0]) { const g = out.filter(r => (L ? r.lead === L : true) && r.ll != null); if (!g.length) continue; const O = g.map(r => r.y);
    console.log(`lead ${L || 'all'} h, n ${g.length}: published ${score(g.map(r => +r.c.forecast), O)} · with SILAM ${score(g.map(r => r.ll), O)} · without ${score(g.map(r => r.ll0), O)}`); }
}

const readJSON = async (p, d = null) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return d; } };
const writeJSON = async (p, o) => { await fs.writeFile(p + '.tmp', JSON.stringify(o)); await fs.rename(p + '.tmp', p); };

/** days 4–5 shadow: in the runs that wrote a cams5 log, train the pooled model and write ll5fc-<stamp>.csv (log only) */
export async function shadow5({ hist, hdir, stamp, issued, now, obs, sil, rows }) {
  const t0 = Date.now(), c5F = path.join(hdir, `cams5-${stamp}.csv`), outF = path.join(hdir, `ll5fc-${stamp}.csv`);
  if (!await fs.access(c5F).then(() => true, () => false)) return console.log('long-lead days 4-5 (shadow): no cams5 log this hour');
  if (await fs.access(outF).then(() => true, () => false)) return console.log('long-lead days 4-5 (shadow): already written this hour');
  const c5 = await loadRows5(hist, obs, sil, Math.floor((now - (LL.days + 5) * 864e5) / 864e5) * 864e5), tr = trainRows5(rows, c5, now), M = trainLL(tr, LL5);
  if (!M) return console.log(`long-lead days 4-5 (shadow): too few measured rows to train (${tr.length}), nothing logged`);
  const cur = c5.filter(r => r.c.issued_utc === issued), out = ll5Lines(cur, x => predictLL(M, x));
  if (cur.length) await fs.writeFile(outF, out.join('\n') + '\n');
  const in5 = new Set(c5), n5 = tr.filter(r => in5.has(r)).length;
  console.log(`long-lead days 4-5 (shadow, log only): trained on ${M.n} rows of ${M.days} days (${tr.length - n5} climfc + ${n5} cams5)${M.m ? '' : ' (no SILAM model yet)'}; ` +
    `ll5fc: ${cur.length} rows at ${[...new Set(cur.map(r => r.lead))].sort((a, b) => a - b).join(', ') || '–'} h, ${cur.filter(r => isFinite(r.x[2])).length} with SILAM; ${Date.now() - t0} ms`);
}

async function main() {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), DATA = path.join(ROOT, 'data'), hist = path.join(DATA, 'history');
  if (process.argv[2] === '--replay') return replay(process.argv[3] || hist);
  if (process.argv[2] === '--check') { const h = process.argv[3] || hist; return console.log(checkLine(await llCheck(h, thaiMidnight(Date.now()), await loadObs(h)))); }
  if (process.argv[2] === '--check5') { const h = process.argv[3] || hist; return console.log(check5Line(await ll5Check(h, thaiMidnight(Date.now()), await loadObs(h)))); }
  const now = Date.now(), iso = new Date(now).toISOString(), stamp = iso.slice(0, 13).replace(/[-:]/g, ''), hdir = path.join(hist, iso.slice(0, 7));
  const outF = path.join(hdir, `llfc-${stamp}.csv`), issued = iso.slice(0, 13) + ':00Z', lines = [], say = m => { lines.push(m); console.log(m); };
  const obs = await loadObs(hist); console.log(`long-lead: ${skipLine(obs.skip)}`);
  const sil = await loadSilam(hist), rows = await loadRows(hist, obs, sil), M = trainLL(rows.filter(r => r.y != null && r.tValid < now && r.tValid > now - LL.days * 864e5));
  // 1. the log (every 3 h, the runs that wrote a climfc log)
  let cur = [];
  const climfcNow = await fs.access(path.join(hdir, `climfc-${stamp}.csv`)).then(() => true, () => false);
  if (!M) say(`long-lead: too few measured rows to train (${rows.filter(r => r.y != null).length}), nothing logged or published`);
  else if (!climfcNow) console.log('long-lead log: no climfc log this hour');
  else if (await fs.access(outF).then(() => true, () => false)) console.log('long-lead log: already written this hour');
  else { cur = rows.filter(r => r.c.issued_utc === issued).map(r => ({ r, p: predictLL(M, r.x) })); const out = ['issued_utc,valid_utc,station_id,lead_h,forecast,ll,ll0'];
    for (const { r, p } of cur) out.push([r.c.issued_utc, r.c.valid_utc, r.c.station_id, r.lead, r.c.forecast, p.ll ?? '', p.ll0].join(','));
    if (cur.length) await fs.writeFile(outF, out.join('\n') + '\n');
    console.log(`long-lead log: trained on ${M.n} rows of ${M.days} days${M.m ? '' : ' (no SILAM model yet)'}; ${cur.length} rows at ${[...new Set(cur.map(x => x.r.lead))].sort((a, b) => a - b).join(', ') || '–'} h, ${cur.filter(x => isFinite(x.r.x[2])).length} with SILAM`); }
  // 2. the daily check (state.longlead), computed from the logs on the first run of each Thai day (and on the very first run)
  const dayEnd = thaiMidnight(now), stF = path.join(DATA, 'state.json');
  let st = await readJSON(stF), chk = st?.longlead?.check || null;
  if (st && chk?.dayEnd !== dayEnd) { chk = await llCheck(hist, dayEnd, obs); say(checkLine(chk));
    st = await readJSON(stF, st); st.longlead = { check: chk, ok: chk.ok }; await writeJSON(stF, st); }
  else if (!st) say('long-lead: no state.json, check not run, ll not published');
  // 2b. days 4–5, silent shadow (log only; owner, 19 Dec 2026): never changes ll, the llfc log or anything published
  try { await shadow5({ hist, hdir, stamp, issued, now, obs, sil, rows }); } catch (e) { console.log(`long-lead days 4-5 (shadow) failed: ${e.stack || e.message}`); }
  try { const s5 = await readJSON(stF);
    if (s5 && s5.longlead5?.dayEnd !== dayEnd) { say(check5Line(await ll5Check(hist, dayEnd, obs))); const s6 = await readJSON(stF, s5); s6.longlead5 = { dayEnd }; await writeJSON(stF, s6); } }
  catch (e) { console.log(`long-lead days 4-5 (shadow) check failed: ${e.stack || e.message}`); }
  // 3. publish in the CAMS page file
  const latF = path.join(DATA, 'latest.json'), lat = await readJSON(latF);
  if (!lat?.stations || !lat.hours) say('long-lead: no data/latest.json, nothing published');
  else if (lat.longlead?.generated === lat.generated) console.log('long-lead: this latest.json was already handled (the CAMS run did not write a new one)');
  else {
    const tIss = Math.floor(lat.generated / H) * H, jNow = lat.hours.findIndex(t => t >= tIss), why = !M ? 'no model' : !chk ? 'no check yet' : !chk.ok ? `the check of ${new Date(chk.dayEnd + 7 * H).toISOString().slice(0, 10)} ${chk.decided ? 'fails' : 'has too few rows'}` :
      (lat.runlog || []).some(l => /^climatology blend: /.test(l)) ? 'the climatology blend is active in this CAMS run (CFG.climBlend.cams must stay zero while ll is published)' : jNow < 0 ? 'no issue hour in the series' : null;
    const info = { generated: lat.generated, published: false, weights: PUB, check: chk ? { dayEnd: chk.dayEnd, ok: chk.ok, n: chk.n, rmse1: chk.rmse1, rmse2: chk.rmse2, ets1: chk.ets1, ets2: chk.ets2, etsLo: chk.etsLo, hit1: chk.hit1, hit2: chk.hit2, high: chk.high, fa1: chk.fa1, fa2: chk.fa2 } : null };
    const pub = new Map();
    if (why) say(`long-lead: not published (${why}); the page keeps the current forecast at all leads`);
    else {
      const silK = lat.silam ? silamOffset(tIss, lat.silam.generated) : null, silDoc = silK != null ? await readJSON(path.join(DATA, 'silam', 'latest.json')) : null;
      const silSt = new Map((silDoc?.stations || []).map(s => [String(s.id), s]));
      setClimatology(await readJSON(path.join(DATA, 'static', 'pm-clim.json')));
      const pred = x => predictLL(M, x); let nH = 0, nS = 0, nSt = 0;
      lat.stations = lat.stations.map(o => { if (!o.monitor || o.avg24) return o;
        const r = llSeries(o, lat.hours, jNow, silamAt(silSt.get(String(o.id)), silDoc?.hours || []), t => climFeatures(String(o.id), t), pred); if (!r) return o;
        pub.set(String(o.id), r); nSt++; nH += r.n; nS += r.nSil; return { ...o, ['corr' + r.key]: r.corr, ...(r.fc24 ? { ['fc24' + r.key]: r.fc24 } : {}) }; });
      Object.assign(info, { published: nSt > 0, monitors: nSt, hours: nH, withSilam: nS });
      say(`long-lead: published at ${nSt} hourly reference monitors, ${nH} hours at leads ${PUB.from + 1}–${PUB.end - 1} h (weight 0 at ${PUB.from} h → 1 at ${PUB.full}–${PUB.to} h → 0 at ${PUB.end} h); ll with SILAM in ${nS}, ll0 in ${nH - nS}${silDoc ? (silK ? ` (SILAM run ${silK} h newer than the CAMS run)` : '') : ' (no SILAM run of this hour or the next)'}`);
      // the same values as the llfc log at its leads (same inputs, read from the page series): a mismatch means the inputs drifted apart
      if (cur.length && lat.generated >= Date.parse(issued.replace('Z', ':00Z'))) { let ok = 0, n = 0;
        for (const { r, p } of cur) { const s = pub.get(String(r.c.station_id)), v = s?.corr[jNow + r.lead]; if (v == null || pubW(r.lead) !== 1) continue; n++; ok += Math.abs(v - (p.ll ?? p.ll0)) < 0.11; }
        say(`long-lead: the published values equal the llfc log at ${ok} of ${n} station-leads`); }
      // the fcst log of this issue: what the page shows (correctedPub / blend24Pub)
      const fF = path.join(DATA, 'history', new Date(tIss).toISOString().slice(0, 7), `fcst-${k13(tIss).replace(/[-:]/g, '')}.csv`);
      const txt = await fs.readFile(fF, 'utf8').catch(() => null);
      if (txt && pub.size) { const r = patchFcst(txt, k13(tIss) + ':00Z', pub, jNow); if (r.n) await fs.writeFile(fF, r.txt); console.log(`long-lead: ${r.n} rows of ${path.basename(fF)} carry the published value (correctedPub, blend24Pub)`); }
    }
    lat.longlead = info; if (Array.isArray(lat.runlog)) lat.runlog.push(...lines); await writeJSON(latF, lat);
    // the CAMS run's log (data/runlog.json, read by the health check and shown on the developer page) gets the lines of this step
    const rl = await readJSON(path.join(DATA, 'runlog.json')); if (rl && rl.at === lat.generated && Array.isArray(rl.log)) { rl.log.push(...lines); await writeJSON(path.join(DATA, 'runlog.json'), rl); }
  }
  console.log(`long-lead: ${Date.now() - now} ms`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.log(`long-lead failed: ${e.stack || e.message}`); });
