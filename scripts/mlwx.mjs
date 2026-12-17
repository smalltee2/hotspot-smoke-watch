// Live forecast only: self-learning correction of the weather layers, the same five experts as PM2.5 (scripts/mlcore.mjs):
//   2-m temperature  target y = T_obs − T_page (°C; T_page = the 0.025° value the page shows, t2_down), correction limited to ±5 °C
//   rain             target y = ln(R_obs + 0.2) − ln(R_page + 0.2), R_obs = weather radar (gauge-adjusted hourly mean, rainobs radar_mmh) where
//                    a radar sees the station, else GSMaP gauge-calibrated at 0.025° (rainobs gsmap_fine),
//                    R_page = ECMWF × CHELSA factor (pr_fine); correction limited to a factor of 4 either way
//   humidity and 10-m wind (candidates, owner 4 Dec 2026): target y = measured − ECMWF (RH %, clipped ±30; wind speed m/s, ±5), the
//                    ECMWF value at the station (rh_ecmwf, ws_ecmwf of wxf-*.csv); logged as rh_ml / ws_ml beside it and checked daily
//                    (wxCandCheck: lower RMSE with no larger bias, 14 days); shown on the page only while it passes (owner, 11 Dec 2026). Air4Thai wind is measured a
//                    few metres up at mostly urban sites, so the wind correction learns those sensors, not the open-country 10-m wind.
// Training rows: the weather forecast logs (wxf-*.csv, Air4Thai stations, leads 1–48 h) joined with the measured temperature
// (a4tw-*.csv) and the observed rain (rainobs-*.csv) of the valid hour. Features are values known at issue time only.
// Season expert: rows kept 2 years in data/mltrain/wx/<var>/<season>/ (saved to the "mltrain" branch with the PM2.5 store).
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeEngine } from './mlcore.mjs';
import { seasonOf } from './ml.mjs';

const HOUR = 3600e3;
export const WXML = { leads: [3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45, 48], fieldStep: 0.1, rainEps: 0.2, keepDays: 730, maxPerDay: 6000 };
export const T2_NAMES = ['lead', 'hsin', 'hcos', 'dsin', 'dcos', 'lat', 'lon', 'elev', 't2', 'dDown', 'lnPr', 'lastErr', 'oT2'];
export const PR_NAMES = ['lead', 'hsin', 'hcos', 'dsin', 'dcos', 'lat', 'lon', 'elev', 'lnPr', 't2', 'lnObsLast', 'lnObs6'];
export const T2ENG = makeEngine(T2_NAMES, 5);
export const PRENG = makeEngine(PR_NAMES, Math.log(4));
export const RH_NAMES = ['lead', 'hsin', 'hcos', 'dsin', 'dcos', 'lat', 'lon', 'elev', 'rh', 't2', 'lnPr', 'lastErr', 'oRH'];
export const WS_NAMES = ['lead', 'hsin', 'hcos', 'dsin', 'dcos', 'lat', 'lon', 'elev', 'ws', 'ws100', 't2', 'lastErr', 'oWS'];
export const RHENG = makeEngine(RH_NAMES, 30);
export const WSENG = makeEngine(WS_NAMES, 5);

const n = v => (v == null || v === '' || !isFinite(+v) ? NaN : +v);
const lnr = v => Math.log(Math.max(0, v) + WXML.rainEps);
const hloc = t => new Date(t + 7 * HOUR).getUTCHours();
const doy = t => { const d = new Date(t + 7 * HOUR); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 864e5 + 1; };
const cyc = t => { const h = hloc(t), d = doy(t); return [Math.sin(2 * Math.PI * h / 24), Math.cos(2 * Math.PI * h / 24), Math.sin(2 * Math.PI * d / 365.25), Math.cos(2 * Math.PI * d / 365.25)]; };

