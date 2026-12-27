// 10-m wind correction learned from the SYNOP anemometers, SILENT test (owner, 27 Dec 2026): logged only. Nothing is published and
// no forecast, page or other correction reads it.
// Why: the wind correction on the page (weather ML, ws_ml) learns from Air4Thai sensors a few metres up in towns. Against the 10-m
// anemometers of the weather stations (SYNOP) ECMWF is still about 0.6 m/s too strong after it (242 stations, 11-26 Dec 2026).
// Method: the weather-ML experts on the same inputs (scripts/mlcore.mjs, wsFeatures in scripts/mlwx.mjs), target = SYNOP wind - model
// wind (anem = 1 only), trained at each issue on reports that had been made at least 1 h before it (past only), the last SW.days days:
//   day    mean residual by lead class x 6-h block, last 3 days      week   ridge regression, last 7 days
//   month  gradient-boosted trees, all days of the window (from SW.minGbm days on, because the log began on 11 Dec 2026)
// and their plain mean, `mix`. No weights are fitted here, so there is nothing to tune while the test runs.
// Two values for every station of the SYNOP wind log (synwx-*.csv IFS, synwxai-*.csv AIFS; issued 00/06/12/18 UTC, leads 3-48 h):
//   *_map  the way the page would use it: the corrections of the OTHER stations (5 fixed folds; the station's own fold is in neither
//          the training nor the kriging) kriged to the station as the page's fields are (scripts/rk.mjs). This is the one to judge.
//   mix_st the correction at a station that is in the training
//   a4     the correction now live (ws_ml - ws_ecmwf of the wxf log of the same hour) kriged to the station; leads 3, 6, 12, 24, 48
// Written: data/history/<YYYY-MM>/synwc-<stamp>.csv (IFS) and synwcai-<stamp>.csv (AIFS), corrections in m/s to add to `ws` (then not
// below 0). Stations whose anemometer repeats one value over SW.stuckN or more reports are left out (48077 in Dec 2026).
// Backtest with past data only (--replay, issued 11-26 Dec 2026, the 8 days on which every expert exists, 29,743 rows; mix_map against
// a4): IFS RMSE 1.72 -> 1.48 m/s, bias +0.58 -> +0.15, calm hours caught 40 -> 67 % (ETS 0.156 -> 0.246) with false alarms 33 -> 35 %,
// winds >= 4 and >= 5 m/s no worse (ETS 0.141 -> 0.158, 0.123 -> 0.137, neither significant); AIFS RMSE 1.66 -> 1.39. Ridge alone
// catches fewer winds >= 4 m/s, so the mean is what is judged.
// Judged after about 2 weeks (`--score`): RMSE, bias, calm hours (< 1 m/s) and winds of 4 and 5 m/s or more (caught, false-alarm
// share, ETS), day-block bootstrap. Any use goes to the owner.
// Never fails the job. Run: node scripts/synopwind.mjs                       (after the CAMS step, which writes synwx-*)
//                           node scripts/synopwind.mjs --replay <outDir> [historyDir] [part/parts]   every issue of the logs, past data only
//                           node scripts/synopwind.mjs --score [dir with synwc-*] [historyDir]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEngine, CORECFG } from './mlcore.mjs';
import { WS_NAMES, wsFeatures } from './mlwx.mjs';
import { krige, fitVariogram, declusterWeights } from './rk.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), DATA = process.env.HSW_DATA || path.join(ROOT, 'data'), H = 3600e3;
export const SW = { days: 30, minGbm: 7, minRows: 2000, folds: 5, clip: 5, stuckN: 60, maxAgeH: 5, gbm: { ...CORECFG.gbm, maxRows: 40000 } };
export const HEAD = 'valid_utc,wmo,lead_h,ws,a4,day_map,week_map,month_map,mix_map,mix_st';
const E = makeEngine(WS_NAMES, SW.clip, { ...CORECFG, gbm: SW.gbm });
const num = v => v === '' || v == null || !isFinite(+v) ? NaN : +v, clip = v => Math.max(-SW.clip, Math.min(SW.clip, v)), hloc = t => new Date(t + 7 * H).getUTCHours();
const parse = txt => { const [h, ...l] = txt.trim().split('\n'), k = h.split(','); return l.map(x => { const v = x.split(','), o = {}; k.forEach((c, i) => o[c] = v[i]); return o; }); };
const stampMs = f => { const m = /-(\d{4})(\d\d)(\d\d)T(\d\d)\.csv$/.exec(f); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4]) : NaN; };
const stampOf = t => new Date(t).toISOString().slice(0, 13).replace(/-/g, '');
export const foldOf = id => [...String(id)].reduce((a, c) => a * 7 + +c, 0) % SW.folds;
async function files(dir, re) { const out = []; for (const d of (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))) if (d.isDirectory() && /^\d{4}-\d\d$/.test(d.name)) for (const f of await fs.readdir(path.join(dir, d.name))) if (re.test(f)) out.push(path.join(dir, d.name, f)); return out.sort((a, b) => path.basename(a) < path.basename(b) ? -1 : 1); }

