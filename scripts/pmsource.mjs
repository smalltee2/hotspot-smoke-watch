// PM2.5 that is not fire smoke, and how much of the PM2.5 is local: steps 5 and 6 of the source work (owner, 30-31 Dec 2026). A silent test: a
// log, and a report run by hand. Nothing of the forecast, the map or the page reads it.
//
// The log (in the CAMS run, once a day): data/history/src/pmsrc-YYYY-MM.csv, one row per hourly reference monitor and Thai day, with the 24
// hours ending 01:00 to 24:00 Thai time in one field each: measured PM2.5, modelled fire smoke (smo log, base run), 100 m wind (from where, in
// tens of degrees; speed) and mixing height (archived winds, smw). Its name holds no day, so the 35-day clean-up of the history branch
// leaves it: the winter before the burning season is needed as the baseline in April. About 1 MB a month. May go after the test is judged.
//
//   node scripts/pmsource.mjs data/history [2027-01] [station id]      the report (default: all months, all stations)
//
// Step 5, not fire smoke = measured - modelled smoke. The smoke is a model result and may be several times too low (small and hidden fires, no
//   secondary particles), and all of that error ends up in the difference; so it is given with the smoke times 1/3, 1 and 3 (about the prior
//   range of smokebayes.mjs) and with the spread of the runs. Two warnings: days below zero (too much smoke), and a difference that still
//   rises with the smoke at the same ventilation (too little).
// Step 6, local or carried in: (a) the increment of a station over its surroundings (Lenschow et al. 2001, Atmos. Environ.): the regional
//   background is a low quantile of the other monitors 15-150 km away on the same day. It assumes the surroundings have no share of the
//   city's dust and the city sees the same background; with dust of the city in the background the local part comes out too low, and in a
//   basin the background of the plain is not that of the valley. The range is over DEFS.
//   A low quantile is below most stations by construction, so a mean local part above zero says nothing by itself: what the numbers carry is
//   the difference between stations (25 Nov - 30 Dec 2026, 86 stations: the two halves of the period agree, r 0.8; highest at Samut Sakhon,
//   Samut Prakan, Nan; about zero in Lampang and Chiang Rai). Don't quote the regional share as a finding. (b) CBPF (Uria-Tellechea and Carslaw 2014):
//   how often PM2.5 is high by wind direction and speed; high = above the station's 75th percentile of the same part of the day and the same
//   month, so that the daily cycle and the season do not pass for a direction. High in calm air points to local build-up, high in a faster
//   wind from one side to transport. A frequency, not a share, and no country.
import fs from 'node:fs'; import path from 'node:path';
import { joinWinds, SMO_HEADER, CTRY } from './smokeorigin.mjs';
import { unpackMet, sampleMet } from './met.mjs';
import { loadObsHourly } from './ml2.mjs';
import { applySkip, skipLine } from './skiplist.mjs';

const HOUR = 3600e3, DAY = 24 * HOUR, TH = 7 * HOUR, MPD = 111.32;
export const PMS_HEADER = 'day_th,station_id,pm25,smoke,wind_from_10deg,wind_01ms,blh_10m,smoke24,smoke24_lo,smoke24_hi,foreign_pct,lookback_h';
export const DEFS = [0.1, 0.25, 0.5].flatMap(q => [100, 150, 200].map(r => ({ q, r }))), MAIN = { q: 0.25, r: 150 }, INNER_KM = 15, MIN_BACK = 72, MIN_BG = 4;
export const SPEEDS = [1.5, 3.5], SECT = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const ymd = t => new Date(t).toISOString().slice(0, 10), nd = s => s.replace(/-/g, '');
const r1 = v => Math.round(v * 10) / 10, ex = f => fs.existsSync(f);
export const logFile = (hist, day) => path.join(hist, 'src', `pmsrc-${day.slice(0, 7)}.csv`);