// feature vectors; o = { lead, tValid, lat, lon, elev, t2, t2e, pr, lastErr, oT2, obsLast, obs6 }
export function t2Features(o) { return [o.lead, ...cyc(o.tValid), o.lat, o.lon, o.elev, o.t2, o.t2 - o.t2e, lnr(n(o.pr) || 0), n(o.lastErr), n(o.oT2)]; }
export function rhFeatures(o) { return [o.lead, ...cyc(o.tValid), o.lat, o.lon, o.elev, n(o.rh), n(o.t2), lnr(n(o.pr) || 0), n(o.lastErrRH), n(o.oRH)]; }
export function wsFeatures(o) { return [o.lead, ...cyc(o.tValid), o.lat, o.lon, o.elev, n(o.ws), n(o.ws100), n(o.t2), n(o.lastErrWS), n(o.oWS)]; }
export function prFeatures(o) { return [o.lead, ...cyc(o.tValid), o.lat, o.lon, o.elev, lnr(n(o.pr) || 0), o.t2, isFinite(n(o.obsLast)) ? lnr(n(o.obsLast)) : NaN, isFinite(n(o.obs6)) ? lnr(n(o.obs6)) : NaN]; }

const parseCSV = txt => { const [head, ...lines] = txt.trim().split('\n'); if (!head) return []; const h = head.split(',');
  return lines.map(l => { const v = l.split(','); const o = {}; h.forEach((k, i) => o[k] = v[i]); return o; }); };
async function listFiles(dir) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) for (const f of await fs.readdir(path.join(dir, e.name)).catch(() => [])) out.push(path.join(dir, e.name, f));
  return out; }

// observations by "id|hour_end_ms" from the history files: temperature (°C), humidity (%), wind (m/s) (a4tw-*.csv) and rain (mm/h: the
// radar where it sees the station, else GSMaP at 0.025°; rainobs-*.csv)
// drop(id, v, tEnd): measurements left out by the weather sensor check (scripts/wxqc.mjs wxqcDrop), also in the older archives
export async function loadWxObs(histDir, drop = () => false) {
  const files = await listFiles(histDir), T = new Map(), R = new Map(), RH = new Map(), WS = new Map();
  for (const f of files.filter(f => /a4tw-\d{8}\.csv$/.test(f))) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { const t = Date.parse(r.hour_end_utc), v = n(r.temp_c), h = n(r.rh_pct), w = n(r.ws_ms); if (!isFinite(t)) continue;
    const k = `${r.station_id}|${t}`, x = vv => !drop(r.station_id, vv, t);
    if (isFinite(v) && x('t2')) T.set(k, v); if (isFinite(h) && h > 0 && h <= 100 && x('rh')) RH.set(k, h); if (isFinite(w) && w >= 0 && w < 40 && x('ws')) WS.set(k, w); }
  for (const f of files.filter(f => /rainobs-\d{8}\.csv$/.test(f))) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { if (r.kind !== 'a4t') continue; const t = Date.parse(r.hour_end_utc), rd = n(r.radar_mmh), v = isFinite(rd) ? rd : n(r.gsmap_fine); if (isFinite(t) && isFinite(v)) R.set(`${r.station_id}|${t}`, v); }   // truth: the gauge-adjusted radar where a radar sees the station (column radar_mmh, from Oct 2026), GSMaP otherwise
  return { T, R, RH, WS, files };
}
const rain6 = (R, id, tEnd) => { let s = 0, k = 0; for (let t = tEnd - 5 * HOUR; t <= tEnd; t += HOUR) { const v = R.get(`${id}|${t}`); if (v != null) { s += v; k++; } } return k >= 4 ? s * 6 / k : NaN; };

