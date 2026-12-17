// The checklist is the one list of the system's parts: every script and every workflow step must be in it (owner, 4 Dec 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkPart, checkSteps, checkWorkflow, histNames } from './health.mjs';

const list = JSON.parse(fs.readFileSync(new URL('./checklist.json', import.meta.url), 'utf8'));
const yml = fs.readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8');
const steps = [...yml.matchAll(/^ {6}- name: (.+)$|^ {8}name: (.+)$/gm)].map(m => m[1] || m[2]);

test('every script and glass module is in a part of the checklist (or listed as not in the hourly run)', () => {
  const have = new Set([...list.parts.flatMap(p => p.code), ...Object.keys(list.notInTheRun)]);
  const all = [...fs.readdirSync(new URL('.', import.meta.url)).filter(f => /\.(mjs|py)$/.test(f) && !/\.test\.mjs$/.test(f)).map(f => 'scripts/' + f),
    ...fs.readdirSync(new URL('../glass/', import.meta.url)).filter(f => /\.mjs$/.test(f) && !/\.test\.mjs$/.test(f)).map(f => 'glass/' + f)];
  assert.deepEqual(all.filter(f => !have.has(f)), [], 'add these to scripts/checklist.json');
  for (const f of have) assert.ok(fs.existsSync(new URL('../' + f, import.meta.url)), `${f} is in the checklist but not in the repository`);
});
test('every page, Cloudflare function, analysis script and other workflow is in the checklist too', () => {
  const have = new Set([...list.parts.flatMap(p => p.code), ...Object.keys(list.notInTheRun)]), ls = (d, re) => fs.readdirSync(new URL('../' + d, import.meta.url)).filter(f => re.test(f)).map(f => d + f);
  const all = [...ls('', /\.html$|^sw\.js$|^map3d\.mjs$/), ...ls('cloudflare/pages/functions/', /\.js$/), ...ls('cloudflare/pages/functions/api/', /\.js$/), ...ls('analysis/', /\.py$/),
    ...ls('scripts/checks/', /\.(py|mjs)$/), ...ls('.github/workflows/', /\.yml$/).filter(f => !f.endsWith('/update.yml'))];
  assert.ok(all.length > 15);
  assert.deepEqual(all.filter(f => !have.has(f)), [], 'add these to scripts/checklist.json');
});
test('every step of update.yml belongs to a part, and every part names a real step', () => {
  const ignore = /^(Checkout|Set up|Setup|Install)/i;
  assert.ok(steps.length > 15);
  assert.deepEqual(steps.filter(s => !ignore.test(s) && !list.parts.some(p => p.step && s.includes(p.step))), [], 'add these steps to scripts/checklist.json');
  for (const p of list.parts) if (p.step) assert.ok(steps.some(s => s.includes(p.step)), `${p.id}: no step named "${p.step}"`);
});
test('parts: unique ids, valid log patterns, a file has its age limit', () => {
  assert.equal(new Set(list.parts.map(p => p.id)).size, list.parts.length);
  for (const p of list.parts) { if (p.runlog) new RegExp(p.runlog); if (p.joblog) { new RegExp(p.joblog); assert.ok(p.stepId, `${p.id}: a joblog needs its step`); } if (p.file) assert.ok(p.maxAgeH > 0, p.id); }
});
test('checkPart: missing or old file, missing log line, known outage', () => {
  const now = 1e12, H = 3600e3, p = { id: 'x', what: 'w', file: 'data/x.json', maxAgeH: 2, runlog: '^x: [1-9]' };
  assert.equal(checkPart(p, () => now - H, ['x: 5 read'], now).ok, true);
  assert.match(checkPart(p, () => null, ['x: 5 read'], now).why, /missing/);
  assert.match(checkPart(p, () => now - 5 * H, ['x: 5 read'], now).why, /5 h old/);
  assert.match(checkPart(p, () => now - H, ['x: 0 read'], now).why, /no log line/);
  assert.match(checkPart(p, () => now - H, null, now).why, /no run log/);
  const g = list.parts.find(q => q.id === 'gsmap');
  assert.equal(checkPart(g, () => now, ['GSMaP: 0 NRT + 0 NOW hours read; 0 hours held'], now).ok, false);
  assert.equal(checkPart(g, () => now, ['GSMaP: 3 NRT + 2 NOW hours read; 40 hours held'], now).ok, true);
});
test('every part with a step has the id of that step, and every part can be checked', () => {
  const idOf = new Map(); let name = null;
  for (const l of yml.split('\n')) { const n = l.match(/^ {6}- name: (.+)$|^ {8}name: (.+)$/), i = l.match(/^ {6}- id: (\S+)|^ {8}id: (\S+)/); if (/^ {6}- /.test(l)) name = null; if (n) name = n[1] || n[2]; if (i && name) idOf.set(name, i[1] || i[2]); }
  for (const p of list.parts) { if (p.step) { const s = steps.find(x => x.includes(p.step)); assert.equal(idOf.get(s), p.stepId, `${p.id}: step "${s}" has id ${idOf.get(s)}`); }
    assert.ok(p.file || p.runlog || p.hist || p.stepId || (p.workflow && p.wfMaxAgeH > 0 && p.wflog), `${p.id} has nothing a run can be checked by`);
    if (p.workflow) { assert.ok(fs.existsSync(new URL('../.github/workflows/' + p.workflow, import.meta.url)), `${p.id}: no workflow ${p.workflow}`); new RegExp(p.wflog); } }
});
test('history logs: names by stamp, the newest within its age limit', () => {
  const now = Date.UTC(2026, 11, 4, 5, 30), H = 3600e3;
  assert.deepEqual(histNames('{YM}/fcst-{YMD}T{HH}.csv', now, 2).filter(f => f <= '2026-12/fcst-20261204T05.csv').slice(0, 3), ['2026-12/fcst-20261204T05.csv', '2026-12/fcst-20261204T04.csv', '2026-12/fcst-20261204T03.csv']);
  assert.ok(histNames('{YM}/ml-{YMD}.json', Date.UTC(2026, 11, 1, 20), 40).includes('2026-11/ml-20261130.json'));   // across a month
  assert.ok(histNames('{YM}/ensout-{YMD}.csv', Date.UTC(2026, 11, 3, 17, 30), 30).includes('2026-12/ensout-20261204.csv'));   // named by the Thai date
  const p = { id: 'x', what: 'w', hist: [{ f: '{YM}/fcst-{YMD}T{HH}.csv', h: 2 }, { f: 'silam/{YM}/ml-{YMD}.json', h: 40 }] };
  const have = new Set(['2026-12/fcst-20261204T04.csv', 'silam/2026-12/ml-20261203.json']);   // a run before the logging minute: the hour before counts
  assert.equal(checkPart(p, () => null, null, now, f => have.has(f)).ok, true);
  assert.match(checkPart(p, () => null, null, now + 2 * H, f => have.has(f)).why, /no \{YM\}\/fcst-.* of the last 2 h/);
  assert.match(checkPart(p, () => null, null, now + 48 * H, f => have.has(f)).why, /ml-.* of the last 40 h/);
  assert.equal(checkPart(p, () => null, null, now).checked, true);
  for (const q of list.parts) for (const h of q.hist || []) { assert.ok(h.h > 0 && /\{YMD\}/.test(h.f), q.id); assert.ok(!h.f.startsWith('data/'), `${q.id}: hist names are under data/history`); }
});
test('checkSteps: a step that failed without failing the run, a skipped step', () => {
  const parts = [{ id: 'a', stepId: 's1' }, { id: 'b', stepId: 's1' }, { id: 'c', stepId: 's2' }, { id: 'd', stepId: 's3' }, { id: 'e', stepId: 'healthend' }, { id: 'f' }];
  assert.deepEqual(checkSteps(parts, { s1: { outcome: 'success' }, s2: { outcome: 'failure', conclusion: 'success' }, s3: { outcome: 'skipped' } }),
    [{ stepId: 's2', outcome: 'failure', parts: ['c'] }, { stepId: 's3', outcome: 'skipped', parts: ['d'] }]);
  assert.deepEqual(checkSteps(parts, { s1: { outcome: 'success' }, s2: { outcome: 'success' } }), [{ stepId: 's3', outcome: 'did not run', parts: ['d'] }]);
});
test('checkWorkflow: a part with a workflow of its own needs a recent successful run', () => {
  const now = Date.UTC(2026, 11, 5, 14, 35), p = { id: 'push-fast', workflow: 'push-fast.yml', wfMaxAgeH: 2 };
  assert.equal(checkWorkflow(p, [{ run_started_at: '2026-12-05T13:47:10Z' }, { run_started_at: '2026-12-05T13:17:02Z' }], now), null);
  assert.match(checkWorkflow(p, [{ run_started_at: '2026-12-05T10:41:51Z' }, { run_started_at: '2026-12-05T02:13:46Z' }], now), /no successful run of push-fast\.yml in the last 2 h \(the newest started 3\.9 h ago\)/);
  assert.match(checkWorkflow(p, [], now), /none listed/);
});
