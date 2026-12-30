// How much should the modelled fire smoke of each country be scaled to fit the measured PM2.5? A Bayesian inversion (owner, 30 Dec 2026),
// run by hand on the logs of scripts/smokeorigin.mjs. A test: nothing of the forecast, the map or the page reads it.
//
//   node scripts/smokebayes.mjs data/history [lon0,lat0,lon1,lat1]      (the shares are given for the box; default the upper North)
//
// Model, for the 24-h mean (Thai day) at reference monitor s, day d, in region r (a 3° box):
//   PM2.5 = m + a_s + b_rd + sum over countries c of  k_c * smoke_c(s, d)  + error
//   a_s   the station's own level, normal; b_rd the region's level of that day (weather, everything that is not the tagged smoke), normal
//         and correlated from day to day. Smoke that covers a whole region evenly looks like b_rd, so it teaches little: the answer then
//         stays near the prior with a wide range, as it should.
//   k_c   the factor of country c, > 0: ln k_c = g + h_c, g ~ N(0, 0.6²) common to all (emission factor, missed fires), h_c ~ N(0, 0.5²) its
//         own. The prior median is 1, the smoke model as it is; its 90 % range is 0.28 to 3.6 (fire inventories differ by such factors).
//   error heavy tails (Student-t, 4 degrees of freedom, by weights), and larger where the model puts more smoke (KAPPA: a plume in the
//         wrong place is wrong by a share of itself).
//   A wind error moves a whole plume, so stations are wrong together and count for fewer than they are: the likelihood is tempered (power eta
//         <= 1) by how much the misfit really varies between blocks of 3 days (the magnitude adjustment of composite likelihoods, after
//         Ribatet et al. 2012, taken for the country that needs most). Without it the 90 % range held the truth in about half the tests.
// The sizes of a, b and the error come from the data (largest marginal likelihood); the factors are sampled (Metropolis, fixed seed).
// Every variant of the smoke run (VARIANTS) is fitted by itself and the samples are pooled with equal weight, so the range holds the
// spread between the winds as well.
//
// What it cannot do: smoke the model puts at the wrong place pulls the factors down (errors in the input); countries whose smoke always
// comes together are not told apart (the correlation is printed); it scales the primary fire smoke only, so secondary particles that
// rise with the smoke are counted into k. It gives shares of the FIRE SMOKE, not of all PM2.5.
import fs from 'node:fs'; import path from 'node:path';
import { CTRY, VARIANTS } from './smokeorigin.mjs';

const HOUR = 3600e3, DAY = 24 * HOUR, TH = 7 * HOUR, nC = CTRY.length;
export const PRIOR = { common: 0.6, own: 0.5 }, KAPPA = 0.5, NU = 4, MIN = { back: 72, smoke: 5, rows: 200, days: 10 }, HIGH = 37.5;
export const NORTH = [97.3, 17, 101.5, 20.6];

// ---- small linear algebra (symmetric positive definite, row-major Float64Array)
function chol(A, n) { const L = Float64Array.from(A); let ld = 0;
  for (let j = 0; j < n; j++) { for (let i = j; i < n; i++) { let s = L[i * n + j]; for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
    if (i === j) { if (!(s > 0)) throw new Error('matrix is not positive definite'); L[j * n + j] = Math.sqrt(s); ld += Math.log(s); } else L[i * n + j] = s / L[j * n + j]; } }
  return { L, ld }; }
function solve(L, n, b) { const x = Float64Array.from(b);
  for (let i = 0; i < n; i++) { let s = x[i]; for (let k = 0; k < i; k++) s -= L[i * n + k] * x[k]; x[i] = s / L[i * n + i]; }
  for (let i = n - 1; i >= 0; i--) { let s = x[i]; for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]; x[i] = s / L[i * n + i]; }
  return x; }
export function rng(seed = 1) { let a = seed >>> 0; const u = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { u, n: () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u()) }; }

