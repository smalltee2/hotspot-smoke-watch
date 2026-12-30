// Where the fire smoke comes from, by country (owner, 30 Dec 2026): silent test, shown on the developer page only.
//
// Method: source tagging in the smoke model the page already runs (index.html, MODEL block; the same code, scripts/model.mjs). Every
// puff knows the fire it came from (snap.si), every fire lies in a country, and the model is linear in the emissions (primary smoke,
// no chemistry), so the smoke at a place is exactly the sum of the parts of the countries; no second run per country is needed.
// It is the principle of the Lagrangian studies of transboundary smoke (NAME over Singapore: Hansen et al. 2019, ACP; Hertwig et al.
// 2015, JGR), with a simpler model. What it says is the share of the FIRE SMOKE at the ground, never of all PM2.5: traffic, dust,
// industry, cooking and secondary particles have no tag here.
//
// Differences from the forecast's own smoke run (which is not touched, nor is the assimilation or the published map):
//   - fires and winds of the last LOOK.days days, not two: smoke of far fires arrives late, and with two days the neighbours' share is
//     too low. Fires: the hotspot archive (hot-YYYYMMDD.csv) before the run's own two days. Winds: met.json keeps 60 h, so each
//     whole UTC day is archived (smw-YYYYMMDD.json, with the observed rain of that run), also for the trajectories below.
//   - all fires are kept (coarser cells when there are many), not the 800 strongest: a cut by strength would favour one country;
//   - emissions before the assimilation: its factors rest on Thai stations mostly, so they would change the shares unevenly.
//
// The range (lo-hi) of a share is the spread over VARIANTS: the wind read 0.25° to the NE / SW (one ECMWF grid length, as in HYSPLIT's
// ensemble), the mean of the 100 m and 925 hPa winds, no plume rise, one emission factor for every fuel. It is a sensitivity range, not
// a confidence interval: what all variants share (missed fires under cloud, no deposition of dry smoke, no chemistry, fires outside
// the map 92-110°E, 5.5-24.5°N such as north-east India) is not in it.
//
// Logs: smo-YYYYMMDD.csv, once a day for the Thai day before, at the hourly reference monitors: the hourly smoke by country, and the
// day's mean of every variant. Judged in the burning season (Feb-Apr 2027) before anything goes to the public page (owner's call):
//   node scripts/smokeorigin.mjs --score data/history    modelled smoke against measured PM2.5, day by day at each station
//   node scripts/smokeorigin.mjs --cwt data/history      the independent check: PSCF and CWT from backward trajectories and the
//                                                       measured PM2.5 alone (no fires, no emissions), by country
import fs from 'node:fs'; import path from 'node:path'; import vm from 'node:vm';
import { unpackMet } from './met.mjs';

const HOUR = 3600e3, DAY = 24 * HOUR, TH = 7 * HOUR, DEG = Math.PI / 180, MPD = 111320;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const LOOK = { days: 5, aheadH: 24, max: 1500, near: [0.1, 0.2, 0.3], far: [0.2, 0.3, 0.5], everyH: 3, budgetMs: 180e3 };
export const CTRY = ['THA', 'MMR', 'LAO', 'KHM', 'VNM', 'CHN', 'OTH'];
export const GRID = { lon0: 92, lat0: 5.5, step: 0.25, nx: 73, ny: 77 };
export const VARIANTS = ['base', 'windNE', 'windSW', 'wind925', 'norise', 'oneEF'];
export const SMO_HEADER = 'time_utc,station_id,kind,smoke,' + CTRY.map(c => c.toLowerCase()).join(',') + ',lookback_h';
const DAYFILE = /^smw-\d{8}\.json$/, ymd = t => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
const histFile = (dir, name, t) => path.join(dir, new Date(t).toISOString().slice(0, 7), `${name}-${ymd(t)}`);

