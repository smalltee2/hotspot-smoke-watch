// Long-range table of the developer page (owner, 3 Dec 2026; TEST, not on the public page): for the seven places of the two-week
// outlook (scripts/ensoutlook.mjs: one city per region of Thailand), day by day (Thai calendar days):
//   CAMS     daily mean PM2.5 of the published forecast (days 1–3/4) and of the days-4–5 shadow (data/cams-ext.json), corrected
//   SILAM    daily mean of the SILAM chain's corrected forecast (data/silam/latest.json, about 5 days)
//   GEOS-FP  daily mean of the GEOS-FP chain's corrected forecast (data/geos/latest.json, about 10 days)
//   clim     the station climatology's mean for the day (data/static/pm-clim.json; what "normal" is, for reading the rest)
//   ens      the ECMWF ensemble's share of members with a stagnant day, with the median 10-m wind and rain (newest ensout-*.csv)
// The PM2.5 values are means over the hourly reference monitors within PLACE_KM of the city (the nearest one within 100 km
// when there is none); a station-day needs 18 hours. Written to data/longrange.json, published with the page data.
// Nothing here is checked yet: the days-4–5 CAMS shadow, GEOS-FP and the outlook are judged on their logs after 14–21 days.
// Run: node scripts/longrange.mjs   (after the model chains and the outlook; never fails the job)
import fs from 'node:fs/promises';
import path from 'node:path';
import { OUT as ENS } from './ensoutlook.mjs';
import { setClimatology, climFeatures } from './ml2.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), DATA = path.join(ROOT, 'data');
const H = 3600e3, BKK = 7 * H, PLACE_KM = 50, DAYS = 16, MIN_H = 18;
export const NAMES = { north_upper: ['Chiang Mai', 'เชียงใหม่'], north_lower: ['Phitsanulok', 'พิษณุโลก'], northeast: ['Khon Kaen', 'ขอนแก่น'],
  central: ['Bangkok', 'กรุงเทพฯ'], west: ['Kanchanaburi', 'กาญจนบุรี'], east: ['Chonburi', 'ชลบุรี'], south: ['Hat Yai', 'หาดใหญ่'] };
const readJSON = async p => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; } };
const km = (a, b, c, d) => { const r = Math.PI / 180, x = (d - b) * r * Math.cos((a + c) / 2 * r), y = (c - a) * r; return 6371 * Math.hypot(x, y); };
const dayOf = t => new Date(t + BKK).toISOString().slice(0, 10);
const r1 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

/** hourly series (times, values) -> Map Thai date -> daily mean (MIN_H hours or more) */
export function dailyMeans(times, vals) {
  const acc = new Map();
  times.forEach((t, j) => { const v = vals[j]; if (v == null || !Number.isFinite(v)) return; const d = dayOf(t - H);   // hour-ending: 00:00 belongs to the day before
    const a = acc.get(d) || [0, 0]; a[0] += v; a[1]++; acc.set(d, a); });
  return new Map([...acc].filter(([, a]) => a[1] >= MIN_H).map(([d, a]) => [d, a[0] / a[1]]));
}
/** the monitors that stand for a place: within PLACE_KM, else the nearest within 100 km */
export function placeStations(stations, lat, lon) {
  const mon = stations.filter(s => s.monitor && !s.avg24).map(s => [s, km(lat, lon, s.lat, s.lon)]).sort((a, b) => a[1] - b[1]);
  const near = mon.filter(([, d]) => d <= PLACE_KM).map(([s]) => s);
  return near.length ? near : mon.length && mon[0][1] <= 100 ? [mon[0][0]] : [];
}
const best = s => s.corrM || s.corrA || s.corr || null;
/** a model's page file (+ optional extra hours per station id) -> per place, Map date -> mean of the station daily means */
export function modelDays(doc, places, ext = null) {
  if (!doc?.hours?.length || !doc.stations) return null;
  return places.map(p => { const sts = placeStations(doc.stations, p.lat, p.lon), sum = new Map();
    for (const s of sts) { let t = doc.hours, v = best(s); if (!v) continue;
      const e = ext?.st?.[s.id]; if (e) { t = t.concat(ext.times); v = v.concat(e); }
      for (const [d, m] of dailyMeans(t, v)) { const a = sum.get(d) || [0, 0]; a[0] += m; a[1]++; sum.set(d, a); } }
    return { n: sts.length, days: new Map([...sum].map(([d, a]) => [d, a[0] / a[1]])) }; });
}
const csvRows = txt => { const [h, ...l] = txt.trim().split('\n'), k = h.split(','); return l.map(x => Object.fromEntries(x.split(',').map((v, i) => [k[i], v]))); };

