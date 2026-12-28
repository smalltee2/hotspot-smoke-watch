import { test } from 'node:test'; import assert from 'node:assert/strict';
import { isSpike, latestCheck, resetAfterSpikes, dropSpikes, neighbourSpikes, stuckNow, flatNow, rememberSeen, NSPIKE, STUCK } from './obsqc.mjs';
const H = 3600e3, ser = vals => vals.map((v, i) => [i * H, v]);
test('the a4t:19t fault of 25 Nov 2026 is dropped, both hours', () => {
  const { kept, dropped } = dropSpikes(ser([50, 54, 33, 904, 998, 37]));
  assert.deepEqual(dropped.map(r => r[1]), [904, 998]); assert.deepEqual(kept.map(r => r[1]), [50, 54, 33, 37]); });
test('a real smoke rise is kept', () => {
  assert.equal(dropSpikes(ser([31, 153, 221, 180])).dropped.length, 0);
  assert.equal(dropSpikes(ser([60, 140, 320, 450, 400])).dropped.length, 0); });
test('a first value or one after a gap of more than 3 h: kept up to 300, above it only once the next hour confirms it', () => {
  assert.equal(dropSpikes([[0, 250]]).dropped.length, 0);
  assert.equal(dropSpikes([[0, 20], [5 * H, 250]]).dropped.length, 0);
  assert.equal(dropSpikes([[0, 900]]).dropped.length, 1);
  assert.equal(dropSpikes([[0, 20], [5 * H, 900]]).dropped.length, 1);
  assert.equal(dropSpikes([[0, 20], [5 * H, 900], [6 * H, 700]]).dropped.length, 0); });
test('hour-keyed maps of the scoring scripts', async () => {
  const { dropSpikesHourKeys } = await import('./obsqc.mjs');
  const m = new Map([['a4t:19t|2026-11-24T18', 54], ['a4t:19t|2026-11-24T19', 33], ['a4t:19t|2026-11-24T20', 904], ['a4t:19t|2026-11-24T21', 998], ['a4t:19t|2026-11-24T22', 37], ['x|2026-11-24T20', 40]]);
  assert.equal(dropSpikesHourKeys(m), 2); assert.equal(m.has('a4t:19t|2026-11-24T20'), false); assert.equal(m.size, 4); });

test('isSpike: a latest value against the recent hours (OpenAQ sensors of Nov 2026)', () => {
  const H = 3600e3, t = Date.parse('2026-11-12T01:00Z');
  assert.equal(isSpike([[t - 3 * H, 18.6], [t - 2 * H, 19], [t - H, 22]], t, 326.5), true);     // 4143986
  assert.equal(isSpike([[t - 2 * H, 80], [t - H, 150]], t, 326.5), false);                      // a real rise
  assert.equal(isSpike([[t - 5 * H, 10]], t, 500), false);                                      // nothing in the last 3 h to compare with
  assert.equal(isSpike([[t, 10]], t, 500), false);                                              // the same hour is not "before"
  assert.equal(isSpike([[t - H, 20]], t, 290), false);                                          // not above 300
});
test('resetAfterSpikes: clears the filters once when they already took the spike hour in', () => {
  const H = 3600e3, t = Date.parse('2026-11-24T20:00Z'), now = t + 5 * H, seen = {};
  const kf = { 'a4t:19t': { t: t + H, b: 3.4 }, 'a4t:05t': { t: t + H, b: 0.1 } }, kfA = { 'a4t:19t': { t: t + H, b: 3.3 } }, kfSlow = {};
  assert.deepEqual(resetAfterSpikes([{ id: 'a4t:19t', t }, { id: 'a4t:19t', t: t + H }], seen, [kf, kfA, kfSlow], now), ['a4t:19t']);
  assert.equal(kf['a4t:19t'], undefined); assert.equal(kfA['a4t:19t'], undefined); assert.equal(kf['a4t:05t'].b, 0.1);
  // the next runs report the same spikes again (48-h window): the rebuilt filter is left alone
  kf['a4t:19t'] = { t: now, b: 0.2 };
  assert.deepEqual(resetAfterSpikes([{ id: 'a4t:19t', t }], seen, [kf, kfA, kfSlow], now + H), []); assert.equal(kf['a4t:19t'].b, 0.2);
  // a spike dropped before any filter saw its hour: nothing to reset
  const kf2 = { x: { t: t - H, b: 0.3 } }; assert.deepEqual(resetAfterSpikes([{ id: 'x', t }], {}, [kf2], now), []); assert.equal(kf2.x.b, 0.3);
  // old entries are pruned
  resetAfterSpikes([], seen, [kf], now + 200 * H); assert.deepEqual(seen, {});
});

