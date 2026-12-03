// Two-week outlook of weather that lets PM2.5 build up, SHADOW TEST (owner, 3 Dec 2026): logged only, nothing on the page.
// No model forecasts PM2.5 beyond about 5 days, and new fires cannot be foreseen; what can be foreseen up to two weeks is the
// weather that traps smoke: a low mixing layer with weak wind (poor ventilation) and no rain. Once a day this reads the ECMWF
// ensemble (IFS 0.25°, 51 members, 15 days; Open-Meteo ensemble API, no key) at one point per region of Thailand and logs, per
// region and day ahead, the share of members with a "stagnant" day:
//   ventilation index VI = mixing height (m) × 100-m wind (m/s), daily mean of the hours 06–18 Thai time, below OUT.viPoor
//   (2,000 m²/s: "poor", US NMC air-pollution-potential criterion, Stackpole 1967 / Gross 1970, as the page's ventilation layer)
//   and daily rain below OUT.rainDry (1 mm).
// When the mixing height is not offered for the ensemble, VI falls back to the 10-m wind alone (stagnant: daily mean < OUT.wsCalm)
// and the log says so (column basis).
// Written to data/history/YYYY-MM/ensout-YYYYMMDD.csv (kept on the history branch with the other logs).
// To be judged after 14–21 days (node scripts/ensoutlook.mjs --score): for each region and lead (days), whether days with a high
// stagnant share had a daily mean PM2.5 above the station climatology more often than days with a low one (hit rate, false
// alarms, against always forecasting the climatology). Shown on the page (arrows per region and day, no µg/m³) only if it helps.
// Run: node scripts/ensoutlook.mjs   (after the hourly update; at most once a day; never fails the job)
import fs from 'node:fs/promises';
import path from 'node:path';

export const OUT = { days: 15, viPoor: 2000, rainDry: 1, wsCalm: 2, model: 'ecmwf_ifs025',
  dayHours: [6, 18],   // Thai time, inclusive start, exclusive end: the hours when the mixing layer matters for the daily mean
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
const H = 3600e3, VARS_FULL = 'boundary_layer_height,wind_speed_100m,wind_speed_10m,precipitation', VARS_MIN = 'wind_speed_10m,precipitation';

async function get(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(90e3), headers: { 'User-Agent': 'sea-haf-outlook' } });
      const t = await r.text(); if (r.ok) return JSON.parse(t); const e = new Error(`HTTP ${r.status}: ${t.slice(0, 160)}`); e.status = r.status; throw e; }
    catch (e) { if (i === tries - 1 || e.status === 400) throw e; await new Promise(r => setTimeout(r, 5000 * (i + 1))); }
  }
}
/** members of one variable from an Open-Meteo ensemble answer: [control, member01 …] */
const members = (h, v) => Object.keys(h).filter(k => k === v || k.startsWith(v + '_member')).sort().map(k => h[k]);

/** one point -> per day (Thai date) and member: { vi, ws, pr } */
export function dailyByMember(js, basis) {
  const h = js.hourly, t = h.time.map(s => s * 1000), out = new Map();
  const blh = basis === 'vi' ? members(h, 'boundary_layer_height') : null, w100 = basis === 'vi' ? members(h, 'wind_speed_100m') : null;
  const w10 = members(h, 'wind_speed_10m'), pr = members(h, 'precipitation'), nM = w10.length;
  for (let j = 0; j < t.length; j++) {
    const loc = new Date(t[j] + 7 * H), day = loc.toISOString().slice(0, 10), hr = loc.getUTCHours(), inDay = hr >= OUT.dayHours[0] && hr < OUT.dayHours[1];
    if (!out.has(day)) out.set(day, Array.from({ length: nM }, () => ({ vi: 0, nv: 0, ws: 0, nw: 0, pr: 0, np: 0 })));
    const D = out.get(day);
    for (let m = 0; m < nM; m++) { const a = D[m];
      const p = pr[m]?.[j]; if (p != null) { a.pr += p; a.np++; }
      if (!inDay) continue;
      const u = w10[m]?.[j]; if (u != null) { a.ws += u; a.nw++; }
      if (blh) { const b = blh[m]?.[j], v = w100[m]?.[j]; if (b != null && v != null) { a.vi += b * v; a.nv++; } } }
  }
  const res = new Map();
  for (const [day, D] of out) { if (D[0].np < 20) continue;   // a day only partly inside the forecast
    res.set(day, D.map(a => ({ vi: a.nv ? a.vi / a.nv : NaN, ws: a.nw ? a.ws / a.nw : NaN, pr: a.pr }))); }
  return res;
}
export const stagnant = (d, basis) => (basis === 'vi' ? d.vi < OUT.viPoor : d.ws < OUT.wsCalm) && d.pr < OUT.rainDry;
const med = a => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : NaN; };

