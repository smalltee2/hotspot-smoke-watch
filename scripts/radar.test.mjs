// Unit tests of the radar coverage (scripts/radar.mjs): node --test scripts/radar.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRadar, noteEchoes, echoCover, echoSeen, clipField, despeckle, RVCFG } from './radar.mjs';

test('echo footprint: counts only cells with rain, never zeros or missing cells', () => {
  const c = new Uint16Array(5); assert.equal(noteEchoes(c, Int16Array.from([0, -1, 1, 25, 0])), 2); assert.deepEqual([...c], [0, 0, 1, 1, 0]);
});
test('echo hours: several frames of one hour count once; a cell needs echoes in echoHours different hours', () => {
  const c = new Uint16Array(2), last = new Uint32Array(2), a = Int16Array.from([5, 0]);
  noteEchoes(c, a, 100, last); noteEchoes(c, a, 100, last); assert.deepEqual([...c], [1, 0]); assert.deepEqual([...echoSeen(c)], [0, 0]);
  noteEchoes(c, a, 101, last); assert.deepEqual([...c], [2, 0]); assert.deepEqual([...echoSeen(c)], [RVCFG.echoHours <= 2 ? 1 : 0, 0]);
});
test('coverage reaches echoRadius cells around an echo (a square), nothing beyond; no echo, no coverage', () => {
  const nx = 41, ny = 41, c = new Uint16Array(nx * ny), r = RVCFG.echoRadius; c[20 * nx + 20] = 3;
  const cov = echoCover(c, nx, ny, r);
  assert.equal(cov[20 * nx + 20 + r], 1); assert.equal(cov[(20 + r) * nx + 20 - r], 1);
  assert.equal(cov[20 * nx + 20 + r + 1], 0); assert.equal(cov[(20 - r - 1) * nx + 20], 0);
  assert.equal(cov.reduce((a, v) => a + v, 0), (2 * r + 1) ** 2);
  assert.equal(echoCover(new Uint16Array(nx * ny), nx, ny, r).reduce((a, v) => a + v, 0), 0);
});
test('clipping: dry cells outside coverage become missing (the forecast or satellite is used there); idempotent', () => {
  const a = Int16Array.from([0, 5, 0, -1]), cov = Uint8Array.from([1, 1, 0, 0]);
  assert.equal(clipField(a, cov), true); assert.deepEqual([...a], [0, 5, -1, -1]); assert.equal(clipField(a, cov), false);
});
import zlib from 'node:zlib';
import { updateRadar, tileList, GRID, radarAt } from './radar.mjs';
// a 512 × 512 RGBA PNG, transparent but for an optional square of one colour
function png(fill) { const S = RVCFG.size, raw = Buffer.alloc((S * 4 + 1) * S);
  if (fill) for (let y = fill.y0; y < fill.y1; y++) for (let x = fill.x0; x < fill.x1; x++) raw.set(fill.rgba, y * (S * 4 + 1) + 1 + x * 4);
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(S, 0); ih.writeUInt32BE(S, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]); }
test('updateRadar: with an all-covered API mask, only the echo footprint is kept as measured; the rest is missing', async () => {
  // rain over two hours at one place (kept), a speckle in one frame elsewhere (not enough to count as seen)
  const now = Date.UTC(2026, 10, 24, 12, 5), t0 = Math.floor(now / 3600e3) * 3600e3 - 2 * 3600e3, frames = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(k => ({ time: (t0 + k * 600e3) / 1000, path: '/v2/radar/' + k }));
  const tl = tileList(), [ex, ey] = tl[0], [sx, sy] = tl[tl.length - 1], rain = png({ x0: 200, x1: 220, y0: 200, y1: 220, rgba: [0x00, 0x55, 0x88, 0xff] }), clear = png(null);
  const get = async u => ({ json: async () => ({ host: 'https://tiles', radar: { past: frames } }),
    arrayBuffer: async () => (u.includes('/coverage/') ? clear : u.includes(`/${ex}/${ey}/`) ? rain : u.includes('/v2/radar/3/') && u.includes(`/${sx}/${sy}/`) ? rain : clear) });
  const c = await updateRadar(null, now, { get, sleep: async () => {}, log: () => {} });
  assert.ok(c.mask && c.cover); assert.ok(c.cover.covered > 0 && c.cover.covered < 0.05, `coverage ${c.cover.covered}`);
  const h = Object.keys(c.hours).map(Number).sort()[0]; assert.ok(h);
  const [W, , , N] = RVCFG.bbox, n = 2 ** RVCFG.z, DEG = Math.PI / 180;   // a point inside the echo square, and one far away (still inside the box)
  const lon = (ex + 210 / 512) / n * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (ey + 210 / 512) / n))) / DEG;
  assert.ok(radarAt(c, lat, lon, h) > 0, 'echo kept'); assert.equal(radarAt(c, 6, 105.5, h), null, 'far from any echo: missing, not dry');
  const slon = (sx + 210 / 512) / n * 360 - 180, slat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (sy + 210 / 512) / n))) / DEG;
  assert.equal(radarAt(c, slat, slon, Math.floor(now / 3600e3) * 3600e3 - 2 * 3600e3), null, 'a one-frame speckle does not make coverage');
  const c2 = await updateRadar(c, now + 600e3, { get, sleep: async () => {}, log: () => {} }); assert.equal(c2.cover.covered, c.cover.covered);   // the counts carry over
});
test('noise filter: spokes (1-2 cells wide) and speckles go, rain areas stay, missing cells stay missing', () => {
  const nx = 40, ny = 40, a = new Int16Array(nx * ny);
  for (let x = 2; x < 38; x++) a[5 * nx + x] = 30;                                   // a spoke 1 cell wide
  for (let x = 2; x < 38; x++) { a[10 * nx + x] = 30; a[11 * nx + x] = 30; }       // a spoke 2 cells wide
  a[30 * nx + 5] = 50;                                                              // a single speckle
  for (let y = 20; y < 28; y++) for (let x = 20; x < 28; x++) a[y * nx + x] = 12;   // a shower 8 × 8 cells (20 km)
  a[0] = -1;
  const k = despeckle(a, nx, ny);
  assert.equal(k, 36 + 72 + 1 + 4);                                                // + the shower's 4 square corners (9 echo cells around)
  assert.ok([...a.slice(5 * nx, 12 * nx)].every(v => v === 0)); assert.equal(a[30 * nx + 5], 0);
  for (let y = 20; y < 28; y++) for (let x = 20; x < 28; x++) if (!((y === 20 || y === 27) && (x === 20 || x === 27))) assert.equal(a[y * nx + x], 12);
  assert.equal(a[0], -1);
});
import { radarDay, unpackRadarDay, packI16 } from './radar.mjs';
test('radar day summary: hours seen, hours >= 0.5 mm/h and the daily sum per cell; missing cells and hours are not counted', () => {
  const n = GRID.nx * GRID.ny, d0 = Date.UTC(2026, 11, 3, 17), hours = {};
  for (let k = 0; k < 3; k++) { const a = new Int16Array(n); a[0] = k === 0 ? -1 : 5; a[1] = 4; a[2] = 12; hours[d0 + k * 3600e3] = { d: packI16(a), n: 6 }; }
  hours[d0 - 3600e3] = { d: packI16(new Int16Array(n).fill(50)), n: 6 };   // the hour before the day: not counted
  const D = radarDay({ hours }, d0), U = unpackRadarDay(D);
  assert.equal(D.hours, 3); assert.equal(D.wetCells, 2);
  assert.deepEqual([U.seen[0], U.wet[0], U.sum[0]], [2, 2, 10]); assert.deepEqual([U.seen[1], U.wet[1], U.sum[1]], [3, 0, 12]);
  assert.deepEqual([U.seen[2], U.wet[2], U.sum[2]], [3, 3, 36]); assert.equal(U.seen[3], 3); assert.equal(U.wet[3], 0);
  assert.ok(JSON.stringify(D).length < 50000);
});

test('gauge scores: a faulty reading is left out, and its hour is scored again when the mark comes', () => {
  const k = Date.parse('2026-12-03T10:00Z'), cache = { hours: { [k]: { n: 6, _a: new Int16Array(GRID.nx * GRID.ny).fill(20) } } };   // 2 mm/h everywhere
  const G = Array.from({ length: 40 }, (_, i) => [14 + i * 0.05, 100.5, 2]); G[7][2] = 70; const scored = {};
  assert.equal(radarAt(cache, 14, 100.5, k), 2);
  const a = scoreRadar({ [k]: G }, cache, scored).rows[0]; assert.equal(a.n, 40); assert.ok(a.rmse > 10);
  assert.equal(scoreRadar({ [k]: G }, cache, scored).rows.length, 0);
  G[7][3] = 1; const b = scoreRadar({ [k]: G }, cache, scored).rows[0]; assert.equal(b.n, 39); assert.equal(b.rmse, 0); assert.equal(b.sg, b.sr);
  assert.equal(scoreRadar({ [k]: G }, cache, scored).rows.length, 0);
});