// neighbour spike test: the station under test at (14, 100), neighbours a few km away, `far` beyond NSPIKE.R
const xy = n => new Map([['s', { lat: 14, lon: 100 }], ...Array.from({ length: n }, (_, i) => ['n' + i, { lat: 14.02 + 0.01 * i, lon: 100.02 }]), ['far', { lat: 16, lon: 100 }]]);
const flat = (n, len, v = 22) => Array.from({ length: n }, (_, i) => ['n' + i, ser(Array(len).fill(v + i % 3))]);
const vals = a => a.map(d => d.v);
test('neighbour spikes: Loei a4t:72t, 27 Nov 2026 (no neighbours): one hour at 104, dropped when the next hour falls back', () => {
  const r = neighbourSpikes(new Map([['s', ser([16, 19, 19, 104, 38, 43, 28])]]), xy(0));
  assert.deepEqual(r.dropped, [{ id: 's', t: 3 * H, v: 104, base: 19, nNb: 0 }]); assert.deepEqual(r.pending, []); });
test('neighbour spikes: a4t:50t, 20 Nov 2026: two hours among many flat neighbours, both dropped', () => {
  const r = neighbourSpikes(new Map([['s', ser([24, 22, 31, 153, 221, 30, 17])], ...flat(12, 7)]), xy(12), NSPIKE, new Set(['s']));
  assert.deepEqual(vals(r.dropped), [153, 221]); assert.equal(r.dropped[0].nNb, 12); assert.deepEqual(r.pending, []); });
test('neighbour spikes: a4t:18t, 24 Nov 2026: a rise that lasts is released, nothing dropped', () => {
  // few of the neighbours rise, and late: the third held hour releases the hold (level lasted L hours)
  const nb = flat(10, 8); nb[0][1] = ser([22, 22, 22, 24, 26, 40, 60, 70]); nb[1][1] = ser([23, 23, 23, 23, 30, 45, 62, 66]);
  const r = neighbourSpikes(new Map([['s', ser([30, 31, 31, 142, 181, 92, 123, 110])], ...nb]), xy(10), NSPIKE, new Set(['s']));
  assert.deepEqual(r, { dropped: [], pending: [] });
  // without neighbours two hours are enough (Liso)
  assert.deepEqual(neighbourSpikes(new Map([['s', ser([14, 14, 14, 66, 67, 30])]]), xy(0)), { dropped: [], pending: [] }); });
test('neighbour spikes: neighbours rising together, or one already as high, never held', () => {
  const up = flat(6, 4); up[0][1] = ser([20, 21, 22, 60]); up[1][1] = ser([22, 22, 24, 58]);   // 2 of 6 >= 20 %
  assert.deepEqual(neighbourSpikes(new Map([['s', ser([20, 20, 20, 100])], ...up]), xy(6)).pending, []);
  const high = flat(6, 4); high[3][1] = ser([70, 70, 70, 70]);                                   // >= 0.6 x 100
  assert.deepEqual(neighbourSpikes(new Map([['s', ser([20, 20, 20, 100])], ...high]), xy(6), NSPIKE, new Set(['s'])).pending, []);
  // a rising station beyond R km is no neighbour; one neighbour alone (< K) cannot confirm
  const r = neighbourSpikes(new Map([['s', ser([20, 20, 20, 100])], ['far', ser([20, 20, 20, 100])], ['n0', ser([20, 20, 20, 100])]]), xy(1), NSPIKE, new Set(['s']));
  assert.deepEqual(vals(r.pending), [100]); assert.equal(r.pending[0].nNb, 1); });
