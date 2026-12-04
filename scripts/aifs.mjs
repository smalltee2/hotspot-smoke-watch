// AIFS ENS (ECMWF's machine-learning ensemble) beside the current weather, TEST of the developer page (owner, 3 Dec 2026).
// Reads the extracts of scripts/aifs_ens.py (data/history/<YYYY-MM>/aifsens-<YYYYMMDD>00.json: ensemble mean / spread / rain chance
// at 0.25°, 6-hourly) and gives them the same downscaling as the current ECMWF IFS weather:
//   temperature  the ensemble mean, brought to sea level with the AIFS orography and back down to the 0.025° DEM (6.5 °C/km), plus
//                the Air4Thai stations' kriged residuals (scripts/t2down.mjs downscaleT2, run on AIFS's own errors, so its own
//                day/night bias is corrected, not the IFS one)
//   rain         the ensemble mean rate of each 6-h block × the month's CHELSA rain pattern (as the page's ECMWF rain)
//   wind         the ensemble mean 10-m wind, bilinear (as the page's ECMWF wind)
// Then the same steps as the IFS weather, by the same code (aifsMet below is read by sampleMet, rainDiag, downscaleT2 and the weather
// ML of update.mjs) with AIFS's own experts, logs and fitted weights (owner, 3 Dec 2026: the same methods, only the input differs).
// Nothing of the IFS forecast system reads AIFS; update.mjs also logs AIFS and the current weather at the stations (aifscmp-*.csv) and
// scripts/aifs_score.mjs scores both on the measurements.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const H = 3600e3;
export const AIFS = { keepRuns: 4, maxAgeH: 36, maxLeadH: 120 };

const inflate = (b, sc) => { if (!b) return null; const buf = zlib.inflateSync(Buffer.from(b, 'base64')), q = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const o = new Float32Array(q.length); for (let i = 0; i < q.length; i++) o[i] = q[i] === -32768 ? NaN : q[i] / sc; return o; };

/** extract document -> { run, times, lon0, lat0, step, nx, ny, members, oro: Float32Array|null, f: { t2: [Float32Array per step], ... } } */
export function decodeAifs(doc) {
  if (!doc?.fields || !Array.isArray(doc.times)) return null;
  const f = {}; for (const [k, a] of Object.entries(doc.fields)) f[k] = a.map(b => inflate(b, doc.scale[k]));
  const { fields, oro, ...rest } = doc; return { ...rest, oro: inflate(oro, 1), f };
}

/** the newest runs in the history folder (newest first), at most `keep`, none older than 6 days */
export async function loadAifsRuns(histDir, now, keep = AIFS.keepRuns) {
  const files = [];
  for (const e of await fs.readdir(histDir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(histDir, e.name)).catch(() => [])) if (/^aifsens-\d{10}\.json$/.test(f)) files.push(path.join(histDir, e.name, f));
  files.sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
  const out = [];
  for (const f of files.slice(0, keep)) { try { const d = decodeAifs(JSON.parse(await fs.readFile(f, 'utf8'))); if (d && d.run > now - 6 * 864e5) out.push(d); } catch { } }
  return out;
}

const bil = (R, a, lat, lon) => { if (!a) return null; const fx = (lon - R.lon0) / R.step, fy = (lat - R.lat0) / R.step; if (fx < 0 || fy < 0 || fx > R.nx - 1 || fy > R.ny - 1) return null;
  const x0 = Math.min(R.nx - 2, Math.floor(fx)), y0 = Math.min(R.ny - 2, Math.floor(fy)), ax = fx - x0, ay = fy - y0, i = y0 * R.nx + x0;
  const v = (1 - ax) * (1 - ay) * a[i] + ax * (1 - ay) * a[i + 1] + (1 - ax) * ay * a[i + R.nx] + ax * ay * a[i + R.nx + 1]; return Number.isFinite(v) ? v : null; };