/** rows of one Thai day. smoLines: that day's smo log; obs: Map "id|hourEndMs"; M: joined winds; stations: { id: {lat, lon} } */
export function dayRows(day, smoLines, obs, M, stations) {
  const end = Date.parse(day + 'T00:00:00Z') + DAY - TH, by = new Map(), H = SMO_HEADER.split(','), iB = H.indexOf('lookback_h');
  for (const l of smoLines) { const v = l.split(','); if (!v[2]) continue; const o = by.get(v[1]) || by.set(v[1], { h: new Map(), v: [] }).get(v[1]);
    if (v[2] === 'h') o.h.set(Date.parse(v[0]), +v[3]); else { o.v.push(+v[3]); if (v[2] === '24h_base') { o.s = +v[3]; o.f = +v[3] > 0 ? Math.round(100 * (1 - +v[4 + CTRY.indexOf('THA')] / +v[3])) : ''; o.b = +v[iB]; } } }
  const out = []; for (const [id, o] of by) { const s = stations[id]; if (!s || o.s == null) continue; const pm = [], sm = [], wd = [], ws = [], bl = []; let n = 0;
    for (let t = end - 23 * HOUR; t <= end; t += HOUR) { const p = obs.get(`${id}|${t}`); if (p != null) n++; pm.push(p == null ? '' : r1(p)); sm.push(o.h.has(t) ? r1(o.h.get(t)) : '');
      const w = M.sample(s.lat, s.lon, t - HOUR / 2); wd.push(Math.round((Math.atan2(-w.u, -w.v) * 180 / Math.PI + 360) % 360 / 10) % 36); ws.push(Math.round(Math.hypot(w.u, w.v) * 10)); bl.push(Math.round(w.blh / 10)); }
    if (n) out.push([day, id, pm.join(' '), sm.join(' '), wd.join(' '), ws.join(' '), bl.join(' '), o.s, Math.min(...o.v), Math.max(...o.v), o.f, o.b]); }
  return out; }

/** writes every day that has its smo log and both UTC days of winds and is not in the month's file yet. { added: [days], newest } */
export async function updateLog(hist, stations) {
  const months = fs.readdirSync(hist).filter(d => /^\d{4}-\d{2}$/.test(d)).sort(), days = months.flatMap(m => fs.readdirSync(path.join(hist, m)).map(f => /^smo-(\d{4})(\d\d)(\d\d)\.csv$/.exec(f)).filter(Boolean).map(m => `${m[1]}-${m[2]}-${m[3]}`)).sort();
  const have = new Set(), wf = d => path.join(hist, d.slice(0, 7), `smw-${nd(d)}.json`), before = d => ymd(Date.parse(d) - DAY);
  for (const m of new Set(days.map(d => d.slice(0, 7)))) { const f = logFile(hist, m); if (ex(f)) for (const l of fs.readFileSync(f, 'utf8').split('\n')) have.add(l.slice(0, 10)); }
  const todo = days.filter(d => !have.has(d) && ex(wf(d)) && ex(wf(before(d)))), added = []; if (!todo.length) return { added, newest: [...have].filter(d => /^\d{4}-/.test(d)).sort().at(-1) || null };
  const obs = await loadObsHourly(hist, Date.parse(todo[0]) - DAY), W = new Map(), day = d => { if (!W.has(d)) W.set(d, unpackMet(JSON.parse(fs.readFileSync(wf(d), 'utf8')))); return W.get(d); };
  for (const d of todo) { const M = joinWinds([day(before(d)), day(d)], ['u', 'v', 'blh', 'cls']); M.sample = (la, lo, t) => sampleMet(M, la, lo, t); W.delete(before(d));
    const rows = dayRows(d, fs.readFileSync(path.join(hist, d.slice(0, 7), `smo-${nd(d)}.csv`), 'utf8').trim().split('\n').slice(1), obs, M, stations); if (!rows.length) continue;
    const f = logFile(hist, d); fs.mkdirSync(path.dirname(f), { recursive: true }); if (!ex(f)) fs.writeFileSync(f, PMS_HEADER + '\n'); fs.appendFileSync(f, rows.map(r => r.join(',')).join('\n') + '\n'); added.push(d); have.add(d); }
  return { added, newest: [...have].filter(d => /^\d{4}-/.test(d)).sort().at(-1) || null }; }