test('neighbour spikes: a hold open at the end of the window is pending; the next hour decides', () => {
  const r = neighbourSpikes(new Map([['s', ser([20, 20, 20, 100])], ...flat(5, 4)]), xy(5), NSPIKE, new Set(['s']));
  assert.deepEqual(r.dropped, []); assert.deepEqual(r.pending, [{ id: 's', t: 3 * H, v: 100, base: 20, nNb: 5 }]);
  assert.deepEqual(vals(neighbourSpikes(new Map([['s', ser([20, 20, 20, 100, 25])], ...flat(5, 5)]), xy(5), NSPIKE, new Set(['s'])).dropped), [100]);
  // the neighbours are only neighbours unless asked for: without `only` every series is tested
  assert.deepEqual(neighbourSpikes(new Map([['s', ser([20, 20, 20, 100])], ...flat(5, 4)]), xy(5)).pending.map(d => d.id), ['s']); });
test('neighbour spikes: a station silent after the jump (a4t:19t) has the held hours dropped; too little history is not judged', () => {
  const nb = flat(4, 12), r = neighbourSpikes(new Map([['s', ser([50, 54, 50, 250, 280])], ...nb]), xy(4), NSPIKE, new Set(['s']));
  assert.deepEqual(vals(r.dropped), [250, 280]); assert.deepEqual(r.pending, []);
  const back = neighbourSpikes(new Map([['s', [[0, 20], [H, 20], [2 * H, 20], [3 * H, 100], [8 * H, 90], [9 * H, 95]]], ...nb]), xy(4), NSPIKE, new Set(['s']));
  assert.deepEqual(vals(back.dropped), [100]);   // 5 h later: the hold is closed; 90 has no own hours before it, so the neighbours (~22) judge it
  assert.deepEqual(vals(back.pending), [90, 95]);
  assert.deepEqual(vals(neighbourSpikes(new Map([['s', [[0, 20], [H, 20], [2 * H, 20], [3 * H, 100], [8 * H, 90], [9 * H, 95]]], ...nb]), xy(4), { ...NSPIKE, afterGap: false }, new Set(['s'])).pending), []);
  assert.deepEqual(neighbourSpikes(new Map([['s', ser([20, 100, 20])]]), xy(0)), { dropped: [], pending: [] }); });

// stuck at zero: sensor 'z' with neighbours within STUCK.R km
const sxy = new Map([['z', { lat: 18, lon: 99 }], ['a', { lat: 18.2, lon: 99 }], ['b', { lat: 18, lon: 99.3 }], ['c', { lat: 17.8, lon: 99.1 }], ['lone', { lat: 12, lon: 105 }]]);
const hrs = (n, f) => Array.from({ length: n }, (_, i) => [i * H, typeof f === 'function' ? f(i) : f]);
test('stuck: flat zeros while the neighbours are at 17 (sensor 2847191, Oct–Nov 2026)', () => {
  const now = 11 * H + 20 * 60e3, st = stuckNow({ z: hrs(12, 0), a: hrs(12, 17), b: hrs(12, 18.5), c: hrs(12, 15) }, sxy, now, []);
  assert.deepEqual([...st], ['z']); assert.deepEqual(st.info.get('z'), { t: 11 * H, v: 0, kind: 'zero', nNb: 3, nbMed: 17 });
  assert.equal(stuckNow({ z: hrs(7, 0), a: hrs(12, 17), b: hrs(12, 18.5) }, sxy, now).size, 0);                              // fewer than minN values
  assert.equal(stuckNow({ z: hrs(12, i => (i % 4 ? 0 : 3)), a: hrs(12, 17), b: hrs(12, 18.5) }, sxy, now).size, 0);          // 75 % zeros < share
  assert.equal(stuckNow({ z: hrs(12, i => (i === 11 ? 2 : 0)), a: hrs(12, 17), b: hrs(12, 18.5) }, sxy, now).size, 0);       // the newest value is not zero
  assert.equal(STUCK.Z, 0.5); assert.equal(stuckNow({ z: hrs(12, 0.4), a: hrs(12, 17), b: hrs(12, 18.5) }, sxy, now).size, 1); });
