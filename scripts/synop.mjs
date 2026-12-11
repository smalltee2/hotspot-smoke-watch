// Observed horizontal visibility and present weather (fog, mist, haze, smoke) at the WMO synoptic stations of the map
// (owner, 11 Dec 2026): the surface reports (SYNOP, FM 12) that the national weather services send every 3 hours (00, 03, ...
// UTC; the reports of the hours between carry no visibility), read from Ogimet's public copy of the WMO exchange, no key:
//   https://www.ogimet.com/cgi-bin/getsynop?block=48&begin=<YYYYMMDDHHmm>&end=<YYYYMMDDHHmm>
// one request an hour for block 48 (Myanmar, Thailand, Malaysia, Viet Nam, Laos, Cambodia), the last 9 hours. The positions come
// from data/static/synop-stations.json (the reports carry none). Written:
//   data/visibility.json   the newest report with a visibility of each station, at most 6 h old (published; the page shows the
//                          nearest station on the home view)
//   data/history/<YYYY-MM>/synop-<YYYYMMDD>.csv   every decoded report of the UTC day (visibility, weather code, temperature,
//                          dew point, wind), kept 35 days on the history branch: the observations for a later test of a
//                          visibility estimate and a fog forecast
// These are observations at a station: fog is local, so a value says little far from its station. Never fails the job; when the
// source does not answer, the copy already published is kept with its own time, so the health check sees its age.
// Run: node scripts/synop.mjs
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), DATA = process.env.HSW_DATA || path.join(ROOT, 'data');
const SRC = 'https://www.ogimet.com/cgi-bin/getsynop', SITE = 'https://sea-haf.pages.dev/data/visibility.json', H = 3600e3;
export const MAX_AGE_H = 6, WINDOW_H = 9;
const warn = m => { console.log('SYNOP: ' + m); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=SYNOP visibility::${m}`); };

/** WMO code table 4377 (VV) -> km; null for the unused figures 51-55 and for a missing value */
export function vvKm(vv) {
  if (!/^\d\d$/.test(vv)) return null; const v = +vv;
  if (v <= 50) return v / 10;                                   // 00: below 0.1 km
  if (v <= 55) return null;
  if (v <= 80) return v - 50;                                   // 56-80: 6-30 km
  if (v <= 88) return 30 + 5 * (v - 80);                        // 81-88: 35-70 km
  if (v === 89) return 75;                                      // above 70 km
  return [0.03, 0.05, 0.2, 0.5, 1, 2, 4, 10, 20, 50][v - 90];   // 90-99: the classes used at sea and by some stations
}

/** present weather -> 'fog' | 'mist' | 'haze' | 'smoke' | 'dust' | 'precip' | null; manned stations use code table 4677 (ww),
 *  automatic ones (ix 5-7) table 4680 (wawa) */
export function wxKind(ww, auto) {
  if (ww == null) return null;
  if (auto) return ww >= 30 && ww <= 35 ? 'fog' : ww === 10 ? 'mist' : ww === 4 || ww === 5 ? 'haze' : ww >= 40 ? 'precip' : null;
  return (ww >= 40 && ww <= 49) || ww === 11 || ww === 12 ? 'fog' : ww === 10 ? 'mist' : ww === 5 ? 'haze' : ww === 4 ? 'smoke'
    : ww >= 6 && ww <= 9 ? 'dust' : ww >= 50 ? 'precip' : null;
}

/** one line of the answer ("48310,2026,12,11,00,00,AAXX 11004 48310 31/02 90000 10187 20185 ... 74700 333 ...=") ->
 *  { id, t, vis, ww, kind, t2, td, ws, wd, anem } or null (NIL, no AAXX report, not on the hour); wd: direction the wind blows from
 *  (degrees, 0 = calm, null = variable or missing), anem: 1 measured by an anemometer (iw 1, 4), 0 estimated (iw 0, 3) */
export function parseLine(line) {
  const m = /^(\d{5}),(\d{4}),(\d\d),(\d\d),(\d\d),(\d\d),AAXX\s+(\d{4})([0-4/])\s+(\d{5})\s+(.*)$/.exec(line.trim()); if (!m) return null;
  const [, id, Y, Mo, D, Hh, Mi, , iw, id2, rest] = m; if (id2 !== id || Mi !== '00' || /\bNIL\b/.test(rest)) return null;
  const g = rest.replace(/=+\s*$/, '').trim().split(/\s+/); if (g.length < 2 || !/^[0-4/][1-7/][0-9/][0-9/]{2}$/.test(g[0]) || !/^[0-9/]{5}$/.test(g[1])) return null;
  const ix = g[0][1], auto = ix >= '5' && ix <= '7', kt = iw === '3' || iw === '4';
  let ws = /^\d\d$/.test(g[1].slice(3)) ? +g[1].slice(3) : null, i = 2;
  if (ws === 99 && /^00\d{3}$/.test(g[2] || '')) { ws = +g[2].slice(2); i = 3; }
  if (ws != null && kt) ws *= 0.5144;
  const dd = /^\d\d$/.test(g[1].slice(1, 3)) ? +g[1].slice(1, 3) : null, wd = dd == null || dd > 36 ? null : dd * 10;
  const o = { id, t: Date.UTC(+Y, +Mo - 1, +D, +Hh), vis: vvKm(g[0].slice(3)), ww: null, kind: null, t2: null, td: null, ws: ws == null ? null : +ws.toFixed(1),
    wd: ws === 0 ? 0 : wd, anem: iw === '1' || iw === '4' ? 1 : 0 };
  const temp = s => /^[01]\d{3}$/.test(s) ? (s[0] === '1' ? -1 : 1) * +s.slice(1) / 10 : null;
  for (let last = 0; i < g.length; i++) {                        // section 1: groups in rising order of their first figure, to "333"
    const x = g[i]; if (!/^[0-9/]{5}$/.test(x) || /^(222|333|444|555)/.test(x) && x.length === 3) break; if (/^(333|444|555)$/.test(x)) break;
    const d = +x[0]; if (!(d >= last)) break; last = d;
    if (d === 1) o.t2 = temp(x.slice(1)); else if (d === 2) o.td = temp(x.slice(1));
    else if (d === 7 && /^\d\d$/.test(x.slice(1, 3))) o.ww = +x.slice(1, 3);
  }
  o.kind = wxKind(o.ww, auto);
  return o;
}

const stamp = t => new Date(t).toISOString().slice(0, 16).replace(/[-:T]/g, '');
async function get(url, timeoutS = 60, tries = 2) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(timeoutS * 1e3), headers: { 'User-Agent': 'sea-haf-pipeline' } });
      const t = await r.text(); if (!r.ok) throw new Error(`HTTP ${r.status}`); if (!/^\d{5},\d{4},/m.test(t)) throw new Error('no reports in the answer: ' + t.replace(/\s+/g, ' ').slice(0, 120)); return t; }
    catch (e) { if (i >= tries - 1) throw e; await new Promise(r => setTimeout(r, 20e3)); }
  }
}

/** newest report with a visibility of each listed station, at most MAX_AGE_H old */
export function latest(reports, stations, now) {
  const best = new Map();
  for (const r of reports) { if (r.vis == null || r.t > now || now - r.t > MAX_AGE_H * H) continue; const b = best.get(r.id); if (!b || r.t > b.t) best.set(r.id, r); }
  const out = [];
  for (const [id, name, cc, lat, lon, alt, nameTH] of stations) { const r = best.get(id); if (r) out.push({ id, name, ...(nameTH ? { nameTH } : {}), cc, lat, lon, alt, t: r.t, vis: r.vis, ww: r.ww, kind: r.kind }); }
  return out;
}

const HEAD = 'time_utc,wmo,vis_km,ww,kind,t2,td,ws,wd,anem';   // wd, anem since 11 Dec 2026 (empty in older rows)
const row = r => [new Date(r.t).toISOString().slice(0, 13) + ':00Z', r.id, r.vis ?? '', r.ww ?? '', r.kind ?? '', r.t2 ?? '', r.td ?? '', r.ws ?? '', r.wd ?? '', r.anem ?? ''].join(',');
async function logHistory(reports) {
  const days = new Map(); for (const r of reports) { const d = new Date(r.t).toISOString().slice(0, 10); (days.get(d) || days.set(d, []).get(d)).push(r); }
  for (const [d, rs] of days) {
    const dir = path.join(DATA, 'history', d.slice(0, 7)), f = path.join(dir, `synop-${d.replace(/-/g, '')}.csv`), rows = new Map();
    try { for (const l of (await fs.readFile(f, 'utf8')).split('\n').slice(1)) { const p = l.split(','); if (p.length > 1) rows.set(p[0] + p[1], l); } } catch {}
    for (const r of rs) { const l = row(r); rows.set(l.split(',').slice(0, 2).join(''), l); }
    await fs.mkdir(dir, { recursive: true }); await fs.writeFile(f, HEAD + '\n' + [...rows.values()].sort().join('\n') + '\n');
  }
}

async function main() {
  const now = Date.now(), out = path.join(DATA, 'visibility.json');
  const { stations } = JSON.parse(await fs.readFile(path.join(DATA, 'static', 'synop-stations.json'), 'utf8')), known = new Set(stations.map(s => s[0]));
  try {
    const txt = await get(`${SRC}?block=48&begin=${stamp(now - WINDOW_H * H)}&end=${stamp(now)}`);
    const reports = txt.split('\n').map(parseLine).filter(r => r && known.has(r.id));
    const st = latest(reports, stations, now); if (!st.length) throw new Error(`no visibility in ${reports.length} reports`);
    await fs.writeFile(out, JSON.stringify({ generated: now, source: 'SYNOP surface reports of the national weather services (WMO exchange), read from Ogimet', maxAgeH: MAX_AGE_H, stations: st }));
    await logHistory(reports);
    const n = k => st.filter(s => s.kind === k).length;
    console.log(`SYNOP: ${reports.length} reports of ${new Set(reports.map(r => r.id)).size} stations; visibility at ${st.length} stations (newest ${new Date(Math.max(...st.map(s => s.t))).toISOString().slice(0, 13)}Z), below 1 km at ${st.filter(s => s.vis < 1).length}, fog ${n('fog')}, mist ${n('mist')}, haze or smoke ${n('haze') + n('smoke')}`);
  } catch (e) {
    warn(`not read (${e.message}); keeping the published copy`);
    try { const r = await fetch(SITE, { signal: AbortSignal.timeout(30e3) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); const j = await r.json();
      if (!j.generated || !Array.isArray(j.stations)) throw new Error('not a visibility file');
      await fs.writeFile(out, JSON.stringify(j)); const t = new Date(j.generated); await fs.utimes(out, t, t); } catch (e2) { warn(`no published copy either (${e2.message})`); }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) main().catch(e => warn(`failed: ${e.message}`));