/** an instantaneous field (t2, t2sd, u10, v10, ws10) at time t: bilinear, linear between the 6-hourly steps; null outside the run */
export function aifsAt(R, k, lat, lon, t) {
  const T = R.times; if (t < T[0] || t > T[T.length - 1]) return null;
  let i = T.findIndex(x => x >= t); if (T[i] === t) return bil(R, R.f[k][i], lat, lon);
  const a = (t - T[i - 1]) / (T[i] - T[i - 1]), v0 = bil(R, R.f[k][i - 1], lat, lon), v1 = bil(R, R.f[k][i], lat, lon);
  return v0 == null || v1 == null ? null : (1 - a) * v0 + a * v1;
}
/** a 6-h block field (pr mm/h, p1 %) for the hour ENDING t: the block (T[i-1], T[i]] holding the middle of the hour */
export function aifsBlockAt(R, k, lat, lon, t) {
  const m = t - H / 2, T = R.times, i = T.findIndex((x, j) => j > 0 && m > T[j - 1] && m <= x); return i < 0 ? null : bil(R, R.f[k][i], lat, lon);
}

/** a met-like object (scripts/met.mjs layout, one grid, hourly, Float32) of the AIFS ensemble mean from `from` to `to`, each hour
 *  from the newest run that holds it, read by the same code as the IFS weather (sampleMet, t2Down, downscaleT2, rainDiag):
 *    t2, rh, u10, v10, ws10   instantaneous, linear between the 6-hourly steps (ws10: the members' mean speed, the wind the
 *                       station logs use, as the speed of the mean wind is too low where the members disagree)
 *    pr                 the rain of the hour ending t: the mean rate of the 6-h block holding that hour (AIFS has no hourly rain)
 *  (no 100-m wind and no boundary layer: sampleMet's ws, from u/v, is NaN, a missing input to the weather ML, as in training);
 *  null without orography (the terrain step needs the model's heights) */
export function aifsMet(runs, from, to, vars = ['t2', 'pr', 'rh', 'u10', 'v10', 'ws10']) {
  const R0 = runs[0]; if (!R0?.oro) return null;
  const times = []; for (let t = Math.ceil(from / H) * H; t <= to; t += H) times.push(t);
  const n = R0.nx * R0.ny, same = r => r.nx === R0.nx && r.ny === R0.ny, data = {};
  for (const k of vars) {
    const a = data[k] = new Float32Array(times.length * n).fill(NaN), block = k === 'pr';
    times.forEach((t, j) => { const R = runs.find(r => same(r) && r.f[k] && (block ? t > r.times[0] : t >= r.times[0]) && t <= r.times[r.times.length - 1]); if (!R) return;
      if (block) { const m = t - H / 2, i = R.times.findIndex((x, q) => q > 0 && m > R.times[q - 1] && m <= x), f = R.f[k][i]; if (f) a.set(f, j * n); return; }
      const i = R.times.findIndex(x => x >= t), w = R.times[i] === t ? 1 : (t - R.times[i - 1]) / (R.times[i] - R.times[i - 1]), f1 = R.f[k][i], f0 = w === 1 ? f1 : R.f[k][i - 1];
      if (!f0 || !f1) return; for (let p = 0; p < n; p++) a[j * n + p] = (1 - w) * f0[p] + w * f1[p]; });
    // hours before the oldest run stay missing (the radar and station checks of past hours skip them: no forecast was made for them);
    // a gap between runs takes the next held hour (the last one at the end), so the time interpolation of forecast hours never meets
    // a missing hour; a field no run has (rh of the runs extracted before 2d was read) stays missing
    const j0 = times.findIndex((_, j) => !Number.isNaN(a[j * n])); if (j0 < 0) { if (k === 't2') return null; continue; }
    for (let j = j0; j < times.length; j++) if (Number.isNaN(a[j * n])) { let q = j; while (q < times.length && Number.isNaN(a[q * n])) q++; if (q >= times.length) { q = j; while (Number.isNaN(a[q * n])) q--; } a.copyWithin(j * n, q * n, q * n + n); }
  }
  return { times, vars, grids: [{ lon0: R0.lon0, lat0: R0.lat0, step: R0.step, nx: R0.nx, ny: R0.ny, elev: Array.from(R0.oro, v => (Number.isFinite(v) ? v : 0)), data }] };
}

export const CMP_HEADER = 'issued_utc,run_utc,valid_utc,lead_h,station_id,elev_m,t2_ec_down,t2_ec_terrain,t2_ai_raw,t2_ai_terrain,t2_ai_down,t2_ai_sd,pr6_ec,pr6_ai,p1_ai,ws10_ec,ws10_ai,p3_ai';