// training rows for both variables from the forecast logs; meta: Map(id → {lat, lon}); prefix: the log of the IFS weather 'wxf'
// (default) or of AIFS ENS 'wxfai' (same columns, the *_ecmwf columns holding the AIFS values): same rows, same experts, own store
export const wxfRe = prefix => new RegExp(`(^|/)${prefix}-(\\d{4})(\\d{2})(\\d{2})T(\\d{2})\\.csv$`);
export async function loadWxDataset(histDir, meta, { from = 0, to = Infinity, prefix = 'wxf', drop } = {}) {
  const { T, R, RH, WS, files } = await loadWxObs(histDir, drop), wxf = files.filter(f => wxfRe(prefix).test(f)).sort(), fc1 = new Map(), fc1h = new Map(), fc1w = new Map(), all = [];
  for (const f of wxf) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { r._tI = Date.parse(r.issued_utc); r._tV = Date.parse(r.valid_utc); all.push(r);
    if (r.lead_h === '1') { const k = `${r.station_id}|${r._tV}`; fc1.set(k, n(r.t2_down)); fc1h.set(k, n(r.rh_ecmwf)); fc1w.set(k, n(r.ws_ecmwf)); } }
  const t2 = [], pr = [], rh = [], ws = [];
  for (const r of all) {
    const tV = r._tV, tI = r._tI; if (!(tV >= from && tV < to)) continue;
    const m = meta.get(r.station_id); if (!m) continue;
    const o = { lead: +r.lead_h, tValid: tV, lat: m.lat, lon: m.lon, elev: n(r.elev_m), t2: n(r.t2_down), t2e: n(r.t2_ecmwf), pr: isFinite(n(r.pr_fine)) ? n(r.pr_fine) : n(r.pr_ecmwf) };   // '' (missing) must fall back too, not only null
    const oT = T.get(`${r.station_id}|${tI - HOUR}`), fT = fc1.get(`${r.station_id}|${tI - HOUR}`);
    o.oT2 = oT; o.lastErr = oT != null && fT != null ? oT - fT : NaN;
    o.obsLast = R.get(`${r.station_id}|${tI - 2 * HOUR}`); o.obs6 = rain6(R, r.station_id, tI - 2 * HOUR);
    const base = { tValid: tV, tIssue: tI, id: r.station_id, lead: o.lead, hloc: hloc(tV) };
    const yt = T.get(`${r.station_id}|${tV}`);
    if (yt != null && isFinite(o.t2)) t2.push({ ...base, x: t2Features(o), y: yt - o.t2 });
    const yr = R.get(`${r.station_id}|${tV}`), pf = n(r.pr_fine);
    if (yr != null && isFinite(pf)) pr.push({ ...base, x: prFeatures({ ...o, pr: pf }), y: lnr(yr) - lnr(pf) });
    // humidity and wind (columns from 4 Dec 2026; older logs have none)
    const kP = `${r.station_id}|${tI - HOUR}`, oH = RH.get(kP), fH = fc1h.get(kP), oW = WS.get(kP), fW = fc1w.get(kP);
    o.rh = n(r.rh_ecmwf); o.oRH = oH; o.lastErrRH = oH != null && isFinite(fH) ? oH - fH : NaN;
    o.ws = n(r.ws_ecmwf); o.ws100 = n(r.ws100_ecmwf); o.oWS = oW; o.lastErrWS = oW != null && isFinite(fW) ? oW - fW : NaN;
    const yh = RH.get(`${r.station_id}|${tV}`); if (yh != null && isFinite(o.rh)) rh.push({ ...base, x: rhFeatures(o), y: yh - o.rh });
    const yw = WS.get(`${r.station_id}|${tV}`); if (yw != null && isFinite(o.ws)) ws.push({ ...base, x: wsFeatures(o), y: yw - o.ws });
  }
  const ok = a => a.filter(r => isFinite(r.y));
  return { t2: ok(t2), pr: ok(pr), rh: ok(rh), ws: ok(ws) };
}