async function fetchPoint([la, lo], vars) {
  const u = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${la}&longitude=${lo}&hourly=${vars}&models=${OUT.model}` +
    `&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT&forecast_days=${OUT.days}`;
  return get(u);
}

async function main() {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), hist = path.join(ROOT, 'data', 'history');
  if (process.argv[2] === '--score') return console.log('ensemble outlook: scoring is written when the test is judged (after 14–21 days of logs)');
  const now = Date.now(), today = new Date(now + 7 * H).toISOString().slice(0, 10), dir = path.join(hist, today.slice(0, 7));
  const outF = path.join(dir, `ensout-${today.replace(/-/g, '')}.csv`);
  if (await fs.access(outF).then(() => true, () => false)) return console.log(`ensemble outlook: already written today (${today})`);
  let basis = 'vi';
  const rows = [], issued = new Date(now).toISOString().slice(0, 13) + ':00Z';
  for (const [reg, pts] of Object.entries(OUT.regions)) {
    const per = [];
    for (const p of pts) {
      let js;
      try { js = await fetchPoint(p, basis === 'vi' ? VARS_FULL : VARS_MIN); }
      catch (e) { if (basis === 'vi' && e.status === 400) { basis = 'ws'; js = await fetchPoint(p, VARS_MIN); console.log(`ensemble outlook: mixing height not offered (${e.message.slice(0, 80)}); 10-m wind used`); } else throw e; }
      if (basis === 'vi' && !members(js.hourly, 'boundary_layer_height').some(a => a.some(v => v != null))) { basis = 'ws'; console.log('ensemble outlook: no mixing-height values in the ensemble; 10-m wind used'); }
      per.push(dailyByMember(js, basis));
      await new Promise(r => setTimeout(r, 1500));
    }
    const days = [...per[0].keys()].filter(d => d > today && per.every(m => m.has(d)));
    for (const d of days) {
      const all = per.flatMap(m => m.get(d)), share = all.filter(x => stagnant(x, basis)).length / all.length;
      const lead = Math.round((Date.parse(d) - Date.parse(today)) / 864e5);
      rows.push([issued, d, reg, lead, (100 * share).toFixed(0), Math.round(med(all.map(x => x.vi))) || '', med(all.map(x => x.ws)).toFixed(2), med(all.map(x => x.pr)).toFixed(1), all.length, basis]);
    }
  }
  if (!rows.length) return console.log('ensemble outlook: no days read');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(outF, 'issued_utc,valid_date,region,lead_d,stagnant_pct,vi_med,ws10_med,rain_med,n,basis\n' + rows.map(r => r.join(',')).join('\n') + '\n');
  const nReg = Object.keys(OUT.regions).length, maxL = Math.max(...rows.map(r => r[3]));
  const hi = rows.filter(r => +r[4] >= 60).map(r => `${r[2]} +${r[3]}d`).slice(0, 8).join(', ');
  console.log(`ensemble outlook (logged only): ${nReg} regions × ${maxL} days, basis ${basis}; stagnant share >= 60 %: ${hi || 'none'}`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => console.log(`ensemble outlook failed: ${e.message}`));