/** the page's own code, one copy: the smoke model, the country of a point and the backward trajectory */
export function loadPage(file = path.join(ROOT, 'index.html')) {
  const html = fs.readFileSync(file, 'utf8'), cut = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i + 1); if (i < 0 || j < 0) throw new Error(`index.html: "${a}" not found`); return html.slice(i, j); };
  const geo = html.match(/id="geoCtry">([\s\S]*?)<\/script>/); if (!geo) throw new Error('index.html: country outlines not found');
  const code = cut('/*MODEL-START*/', '/*MODEL-END*/') + `;const GEO_C=${geo[1]};\n` + cut('function inRing(', '\n') + '\n' + cut('const TRAJ_H=', '\n') + '\n' +
    cut('const CTRY_IDX=', 'const ctryName=') + '\n' + cut('function windAtH(', 'function clearTraj(') + '\n;({clusterSources,simulate,confOK,countryOf,backTraj})';
  return vm.runInContext(code, vm.createContext({ console }), { filename: 'index.html#origin' });
}
/** index in CTRY of a point; a coastal or border fire just outside the simplified outlines takes the nearest country within about 20 km */
export function ctryIndex(P, lat, lon) {
  let iso = P.countryOf(lat, lon);
  for (const r of [0.05, 0.1, 0.2]) { if (iso) break; for (let k = 0; k < 8 && !iso; k++) iso = P.countryOf(lat + r * Math.sin(k * Math.PI / 4), lon + r * Math.cos(k * Math.PI / 4)); }
  const i = CTRY.indexOf(iso); return i < 0 ? CTRY.length - 1 : i;
}

// ---- winds: one file per UTC day
const W_SCALE = { u: 10, v: 10, blh: 0.1, cls: 1, pr: 10, n2: 1e6, u925: 10, v925: 10, u850: 10, v850: 10, z925: 0.1, z850: 0.1 };
const W_VARS = Object.keys(W_SCALE);
/** met.json hours [t0, t0 + 24 h) as whole numbers, each the difference from the hour before (null when the day is not whole in it) */
export function packDay(met, t0) {
  const a = met.times.indexOf(t0); if (a < 0 || met.times[a + 23] !== t0 + 23 * HOUR || !met.grids.every(g => g.up)) return null;
  return { model: met.model, fetched: met.fetched, vars: W_VARS, enc: 'int-dt', scale: W_SCALE, times: met.times.slice(a, a + 24),
    grids: met.grids.map(g => { const n = g.nx * g.ny, data = {};
      for (const k of W_VARS) { const src = g.data[k] ?? g.up[k], q = (t, p) => Math.round(src[(a + t) * n + p] * W_SCALE[k]), out = new Array(24 * n);
        for (let t = 0; t < 24; t++) for (let p = 0; p < n; p++) out[t * n + p] = t ? q(t, p) - q(t - 1, p) : q(0, p); data[k] = out; }
      return { lon0: g.lon0, lat0: g.lat0, step: g.step, nx: g.nx, ny: g.ny, data }; }) };
}
/** writes the days that met.json holds whole, were over when it was fetched, and have no file yet */
export function archiveWinds(met, dir) { const done = [];
  for (let d = Math.floor(met.fetched / DAY) * DAY - DAY; d >= met.times[0]; d -= DAY) { const f = histFile(dir, 'smw', d) + '.json'; if (fs.existsSync(f)) continue;
    const o = packDay(met, d); if (!o) continue; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); done.push(ymd(d)); }
  return done; }
const sameGrid = (A, B) => A.grids.length === B.grids.length && A.grids.every((g, i) => ['lon0', 'lat0', 'step', 'nx', 'ny'].every(k => g[k] === B.grids[i][k]));
/** consecutive winds as one: parts = [{times, grids:[{…, data}]}], each starting where the one before ends (only times < the next part's start are used) */
export function joinWinds(parts, vars) {
  const H = parts.map((p, i) => { const end = parts[i + 1]?.times[0] ?? Infinity; return p.times.filter(t => t < end).length; });
  const times = parts.flatMap((p, i) => p.times.slice(0, H[i]));
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] !== HOUR) throw new Error('winds are not consecutive hours');
  return { vars, times, grids: parts[0].grids.map((g, gi) => { const n = g.nx * g.ny, data = {};
    for (const k of vars) { const out = new Float64Array(times.length * n); let o = 0; parts.forEach((p, i) => { const G = p.grids[gi], a = G.data[k] ?? G.up?.[k], m = H[i] * n; for (let q = 0; q < m; q++) out[o + q] = a[q]; o += m; }); data[k] = out; }
    return { lon0: g.lon0, lat0: g.lat0, step: g.step, nx: g.nx, ny: g.ny, data }; }) };
}
/** the archived days directly before `first` (ms), oldest first; stops at a missing day or another grid */
export function loadWindDays(dir, first, days, like) { const out = [];
  for (let d = Math.floor((first - 1) / DAY) * DAY, k = 0; k < days; k++, d -= DAY) { const f = histFile(dir, 'smw', d) + '.json'; if (!fs.existsSync(f)) break;
    const o = unpackMet(JSON.parse(fs.readFileSync(f, 'utf8'))); if (like && !sameGrid(o, like)) break; out.unshift(o); }
  return out; }