/** rows: [{ s: station id, r: region, d: day number, y: measured, x: [smoke by country] }] -> the levels as columns of one design */
function levels(rows) { const st = new Map(), rd = new Map();
  for (const o of rows) { if (!st.has(o.s)) st.set(o.s, st.size); if (!rd.has(o.r)) rd.set(o.r, new Set()); rd.get(o.r).add(o.d); }
  const at = new Map(), blocks = []; let q = 1 + st.size;
  for (const [r, D] of rd) { const days = [...D].sort((a, b) => a - b); blocks.push({ o: q, days }); days.forEach((d, i) => at.set(r + '|' + d, q + i)); q += days.length; }
  return { q, nS: st.size, blocks, col: rows.map(o => [0, 1 + st.get(o.s), at.get(o.r + '|' + o.d)]) }; }
/** Z' W Z + the prior precision of the levels, factored; la, lb: variances of a and b over the error's; rho: day-to-day correlation of b */
function levelSystem(Q, w, la, lb, rho) { const { q, nS, blocks, col } = Q, A = new Float64Array(q * q); let ldP = Math.log(1e4);
  col.forEach((c, i) => { for (const a of c) for (const b of c) A[a * q + b] += w[i]; });
  A[0] += 1e-4; for (let s = 1; s <= nS; s++) A[s * q + s] += 1 / la; ldP += nS * Math.log(la);
  for (const { o, days } of blocks) { A[o * q + o] += 1 / lb; ldP += Math.log(lb);   // AR(1) over the days there are: chain of conditionals
    for (let i = 1; i < days.length; i++) { const f = rho ** (days[i] - days[i - 1]), v = lb * (1 - f * f), a = o + i - 1, b = o + i; A[a * q + a] += f * f / v; A[b * q + b] += 1 / v; A[a * q + b] -= f / v; A[b * q + a] -= f / v; ldP += Math.log(v); } }
  const { L, ld } = chol(A, q); return { L, ld: ld + ldP }; }
const zt = (Q, w, v) => { const o = new Float64Array(Q.q); Q.col.forEach((c, i) => { for (const a of c) o[a] += w[i] * v[i]; }); return o; };
/** u' V^-1 v with V = 1/w + Z P Z' */
const dotV = (w, u, v, zu, sv) => { let s = 0; for (let i = 0; i < u.length; i++) s += w[i] * u[i] * v[i]; for (let k = 0; k < zu.length; k++) s -= zu[k] * sv[k]; return s; };
const invPrior = () => { const a = PRIOR.own ** 2, b = PRIOR.common ** 2, off = -b / (a * (a + nC * b)); return { d: 1 / a + off, off }; };
const lnPrior = th => { const p = invPrior(); let s = 0, q = 0; for (const t of th) { s += t; q += t * t; } return -0.5 * ((p.d - p.off) * q + p.off * s * s); };

