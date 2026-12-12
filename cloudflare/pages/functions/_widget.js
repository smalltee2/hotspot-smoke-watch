// The phone home-screen widget's data (owner, 12 Dec 2026). Shared by scripts/widget.mjs (writes the tiles, once an hour, from the
// page's own values in headless Chrome: window.SEAHAF_widgetGrid) and functions/api/now.js (answers the widget with one cell).
// A cell is 0.05° (about 5 km, the cell of the phone alerts); a tile is 1° (20 × 20 cells), data/widget/<ti>_<tj>.json, so the
// Function reads one small file per request. Only cells inside a Thai district are kept.
export const STEP = 0.05, PER = 20, NEAR = 2;   // NEAR: cells looked at around a cell without a value (about 10 km)
export const COLS = ['dist', 'v', 'nowcast', 'v1', 'v24', 'max'];
// the Thai PCD bands of the page (index.html PCD, from 1 Jun 2023; 37.5 itself is still yellow) and the page's dark-theme colours (the brighter set: dark text #0b1220 on them is 6.1–10.5:1)
export const BANDS = [
  { max: 15, key: 'aq1', th: 'ดีมาก', en: 'Very good', color: '#4aa8ee' },
  { max: 25, key: 'aq2', th: 'ดี', en: 'Good', color: '#51c26a' },
  { max: 37.5, key: 'aq3', th: 'ปานกลาง', en: 'Moderate', color: '#e9bd2c' },
  { max: 75, key: 'aq4', th: 'เริ่มมีผลกระทบต่อสุขภาพ', en: 'Starting to affect health', color: '#ff8a3a' },
  { max: Infinity, key: 'aq5', th: 'มีผลต่อสุขภาพ', en: 'Affects health', color: '#ff5a5a' },
];
export const band = v => BANDS.find(b => v <= b.max);
/** global cell indices of a position (row from the equator, column from 0° E) */
export const cellOf = (lat, lon) => [Math.floor(lat / STEP + 1e-9), Math.floor(lon / STEP + 1e-9)];
export const tileOf = (gi, gj) => [Math.floor(gi / PER), Math.floor(gj / PER)];
export const tileName = (ti, tj) => `${ti}_${tj}.json`;

/** the page's grid (SEAHAF_widgetGrid) → Map tileName → tile object */
export function toTiles(g) {
  const out = new Map(), i0 = Math.round(g.lat0 / g.step), j0 = Math.round(g.lon0 / g.step);
  if (Math.abs(g.step - STEP) > 1e-9) throw new Error(`cell ${g.step}° is not ${STEP}°`);
  for (const [c, d, ...vals] of g.cells) {
    const gi = i0 + Math.floor(c / g.nlon), gj = j0 + c % g.nlon, [ti, tj] = tileOf(gi, gj), name = tileName(ti, tj);
    let t = out.get(name);
    if (!t) out.set(name, t = { t: g.t, generated: g.generated, step: STEP, hours: g.hours, cols: COLS, dist: [], c: {}, _d: new Map() });
    if (!t._d.has(d)) { t._d.set(d, t.dist.length); t.dist.push(g.dist[d]); }
    t.c[`${gi},${gj}`] = [t._d.get(d), ...vals];
  }
  for (const t of out.values()) delete t._d;
  return out;
}

/** the answer for a position from its tile (null tile = no data there); the cell itself, else the nearest kept cell within NEAR */
export function pick(tile, lat, lon, now = Date.now()) {
  if (!tile?.c) return null;
  const [gi, gj] = cellOf(lat, lon);
  let row = tile.c[`${gi},${gj}`], k = 0; if (row && row[1] < 0) row = null;   // a kept cell without a value: look around it
  for (let r = 1; !row && r <= NEAR; r++) {
    let best = null, bd = Infinity;
    for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) {
      const x = tile.c[`${gi + a},${gj + b}`]; if (x && x[1] >= 0 && a * a + b * b < bd) { bd = a * a + b * b; best = x; } }
    if (best) { row = best; k = r; }
  }
  if (!row) return null;
  const [d, v, nc, v1, v24, mx] = row, f = x => x < 0 ? null : x / 10, val = f(v), b = val == null ? null : band(val);
  return {
    place: tile.dist[d] || null, v: val, nowcast: nc === 1, v1: f(v1), v24: f(v24), max: f(mx), hours: tile.hours,
    band: b && { key: b.key, th: b.th, en: b.en, color: b.color }, hour: tile.t, generated: tile.generated,
    ageH: tile.generated ? Math.round((now - tile.generated) / 36e5 * 10) / 10 : null, nearCells: k,
  };
}
