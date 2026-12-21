// Fit of ENS.blend (scripts/ensemble.mjs): the multi-model PM2.5 ensemble (TEST, developer page), stacked in log space,
//   ln(E+1) = b + Σ wᵢ ln(memberᵢ+1),   members CAMS (published, after its climatology blend), SILAM, GEOS-FP (published)
// by lead band (ENS.blend) and member set (CAMS+SILAM, CAMS+GEOS-FP, CAMS+SILAM+GEOS-FP), least squares on the hourly reference
// monitors against the measured hourly values (without the instrument spikes the pipeline drops), high = above 37.5 µg/m³.
// Leave-one-day-out (valid date, Bangkok): each day is forecast with the weights fitted on the other days. A band and set keeps its
// weights only when the pooled left-out forecast has a lower RMSE AND catches at least as many high hours AND has no larger
// false-alarm share than CAMS published on the same rows, with at least ENS.minDays days, ENS.minRows rows and ENS.minHigh high
// hours; otherwise it is left out and the band stays CAMS only. Paste the printed weights into ENS.blend unchanged.
// Rows: the ensfc-*.csv logs that scripts/ensemble.mjs writes. Until they cover enough days, --from-logs rebuilds the same rows
// from the chains' own logs: fcst-*.csv for leads below 24 h (correctedPub, else correctedML / correctedA / corrected: what was
// published) and climfc-*.csv for 24–96 h (the forecast before the climatology blend, blended here with each model's current
// CFG.climBlend, read from scripts/update.mjs, so CAMS is what is published today), matched by issue hour, valid hour and station.
// CAMS at 25–83 h is the series as published since 19 Dec 2026 (owner): after the long-lead correction ll of scripts/longlead.mjs,
// P = (1 − pubW(L))·F + pubW(L)·LL, with LL from the llfc log of the same issue, valid hour and station (`ll`, else `ll0`). The llfc
// log holds only the leads ll was trained for (36/48/60/72 h, pubW = 1 there), so CAMS climfc rows at other leads inside 25–83 h
// (none today: climfc is logged at 24, 36, …, 96 h) and rows without an llfc value are left out: CAMS there would not be the member
// the ensemble now uses. As for CFG.climBlend, ll is applied wherever its llfc row exists (the member as published today), also on
// issues before ll was first published (17 Dec 2026) or on days its check failed. The ensfc logs without the `cams_ll` column (CAMS
// before ll) are skipped by rowsFromEnsfc, so their rows come from this rebuild.
// Chance above 37.5 µg/m³ (ENS.exceed, owner 8 Dec 2026): logistic regression of (measured > 37.5) on ln(member+1) of the set and
// ln(clim+1) (station climatology, data/static/pm-clim.json, for the valid month and hour), per band and set, CAMS alone included;
// leave-one-day-out. A band and set keeps coefficients only with ENS.minDays days, ENS.minRows rows and ENS.minHigh high hours,
// a left-out Brier score below the base rate's and every probability bin reliable (ENS.relTol); otherwise no probability there.
// Run: node scripts/fit_ensemble.mjs [historyDir] [--from-logs]     (historyDir: data/history, with silam/ and geos/ inside)
import fs from 'node:fs/promises';
import path from 'node:path';
import { ENS, MEMBERS, loadObs, logFiles, parseCSV, rowsFromEnsfc, lodoStack, lodoExceed, setKey } from './ensemble.mjs';
import { setClimatology, climFeatures } from './ml2.mjs';
import { climW, blendLn } from './climblend.mjs';
import { pubW } from './longlead.mjs';
import { skipLine } from './skiplist.mjs';

const H = 3600e3, BKK = 7 * H, ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const SETS = [['cams', 'silam'], ['cams', 'geos'], ['cams', 'silam', 'geos']];
export const EXSETS = [['cams'], ...SETS];   // the chance above 37.5 may use CAMS alone (with the climatology)
const SUB = { cams: '', silam: 'silam', geos: 'geos' };

/** CFG.climBlend of scripts/update.mjs (the source text: update.mjs runs the pipeline when imported) -> {cams: [[lead, w], …], …} */
export function climTables(src) {
  const i = src.indexOf('climBlend: {'), j = src.indexOf('climLogLeads', i); if (i < 0 || j < 0) return {};
  const body = src.slice(i, j).replace(/\/\/[^\n]*/g, ''), out = {};
  for (const m of body.matchAll(/(\w+): (\[\[[^\n]*?\]\])/g)) out[m[1]] = JSON.parse(m[2]);
  return out;
}
const pubOfFcst = r => [r.correctedPub, r.correctedML, r.correctedA, r.corrected].find(v => v !== undefined && v !== '');

