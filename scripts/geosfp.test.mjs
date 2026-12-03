// Unit tests of the GEOS-FP extractor and the 3-h -> hourly step of the reader: node --test scripts/geosfp.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAscii, toExtract, gradsMs, runsIn, BOX } from './geosfp.mjs';
import { decodeRun, toHourly } from './silam.mjs';

test('GrADS time: the 00 UTC run of 2 Dec 2026 starts with the 21–00 UTC mean (22:30 on 1 Dec)', () => {
  assert.equal(new Date(gradsMs(739952.9375)).toISOString(), '2026-12-01T22:30:00.000Z');
  assert.equal(gradsMs(739953.0625) - gradsMs(739952.9375), 3 * 3600e3);
});
test('run list: 00 UTC runs only, newest first', () => {
  assert.deepEqual(runsIn('tavg3_2d_aer_Nx.20261202_00: x tavg3_2d_aer_Nx.20261202_12 tavg3_2d_aer_Nx.20261203_00 tavg3_2d_aer_Nx.20261203_00'), ['20261203', '20261202']);
});
test('ascii answer -> 0.25° extract: units, longitudes regridded, missing values', () => {
  const lat = Array.from({ length: BOX.ny }, (_, y) => BOX.lat0 + y * 0.25), lon = Array.from({ length: 59 }, (_, i) => 91.875 + i * 0.3125);
  const val = (y, i) => (i === 3 && y === 0 ? 1e15 : (10 + i) * 1e-9);   // 10 + i µg/m³ at column i; one missing value
  let txt = `pm25, [2][${lat.length}][${lon.length}]\n`;
  for (let t = 0; t < 2; t++) { for (let y = 0; y < lat.length; y++) txt += `[${t}][${y}], ${lon.map((_, i) => val(y, i) * (1 + t)).join(', ')}\n`; txt += '\n'; }   // as the server: a blank line after each time step
  txt += `\ntime, [2]\n739952.9375, 739953.0625\nlat, [${lat.length}]\n${lat.join(', ')}\nlon, [${lon.length}]\n${lon.join(', ')}\n`;
  const P = parseAscii(txt, 'pm25'); assert.equal(P.nt, 2); assert.ok(Number.isNaN(P.data[3]));
  const R = decodeRun(toExtract(P, '20261202'));
  // 92.0 E lies 0.4 of the way from 91.875 (col 0) to 92.1875 (col 1): 10.4; 93.0 E is 3.6 columns in: cols 3 and 4 (13.6);
  // the second 3-h mean is twice the first, and 23:00 lies 1/6 of the way from 22:30 to 01:30: × 7/6
  assert.ok(Math.abs(R.fields[0][BOX.nx + 0] - 10.4 * 7 / 6) < 0.06);
  assert.ok(Number.isNaN(R.fields[0][4]));               // next to the missing value in row 0
  assert.ok(Math.abs(R.fields[0][BOX.nx + 4] - 13.6 * 7 / 6) < 0.06);
  // 3-h means at hh:30 -> whole hours 00 … 00 (linear): 22:30 and 01:30 give 23, 00 and 01 h
  assert.deepEqual(R.times.map(t => new Date(t).toISOString().slice(11, 13)), ['23', '00', '01']);
  assert.ok(Math.abs(R.fields[2][BOX.nx + 4] - 13.6 * 11 / 6) < 0.06);   // 01:00: 5/6 of the way; the second time step was read
});
test('toHourly: hourly input unchanged; 3-hourly interpolated; NaN stays NaN', () => {
  const H = 3600e3, f = v => Float32Array.from(v);
  const same = toHourly([0, H], [f([1]), f([2])]); assert.deepEqual(same.times, [0, H]);
  const r = toHourly([0.5 * H, 3.5 * H], [f([0, NaN]), f([3, 1])]);
  assert.deepEqual(r.times, [H, 2 * H, 3 * H]); assert.deepEqual([...r.fields.map(a => a[0])], [0.5, 1.5, 2.5]); assert.ok(Number.isNaN(r.fields[1][1]));
});
