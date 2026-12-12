// Diurnal shape correction of the published station forecast (owner, 2 Dec 2026).
//
// The published PM2.5 forecast at the Air4Thai hourly stations misses the evening rise: 10 Nov – 1 Dec 2026, leads 1–48 h, it
// was 2.7–3.8 µg/m³ low at 19–23 h Thai time and nearly unbiased at 12–16 h. This step reshapes each station's day only: from the
// last DIURNAL.winDays days of logged forecasts and measurements it learns, in log space y = ln(obs+1) − ln(forecast+1),
//   G[h]   — the mean shape over all stations by Thai hour, with each hour's mean shrunk (k) and the day's mean removed,
//   S[b]   — each station's own 3-h block shape (its own mean over the window removed), shrunk to G with weight n / (n + 4k),
// and multiplies the forecast at leads 1–DIURNAL.maxLeadH h by exp(scale · shape). The daily mean of a station is not moved, so
// the step can raise the evening without raising the whole day.
//
// Walk-forward backtest on the logs (issue days 17 Nov – 2 Dec 2026, trained each day only on hours measured before its first
// issue, 195,708 station-hours, 10,018 at >= 37.5 µg/m³): RMSE 8.17 → 7.92, hours >= 37.5 caught 1440 → 1741, false-alarm share
// 45.6 → 42.4 %; evening (18–23 h) RMSE 10.60 → 10.16, false alarms 45.8 → 44.5 %. Better in both halves of the period and at
// leads 1–6, 7–24 and 25–48 h. scale 0.5 was chosen from five variants tried in that test (scale 1 caught more, 2174, but raised
// the evening false-alarm share to 47.4 %), so the daily check below decides whether it is published.
//
// Daily check (diurnalCheck): a walk-forward replay over the last checkDays days of logs, each issue with the fit its run really
// had (refitted once a day at the daily learning, from 04:00 Thai time, on the hours before that Thai midnight; 2 Dec 2026: the
// replay had given the issues of 00–03 h Thai time the fit of the coming refit, a day newer than a run has). Published only while
// it is better than the forecast without it by highScore in scripts/ml2.mjs (ETS above 37.5 µg/m³ higher beyond chance, RMSE no
// larger, bias no further from 1; owner, 12 Dec 2026). The forecast without the step is logged (correctedPreDS), so the fit and the check always start from it, never from its own output.
import fs from 'node:fs/promises';
import { highScore, listFiles, parseCSV, fileDay } from './ml2.mjs';

const HOUR = 3600e3, ln1 = x => Math.log(Math.max(0, x) + 1);
export const DIURNAL = { winDays: 14, k: 20, scale: 0.5, maxLeadH: 48, checkDays: 14, thr: 37.5, minRows: 20000, minHigh: 50, fitHourTH: 4 };   // fitHourTH: the Thai hour from which update.mjs runs the daily learning (and this refit)
const hourTH = t => new Date(t + 7 * HOUR).getUTCHours();

/** rows: [{ id, tV, f, o }] (f: forecast without this step, o: measured). Returns the fitted shape { G: [24], S: { id: [[r, n] × 8] } }. */
export function fitShape(rows, par = DIURNAL) {
  const gs = new Array(24).fill(0), gn = new Array(24).fill(0), st = new Map();
  for (const r of rows) {
    const y = ln1(r.o) - ln1(r.f), h = hourTH(r.tV), b = (h / 3) | 0; gs[h] += y; gn[h]++;
    let s = st.get(r.id); if (!s) { s = { sum: 0, n: 0, bs: new Array(8).fill(0), bn: new Array(8).fill(0) }; st.set(r.id, s); }
    s.sum += y; s.n++; s.bs[b] += y; s.bn[b]++;
  }
  const g = gs.map((s, h) => s / (gn[h] + par.k)), gm = g.reduce((a, v) => a + v, 0) / 24, G = g.map(v => +(v - gm).toFixed(5));
  const S = {}; for (const [id, s] of st) { const mu = s.sum / s.n; S[id] = s.bs.map((sum, b) => [+(sum - s.bn[b] * mu).toFixed(4), s.bn[b]]); }
  return { G, S };
}