// ---- fires
/** detections as the model wants them; rows: [lat, lon, frp, t, conf, sat, igbp] */
export const toHots = rows => rows.map(([lat, lon, frp, t, conf, sat, igbp]) => ({ lat, lon, frp, t, igbp: igbp ?? null, sat: sat || 'VIIRS', level: conf === 'l' ? 'l' : conf === 'h' ? 'h' : 'n', pass: `${sat}|${Math.round(t / 6e5)}` }));
/** archived detections of the UTC days [from, to): { rows, missing: [days without a file] } */
export function loadHots(dir, from, to) { const rows = [], missing = [];
  for (let d = from; d < to; d += DAY) { const f = histFile(dir, 'hot', d) + '.csv'; if (!fs.existsSync(f)) { missing.push(ymd(d)); continue; }
    for (const l of fs.readFileSync(f, 'utf8').trim().split('\n').slice(1)) { const [t, la, lo, frp, conf, sat, ig] = l.split(','); rows.push([+la, +lo, +frp, Date.parse(t), conf, sat, ig === '' || ig == null ? null : +ig]); } }
  return { rows, missing }; }
/** fire groups with every detection kept, made country by country so that no group lies in two: 0.1° cells as in the forecast for the last
 *  two local days, coarser for the days before (their smoke has spread much wider than a cell); coarser still only when there are too many */
export function groupFires(P, hots, now, byLC = true) {
  const day = (t, lon) => Math.floor((t + lon / 15 * HOUR) / DAY), sets = [new Map(), new Map()], S = [], srcC = [], cell = [];
  for (const h of hots) { h.c ??= ctryIndex(P, h.lat, h.lon); const m = sets[day(h.t, h.lon) >= day(now, h.lon) - 1 ? 0 : 1]; if (!m.has(h.c)) m.set(h.c, []); m.get(h.c).push(h); }
  sets.forEach((m, i) => { let G = [], c0 = null;
    for (c0 of i ? LOOK.far : LOOK.near) { G = [...m].map(([c, hs]) => [c, P.clusterSources(hs, c0, 7.17, byLC, true)]); if (G.reduce((a, g) => a + g[1].length, 0) <= LOOK.max) break; }
    for (const [c, g] of G) for (const s of g) { S.push(s); srcC.push(c); } cell.push(m.size ? c0 : null); });
  return { S, srcC: Int8Array.from(srcC), cell }; }

// ---- the tagged run
/** smoke of one snapshot at a point, added to out[] by country */
export function addAt(snap, lat, lon, srcC, out, w = 1) { const cl = Math.cos(lat * DEG) * MPD;
  for (let i = 0; i < snap.n; i++) { const dy = (lat - snap.lat[i]) * MPD, sy = snap.sy[i]; if (Math.abs(dy) > 3 * sy) continue;
    const dx = (lon - snap.lon[i]) * cl, r2 = dx * dx + dy * dy, s2 = 2 * sy * sy; if (r2 > 4.5 * s2) continue;
    out[srcC[snap.si[i]]] += w * snap.m[i] / (Math.PI * s2) * Math.exp(-r2 / s2) * snap.fz[i]; } }
