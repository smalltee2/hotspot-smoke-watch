// Applies CFG.climBlend (scripts/update.mjs): the pull of the long-lead PM2.5 forecast toward the station climatology,
//   ln(B+1) = (1−w)·ln(F+1) + w·ln(C+1),   w by lead (weights printed by scripts/fit_clim_blend.mjs, never set by hand)
// to the series that is PUBLISHED for a monitor. The logs (fcst-*.csv, climfc-*.csv) keep the forecast before the blend, so the
// fit, the learning corrections and the daily checks always see the same quantity whatever the weights are.
// With all weights zero (the state until the fit has run) nothing is changed and the caller gets null.

/** weight at lead L (h) from a table [[lead, w], …] sorted by lead: 0 before the first lead (the fit has no rows there), linear
 *  between the leads, the last weight beyond the last lead. */
export function climW(tab, L) {
  if (!tab?.length || L < tab[0][0]) return 0;
  for (let k = 1; k < tab.length; k++) if (L <= tab[k][0]) { const [a, wa] = tab[k - 1], [b, wb] = tab[k]; const f = (L - a) / (b - a); return wa * (1 - f) + wb * f; }
  return tab[tab.length - 1][1];
}
export const climActive = tab => !!tab && tab.some(([, w]) => w > 0);
export const blendLn = (F, lnC, w) => Math.exp((1 - w) * Math.log(F + 1) + w * lnC) - 1;

/** The station 24-h mean forecast (update.mjs, fc24) and the share of it that is forecast. */
export const PERSIST24 = {
  // station 24-h forecast = w(L)·persistence + (1−w(L))·corrected forecast, L = lead in hours. Least-squares weights fitted on the
  // 2024–26 hindcast replay (all monitors, 24-h means; replay/fit_blend.py) and checked by leave-one-season-out: 1 h 0.97, 3 h 0.94,
  // 6 h 0.89, 12 h 0.78, 24 h 0.68; at 48 h the fitted 0.59 did not beat 0.5 out of season, so 0.5 is kept from 48 h on.
  // Linear in ln(L) between the fitted leads.
  byLead: [[1, 0.97], [3, 0.94], [6, 0.89], [12, 0.78], [24, 0.68], [48, 0.5]],
  // SEA-HAF v1.0 (6 Oct 2026): inside the northern fire belt (17.5–22.5°N, 97–105.5°E) persistence carries more weight at 24 and 48 h.
  // Weights refitted on the belt's reference monitors of the 2024–26 replay (replay/belt_v1.py): 0.74 at 24 h, 0.65 at 48 h; leads up to
  // 12 h keep the weights above (the 6-h refit, pure persistence, lost to them). Leave-one-season-out over the belt (all sites, 24-h
  // means): 48-h MSE −12 % [7, 17], sites beating persistence at 48 h 55 % → 87 %; 24 h unchanged; outside the belt nothing changes.
  belt: { box: [97, 17.5, 105.5, 22.5], byLead: [[1, 0.97], [3, 0.94], [6, 0.89], [12, 0.78], [24, 0.74], [48, 0.65]] }
};
const inBelt = s => { const B = PERSIST24.belt.box; return s.lon >= B[0] && s.lon <= B[2] && s.lat >= B[1] && s.lat <= B[3]; };
/** weight of persistence (the current 24-h mean) at lead L (h) for station s { lat, lon } */
export function persistW(L, s = null) {
  const T = s && inBelt(s) ? PERSIST24.belt.byLead : PERSIST24.byLead; if (L <= T[0][0]) return T[0][1]; if (L >= T[T.length - 1][0]) return T[T.length - 1][1];
  let k = 0; while (T[k + 1][0] < L) k++; const a = (Math.log(L) - Math.log(T[k][0])) / (Math.log(T[k + 1][0]) - Math.log(T[k][0])); return T[k][1] + a * (T[k + 1][1] - T[k][1]);
}

/** One station. corr = hourly forecast by index of hours (null where missing), fc24 = its 24-h mean series or null, jNow = index of
 *  the current hour, lnClim(t) = ln(C+1) of the station for the valid time t (NaN when the station has no climatology).
 *  -> { corr, fc24, n } with new arrays (n = hours changed), or null when nothing changes.
 *  The 24-h mean moves by the mean change of the forecast hours inside its 24-h window, times the forecast's share (shiftFc24);
 *  s = the station { lat, lon }. */
export function climBlendSeries(corr, fc24, hours, jNow, tab, lnClim, s = null, HOURMS = 3600e3) {
  if (!climActive(tab) || !corr) return null;
  const out = corr.slice(), d = new Array(corr.length).fill(0); let n = 0;
  for (let j = jNow + 1; j < corr.length; j++) { const F = corr[j]; if (F == null) continue;
    const w = climW(tab, Math.round((hours[j] - hours[jNow]) / HOURMS)); if (!(w > 0)) continue;
    const lc = lnClim(hours[j]); if (!Number.isFinite(lc)) continue;
    const B = Math.max(0, Math.round(blendLn(F, lc, w) * 10) / 10); d[j] = B - F; out[j] = B; n++; }
  if (!n) return null;
  return { corr: out, fc24: shiftFc24(fc24, d, jNow, s), n };
}
/** The 24-h mean series fc24 moved by the mean change d (by hour index) of the forecast hours inside each 24-h window, times the share
 *  of the forecast in fc24 (1 − persistW: fc24 = w·persistence + (1 − w)·mean of the hourly series, so this is the fc24 the changed
 *  series would have given); null when fc24 is null. Until 24 Dec 2026 it moved by the full change: with `ll` the 48-h value (valid
 *  19–24 Dec 2026, 10,258 station-hours, 722 above 37.5) scored ETS 0.116, RMSE 10.5, 322 caught, 79 % false alarms; by the share
 *  0.177, 8.7, 298, 69 % (before ll 0.183, 8.3, 215, 58 %); owner's decision. Shared by the climatology blend and the long-lead correction (scripts/longlead.mjs). */
export function shiftFc24(fc24, d, jNow, s = null) {
  if (!fc24) return null;
  const f24 = fc24.slice(); for (let j = jNow + 1; j < fc24.length; j++) { if (fc24[j] == null) continue; let su = 0; for (let k = Math.max(0, j - 23); k <= j; k++) su += d[k] || 0;
    if (su) f24[j] = Math.max(0, Math.round((fc24[j] + (1 - persistW(j - jNow, s)) * su / 24) * 10) / 10); }
  return f24;
}
