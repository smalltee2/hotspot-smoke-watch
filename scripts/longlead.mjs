// Long-lead PM2.5 correction, SHADOW TEST (owner, 1 Dec 2026): logged only, nothing published changes.
// Beyond 24 h the published station forecast has only the fading Kalman bias (48 h, 21 Nov – 1 Dec 2026 at the hourly reference
// monitors: bias −4.9 µg/m³, 41 of 1038 hours >= 37.5 caught). Idea taken from Aurora (Bodnar et al., Nature 641, 2025): a correction
// trained for the long leads themselves, on forecasts as they were issued, with a second model's forecast among its inputs.
// A leave-one-day-out trial on the fcst logs at 48 h gave RMSE 10.40 → 8.82, caught 41 → 78, false-alarm share 61 → 58 % (that
// trial trained on days before and after the test day, which a real run cannot do: hence this shadow).
// Each run that wrote a climfc-*.csv (every 3 h): gradient-boosted trees (scripts/mlcore.mjs) are trained on the climfc rows of
// the last LL.days days whose valid hour has been measured (past only), target the measured µg/m³, inputs ln(1+x) of the CAMS-chain
// forecast, raw CAMS, the SILAM-chain forecast, raw SILAM and the station climatology (mean, 90th percentile), the lead and the
// local hour of the valid time. Two models: with SILAM (ll) and without (ll0, the control that shows what SILAM adds). Both are
// applied to this run's rows at leads LL.leads and written to data/history/YYYY-MM/llfc-<stamp>.csv.
// 72 h is in the CAMS climfc log (and so here) only for the runs between a CAMS refresh of the same UTC day and midnight (now
// 09–21 UTC): CAMS is read every 12 h to the end of the third day after the request (Open-Meteo forecast_days=4), so the runs of
// 00, 03 and 06 UTC still hold the series read the evening before, which ends before +72 h.
// To be judged after 14 days (hourly reference monitors, by lead): ll is adopted only if it has a lower RMSE, catches at least as
// many hours above 37.5 and has no larger false-alarm share than the published forecast of the same rows (with the climatology blend,
// if that is in use by then). Otherwise this file and its workflow step are removed.
// Run: node scripts/longlead.mjs            (after silam_chain.mjs; never fails the job)
//      node scripts/longlead.mjs --replay [historyDir]   walk-forward scores on the logs (each day trained on the days before it)
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeEngine } from './mlcore.mjs';
import { dropSpikesHourKeys } from './obsqc.mjs';

export const LL = { leads: [36, 48, 60, 72], days: 30, minDays: 7, minRows: 3000, thr: 37.5,
  gbm: { nTrees: 200, depth: 4, lr: 0.06, minLeaf: 150, bins: 32, subsample: 0.8, lambda: 1, maxRows: 200000 } };
export const NAMES = ['lnF', 'lnRaw', 'lnFs', 'lnRawS', 'lnClim', 'lnP90', 'lead', 'sinH', 'cosH'], NAMES0 = NAMES.filter(n => !/S$|Fs$/.test(n));
const H = 3600e3, ln1 = v => (v == null || v === '' || !isFinite(+v) ? NaN : Math.log(Math.max(0, +v) + 1));
const parse = txt => { const L = txt.trim().split('\n'); if (L.length < 2) return []; const h = L[0].split(','); return L.slice(1).map(l => { const v = l.split(','), o = {}; h.forEach((k, i) => o[k] = v[i]); return o; }); };
const k13 = t => new Date(t).toISOString().slice(0, 13);

/** one climfc row of the CAMS chain (+ the SILAM row of the same issue, valid hour, station and lead, or null) -> inputs */
export function features(c, s) { const tv = Date.parse(c.valid_utc.replace('Z', ':00Z').replace(/:00:00:00Z$/, ':00:00Z')), hl = (new Date(tv).getUTCHours() + 7) % 24;
  return [ln1(c.forecast), ln1(c.raw), s ? ln1(s.forecast) : NaN, s ? ln1(s.raw) : NaN, ln1(c.clim_mean), ln1(c.clim_p90), +c.lead_h, Math.sin(hl * Math.PI / 12), Math.cos(hl * Math.PI / 12)]; }
const sub0 = x => NAMES.map((n, j) => NAMES0.includes(n) ? x[j] : null).filter(v => v !== null);

/** rows [{x, y, tValid}] -> { m, m0 } (null when too few rows or days); predict with predictLL */
export function trainLL(rows, cfg = LL) {
  const days = new Set(rows.map(r => Math.floor(r.tValid / 864e5))).size; if (rows.length < cfg.minRows || days < cfg.minDays) return null;
  const e = makeEngine(NAMES, 2), e0 = makeEngine(NAMES0, 2);
  const m = e.trainGBM(rows.filter(r => isFinite(r.x[2])), 'longlead', cfg.gbm), m0 = e0.trainGBM(rows.map(r => ({ ...r, x: sub0(r.x) })), 'longlead', cfg.gbm);
  return m0 ? { m, m0, e, e0, n: rows.length, days } : null;
}
export function predictLL(M, x) { const r1 = v => +Math.max(0, v).toFixed(1);
  return { ll: M.m && isFinite(x[2]) ? r1(M.e.predictExpert(M.m, { x })) : null, ll0: r1(M.e0.predictExpert(M.m0, { x: sub0(x) })) }; }

async function files(dir, re) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name))) if (re.test(f)) out.push(path.join(dir, e.name, f));
  return out.sort(); }
const tValid = r => Date.parse(r.valid_utc.length === 17 ? r.valid_utc.replace('Z', ':00Z') : r.valid_utc);

