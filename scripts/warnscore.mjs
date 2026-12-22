// Daily score of the warnings at the Air4Thai hourly stations (owner, 2 Dec 2026): logged only, it changes nothing published.
//
// Case: one station and one issue a day (the run issued at WARN.issueHourUTC, 06:28 Thai time; 06:40 until 2 Dec 2026), over the next WARN.aheadH hours.
// Event: the measured 24-h running mean (>= 18 of 24 hours) goes above 37.5 µg/m³, or an hour above 75, in that window.
// Warned:  the station forecast passes the page's rule: the forecast 24-h mean (blend24Pub, the series after the climatology blend and, from 17 Dec 2026, the long-lead correction ll,
//          where the log has it; else blend24ML at the logged leads 24 and 48 h; without it blend24A, else blend24: the series the
//          page shows) above 37.5, or a logged hourly forecast (correctedPub, else correctedML, else correctedA, else corrected) above 75. The page applies the rule to every hour; the logs keep leads
//          1, 3, 6, 12, 24 and 48 h only, so the hourly part is under-sampled here. The page's 24-h part is the higher of that mean
//          and the running 24-h mean of the published hourly series (seriesStats in index.html), and the latter alone at a station
//          with no fresh 24-h mean of its own at issue (blend24 columns empty: 531 of the 4,192 rows at 24 / 48 h of the 23 UTC
//          issues of 1-21 Dec 2026, which counted as "not warned"). From 22 Dec 2026 the log has that mean at leads 24 and 48 h
//          (mean24Pub) and it is taken too; rows logged before stay as they were, so the 30-day score changes over a month.
// Watch:   the same with the 24-h mean above WARN.watch (32.5), the page's watch list.
// Compared with persistence (the measured 24-h mean at issue above 37.5, the page's "measured" bell) and raw CAMS (cams24 / cams_raw).
// Scores: hits, misses, false alarms, POD = hits / events, FAR = false / warned, CSI = hits / (hits + misses + false).
import fs from 'node:fs/promises';
import { listFiles, parseCSV, fileDay } from './ml2.mjs';

const HOUR = 3600e3;
export const WARN = { std: 37.5, hour: 75, watch: 32.5, issueHourUTC: 23, aheadH: 48, days: 30, minHours: 36 };

const score = (cases, k) => { let h = 0, m = 0, f = 0; for (const c of cases) { const p = c[k]; if (p && c.ev) h++; else if (!p && c.ev) m++; else if (p) f++; }
  return { warned: h + f, hits: h, missed: m, false: f, POD: +(h / Math.max(1, h + m)).toFixed(2), FAR: +(f / Math.max(1, h + f)).toFixed(2), CSI: +(h / Math.max(1, h + m + f)).toFixed(2) }; };

/** obs: Map "id|t" → µg/m³ (hour-ending means, spike-checked). Cases issued in the `days` days before dayEnd. */
export async function warnScore(histDir, dayEnd, obs, par = WARN) {
  const from = dayEnd - par.days * 864e5, byIssue = new Map();
  const files = (await listFiles(histDir)).filter(f => /fcst-\d{8}T\d{2}\.csv$/.test(f) && fileDay(f) >= from - 864e5 && fileDay(f) < dayEnd);
  for (const f of files) {
    const m = /fcst-(\d{4})(\d{2})(\d{2})T(\d{2})/.exec(f); if (+m[4] !== par.issueHourUTC) continue;
    for (const r of parseCSV(await fs.readFile(f, 'utf8'))) {
      if (r.obs_basis !== 'h' || !String(r.station_id).startsWith('a4t:')) continue;
      const tI = Date.parse(r.issued_utc); if (!(tI >= from && tI < dayEnd)) continue;
      const k = `${r.station_id}|${tI}`; let c = byIssue.get(k); if (!c) { c = { id: String(r.station_id), tI, f24: -1, f1: -1, c24: -1, c1: -1 }; byIssue.set(k, c); }
      const L = +r.lead_h, num = x => x === '' || x == null ? NaN : +x, pick = (...x) => { for (const v of x) { const n = num(v); if (Number.isFinite(n)) return n; } return NaN; };
      // the published series, as the page takes it (sCorr / sFc24) and as accuracy.mjs and perf.mjs score it: the learned correction
      // where there is one (after the climatology blend where the log has it: correctedPub / blend24Pub, from 7 Dec 2026; with the long-lead correction ll from 17 Dec 2026), else the
      // assimilated chain, else the Kalman one (a model whose correction has not earned weight yet,
      // GEOS-FP in its first days, has empty ML columns: its warnings would all count as "not warned")
      if (L === 24 || L === 48) { const a = pick(r.blend24Pub, r.blend24ML, r.blend24A, r.blend24), m = num(r.mean24Pub), b = num(r.cams24); if (a > c.f24) c.f24 = a; if (m > c.f24) c.f24 = m; if (b > c.c24) c.c24 = b; }
      const a = pick(r.correctedPub, r.correctedML, r.correctedA, r.corrected), b = num(r.cams_raw); if (a > c.f1) c.f1 = a; if (b > c.c1) c.c1 = b;
    }
  }
  const mean24 = (id, t) => { let s = 0, n = 0; for (let q = 0; q < 24; q++) { const v = obs.get(`${id}|${t - q * HOUR}`); if (v != null) { s += v; n++; } } return n >= 18 ? s / n : null; };
  const cases = [];
  for (const c of byIssue.values()) {
    let n = 0, ev = false;
    for (let t = c.tI + HOUR; t <= c.tI + par.aheadH * HOUR; t += HOUR) { const v = obs.get(`${c.id}|${t}`); if (v == null) continue; n++;
      if (v > par.hour) ev = true; const m = mean24(c.id, t); if (m != null && m > par.std) ev = true; }
    if (n < par.minHours) continue;   // too few measured hours to know
    const now24 = mean24(c.id, Math.floor(c.tI / HOUR) * HOUR); if (now24 == null) continue;
    cases.push({ ev, warn: c.f24 > par.std || c.f1 > par.hour, watch: c.f24 > par.watch || c.f1 > par.hour, pers: now24 > par.std,
      page: c.f24 > par.std || c.f1 > par.hour || now24 > par.std, cams: c.c24 > par.std || c.c1 > par.hour });
  }
  return { days: par.days, cases: cases.length, events: cases.filter(c => c.ev).length,
    warn: score(cases, 'warn'), watch: score(cases, 'watch'), page: score(cases, 'page'), persistence: score(cases, 'pers'), cams: score(cases, 'cams') };
}