test('stuck: a clean day, the neighbours also about zero: not stuck', () => {
  const now = 11 * H; assert.equal(stuckNow({ z: hrs(12, 0), a: hrs(12, 0.3), b: hrs(12, 2), c: hrs(12, 4) }, sxy, now).size, 0);
  assert.equal(stuckNow({ z: hrs(12, 0), a: hrs(12, 9), b: hrs(12, 9.8) }, sxy, now).size, 0);   // neighbours' median below T
});
test('stuck: without neighbours only after 48 h of zeros', () => {
  assert.equal(stuckNow({ lone: hrs(12, 0) }, sxy, 11 * H).size, 0); assert.equal(stuckNow({ lone: hrs(28, 0) }, sxy, 27 * H).size, 0);
  const st = stuckNow({ lone: hrs(48, 0), a: hrs(48, 17), b: hrs(48, 17) }, sxy, 47 * H); assert.deepEqual([...st], ['lone']); assert.equal(st.info.get('lone').kind, 'isolated');
  assert.equal(stuckNow({ z: hrs(48, 0), a: hrs(48, 3) }, sxy, 47 * H).size, 1);                // one neighbour (< K) is no witness either way
});
test('stuck: the latch holds until a value above Z, also when the neighbours turn clean or the sensor is silent', () => {
  const clean = { a: hrs(13, 2), b: hrs(13, 3) };
  assert.equal(stuckNow({ z: hrs(13, 0), ...clean }, sxy, 12 * H, []).size, 0);
  const st = stuckNow({ z: hrs(13, 0), ...clean }, sxy, 12 * H, ['z']); assert.deepEqual([...st], ['z']); assert.equal(st.info.get('z').kind, 'latch');
  assert.equal(stuckNow({ z: hrs(13, i => (i === 12 ? 6 : 0)), ...clean }, sxy, 12 * H, ['z']).size, 0);       // reports again
  assert.deepEqual([...stuckNow({ z: hrs(10, 0), ...clean }, sxy, 12 * H, ['z'])], ['z']);                      // no new value: still the old zero
  assert.deepEqual([...stuckNow({ ...clean }, sxy, 12 * H, new Set(['z', 'gone']))], ['z']);                   // dropped out of the history; a station no longer listed is forgotten
  // values after `now` are not looked at; numeric ids come back as strings
  assert.equal(stuckNow({ z: hrs(13, i => (i === 12 ? 6 : 0)), a: hrs(13, 17), b: hrs(13, 17) }, sxy, 11 * H).size, 1);
  assert.deepEqual([...stuckNow(new Map([[7, hrs(12, 0)], ['a', hrs(12, 17)], ['b', hrs(12, 17)]]), new Map([...sxy, ['7', sxy.get('z')]]), 11 * H)], ['7']); });

test('latestCheck: a high latest value with nothing before it waits for the next hour', () => {
  const H = 3600e3, t = Date.UTC(2026, 10, 30, 1);
  assert.equal(latestCheck([], null, t, 892.7).action, 'hold');                                   // 1236013, 30 Nov 01Z
  assert.equal(latestCheck([[t - 5 * H, 10]], null, t, 892.7).action, 'hold');                    // only an old value
  assert.equal(latestCheck([], null, t, 120).action, 'keep');                                     // not above 300
  assert.equal(latestCheck([[t - H, 20]], null, t, 400).action, 'drop');                           // the 27 Nov spike rule
  assert.equal(latestCheck([[t - H, 200]], null, t, 400).action, 'keep');                          // a real rise
  const p = { t, v: 892.7 };
  assert.equal(latestCheck([], p, t, 892.7).action, 'hold');                                      // the same reading again
  let r = latestCheck([], p, t + H, 20); assert.equal(r.rejected, p); assert.equal(r.action, 'keep');   // fell back: dropped
  r = latestCheck([], p, t + H, 650); assert.equal(r.confirmed, p); assert.equal(r.action, 'keep');     // confirmed: both kept
  r = latestCheck([], p, t + 5 * H, 650); assert.equal(r.rejected, p); assert.equal(r.action, 'hold');  // too late to confirm
});

test('a value above 300 with nothing in the 3 hours before it waits for the next hour (hourly stations)', () => {
  const h = k => Date.parse('2026-12-01T00:00Z') + k * 3600e3;
  assert.deepEqual(dropSpikes([[h(-150), 33], [h(5), 998]]).dropped, [[h(5), 998]]);                 // a4t:19t, 1 Dec 2026: back after 6 days, no next hour yet
  assert.deepEqual(dropSpikes([[h(5), 998], [h(6), 24]]).dropped, [[h(5), 998]]);                    // the next hour is far below it
  assert.deepEqual(dropSpikes([[h(5), 998], [h(9), 600]]).dropped, [[h(5), 998], [h(9), 600]]);       // nothing within 3 hours; the later value waits in its turn
  assert.equal(dropSpikes([[h(5), 420], [h(6), 380], [h(7), 400]]).dropped.length, 0);               // a real episode at the start of the window
  assert.equal(dropSpikes([[h(5), 250], [h(6), 20]]).dropped.length, 0);                             // not above 300: as before
});