/** the same for a whole grid: G[c][y * nx + x] */
export function addGrid(snap, srcC, G, g = GRID, w = 1) { const ex = new Float64Array(g.nx);
  for (let i = 0; i < snap.n; i++) { const sy = snap.sy[i], s2 = 2 * sy * sy, cl = Math.cos(snap.lat[i] * DEG) * MPD, rLa = 3 * sy / MPD, rLo = 3 * sy / cl;
    const x0 = Math.max(0, Math.ceil((snap.lon[i] - rLo - g.lon0) / g.step)), x1 = Math.min(g.nx - 1, Math.floor((snap.lon[i] + rLo - g.lon0) / g.step));
    const y0 = Math.max(0, Math.ceil((snap.lat[i] - rLa - g.lat0) / g.step)), y1 = Math.min(g.ny - 1, Math.floor((snap.lat[i] + rLa - g.lat0) / g.step));
    if (x1 < x0 || y1 < y0) continue; const A = G[srcC[snap.si[i]]], amp = w * snap.m[i] / (Math.PI * s2) * snap.fz[i];
    for (let x = x0; x <= x1; x++) { const d = (g.lon0 + x * g.step - snap.lon[i]) * cl; ex[x] = Math.exp(-d * d / s2); }
    for (let y = y0; y <= y1; y++) { const d = (g.lat0 + y * g.step - snap.lat[i]) * MPD, a = amp * Math.exp(-d * d / s2), o = y * g.nx; for (let x = x0; x <= x1; x++) A[o + x] += a * ex[x]; } } }
/** one variant: { sim, srcC } */
export function runVariant(P, name, hots, M, tEnd, now) {
  const { S, srcC, cell } = groupFires(P, hots, now, name !== 'oneEF'); if (!S.length) return { sim: null, srcC, n: 0, cell };
  const off = name === 'windNE' ? 0.25 : name === 'windSW' ? -0.25 : 0;
  const W = { times: M.times, sample: (la, lo, t) => { const o = M.sample(la + off, lo + off, t); if (name === 'wind925') { o.u = 0.5 * (o.u + o.u925); o.v = 0.5 * (o.v + o.v925); } return o; } };
  // a puff an hour (every 30 min in the forecast): enough for 24-h means, half the time
  return { sim: P.simulate(S, W, { ef: 7.17, durH: 6, profile: 'diurnal', plumeRise: name !== 'norise', tEnd, maxAgeH: LOOK.days * 24, releaseS: 3600 }), srcC, n: S.length, cell };
}
const hourAt = (sim, t) => sim ? Math.round((t - sim.hours[0]) / HOUR) : -1;
/** mean over the 24 hours ending at t1 at a point, by country (8 snapshots, every 3 h; hours before the first fire hold no smoke) */
export function day24At(r, lat, lon, t1, each = 1) { const o = new Float64Array(CTRY.length); if (!r.sim) return o; const k = hourAt(r.sim, t1), w = each / 24;
  for (let q = k; q > k - 24; q -= each) if (q >= 0 && q < r.sim.snaps.length) addAt(r.sim.snaps[q], lat, lon, r.srcC, o, w); return o; }

