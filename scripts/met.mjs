// Meteorology for the dispersion model, the regression kriging and the page's weather layers, fetched every 12 h (CFG.met.refreshH)
// from Open-Meteo with a fixed model (ECMWF IFS HRES, 9 km) so runs are reproducible.
// Two nested grids: fine over northern Thailand, coarse over the whole domain.
// Stored per grid as flat arrays [time][iy][ix] for: u, v (100 m wind, m/s), blh (m), cls (Pasquill–Gifford class ×2), pr (mm/h: the
// rain of the hour ending at the time stamp), t2 (°C), u10, v10 (10 m wind, m/s), rh (%), cc (total cloud cover, %) and
// n2 (Brunt–Väisälä frequency squared between 850 and 700 hPa, s⁻², for the Sofiev et al. 2012 plume height; from ECMWF IFS 0.25°,
// because the 9 km HRES feed on Open-Meteo has no pressure levels).
// Upper winds for the backward trajectories (g.up, same nodes and time axis; ECMWF IFS 0.25°): u, v at 925, 850 and 700 hPa (m/s) and
// the height of those levels above the ground (m, geopotential height minus the node's ground height); the 925 hPa height is not
// requested (Open-Meteo counts 10 variables as one call) but follows from the 850 hPa height and temperature (hypsometric equation).

export const MET_MODEL = 'ecmwf_ifs';
const PL_VARS = 'temperature_850hPa,temperature_700hPa,geopotential_height_850hPa,geopotential_height_700hPa,wind_speed_925hPa,wind_direction_925hPa,wind_speed_850hPa,wind_direction_850hPa,wind_speed_700hPa,wind_direction_700hPa';
export const UP_VARS = ['u925', 'v925', 'u850', 'v850', 'u700', 'v700', 'z925', 'z850', 'z700'];
export const N2_DEFAULT = 1e-4;   // used if the pressure-level request fails
const VARS = 'wind_speed_10m,wind_direction_10m,wind_speed_100m,wind_direction_100m,boundary_layer_height,shortwave_radiation,cloud_cover,precipitation,temperature_2m,relative_humidity_2m';
const DEG = Math.PI / 180;

// Pasquill–Gifford class (1=A … 6=F) from 10 m wind, insolation and cloud, after Turner (1970). Same as the page.
export function pgClass(u, sw, cc) {
  if (cc >= 90) return 4;   // overcast: neutral (D) day or night, Turner (1970)
  if (sw > 10) {
    const ins = sw > 600 ? 0 : sw > 300 ? 1 : 2;
    const T = [[1, 1.5, 2], [1.5, 2, 3], [2, 2.5, 3], [3, 3.5, 4], [3, 4, 4]];
    return T[u < 2 ? 0 : u < 3 ? 1 : u < 5 ? 2 : u < 6 ? 3 : 4][ins];
  }
  const cloudy = cc >= 50;
  if (u < 2) return 6; if (u < 3) return cloudy ? 5 : 6; if (u < 5) return cloudy ? 4 : 5; return 4;
}