// 2-year store per variable and Thai season (same layout idea as the PM2.5 store)
export async function storeWxDay(dir, varName, names, rows, dayStart, gzip) {
  const day = rows.filter(r => r.tValid >= dayStart && r.tValid < dayStart + 864e5); if (!day.length) return 0;
  let s = 777; const rr = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const keep = day.length > WXML.maxPerDay ? day.filter(() => rr() < WXML.maxPerDay / day.length) : day;
  const sea = seasonOf(dayStart + 12 * HOUR), dname = new Date(dayStart + 7 * HOUR).toISOString().slice(0, 10).replace(/-/g, '');
  const d = path.join(dir, 'wx', varName, sea.id); await fs.mkdir(d, { recursive: true });
  const head = ['tValid', 'id', 'lead', 'hloc', 'y', ...names].join(',');
  await fs.writeFile(path.join(d, `train-${dname}.csv.gz`), gzip(head + '\n' + keep.map(r => [r.tValid, r.id, r.lead, r.hloc, +r.y.toFixed(4), ...r.x.map(v => isFinite(v) ? +v.toFixed(4) : '')].join(',')).join('\n') + '\n'));
  // drop files older than the keep period
  const cut = new Date(dayStart - WXML.keepDays * 864e5 + 7 * HOUR).toISOString().slice(0, 10).replace(/-/g, '');
  for (const e of await fs.readdir(path.join(dir, 'wx', varName), { withFileTypes: true }).catch(() => [])) if (e.isDirectory())
    for (const f of await fs.readdir(path.join(dir, 'wx', varName, e.name))) { const m = /train-(\d{8})/.exec(f); if (m && m[1] < cut) await fs.unlink(path.join(dir, 'wx', varName, e.name, f)); }
  return keep.length;
}
// drop(id, v, tValid): rows of measurements the weather sensor check leaves out (scripts/wxqc.mjs wxqcSeasonDrop), so rows stored before a
// sensor was flagged do not keep training the season expert (owner, 9 Dec 2026; backtest 19 Nov-8 Dec, temperature: RMSE 1.217 -> 1.157 °C)
export async function loadWxSeason(dir, varName, names, t, gunzip, before = Infinity, drop = () => false) {
  const cur = seasonOf(t), rows = [], days = new Set(), base = path.join(dir, 'wx', varName);
  for (const e of await fs.readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !e.name.startsWith(cur.name + '-')) continue;
    for (const f of await fs.readdir(path.join(base, e.name))) {
      if (!/^train-\d{8}\.csv\.gz$/.test(f)) continue;
      const [head, ...lines] = gunzip(await fs.readFile(path.join(base, e.name, f))).toString('utf8').trim().split('\n'), h = head.split(','), col = names.map(k => h.indexOf(k));
      for (const l of lines) { const v = l.split(','), tV = +v[0]; if (!(tV < before) || drop(v[1], varName, tV)) continue;
        rows.push({ tValid: tV, id: v[1], lead: +v[2], hloc: +v[3], y: +v[4], x: col.map(c => (c < 0 || v[c] === '' ? NaN : +v[c])) }); days.add(f); }
    }
  }
  return { season: cur.id, days: days.size, rows };
}

/** daily check of a candidate correction (humidity 'rh', wind 'ws'): the logged ECMWF value (<v>_ecmwf) and the corrected one (<v>_ml)
 *  of the last `days` days against the measurement of the valid hour (a4tw-*.csv), on the same station-hours. It would pass with a
 *  lower RMSE and no larger absolute bias over >= 2000 pairs from >= 7 days. */
export async function wxCandCheck(histDir, v, dayEnd, days = 14, prefix = 'wxf', drop) {
  const { RH, WS, files } = await loadWxObs(histDir, drop), truth = v === 'rh' ? RH : WS, from = dayEnd - days * 864e5, eF = [], eM = [], dset = new Set();
  for (const f of files.filter(f => wxfRe(prefix).test(f))) { const m = wxfRe(prefix).exec(f), tI = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5]); if (tI < from - 2 * 864e5 || tI >= dayEnd) continue;
    for (const r of parseCSV(await fs.readFile(f, 'utf8'))) { const tV = Date.parse(r.valid_utc); if (!(tV >= from && tV < dayEnd)) continue;
      const y = truth.get(`${r.station_id}|${tV}`), a = n(r[v + '_ecmwf']), b = n(r[v + '_ml']); if (y == null || !isFinite(a) || !isFinite(b)) continue;
      eF.push(a - y); eM.push(b - y); dset.add(new Date(tV + 7 * HOUR).toISOString().slice(0, 10)); } }   // Thai days, as the window is (UTC dates can read one day more)
  const rmse = e => (e.length ? Math.sqrt(e.reduce((s, x) => s + x * x, 0) / e.length) : NaN), bias = e => (e.length ? e.reduce((s, x) => s + x, 0) / e.length : NaN), r2 = x => +x.toFixed(3);
  const c = { var: v, days, n: eF.length, nDays: dset.size, rmse_f: r2(rmse(eF)), rmse_m: r2(rmse(eM)), bias_f: r2(bias(eF)), bias_m: r2(bias(eM)) };
  return { ...c, ok: c.n >= 2000 && c.nDays >= 7 && c.rmse_m < c.rmse_f && Math.abs(c.bias_m) <= Math.abs(c.bias_f) };
}