/** the whole step in the hourly run. hot: the run's own detections (UTC today and yesterday); sample: met.mjs sampleMet */
export function smokeOrigin({ met, hot, histDir, stations, now, logDay = null, sampleMet, page = loadPage(), log = () => {} }) {
  const t0 = Date.now(), tNow = Math.floor(now / HOUR) * HOUR, dNow = Math.floor(now / DAY) * DAY, first = dNow - DAY;
  const vars = ['u', 'v', 'blh', 'cls', 'pr', 'n2', 'u925', 'v925'];
  if (!met.grids.every(g => g.up)) throw new Error('met.json has no upper winds yet');
  const old = loadWindDays(histDir, met.times[0], LOOK.days + 1, met), M = joinWinds([...old, met], vars); M.sample = (la, lo, t) => sampleMet(M, la, lo, t);
  // the first day used: LOOK.days back, or where the winds start (the log says how far back a value could see)
  const want = tNow - LOOK.days * DAY, start = Math.max(want, M.times[0]), H = loadHots(histDir, Math.floor(start / DAY) * DAY, first);
  // the run's own detections from `first` on only: a set reused from the last run after an empty FIRMS reply can still hold the day before, which the archive has
  const hots = toHots([...H.rows.filter(r => r[3] >= start), ...hot.filter(r => r[3] >= first)]).filter(h => page.confOK(h, 'n')), lookH = Math.round((tNow - start) / HOUR);
  const tEnd = Math.min(tNow + LOOK.aheadH * HOUR, M.times.at(-1)), nC = CTRY.length, N = GRID.nx * GRID.ny;
  const windows = [{ key: 'past', t1: tNow }, { key: 'next', t1: tEnd }], R = windows.map(() => []), rows = [], info = { ms: {} };
  const dayEnd = logDay ? Date.parse(logDay + 'T00:00:00Z') + DAY - TH : null;   // Thai midnight that ends logDay
  for (const name of VARIANTS) { if (Date.now() - t0 > LOOK.budgetMs) { log(`smoke origin: ${name} and the variants after it left out, ${Math.round((Date.now() - t0) / 1e3)} s used`); break; }   // the range then has fewer runs (file.variants)
    const tv = Date.now(), r = runVariant(page, name, hots, M, tEnd, now);
    if (name === 'base') { info.n = r.n; info.cell = r.cell; info.puffs = r.sim ? Math.max(...r.sim.snaps.map(s => s.n)) : 0; }
    windows.forEach((w, i) => { const G = Array.from({ length: nC }, () => new Float64Array(N)); if (r.sim) { const k = hourAt(r.sim, w.t1);
      for (let q = k; q > k - 24; q -= 3) if (q >= 0 && q < r.sim.snaps.length) addGrid(r.sim.snaps[q], r.srcC, G, GRID, 1 / 8); } R[i].push(G); });
    if (dayEnd) { const back = Math.max(0, Math.round((dayEnd - DAY - start) / HOUR)), f = v => +v.toFixed(2), row = (t, s, kind, o) => rows.push([new Date(t).toISOString().slice(0, 13) + ':00Z', s.id, kind, f(o.reduce((a, b) => a + b, 0)), ...Array.from(o, f), back]);
      for (const s of stations) { row(dayEnd, s, '24h_' + name, day24At(r, s.lat, s.lon, dayEnd));
        if (name === 'base') for (let t = dayEnd - 23 * HOUR; t <= dayEnd; t += HOUR) { const o = new Float64Array(nC), k = hourAt(r.sim, t);
          if (r.sim) for (const q of [k - 1, k]) if (q >= 0 && q < r.sim.snaps.length) addAt(r.sim.snaps[q], s.lat, s.lon, r.srcC, o, 0.5);   // hour-ending mean, as the measurements
          row(t, s, 'h', o); } } }
    info.ms[name] = Date.now() - tv; }
  const file = { generated: now, lookbackH: lookH, wantH: LOOK.days * 24, fires: hots.length, missingDays: H.missing, countries: CTRY, ...GRID, variants: R[0].length,
    windows: windows.map((w, i) => ({ key: w.key, t0: w.t1 - DAY, t1: w.t1, ...packWindow(R[i]) })) };
  info.total = Date.now() - t0;
  return { file, rows, info };
}
/** v[c]: µg/m³ × 10 of the base run; lo[c], hi[c]: the lowest and highest share (%) over the variants. A country without smoke is null. */
export function packWindow(Gs) { const N = Gs[0][0].length, tot = Gs.map(G => { const s = new Float64Array(N); for (const a of G) for (let i = 0; i < N; i++) s[i] += a[i]; return s; });
  const v = [], lo = [], hi = [];
  for (let c = 0; c < Gs[0].length; c++) { const V = new Array(N), L = new Array(N), U = new Array(N); let any = false;
    for (let i = 0; i < N; i++) { V[i] = Math.round(Gs[0][c][i] * 10); let a = 100, b = 0; if (tot[0][i] < 0.5) a = 0;   // no range below 0.5 µg/m³ of smoke in the base run (the page gives no source below 1 µg/m³)
      else Gs.forEach((G, k) => { const s = tot[k][i] > 0 ? 100 * G[c][i] / tot[k][i] : 0; a = Math.min(a, s); b = Math.max(b, s); });
      L[i] = Math.round(a); U[i] = Math.round(b); if (V[i] || U[i]) any = true; }
    v.push(any ? V : null); lo.push(any ? L : null); hi.push(any ? U : null); }
  return { v, lo, hi }; }