/** CAMS as published at lead L from F (after the climatology blend) and LL (ll, else ll0, of the llfc log; null = none):
 *  -> the value, or null where ll applies (pubW > 0) but there is no LL */
export function camsPub(F, L, LL) { const w = pubW(L); if (!(w > 0)) return F; if (LL == null || !Number.isFinite(LL)) return null;
  return Math.max(0, Math.round(((1 - w) * F + w * LL) * 10) / 10); }
/** the llfc log: Map "issued|valid|station" -> ll (ll0 where ll is empty) */
export async function loadLL(hist) { const out = new Map();
  for (const f of await logFiles(hist, /^llfc-\d{8}T\d{2}\.csv$/)) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) {
    const v = r.ll !== '' && r.ll != null ? +r.ll : r.ll0 !== '' && r.ll0 != null ? +r.ll0 : NaN; if (isFinite(v)) out.set(`${r.issued_utc}|${r.valid_utc}|${r.station_id}`, v); }
  return out; }
/** the members' published values rebuilt from the chains' logs: Map "issued|valid|station" -> {L, cams, silam, geos} */
export async function rebuild(hist, tabs, maxLead = ENS.maxLead) {
  const rows = new Map(), put = (k, L, m, v) => { let o = rows.get(k); if (!o) rows.set(k, o = { L }); o[m] = v; }, ll = await loadLL(hist);
  for (const m of MEMBERS) { const dir = path.join(hist, SUB[m]), tab = tabs[m] || [];
    for (const f of await logFiles(dir, /^fcst-\d{8}T\d{2}\.csv$/)) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) {
      const L = +r.lead_h; if (!(L < 24) || r.monitor !== '1' || r.obs_basis !== 'h') continue; const v = pubOfFcst(r); if (v === undefined || !isFinite(+v)) continue;
      put(`${r.issued_utc}|${r.valid_utc}|${r.station_id}`, L, m, +v); }
    for (const f of await logFiles(dir, /^climfc-\d{8}T\d{2}\.csv$/)) for (const r of parseCSV(await fs.readFile(f, 'utf8'))) {
      const L = +r.lead_h, F = +r.forecast, C = +r.clim_mean; if (!(L >= 24 && L <= maxLead) || r.forecast === '' || !isFinite(F)) continue;
      const w = climW(tab, L), k = `${r.issued_utc}|${r.valid_utc}|${r.station_id}`;
      let v = w > 0 && r.clim_mean !== '' && isFinite(C) ? Math.max(0, Math.round(blendLn(F, Math.log(C + 1), w) * 10) / 10) : F;
      if (m === 'cams') { v = camsPub(v, L, ll.get(k) ?? null); if (v == null) continue; }   // ll: CAMS only (it corrects the CAMS series)
      put(k, L, m, v); } }
  return rows;
}

/** fit rows [{cams, …, O, L, day}] -> per band, per member set: the leave-one-day-out result; and the ENS.blend to paste */
export function fitAll(rows, blend = ENS.blend, f = ENS) {
  const res = [], out = [], exRes = [], exOut = [];
  for (const b of blend) { const inBand = rows.filter(r => r.L >= b.from && r.L <= b.to), sets = {};
    for (const ms of SETS) { const rs = inBand.filter(r => ms.every(m => r[m] != null && isFinite(r[m]))), cv = lodoStack(rs, ms, f);
      res.push({ band: b, set: setKey(ms), n: rs.length, ...cv }); if (cv.pass) sets[setKey(ms)] = cv.w; }
    out.push({ from: b.from, to: b.to, sets });
    const ex = {};
    for (const ms of EXSETS) { const rs = inBand.filter(r => ms.every(m => r[m] != null && isFinite(r[m]))), cv = lodoExceed(rs, ms, f);
      exRes.push({ band: b, set: setKey(ms), ...cv }); if (cv.pass) ex[setKey(ms)] = cv.w; }
    exOut.push({ from: b.from, to: b.to, sets: ex }); }
  return { res, blend: out, exRes, exceed: exOut };
}

