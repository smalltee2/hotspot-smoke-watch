// The skip list (owner, 21 Dec 2026): the measured station-hours that every PM2.5 gate, fit and score leaves out, in one place.
// Found by the daily check of 21 Dec 2026: Air4Thai a4t:47t, left out of the station list since 15 Dec (CFG.excludeStations in
// update.mjs: stuck near 182 µg/m³), still had 980 rows in the 14-day window of the v2 check, 65 of them "measured" above 150.
// Taking a sensor out of the station list stops new rows, but the rows logged while it was already wrong stayed in every
// window (up to 46 days) of the daily checks, the fits, the learning and the scores.
//
// What is skipped (only what the system itself already judged, nothing new is tested here):
//   1. the sensors left out by hand (scripts/skiplist.json: each id of CFG.excludeStations with the period its readings were
//      wrong, read from its own logs; a sensor that worked before its fault keeps its earlier rows);
//   2. the hours the run's own checks decided against, as the QC log (qc-YYYYMMDD.csv, written by the CAMS run) records them:
//        nspike dropped   the hour of a neighbour-spike decision, when a log still holds that value (an hour archived before
//                         the check existed; a value Air4Thai revised afterwards is another measurement and stays)
//        stuck            the zeros (<= STUCK.Z) of a sensor found stuck at zero, from STUCK_BACK_H hours before the decision
//                         (the hours update.mjs's obsH() then leaves out of its filters: state.obsHist holds 50 h) until the
//                         QC log says it cleared; they were logged before the check could know
//        stuck (flat N h) the repeated value of a sensor stuck at a value, over its N hours and until it cleared
//      The 300 µg/m³ spike rule is not in the QC log: the loaders apply it themselves (obsqc.mjs dropSpikes), as before.
//
// How: the loaders of the measurements (ml.mjs loadDataset, ml2.mjs loadObsHourly, ensemble.mjs and longlead.mjs loadObs,
// fit_clim_blend.mjs, accuracy.mjs, perf.mjs, verify.mjs) call applySkip on their Map of measured values right after the spike
// check; a forecast row without a measured value is not a pair, so the gates (pmHighCheck, pmNowCheck, diurnalCheck, llCheck,
// ensCheck), the fits (climatology blend, ensemble, long-lead, diurnal shape), the learning (v1, v2, the season store) and the
// scores (accuracy, performance page, verification, warnings) all leave the same station-hours out, for CAMS, SILAM and GEOS-FP
// alike (the measurements are the same for the three). Not filtered: exclsensors.mjs (its job is to watch these sensors), the
// live intake (the station list already has them out) and the rain / weather logs (wxqc.mjs has its own list).
// Backtest 21 Dec 2026 (logs 16 Nov - 21 Dec, with and without): no gate or fit changed its verdict or its weights.
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { STUCK } from './obsqc.mjs';

const HOUR = 3600e3;
export const STUCK_BACK_H = 50;   // hours of state.obsHist that obsH() in update.mjs filters once a sensor is found stuck
const ms = s => s == null ? null : Date.parse(String(s).replace(/T(\d{2})Z$/, 'T$1:00Z'));
/** periods of scripts/skiplist.json as { id: [[fromMs, toMs], …] } (from −Infinity / to Infinity where null) */
export function parseList(doc) { const out = {};
  for (const [id, ps] of Object.entries(doc?.stations || {})) out[id] = ps.map(p => { const a = ms(p.from), b = ms(p.to);
    if ((p.from != null && !Number.isFinite(a)) || (p.to != null && !Number.isFinite(b))) throw new Error(`skiplist.json: bad time for ${id}`);
    return [a ?? -Infinity, b ?? Infinity]; });
  return out; }
export const SKIP_DOC = JSON.parse(readFileSync(new URL('./skiplist.json', import.meta.url), 'utf8'));
export const SKIP = parseList(SKIP_DOC);
/** is the hour ending at t (ms) of station id on the list? */
export const skipStation = (id, t, list = SKIP) => { const ps = list[id]; if (!ps) return false; for (const [a, b] of ps) if (t >= a && t < b) return true; return false; };

const parseCSV = txt => { const [head, ...lines] = txt.trim().split('\n'); if (!head) return []; const h = head.split(',');
  return lines.map(l => { const v = l.split(','), o = {}; h.forEach((k, i) => o[k] = v[i]); return o; }); };
async function qcFiles(dir) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name)).catch(() => [])) if (/^qc-\d{8}\.csv$/.test(f)) out.push(path.join(dir, e.name, f));
  return out.sort(); }
