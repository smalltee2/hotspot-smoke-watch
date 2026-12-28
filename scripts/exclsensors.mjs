// Sensors left out by hand (CFG.excludeStations in update.mjs), silent log (owner, 12 Dec 2026). They leave the station list
// when it is built, so nothing of theirs reached the logs and a repair could not be seen. This keeps one row per excluded sensor
// per hour (data/history/YYYY-MM/excl-YYYYMMDD.csv): its own raw hourly value from OpenAQ (when the source still has one; an Air4Thai
// station left out, a4t:…, from the Air4Thai history service, read by update.mjs) beside
// the hourly reference monitors within 30 km at the same hour, and a daily report line of the last 14 days in the run log.
// Logging and reporting only: nothing published changes, no correction reads it, and putting a sensor back is the owner's call.
const HOUR = 3600e3;

export const EXCL = {
  radiusKm: 30,          // reference monitors within this distance make n_ref and ref_median
  days: 14,              // the report covers this many whole Thai days
  minValFrac: 0.7,       // a sensor reporting in fewer than 70 % of the logged hours is too gappy to be judged repaired
  ratio: [0.7, 1.4],     // daily median of value / ref_median: a working, corrected low-cost sensor stays within about -30 % / +40 % of
                         // the reference median nearby (the spread between the reference monitors of one area is of that order);
                         // the faults that led to the exclusions were ratios of 0.0-0.1 and 4-7
  maxDiff: 10,           // |daily median of value - ref_median| in µg/m³: guards high days, where a ratio within the band can still
                         // be tens of µg/m³ off
  minPairsDay: 12,       // a day counts only with at least 12 hours that have both values (half a day); a day with fewer is not met
  minRef: 1,             // hours with a reference median below 1 µg/m³ give no ratio (division by about zero)
};
export const EXCL_HEADER = 'time_utc,station_id,name,lat,lon,value,n_ref,ref_median,ref_nearest_km,ref_nearest_value,reason';