/** one variant: { samples: [[k_c…]…], mode, sigma, la, lb, rho } */
export function fit(rows, { n = 4000, seed = 1, sample = true } = {}) {
  const Q = levels(rows), N = rows.length, y = rows.map(r => r.y), X = CTRY.map((_, c) => rows.map(r => r.x[c])); let w = new Float64Array(N).fill(1), k = new Float64Array(nC).fill(1), H = null, lev, A, b, s2 = 100;
  const suff = (la, lb, rho) => { const { L, ld } = levelSystem(Q, w, la, lb, rho), zX = X.map(x => zt(Q, w, x)), sX = zX.map(z => solve(L, Q.q, z)), M = new Float64Array(nC * nC), v = new Float64Array(nC), zy = zt(Q, w, y);
    for (let i = 0; i < nC; i++) { v[i] = dotV(w, X[i], y, zy, sX[i]); for (let j = 0; j <= i; j++) M[i * nC + j] = M[j * nC + i] = dotV(w, X[i], X[j], zX[i], sX[j]); }
    return { L, ld, A: M, b: v, yy: dotV(w, y, y, zy, solve(L, Q.q, zy)) }; };
  const quad = (A, b, k) => { let s = 0; for (let i = 0; i < nC; i++) { s -= 2 * b[i] * k[i]; for (let j = 0; j < nC; j++) s += k[i] * A[i * nC + j] * k[j]; } return s; };
  for (let it = 0; it < 5; it++) {
    let best = null; const near = (g, v) => it < 2 ? g : g.filter(x => Math.abs(Math.log(x / v)) < 1.5);
    for (const la of near([0.1, 0.3, 1, 3], H?.la)) for (const lb of near([0.1, 0.3, 1, 3, 9], H?.lb)) for (const rho of it < 2 ? [0.7] : [0.4, 0.7, 0.9]) { const S = suff(la, lb, rho), rss = S.yy + quad(S.A, S.b, k), ll = -0.5 * (N * Math.log(rss / N) + S.ld); if (!best || ll > best.ll) best = { ...S, la, lb, rho, ll, s2: rss / N }; }
    H = { la: best.la, lb: best.lb, rho: best.rho }; ({ A, b, s2 } = best); k = mode(A, b, s2, k);
    const e = y.map((v, i) => v - X.reduce((a, x, c) => a + k[c] * x[i], 0)); lev = solve(best.L, Q.q, zt(Q, w, e));
    if (it < 4) w = w.map((_, i) => { const f = X.reduce((a, x, c) => a + k[c] * x[i], 0), v = s2 + (KAPPA * f) ** 2, r = e[i] - Q.col[i].reduce((a, c) => a + lev[c], 0); return s2 / v * (NU + 1) / (NU + r * r / v); });
  }
  const eta = temper();
  function temper() { const e = y.map((v, i) => v - X.reduce((a, x, c) => a + k[c] * x[i], 0)), u = e.map((v, i) => w[i] * (v - Q.col[i].reduce((a, c) => a + lev[c], 0))), G = new Map();   // u = V^-1 e
    rows.forEach((r, i) => { const g = Math.floor(r.d / 3); if (!G.has(g)) G.set(g, new Float64Array(nC)); const o = G.get(g); for (let c = 0; c < nC; c++) o[c] += X[c][i] * u[i] / s2; });
    const use = CTRY.map((_, c) => c).filter(c => A[c * nC + c] * k[c] ** 2 / s2 > 4), m = use.length, B = G.size; if (!m || B < 3) return 1;
    const F = new Float64Array(m * m); use.forEach((a, i) => use.forEach((c, j) => { F[i * m + j] = A[a * nC + c] / s2 * (i === j ? 1 + 1e-9 : 1); })); const { L } = chol(F, m); let worst = 1;
    for (let i = 0; i < m; i++) { const h = solve(L, m, Float64Array.from(use, (_, j) => +(i === j))); let v = 0; for (const g of G.values()) { const q = use.reduce((a, c, j) => a + h[j] * g[c], 0); v += q * q; } worst = Math.max(worst, v * B / (B - 1) / h[i]); }
    return 1 / worst; }
  const out = { mode: k, eta, sigma: Math.sqrt(s2), ...H, level: id => { const i = rows.findIndex(r => r.s === id); return i < 0 ? null : lev[0] + lev[Q.col[i][1]]; }, samples: [] };
  if (!sample) return out;
  const R = rng(seed), lp = th => lnPrior(th) - 0.5 * eta * quad(A, b, th.map(Math.exp)) / s2; let th = Float64Array.from(k, Math.log), cur = lp(th); const step = new Float64Array(nC).fill(0.4), burn = 1500, thin = 4;
  for (let i = 0, acc = new Float64Array(nC); i < burn + n * thin; i++) { for (let c = 0; c < nC; c++) { const t = Float64Array.from(th); t[c] += step[c] * R.n(); const l = lp(t); if (Math.log(R.u()) < l - cur) { th = t; cur = l; acc[c]++; } }
    { const g = 0.3 * R.n(), t = th.map(v => v + g), l = lp(t); if (Math.log(R.u()) < l - cur) { th = t; cur = l; } }   // all together: the common part
    if (i < burn && i % 100 === 99) acc = acc.map((a, c) => { step[c] *= a > 50 ? 1.3 : a < 30 ? 0.75 : 1; return 0; });
    if (i >= burn && (i - burn) % thin === 0) out.samples.push(Array.from(th, Math.exp)); }
  return out;
}
/** the most probable factors given the two sums (coordinate steps in ln k) */
function mode(A, b, s2, k0) { const p = invPrior(), th = Float64Array.from(k0, Math.log);
  for (let it = 0; it < 300; it++) { let mv = 0; for (let c = 0; c < nC; c++) { const k = Math.exp(th[c]); let g = -b[c], s = 0; for (let j = 0; j < nC; j++) { g += A[c * nC + j] * Math.exp(th[j]); s += th[j]; }
    const d1 = -g * k / s2 - (p.d - p.off) * th[c] - p.off * s, d2 = Math.max(p.d, A[c * nC + c] * k * k / s2 + Math.max(0, g * k / s2) + p.d), dt = Math.max(-0.5, Math.min(0.5, d1 / d2)); th[c] += dt; mv = Math.max(mv, Math.abs(dt)); } if (mv < 1e-6) break; }
  return th.map(Math.exp); }

