// Fit of CFG.climBlend (scripts/update.mjs): how much the long-lead PM2.5 forecast should be pulled toward the station
// climatology, by lead, for one model. Reads the climfc-*.csv logs (forecast F before the climatology blend and climatological mean C at the hourly
// reference monitors) and the measured hourly values (without the instrument spikes the pipeline drops), and for each lead tries w = 0, 0.05, …, 1 on
//   ln(B+1) = (1−w)·ln(F+1) + w·ln(C+1)
// A lead keeps w > 0 only when that w lowers the RMSE AND catches at least as many hours above 37.5 µg/m³ as w = 0 AND has no larger
// false-alarm share, on at least MINROWS rows with MINHIGH high hours; otherwise its weight stays 0.
// Leave-one-day-out check (owner, 29 Nov 2026: the choice above is made and scored on the same rows): each day (valid date,
// Bangkok) in turn is left out, w is fitted on the other days and applied to it; the pooled out-of-sample forecast must again
// have a lower RMSE, at least as many high hours caught and no larger false-alarm share than w = 0 on the same rows. A lead that
// fails it, or has fewer than FIT.minDays days, keeps 0. Paste the printed weights into CFG.climBlend unchanged.
// Exception (owner, 17 Dec 2026): while the long-lead correction ll is published (scripts/longlead.mjs), CFG.climBlend.cams stays zero
// at 24-84 h whatever the CAMS fit prints (both would correct the same bias; this fit runs on the forecast without ll).
// When to change CFG.climBlend (owner, 9 Dec 2026): the fit moves from day to day on a few weeks of logs, so a lead is given a weight
// above zero only when two refits at least 7 days apart both print a weight above zero for it (paste the newer one); a lead
// whose refit prints 0 goes back to 0 at once.
// Run: node scripts/fit_clim_blend.mjs [historyDir] [obsDir]
//   CAMS:  node scripts/fit_clim_blend.mjs data/history data/history
//   SILAM: node scripts/fit_clim_blend.mjs data/history/silam data/history
import fs from 'node:fs/promises';
import path from 'node:path';
import { dropSpikesHourKeys } from './obsqc.mjs';
import { applySkip, skipLine } from './skiplist.mjs';

export const FIT = { thr: 37.5, minRows: 2000, minHigh: 50, step: 0.05, minDays: 7 };
const H = 3600e3;
const parse = txt => { const L = txt.trim().split('\n'); if (L.length < 2) return []; const h = L[0].split(','); return L.slice(1).map(l => { const v = l.split(','), o = {}; h.forEach((k, i) => o[k] = v[i]); return o; }); };
export const blend = (F, C, w) => Math.exp((1 - w) * Math.log(F + 1) + w * Math.log(C + 1)) - 1;

/** pairs [[B, O], …] -> RMSE, high hours caught (B and O > thr), forecast high hours, measured high hours, false-alarm share */
export function scorePairs(pairs, f = FIT) { let se = 0, hit = 0, fc = 0, high = 0;
  for (const [B, O] of pairs) { se += (B - O) ** 2; const hi = O > f.thr; high += hi; if (B > f.thr) { fc++; hit += hi; } }
  return { rmse: Math.sqrt(se / Math.max(1, pairs.length)), hit, fc, high, fa: (fc - hit) / Math.max(1, fc) }; }
const wins = (s, base) => s.rmse < base.rmse && s.hit >= base.hit && s.fa <= base.fa;

/** rows [[F, C, O], …] of one lead -> scores of every w, and the chosen w (0 unless it wins on all three counts). */
export function fitLead(rows, f = FIT) {
  const score = w => ({ w, ...scorePairs(rows.map(([F, C, O]) => [blend(F, C, w), O]), f) });
  const all = []; for (let w = 0; w <= 1 + 1e-9; w += f.step) all.push(score(+w.toFixed(2)));
  const base = all[0], ok = rows.length >= f.minRows && base.high >= f.minHigh;
  let best = base; if (ok) for (const s of all) if (s.rmse < best.rmse && s.hit >= base.hit && s.fa <= base.fa) best = s;
  return { n: rows.length, decided: ok, base, best, w: best.w };
}

/** rows [[F, C, O, day], …] of one lead -> leave-one-day-out: each day scored with the w fitted on the other days (fitLead, same
 *  rules); pass when the pooled out-of-sample forecast beats w = 0 on all three counts. */