// ---------------------------------------------------------------- the report
const mean = a => a.reduce((x, y) => x + y, 0) / a.length, qt = (a, q) => { const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, k = Math.floor(i); return s[k] + (i - k) * ((s[k + 1] ?? s[k]) - s[k]); }, med = a => a.length ? qt(a, 0.5) : NaN;
const km = (a, b) => Math.hypot((a.lat - b.lat) * MPD, (a.lon - b.lon) * MPD * Math.cos((a.lat + b.lat) * Math.PI / 360));
const nums = s => s.split(' ').map(v => v === '' ? null : +v);
/** log lines -> station-days { d, day, id, lat, lon, pm: [24], sm, wd, ws, bl, PM, S, lo, hi, vent } with at least 18 measured hours; obs-like Map for the skip list */
export async function parseLog(lines, stations, hist = null) { const R = []; let st = null;
  for (const l of lines) { const v = l.split(','), s = stations[v[1]]; if (v.length < 12 || v[0] === 'day_th' || !s) continue; R.push({ day: v[0], end: Date.parse(v[0] + 'T00:00:00Z') + DAY - TH, id: v[1], lat: s.lat, lon: s.lon, pm: nums(v[2]), sm: nums(v[3]), wd: nums(v[4]), ws: nums(v[5]).map(x => x / 10), bl: nums(v[6]).map(x => x * 10), S: +v[7], lo: +v[8], hi: +v[9], foreign: v[10] === '' ? null : +v[10], back: +v[11] }); }
  const obs = new Map(); for (const r of R) r.pm.forEach((p, i) => { if (p != null) obs.set(`${r.id}|${r.end - (23 - i) * HOUR}`, p); });
  if (hist) { await applySkip(obs, hist); st = obs.skip; }   // hours found faulty after they were logged
  for (const r of R) { r.pm = r.pm.map((p, i) => obs.get(`${r.id}|${r.end - (23 - i) * HOUR}`) ?? null); const a = r.pm.filter(p => p != null); r.n = a.length; r.PM = a.length ? mean(a) : NaN; r.vent = mean(r.ws.map((w, i) => Math.max(0.5, w) * Math.max(50, r.bl[i]))); }
  return { rows: R.filter(r => r.n >= 18), skip: st }; }

/** slope of y on x and a control z, within stations (each station's mean removed) */
export function partial(rows, y, x, z) { const g = new Map(); for (const r of rows) (g.get(r.id) || g.set(r.id, []).get(r.id)).push([y(r), x(r), z(r)]); let xx = 0, xz = 0, zz = 0, xy = 0, zy = 0;
  for (const a of g.values()) { const m = [0, 1, 2].map(i => mean(a.map(v => v[i]))); for (const v of a) { const Y = v[0] - m[0], X = v[1] - m[1], Z = v[2] - m[2]; xx += X * X; xz += X * Z; zz += Z * Z; xy += X * Y; zy += Z * Y; } }
  const D = xx * zz - xz * xz; return D > 1e-9 * xx * zz ? { x: (xy * zz - zy * xz) / D, z: (zy * xx - xy * xz) / D } : { x: NaN, z: NaN }; }
/** the same without a control */
export function slope(rows, y, x) { const g = new Map(); for (const r of rows) (g.get(r.id) || g.set(r.id, []).get(r.id)).push([y(r), x(r)]); let a = 0, b = 0; for (const v of g.values()) { const my = mean(v.map(q => q[0])), mx = mean(v.map(q => q[1])); for (const [Y, X] of v) { a += (X - mx) * (Y - my); b += (X - mx) ** 2; } } return a / b; }
/** step 5 for a set of station-days */
export function notSmoke(rows, k = 1) { const d = rows.map(r => r.PM - k * r.S); return { n: rows.length, pm: mean(rows.map(r => r.PM)), smoke: k * mean(rows.map(r => r.S)), rest: mean(d), pct: 100 * k * mean(rows.map(r => r.S)) / mean(rows.map(r => r.PM)), below0: 100 * d.filter(v => v < 0).length / d.length }; }
/** step 6a: adds to each station-day its background and local part for one definition; val: what is split (default the measured PM2.5) */
export function increment(rows, { q, r } = MAIN, val = o => o.PM) { const D = new Map(); for (const o of rows) (D.get(o.day) || D.set(o.day, []).get(o.day)).push(o); const out = [];
  for (const a of D.values()) for (const o of a) { const b = a.filter(p => p !== o && Math.abs(p.lat - o.lat) * MPD <= r).filter(p => { const x = km(o, p); return x >= INNER_KM && x <= r; }).map(val); if (b.length < MIN_BG) continue; const bg = qt(b, q); out.push({ o, bg, local: val(o) - bg, n: b.length }); }
  return out; }