const qt = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; }, mean = a => a.reduce((x, y) => x + y, 0) / a.length;
/** shares (%) of a sum of smoke by country, for every sample: [{ c, model, mean, lo, hi }] (90 % range) */
export function shares(x, samples) { const tot = x.reduce((a, b) => a + b, 0), S = samples.map(k => { const v = x.map((q, c) => q * k[c]), t = v.reduce((a, b) => a + b, 0); return v.map(q => 100 * q / t); });
  return tot > 0 ? CTRY.map((c, i) => { const a = S.map(s => s[i]); return { c, model: 100 * x[i] / tot, mean: mean(a), lo: qt(a, 0.05), hi: qt(a, 0.95) }; }).filter(o => o.model > 0) : []; }
export const factors = samples => CTRY.map((c, i) => { const a = samples.map(s => s[i]); return { c, med: qt(a, 0.5), lo: qt(a, 0.05), hi: qt(a, 0.95) }; });

/** days left out in blocks of 5: the measured PM2.5 of a day the fit has not seen, from the station's level and the smoke times k.
 *  none: no smoke; asis: k = 1; fitted: k from the other days. Each with its own station levels. */
export function heldOut(rows, block = 5) { const days = [...new Set(rows.map(r => r.d))].sort((a, b) => a - b), P = { none: [], asis: [], fitted: [] }, Y = [];
  const level = (tr, k) => { const by = new Map(); let all = []; for (const r of tr) { const v = r.y - r.x.reduce((a, x, c) => a + x * k[c], 0); all.push(v); if (!by.has(r.s)) by.set(r.s, []); by.get(r.s).push(v); } const m = mean(all); return s => { const a = by.get(s); return a ? (a.reduce((x, y) => x + y, 0) + m) / (a.length + 1) : m; }; };
  for (let i = 0; i < days.length; i += block) { const D = new Set(days.slice(i, i + block)), tr = rows.filter(r => !D.has(r.d)), te = rows.filter(r => D.has(r.d)); if (!tr.length) continue;
    const K = { none: new Array(nC).fill(0), asis: new Array(nC).fill(1), fitted: fit(tr, { sample: false }).mode }; for (const m in K) { const L = level(tr, K[m]); for (const r of te) P[m].push(L(r.s) + r.x.reduce((a, x, c) => a + x * K[m][c], 0)); } Y.push(...te.map(r => r.y)); }
  const sc = p => { let e = 0, h = 0, f = 0, m = 0; p.forEach((v, i) => { e += (v - Y[i]) ** 2; const a = v > HIGH, b = Y[i] > HIGH; if (a && b) h++; else if (a) f++; else if (b) m++; }); const n = Y.length, r = (h + f) * (h + m) / n; return { rmse: Math.sqrt(e / n), pod: h / (h + m), far: f / (h + f), ets: (h - r) / (h + f + m - r) }; };
  return Object.fromEntries(Object.entries(P).map(([k, p]) => [k, sc(p)])); }

/** the smo logs with the measured day means: { variant: rows } */
export function buildRows(lines, obsDay, stations) { const out = {};
  for (const l of lines) { const v = l.split(','); if (!v[2]?.startsWith('24h_') || +v[4 + nC] < MIN.back) continue; const t = Date.parse(v[0]), y = obsDay.get(`${v[1]}|${t}`), s = stations[v[1]]; if (y == null || !s) continue;
    (out[v[2].slice(4)] ||= []).push({ s: v[1], r: Math.floor(s.lon / 3) + ':' + Math.floor(s.lat / 3), d: Math.round((t + TH) / DAY), y, x: v.slice(4, 4 + nC).map(Number), lat: s.lat, lon: s.lon }); }
  return out; }