export function lodoLead(rows, f = FIT) {
  const days = [...new Set(rows.map(r => r[3]))].sort(), base = scorePairs(rows.map(([F, , O]) => [F, O]), f);
  if (days.length < f.minDays) return { days: days.length, base, oos: base, ws: [], pass: false, enough: false };
  const out = [], ws = [];
  for (const d of days) { const w = fitLead(rows.filter(r => r[3] !== d), f).w; ws.push(w);
    for (const [F, C, O, dd] of rows) if (dd === d) out.push([blend(F, C, w), O]); }
  const oos = scorePairs(out, f);
  return { days: days.length, base, oos, ws, pass: ws.some(w => w > 0) && wins(oos, base), enough: true };
}

async function files(dir, re) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name))) if (re.test(f)) out.push(path.join(dir, e.name, f));
  return out.sort(); }

async function main() {
  const hist = process.argv[2] || 'data/history', obsDir = process.argv[3] || 'data/history', obs = new Map();
  for (const f of await files(obsDir, /^a4t-\d{8}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const v = +r.pm25; if (r.pm25 !== '' && isFinite(v)) obs.set(`${r.station_id}|${r.hour_end_utc.slice(0, 13)}`, v); }
  for (const f of await files(obsDir, /^obs-\d{8}T\d{2}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const v = +r.obs_pm25, t = Date.parse(r.time_utc);
    if (r.obs_pm25 === '' || !isFinite(v) || !isFinite(t)) continue; const k = `${r.station_id}|${new Date(Math.round(t / H) * H).toISOString().slice(0, 13)}`; if (!obs.has(k)) obs.set(k, v); }
  dropSpikesHourKeys(obs);   // instrument spikes kept in the logs (scripts/obsqc.mjs), as accuracy.mjs, perf.mjs and verify.mjs do: a real run never sees them
  console.log(skipLine(await applySkip(obs, obsDir)));   // sensors judged faulty and the hours the run's checks decided against (scripts/skiplist.mjs, owner 21 Dec 2026)
  const byLead = new Map();
  for (const f of await files(hist, /^climfc-\d{8}T\d{2}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) {
    const O = obs.get(`${r.station_id}|${r.valid_utc.slice(0, 13)}`), F = +r.forecast, C = +r.clim_mean; if (O == null || !isFinite(F) || !isFinite(C)) continue;
    const L = +r.lead_h, day = new Date(Date.parse(r.valid_utc) + 7 * H).toISOString().slice(0, 10);   // valid date, Bangkok
    if (!byLead.has(L)) byLead.set(L, []); byLead.get(L).push([F, C, O, day]); }
  if (!byLead.size) return console.log(`no climfc rows with measurements in ${hist}`);
  const out = [];
  const pc = x => (x * 100).toFixed(0) + '%';
  for (const L of [...byLead.keys()].sort((a, b) => a - b)) { const rows = byLead.get(L), r = fitLead(rows), cv = r.w > 0 ? lodoLead(rows) : null, w = cv && !cv.pass ? 0 : r.w; out.push([L, w]);
    console.log(`lead ${L} h: n=${r.n}, high=${r.base.high}${r.decided ? '' : ' (too few rows: kept 0)'}; w=0: RMSE ${r.base.rmse.toFixed(2)}, caught ${r.base.hit}, FA ${pc(r.base.fa)} · in-sample w=${r.w}: RMSE ${r.best.rmse.toFixed(2)}, caught ${r.best.hit}, FA ${pc(r.best.fa)}`);
    if (cv) console.log(`  leave-one-day-out (${cv.days} days${cv.enough ? `, w by day ${Math.min(...cv.ws)}–${Math.max(...cv.ws)}` : ''}): RMSE ${cv.base.rmse.toFixed(2)} → ${cv.oos.rmse.toFixed(2)}, caught ${cv.base.hit} → ${cv.oos.hit}, FA ${pc(cv.base.fa)} → ${pc(cv.oos.fa)}: ${cv.pass ? 'passed' : cv.enough ? 'failed, kept 0' : `fewer than ${FIT.minDays} days, kept 0`}`); }
  console.log('weights for CFG.climBlend: ' + JSON.stringify(out));
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exitCode = 1; });
