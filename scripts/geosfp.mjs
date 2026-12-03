// NASA GEOS-FP aerosol forecast (Global Modeling and Assimilation Office), the third PM2.5 model, TEST (owner, 3 Dec 2026):
// shown on the developer page only, beside CAMS and SILAM, to see whether its 10-day forecast is worth having.
// Source: the public OPeNDAP (GrADS Data Server) of NASA NCCS, no key:
//   https://opendap.nccs.nasa.gov/dods/GEOS-5/fp/0.25_deg/fcast/tavg3_2d_aer_Nx/tavg3_2d_aer_Nx.<YYYYMMDD>_00
// The 00 UTC run reaches 10 days (81 three-hour means, the first one 21–00 UTC of the day before: GEOS starts from the 21 UTC
// analysis); the 06/12/18 UTC runs are shorter and are not used. Variable pm25, "total reconstructed dry particulate matter
// < 2.5 microns" (dust, sea salt, black and organic carbon, brown carbon, sulphate, nitrate, ammonium), kg/m³ at the surface, on
// the 0.25° (lat) × 0.3125° (lon) grid. The text (.ascii) subset of our box is about 5 MB and takes under a minute.
// Written as data/history/<YYYY-MM>/geosfp-<YYYYMMDD>.json in the layout of the SILAM extracts (scripts/silam.py), regridded along
// longitude to 0.25° (linear; the latitudes are on the grid already): { run, source, lon0, lat0, step, nx, ny, times: [ms of the
// 3-h means' centres], scale: 10, enc: 'int-dx', values }. scripts/silam.mjs interpolates the 3-h means to whole hours when it
// reads them. The history branch keeps the files 35 days, so they also serve the later comparison. Never fails the job.
// Run: node scripts/geosfp.mjs
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://opendap.nccs.nasa.gov/dods/GEOS-5/fp/0.25_deg/fcast/tavg3_2d_aer_Nx';
export const BOX = { lon0: 92.0, lat0: 5.5, step: 0.25, nx: 73, ny: 75 };   // 92–110 E, 5.5–24 N
const SRC = { lat0: -90, dlat: 0.25, lon0: -180, dlon: 0.3125 }, MIN_STEPS = 80, KEEP = 2;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), HIST = process.env.GEOS_HIST || path.join(ROOT, 'data', 'history');
const warn = m => { console.log('GEOS-FP: ' + m); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=GEOS-FP::${m}`); };

async function get(url, timeoutS = 240, tries = 3) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(timeoutS * 1e3), headers: { 'User-Agent': 'sea-haf-pipeline' } });
      const t = await r.text(); if (!r.ok) throw new Error(`HTTP ${r.status}`); if (/GrADS Data Server - error|^Error \{/m.test(t)) throw new Error(t.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)); return t; }
    catch (e) { if (i >= tries - 1) throw e; await new Promise(r => setTimeout(r, 10e3 * (i + 1))); }
  }
}

/** GrADS time (days since 0001-01-01 in its calendar, which runs 2 days ahead of the proleptic Gregorian one) -> ms */
export const gradsMs = v => Math.round((v - 2 - 719162) * 864e5);

/** The text answer of an OPeNDAP .ascii request for one 3-D variable -> { data: Float64Array [t][y][x], nt, ny, nx, time, lat, lon } */
export function parseAscii(txt, name) {
  const lines = txt.split('\n'), head = new RegExp(`^${name}, \\[(\\d+)\\]\\[(\\d+)\\]\\[(\\d+)\\]`);
  let i = lines.findIndex(l => head.test(l)); if (i < 0) throw new Error(`no ${name} in the answer`);
  const [, nt, ny, nx] = head.exec(lines[i]).map(Number), data = new Float64Array(nt * ny * nx).fill(NaN);
  for (i++; i < lines.length && !/^\w+, \[\d+\]/.test(lines[i]); i++) {   // to the first map (time, lat, lon); a blank line ends each time step
    const m = /^\[(\d+)\]\[(\d+)\], (.*)$/.exec(lines[i].trim()); if (!m) continue;
    const t = +m[1], y = +m[2], v = m[3].split(',').map(Number); if (v.length !== nx) throw new Error(`row [${t}][${y}] has ${v.length} values, not ${nx}`);
    for (let x = 0; x < nx; x++) data[(t * ny + y) * nx + x] = v[x] >= 1e14 || !Number.isFinite(v[x]) ? NaN : v[x];
  }
  const axis = n => { const k = lines.findIndex(l => l.startsWith(`${n}, [`)); return k < 0 ? null : lines[k + 1].split(',').map(Number); };
  const miss = data.reduce((n, v) => n + (v !== v), 0); if (miss > data.length / 2) throw new Error(`${miss} of ${data.length} values missing (answer read wrongly?)`);
  return { data, nt, ny, nx, time: axis('time'), lat: axis('lat'), lon: axis('lon') };
}

/** Parsed answer -> extract document (µg/m³ × 10, rows south to north, differences along x; −10 = missing). */
export function toExtract(P, run) {
  const { lon0, lat0, step, nx, ny } = BOX, times = P.time.map(gradsMs), values = [];
  const yIdx = Array.from({ length: ny }, (_, y) => P.lat.findIndex(l => Math.abs(l - (lat0 + y * step)) < 1e-6));
  if (yIdx.some(k => k < 0)) throw new Error('the latitudes of the answer do not cover the box');
  for (let t = 0; t < P.nt; t++) {
    const out = new Array(nx * ny);
    for (let y = 0; y < ny; y++) { let prev = 0; const row = (t * P.ny + yIdx[y]) * P.nx;
      for (let x = 0; x < nx; x++) {
        const lon = lon0 + x * step, f = (lon - P.lon[0]) / (P.lon[1] - P.lon[0]), i0 = Math.max(0, Math.min(P.nx - 2, Math.floor(f))), w = f - i0;
        const v = (1 - w) * P.data[row + i0] + w * P.data[row + i0 + 1], q = v >= 0 ? Math.round(v * 1e9 * 10) : -10;   // kg/m³ -> µg/m³ × 10
        out[y * nx + x] = q - prev; prev = q; } }
    values.push(out);
  }
  return { run, source: 'NASA GMAO GEOS-FP forecast, surface PM2.5 (total reconstructed dry, pm25), 3-h means, regridded to 0.25°',
    lon0, lat0, step, nx, ny, times, scale: 10, enc: 'int-dx', values };
}

/** 00 UTC run dates (YYYYMMDD) on the server, newest first */
export const runsIn = html => [...new Set([...html.matchAll(/tavg3_2d_aer_Nx\.(\d{8})_00\b/g)].map(m => m[1]))].sort().reverse();

async function main() {
  let runs; try { runs = runsIn(await get(`${BASE}/`, 60)); } catch (e) { return warn(`cannot list the runs: ${e.message}`); }
  if (!runs.length) return warn('no 00 UTC run listed');
  const file = d => path.join(HIST, `${d.slice(0, 4)}-${d.slice(4, 6)}`, `geosfp-${d}.json`);
  const todo = []; for (const d of runs.slice(0, KEEP)) if (!(await fs.access(file(d)).then(() => true, () => false))) todo.push(d);
  if (!todo.length) return console.log(`GEOS-FP: runs ${runs.slice(0, KEEP).join(', ')} already extracted`);
  const j0 = Math.round((BOX.lat0 - SRC.lat0) / SRC.dlat), j1 = Math.round((BOX.lat0 + (BOX.ny - 1) * BOX.step - SRC.lat0) / SRC.dlat);
  const i0 = Math.floor((BOX.lon0 - SRC.lon0) / SRC.dlon), i1 = Math.ceil((BOX.lon0 + (BOX.nx - 1) * BOX.step - SRC.lon0) / SRC.dlon);
  for (const d of todo) {
    const t0 = Date.now();
    try {
      const info = await get(`${BASE}/tavg3_2d_aer_Nx.${d}_00.ascii?time`, 60), nt = +(/^time, \[(\d+)\]/m.exec(info)?.[1] || 0);
      if (nt < MIN_STEPS) { warn(`run ${d} has ${nt} time steps (not complete yet): left for the next hour`); continue; }
      const P = parseAscii(await get(`${BASE}/tavg3_2d_aer_Nx.${d}_00.ascii?pm25[0:${nt - 1}][${j0}:${j1}][${i0}:${i1}]`), 'pm25');
      const doc = toExtract(P, d), r0 = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
      if (!(doc.times[0] >= r0 - 6 * 3600e3 && doc.times[0] <= r0 + 3 * 3600e3)) throw new Error(`first time ${new Date(doc.times[0]).toISOString()} does not fit the run (time axis read wrongly?)`);
      const out = file(d); await fs.mkdir(path.dirname(out), { recursive: true }); await fs.writeFile(out + '.tmp', JSON.stringify(doc)); await fs.rename(out + '.tmp', out);
      const st = await fs.stat(out), iso = t => new Date(t).toISOString().slice(0, 13);
      console.log(`GEOS-FP: run ${d}: ${doc.times.length} 3-h means ${iso(doc.times[0])}Z – ${iso(doc.times.at(-1))}Z, ${doc.nx}×${doc.ny} at ${doc.step}°, ${(st.size / 1e6).toFixed(1)} MB, ${((Date.now() - t0) / 1e3).toFixed(0)} s`);
    } catch (e) { warn(`run ${d} not extracted: ${e.message}`); }
  }
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => warn(`failed: ${e.message}`));