export async function fetchMet(grids, { get, sleep, log, pastDays = 3, forecastDays = 4, keepFrom, keepTo }) {
  const out = { model: MET_MODEL, fetched: Date.now(), vars: ['u', 'v', 'blh', 'cls', 'pr', 'n2', 't2', 'u10', 'v10', 'rh', 'cc'], times: null, grids: [] };   // t2 °C, u10/v10 m/s, cc total cloud cover %: shown on the page (weather layers, weather icon)
  for (const gs of grids) {
    const nx = Math.round((gs.bbox[2] - gs.bbox[0]) / gs.step) + 1, ny = Math.round((gs.bbox[3] - gs.bbox[1]) / gs.step) + 1;
    const pts = []; for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) pts.push([gs.bbox[1] + iy * gs.step, gs.bbox[0] + ix * gs.step]);
    const per = [], elev = [];
    for (let i = 0; i < pts.length; i += 100) {
      const c = pts.slice(i, i + 100);
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${c.map(p => p[0].toFixed(3)).join(',')}&longitude=${c.map(p => p[1].toFixed(3)).join(',')}` +
        `&hourly=${VARS}&models=${MET_MODEL}&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT&past_days=${pastDays}&forecast_days=${forecastDays}`;
      let js = await (await get(url)).json(); if (!Array.isArray(js)) js = [js];
      for (const o of js) { if (!out.times) out.times = o.hourly.time.map(s => s * 1000); per.push(o.hourly); elev.push(Math.round(o.elevation ?? 0)); }
      if (i + 100 < pts.length) await sleep(12000); // ≤ 500 locations/min
    }
    // free-troposphere stability N² = (g/θ)·dθ/dz between 850 and 700 hPa (ECMWF IFS 0.25°), same time axis
    const n2At = [], upAt = []; let n2ok = true;
    try {
      for (let i = 0; i < pts.length; i += 100) {
        await sleep(12000);
        const c = pts.slice(i, i + 100);
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${c.map(p => p[0].toFixed(3)).join(',')}&longitude=${c.map(p => p[1].toFixed(3)).join(',')}` +
          `&hourly=${PL_VARS}&models=ecmwf_ifs025&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT&past_days=${pastDays}&forecast_days=${forecastDays}`;
        let js = await (await get(url)).json(); if (!Array.isArray(js)) js = [js];
        for (const o of js) { const h = o.hourly, T0 = h.time.map(s => s * 1000);
          n2At.push(t => { const k = T0.indexOf(t); if (k < 0) return null;
            const t8 = h.temperature_850hPa?.[k], t7 = h.temperature_700hPa?.[k], z8 = h.geopotential_height_850hPa?.[k], z7 = h.geopotential_height_700hPa?.[k];
            if ([t8, t7, z8, z7].some(x => x == null) || z7 - z8 < 500) return null;
            const th8 = (t8 + 273.15) * Math.pow(1000 / 850, 0.2857), th7 = (t7 + 273.15) * Math.pow(1000 / 700, 0.2857);
            return Math.min(6e-4, Math.max(0, 9.81 / (0.5 * (th8 + th7)) * (th7 - th8) / (z7 - z8))); });
          const zg = o.elevation ?? 0;
          upAt.push(t => { const k = T0.indexOf(t); if (k < 0) return null; const r = {};
            for (const L of [925, 850, 700]) { const ws = h[`wind_speed_${L}hPa`]?.[k], wd = h[`wind_direction_${L}hPa`]?.[k];
              if (ws == null || wd == null) return null; r['u' + L] = -ws * Math.sin(wd * DEG); r['v' + L] = -ws * Math.cos(wd * DEG); }
            const z8 = h.geopotential_height_850hPa?.[k], z7 = h.geopotential_height_700hPa?.[k], t8 = h.temperature_850hPa?.[k];
            if (z8 == null || z7 == null || t8 == null) return null;
            // 925 hPa height: hypsometric equation from 850 hPa with the 850 hPa temperature + 3 K for the warmer layer below (±20 m)
            r.z925 = z8 - 287.05 / 9.80665 * (t8 + 273.15 + 3) * Math.log(925 / 850) - zg; r.z850 = z8 - zg; r.z700 = z7 - zg;
            return r; }); }
      }
    } catch (e) { n2ok = false; log(`met ${gs.name}: N² (850–700 hPa) unavailable, using ${N2_DEFAULT} s⁻²: ${e.message}`); }
    await sleep(12000);   // keep under Open-Meteo's per-minute limit before the next grid
    // keep the useful time window
    const T = out.times, a = Math.max(0, T.findIndex(t => t >= keepFrom)), b = keepTo ? Math.max(a + 1, T.findLastIndex(t => t <= keepTo) + 1) : T.length, nt = b - a;
    const N = nt * nx * ny, d = { u: new Array(N), v: new Array(N), blh: new Array(N), cls: new Array(N), pr: new Array(N), n2: new Array(N), t2: new Array(N), u10: new Array(N), v10: new Array(N), rh: new Array(N), cc: new Array(N) };
    let missBLH = 0, n2miss = 0, upMiss = 0; const up = Object.fromEntries(UP_VARS.map(k => [k, new Array(N)]));
    for (let p = 0; p < pts.length; p++) {
      const h = per[p];
      for (let k = 0; k < nt; k++) {
        const t = a + k, i = k * nx * ny + p;
        const ws = h.wind_speed_100m?.[t] ?? h.wind_speed_10m?.[t] ?? 2, wd = (h.wind_direction_100m?.[t] ?? h.wind_direction_10m?.[t] ?? 0) * DEG;
        d.u[i] = Math.round(-ws * Math.sin(wd) * 10) / 10; d.v[i] = Math.round(-ws * Math.cos(wd) * 10) / 10;
        const sw = h.shortwave_radiation?.[t] ?? 0, blh = h.boundary_layer_height?.[t];
        if (blh == null) missBLH++;
        d.blh[i] = Math.round((blh ?? (sw > 50 ? 1500 : 300)) / 10) * 10;
        d.cls[i] = Math.round(pgClass(h.wind_speed_10m?.[t] ?? ws * 0.7, sw, h.cloud_cover?.[t] ?? 50) * 2);
        d.pr[i] = Math.round((h.precipitation?.[t] ?? 0) * 10) / 10;
        d.t2[i] = Math.round((h.temperature_2m?.[t] ?? 25) * 10) / 10; d.rh[i] = Math.round(h.relative_humidity_2m?.[t] ?? 70); d.cc[i] = Math.round(h.cloud_cover?.[t] ?? 50);
        const ws10 = h.wind_speed_10m?.[t] ?? ws * 0.7, wd10 = (h.wind_direction_10m?.[t] ?? h.wind_direction_100m?.[t] ?? 0) * DEG;
        d.u10[i] = Math.round(-ws10 * Math.sin(wd10) * 10) / 10; d.v10[i] = Math.round(-ws10 * Math.cos(wd10) * 10) / 10;
        const n2 = n2ok && n2At[p] ? n2At[p](T[t]) : null;
        if (n2 == null) n2miss++;
        d.n2[i] = Math.round((n2 ?? N2_DEFAULT) * 1e6) / 1e6;
        // upper winds missing (request failed): the 100 m wind and nominal level heights, so trajectories still run (logged)
        const uq = n2ok && upAt[p] ? upAt[p](T[t]) : null; if (!uq) upMiss++;
        for (const L of [925, 850, 700]) { up['u' + L][i] = Math.round((uq ? uq['u' + L] : d.u[i]) * 10) / 10; up['v' + L][i] = Math.round((uq ? uq['v' + L] : d.v[i]) * 10) / 10; }
        up.z925[i] = Math.round(uq ? uq.z925 : 750); up.z850[i] = Math.round(uq ? uq.z850 : 1500); up.z700[i] = Math.round(uq ? uq.z700 : 3100);
      }
    }
    out.times = T; out.grids.push({ lon0: gs.bbox[0], lat0: gs.bbox[1], step: gs.step, nx, ny, a, nt, data: d, up, elev });   // elev: m, the height Open-Meteo used for t2 at each node
    log(`met ${gs.name}: ${pts.length} points × ${nt} h at ${gs.step}° (${MET_MODEL})${missBLH ? `, BLH missing in ${missBLH} values (filled)` : ''}${n2miss ? `, N² default in ${n2miss} of ${N} values` : ''}${upMiss ? `, upper winds missing in ${upMiss} of ${N} values (100 m wind used)` : ''}`);
  }
  // all grids share one time axis window: use the first grid's
  const g0 = out.grids[0]; out.times = out.times.slice(g0.a, g0.a + g0.nt);
  for (const g of out.grids) { delete g.a; delete g.nt; }
  return out;
}

