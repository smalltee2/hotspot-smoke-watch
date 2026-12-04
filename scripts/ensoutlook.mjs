// Two-week outlook of weather that lets PM2.5 build up, SHADOW TEST (owner, 3 Dec 2026): logged only, nothing on the page.
// No model forecasts PM2.5 beyond about 5 days, and new fires cannot be foreseen; what can be foreseen up to two weeks is the
// weather that traps smoke: a low mixing layer with weak wind (poor ventilation) and no rain. Once a day this reads the ECMWF
// ensemble (IFS 0.25°, 51 members, 15 days; Open-Meteo ensemble API, no key) at one point per region of Thailand and logs, per
// region and day ahead, the share of members with a "stagnant" day, after the air stagnation index (Wang & Angell 1999, Horton
// et al. 2012): daily mean 10-m wind below OUT.wsCalm (3.2 m/s) and daily rain below OUT.rainDry (1 mm); the index's third part,
// 500-hPa wind below 13 m/s, is not offered by the ensemble API and is left out (column basis 'asi10').
// The mixing height would give the ventilation index (as the page's ventilation layer), but no ensemble on Open-Meteo has values
// for it (checked 3 Dec 2026: ECMWF IFS and AIFS, GEFS, ICON-EPS return the field empty); the 10-m and 100-m wind medians and the
// rain median are logged as well, so the scoring can also use them as continuous values.
// Written to data/history/YYYY-MM/ensout-YYYYMMDD.csv (kept on the history branch with the other logs).
// To be judged after 14–21 days (node scripts/ensoutlook.mjs --score): for each region and lead (days), whether days with a high
// stagnant share had a daily mean PM2.5 above the station climatology more often than days with a low one (hit rate, false
// alarms, against always forecasting the climatology). Shown on the page (arrows per region and day, no µg/m³) only if it helps.
// Run: node scripts/ensoutlook.mjs   (after the hourly update; at most once a day; never fails the job)
import fs from 'node:fs/promises';
import path from 'node:path';

export const OUT = { days: 15, rainDry: 1, wsCalm: 3.2, model: 'ecmwf_ifs025',
  dayHours: [0, 24],   // Thai time, inclusive start, exclusive end: the hours of the daily mean wind (the index's daily mean)
  // one point per region, inside its main populated basin (one location per region keeps the Open-Meteo calls few: the ensemble
  // answer holds 51 members and may count as several calls)
  regions: {
    north_upper: [[18.79, 98.98]],   // Chiang Mai
    north_lower: [[16.82, 100.26]],  // Phitsanulok
    northeast:   [[16.44, 102.83]],  // Khon Kaen
    central:     [[13.75, 100.50]],  // Bangkok
    west:        [[14.02, 99.53]],   // Kanchanaburi
    east:        [[13.36, 100.98]],  // Chonburi
    south:       [[7.01, 100.47]],   // Hat Yai
  } };
const H = 3600e3, VARS = 'wind_speed_10m,wind_speed_100m,precipitation', BASIS = 'asi10';

async function get(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(90e3), headers: { 'User-Agent': 'sea-haf-outlook' } });
      const t = await r.text(); if (r.ok) return JSON.parse(t); const e = new Error(`HTTP ${r.status}: ${t.slice(0, 160)}`); e.status = r.status; throw e; }
    catch (e) { if (i === tries - 1 || e.status === 400) throw e; await new Promise(r => setTimeout(r, 5000 * (i + 1))); }
  }
}
/** members of one variable from an Open-Meteo ensemble answer: [control, member01 …] */
const members = (h, v) => Object.keys(h).filter(k => k === v || k.startsWith(v + '_member')).sort().map(k => h[k]);

