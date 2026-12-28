import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EXCL, EXCL_HEADER, refreshMeta, sensorHours, pickHour, refAt, exclRows, parseExcl, summarize, fmtSummary, copiesOf } from './exclsensors.mjs';

const H = 3600e3, end = '2026-12-11', t0 = Date.parse('2026-12-11T17:00:00Z') - 14 * 24 * H;   // hour ends of the 14 Thai days 28 Nov – 11 Dec
const hours = Array.from({ length: 14 * 24 }, (_, k) => t0 + (k + 1) * H);
const csv = rows => [EXCL_HEADER, ...rows.map(r => r.join(','))].join('\n');
const row = (t, id, v, n, ref) => [new Date(t).toISOString().slice(0, 13) + ':00Z', id, 'X', 18, 99, v ?? '', n, ref ?? '', 5, ref ?? '', 'why'];

test('a sensor that tracks its neighbours agrees; a dead one, a high one and a gappy one do not', () => {
  const rows = parseExcl(csv(hours.flatMap((t, k) => [
    row(t, 'ok', 20 + (k % 3), 3, 20),
    row(t, 'dead', 0.5, 3, 20),
    row(t, 'high', 120, 2, 21),
    row(t, 'gappy', k % 2 ? 20 : null, 3, 20),
    row(t, 'far', 15, 0, null),
  ])));
  const r = Object.fromEntries(summarize(rows, ['ok', 'dead', 'high', 'gappy', 'far', 'none'], end).map(s => [s.id, s]));
  assert.equal(r.ok.agrees, true); assert.equal(r.ok.verdict, 'agrees with neighbours'); assert.equal(r.ok.nDays, 14); assert.equal(r.ok.hours, 336);
  assert.equal(r.dead.agrees, false); assert.equal(r.dead.ratio, 0.03); assert.equal(r.dead.verdict, 'does not agree');
  assert.equal(r.high.agrees, false); assert.ok(r.high.ratio > 5);
  assert.equal(r.gappy.frac, 0.5); assert.equal(r.gappy.agrees, false);   // every logged day is fine, but values in only half the hours
  assert.equal(r.far.verdict, `no reference monitor within ${EXCL.radiusKm} km`);
  assert.equal(r.none.verdict, 'no rows yet');
  assert.match(fmtSummary([r.ok, r.dead]), /^excluded sensors, last 14 days .*ok X: 336\/336 h with a value.*agrees with neighbours; dead X: .*does not agree$/);
});

test('one bad day, a big absolute difference or missing days block "agrees"', () => {
  const day13 = t => t > t0 + 13 * 24 * H;   // the last Thai day
  const rows = parseExcl(csv(hours.flatMap(t => [
    row(t, 'oneday', day13(t) ? 40 : 20, 3, 20),          // ratio 2 on the last day only
    row(t, 'smoky', 150, 3, 120),                         // ratio 1.25 but 30 µg/m³ above
    ...(t > t0 + 4 * 24 * H ? [row(t, 'new', 20, 3, 20)] : []),   // logged only from day 5
  ])));
  const r = Object.fromEntries(summarize(rows, ['oneday', 'smoky', 'new'], end).map(s => [s.id, s]));
  assert.equal(r.oneday.daysOk, 13); assert.equal(r.oneday.agrees, false);
  assert.equal(r.smoky.ratio, 1.25); assert.equal(r.smoky.agrees, false);
  assert.equal(r.new.nDays, 10); assert.equal(r.new.verdict, '10 of 14 days logged');
  // rows outside the window and a repeated hour do not count
  const extra = parseExcl(csv([row(t0, 'oneday', 999, 3, 20), row(hours[5], 'oneday', 20, 3, 20)]));
  assert.equal(summarize(rows.concat(extra), ['oneday'], end)[0].hours, 336);
});