/** is there enough smoke to learn from? null, or what is missing */
export function tooLittle(rows) { const S = rows.filter(r => r.x.reduce((a, b) => a + b, 0) >= MIN.smoke), d = new Set(S.map(r => r.d)).size;
  return S.length < MIN.rows || d < MIN.days ? `${S.length} station-days on ${d} days with >= ${MIN.smoke} µg/m³ of modelled fire smoke; at least ${MIN.rows} on ${MIN.days} days are needed` : null; }

async function main() { const dir = path.resolve(process.argv[2] || 'data/history'), box = process.argv[3] ? process.argv[3].split(',').map(Number) : NORTH, { loadObsHourly } = await import('./ml2.mjs'), { dayMeans, walkFiles } = await import('./smokeorigin.mjs');
  const files = walkFiles(dir, /^smo-\d{8}\.csv$/), st = JSON.parse(fs.readFileSync(path.join(dir, 'stations.json'), 'utf8')).stations;
  const by = buildRows(files.flatMap(f => fs.readFileSync(f, 'utf8').trim().split('\n').slice(1)), dayMeans(await loadObsHourly(dir)), st), base = by.base || [];
  console.log(`${files.length} days of logs, ${base.length} station-days with a measured mean and at least ${MIN.back} h of look-back`);
  const few = tooLittle(base); if (few) { console.log(`not fitted: ${few}`); return; }
  const F = VARIANTS.filter(v => by[v]?.length).map((v, i) => ({ v, ...fit(by[v], { seed: i + 1 }) })), all = F.flatMap(f => f.samples), f2 = v => v.toFixed(2), f0 = v => v.toFixed(0);
  console.log(`error ${f0(F[0].sigma)} µg/m³ (base run)\nfactor on the modelled smoke, median (90 % range), all variants; prior 1 (0.28–3.6):`);
  factors(all).forEach((o, i) => console.log(`  ${o.c} ${f2(o.med)} (${f2(o.lo)}–${f2(o.hi)}); by variant ${F.map(f => f.v + ' ' + f2(qt(f.samples.map(s => s[i]), 0.5))).join(', ')}`));
  const cor = (i, j) => { const a = F[0].samples.map(s => Math.log(s[i])), b = F[0].samples.map(s => Math.log(s[j])), ma = mean(a), mb = mean(b); return mean(a.map((v, q) => (v - ma) * (b[q] - mb))) / Math.sqrt(mean(a.map(v => (v - ma) ** 2)) * mean(b.map(v => (v - mb) ** 2))); };
  for (let i = 0; i < nC; i++) for (let j = 0; j < i; j++) if (cor(i, j) < -0.5) console.log(`  ${CTRY[j]} and ${CTRY[i]} are not told apart well (correlation ${f2(cor(i, j))})`);
  const show = (name, R) => { const x = CTRY.map((_, c) => R.reduce((a, r) => a + r.x[c], 0)); console.log(`${name}: share of the fire smoke, % (model as it is -> fitted, 90 % range): ` + (shares(x, all).filter(o => o.mean >= 1).map(o => `${o.c} ${f0(o.model)} -> ${f0(o.mean)} (${f0(o.lo)}–${f0(o.hi)})`).join('; ') || 'no smoke')); };
  show(`box ${box}`, base.filter(r => r.lon >= box[0] && r.lat >= box[1] && r.lon <= box[2] && r.lat <= box[3])); show('all stations', base);
  const h = heldOut(base); console.log('days left out (base run):'); for (const [k, s] of Object.entries(h)) console.log(`  ${{ none: 'no smoke', asis: 'smoke as modelled', fitted: 'smoke times the fitted factors' }[k]}: RMSE ${f2(s.rmse)}, days above ${HIGH} caught ${f0(100 * s.pod)} %, false alarms ${f0(100 * s.far)} %, ETS ${f2(s.ets)}`);
  console.log(h.fitted.rmse < h.asis.rmse && h.fitted.rmse < h.none.rmse && !(h.fitted.ets < h.asis.ets) ? 'the fitted factors describe unseen days better than the model as it is' : 'the fitted factors do NOT describe unseen days better: do not use them'); }
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main().catch(e => { console.error(e); process.exitCode = 1; });