async function main() {
  const args = process.argv.slice(2), hist = args.find(a => !a.startsWith('--')) || 'data/history', fromLogs = args.includes('--from-logs');
  const obs = await loadObs(hist), keyed = new Map(); console.log(skipLine(obs.skip));
  const nClim = setClimatology(JSON.parse(await fs.readFile(path.join(ROOT, 'data', 'static', 'pm-clim.json'), 'utf8').catch(() => 'null')));
  if (fromLogs) { const tabs = climTables(await fs.readFile(path.join(ROOT, 'scripts', 'update.mjs'), 'utf8'));
    console.log('climatology blend applied to the climfc forecasts (CFG.climBlend): ' + JSON.stringify(tabs));
    for (const [k, o] of await rebuild(hist, tabs)) { const [, valid, id] = k.split('|'), O = obs.get(`${id}|${valid.slice(0, 13)}`);
      if (O == null || o.cams == null) continue; keyed.set(k, { ...o, O, day: new Date(Date.parse(valid) + BKK).toISOString().slice(0, 10), lc: climFeatures(id, Date.parse(valid))[0] }); } }
  const recs = []; for (const f of await logFiles(hist, /^ensfc-\d{8}T\d{2}\.csv$/)) recs.push(...parseCSV(await fs.readFile(f, 'utf8')));
  let nE = 0; for (const r of recs) { const o = rowsFromEnsfc([r], obs)[0]; if (o) { keyed.set(`${r.issued_utc}|${r.valid_utc}|${r.station_id}`, o); nE++; } }   // the log, where it exists, over the rebuilt rows
  const rows = [...keyed.values()].filter(r => r.L >= 1 && r.L <= ENS.maxLead);
  if (!rows.length) return console.log(`no rows with measurements in ${hist}${fromLogs ? '' : ' (no ensfc logs yet: add --from-logs)'}`);
  const days = [...new Set(rows.map(r => r.day))].sort();
  console.log(`${rows.length} station-hours with CAMS and a measurement (${nE} from ensfc logs, the rest rebuilt), ${days[0]} – ${days.at(-1)}; high = above ${ENS.thr} µg/m³; leave-one-day-out`);
  const pc = x => (x * 100).toFixed(1) + '%', { res, blend, exRes, exceed } = fitAll(rows);
  for (const r of res) { const tag = `lead ${r.band.from}–${r.band.to} h, ${r.set}`;
    if (!r.n) { console.log(`${tag}: no rows`); continue; }
    console.log(`${tag}: n=${r.n}, ${r.days} days, high=${r.base.high}; CAMS published: RMSE ${r.base.rmse.toFixed(2)}, caught ${r.base.hit}, FA ${pc(r.base.fa)}` +
      (r.enough ? ` · stacked, left-out days: RMSE ${r.oos.rmse.toFixed(2)}, caught ${r.oos.hit}, FA ${pc(r.oos.fa)} · weights (all days) ${JSON.stringify(r.w)}: ${r.pass ? 'passed' : 'failed, CAMS only'}`
        : ` · too few (need ${ENS.minDays} days, ${ENS.minRows} rows, ${ENS.minHigh} high hours): CAMS only`)); }
  console.log('weights for ENS.blend: ' + JSON.stringify(blend));
  console.log(`\nchance above ${ENS.thr} µg/m³ (logistic on ln(member+1) and ln(clim+1); station climatology of ${nClim} monitors), leave-one-day-out:`);
  for (const r of exRes) { const tag = `lead ${r.band.from}–${r.band.to} h, ${r.set}`;
    if (!r.enough) { console.log(`${tag}: n=${r.n}, ${r.days} days, high=${r.high}: too few, no probability`); continue; }
    console.log(`${tag}: n=${r.n}, ${r.days} days, high=${r.high}; left-out Brier ${r.oos.brier} vs base rate ${r.oos.baseBrier}; reliability ` +
      r.oos.bins.filter(b => b.n).map(b => `${b.lo}–${b.hi}: ${(b.obs * 100).toFixed(0)}% at ${(b.p * 100).toFixed(0)}% (n ${b.n})${b.ok ? '' : ' NOT RELIABLE'}`).join(', ') +
      ` · coefficients (all days) ${JSON.stringify(r.w)}: ${r.pass ? 'kept' : 'not kept, no probability'}`); }
  console.log('coefficients for ENS.exceed: ' + JSON.stringify(exceed));
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exitCode = 1; });