async function newestEnsout(now) {
  for (let k = 0; k < 3; k++) { const d = dayOf(now - k * 864e5), f = path.join(DATA, 'history', d.slice(0, 7), `ensout-${d.replace(/-/g, '')}.csv`);
    try { return { date: d, rows: csvRows(await fs.readFile(f, 'utf8')) }; } catch { } }
  return null;
}

async function main() {
  const now = Date.now(), cams = await readJSON(path.join(DATA, 'latest.json'));
  if (!cams?.stations) return console.log('long-range table: no latest.json');
  const ext = await readJSON(path.join(DATA, 'cams-ext.json')), sil = await readJSON(path.join(DATA, 'silam', 'latest.json')), geo = await readJSON(path.join(DATA, 'geos', 'latest.json'));
  const nClim = setClimatology(await readJSON(path.join(DATA, 'static', 'pm-clim.json'))), ens = await newestEnsout(now);
  const today = dayOf(now), days = Array.from({ length: DAYS }, (_, k) => dayOf(Date.parse(today) + k * 864e5 + 12 * H - BKK));
  const places = Object.entries(ENS.regions).map(([key, [[lat, lon]]]) => ({ key, lat, lon }));
  const M = { cams: modelDays(cams, places, ext?.generated > now - 3 * H ? ext : null), silam: modelDays(sil, places), geos: modelDays(geo, places) };
  const out = places.map((p, i) => {
    const row = { key: p.key, name: NAMES[p.key] || [p.key, p.key], lat: p.lat, lon: p.lon };
    for (const [m, r] of Object.entries(M)) if (r) { row[m] = days.map(d => r1(r[i].days.get(d))); row['n_' + m] = r[i].n; }
    if (nClim) { const sts = placeStations(cams.stations, p.lat, p.lon);   // climatology: mean of the hourly means over the day, mean over the stations
      row.clim = days.map(d => { const t0 = Date.parse(d) - BKK; let s = 0, n = 0;
        for (const st of sts) { let a = 0, c = 0; for (let h = 1; h <= 24; h++) { const lc = climFeatures(String(st.id), t0 + h * H)[0]; if (Number.isFinite(lc)) { a += Math.exp(lc) - 1; c++; } } if (c >= MIN_H) { s += a / c; n++; } }
        return n ? r1(s / n) : null; }); }
    if (ens) { const by = new Map(ens.rows.filter(r => r.region === p.key).map(r => [r.valid_date, r]));
      row.ens = { pct: days.map(d => (by.has(d) ? +by.get(d).stagnant_pct : null)), ws10: days.map(d => (by.has(d) ? +by.get(d).ws10_med : null)), rain: days.map(d => (by.has(d) ? +by.get(d).rain_med : null)) }; }
    return row; });
  const doc = { generated: now, days, placeKm: PLACE_KM, camsPubEnd: cams.hours.at(-1),
    runs: { silam: sil?.model?.run || null, geos: geo?.model?.run || null, ens: ens?.date || null, ensBasis: ens?.rows?.[0]?.basis || null, ensMembers: ens ? +ens.rows[0]?.n || null : null },
    criteria: { ws10: ENS.wsCalm, rain: ENS.rainDry }, places: out };
  await fs.writeFile(path.join(DATA, 'longrange.json'), JSON.stringify(doc));
  const has = Object.entries(M).filter(([, r]) => r).map(([m]) => m).concat(ens ? ['ensemble ' + ens.date] : []);
  console.log(`long-range table (developer page): ${out.length} places × ${DAYS} days; ${has.join(', ') || 'no model'}`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => console.log(`long-range table failed: ${e.message}`));