// bilinear in space, linear in time, on the finest grid that contains the point; within MET_TAPER degrees of a finer grid's edge
// the finer and the next coarser grid are blended (weight 1 inside, smoothly 0 at the edge) so the nested grids join without a step.
// The page uses the same weights.
export const MET_TAPER = 0.5;
export function metEdgeW(g, lat, lon) {
  const d = Math.min(lon - g.lon0, g.lon0 + (g.nx - 1) * g.step - lon, lat - g.lat0, g.lat0 + (g.ny - 1) * g.step - lat);
  if (d <= 0) return 0; if (d >= MET_TAPER) return 1; const x = d / MET_TAPER; return x * x * (3 - 2 * x);
}
// [grid, weight] pairs summing to 1; the coarsest grid takes the rest (and covers points outside every grid, clamped to its edge)
export function metWeights(M, lat, lon) {
  const G = M.grids, out = []; let r = 1;
  for (let gi = 0; gi < G.length && r > 1e-9; gi++) { const g = G[gi], w = gi < G.length - 1 ? r * metEdgeW(g, lat, lon) : r; if (w > 0) { out.push([g, w]); r -= w; } }
  return out;
}
export function sampleMet(M, lat, lon, t) {
  const T = M.times, nt = T.length;
  let ft = (t - T[0]) / 3600e3; ft = Math.min(Math.max(ft, 0), nt - 1.0001);
  const it = Math.floor(ft), at = ft - it, o = {};
  for (const k of M.vars) o[k] = 0;
  for (const [g, gw] of metWeights(M, lat, lon)) {
    let fx = (lon - g.lon0) / g.step, fy = (lat - g.lat0) / g.step;
    fx = Math.min(Math.max(fx, 0), g.nx - 1.0001); fy = Math.min(Math.max(fy, 0), g.ny - 1.0001);
    const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy, nxy = g.nx * g.ny;
    for (const k of M.vars) { const a = g.data[k]; let s = 0;
      for (const [dt, wt] of [[0, 1 - at], [1, at]]) { const b = (it + dt) * nxy;
        s += wt * ((1 - ax) * (1 - ay) * a[b + iy * g.nx + ix] + ax * (1 - ay) * a[b + iy * g.nx + ix + 1] + (1 - ax) * ay * a[b + (iy + 1) * g.nx + ix] + ax * ay * a[b + (iy + 1) * g.nx + ix + 1]); }
      o[k] += gw * s; }
  }
  o.cls /= 2; o.ws = Math.hypot(o.u, o.v);
  return o;
}