// ---------------------------------------------------------------- judging (run by hand on the logs)
const corr = (x, y) => { const n = x.length; if (n < 3) return NaN; const mx = x.reduce((a, b) => a + b) / n, my = y.reduce((a, b) => a + b) / n; let a = 0, b = 0, c = 0; for (let i = 0; i < n; i++) { a += (x[i] - mx) * (y[i] - my); b += (x[i] - mx) ** 2; c += (y[i] - my) ** 2; } return a / Math.sqrt(b * c); };
const monthDirs = dir => fs.readdirSync(dir).filter(d => /^\d{4}-\d{2}$/.test(d)).sort();
const walkFiles = (dir, re) => monthDirs(dir).flatMap(m => fs.readdirSync(path.join(dir, m)).filter(f => re.test(f)).map(f => path.join(dir, m, f))).sort();
/** Thai-day means of the measured PM2.5: Map "id|dayEndMs" -> mean (at least 18 hours) */
const dayMeans = obs => { const m = new Map(); for (const [k, v] of obs) { const i = k.lastIndexOf('|'), t = +k.slice(i + 1), e = Math.ceil((t + TH) / DAY) * DAY - TH, q = k.slice(0, i) + '|' + e, o = m.get(q) || [0, 0]; o[0] += v; o[1]++; m.set(q, o); }
  return new Map([...m].filter(([, o]) => o[1] >= 18).map(([k, o]) => [k, o[0] / o[1]])); };