/** log multiplier at a station and valid time (0 without a fit) */
export function shapeAt(fit, id, tV, par = DIURNAL) {
  if (!fit) return 0; const h = hourTH(tV), gh = fit.G[h] || 0, c = fit.S[id]?.[(h / 3) | 0];
  const m = c ? gh + (c[0] - c[1] * gh) / (c[1] + 4 * par.k) : gh;
  return par.scale * m;
}
export const applyShape = (fit, id, tV, f, par = DIURNAL) => f == null ? f : Math.round(Math.max(0, (f + 1) * Math.exp(shapeAt(fit, id, tV, par)) - 1) * 10) / 10;

/** the logged forecasts at the Air4Thai hourly stations (leads 1–maxLeadH) issued from `from` to `to`, with their measurements */
export async function loadRows(histDir, from, to, obs, par = DIURNAL) {
  const files = (await listFiles(histDir)).filter(f => /fcst-\d{8}T\d{2}\.csv$/.test(f) && fileDay(f) >= from - 864e5 && fileDay(f) < to).sort(), out = [];
  for (const f of files) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) {
    if (r.obs_basis !== 'h' || !String(r.station_id).startsWith('a4t:')) continue;
    const tI = Date.parse(r.issued_utc), tV = Date.parse(r.valid_utc), L = +r.lead_h; if (!(tI >= from && tI < to) || !(L >= 1 && L <= par.maxLeadH)) continue;
    const pre = r.correctedPreDS != null && r.correctedPreDS !== '' ? +r.correctedPreDS : r.correctedML !== '' && r.correctedML != null ? +r.correctedML : NaN;
    if (!isFinite(pre)) continue; const o = obs.get(`${r.station_id}|${tV}`); if (o == null) continue;
    out.push({ id: String(r.station_id), tI, tV, L, f: pre, o });
  }
  return out;
}

/** the fit for issues after dayEnd: rows measured in the winDays days before it */
export const fitAt = (rows, tEnd, par = DIURNAL) => fitShape(rows.filter(r => r.tV < tEnd && r.tV >= tEnd - par.winDays * 864e5), par);

/** walk-forward check over the checkDays Thai days before dayEnd; obs: Map "id|t" → µg/m³ (spike-checked).
 *  Each issue is scored with the fit its run really had: the daily learning refits at the first run from fitHourTH (04:00 Thai
 *  time, update.mjs) on the hours measured before that Thai midnight, so the issues of 00–03 h still ran on the fit of the day
 *  before (dayEnd and `from` are Thai midnights). Rows are read as far back as the real fit of the first of those days reads them. */
export async function diurnalCheck(histDir, dayEnd, obs, par = DIURNAL) {
  const from = dayEnd - par.checkDays * 864e5, rows = await loadRows(histDir, from - (par.winDays + 4) * 864e5, dayEnd, obs, par), pairs = [], fits = new Map();
  let tMin = Infinity;
  for (const r of rows) { if (r.tI < from) continue;
    const D = from + Math.floor((r.tI - par.fitHourTH * HOUR - from) / 864e5) * 864e5;   // the Thai midnight before the refit this issue ran on
    if (!fits.has(D)) fits.set(D, fitAt(rows, D, par));
    pairs.push([r.o, r.f, applyShape(fits.get(D), r.id, r.tV, r.f, par), r.tV]); tMin = Math.min(tMin, r.tI); }
  const k = highScore(pairs, par.thr), spanD = isFinite(tMin) ? (dayEnd - tMin) / 864e5 : 0;
  const decided = spanD >= par.checkDays - 1 && k.n >= par.minRows && k.high >= par.minHigh;
  return { days: par.checkDays, spanD: +spanD.toFixed(1), ...k, decided, ok: decided && k.better };
}