/** SYNOP wind by "wmo|hour ms" from the anemometer reports, and each station's reports in time order */
export async function loadReports(hist, from = -Infinity) {
  const O = new Map(), by = new Map();
  for (const f of await files(hist, /^synop-\d{8}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) {
    const v = num(r.ws), t = Date.parse(r.time_utc); if (r.anem !== '1' || !(v >= 0 && v < 40) || !(t >= from)) continue;
    const k = r.wmo + '|' + t; if (!O.has(k)) (by.get(r.wmo) || by.set(r.wmo, []).get(r.wmo)).push([t, v]); O.set(k, v); }
  return { O, by };
}
/** stations whose anemometer has given one single value in all of its (at least stuckN) reports before tI */
export function stuck(by, tI) { const out = new Set(); for (const [id, a] of by) { let n = 0, v0 = null, same = true; for (const [t, v] of a) if (t < tI) { if (n++ === 0) v0 = v; else if (v !== v0) { same = false; break; } } if (same && n >= SW.stuckN) out.add(id); } return out; }
/** one row per station and lead of a wind log, with the features known at its issue */
export function rowsOf(csv, pos, O) {
  const out = [];
  for (const r of csv) { const tI = Date.parse(r.issued_utc), tV = Date.parse(r.valid_utc), s = pos.get(r.wmo), ws = num(r.ws_ecmwf); if (!s || !isFinite(ws) || !isFinite(tV)) continue;
    let oWS = NaN; for (let k = 1; k <= 3; k++) { const q = O.get(r.wmo + '|' + (tI - k * H)); if (q != null) { oWS = q; break; } }
    const y = O.get(r.wmo + '|' + tV);
    out.push({ id: r.wmo, tI, tValid: tV, lead: +r.lead_h, hloc: hloc(tV), ws, y: y == null ? NaN : y - ws, fold: foldOf(r.wmo), lat: s.lat, lon: s.lon,
      x: wsFeatures({ lead: +r.lead_h, tValid: tV, lat: s.lat, lon: s.lon, elev: s.alt, ws, ws100: r.ws100_ecmwf, t2: r.t2_ecmwf, oWS }) }); }
  return out;
}
/** station corrections -> other places, as krigeField does for the page's fields (fades to 0 far from the stations) */
export function krigeTo(obs, T) {
  if (obs.length < 5) return T.map(() => 0);
  const pts = obs.map(o => [o.lat, o.lon]), W = declusterWeights(pts, 0.25), sw = W.reduce((a, v) => a + v, 0), m = obs.reduce((a, o, i) => a + W[i] * o.y, 0) / sw;
  const res = obs.map(o => o.y - m), v = fitVariogram(pts, res, { w: W }), mk = Math.min(400, Math.max(150, 3 * v.a));
  return T.map(t => { const k = krige(pts, res, v, t.lat, t.lon, { K: 16, maxKm: mk }); if (!isFinite(k.dmin)) return 0; const f = k.dmin <= mk / 2 ? 1 : k.dmin >= mk ? 0 : 1 - (k.dmin - mk / 2) / (mk / 2); return f * (m + k.est); });
}
/** the experts trained on the past of tI (rows: past rows with y) */
export function train(rows, tI) {
  const win = d => rows.filter(r => r.tValid >= tI - d * 864e5), days = rows.length ? (tI - rows.reduce((a, r) => Math.min(a, r.tValid), Infinity)) / 864e5 : 0;
  return { day: E.trainDay(win(3)), week: E.trainRidge(win(7)), month: days >= SW.minGbm ? E.trainGBM(rows) : null };
}
/** corrections of one issue: { day_map, week_map, month_map, mix_map, mix_st } arrays along `now` */
export function correct(past, now, tI) {
  const K = ['day', 'week', 'month'], n = now.length, out = { mix_st: new Array(n) }; for (const k of [...K, 'mix']) out[k + '_map'] = new Array(n);
  const pred = (M, r) => { const p = {}; let s = 0, c = 0; for (const k of K) if (M[k]) { const q = clip(E.predictExpert(M[k], r)); p[k] = q; s += q; c++; } p.mix = c ? s / c : 0; return p; };
  const all = train(past, tI); now.forEach((r, i) => out.mix_st[i] = pred(all, r).mix);
  for (let f = 0; f < SW.folds; f++) {
    const M = train(past.filter(r => r.fold !== f), tI), P = now.map(r => r.fold === f ? null : pred(M, r));
    for (const L of new Set(now.map(r => r.lead))) { const T = [], O = []; now.forEach((r, i) => { if (r.lead === L) (r.fold === f ? T : O).push(i); }); if (!T.length) continue;
      for (const k of [...K, 'mix']) { const v = M[k] || k === 'mix' ? krigeTo(O.map(i => ({ lat: now[i].lat, lon: now[i].lon, y: P[i][k] })), T.map(i => now[i])) : T.map(() => NaN); T.forEach((i, j) => out[k + '_map'][i] = v[j]); } }
  }
  return out;
}
async function positions() { const d = JSON.parse(await fs.readFile(path.join(ROOT, 'data', 'static', 'synop-stations.json'), 'utf8')); return new Map(d.stations.map(s => [s[0], { cc: s[2], lat: s[3], lon: s[4], alt: s[5] }])); }
/** positions of the Air4Thai stations: the page data, else the rain log (replay) */
async function a4tPositions(hist) {
  const m = new Map(), d = JSON.parse(await fs.readFile(path.join(DATA, 'latest.json'), 'utf8').catch(() => '{}')); for (const s of [...(d.stations || []), ...(d.obsWx || [])]) if (String(s.id).startsWith('a4t:')) m.set(s.id, s);
  const ro = (await files(hist, /^rainobs-\d{8}\.csv$/)).slice(-3); for (const f of ro) for (const r of parse(await fs.readFile(f, 'utf8'))) if (r.kind === 'a4t' && !m.has(r.id ?? r.station_id)) m.set(r.id ?? r.station_id, { lat: +r.lat, lon: +r.lon });
  return m;
}
export async function issue(hist, src, tI, C) {   // src: '' (IFS) or 'ai' (AIFS ENS); C: { pos, rep, a4, rows (all rows of the log so far) }
  const bad = stuck(C.rep.by, tI), use = C.rows.filter(r => !bad.has(r.id)), now = use.filter(r => r.tI === tI);
  const past = use.filter(r => isFinite(r.y) && r.tValid <= tI - H && r.tValid >= tI - SW.days * 864e5 && r.tI < tI); if (past.length < SW.minRows || !now.length) return { n: 0, past: past.length };
  const c = correct(past, now, tI), a4 = new Array(now.length).fill(NaN);
  const wxf = path.join(hist, new Date(tI).toISOString().slice(0, 7), `wxf${src}-${stampOf(tI)}.csv`), by = {};
  for (const r of parse(await fs.readFile(wxf, 'utf8').catch(() => 'x\n')).filter(r => r.ws_ml)) { const s = C.a4.get(r.station_id); if (s && isFinite(num(r.ws_ecmwf))) (by[r.lead_h] ||= []).push({ lat: s.lat, lon: s.lon, y: r.ws_ml - r.ws_ecmwf }); }
  for (const L in by) { const ix = now.map((r, i) => i).filter(i => now[i].lead === +L), v = krigeTo(by[L], ix.map(i => now[i])); ix.forEach((i, j) => a4[i] = v[j]); }
  const f = v => isFinite(v) ? v.toFixed(2) : '', iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z';
  return { n: now.length, past: past.length, stuck: bad.size, csv: HEAD + '\n' + now.map((r, i) => [iso(r.tValid), r.id, r.lead, r.ws, f(a4[i]), f(c.day_map[i]), f(c.week_map[i]), f(c.month_map[i]), f(c.mix_map[i]), f(c.mix_st[i])].join()).join('\n') + '\n' };
}
async function load(hist, src, from = -Infinity) {
  const pos = await positions(), rep = await loadReports(hist, from - 864e5), rows = [];
  for (const f of await files(hist, new RegExp(`^synwx${src}-\\d{8}T\\d\\d\\.csv$`))) if (stampMs(f) >= from) for (const r of rowsOf(parse(await fs.readFile(f, 'utf8')), pos, rep.O)) rows.push(r);
  return { pos, rep, rows, a4: await a4tPositions(hist) };
}
async function live() {
  const hist = path.join(DATA, 'history');
  for (const src of ['', 'ai']) try {
    const f = (await files(hist, new RegExp(`^synwx${src}-\\d{8}T\\d\\d\\.csv$`))).pop(), name = src ? 'AIFS' : 'IFS'; if (!f) { console.log(`SYNOP wind correction (${name}, silent test): no wind log yet`); continue; }
    const tI = stampMs(f), out = path.join(path.dirname(f), `synwc${src}-${stampOf(tI)}.csv`);
    if (await fs.access(out).then(() => true, () => false)) { console.log(`SYNOP wind correction (${name}, silent test): ${path.basename(out)} already logged`); continue; }
    if (Date.now() - tI > SW.maxAgeH * H) { console.log(`SYNOP wind correction (${name}, silent test): newest wind log ${path.basename(f)} is too old`); continue; }
    const t0 = Date.now(), r = await issue(hist, src, tI, await load(hist, src, tI - (SW.days + 3) * 864e5)); if (r.n) await fs.writeFile(out, r.csv);
    console.log(`SYNOP wind correction (${name}, silent test): ${r.n} rows logged for ${stampOf(tI)}, trained on ${r.past} past rows, ${r.stuck ?? 0} stuck stations left out, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  } catch (e) { console.log(`::warning title=SYNOP wind correction::${src || 'ifs'}: ${e.message}`); }
}
async function replay(out, hist, part = '0/1') {
  const [p, q] = part.split('/').map(Number);
  for (const src of ['', 'ai']) { const C = await load(hist, src), I = [...new Set(C.rows.map(r => r.tI))].sort((a, b) => a - b);
    for (const [i, tI] of I.entries()) { if (i % q !== p) continue; const r = await issue(hist, src, tI, C); if (!r.n) continue; const d = path.join(out, new Date(tI).toISOString().slice(0, 7)); await fs.mkdir(d, { recursive: true }); await fs.writeFile(path.join(d, `synwc${src}-${stampOf(tI)}.csv`), r.csv); } }
}
/** scores of winds o (measured) and f (forecast): RMSE, bias and the events < 1, >= 4, >= 5 m/s as sums that add over days */
const TH = [[1, -1], [4, 1], [5, 1]];
const sums = (R, f) => { const s = [0, 0, 0, ...TH.flatMap(() => [0, 0, 0])]; for (const r of R) { const v = Math.max(0, r.ws + (f ? r[f] : 0)), e = v - r.o; s[0]++; s[1] += e * e; s[2] += e; TH.forEach(([t, g], k) => { const a = g < 0 ? r.o < t : r.o >= t, b = g < 0 ? v < t : v >= t; s[3 + 3 * k] += a; s[4 + 3 * k] += b; s[5 + 3 * k] += a && b; }); } return s; };
const stat = s => { const o = { n: s[0], rmse: Math.sqrt(s[1] / s[0]), bias: s[2] / s[0] }; TH.forEach(([t, g], k) => { const [a, b, h] = s.slice(3 + 3 * k, 6 + 3 * k), c = a * b / s[0]; o[(g < 0 ? 'lt' : 'ge') + t] = { hit: h / a, fa: 1 - h / b, ets: (h - c) / (a + b - h - c) }; }); return o; };
async function score(dir, hist) {
  const { O } = await loadReports(hist), M = [null, 'a4', 'day_map', 'week_map', 'month_map', 'mix_map', 'mix_st'];
  for (const src of ['', 'ai']) { const R = [];
    for (const f of await files(dir, new RegExp(`^synwc${src}-\\d{8}T\\d\\d\\.csv$`))) for (const r of parse(await fs.readFile(f, 'utf8'))) { const tV = Date.parse(r.valid_utc), o = O.get(r.wmo + '|' + tV); if (o == null) continue; const q = { o, ws: +r.ws, d: Math.floor((tV + 7 * H) / 864e5) }; for (const m of M) if (m) q[m] = num(r[m]); if (M.every(m => !m || isFinite(q[m]))) R.push(q); }
    if (!R.length) { console.log(`${src || 'ifs'}: no measured rows`); continue; }
    const D = [...new Set(R.map(r => r.d))]; console.log(`\n${src ? 'AIFS' : 'IFS'}: ${R.length} rows with every method, ${D.length} days`);
    const day = Object.fromEntries(M.map(m => [m, D.map(d => sums(R.filter(r => r.d === d), m))])), add = (m, ix) => ix.reduce((a, i) => a.map((v, j) => v + day[m][i][j]), new Array(12).fill(0));
    const ev = e => `${(100 * e.hit).toFixed(0)}/${(100 * e.fa).toFixed(0)}/${e.ets.toFixed(3)}`;
    for (const m of M) { const s = stat(add(m, D.map((_, i) => i))); console.log(`  ${(m || 'model').padEnd(10)} RMSE ${s.rmse.toFixed(2)} bias ${s.bias.toFixed(2)} | caught %/false %/ETS: <1 ${ev(s.lt1)}  >=4 ${ev(s.ge4)}  >=5 ${ev(s.ge5)}`); }
    let sd = 7; const rnd = () => (sd = sd * 16807 % 2147483647) / 2147483647;
    for (const m of ['week_map', 'month_map', 'mix_map']) { const B = []; for (let b = 0; b < 1000; b++) { const ix = D.map(() => Math.floor(rnd() * D.length)), x = stat(add(m, ix)), y = stat(add('a4', ix)); B.push([x.rmse - y.rmse, x.lt1.ets - y.lt1.ets, x.lt1.fa - y.lt1.fa, x.ge4.ets - y.ge4.ets, x.ge5.ets - y.ge5.ets]); }
      console.log(`  ${m} - a4, 95 % (whole days): ` + ['RMSE', 'ETS<1', 'false<1', 'ETS>=4', 'ETS>=5'].map((n, j) => { const v = B.map(b => b[j]).sort((p, q) => p - q); return `${n} ${v[25].toFixed(3)}..${v[974].toFixed(3)}`; }).join('  ')); }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [m, a, b, c] = process.argv.slice(2), hist = path.join(DATA, 'history');
  if (m === '--replay') await replay(a, b || hist, c); else if (m === '--score') await score(a || hist, b || hist); else await live().catch(e => console.log('::warning title=SYNOP wind correction::' + e.message));
}
