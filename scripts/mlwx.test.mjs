// Unit tests of the humidity / wind candidates of the weather ML: node --test scripts/mlwx.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadWxDataset, wxCandCheck, RH_NAMES, WS_NAMES } from './mlwx.mjs';

const H = 3600e3, iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
test('humidity and wind rows from the logs; old logs without the columns give none; the daily check', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-')), m = path.join(dir, '2026-12'); await fs.mkdir(m);
  const t0 = Date.UTC(2026, 11, 1), obs = ['hour_end_utc,station_id,ws_ms,wd_deg,temp_c,rh_pct'], head = 'issued_utc,valid_utc,station_id,lead_h,elev_m,t2_ecmwf,t2_terrain,t2_down,pr_ecmwf,pr_fine,t2_ml,pr_ml,rh_ecmwf,ws_ecmwf,ws100_ecmwf,rh_ml,ws_ml';
  for (let h = 0; h < 30; h++) obs.push(`${iso(t0 + h * H)},s1,2,90,25,70`);
  await fs.writeFile(path.join(m, 'a4tw-20261201.csv'), obs.join('\n') + '\n');
  // issued at t0 + 3 h: lead 1 (valid t0 + 4 h) and lead 3; the ML value is nearer the truth than ECMWF
  await fs.writeFile(path.join(m, 'wxf-20261201T03.csv'), [head, `${iso(t0 + 3 * H)},${iso(t0 + 4 * H)},s1,1,300,24,24,24,0,0,24,0,60,3,5,65,2.5`, `${iso(t0 + 3 * H)},${iso(t0 + 6 * H)},s1,3,300,24,24,24,0,0,24,0,80,1,2,75,1.5`].join('\n') + '\n');
  await fs.writeFile(path.join(m, 'wxf-20261201T02.csv'), [head.split(',').slice(0, 12).join(','), `${iso(t0 + 2 * H)},${iso(t0 + 3 * H)},s1,1,300,24,24,24,0,0,24,0`].join('\n') + '\n');   // an old log
  const D = await loadWxDataset(dir, new Map([['s1', { lat: 18, lon: 99 }]]));
  assert.equal(D.rh.length, 2); assert.equal(D.ws.length, 2); assert.equal(D.t2.length, 3);
  const r = D.rh.find(x => x.lead === 1), w = D.ws.find(x => x.lead === 3);
  assert.equal(r.y, 10); assert.equal(r.x.length, RH_NAMES.length); assert.equal(r.x[RH_NAMES.indexOf('rh')], 60); assert.equal(r.x[RH_NAMES.indexOf('oRH')], 70);
  assert.equal(w.y, 1); assert.equal(w.x.length, WS_NAMES.length); assert.equal(w.x[WS_NAMES.indexOf('ws100')], 2);
  const k = await wxCandCheck(dir, 'rh', t0 + 864e5);
  assert.equal(k.n, 2); assert.ok(k.rmse_m < k.rmse_f); assert.equal(k.ok, false);   // too few pairs to pass
  await fs.rm(dir, { recursive: true });
});
