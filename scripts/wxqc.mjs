// Automatic check of the Air4Thai weather sensors (owner, 8 Dec 2026: "exclude while abnormal, bring back once normal"; replaces the
// hand list of #288). Each station and variable (2-m temperature t2, relative humidity rh, wind speed ws; the wind direction goes
// out with the speed) is judged once per Thai day, on the hours of that day against the ECMWF value of the hour that the pipeline
// itself forecast one hour before (lead 1 h of fcst-*.csv: t2, rh, ws10). A day needs WXQC.minN such pairs, else it is not judged.
// A day is 'bad' when the sensor does something no siting explains, 'clean' when it is well inside what the sound sensors do, and
// 'mid' in between (counts as neither). A variable is left out once 2 of its last 3 judged days are bad, and brought back once its
// last 3 judged days are all clean (hysteresis: a sensor near a limit does not flip every day). The state rides in state.json
// (state.wxqc, shared by the models: the measurements are the same).
//
// Measures, from the faults found on the archive of 3 Nov - 8 Dec 2026 (analysis in the PR of this file):
//   b   mean(measured − ECMWF)                    gross offsets: humidity 7-12 % (a4t:69t), 24-37 % (a4t:53t); wind 5-10 m/s at night (a4t:69t)
//   rr  daily range measured / daily range ECMWF  a damped daily cycle (a4t:106t temperature, 3-4 °C a day where the stations around
//       (ECMWF range floored at 2 °C)             have 9-12 °C)
//   mx  daily max measured − daily max ECMWF      a sensor heated by the sun (a4t:97t, up to 45 °C on 3-25 Nov)
//   run longest run of identical hourly values    a stuck sensor (a4t:19t wind 1.0 m/s from 0° for days; a4t:106t 14 m/s on 5-7 Nov);
//                                                 not counted for humidity >= 98 % or wind <= 0.5 m/s, which sound sensors repeat
// A pure offset with an intact daily cycle is not judged a fault below WXQC.bad.t2.absB: against ECMWF alone it cannot be told from
// ECMWF's own orography (+3.1 °C at a4t:106t) or an urban site (a4t:36t, a4t:105t: daily offsets to 5.8 °C). On the archive a bad-day
// limit of 5.5 °C would also have caught a4t:96t (16 of its 20 judged days) with no other station flagged, but 5.0 already flags
// a4t:105t and a4t:36t (26 station-days): too close to sound sensors, so such offsets go through WXQC_REF below instead.
import fs from 'node:fs/promises';
import path from 'node:path';

const HOUR = 3600e3;
export const WXQC = {
  minN: 18, past: 3, flagBad: 2, restoreClean: 3,
  keepDays: 730,           // closed periods kept as long as the weather-ML season store (mlwx WXML.keepDays), whose old rows they filter (was 40 until 9 Dec 2026)
  judgedFrom: '2026-11-03', // first Thai day the check could judge (its seed of 8 Dec 2026 read the history branch, which keeps 35 days)
  ecRangeMin: { t2: 2 },
  bad:   { t2: { rrBelow: 0.5, mxAbove: 9, absB: 8, run: 12 }, rh: { absB: 30, run: 12 }, ws: { bAbove: 3, run: 12 } },
  clean: { t2: { rrMin: 0.6, mxMax: 7, absB: 6, run: 6 },      rh: { absB: 20, run: 6 },  ws: { bMax: 2, run: 6 } },
};
export const VARS = ['t2', 'rh', 'ws'];
export const thaiDay = tEnd => new Date(tEnd - HOUR + 7 * HOUR).toISOString().slice(0, 10);   // the Thai date of the hour ending at tEnd
const dayStart = d => Date.parse(d + 'T00:00:00+07:00');
const runCounts = (v, x) => !(v === 'rh' && x >= 98) && !(v === 'ws' && x <= 0.5);