/** step 6b for one station: cells [speed class][sector] { n, days, p, lo, hi } and calm; 90 % range from whole days drawn again */
export function cbpf(rows, { boot = 300, seed = 7 } = {}) { const H = []; for (const r of rows) r.pm.forEach((p, i) => { if (p != null && r.wd[i] != null) H.push({ day: r.day, k: r.day.slice(0, 7) + '|' + (i >> 2), p, c: r.ws[i] < SPEEDS[0] ? 'calm' : (r.ws[i] < SPEEDS[1] ? 'slow ' : 'fast ') + SECT[Math.round(r.wd[i] / 4.5) % 8] }); });
  const g = new Map(); for (const h of H) (g.get(h.k) || g.set(h.k, []).get(h.k)).push(h.p); const crit = new Map([...g].map(([k, a]) => [k, qt(a, 0.75)])), days = [...new Set(H.map(h => h.day))], C = new Map();
  for (const h of H) { const o = C.get(h.c) || C.set(h.c, new Map()).get(h.c), q = o.get(h.day) || o.set(h.day, [0, 0]).get(h.day); q[0]++; if (h.p > crit.get(h.k)) q[1]++; }
  let s = seed; const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647, draws = Array.from({ length: boot }, () => days.map(() => days[Math.floor(rnd() * days.length)]));
  return [...C].map(([c, o]) => { let n = 0, m = 0; for (const [a, b] of o.values()) { n += a; m += b; } const P = draws.map(d => { let x = 0, y = 0; for (const k of d) { const v = o.get(k); if (v) { x += v[0]; y += v[1]; } } return x ? y / x : null; }).filter(v => v != null); return { c, n, days: o.size, p: m / n, lo: qt(P, 0.05), hi: qt(P, 0.95) }; }).sort((a, b) => b.p - a.p); }
export const MIN_CBPF = { days: 20, cellH: 20, cellDays: 5 };

