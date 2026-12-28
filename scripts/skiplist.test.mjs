// The skip list (scripts/skiplist.mjs, owner 21 Dec 2026): one list of station-hours that every PM2.5 gate, fit and score leaves out.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SKIP, SKIP_DOC, parseList, skipStation, qcFromRows, skipQc, dropSkipped, applySkip, loadQc, skipLine, STUCK_BACK_H } from './skiplist.mjs';
import { loadObsHourly, pmHighCheck } from './ml2.mjs';

const H = 3600e3, T = s => Date.parse(s);
const src = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8');

test('every sensor left out by hand (CFG.excludeStations) has an open period on the list, with its reason', () => {
  const m = /excludeStations: \{([\s\S]*?)\n  \},/.exec(src('./update.mjs')); assert.ok(m, 'CFG.excludeStations not found in update.mjs');
  const ids = [...m[1].matchAll(/^\s*'([^']+)':/gm)].map(x => x[1]); assert.ok(ids.length >= 5);
  for (const id of ids) { assert.ok(SKIP[id], `${id} is in CFG.excludeStations but not in scripts/skiplist.json`);
    assert.ok(SKIP[id].some(([, to]) => to === Infinity), `${id}: still left out, so its newest period must be open (to: null)`); }
  for (const [id, ps] of Object.entries(SKIP_DOC.stations)) { for (const p of ps) assert.ok(p.why && p.why.length > 20, `${id}: say why`);
    if (!ids.includes(id)) assert.ok(SKIP[id].every(([, to]) => to < Infinity), `${id} is back in the station list: close its period (to) instead of leaving it open`); }
});
test('periods: from is the first wrong hour, to the first good one; a sensor keeps the rows from before its fault', () => {
  assert.equal(skipStation('a4t:47t', T('2026-12-14T08:00Z')), false);   // 17 µg/m³, before the fault
  assert.equal(skipStation('a4t:47t', T('2026-12-14T13:00Z')), true);    // 169, the first wrong hour
  assert.equal(skipStation('a4t:47t', T('2027-03-01T00:00Z')), true);    // still open
  assert.equal(skipStation('a4t:02t', T('2026-12-14T13:00Z')), false);
  const L = parseList({ stations: { x: [{ from: '2026-12-01T00:00Z', to: '2026-12-03T00:00Z' }, { from: null, to: '2026-11-01T05Z' }] } });
  assert.equal(skipStation('x', T('2026-12-02T23:00Z'), L), true); assert.equal(skipStation('x', T('2026-12-03T00:00Z'), L), false);
  assert.equal(skipStation('x', T('2026-11-01T04:00Z'), L), true); assert.equal(skipStation('x', T('2026-11-15T00:00Z'), L), false);
  assert.throws(() => parseList({ stations: { x: [{ from: 'yesterday', to: null }] } }));
});
const QC = [
  { issued_utc: '2026-12-09T23:30:00.000Z', station_id: 'a4t:31t', rule: 'nspike', decision: 'pending', hour_utc: '2026-12-09T22Z', value: '224', base: '54', neighbours: '6' },
  { issued_utc: '2026-12-10T01:30:00.000Z', station_id: 'a4t:31t', rule: 'nspike', decision: 'dropped', hour_utc: '2026-12-09T22Z', value: '224', base: '54', neighbours: '6' },
  { issued_utc: '2026-12-18T15:30:00.000Z', station_id: 'a4t:31t', rule: 'nspike', decision: 'pending', hour_utc: '2026-12-18T14Z', value: '87', base: '24', neighbours: '6' },   // later kept
  { issued_utc: '2026-12-19T13:30:00.000Z', station_id: '3600182', rule: 'stuck', decision: 'stuck', hour_utc: '2026-12-19T13Z', value: '0', base: '10.2', neighbours: '16' },
  { issued_utc: '2026-12-20T11:30:00.000Z', station_id: '3600182', rule: 'stuck', decision: 'cleared', hour_utc: '2026-12-20T11Z', value: '1', base: '', neighbours: '' },
  { issued_utc: '2026-11-30T10:30:00.000Z', station_id: 'a4t:bkp77t', rule: 'stuck', decision: 'stuck (flat 18 h, 17 values)', hour_utc: '2026-11-30T09Z', value: '25', base: '', neighbours: '' },
  { issued_utc: '2026-12-01T02:30:00.000Z', station_id: 'a4t:bkp77t', rule: 'stuck', decision: 'cleared', hour_utc: '2026-12-01T02Z', value: '26', base: '', neighbours: '' },
];
test('QC log: only what the run itself decided', () => {
  const qc = qcFromRows(QC);
  assert.equal(skipQc(qc, 'a4t:31t', T('2026-12-09T22:00Z'), 224), true);     // the dropped hour, still in a log with that value
  assert.equal(skipQc(qc, 'a4t:31t', T('2026-12-09T22:00Z'), 51), false);     // Air4Thai revised the hour: another measurement
  assert.equal(skipQc(qc, 'a4t:31t', T('2026-12-18T14:00Z'), 87), false);     // held, then kept: never "dropped"
  assert.equal(skipQc(qc, '3600182', T('2026-12-18T04:00Z'), 0), true);       // a zero logged before the check could know
  assert.equal(skipQc(qc, '3600182', T('2026-12-18T04:00Z'), 7.3), false);    // a real value in the same window stays
  assert.equal(skipQc(qc, '3600182', T('2026-12-19T13:00Z') - (STUCK_BACK_H + 1) * H, 0), false);
  assert.equal(skipQc(qc, '3600182', T('2026-12-21T00:00Z'), 0), false);      // after it cleared
  assert.equal(skipQc(qc, 'a4t:bkp77t', T('2026-11-29T20:00Z'), 25), true); assert.equal(skipQc(qc, 'a4t:bkp77t', T('2026-11-29T20:00Z'), 24), false);
  assert.equal(skipQc(qc, 'a4t:bkp77t', T('2026-11-29T15:00Z'), 25), false);  // before the 18-hour run
  assert.equal(skipQc(null, 'a4t:31t', T('2026-12-09T22:00Z'), 224), false);
});
test('dropSkipped: both key forms, counts per station, nothing else touched', () => {
  const qc = qcFromRows(QC), a = new Map([['a4t:47t|' + T('2026-12-14T12:00Z'), 17], ['a4t:47t|' + T('2026-12-14T13:00Z'), 169], ['a4t:47t|' + T('2026-12-14T14:00Z'), 183],
    ['a4t:02t|' + T('2026-12-14T14:00Z'), 183], ['a4t:31t|' + T('2026-12-09T22:00Z'), 224], ['3600182|' + T('2026-12-19T02:00Z'), 0]]);
  const s = dropSkipped(a, qc); assert.deepEqual([s.n, s.list, s.qc], [4, 2, 2]); assert.deepEqual(s.byId, { 'a4t:47t': 2, 'a4t:31t': 1, '3600182': 1 });
  assert.deepEqual([...a.keys()], ['a4t:47t|' + T('2026-12-14T12:00Z'), 'a4t:02t|' + T('2026-12-14T14:00Z')]);
  const b = new Map([['a4t:47t|2026-12-14T12', 17], ['a4t:47t|2026-12-14T13', 169], ['a4t:31t|2026-12-09T22', 224], ['a4t:02t|2026-12-14T13', 20]]);
  assert.equal(dropSkipped(b, qc).n, 2); assert.deepEqual([...b.keys()], ['a4t:47t|2026-12-14T12', 'a4t:02t|2026-12-14T13']);
  assert.equal(dropSkipped(new Map([['a4t:02t|2026-12-14T13', 20]]), null, {}).n, 0);
  assert.match(skipLine({ ...s, qcFiles: 3 }), /^skip list: 4 measured station-hours left out \(2 of sensors left out by hand, 2 by the QC log, 3 qc files\): a4t:47t 2, /);
});
test('logs on disk: the QC log is found from a model folder too, and a daily check no longer counts the faulty sensor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-')), mon = path.join(dir, '2026-12'), sil = path.join(dir, 'silam', '2026-12'); fs.mkdirSync(mon, { recursive: true }); fs.mkdirSync(sil, { recursive: true });
  fs.writeFileSync(path.join(mon, 'qc-20261210.csv'), 'issued_utc,station_id,rule,decision,hour_utc,value,base,neighbours\n' + QC.map(r => Object.values(r).join(',')).join('\n') + '\n');
  const a4t = ['hour_end_utc,station_id,pm25'], fc = ['issued_utc,valid_utc,station_id,lead_h,obs_basis,monitor,correctedML1,correctedML2'];
  for (let h = 0; h < 24; h++) { const t = new Date(T('2026-12-14T00:00Z') + h * H).toISOString().slice(0, 13) + ':00Z';
    a4t.push(`${t},a4t:47t,${h >= 13 ? 182 : 20}`, `${t},a4t:02t,30`); for (const id of ['a4t:47t', 'a4t:02t']) fc.push(`2026-12-13T23:00Z,${t},${id},1,h,1,25,35`); }
  for (const d of [mon, sil]) { fs.writeFileSync(path.join(d, 'a4t-20261214.csv'), a4t.join('\n') + '\n'); fs.writeFileSync(path.join(d, 'fcst-20261213T23.csv'), fc.join('\n') + '\n'); }
  assert.equal((await loadQc(path.join(dir, 'silam'))).spikes.size, 1);   // history/silam has no qc files: the CAMS logs above it
  for (const h of [dir, path.join(dir, 'silam')]) {
    const obs = await loadObsHourly(h, 0); assert.equal(obs.skip.list, 11); assert.equal(obs.get('a4t:47t|' + T('2026-12-14T12:00Z')), 20); assert.equal(obs.has('a4t:47t|' + T('2026-12-14T13:00Z')), false);
    const k = await pmHighCheck(h, T('2026-12-15T00:00Z'), obs, 14, 0); assert.equal(k.n, 24 + 13); }   // 47t: only the 13 hours before its fault
  const m = new Map([['a4t:47t|2026-12-14T20', 182]]); assert.equal((await applySkip(m, path.join(dir, 'nowhere'))).n, 1);
  fs.rmSync(dir, { recursive: true });
});
test('every script that pairs logged forecasts with measurements goes through the skip list', () => {
  for (const f of ['ml.mjs', 'ml2.mjs', 'ensemble.mjs', 'longlead.mjs', 'fit_clim_blend.mjs', 'accuracy.mjs', 'perf.mjs', 'verify.mjs'])
    assert.match(src('./' + f), /applySkip\(obs, /, `${f} reads the measured values of the logs without the skip list`);
  // a new reader of the obs / a4t logs must call it too (or be named here with the reason)
  const own = { 'skiplist.mjs': 1, 'exclsensors.mjs': 'watches the sensors left out', 'pmnow.mjs': 'the hours each run had, for the rebuild; its pairs take the Map of loadObsHourly', 'update.mjs': 'writes the logs',
    'health.mjs': 'file names only', 'push.mjs': 'live values', 'mlwx.mjs': 'weather logs', 'wxqc.mjs': 'weather logs', 'hindcast_train.mjs': 'the hindcast archive, 2023-26' };
  for (const f of fs.readdirSync(new URL('.', import.meta.url)).filter(f => /\.mjs$/.test(f) && !/\.test\.mjs$/.test(f))) { const s = src('./' + f);
    if (/[\/^`'(]obs-\\d\{8\}|[\/^`'(]a4t-\\d\{8\}|startsWith\('obs-'\)/.test(s) && !own[f]) assert.match(s, /applySkip\(obs, /, `${f} reads the obs / a4t logs: call applySkip (scripts/skiplist.mjs)`); }
});
