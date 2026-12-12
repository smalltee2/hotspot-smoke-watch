// Upper-air soundings, silent test (owner, 12 Dec 2026): the radiosonde reports (TEMP, FM 35) of the stations in and around the
// map, read from Ogimet's public copy of the WMO exchange (no key; Ogimet keeps only about the last 2 days, so there is no
// archive to backtest on and the logs start now). In Thailand only Chiang Mai (48327), Ubon Ratchathani (48407) and Prachuap
// Khiri Khan (48500) sent real soundings in December 2026, mostly once a day at 00 UTC (07 local, launched about 23 UTC), which
// is the hour of the morning inversion that traps PM2.5. One request per station, only in the runs of 02-03 and 14-15 UTC.
// Written:
//   data/history/<YYYY-MM>/sond-<YYYYMMDD>.csv   one row per sounding: surface values, the lowest temperature inversion (base,
//       top, strength), the mixing height by the parcel method, the potential-temperature gradient of the lowest 500 m, and the
//       ECMWF boundary-layer height that the pipeline used for the same place and hour (from data/met.json, empty when that hour
//       is not in it; met_lead_h: hours from the fetch of that weather to the sounding), plus the levels themselves up to 500 hPa, so that other methods can be applied to the logs later.
// Logging only: nothing is published and no forecast or correction uses it. After 4-6 weeks the ECMWF BLH error against these
// soundings is to be tested against the PM2.5 forecast errors at the stations nearby; any use goes to the owner.
// Never fails the job.
// Run: node scripts/sounding.mjs  (HSW_SOND_FORCE=1 to run at any hour)
import fs from 'node:fs/promises';
import path from 'node:path';
import { sampleMet } from './met.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), DATA = process.env.HSW_DATA || path.join(ROOT, 'data');
const SRC = 'https://www.ogimet.com/display_sond.php', H = 3600e3;
// Thailand, Laos, Cambodia, Viet Nam, Myanmar; stations that send nothing cost one short request
export const STATIONS = ['48327', '48407', '48500', '48455', '48354', '48568', '48940', '48991', '48820', '48900', '48042', '48097'];
export const RUN_HOURS = [2, 3, 14, 15];
const Rd = 287.05, G0 = 9.80665, GAP = 100;   // hPa: a wider gap between significant levels is filled from part A
const warn = m => { console.log('Soundings: ' + m); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Upper-air soundings::${m}`); };

/** TTT of a TEMP (tenths; an odd tenth means below 0) -> °C */
export function tempC(s) { if (!/^\d{3}$/.test(s)) return null; const v = +s / 10; return +s % 2 ? -v : v; }
/** DD dew-point depression (code table 0777) -> K */
export function depK(s) { if (!/^\d\d$/.test(s)) return null; const v = +s; return v <= 50 ? v / 10 : v >= 56 ? v - 50 : null; }
/** the 3 last figures of a pressure in hPa -> hPa (surface and the lower levels) */
const hpa = s => { const v = +s; return v < 100 ? v + 1000 : v; };

/** the text of the answer -> { meta: {id: {name, lat, lon, alt}}, msgs: [{ t (report time), id, part, groups[] }] } */
export function parseAnswer(txt) {
  const body = txt.replace(/<[^>]*>/g, ''), meta = {}, msgs = [];
  let cur = null, curId = null;
  for (const line of body.split('\n')) {
    let m = /^#\s*(\d{5}),\s*(.+?)\s*$/.exec(line); if (m && !/TEMP from/.test(line)) { curId = m[1]; meta[curId] = { name: m[2] }; continue; }
    m = /Latitude\s+(\d+)-(\d+)(?:-(\d+))?([NS])\.\s*Longitude\s+(\d+)-(\d+)(?:-(\d+))?([EW])\.\s*Altitude\s+(-?\d+)\s*m/.exec(line);   // seconds not always given
    if (m && curId) { const d = (a, b, c, h) => (+a + b / 60 + (+c || 0) / 3600) * (h === 'S' || h === 'W' ? -1 : 1);
      Object.assign(meta[curId], { lat: +d(m[1], m[2], m[3], m[4]).toFixed(4), lon: +d(m[5], m[6], m[7], m[8]).toFixed(4), alt: +m[9] }); continue; }
    m = /^(\d{12})\s+(TT(AA|BB|CC|DD))\s+(.*)$/.exec(line);
    if (m) { const ts = m[1]; cur = { t: Date.UTC(+ts.slice(0, 4), +ts.slice(4, 6) - 1, +ts.slice(6, 8), +ts.slice(8, 10), +ts.slice(10, 12)), part: m[2], groups: [] }; msgs.push(cur); }
    else if (!cur || !/^\s+\S/.test(line)) { if (!/^\s+\S/.test(line)) cur = null; continue; }
    const g = (m ? m[4] : line).trim().split(/\s+/);
    for (const x of g) { const e = /=+$/.test(x); const v = x.replace(/=+$/, ''); if (v) cur.groups.push(v); if (e) { cur = null; break; } }
  }
  for (const m of msgs) m.id = m.groups[1];
  return { meta, msgs: msgs.filter(m => m.groups.length > 2 && !m.groups.includes('NIL')) };
}

/** YYGG group -> nominal time (the day and hour of the sounding), near the report time t */
export function nominal(t, yygg) {
  let d = +yygg.slice(0, 2); if (d > 50) d -= 50; const h = +yygg.slice(2, 4), r = new Date(t);
  let x = Date.UTC(r.getUTCFullYear(), r.getUTCMonth(), d, h);
  if (x - t > 15 * 24 * H) x = Date.UTC(r.getUTCFullYear(), r.getUTCMonth() - 1, d, h);   // a sounding of the end of the month before
  return x;
}

/** TTBB groups -> significant levels [{p, T, Td}] of part B (to the 21212 wind section) */
export function levelsB(groups) {
  const out = [];
  for (let i = 2; i + 1 < groups.length; i += 2) {
    const a = groups[i], b = groups[i + 1]; if (/^(21212|31313|41414|51515|61616)$/.test(a)) break;
    if (!/^\d\d\d{3}$/.test(a) || a.slice(0, 2) !== a[0] + a[0]) break;
    const T = tempC(b.slice(0, 3)), dd = depK(b.slice(3)); if (T == null) continue;
    out.push({ p: hpa(a.slice(2)), T, Td: dd == null ? null : +(T - dd).toFixed(1) });
  }
  return out;
}

/** TTAA groups -> surface and standard levels [{p, T, Td}] of part A (to the tropopause/max-wind sections). Each standard level is
 *  PPhhh TTTDD and a wind group, which is left out above the last level with winds (Id, the last figure of YYGGId) */
export function levelsA(groups) {
  const out = [], id = groups[0]?.[4], sfc = /^99\d{3}$/.test(groups[2] || '') ? hpa(groups[2].slice(2)) : Infinity, top = id === '/' ? 1e9 : id === '0' ? 1000 : +id * 100;
  const P = { '99': null, '00': 1000, '92': 925, '85': 850, '70': 700, '50': 500, '40': 400, '30': 300, '25': 250, '20': 200, '15': 150, '10': 100 };
  for (let i = 2; i + 1 < groups.length;) {
    const a = groups[i], b = groups[i + 1], k = a.slice(0, 2); if (!(k in P) || !/^\d\d[\d/]{3}$/.test(a)) break;
    const p = k === '99' ? hpa(a.slice(2)) : P[k], T = tempC(b.slice(0, 3)), dd = depK(b.slice(3));
    if (T != null) out.push({ p, T, Td: dd == null ? null : +(T - dd).toFixed(1) });
    i += 2 + (k === '99' || p >= top ? 1 : 0);
  }
  return out.filter(l => l.p <= sfc);   // a standard level below the ground (1000 hPa over a high station) is not a level
}

/** heights above the station by the hypsometric equation (virtual temperature from the dew point where given) */
export function withHeights(lv) {
  const tv = l => { const T = l.T + 273.15; if (l.Td == null) return T; const e = 6.112 * Math.exp(17.67 * l.Td / (l.Td + 243.5)); return T * (1 + 0.61 * 0.622 * e / l.p); };
  const s = lv.slice().sort((a, b) => b.p - a.p); let z = 0;
  return s.map((l, i) => { if (i) z += Rd * (tv(l) + tv(s[i - 1])) / 2 / G0 * Math.log(s[i - 1].p / l.p); return { ...l, z: Math.round(z) }; });
}

const theta = l => (l.T + 273.15) * Math.pow(1000 / l.p, 0.2857);
/** BL diagnostics of a profile with heights (surface first) */
export function diagnose(lv) {
  const o = { inv_base: '', inv_top: '', inv_dt: '', mh_parcel: '', dthdz_500: '' }; if (lv.length < 2) return o;
  for (let i = 0; i + 1 < lv.length && lv[i].z < 1500; i++) {        // lowest layer where the temperature rises with height
    if (lv[i + 1].T > lv[i].T) { let j = i + 1; while (j + 1 < lv.length && lv[j + 1].T >= lv[j].T) j++;
      Object.assign(o, { inv_base: lv[i].z, inv_top: lv[j].z, inv_dt: +(lv[j].T - lv[i].T).toFixed(1) }); break; }
  }
  const th0 = theta(lv[0]) + 0.5;                                     // parcel method: the surface air lifted with 0.5 K excess
  for (let i = 1; i < lv.length; i++) { const a = theta(lv[i - 1]), b = theta(lv[i]);
    if (b >= th0) { o.mh_parcel = Math.round(b === a ? lv[i].z : lv[i - 1].z + (th0 - a) / (b - a) * (lv[i].z - lv[i - 1].z)); break; } }
  const k = lv.findIndex(l => l.z >= 500);
  if (k > 0) { const a = theta(lv[k - 1]), b = theta(lv[k]), th500 = a + (b - a) * (500 - lv[k - 1].z) / ((lv[k].z - lv[k - 1].z) || 1);
    o.dthdz_500 = +((th500 - theta(lv[0])) / 0.5).toFixed(2); }   // K per km
  return o;
}

/** all soundings of the answer, one per station and synoptic slot (the launch of 23 UTC and its 00 UTC report are one sounding) */
export function soundings(txt) {
  const { meta, msgs } = parseAnswer(txt), best = new Map();
  for (const m of msgs) {
    if (m.part !== 'TTBB') continue; const lv = levelsB(m.groups); if (lv.length < 3) continue;
    const tn = nominal(m.t, m.groups[0]), slot = Math.round(tn / (6 * H)) * 6 * H, key = m.id + slot, prev = best.get(key);
    if (!prev || tn > prev.tn || (tn === prev.tn && lv.length > prev.lv.length)) best.set(key, { id: m.id, tn, slot, lv });
  }
  // part A of the same report fills the gaps of part B with its standard levels (1000, 925, 850, 700, 500 hPa ...): some reports
  // leave gaps of several km in part B (Prachuap Khiri Khan, 11 Dec 2026: 1001 hPa, then 666 hPa). Only gaps wider than GAP hPa:
  // elsewhere part B already follows the profile within the coding tolerance, and a standard level between two significant
  // levels would only add a dip of a few tenths that cuts the inversion short
  for (const s of best.values()) {
    const a = msgs.find(m => m.part === 'TTAA' && m.id === s.id && nominal(m.t, m.groups[0]) === s.tn); if (!a) continue;
    const ps = s.lv.map(l => l.p), gap = p => { const lo = Math.min(...ps.filter(x => x > p)), hi = Math.max(...ps.filter(x => x < p));
      return isFinite(lo) && isFinite(hi) && lo - hi > GAP; };
    s.lv = [...s.lv, ...levelsA(a.groups).filter(l => !ps.includes(l.p) && gap(l.p))].sort((x, y) => y.p - x.p);
  }
  return [...best.values()].map(s => ({ ...s, ...(meta[s.id] || {}) }));
}

export const HEAD = 'time_utc,wmo,name,lat,lon,alt,nominal_utc,n_levels,p_sfc,t_sfc,td_sfc,inv_base_m,inv_top_m,inv_dt,mh_parcel_m,dthdz_500,ecmwf_blh,met_lead_h,levels';
export function row(s, met) {
  const lv = withHeights(s.lv), d = diagnose(lv), sfc = lv[0], up = lv.filter(l => l.p >= 500);
  let blh = '', lead = '';
  if (met && s.lat != null && met.times?.length && s.slot >= met.times[0] && s.slot <= met.times.at(-1)) {
    const g = met.grids?.at(-1), inside = g && s.lat >= g.lat0 && s.lat <= g.lat0 + (g.ny - 1) * g.step && s.lon >= g.lon0 && s.lon <= g.lon0 + (g.nx - 1) * g.step;
    if (inside) { blh = Math.round(sampleMet(met, s.lat, s.lon, s.slot).blh); lead = met.fetched ? Math.round((s.slot - met.fetched) / H) : ''; }
  }
  return [new Date(s.slot).toISOString().slice(0, 13) + ':00Z', s.id, (s.name || '').replace(/,/g, ' '), s.lat ?? '', s.lon ?? '', s.alt ?? '',
    new Date(s.tn).toISOString().slice(0, 13) + ':00Z', lv.length, sfc.p, sfc.T, sfc.Td ?? '', d.inv_base, d.inv_top, d.inv_dt, d.mh_parcel, d.dthdz_500, blh, lead,
    up.map(l => `${l.p}:${l.z}:${l.T}:${l.Td ?? ''}`).join(';')].join(',');
}

async function log(rows) {
  const days = new Map(); for (const r of rows) { const d = r.slice(0, 10); (days.get(d) || days.set(d, []).get(d)).push(r); }
  for (const [d, rs] of days) {
    const dir = path.join(DATA, 'history', d.slice(0, 7)), f = path.join(dir, `sond-${d.replace(/-/g, '')}.csv`), keep = new Map();
    try { for (const l of (await fs.readFile(f, 'utf8')).split('\n').slice(1)) { const p = l.split(','); if (p.length > 2) keep.set(p[0] + p[1], l); } } catch {}
    // the first logged ECMWF BLH stays (it is the one issued nearest the hour), unless it is empty and the new one is not; the
    // profile is taken anew when the new report has more levels (a corrected or completed report)
    let added = 0; for (const l of rs) { const k = l.split(',').slice(0, 2).join(''), o = keep.get(k), n = l.split(','), q = o?.split(',');
      if (!o || (q[16] === '' && n[16] !== '')) { keep.set(k, l); added++; }
      else if (+n[7] > +q[7]) { n[16] = q[16]; n[17] = q[17]; keep.set(k, n.join(',')); added++; } }
    if (added) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(f, HEAD + '\n' + [...keep.values()].sort().join('\n') + '\n'); }
  }
}

const p2 = n => String(n).padStart(2, '0');
async function get(id, from, to) {
  const a = new Date(from), b = new Date(to);
  const q = `lang=en&lugar=${id}&tipo=TEMP&ord=DIR&nil=SI&fmt=txt&ano=${a.getUTCFullYear()}&mes=${p2(a.getUTCMonth() + 1)}&day=${p2(a.getUTCDate())}&hora=${p2(a.getUTCHours())}`
    + `&anof=${b.getUTCFullYear()}&mesf=${p2(b.getUTCMonth() + 1)}&dayf=${p2(b.getUTCDate())}&horaf=${p2(b.getUTCHours())}&enviar=Ver`;
  const r = await fetch(`${SRC}?${q}`, { signal: AbortSignal.timeout(60e3), headers: { 'User-Agent': 'sea-haf-pipeline' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text();
}

async function main() {
  const now = Date.now(), hr = new Date(now).getUTCHours();
  if (!process.env.HSW_SOND_FORCE && !RUN_HOURS.includes(hr)) { console.log(`Soundings: not this hour (runs at ${RUN_HOURS.join(', ')} UTC)`); return; }
  const met = await fs.readFile(path.join(DATA, 'met.json'), 'utf8').then(JSON.parse, () => null);
  const rows = [], seen = []; let errs = 0;
  for (const id of STATIONS) {
    try { const s = soundings(await get(id, now - 36 * H, now)); for (const x of s) rows.push(row(x, met)); if (s.length) seen.push(`${id} ${s.length}`); }
    catch (e) { errs++; console.log(`Soundings: ${id} not read (${e.message})`); }
    await new Promise(r => setTimeout(r, 2e3));
  }
  await log(rows);
  if (errs === STATIONS.length) warn('Ogimet did not answer for any station');
  console.log(`Soundings (silent test): ${rows.length} soundings in the last 36 h (${seen.join(', ') || 'none'})` + (rows.length ? `; ECMWF BLH beside ${rows.filter(r => r.split(',')[16] !== '').length}` : ''));
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) main().catch(e => warn(`failed: ${e.message}`));