export const REGIONS = [['upper North', 97.3, 17, 101.5, 20.6], ['Northeast', 101.5, 14, 105.7, 18.5], ['Central and Bangkok', 98.5, 13, 101.5, 17], ['all', 90, 0, 115, 30]];
async function main() { const hist = path.resolve(process.argv[2] || 'data/history'), month = /^\d{4}-\d{2}$/.test(process.argv[3] || '') ? process.argv[3] : null, only = month ? process.argv[4] : process.argv[3], dir = path.join(hist, 'src');
  const st = JSON.parse(fs.readFileSync(path.join(hist, 'stations.json'), 'utf8')).stations, files = ex(dir) ? fs.readdirSync(dir).filter(f => /^pmsrc-\d{4}-\d{2}\.csv$/.test(f) && (!month || f.includes(month))).sort() : [];
  const { rows, skip } = await parseLog(files.flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n')), st, hist), f1 = v => Number.isFinite(v) ? v.toFixed(1) : '–', f2 = v => Number.isFinite(v) ? v.toFixed(2) : '–';
  const nd = new Set(rows.map(r => r.day)).size; console.log(`${files.join(', ') || 'no log yet'}: ${rows.length} station-days on ${nd} days; ${skipLine(skip)}`); if (!rows.length) return;
  console.log('\nSTEP 5. not fire smoke = measured - modelled smoke (an estimate; smoke times 1/3, 1, 3)');
  for (const [n, a, b, c, d] of REGIONS) { const R = rows.filter(r => r.back >= MIN_BACK && r.lon >= a && r.lat >= b && r.lon < c && r.lat < d); if (!R.length) { if (n === 'all') console.log(`  no day with at least ${MIN_BACK} h of look-back yet`); continue; } const [x, y, z] = [1 / 3, 1, 3].map(k => notSmoke(R, k)), p = nd >= 10 ? partial(R, r => r.PM, r => r.S, r => Math.log(r.vent)) : null;
    console.log(`  ${n}: measured ${f1(y.pm)}, fire smoke ${f1(y.smoke)} (${f1(x.smoke)}–${f1(z.smoke)}), the rest ${f1(y.rest)} (${f1(z.rest)}–${f1(x.rest)}) µg/m³; fire smoke ${f1(y.pct)} % (${f1(x.pct)}–${f1(z.pct)}) of the PM2.5; days below zero ${f1(y.below0)} %; n ${y.n}`);
    if (p && y.smoke >= 1) console.log(`     PM2.5 rises by ${f2(p.x)} µg/m³ for each µg/m³ of modelled smoke at the same ventilation (1 = the smoke is of the right size; more: too low)`); }
  console.log('\nSTEP 6a. local part = station - background (a low quantile of the monitors 15 km and more away). The share hangs on the definition: compare stations, not the share');
  const inc = DEFS.map(d => increment(rows, d)), mn = increment(rows);
  for (const [n, a, b, c, d] of REGIONS) { const inR = i => i.o.lon >= a && i.o.lat >= b && i.o.lon < c && i.o.lat < d, m = mn.filter(inR); if (!m.length) continue; const pc = I => { const q = I.filter(inR); return q.length ? 100 * mean(q.map(i => i.local)) / mean(q.map(i => i.o.PM)) : NaN; }, all = inc.map(pc).filter(Number.isFinite);
    console.log(`  ${n}: background ${f1(mean(m.map(i => i.bg)))}, local ${f1(mean(m.map(i => i.local)))} µg/m³ = ${f1(pc(mn))} % (${f1(Math.min(...all))}–${f1(Math.max(...all))} over ${DEFS.length} definitions); n ${m.length}`); }
  if (nd >= 10) { const L = mn.map(i => ({ id: i.o.id, l: i.local, b: i.bg, v: Math.log(i.o.vent) })), sl = k => slope(L, r => r[k], r => r.v); console.log(`  check: with twice the ventilation the local part changes by ${f1(sl('l') * Math.LN2)} and the background by ${f1(sl('b') * Math.LN2)} µg/m³ (a local part must fall)`); }
  const byS = new Map(); for (const i of mn) (byS.get(i.o.id) || byS.set(i.o.id, []).get(i.o.id)).push(i); const S = [...byS].filter(([, a]) => a.length >= Math.min(10, nd)).map(([id, a]) => ({ id, name: st[id].name, l: mean(a.map(i => i.local)), pm: mean(a.map(i => i.o.PM)) })).sort((a, b) => b.l - a.l);
  const sh = s => `${s.name} (${s.id}) ${f1(s.l)} of ${f1(s.pm)}`; if (S.length) console.log(`  largest: ${S.slice(0, 6).map(sh).join('; ')}\n  smallest: ${S.slice(-4).map(sh).join('; ')}`);
  console.log('\nSTEP 6b. CBPF: how often PM2.5 is high (25 % by chance), by wind at 100 m'); if (nd < MIN_CBPF.days) { console.log(`  not computed: ${nd} days, at least ${MIN_CBPF.days} are needed`); return; }
  const near = [['Phayao', 19.17, 99.9], ['Chiang Rai', 19.9, 99.83], ['Chiang Mai', 18.79, 98.98], ['Nan', 18.78, 100.78]], g = new Map(); for (const r of rows) (g.get(r.id) || g.set(r.id, []).get(r.id)).push(r);
  const ids = only ? [[st[only]?.name || only, only]] : near.map(([n, la, lo]) => [n, [...g.keys()].filter(i => g.get(i).length >= MIN_CBPF.days).map(i => [km(st[i], { lat: la, lon: lo }), i]).sort((a, b) => a[0] - b[0])[0]]).filter(([, a]) => a && a[0] < 20).map(([n, a]) => [n, a[1]]);
  for (const [n, id] of ids) { if (!g.has(id)) { console.log(`  ${n}: not in the log`); continue; } const C = cbpf(g.get(id)).filter(c => c.n >= MIN_CBPF.cellH && c.days >= MIN_CBPF.cellDays); console.log(`  ${n} (${id}): ${C.map(c => `${c.c} ${Math.round(100 * c.p)} % (${Math.round(100 * c.lo)}–${Math.round(100 * c.hi)}; ${c.n} h)${c.lo > 0.25 ? ' HIGH' : ''}`).join(', ')}`); } }
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main().catch(e => { console.error(e); process.exitCode = 1; });