/** one point -> per day (Thai date) and member: { ws, w100, pr } */
export function dailyByMember(js) {
  const h = js.hourly, t = h.time.map(s => s * 1000), out = new Map();
  const w100 = members(h, 'wind_speed_100m'), w10 = members(h, 'wind_speed_10m'), pr = members(h, 'precipitation'), nM = w10.length;
  for (let j = 0; j < t.length; j++) {
    const loc = new Date(t[j] + 7 * H), day = loc.toISOString().slice(0, 10), hr = loc.getUTCHours(), inDay = hr >= OUT.dayHours[0] && hr < OUT.dayHours[1];
    // rain at a time stamp is the sum of the hour before it (Open-Meteo): it belongs to the Thai day of t − 1 h (as longrange.mjs)
    const dayR = new Date(t[j] - H + 7 * H).toISOString().slice(0, 10), mk = () => Array.from({ length: nM }, () => ({ w1: 0, n1: 0, ws: 0, nw: 0, pr: 0, np: 0 }));
    if (!out.has(day)) out.set(day, mk()); if (!out.has(dayR)) out.set(dayR, mk());
    const D = out.get(day), DR = out.get(dayR);
    for (let m = 0; m < nM; m++) { const a = D[m];
      const p = pr[m]?.[j]; if (p != null) { DR[m].pr += p; DR[m].np++; }
      if (!inDay) continue;
      const u = w10[m]?.[j]; if (u != null) { a.ws += u; a.nw++; }
      const v = w100[m]?.[j]; if (v != null) { a.w1 += v; a.n1++; } }
  }
  const res = new Map();
  for (const [day, D] of out) { if (D[0].np < 20 || D[0].nw < 20) continue;   // a day only partly inside the forecast
    res.set(day, D.map(a => ({ w100: a.n1 ? a.w1 / a.n1 : NaN, ws: a.nw ? a.ws / a.nw : NaN, pr: a.pr }))); }
  return res;
}
export const stagnant = d => d.ws < OUT.wsCalm && d.pr < OUT.rainDry;
const med = a => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : NaN; };

async function fetchPoint([la, lo], vars) {   // (the earlier 'vi' / 'ws' bases: ensout files of 3 Dec 2026 only)
  const u = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${la}&longitude=${lo}&hourly=${vars}&models=${OUT.model}` +
    `&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT&forecast_days=${OUT.days}`;
  return get(u);
}

async function main() {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), hist = path.join(ROOT, 'data', 'history');
  if (process.argv[2] === '--score') return console.log('ensemble outlook: scoring is written when the test is judged (after 14–21 days of logs)');
  const now = Date.now(), today = new Date(now + 7 * H).toISOString().slice(0, 10), dir = path.join(hist, today.slice(0, 7));
  const outF = path.join(dir, `ensout-${today.replace(/-/g, '')}.csv`);
  const old = await fs.readFile(outF, 'utf8').catch(() => null);   // written today already (a file of an earlier basis is rewritten)
  if (old && old.trimEnd().endsWith(',' + BASIS)) return console.log(`ensemble outlook: already written today (${today})`);
  const rows = [], issued = new Date(now).toISOString().slice(0, 13) + ':00Z';
  for (const [reg, pts] of Object.entries(OUT.regions)) {
    const per = [];
    for (const p of pts) {
      per.push(dailyByMember(await fetchPoint(p, VARS)));
      await new Promise(r => setTimeout(r, 1500));
    }
    const days = [...per[0].keys()].filter(d => d > today && per.every(m => m.has(d)));
    for (const d of days) {
      const all = per.flatMap(m => m.get(d)), share = all.filter(stagnant).length / all.length;
      const lead = Math.round((Date.parse(d) - Date.parse(today)) / 864e5);
      rows.push([issued, d, reg, lead, (100 * share).toFixed(0), med(all.map(x => x.w100)).toFixed(2), med(all.map(x => x.ws)).toFixed(2), med(all.map(x => x.pr)).toFixed(1), all.length, BASIS]);
    }
  }
  if (!rows.length) return console.log('ensemble outlook: no days read');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(outF, 'issued_utc,valid_date,region,lead_d,stagnant_pct,ws100_med,ws10_med,rain_med,n,basis\n' + rows.map(r => r.join(',')).join('\n') + '\n');
  const nReg = Object.keys(OUT.regions).length, maxL = Math.max(...rows.map(r => r[3]));
  const hi = rows.filter(r => +r[4] >= 60).map(r => `${r[2]} +${r[3]}d`).slice(0, 8).join(', ');
  console.log(`ensemble outlook (logged only): ${nReg} regions × ${maxL} days, basis ${BASIS} (10-m wind < ${OUT.wsCalm} m/s, rain < ${OUT.rainDry} mm); stagnant share >= 60 %: ${hi || 'none'}`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => console.log(`ensemble outlook failed: ${e.message}`));
