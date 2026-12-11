// Extra low-cost PM2.5 sensors, silent test (owner, 12 Dec 2026).
// Outdoor sensors that are not in the station list: AirGradient sensors read from AirGradient's own map service (the ones not
// shared to OpenAQ, and those the 1-km Air4Thai copy rule leaves out) and Sensor.Community sensors (not in OpenAQ for this area).
// They are logged and quality-checked, and go into a log-only copy of the map correction (update.mjs, 'mapx' rows), so that a
// leave-one-out comparison at the reference monitors can show whether they help before any of them is used. Nothing here reaches
// the published map, the station list, the page or the checks of the existing sensors.
// Sources and terms:
// - AirGradient map service (map-data.airgradient.com/map/api/v1): its data-source catalogue marks AirGradient "allowApiAccess:
//   true"; each location carries its licence (CC BY-SA 4.0 for AirGradient sensors). Sources it marks false (DustBoy, AirBKK,
//   Clarity, ...) are not read. One area query an hour, then one request per extra location (about 20).
// - Sensor.Community (data.sensor.community, open data, Open Data Commons licence: attribution): one area query an hour.
export const EXTRA = { use: true, nearKm: 0.2, keepH: 50, maxV: 1000, agBase: 'https://map-data.airgradient.com/map/api/v1',
  scBase: 'https://data.sensor.community/airrohr/v1/filter' };

const km = (a, b, c, d) => 111.32 * Math.hypot((d - b) * Math.cos((a + c) / 2 * Math.PI / 180), c - a);
const HOUR = 3600e3;

// [{ id, src, name, lat, lon, v, t }] of the sensors reporting now; t = measurement time (ms)
export async function fetchExtra({ get, sleep, log, bbox, stations, now, cfg = EXTRA }) {
  const [w, s, e, n] = bbox, out = [];
  const isNew = (lat, lon) => !stations.some(st => km(lat, lon, st.lat, st.lon) < cfg.nearKm);
  // AirGradient: the area query gives the sensors, the location record the time and whether it is reporting
  try {
    const js = await (await get(`${cfg.agBase}/measurements/current/cluster?xmin=${w}&ymin=${s}&xmax=${e}&ymax=${n}&zoom=14&measure=pm25&excludeOutliers=true&dataSources=AirGradient`, {}, 2, 3000, 30e3)).json();
    const cand = (js.data || []).filter(r => r.type === 'sensor' && r.dataSource === 'AirGradient' && r.sensorType === 'Small Sensor' && isNew(r.latitude, r.longitude));
    let nOk = 0;
    for (const r of cand) {
      try {
        const L = (await (await get(`${cfg.agBase}/world/location/${r.locationId}`, {}, 1, 2000, 20e3)).json()).location;
        const t = Date.parse(L?.latestMeasuredAt || '');
        if (L && L.isReporting && L.pm25 != null && isFinite(t)) { out.push({ id: `ag:${r.locationId}`, src: 'AirGradient', name: L.locationName || r.locationName, lat: L.latitude, lon: L.longitude, v: +L.pm25, t }); nOk++; }
      } catch { /* one location: skip */ }
      await sleep(300);
    }
    log(`extra sensors (silent test), AirGradient: ${cand.length} not in the station list, ${nOk} reporting`);
  } catch (err) { log(`extra sensors (silent test), AirGradient unavailable: ${err.message}`); }
  // Sensor.Community: outdoor PM2.5 (P2), the mean of the readings of each location in the response
  try {
    const js = await (await get(`${cfg.scBase}/box=${n},${w},${s},${e}`, {}, 2, 3000, 30e3)).json();
    const by = new Map();
    for (const r of js || []) {
      const L = r.location || {}, p2 = (r.sensordatavalues || []).find(d => d.value_type === 'P2');
      if (!p2 || +L.indoor) continue;
      const lat = +L.latitude, lon = +L.longitude, v = +p2.value, t = Date.parse(String(r.timestamp).replace(' ', 'T') + 'Z');
      if (!isFinite(lat) || !isFinite(lon) || !isFinite(v) || !isFinite(t) || !isNew(lat, lon)) continue;
      const k = `sc:${L.id}`, o = by.get(k) || { id: k, src: 'Sensor.Community', name: `Sensor.Community ${L.id}`, lat, lon, vs: [], t: 0 };
      o.vs.push(v); o.t = Math.max(o.t, t); by.set(k, o);
    }
    for (const o of by.values()) out.push({ id: o.id, src: o.src, name: o.name, lat: o.lat, lon: o.lon, v: o.vs.reduce((a, x) => a + x, 0) / o.vs.length, t: o.t });
    log(`extra sensors (silent test), Sensor.Community: ${by.size} outdoor PM2.5 not in the station list`);
  } catch (err) { log(`extra sensors (silent test), Sensor.Community unavailable: ${err.message}`); }
  return out.filter(o => o.v >= 0 && o.v <= cfg.maxV && now - o.t <= 2 * HOUR && o.t <= now + 10 * 60e3);
}

// keep one value per hour (the latest reading of that hour) and the last keepH hours; ex = state.extra
export function updateExtra(ex, rows, now, cfg = EXTRA) {
  for (const r of rows) {
    const o = (ex[r.id] ||= { src: r.src, name: r.name, lat: r.lat, lon: r.lon, h: [] });
    Object.assign(o, { name: r.name, lat: r.lat, lon: r.lon });
    const hk = Math.round(r.t / HOUR) * HOUR, v = Math.round(r.v * 10) / 10, i = o.h.findIndex(([t]) => t === hk);
    if (i >= 0) o.h[i] = [hk, v]; else { o.h.push([hk, v]); o.h.sort((a, b) => a[0] - b[0]); }
  }
  for (const [id, o] of Object.entries(ex)) { o.h = o.h.filter(([t]) => t > now - cfg.keepH * HOUR); if (!o.h.length) delete ex[id]; }
  return ex;
}

// 24-h mean ending at the latest hour; valid with >= 18 of 24 hourly values and a value within maxAgeH (as obs24 in update.mjs)
export function extra24(o, now, maxAgeH) {
  if (!o?.h?.length) return null;
  const tEnd = o.h[o.h.length - 1][0], w = o.h.filter(([t]) => t > tEnd - 24 * HOUR);
  return { v: Math.round(w.reduce((a, [, v]) => a + v, 0) / w.length * 10) / 10, n: w.length, tEnd, valid: w.length >= 18 && now - tEnd <= maxAgeH * HOUR };
}