/** modelled smoke against measured PM2.5: does PM2.5 rise with the modelled smoke, and by how much? minBack: hours the day's start could look back */
export function scoreRows(smo, obsDay, { minBack = 72 } = {}) {
  const by = new Map(), sh = new Float64Array(CTRY.length); let n = 0, nS = 0;
  for (const r of smo) { if (r.kind !== '24h_base' || r.back < minBack) continue; const y = obsDay.get(`${r.id}|${r.t}`); if (y == null) continue; n++; if (r.smoke >= 1) nS++;
    r.c.forEach((v, i) => sh[i] += v); if (!by.has(r.id)) by.set(r.id, [[], []]); const b = by.get(r.id); b[0].push(r.smoke); b[1].push(y); }
  const rs = [...by.values()].filter(b => b[0].length >= 10 && Math.max(...b[0]) >= 1).map(b => corr(b[0], b[1])).filter(Number.isFinite).sort((a, b) => a - b), tot = sh.reduce((a, b) => a + b, 0);
  return { n, nSmoke: nS, stations: by.size, rMedian: rs.length ? rs[rs.length >> 1] : null, rStations: rs.length, share: tot ? Object.fromEntries(CTRY.map((c, i) => [c, +(100 * sh[i] / tot).toFixed(1)])) : null };
}
/** PSCF and CWT on a 0.5° grid. trs: [{ pm, pts: [[lat, lon], …] }]; the weights for cells few paths cross are the usual steps on the mean count */
export function pscfCwt(trs, { step = 0.5, q = 0.75 } = {}) {
  const s = trs.map(t => t.pm).sort((a, b) => a - b), crit = s[Math.min(s.length - 1, Math.floor(q * s.length))], C = new Map();
  for (const t of trs) for (const [la, lo] of t.pts) { const k = Math.floor(la / step) + ':' + Math.floor(lo / step), o = C.get(k) || { n: 0, m: 0, s: 0, lat: (Math.floor(la / step) + 0.5) * step, lon: (Math.floor(lo / step) + 0.5) * step }; o.n++; o.s += t.pm; if (t.pm > crit) o.m++; C.set(k, o); }
  const avg = [...C.values()].reduce((a, c) => a + c.n, 0) / Math.max(1, C.size);
  for (const c of C.values()) { c.w = c.n > 3 * avg ? 1 : c.n > 1.5 * avg ? 0.7 : c.n > avg ? 0.42 : 0.17; c.pscf = c.w * c.m / c.n; c.cwt = c.w * c.s / c.n; }
  return { crit, avg, cells: [...C.values()] };
}
async function main() { const dir = path.resolve(process.argv[3] || 'data/history'), mode = process.argv[2];
  const { loadObsHourly } = await import('./ml2.mjs'), files = walkFiles(dir, /^smo-\d{8}\.csv$/);
  if (mode === '--score') { const obsDay = dayMeans(await loadObsHourly(dir)), smo = [];
    for (const f of files) for (const l of fs.readFileSync(f, 'utf8').trim().split('\n').slice(1)) { const v = l.split(','); smo.push({ t: Date.parse(v[0]), id: v[1], kind: v[2], smoke: +v[3], c: v.slice(4, 4 + CTRY.length).map(Number), back: +v[4 + CTRY.length] }); }
    const r = scoreRows(smo, obsDay); console.log(`${files.length} days; ${r.n} station-days with a measured mean and at least 72 h of look-back, ${r.nSmoke} with >= 1 µg/m³ of modelled smoke`);
    console.log(`day-to-day correlation of modelled smoke and measured PM2.5: median ${r.rMedian?.toFixed(2) ?? '–'} over ${r.rStations} stations`); console.log('share of the modelled smoke by country, %:', JSON.stringify(r.share)); return; }
  if (mode === '--cwt') { const P = loadPage(), wd = walkFiles(dir, DAYFILE); if (wd.length < 4) { console.log(`only ${wd.length} days of winds: at least 4 are needed`); return; }
    const last = Date.parse(path.basename(wd.at(-1)).replace(/smw-(\d{4})(\d\d)(\d\d)\.json/, '$1-$2-$3T00:00:00Z')) + DAY, M = joinWinds(loadWindDays(dir, last, 40), ['u', 'v', 'u925', 'v925', 'u850', 'v850', 'z925', 'z850']);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'stations.json'), 'utf8')), L = (Array.isArray(st) ? st : st.stations || Object.entries(st).map(([id, s]) => ({ id, ...s }))), box = (process.argv[4] || '97.3,17,101.5,20.6').split(',').map(Number), only = process.argv[5];
    const obs = await loadObsHourly(dir), trs = [];
    for (const s of L) { if (only ? String(s.id) !== only : !(s.lon >= box[0] && s.lat >= box[1] && s.lon <= box[2] && s.lat <= box[3]) || s.monitor === false) continue;
      for (let t = M.times[0] + 72 * HOUR; t <= M.times.at(-1); t += 6 * HOUR) { let a = 0, n = 0; for (let h = -2; h <= 3; h++) { const v = obs.get(`${s.id}|${t + h * HOUR}`); if (v != null) { a += v; n++; } } if (n < 3) continue;   // the 6 h around the arrival
        trs.push({ id: s.id, pm: a / n, pts: P.backTraj(M, s.lat, s.lon, 500, t, 72, 0, 0).slice(1) }); } }
    if (!trs.length) { console.log('no trajectory with a measured PM2.5'); return; }
    const R = pscfCwt(trs), by = {}; for (const c of R.cells) { const k = CTRY[ctryIndex(P, c.lat, c.lon)], o = by[k] ||= { cells: 0, n: 0, pscf: 0, cwt: 0 }; o.cells++; o.n += c.n; o.pscf += c.pscf; o.cwt += c.cwt; }
    console.log(`${trs.length} trajectories (500 m, 72 h back) at ${new Set(trs.map(t => t.id)).size} stations, ${new Date(M.times[0]).toISOString().slice(0, 10)} to ${new Date(M.times.at(-1)).toISOString().slice(0, 10)}; high = above ${R.crit.toFixed(1)} µg/m³ (75th percentile)`);
    for (const [k, o] of Object.entries(by).sort((a, b) => b[1].cwt / b[1].cells - a[1].cwt / a[1].cells)) console.log(`${k}: ${(100 * o.n / R.cells.reduce((a, c) => a + c.n, 0)).toFixed(0)} % of the path hours, mean PSCF ${(o.pscf / o.cells).toFixed(2)}, mean CWT ${(o.cwt / o.cells).toFixed(1)} µg/m³ over ${o.cells} cells`);
    console.log('highest CWT cells:', R.cells.sort((a, b) => b.cwt - a.cwt).slice(0, 8).map(c => `${c.lat},${c.lon} ${CTRY[ctryIndex(P, c.lat, c.lon)]} ${c.cwt.toFixed(0)}`).join('; ')); return; }
  console.log('use: node scripts/smokeorigin.mjs --score|--cwt <history folder> [lon0,lat0,lon1,lat1] [station id]'); }
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main().catch(e => { console.error(e); process.exitCode = 1; });