/** all climfc rows of the leads wanted, CAMS joined with SILAM, with the measured value where there is one */
export async function loadRows(hist) {
  const obs = new Map();
  for (const f of await files(hist, /^a4t-\d{8}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const v = +r.pm25; if (r.pm25 !== '' && isFinite(v)) obs.set(`${r.station_id}|${r.hour_end_utc.slice(0, 13)}`, v); }
  for (const f of await files(hist, /^obs-\d{8}T\d{2}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const v = +r.obs_pm25, t = Date.parse(r.time_utc);
    if (r.obs_pm25 === '' || !isFinite(v) || !isFinite(t)) continue; const k = `${r.station_id}|${k13(Math.round(t / H) * H)}`; if (!obs.has(k)) obs.set(k, v); }
  dropSpikesHourKeys(obs);
  const sil = new Map();
  for (const f of await files(path.join(hist, 'silam'), /^climfc-\d{8}T\d{2}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) sil.set(`${r.issued_utc}|${r.valid_utc}|${r.station_id}|${r.lead_h}`, r);
  const rows = [];
  for (const f of await files(hist, /^climfc-\d{8}T\d{2}\.csv$/)) for (const c of parse(await fs.readFile(f, 'utf8'))) {
    if (!LL.leads.includes(+c.lead_h) || !isFinite(+c.forecast)) continue; const tv = tValid(c), o = obs.get(`${c.station_id}|${k13(tv)}`);
    rows.push({ c, x: features(c, sil.get(`${c.issued_utc}|${c.valid_utc}|${c.station_id}|${c.lead_h}`) || null), y: o ?? null, tValid: tv, tIssued: tValid({ valid_utc: c.issued_utc }), lead: +c.lead_h }); }
  return rows;
}
const score = (P, O, thr = LL.thr) => { let se = 0, b = 0, hi = 0, fc = 0, hit = 0; for (let i = 0; i < O.length; i++) { se += (P[i] - O[i]) ** 2; b += P[i] - O[i]; const h = O[i] > thr, f = P[i] > thr; hi += h; fc += f; hit += h && f; }
  const n = Math.max(1, O.length); return `RMSE ${Math.sqrt(se / n).toFixed(2)}, bias ${(b / n >= 0 ? '+' : '') + (b / n).toFixed(1)}, caught ${hit} of ${hi}, FA ${(100 * (fc - hit) / Math.max(1, fc)).toFixed(0)} %`; };

async function replay(hist) {
  const rows = (await loadRows(hist)).filter(r => r.y != null), days = [...new Set(rows.map(r => Math.floor(r.tIssued / 864e5)))].sort();
  const out = [];
  for (const d of days) { const tr = rows.filter(r => r.tValid < d * 864e5 && r.tValid > (d - LL.days) * 864e5), M = trainLL(tr); if (!M) continue;   // issued that day; trained on hours measured before it
    for (const r of rows.filter(r => Math.floor(r.tIssued / 864e5) === d)) out.push({ ...r, ...predictLL(M, r.x) }); }
  console.log(`walk-forward replay: ${out.length} rows, issue days ${new Set(out.map(r => Math.floor(r.tIssued / 864e5))).size} of ${days.length}`);
  for (const L of [...LL.leads, 0]) { const g = out.filter(r => (L ? r.lead === L : true) && r.ll != null); if (!g.length) continue; const O = g.map(r => r.y);
    console.log(`lead ${L || 'all'} h, n ${g.length}: published ${score(g.map(r => +r.c.forecast), O)} · with SILAM ${score(g.map(r => r.ll), O)} · without ${score(g.map(r => r.ll0), O)}`); }
}

async function main() {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), hist = path.join(ROOT, 'data', 'history');
  if (process.argv[2] === '--replay') return replay(process.argv[3] || hist);
  const now = Date.now(), iso = new Date(now).toISOString(), stamp = iso.slice(0, 13).replace(/[-:]/g, ''), hdir = path.join(hist, iso.slice(0, 7));
  const outF = path.join(hdir, `llfc-${stamp}.csv`), issued = iso.slice(0, 13) + ':00Z';
  if (!(await fs.access(path.join(hdir, `climfc-${stamp}.csv`)).then(() => true, () => false))) return console.log('long-lead shadow: no climfc log this hour, nothing to do');
  if (await fs.access(outF).then(() => true, () => false)) return console.log('long-lead shadow: already written this hour');
  const rows = await loadRows(hist), M = trainLL(rows.filter(r => r.y != null && r.tValid < now && r.tValid > now - LL.days * 864e5));
  if (!M) return console.log(`long-lead shadow: too few measured rows yet (${rows.filter(r => r.y != null).length}), nothing written`);
  const cur = rows.filter(r => r.c.issued_utc === issued), lines = ['issued_utc,valid_utc,station_id,lead_h,forecast,ll,ll0'];
  for (const r of cur) { const p = predictLL(M, r.x); lines.push([r.c.issued_utc, r.c.valid_utc, r.c.station_id, r.lead, r.c.forecast, p.ll ?? '', p.ll0].join(',')); }
  if (cur.length) await fs.writeFile(outF, lines.join('\n') + '\n');
  console.log(`long-lead shadow (logged only): trained on ${M.n} rows of ${M.days} days${M.m ? '' : ' (no SILAM model yet)'}; ${cur.length} rows at ${[...new Set(cur.map(r => r.lead))].sort((a, b) => a - b).join(', ') || '–'} h, ${cur.filter(r => isFinite(r.x[2])).length} with SILAM; ${Date.now() - now} ms`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.log(`long-lead shadow failed: ${e.message}`); });
