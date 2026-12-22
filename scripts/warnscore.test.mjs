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
test('a station without a 24-h mean of its own at issue is warned by the mean of the published hourly series (mean24Pub)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-')), mo = path.join(dir, '2026-12'); await fs.mkdir(mo);
  const tI = Date.UTC(2026, 11, 22, 23), iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  const head = 'issued_utc,valid_utc,station_id,lead_h,cams_raw,cams24,correctedML,blend24ML,obs_basis,correctedPub,blend24Pub,mean24Pub';
  const row = (id, L, b24, m24) => [iso(tI), iso(tI + L * H), id, L, 10, 10, 30, b24, 'h', '', '', L >= 24 ? m24 : ''].join(',');
  // 1t: no blend, hourly mean 41 -> warned; 2t: blend 30, hourly mean 34 -> watch only; 3t: no blend and no mean (a row logged before 22 Dec) -> not warned
  const rows = [1, 3, 6, 12, 24, 48].flatMap(L => [row('a4t:1t', L, '', 41), row('a4t:2t', L, 30, 34), row('a4t:3t', L, '', '')]);
  await fs.writeFile(path.join(mo, 'fcst-20261222T23.csv'), [head, ...rows].join('\n') + '\n');
  const obs = new Map(); for (const id of ['a4t:1t', 'a4t:2t', 'a4t:3t']) for (let t = tI - 30 * H; t <= tI + 48 * H; t += H) obs.set(`${id}|${t}`, t <= tI ? 20 : 40);
  const w = await warnScore(dir, Date.UTC(2026, 11, 23, 17), obs);
  assert.equal(w.cases, 3); assert.equal(w.events, 3);
  assert.equal(w.warn.hits, 1); assert.equal(w.warn.missed, 2); assert.equal(w.watch.hits, 2); assert.equal(w.watch.missed, 1);
});
