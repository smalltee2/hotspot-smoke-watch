// OpenAQ late hours (owner, 21 Dec 2026, on the daily check).
//
// update.mjs takes one value per OpenAQ station and run: the newest (/parameters/2/latest). When OpenAQ brings an hour in late, the
// run of that hour still sees the hour before (which the filters already used), and the next run sees the hour after: the late hour
// is never seen. 16-21 Dec 2026: 9 of about 130 hours (16 Dec 21Z, 17 Dec 04Z and 12Z, 18 Dec 06Z and 09Z, 19 Dec 01Z and 05Z,
// 21 Dec 04Z and 06Z), each time about 255 stations (all low-cost sensors and the monitors outside Thailand; Air4Thai is read from
// its own service and is not affected). obs-20261221T04.csv holds 3 OpenAQ rows where T03 and T05 hold 261 and 259.
//
// So the next run asks OpenAQ for the hour it skipped, only at the stations that skipped one: a station whose newest reading is of
// hour H while the newest hour kept for it (state.obsHist) is older than H - 1 h is asked for its raw measurements around H - 1 h
// (/sensors/{id}/measurements, one request a station, paced under the limit of 60 a minute, inside a time budget). On the logs of
// 16 Nov - 21 Dec 2026 that is 2 stations in an ordinary run (90 % of the runs: 3 or fewer) and about 255 after a late hour
// (about 4.5 min, once).
//
// What keeps it sound:
//  - Only the hour directly before the newest reading (backH = 1). Such a value is known by the run one hour after its own, which
//    is what the station history of the corrections already assumes (scripts/ml2.mjs: hours ending at or before issue - 1 h).
//    Older gaps stay gaps.
//  - A reply is used only when it also holds the station's newest reading (same time, same value) as /latest gave it in this run:
//    that shows, for each station and each reply, that the times and values of the two endpoints mean the same thing. A reply
//    that does not is not used and is counted in the log line.
//  - The value taken for the hour is the last measurement that rounds to it: the one /latest would have shown at that hour's run.
//  - In update.mjs the value then passes the same checks as a newest reading (range, the spike rule of obsqc.mjs against the hours
//    before it), goes into state.obsHist at its own hour, updates the Kalman filters before the newest reading (in time order; a
//    filter that already holds a newer value does not take it) and is logged in obs-*.csv with its own time, in the file of the
//    run that got it: the file still lists what its run had. The forecast log's obs_last and the page's "measured now" stay the
//    newest reading.
//  - The SILAM and GEOS-FP runs do not ask again: they take the values the CAMS run of the same hour kept (state.oaqLate).
const HOUR = 3600e3;
export const LATE = {
  backH: 1,        // hours before the newest reading that are asked for (see above: 1 keeps "known one hour later" true)
  windowH: 4,      // the request covers the newest reading's hour and this many before it (one fixed address per station and hour)
  paceMs: 1050,    // between the starts of two requests: under OpenAQ's 60 requests a minute
  tolT: 60e3,      // the reply's copy of the newest reading: within a minute
  tolV: 0.051,     // and within 0.05 µg/m³
  limit: 1000,
};
const hk = t => Math.round(t / HOUR) * HOUR;

/** The stations to ask, reference monitors first: [{ s, o, hours }] where o is the station's newest reading { t, v } and hours
 *  the missed hours (ms). stations: those read from OpenAQ as hourly values (not Air4Thai direct, not 24-h means);
 *  obs: Map id -> { t, v } (this run's /latest); obsHist: { id: [[hour, v], …] }; pending: { id: { t, v } } (a value the spike
 *  rule holds is no gap); asked: { id: hour } (stations already asked for this newest hour, e.g. by an earlier run of the hour). */
export function lateWanted(stations, obs, obsHist, pending, now, maxAgeH, asked = {}, par = LATE) {
  const out = [];
  for (const s of stations) {
    const o = obs.get(s.id); if (!o || !Number.isFinite(o.t) || !Number.isFinite(o.v) || s.sensor == null) continue;
    if (now - o.t > maxAgeH * HOUR || o.t > now + HOUR) continue;
    const hL = hk(o.t), H = obsHist?.[s.id]; if (!H?.length || asked[s.id] === hL) continue;
    let last = -Infinity; for (const [t] of H) if (t < hL && t > last) last = t;
    if (last === -Infinity) continue;   // never seen before this hour: nothing says an hour was skipped
    const hours = [];
    for (let hm = hL - par.backH * HOUR; hm < hL; hm += HOUR) if (hm > last && now - hm <= maxAgeH * HOUR && pending?.[s.id]?.t !== hm) hours.push(hm);
    if (hours.length) out.push({ s, o, hours });
  }
  return out.sort((a, b) => (b.s.monitor ? 1 : 0) - (a.s.monitor ? 1 : 0));
}

