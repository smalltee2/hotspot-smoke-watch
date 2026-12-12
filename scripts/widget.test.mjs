// the widget's tiles and the cell lookup of /api/now (cloudflare/pages/functions/_widget.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { toTiles, pick, cellOf, tileOf, tileName, band, STEP } from '../cloudflare/pages/functions/_widget.js';
import { onRequestGet } from '../cloudflare/pages/functions/api/now.js';

// a 3 × 4 grid of 0.025° cells from 19.10 N, 99.70 E (one 1° tile), as SEAHAF_widgetGrid gives it; cell 5 (row 1, column 1) has no value
const grid = { t: 1797030000000, generated: 1797028800000, step: 0.025, lat0: 19.1, lon0: 99.7, nlat: 3, nlon: 4, hours: 6,
  dist: [{ c: 'TH5601', th: 'เมืองพะเยา', en: 'Mueang Phayao', pth: 'พะเยา', pen: 'Phayao' }, { c: 'TH5602', th: 'จุน', en: 'Chun', pth: 'พะเยา', pen: 'Phayao' }],
  cells: [[0, 0, 440, 1, 478, 338, 492], [1, 0, 375, 1, 380, 300, 400], [5, 1, -1, 0, -1, -1, -1], [6, 1, 150, 0, 150, 120, 160]] };

test('tiles hold each cell under its global index, with the districts of the tile', () => {
  const tiles = toTiles(grid), [gi, gj] = cellOf(19.125, 99.725), name = tileName(...tileOf(gi, gj));
  assert.equal(tiles.size, 1); const t = tiles.get(name);
  assert.equal(Object.keys(t.c).length, 4); assert.equal(t.dist.length, 2);
  assert.deepEqual(t.c[`${Math.round(19.1 / STEP)},${Math.round(99.7 / STEP)}`], [0, 440, 1, 478, 338, 492]);
});

test('pick: the cell itself, the nearest cell with a value when it has none, nothing far away', () => {
  const t = toTiles(grid).values().next().value;
  const a = pick(t, 19.101, 99.701, grid.generated + 1800e3);
  assert.equal(a.v, 44); assert.equal(a.nowcast, true); assert.equal(a.v1, 47.8); assert.equal(a.v24, 33.8); assert.equal(a.max, 49.2);
  assert.equal(a.place.th, 'เมืองพะเยา'); assert.equal(a.band.key, 'aq4'); assert.equal(a.ageH, 0.5); assert.equal(a.nearCells, 0);
  const b = pick(t, 19.138, 99.738); assert.equal(b.nearCells, 1); assert.ok(b.v != null);   // cell 5 has no value: a neighbour
  assert.equal(pick(t, 19.5, 99.5), null); assert.equal(pick(null, 19.1, 99.9), null);
});

test('PCD bands as on the page: 37.5 is still moderate, 37.6 is not', () => {
  assert.equal(band(15).key, 'aq1'); assert.equal(band(37.5).key, 'aq3'); assert.equal(band(37.6).key, 'aq4'); assert.equal(band(75.1).key, 'aq5');
});

test('/api/now: 400 without a position, the value of the cell, 404 outside, 503 without the files', async () => {
  const tiles = toTiles(grid), files = new Map([...tiles].map(([n, t]) => [`/data/widget/${n}`, JSON.stringify(t)]));
  files.set('/data/widget/index.json', JSON.stringify({ tiles: [...tiles.keys()] }));
  // a missing file comes back as the page, status 200 (Pages' fallback without a 404.html)
  const env = fs => ({ ASSETS: { fetch: async u => fs.has(new URL(u).pathname) ? new Response(fs.get(new URL(u).pathname)) : new Response('<!doctype html>', { status: 200 }) } });
  const ask = async (q, fs = files) => { const r = await onRequestGet({ request: new Request(`https://x.test/api/now${q}`), env: env(fs) }); return [r.status, await r.json()]; };
  assert.equal((await ask(''))[0], 400); assert.equal((await ask('?lat=abc&lon=1'))[0], 400);
  const [s, j] = await ask('?lat=19.12&lon=99.73'); assert.equal(s, 200); assert.equal(j.v, 37.5); assert.equal(j.band.key, 'aq3');
  assert.equal((await ask('?lat=13.75&lon=100.5'))[0], 404);
  assert.equal((await ask('?lat=13.75&lon=100.5', new Map()))[0], 503);
});

test('hours ahead: the answer is the hour now, the later hours go along; a late answer moves on by itself', () => {
  const g = { ...grid, ahead: 2, cells: [[0, 0, 440, 1, 478, 338, 492, 380, 1, 360, 340, 470, 300, 0, 290, 341, -1]] };
  const t = toTiles(g).values().next().value, at = h => pick(t, 19.101, 99.701, g.t + h * 36e5 + 60e3);
  const a = at(0); assert.equal(a.v, 44); assert.equal(a.hour, g.t); assert.equal(a.ahead.length, 2); assert.equal(a.ahead[0].v, 38);
  const b = at(1); assert.equal(b.v, 38); assert.equal(b.hour, g.t + 36e5); assert.equal(b.band.key, 'aq4'); assert.equal(b.ahead.length, 1);
  const c = at(2); assert.equal(c.v, 30); assert.equal(c.nowcast, false); assert.equal(c.max, null); assert.equal(c.band.key, 'aq3');
  assert.equal(at(5).v, 30);   // beyond the last hour kept: the last one
});

// the page's grid code (index.html), with its line comments taken out: a comment once swallowed the "no district" skip on its line
// and the grid failed on the first cell outside Thailand (12 Dec 2026); Home's widgetCell must round like the phone script
test('page: SEAHAF_widgetGrid skips cells outside the districts, widgetCell rounds like the phone', async () => {
  const fs = await import('node:fs'), html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('window.SEAHAF_widgetGrid='), html.indexOf('// the map is locked to the chosen area')).replace(/\/\/[^\n]*/g, '');
  assert.match(code, /d=admAt\(2,lat,lon\);\s*if\(!d\) continue;/);
  const st = +/const WIDGET_STEP=([\d.]+)/.exec(html)[1]; assert.equal(st, STEP);
  const wc = /const widgetCell=(x=>[^;\n]+);/.exec(html)[1], phone = fs.readFileSync(new URL('../assets/sea-haf-widget.js', import.meta.url), 'utf8');
  assert.match(phone, /const cellCentre = x => \(Math\.floor\(x \/ CELL \+ 1e-9\) \+ 0\.5\) \* CELL;/);
  const f = new Function('WIDGET_STEP', `return ${wc}`)(st), cellCentre = x => (Math.floor(x / st + 1e-9) + 0.5) * st;
  for (const x of [13.7563, 100.5018, 18.7883, 98.9853, 19.1, 99.725]) assert.equal(f(x), cellCentre(x));
});