// stuck at a non-zero value (a4t:bkp77t, 25.0 for 34 h, 29 Nov - 1 Dec 2026)
test('flat: 18 identical hours above zero are stuck, 17 are not, a changed value clears it', () => {
  const run = (n, v, gapAt = -1) => Array.from({ length: n }, (_, i) => [(i + (i > gapAt && gapAt >= 0 ? 1 : 0)) * H, v]);
  const now = 40 * H;
  assert.equal(STUCK.flatH, 18);
  let f = flatNow({ s: run(18, 25) }, 17 * H); assert.deepEqual([...f], ['s']); assert.equal(f.info.get('s').run, 18); assert.equal(f.info.get('s').kind, 'flat');
  assert.equal(flatNow({ s: run(17, 6) }, 16 * H).size, 0);                                  // the longest natural run seen (17 h at 6)
  assert.equal(flatNow({ s: [...run(18, 25), [18 * H, 26]] }, 18 * H).size, 0);               // value changed
  f = flatNow({ s: run(18, 25, 8) }, 18 * H); assert.equal(f.size, 1); assert.deepEqual([f.info.get('s').run, f.info.get('s').span], [18, 19]);   // a missing hour does not break the run
  assert.equal(flatNow({ s: run(36, 25).filter(([t]) => t < 17 * H || t > 20 * H) }, 35 * H).size, 0);   // four missing hours do
  assert.equal(flatNow({ s: run(30, 0) }, 29 * H).size, 0);                                   // zeros are the zero test's
});

test('flat on first-seen values: hours the source later withdrew still count (a4t:17t, 26-27 Dec 2026), a revised newest hour does not', () => {
  const seen = {}; let hist;
  for (let h = 0; h < 20; h++) { hist = { s: [[(h - 1) * H, 21], [h * H, 21]].filter(r => r[0] >= 0), o: [[h * H, h]] }; rememberSeen(seen, hist, ['s', 'o'], h * H); }   // the source keeps 2 hours only
  assert.equal(flatNow(hist, 19 * H).size, 0); const f = flatNow(hist, 19 * H, STUCK, seen); assert.deepEqual([...f], ['s']); assert.equal(f.info.get('s').from, 0);
  assert.equal(flatNow({ s: [[19 * H, 24]] }, 19 * H, STUCK, seen).size, 0);
  rememberSeen(seen, { s: [[19 * H, 24]] }, ['s'], 19 * H); assert.equal(seen.s.find(r => r[0] === 19 * H)[1], 21);   // the first value stays
  rememberSeen(seen, {}, [], 60 * H); assert.equal(seen.s[0][0], 11 * H); rememberSeen(seen, {}, [], 90 * H); assert.deepEqual(seen, {});
});

test('neighbour spikes after a silence (a4t:19t, 10 Dec 2026: 19 at 04Z, 127 at 07Z, then 35): judged against the neighbours, dropped', () => {
  const nb = flat(4, 12, 33), s19 = [[0, 27], [H, 27], [2 * H, 19], [5 * H, 127], [6 * H, 35], [7 * H, 38]];
  const r = neighbourSpikes(new Map([['s', s19], ...nb]), xy(4), NSPIKE, new Set(['s']));
  assert.deepEqual(r.dropped.map(d => [d.t, d.v, d.nNb]), [[5 * H, 127, 4]]); assert.deepEqual(r.pending, []);
  // neighbours rising with it, or fewer than K of them, or the window's first hour: kept
  const up = Array.from({ length: 4 }, (_, i) => ['n' + i, ser([33, 33, 33, 33, 60, 120, 40, 40])]);
  assert.deepEqual(neighbourSpikes(new Map([['s', s19], ...up]), xy(4), NSPIKE, new Set(['s'])).dropped, []);
  assert.deepEqual(neighbourSpikes(new Map([['s', s19], ...flat(1, 12, 33)]), xy(1), NSPIKE, new Set(['s'])).dropped, []);
  assert.deepEqual(neighbourSpikes(new Map([['s', [[5 * H, 127], [6 * H, 35]]], ...nb]), xy(4), NSPIKE, new Set(['s'])).dropped, []); });
