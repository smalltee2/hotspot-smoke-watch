// Independent check of the observed-rain layer against Thai rain gauges (live forecast only).
// ThaiWater (HAII) public API, latest reading per station: rain_1h (mm in the hour ending at rainfall_datetime, Thai time).
// Each run stores the newest hourly gauge values; once GSMaP has that hour, the gauges are compared with
//   (a) GSMaP 0.1° cell, (b) GSMaP interpolated bilinearly, (c) (b) × the CHELSA rain-pattern factor (the page's 0.025° rain).
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { unpack, GSCFG } from './gsmap.mjs';

const URL_ = 'https://api-v3.thaiwater.net/api/v1/thaiwater30/public/rain_24h', HOUR = 3600e3;
function findLatLon(o, depth = 0) {
  let lat = null, lon = null;
  if (!o || typeof o !== 'object' || depth > 3) return [lat, lon];
  for (const [k, v] of Object.entries(o)) {
    const n = typeof v === 'string' ? parseFloat(v) : v;
    if (typeof n === 'number' && isFinite(n)) { if (lat == null && /lat/i.test(k) && n > 0 && n < 30) lat = n; if (lon == null && /lon|long/i.test(k) && n > 90 && n < 115) lon = n; }
  }
  if (lat == null || lon == null) for (const v of Object.values(o)) if (v && typeof v === 'object') { const [a, b] = findLatLon(v, depth + 1); lat ??= a; lon ??= b; if (lat != null && lon != null) break; }
  return [lat, lon];
}

// store: { [hourStartUTCms]: [[lat, lon, mm, mark?], ...] } (mark: see markFaulty)
export async function fetchGauges(store, now, { get, log = console.log } = {}) {
  store ||= {};
  for (const k of Object.keys(store)) if (+k < now - 48 * HOUR) delete store[k];   // 48 h: the daily archive of yesterday needs ~34 h
  let js; try { js = await (await get(URL_)).json(); } catch (e) { log(`ThaiWater rain: ${e.message}`); return store; }
  const rows = Array.isArray(js?.data) ? js.data : [];
  let n = 0;
  for (const r of rows) {
    const mm = parseFloat(r.rain_1h), dt = r.rainfall_datetime; if (!isFinite(mm) || mm < 0 || mm > 200 || !dt) continue;
    const dm = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(dt), tEnd = dm && dm[3] === '00' ? Date.parse(`${dm[1]}T${dm[2]}:00:00+07:00`) : NaN;   // whole hours only (rain_1h = the hour ending then)
    if (!isFinite(tEnd) || now - tEnd > 6 * HOUR) continue;
    const [lat, lon] = findLatLon(r); if (lat == null) continue;
    const t0 = tEnd - HOUR; (store[t0] ||= []); if (store[t0].length < 5000 && !store[t0].some(g => g[0] === +lat.toFixed(4) && g[1] === +lon.toFixed(4))) { store[t0].push([+lat.toFixed(4), +lon.toFixed(4), +mm.toFixed(1)]); n++; }
  }
  log(`ThaiWater rain: ${rows.length} stations listed, ${n} new hourly readings stored`);
  const bad = markFaulty(store); if (bad.length) log(`ThaiWater rain: ${bad.length} faulty readings of the last 48 h left out of the scores: ${bad.slice(0, 6).map(b => `${b.lat},${b.lon} ${new Date(b.t).toISOString().slice(0, 13)}Z ${b.mm} mm ${b.why}`).join('; ')}${bad.length > 6 ? '; ...' : ''}`);
  return store;
}

