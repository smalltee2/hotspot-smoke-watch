import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs/promises'; import os from 'node:os'; import path from 'node:path';
import { warnScore } from './warnscore.mjs';
const H = 3600e3;
test('a station forecast at 34 that measures 40 is a watch hit and a missed warning', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-')), mo = path.join(dir, '2026-11'); await fs.mkdir(mo);
  const tI = Date.UTC(2026, 10, 20, 23), iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  const head = 'issued_utc,valid_utc,station_id,lead_h,cams_raw,cams24,correctedML,blend24ML,obs_basis';
  const rows = [1, 3, 6, 12, 24, 48].map(L => [iso(tI), iso(tI + L * H), 'a4t:1t', L, 10, 10, 34, 34, 'h'].join(','));
  await fs.writeFile(path.join(mo, 'fcst-20261120T23.csv'), [head, ...rows].join('\n') + '\n');
  const obs = new Map(); for (let t = tI - 30 * H; t <= tI + 48 * H; t += H) obs.set(`a4t:1t|${t}`, t <= tI ? 20 : 40);
  const w = await warnScore(dir, Date.UTC(2026, 10, 21, 17), obs, { std: 37.5, hour: 75, watch: 32.5, issueHourUTC: 23, aheadH: 48, days: 30, minHours: 36 });
  assert.equal(w.cases, 1); assert.equal(w.events, 1);
  assert.equal(w.warn.missed, 1); assert.equal(w.watch.hits, 1); assert.equal(w.persistence.missed, 1); assert.equal(w.cams.missed, 1);
});
test('a model without the learned correction yet (empty ML columns) is scored on the series the page shows', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-')), mo = path.join(dir, '2026-12'); await fs.mkdir(mo);
  const tI = Date.UTC(2026, 11, 3, 23), iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  const head = 'issued_utc,valid_utc,station_id,lead_h,cams_raw,cams24,corrected,blend24,correctedA,blend24A,correctedML,blend24ML,obs_basis';
  const rows = [1, 3, 6, 12, 24, 48].map(L => [iso(tI), iso(tI + L * H), 'a4t:1t', L, 10, 10, 30, 30, 41, 41, '', '', 'h'].join(','));
  await fs.writeFile(path.join(mo, 'fcst-20261203T23.csv'), [head, ...rows].join('\n') + '\n');
  const obs = new Map(); for (let t = tI - 30 * H; t <= tI + 48 * H; t += H) obs.set(`a4t:1t|${t}`, t <= tI ? 20 : 40);
  const w = await warnScore(dir, Date.UTC(2026, 11, 4, 17), obs);
  assert.equal(w.cases, 1); assert.equal(w.warn.hits, 1); assert.equal(w.warn.missed, 0);
});
test('the series after the climatology blend (correctedPub / blend24Pub) is the one scored where the log has it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-')), mo = path.join(dir, '2026-12'); await fs.mkdir(mo);
  const tI = Date.UTC(2026, 11, 7, 23), iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  const head = 'issued_utc,valid_utc,station_id,lead_h,cams_raw,cams24,correctedML,blend24ML,obs_basis,correctedPub,blend24Pub';
  const rows = [1, 3, 6, 12, 24, 48].map(L => [iso(tI), iso(tI + L * H), 'a4t:1t', L, 10, 10, 30, 30, 'h', L === 48 ? 41 : '', L === 48 ? 41 : ''].join(','));
  await fs.writeFile(path.join(mo, 'fcst-20261207T23.csv'), [head, ...rows].join('\n') + '\n');
  const obs = new Map(); for (let t = tI - 30 * H; t <= tI + 48 * H; t += H) obs.set(`a4t:1t|${t}`, t <= tI ? 20 : 40);
  const w = await warnScore(dir, Date.UTC(2026, 11, 8, 17), obs);
  assert.equal(w.cases, 1); assert.equal(w.warn.hits, 1); assert.equal(w.warn.missed, 0);
});