/** statistics of one station-variable-day. hours: [[tEnd, measured, ecmwf|null], ...] (any order) */
export function dayStats(v, hours) {
  const H = [...hours].sort((a, b) => a[0] - b[0]), P = H.filter(h => Number.isFinite(h[1]) && Number.isFinite(h[2]));
  let run = 0, best = 0, prev = null;
  for (const [, o] of H) { if (!Number.isFinite(o)) { prev = null; run = 0; continue; } run = prev === o && runCounts(v, o) ? run + 1 : 1; prev = o; if (runCounts(v, o)) best = Math.max(best, run); }
  if (P.length < WXQC.minN) return { n: P.length, run: best };
  const n = P.length, o = P.map(p => p[1]), e = P.map(p => p[2]), mo = o.reduce((a, x) => a + x, 0) / n, me = e.reduce((a, x) => a + x, 0) / n;
  let so = 0, se = 0, soe = 0; for (let i = 0; i < n; i++) { so += (o[i] - mo) ** 2; se += (e[i] - me) ** 2; soe += (o[i] - mo) * (e[i] - me); }
  const rg = a => Math.max(...a) - Math.min(...a), r3 = x => Math.round(x * 1000) / 1000;
  return { n, b: r3(mo - me), r: so > 0 && se > 0 ? r3(soe / Math.sqrt(so * se)) : null, rr: r3(rg(o) / Math.max(rg(e), WXQC.ecRangeMin[v] ?? 1e-9)),
    mx: r3(Math.max(...o) - Math.max(...e)), run: best };
}
/** 'bad' | 'clean' | 'mid' | null (not judged) */
export function verdict(v, s, par = WXQC) {
  if (!s || s.n < par.minN) return null;
  const B = par.bad[v], C = par.clean[v];
  if (v === 't2') {
    if (s.rr < B.rrBelow || s.mx > B.mxAbove || Math.abs(s.b) > B.absB || s.run >= B.run) return 'bad';
    return s.rr >= C.rrMin && s.mx <= C.mxMax && Math.abs(s.b) <= C.absB && s.run < C.run ? 'clean' : 'mid'; }
  if (v === 'rh') {
    if (Math.abs(s.b) > B.absB || s.run >= B.run) return 'bad';
    return Math.abs(s.b) <= C.absB && s.run < C.run ? 'clean' : 'mid'; }
  if (s.b > B.bAbove || s.run >= B.run) return 'bad';
  return s.b <= C.bMax && s.run < C.run ? 'clean' : 'mid';
}

/** records the verdict of one day and updates the status. Q: state.wxqc. Returns 'flagged' | 'restored' | null. Days are taken in order;
 *  a day already recorded is ignored. */
export function step(Q, id, v, day, vd, s = null, par = WXQC) {
  if (!vd) return null;
  const k = `${id}|${v}`, H = ((Q.days ||= {})[k] ||= []);
  if (H.some(h => h[0] >= day)) return null;
  H.push([day, vd, s ? [s.b, s.rr, s.mx, s.run] : null]); while (H.length > 7) H.shift();
  const last = H.slice(-par.past), out = (Q.out ||= {});
  if (!out[k] && last.filter(h => h[1] === 'bad').length >= par.flagBad) {
    out[k] = { since: dayStart(last.find(h => h[1] === 'bad')[0]) }; return 'flagged'; }
  if (out[k] && last.length >= par.restoreClean && last.every(h => h[1] === 'clean')) {
    (Q.periods ||= []).push([id, v, out[k].since, dayStart(day) + 864e5]); delete out[k]; return 'restored'; }
  return null;
}
export function prune(Q, now, par = WXQC) { Q.periods = (Q.periods || []).filter(p => p[3] > now - par.keepDays * 864e5); }

// Variables found faulty against an independent reference station, left out at all times whatever the daily verdicts say (owner,
// 8 Dec 2026). Each entry names the reference and the evidence; remove it by hand once the sensor is repaired and agrees with the
// reference again. The automatic check keeps judging these variables (its verdicts are in state.wxqc.days).
export const WXQC_REF = {
  'a4t:96t': {   // Le Thai Community Park, Sukhothai (17.006N 99.819E); reference TMD synoptic station Sukhothai, WMO 48376, about 11 km, both lowland (SYNOP via Ogimet, 3 Nov - 8 Dec 2026)
    t2: '451 hours: -6.26 C against TMD (RMSE 6.36, r 0.95), -5.2 to -7.4 C at every local hour; daily min and max both about 6 C lower every day (7 Dec: TMD 21.3/36.4, 96t 15.0/28.4)',
    rh: '308 hours: -16.2 % against TMD (RMSE 18.4, r 0.88) although 6 C colder, so a dewpoint about 10 C below TMD (13.7 vs 23.7 C) 11 km apart on flat ground: physically impossible; wind agrees (+0.38 m/s, RMSE 0.75) and is kept',
  },
};
/** (id, v, tEnd) -> true when that measurement is left out: while flagged (from the first bad day of the flag) and in the closed
 *  periods kept WXQC.keepDays (older archives read by the weather ML and the scores), and always for the entries of WXQC_REF.
 *  v 'wd' follows 'ws'. */
export function wxqcDrop(Q, ref = WXQC_REF) {
  const out = Q?.out || {}, per = Q?.periods || [];
  return (id, v, t) => { const k = v === 'wd' ? 'ws' : v, o = out[`${id}|${k}`];
    if (ref[id]?.[k]) return true;
    if (o && t > o.since) return true;
    for (const p of per) if (p[0] === id && p[1] === k && t > p[2] && t <= p[3]) return true;
    return false; };
}
/** the drop function for the weather-ML season store (rows kept 2 years, from 7 Oct 2026): wxqcDrop, and before WXQC.judgedFrom, which
 *  the check never judged, every row of a station-variable the check has flagged at any time (now, in a kept period, or WXQC_REF).
 *  Owner, 9 Dec 2026; backtest of the season temperature expert on 10 days 19 Nov - 8 Dec: RMSE 1.217 -> 1.157 °C, bias +0.053 -> +0.002. */