// ---- faulty readings (owner, 25 Dec 2026): left out of every gauge score (radar and its gauge factor, GSMaP, PARDIG, perf.mjs) by the
// gauges alone, never by the radar or satellite they judge; the logs keep the raw values. Two rules:
//   stuck     the same value of >= 15 mm in at least 3 hours in a row (known only from the 3rd hour: the hours are then scored again)
//   isolated  >= 50 mm in an hour while every other gauge within 15 km (at least one) has < 0.5 mm
// Logs of 11 Nov-24 Dec 2026 (3.5 million gauge-hours): 23 readings of 9 gauges (up to 190 mm/h), radar and satellite dry for 22 of
// them; one was probably real (68.8 mm, radar 47 mm/h). Radar RMSE 0.955 -> 0.929 mm/h (0.95 -> 0.84 in the week to 17 Dec), gauge/radar
// factor up to 1.4 % different. Not lower than 50 mm: of 28 isolated readings >= 30 mm the radar or PARDIG saw rain for 13.
export const GQC = { stuckMm: 15, stuckH: 3, isoMm: 50, km: 15, dryMm: 0.5 };
/** readings of one hour [[lat, lon, mm], ...] -> indexes of the isolated ones */
export function isolatedGauges(G, c = GQC) {
  const out = [];
  G.forEach(([la, lo, mm], i) => { if (!(mm >= c.isoMm)) return; let n = 0;
    for (let j = 0; j < G.length; j++) { if (j === i) continue; const [a, o, v] = G[j];
      if (Math.hypot((a - la) * 111.2, (o - lo) * 111.2 * Math.cos(la * Math.PI / 180)) > c.km) continue; if (v >= c.dryMm) return; n++; }
    if (n) out.push(i); });
  return out;
}
/** high readings [[t, gauge, mm], ...] (t in ms, any order; below stuckMm ignored) -> those in a stuck run */
export function stuckGauges(rows, c = GQC) {
  const by = new Map(), out = []; for (const r of rows) if (r[2] >= c.stuckMm) by.has(r[1]) ? by.get(r[1]).push(r) : by.set(r[1], [r]);
  for (const L of by.values()) { L.sort((a, b) => a[0] - b[0]); let run = [];
    for (const r of [...L, null]) { const p = run[run.length - 1]; if (p && r && r[0] - p[0] === HOUR && r[2] === p[2]) { run.push(r); continue; } if (run.length >= c.stuckH) out.push(...run); run = r ? [r] : []; } }
  return out;
}
/** marks the faulty readings of the store in place (4th field: 1 stuck, 2 isolated). A stuck mark stays when the first hours of its run
 *  leave the 48-h store; an isolated one is decided again from the hour's gauges (some arrive later). Returns the marked readings */
export function markFaulty(store) {
  const high = [];
  for (const [k, G] of Object.entries(store || {})) { for (const g of G) { if (g[3] === 2) g.length = 3; high.push([+k, g[0] + ',' + g[1], g[2], g]); } for (const i of isolatedGauges(G)) G[i][3] ||= 2; }
  for (const r of stuckGauges(high)) r[3][3] = 1;
  return high.filter(r => r[3][3]).map(([t, , mm, g]) => ({ t, lat: g[0], lon: g[1], mm, why: g[3] === 1 ? 'stuck' : 'isolated' }));
}
/** what a scored hour is compared by: src, plus the marked readings, so an hour is scored again when a mark comes or goes */
export const scoredAs = (src, G) => { const m = G.flatMap((g, i) => (g[3] ? [i] : [])); return m.length ? `${src}|${m.join(',')}` : src; };
/** rainobs-*.csv files -> Set of 'YYYY-MM-DDTHH|lat,lon' (hour end) of the faulty gauge readings; a file that cannot be read is skipped */
export async function faultyInLogs(files) {
  const out = new Set(), high = [];
  for (const f of files) { const [head, ...lines] = (await fs.readFile(f, 'utf8').catch(() => '')).split('\n'), h = head.split(','), iK = h.indexOf('kind'), iT = h.indexOf('hour_end_utc'), iA = h.indexOf('lat'), iO = h.indexOf('lon'), iM = h.indexOf('gauge_mm');
    if (iK < 0 || iM < 0) continue; const by = new Map(), big = new Set();
    for (const l of lines) { const v = l.split(','); if (v[iK] !== 'gauge' || !v[iM]) continue; const t = v[iT].slice(0, 13), mm = +v[iM], r = [+v[iA], +v[iO], mm, v[iA] + ',' + v[iO]];
      by.has(t) ? by.get(t).push(r) : by.set(t, [r]); if (mm >= GQC.stuckMm) high.push([Date.parse(t + ':00Z'), r[3], mm]); if (mm >= GQC.isoMm) big.add(t); }
    for (const t of big) for (const i of isolatedGauges(by.get(t))) out.add(t + '|' + by.get(t)[i][3]); }
  for (const [t, id] of stuckGauges(high)) out.add(new Date(t).toISOString().slice(0, 13) + '|' + id);
  return out;
}

