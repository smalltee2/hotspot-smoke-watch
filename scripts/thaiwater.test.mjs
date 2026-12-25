// Unit tests of the faulty rain-gauge readings (scripts/thaiwater.mjs): node --test scripts/thaiwater.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isolatedGauges, stuckGauges, markFaulty, scoredAs, faultyInLogs } from './thaiwater.mjs';
const H = 3600e3, T = Date.parse('2026-12-03T10:00Z');

test('isolated: >= 50 mm with every gauge within 15 km dry, and at least one there', () => {
  assert.deepEqual(isolatedGauges([[14, 100, 50], [14.05, 100, 0.4], [14.5, 100, 20]]), [0]);
  assert.deepEqual(isolatedGauges([[14, 100, 50], [14.05, 100, 0.5]]), []);     // rain next to it
  assert.deepEqual(isolatedGauges([[14, 100, 50], [14.5, 100, 0]]), []);        // no gauge near enough to say
  assert.deepEqual(isolatedGauges([[14, 100, 49.9], [14.05, 100, 0]]), []);
});
test('stuck: the same value >= 15 mm in 3 hours in a row; a gap, a change or a smaller value is not', () => {
  const run = (mm, hs, id = 'a') => hs.map(h => [T + h * H, id, mm]);
  assert.equal(stuckGauges(run(15, [2, 0, 1])).length, 3);
  assert.equal(stuckGauges(run(15, [0, 1])).length, 0);
  assert.equal(stuckGauges(run(15, [0, 1, 3])).length, 0);
  assert.equal(stuckGauges(run(14.9, [0, 1, 2])).length, 0);
  assert.equal(stuckGauges([...run(70, [0, 1]), ...run(52.5, [2]), ...run(70, [3, 4, 5])]).length, 3);
  assert.equal(stuckGauges([...run(70, [0, 1]), ...run(70, [2], 'b')]).length, 0);
});
test('marks: known from the 3rd hour, kept when the run leaves the store, an isolated mark goes when a neighbour reports rain', () => {
  const st = { [T]: [[14, 100, 70], [14.05, 100, 3]], [T + H]: [[14, 100, 70], [14.05, 100, 3]] };
  assert.equal(markFaulty(st).length, 0); assert.equal(scoredAs('nrt', st[T]), 'nrt');
  st[T + 2 * H] = [[14, 100, 70], [14.05, 100, 3]];
  assert.deepEqual(markFaulty(st).map(b => b.why), ['stuck', 'stuck', 'stuck']); assert.equal(scoredAs('nrt', st[T]), 'nrt|0');
  delete st[T]; assert.equal(markFaulty(st).length, 2);
  const iso = { [T]: [[14, 100, 90], [14.05, 100, 0]] }; assert.equal(markFaulty(iso)[0].why, 'isolated'); assert.equal(iso[T][0][3], 2);
  iso[T].push([14, 100.05, 12]); assert.equal(markFaulty(iso).length, 0); assert.equal(scoredAs(6, iso[T]), 6);
});
test('logs: a stuck run across two day files and an isolated reading are found; a missing file is skipped', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'gauge-')), head = 'hour_end_utc,kind,station_id,lat,lon,gauge_mm\n';
  try {
    await fs.writeFile(path.join(d, '1.csv'), head + '2026-12-03T16:00Z,gauge,,14.10,100,20\n2026-12-03T17:00Z,gauge,,14.10,100,20\n2026-12-03T17:00Z,a4t,a4t:1t,14,100,\n');
    await fs.writeFile(path.join(d, '2.csv'), head + '2026-12-03T18:00Z,gauge,,14.10,100,20\n2026-12-03T19:00Z,gauge,,15,100,180\n2026-12-03T19:00Z,gauge,,15.05,100,0\n');
    assert.deepEqual([...await faultyInLogs([1, 2, 3].map(i => path.join(d, i + '.csv')))].sort(), ['2026-12-03T16|14.10,100', '2026-12-03T17|14.10,100', '2026-12-03T18|14.10,100', '2026-12-03T19|15,100']);
  } finally { await fs.rm(d, { recursive: true, force: true }); }
});