export function wxqcSeasonDrop(Q, ref = WXQC_REF, par = WXQC) {
  const d = wxqcDrop(Q, ref), from = Date.parse(par.judgedFrom + 'T00:00:00+07:00');
  const known = new Set([...Object.keys(Q?.out || {}), ...(Q?.periods || []).map(p => `${p[0]}|${p[1]}`)]);
  return (id, v, t) => { const k = v === 'wd' ? 'ws' : v; return d(id, v, t) || (t < from && known.has(`${id}|${k}`)); };
}
/** a measured-weather object {ws, wd, t2, rh} with the left-out variables set to null; null when nothing is left */
export function cleanWx(drop, id, t, w) {
  if (!w) return w; let o = w;
  for (const k of ['ws', 'wd', 't2', 'rh']) if (w[k] != null && drop(id, k, t)) { if (o === w) o = { ...w }; o[k] = null; }
  return o === w || Object.values(o).some(x => x != null) ? o : null;
}

// ------------------------------------------------------------------ inputs from the logs
const parseLines = txt => { const [head, ...lines] = txt.trim().split('\n'); return { h: (head || '').split(','), lines }; };
async function listFiles(dir) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name)).catch(() => [])) out.push(path.join(dir, e.name, f));
  return out; }
/** ECMWF of the hour at the Air4Thai stations, as forecast one hour before (fcst-*.csv lead 1 h): Map "id|tEnd" -> {t2, rh, ws} */
export async function loadEcLead1(histDir, from, to) {
  const ec = new Map(), re = /fcst-(\d{4})(\d{2})(\d{2})T(\d{2})\.csv$/;
  for (const f of await listFiles(histDir)) { const m = re.exec(f); if (!m) continue; const tI = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]);
    if (tI + HOUR <= from || tI + HOUR > to) continue;
    const { h, lines } = parseLines(await fs.readFile(f, 'utf8')), c = k => h.indexOf(k), iS = c('station_id'), iL = c('lead_h'), iV = c('valid_utc'), iT = c('t2'), iR = c('rh'), iW = c('ws10');
    if (iT < 0 || iL < 0) continue;
    for (const l of lines) { if (!l.includes(',a4t:')) continue; const x = l.split(','); if (x[iL] !== '1') continue;
      const num = i => (i < 0 || x[i] === '' || x[i] === undefined ? null : +x[i]);
      ec.set(`${x[iS]}|${Date.parse(x[iV])}`, { t2: num(iT), rh: num(iR), ws: num(iW) }); } }
  return ec;
}
/** the measured weather of the archive (a4tw-*.csv): Map id -> [[tEnd, {t2, rh, ws}], ...] */
export async function loadA4tw(histDir, from = 0, to = Infinity) {
  const out = new Map();
  for (const f of (await listFiles(histDir)).filter(f => /a4tw-\d{8}\.csv$/.test(f)).sort()) { const { h, lines } = parseLines(await fs.readFile(f, 'utf8')), c = k => h.indexOf(k);
    for (const l of lines) { const x = l.split(','), t = Date.parse(x[c('hour_end_utc')]); if (!(t > from && t <= to)) continue;
      const num = k => (x[c(k)] === '' || x[c(k)] === undefined ? null : +x[c(k)]), id = x[c('station_id')];
      if (!out.has(id)) out.set(id, []); out.get(id).push([t, { t2: num('temp_c'), rh: num('rh_pct'), ws: num('ws_ms') }]); } }
  return out;
}
/** judges the complete Thai days of obs (Map id -> [[tEnd, {t2, rh, ws}], ...]) not judged yet, in date order, up to lastDay.
 *  Returns the events [{id, v, ev, day, s}]. */
export function judgeDays(Q, obs, ec, lastDay, par = WXQC) {
  const byDay = new Map();
  for (const [id, rows] of obs) for (const [t, w] of rows) { if (!w) continue; const d = thaiDay(t); if (d > lastDay) continue;
    for (const v of VARS) { if (w[v] == null || !Number.isFinite(w[v])) continue; const k = `${d}|${id}|${v}`; if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push([t, w[v], ec.get(`${id}|${t}`)?.[v] ?? null]); } }
  const ev = [];
  for (const k of [...byDay.keys()].sort()) { const [d, id, v] = k.split('|');
    const s = dayStats(v, byDay.get(k)), e = step(Q, id, v, d, verdict(v, s, par), s, par); if (e) ev.push({ id, v, ev: e, day: d, s }); }
  return ev;
}
/** the drop function of the state file (data/state.json) for the scripts run after the pipeline (perf.mjs, aifs_score.mjs); keeps
 *  everything when the file or the check is missing */
export async function dropFromStateFile(file) {
  try { return wxqcDrop(JSON.parse(await fs.readFile(file, 'utf8')).wxqc); } catch { return () => false; }
}