const facCache = {};
async function factor(dataDir, m) {
  const k = String(m).padStart(2, '0'); if (k in facCache) return facCache[k];
  try { const meta = JSON.parse(await fs.readFile(path.join(dataDir, 'static', 'prclim', 'meta.json'), 'utf8'));
    facCache[k] = { meta, f: zlib.inflateSync(await fs.readFile(path.join(dataDir, 'static', 'prclim', meta.files[k]))) }; } catch { facCache[k] = null; }
  return facCache[k];
}

// score every stored gauge hour that GSMaP now covers and that has not been scored; returns summary rows
export async function scoreGauges(store, gcache, dataDir, scored = {}) {
  const c = gcache?.grid || GSCFG, out = [];   // GSMaP's grid, or the one the cache carries (PARDIG)
  for (const [k, all] of Object.entries(store || {})) {
    const h = gcache?.hours?.[k], as = h && scoredAs(h.src, all); if (!h || scored[k] === as) continue; const G = all.filter(g => !g[3]);
    const a = unpack(h.d), F = await factor(dataDir, new Date(+k + 7 * HOUR).getUTCMonth() + 1), e = { cell: [], bil: [], fine: [] }, ob = [];
    for (const [lat, lon, mm] of G) {
      const fx = (lon - c.lon0) / 0.1, fy = (lat - c.lat0) / 0.1, xi = Math.round(fx), yi = Math.round(fy);
      if (xi < 0 || yi < 0 || xi >= c.nx || yi >= c.ny) continue;
      const cell = a[yi * c.nx + xi]; if (cell < 0) continue;
      const x0 = Math.max(0, Math.min(c.nx - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(c.ny - 2, Math.floor(fy))), ax = fx - x0, ay = fy - y0;
      let s = 0, w = 0; for (const [dx, dy, wt] of [[0, 0, (1 - ax) * (1 - ay)], [1, 0, ax * (1 - ay)], [0, 1, (1 - ax) * ay], [1, 1, ax * ay]]) { const q = a[(y0 + dy) * c.nx + x0 + dx]; if (q >= 0) { s += wt * q; w += wt; } }
      const bil = w ? s / w / 10 : cell / 10;
      let fac = 1; if (F) { const M = F.meta, ix = Math.round((lon - M.lon0) / M.step), iy = Math.round((lat - M.lat0) / M.step); if (ix >= 0 && iy >= 0 && ix < M.nx && iy < M.ny) fac = F.f[iy * M.nx + ix] / 50; }
      ob.push(mm); e.cell.push(cell / 10); e.bil.push(bil); e.fine.push(bil * fac);
    }
    if (ob.length < 30) continue;
    const st = p => { const n = ob.length, mo = ob.reduce((x, y) => x + y, 0) / n, mp = p.reduce((x, y) => x + y, 0) / n; let cv = 0, vo = 0, vp = 0, se = 0;
      for (let i = 0; i < n; i++) { cv += (p[i] - mp) * (ob[i] - mo); vo += (ob[i] - mo) ** 2; vp += (p[i] - mp) ** 2; se += (p[i] - ob[i]) ** 2; }
      let hit = 0, miss = 0, fa = 0; for (let i = 0; i < n; i++) { const o = ob[i] >= 0.5, f = p[i] >= 0.5; if (o && f) hit++; else if (o) miss++; else if (f) fa++; }   // rain hours >= 0.5 mm/h
      return [+Math.sqrt(se / n).toFixed(3), vo && vp ? +(cv / Math.sqrt(vo * vp)).toFixed(3) : null, +(mp - mo).toFixed(3), hit, miss, fa]; };
    // timing check: interpolated GSMaP of the neighbouring hours against the same gauge readings
    const lag = {};
    for (const L of [-2, -1, 1, 2]) { const hL = gcache.hours[+k + L * HOUR]; if (!hL) continue; const aL = unpack(hL.d), p = [], o = [];
      for (const [lat, lon, mm] of G) { const xi = Math.round((lon - c.lon0) / 0.1), yi = Math.round((lat - c.lat0) / 0.1); if (xi < 0 || yi < 0 || xi >= c.nx || yi >= c.ny) continue; const q = aL[yi * c.nx + xi]; if (q < 0) continue; p.push(q / 10); o.push(mm); }
      if (p.length > 30) { const n = p.length, mp = p.reduce((x, y) => x + y, 0) / n, mo = o.reduce((x, y) => x + y, 0) / n; let cv = 0, vp = 0, vo = 0; for (let i = 0; i < n; i++) { cv += (p[i] - mp) * (o[i] - mo); vp += (p[i] - mp) ** 2; vo += (o[i] - mo) ** 2; } lag[L] = vp && vo ? +(cv / Math.sqrt(vp * vo)).toFixed(3) : null; } }
    out.push({ hour: new Date(+k).toISOString().slice(0, 13) + 'Z', src: h.src, n: ob.length, wet: ob.filter(v => v >= 0.5).length, cell: st(e.cell), bil: st(e.bil), fine: st(e.fine), lag });   // lag: cell r with GSMaP shifted, by this hour's src (now/nrt)
    scored[k] = as;
  }
  return out;
}

// GSMaP (or PARDIG: any cache with its own .grid) at a point for the hour starting tStart: 0.1° cell, bilinear, bilinear × CHELSA
// factor (the page's 0.025° value); null if not held
export async function gsmapAt(gcache, dataDir, lat, lon, tStart) {
  const h = gcache?.hours?.[tStart]; if (!h) return null;
  const c = gcache.grid || GSCFG, a = h._a || (h._a = unpack(h.d)), fx = (lon - c.lon0) / 0.1, fy = (lat - c.lat0) / 0.1, xi = Math.round(fx), yi = Math.round(fy);
  if (xi < 0 || yi < 0 || xi >= c.nx || yi >= c.ny) return null;
  const cell = a[yi * c.nx + xi]; if (cell < 0) return null;
  const x0 = Math.max(0, Math.min(c.nx - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(c.ny - 2, Math.floor(fy))), ax = fx - x0, ay = fy - y0;
  let s = 0, w = 0; for (const [dx, dy, wt] of [[0, 0, (1 - ax) * (1 - ay)], [1, 0, ax * (1 - ay)], [0, 1, (1 - ax) * ay], [1, 1, ax * ay]]) { const q = a[(y0 + dy) * c.nx + x0 + dx]; if (q >= 0) { s += wt * q; w += wt; } }
  const bil = w ? s / w / 10 : cell / 10, F = await factor(dataDir, new Date(tStart + 7 * HOUR).getUTCMonth() + 1);
  let fac = 1; if (F) { const M = F.meta, ix = Math.round((lon - M.lon0) / M.step), iy = Math.round((lat - M.lat0) / M.step); if (ix >= 0 && iy >= 0 && ix < M.nx && iy < M.ny) fac = F.f[iy * M.nx + ix] / 50; }
  return { cell: cell / 10, bil: +bil.toFixed(2), fine: +(bil * fac).toFixed(2), src: h.src };
}

// the month's CHELSA rain-pattern factor at a point (1 where there is no file), same lookup as the page
export async function rainFactor(dataDir, lat, lon, t) {
  const F = await factor(dataDir, new Date(t + 7 * HOUR).getUTCMonth() + 1); if (!F) return 1;
  const M = F.meta, ix = Math.round((lon - M.lon0) / M.step), iy = Math.round((lat - M.lat0) / M.step);
  return ix >= 0 && iy >= 0 && ix < M.nx && iy < M.ny ? F.f[iy * M.nx + ix] / 50 : 1;
}