/** QC log rows (any order) -> { spikes: Map "id|hourMs" -> value, stuck: [{ id, from, to, flat: value | null }] } */
export function qcFromRows(rows) {
  const spikes = new Map(), stuck = [], open = new Map();
  for (const r of [...rows].sort((a, b) => String(a.issued_utc).localeCompare(String(b.issued_utc)))) {
    const t = ms(r.hour_utc), v = +r.value, id = String(r.station_id);
    if (r.rule === 'nspike') { if (r.decision === 'dropped' && Number.isFinite(t) && r.value !== '' && Number.isFinite(v)) spikes.set(`${id}|${t}`, v); continue; }
    if (r.rule !== 'stuck') continue;
    if (r.decision === 'cleared') { const o = open.get(id); if (o) { o.to = Number.isFinite(t) ? t : Date.parse(r.issued_utc); open.delete(id); } continue; }
    if (!Number.isFinite(t) || open.has(id)) continue;
    const fl = /flat (\d+) h/.exec(r.decision), o = { id, from: t - (fl ? +fl[1] - 1 : STUCK_BACK_H) * HOUR, to: Infinity, flat: fl ? v : null };
    stuck.push(o); open.set(id, o);
  }
  return { spikes, stuck };
}
/** The QC decisions of the logs under histDir. They are written by the CAMS run only (the other models' runs see the same
 *  measurements), so a folder without qc files (data/silam-run/history, data/history/silam) falls back to the CAMS logs:
 *  the folder above it, then data/history of the repository. */
export async function loadQc(histDir) {
  const tried = new Set();
  for (const d of [histDir, path.dirname(path.resolve(histDir)), new URL('../data/history', import.meta.url).pathname]) { const p = path.resolve(d); if (tried.has(p)) continue; tried.add(p);
    const files = await qcFiles(p); if (!files.length) continue;
    const rows = []; for (const f of files) rows.push(...parseCSV(await fs.readFile(f, 'utf8').catch(() => '')));
    return { ...qcFromRows(rows), files: files.length }; }
  return { spikes: new Map(), stuck: [], files: 0 };
}
/** does the QC log say this measured value was not to be used? */
export function skipQc(qc, id, t, v) {
  if (!qc) return false;
  const s = qc.spikes.get(`${id}|${t}`); if (s != null && Math.abs(s - v) <= 0.5) return true;
  for (const o of qc.stuck) if (o.id === id && t >= o.from && t <= o.to && (o.flat == null ? v <= STUCK.Z : v === o.flat)) return true;
  return false;
}
/** Removes the skipped station-hours from a Map of measured values, in place. Keys "id|hourEndMs" or "id|YYYY-MM-DDTHH" (UTC).
 *  Returns { n, list, qc, byId } (hours removed: all, by the list, by the QC log; per station). */
export function dropSkipped(obs, qc = null, list = SKIP) {
  const st = { n: 0, list: 0, qc: 0, byId: {} }, stuckIds = qc ? new Set(qc.stuck.map(o => o.id)) : null;
  if (!Object.keys(list).length && !(qc && (qc.spikes.size || qc.stuck.length))) return st;
  for (const [k, v] of obs) { const i = k.lastIndexOf('|'), id = k.slice(0, i), ts = k.slice(i + 1);
    const inList = list[id] != null; if (!inList && !(qc && (stuckIds.has(id) || qc.spikes.size))) continue;
    const t = /^\d+$/.test(ts) ? +ts : Date.parse(ts + ':00:00Z'); if (!Number.isFinite(t)) continue;
    const a = inList && skipStation(id, t, list), b = !a && skipQc(qc, id, t, v); if (!a && !b) continue;
    obs.delete(k); st.n++; if (a) st.list++; else st.qc++; st.byId[id] = (st.byId[id] || 0) + 1; }
  return st;
}
/** the loaders' one call: the list and the QC log of histDir applied to obs; the counts are also left on obs.skip */
export async function applySkip(obs, histDir) {
  let qc = null; try { qc = await loadQc(histDir); } catch { qc = null; }   // a damaged QC log must not cost a run its checks: the list still applies
  const st = dropSkipped(obs, qc); st.qcFiles = qc?.files || 0; obs.skip = st; return st;
}
/** one log line for the counts */
export const skipLine = st => !st ? 'skip list: not applied' : `skip list: ${st.n} measured station-hours left out (${st.list} of sensors left out by hand, ${st.qc} by the QC log, ${st.qcFiles} qc files)` +
  (st.n ? `: ${Object.entries(st.byId).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id, n]) => `${id} ${n}`).join(', ')}${Object.keys(st.byId).length > 12 ? ', …' : ''}` : '');