test('reference monitors at a place and hour; the hour with the most references; a row for every excluded id', () => {
  const refs = [{ id: 'a', lat: 18.0, lon: 99.0, v: new Map([[10 * H, 10], [11 * H, 12]]) }, { id: 'b', lat: 18.1, lon: 99.0, v: new Map([[10 * H, 30]]) },
    { id: 'c', lat: 19.0, lon: 99.0, v: new Map([[10 * H, 50], [11 * H, 50]]) }];
  assert.equal(pickHour(refs, 12 * H), 10 * H);   // 12 h: none, 11 h: two, 10 h: three
  const many = Array.from({ length: 10 }, (_, i) => ({ v: new Map([[10 * H, 1], [11 * H, 1], ...(i < 9 ? [[12 * H, 1]] : []), ...(i < 7 ? [[13 * H, 1]] : [])]) }));
  assert.equal(pickHour(many, 13 * H), 12 * H);   // 13 h: 7 of 10 (too few), 12 h: 9 of 10: the newest hour within 90 % of the best
  assert.equal(pickHour([], 13 * H), 13 * H);
  assert.deepEqual(refAt(18.0, 99.0, refs, 10 * H), { n: 2, median: 20, nearestKm: 0, nearestV: 10 });
  assert.deepEqual(refAt(null, null, refs, 10 * H), { n: 0, median: null, nearestKm: null, nearestV: null });
  const rows = exclRows(10 * H, { s1: 'reads 0, dead', s2: 'gone' }, { s1: { name: 'Doi, Chang', lat: 18.05, lon: 99.0 } }, new Map([['s1', 0.4]]), refs);
  assert.deepEqual(rows[0], ['1970-01-01T10:00Z', 's1', 'Doi; Chang', 18.05, 99.0, 0.4, 2, 20, 5.6, 10, 'reads 0; dead']);
  assert.deepEqual(rows[1].slice(1, 9), ['s2', '', '', '', '', 0, '', '']);   // the source no longer returns it: a row with empty value
  assert.equal(rows[0].length, EXCL_HEADER.split(',').length);
});

test('location and hourly values from OpenAQ (fake replies)', async () => {
  const replies = {
    '/locations/1': { results: [{ name: 'A', coordinates: { latitude: 18, longitude: 99 }, sensors: [{ id: 77, parameter: { id: 2, name: 'pm25' } }] }] },
    '/sensors/77/hours': { results: [{ value: 12.34, period: { datetimeTo: { utc: '2026-12-12T05:00:00Z' } } }, { value: -5, period: { datetimeTo: { utc: '2026-12-12T06:00:00Z' } } }] },
  };
  const get = async u => { const k = Object.keys(replies).find(p => u.includes(p)); if (!k) throw new Error('HTTP 404'); return { json: async () => replies[k] }; };
  const meta = { 9: { name: 'old', lat: 1, lon: 2, at: 0 }, gone: { at: 0 } }, now = Date.UTC(2026, 11, 12, 6);
  await refreshMeta(meta, ['1', '9'], { get, oaq: '', headers: {}, now });
  assert.deepEqual([meta[1].sensor, meta[1].lat, meta[9].name, meta[9].lat, meta[9].at, 'gone' in meta], [77, 18, 'old', 1, now, false]);
  const v = await sensorHours(77, now - 3 * H, now, { get, oaq: '', headers: {} });
  assert.deepEqual([...v], [[Date.UTC(2026, 11, 12, 5), 12.3]]);
  // an Air4Thai station left out (a4t:…) is no OpenAQ location: not asked for, and the place update.mjs gave it is kept
  const asked = [], get2 = async u => { asked.push(u); return get(u); }, meta2 = { 'a4t:47t': { name: 'Korat', lat: 14.98, lon: 102.1, at: 0 } };
  await refreshMeta(meta2, ['1', 'a4t:47t'], { get: get2, oaq: '', headers: {}, now });
  assert.deepEqual([asked.length, asked.some(u => u.includes('a4t')), meta2['a4t:47t'].name, meta2['a4t:47t'].at, meta2[1].sensor], [1, false, 'Korat', 0, 77]);
});

test('OpenAQ copies of Air4Thai stations left out by hand go; other stations, low-cost sensors and Air4Thai itself stay', () => {
  const src = fs.readFileSync(new URL('./update.mjs', import.meta.url), 'utf8'), pos = eval('(' + /excludePos: (\{.*\}),/.exec(src)[1] + ')');
  const ids = [.../excludeStations: \{([\s\S]*?)\n  \},/.exec(src)[1].matchAll(/^\s*'(a4t:[^']+)':/gm)].map(x => x[1]); assert.deepEqual(Object.keys(pos).sort(), ids.sort());
  const km = (a, b, c, d) => Math.hypot((a - c) * 111.2, (b - d) * 111.2 * Math.cos(a * Math.PI / 180));
  const list = [{ id: 225603, lat: 12.73518333, lon: 101.13565, monitor: true },   // the copy of 31t that was in the list on 22 Dec 2026
    { id: 1, lat: 12.7360, lon: 101.1360, monitor: false }, { id: 2, lat: 12.80, lon: 101.13565, monitor: true }, { id: 'a4t:o21', lat: 14.979537, lon: 102.098335, monitor: true }];
  assert.deepEqual(copiesOf(list, pos, 1, km).map(s => s.id), [225603]);
});