const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r1 = x => Math.round(x * 10) / 10;
const clean = s => String(s ?? '').replace(/[,"\n\r]+/g, ';').trim();
function km(a, b, c, d) { const p = Math.PI / 180, dl = (c - a) * p, dn = (d - b) * p;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin(dn / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); }
export const thaiDay = t => new Date(t + 7 * HOUR).toISOString().slice(0, 10);

/** OpenAQ reference monitors within maxKm of an Air4Thai station left out by hand (pos: id -> [lat, lon]): copies of that monitor. Low-cost
 *  sensors beside it measure for themselves and are not copies. dist: (lat, lon, lat, lon) -> km */
export const copiesOf = (list, pos, maxKm, dist) => list.filter(s => s.monitor && !String(s.id).startsWith('a4t:') && Object.values(pos).some(([a, o]) => dist(s.lat, s.lon, a, o) <= maxKm));

/** where the excluded sensors are and which OpenAQ sensor holds their PM2.5: /locations/{id}, kept in meta (id -> {name, lat, lon,
 *  sensor, at}) and asked again after a day. A location the source no longer returns keeps what was known (or nothing). */
export async function refreshMeta(meta, ids, { get, oaq, headers, now, pm25Id = 2, log = () => {} }) {
  for (const id of ids) {
    if (String(id).startsWith('a4t:')) continue;   // an Air4Thai station is no OpenAQ location: update.mjs fills its place and value from Air4Thai
    const m = meta[id]; if (m && now - (m.at || 0) < 24 * HOUR) continue;
    try { const js = await (await get(`${oaq}/locations/${id}`, { headers })).json(), L = (js.results || [])[0];
      if (!L) throw new Error('not returned');
      const s = (L.sensors || []).find(s => s.parameter?.id === pm25Id || s.parameter?.name === 'pm25');
      meta[id] = { name: L.name || '', lat: L.coordinates?.latitude ?? m?.lat ?? null, lon: L.coordinates?.longitude ?? m?.lon ?? null, sensor: s?.id ?? null,
        provider: L.provider?.name || '', last: L.datetimeLast?.utc || '', at: now };
    } catch (e) { meta[id] = { ...(m || {}), at: now }; log(`excluded sensor ${id}: location not read (${e.message})`); }
  }
  for (const id of Object.keys(meta)) if (!ids.includes(id)) delete meta[id];   // an id the owner put back
}

/** raw hourly PM2.5 of one OpenAQ sensor from t0 to t1: Map hour end (ms) -> value (OpenAQ's own hourly means, period end = hour end,
 *  the Air4Thai convention of the reference monitors) */
export async function sensorHours(sensor, t0, t1, { get, oaq, headers }) {
  const q = `datetime_from=${new Date(t0).toISOString()}&datetime_to=${new Date(t1).toISOString()}&limit=100`;
  const js = await (await get(`${oaq}/sensors/${sensor}/hours?${q}`, { headers })).json(), out = new Map();
  for (const r of js.results || []) { const t = Date.parse(r.period?.datetimeTo?.utc || ''); if (Number.isFinite(t) && Number.isFinite(r.value) && r.value >= 0 && r.value <= 1500) out.set(Math.round(t / HOUR) * HOUR, r1(r.value)); }
  return out;
}

/** the hour to log: the newest of the last few hour ends with at least `frac` of the best count of reference values. Air4Thai publishes
 *  ~70 min after the hour and not all stations at once: at :28 on 12 Dec 2026 the newest hour had 74 of 97 stations, so "the most
 *  values" alone picked an hour 3 h back; 90 % of the best keeps the hour nearly complete and at most about 2 h old. */
export function pickHour(refSeries, h0, back = 3, frac = 0.9) {
  const n = []; for (let k = 0; k <= back; k++) { const t = h0 - k * HOUR; let c = 0; for (const r of refSeries) if (r.v.has(t)) c++; n.push(c); }
  const best = Math.max(...n), k = n.findIndex(c => c >= frac * best && c > 0);
  return h0 - (k < 0 ? 0 : k) * HOUR;
}

/** the reference monitors at one place and hour: refSeries = [{id, lat, lon, v: Map t -> value}] */
export function refAt(lat, lon, refSeries, T, radiusKm = EXCL.radiusKm) {
  const near = []; let nearest = null;
  if (lat == null || lon == null) return { n: 0, median: null, nearestKm: null, nearestV: null };
  for (const r of refSeries) { const v = r.v.get(T); if (v == null) continue; const d = km(lat, lon, r.lat, r.lon);
    if (d <= radiusKm) near.push(v); if (!nearest || d < nearest.d) nearest = { d, v }; }
  return { n: near.length, median: near.length ? r1(median(near)) : null, nearestKm: nearest ? r1(nearest.d) : null, nearestV: nearest ? nearest.v : null };
}

/** rows of one hour: every excluded id gets its row, with an empty value when the source had none */
export function exclRows(T, excluded, meta, values, refSeries) {
  return Object.entries(excluded).map(([id, reason]) => { const m = meta[id] || {}, a = refAt(m.lat, m.lon, refSeries, T), v = values.get(id);
    return [new Date(T).toISOString().slice(0, 13) + ':00Z', id, clean(m.name), m.lat ?? '', m.lon ?? '', v ?? '', a.n, a.median ?? '', a.nearestKm ?? '', a.nearestV ?? '', clean(reason)]; });
}

export function parseExcl(text) {
  const lines = String(text || '').trim().split('\n'); if (lines.length < 2) return [];
  const h = lines[0].split(','), ix = k => h.indexOf(k), num = s => s === '' || s == null ? null : +s;
  return lines.slice(1).map(l => { const c = l.split(',');
    return { t: Date.parse(c[ix('time_utc')]), id: c[ix('station_id')], name: c[ix('name')], v: num(c[ix('value')]), n: +c[ix('n_ref')] || 0, ref: num(c[ix('ref_median')]) }; })
    .filter(r => Number.isFinite(r.t));
}

/** report of the last `days` whole Thai days ending endDay (YYYY-MM-DD) for each id in ids */
export function summarize(rows, ids, endDay, P = EXCL) {
  const end = Date.parse(endDay + 'T00:00:00Z') - 7 * HOUR + 24 * HOUR, start = end - P.days * 24 * HOUR, out = [];
  for (const id of ids) {
    const seen = new Map();   // one row per hour (a repeated row counts once)
    for (const r of rows) if (r.id === id && r.t > start && r.t <= end) seen.set(r.t, r);
    const R = [...seen.values()], withV = R.filter(r => r.v != null), pairs = withV.filter(r => r.n > 0 && r.ref != null);
    const byDay = new Map(); for (const r of R) { const d = thaiDay(r.t - HOUR); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(r); }   // hour end t: the hour belongs to the Thai day of t − 1 h
    const days = [...byDay.keys()].sort().map(d => { const p = byDay.get(d).filter(r => r.v != null && r.n > 0 && r.ref != null);
      const ratio = median(p.filter(r => r.ref >= P.minRef).map(r => r.v / r.ref)), diff = median(p.map(r => r.v - r.ref));
      const ok = p.length >= P.minPairsDay && ratio != null && ratio >= P.ratio[0] && ratio <= P.ratio[1] && Math.abs(diff) <= P.maxDiff;
      return { day: d, pairs: p.length, ratio: ratio == null ? null : +ratio.toFixed(2), diff: diff == null ? null : r1(diff), ok }; });
    const frac = R.length ? withV.length / R.length : 0;
    const ratio = median(pairs.filter(r => r.ref >= P.minRef).map(r => r.v / r.ref)), diff = median(pairs.map(r => r.v - r.ref));
    const agrees = days.length === P.days && frac >= P.minValFrac && days.every(d => d.ok);
    const verdict = !R.length ? 'no rows yet' : !withV.length ? 'no values' : !pairs.length ? `no reference monitor within ${P.radiusKm} km` :
      agrees ? 'agrees with neighbours' : days.length < P.days ? `${days.length} of ${P.days} days logged` : 'does not agree';
    out.push({ id, name: R.find(r => r.name)?.name || '', hours: R.length, withValue: withV.length, pairs: pairs.length, frac: +frac.toFixed(2),
      ratio: ratio == null ? null : +ratio.toFixed(2), diff: diff == null ? null : r1(diff), daysOk: days.filter(d => d.ok).length, nDays: days.length, agrees, verdict, days });
  }
  return out;
}

export const fmtSummary = (res, P = EXCL) => `excluded sensors, last ${P.days} days (report only; putting one back is the owner's call): ` + (res.map(s =>
  `${s.id}${s.name ? ` ${s.name}` : ''}: ${s.withValue}/${s.hours} h with a value, median ratio to the reference median ${s.ratio ?? '–'}, median diff ${s.diff ?? '–'} µg/m³, ` +
  `${s.daysOk}/${s.nDays} days within ${P.ratio[0]}–${P.ratio[1]} and ±${P.maxDiff} -> ${s.verdict}`).join('; ') || 'none');