// Compact copy for the web page: same values (already rounded to 0.1 m/s, 10 m, 0.1 mm/h), stored as integers and
// as differences from the previous hour at the same grid point, which gzip compresses well. Trimmed to [from, to].
export const MET_SCALE = { u: 10, v: 10, blh: 0.1, cls: 1, pr: 10, n2: 1e6, t2: 10, u10: 10, v10: 10, rh: 1, cc: 1 };
export function packMet(M, from, to) {
  const T = M.times, a = Math.max(0, T.findIndex(t => t >= from)), b = Math.max(a + 1, T.findLastIndex(t => t <= to) + 1), nt = b - a;
  const grids = M.grids.map(g => {
    const n = g.nx * g.ny, data = {};
    for (const k of M.vars) {
      const src = g.data[k], sc = MET_SCALE[k] ?? 1, out = new Array(nt * n);
      for (let t = 0; t < nt; t++) for (let p = 0; p < n; p++) {
        const q = Math.round(src[(a + t) * n + p] * sc);
        out[t * n + p] = t ? q - Math.round(src[(a + t - 1) * n + p] * sc) : q;
      }
      data[k] = out;
    }
    return { lon0: g.lon0, lat0: g.lat0, step: g.step, nx: g.nx, ny: g.ny, data, ...(g.elev ? { elev: g.elev } : {}) };
  });
  return { model: M.model, fetched: M.fetched, vars: M.vars, enc: 'int-dt', scale: MET_SCALE, times: T.slice(a, b), grids };
}
// Winds for the page's backward trajectories (data/met-traj.json, loaded only when a trajectory is asked for): 10 m, 100 m and the
// 925/850/700 hPa winds with those levels' heights above ground, same packing as met-web.json, over [from, to].
export const TRAJ_VARS = ['u10', 'v10', 'u', 'v', ...UP_VARS];
export const TRAJ_SCALE = { u10: 10, v10: 10, u: 10, v: 10, u925: 10, v925: 10, u850: 10, v850: 10, u700: 10, v700: 10, z925: 0.1, z850: 0.1, z700: 0.1 };
export function packTraj(M, from, to) {
  if (!M.grids.every(g => g.up)) return null;
  const T = M.times, a = Math.max(0, T.findIndex(t => t >= from)), b = Math.max(a + 1, T.findLastIndex(t => t <= to) + 1), nt = b - a;
  const grids = M.grids.map(g => {
    const n = g.nx * g.ny, data = {};
    for (const k of TRAJ_VARS) {
      const src = g.data[k] ?? g.up[k], sc = TRAJ_SCALE[k], out = new Array(nt * n);
      for (let t = 0; t < nt; t++) for (let p = 0; p < n; p++) {
        const q = Math.round(src[(a + t) * n + p] * sc);
        out[t * n + p] = t ? q - Math.round(src[(a + t - 1) * n + p] * sc) : q;
      }
      data[k] = out;
    }
    return { lon0: g.lon0, lat0: g.lat0, step: g.step, nx: g.nx, ny: g.ny, data };
  });
  return { model: M.model + ' (10 m, 100 m) + ecmwf_ifs025 (925/850/700 hPa)', fetched: M.fetched, vars: TRAJ_VARS, enc: 'int-dt', scale: TRAJ_SCALE, times: T.slice(a, b), grids };
}
export function unpackMet(P) {
  if (P.enc !== 'int-dt') return P;
  const nt = P.times.length;
  for (const g of P.grids) { const n = g.nx * g.ny;
    for (const k of P.vars) { const d = g.data[k], sc = P.scale[k] ?? 1, out = new Float64Array(d.length);
      for (let p = 0; p < n; p++) { let q = 0; for (let t = 0; t < nt; t++) { q += d[t * n + p]; out[t * n + p] = q / sc; } }
      g.data[k] = out; } }
  delete P.enc; return P;
}