/** One reply of /sensors/{id}/measurements: { ok, vals: [{ t, v }] } in time order. ok: the reply holds the newest reading o
 *  (the check above); vals: for each wanted hour the last measurement that rounds to it. */
export function pickLate(results, hours, o, par = LATE) {
  const rows = [];
  for (const r of results || []) { const t = Date.parse(r?.period?.datetimeTo?.utc || r?.datetime?.utc || ''), v = r?.value; if (Number.isFinite(t) && typeof v === 'number' && Number.isFinite(v)) rows.push({ t, v }); }
  rows.sort((a, b) => a.t - b.t);
  if (!rows.some(r => Math.abs(r.t - o.t) <= par.tolT && Math.abs(r.v - o.v) <= par.tolV)) return { ok: false, vals: [] };
  const vals = [];
  for (const hm of [...hours].sort((a, b) => a - b)) { const m = rows.filter(r => hk(r.t) === hm && r.t < o.t).pop(); if (m) vals.push(m); }
  return { ok: true, vals };
}

export const lateUrl = (oaq, sensor, tNewest, par = LATE) => { const hL = hk(tNewest);
  return `${oaq}/sensors/${sensor}/measurements?datetime_from=${new Date(hL - par.windowH * HOUR).toISOString()}&datetime_to=${new Date(hL + HOUR).toISOString()}&limit=${par.limit}`; };

/** Ask OpenAQ for the stations of lateWanted. Returns { vals: Map id -> [{ t, v }], asked: [ids], n: { asked, got, unlike, none,
 *  failed }, stopped }: unlike = replies without the station's newest reading (not used), none = replies with no measurement in the
 *  missed hour, stopped = why the loop ended early ('' when it did not). Stops at budgetMs and after 3 failed requests in a row. */
export async function fetchLate(want, { get, sleep, oaq, headers, budgetMs, log = () => {}, clock = Date.now, par = LATE }) {
  const t0 = clock(), vals = new Map(), asked = [], n = { asked: 0, got: 0, unlike: 0, none: 0, failed: 0 }; let fails = 0, stopped = '';
  for (const w of want) {
    if (clock() - t0 > budgetMs) { stopped = 'time budget'; break; }
    if (fails >= 3) { stopped = '3 failed requests in a row'; break; }
    const t1 = clock();
    try {
      const js = await (await get(lateUrl(oaq, w.s.sensor, w.o.t, par), { headers })).json(), r = pickLate(js.results, w.hours, w.o, par);
      fails = 0; n.asked++; asked.push(w.s.id);
      if (!r.ok) n.unlike++; else if (r.vals.length) { vals.set(w.s.id, r.vals); n.got += r.vals.length; } else n.none++;
    } catch (e) { fails++; n.failed++; log(`late hour ${w.s.id}: ${e.message}`); }
    await sleep(Math.max(0, par.paceMs - (clock() - t1)));
  }
  return { vals, asked, n, stopped };
}

/** The log line. hours: how many values each hour got. */
export function lateLine(want, res) {
  if (!want.length) return 'OpenAQ late hours: no station skipped an hour';
  const by = new Map(); for (const a of res.vals.values()) for (const { t } of a) by.set(hk(t), (by.get(hk(t)) || 0) + 1);
  const hrs = [...by].sort((a, b) => a[0] - b[0]).map(([t, c]) => `${c} for ${new Date(t).toISOString().slice(11, 13)}Z`).join(', ');
  const n = res.n;
  return `OpenAQ late hours: ${want.length} stations skipped an hour, ${n.asked} asked: recovered ${n.got} values${hrs ? ` (${hrs})` : ''}, ${n.none} with no measurement in that hour, ` +
    `${n.unlike} replies without the station's newest reading (not used), ${n.failed} failed${res.stopped ? `; stopped: ${res.stopped}` : ''}`;
}
