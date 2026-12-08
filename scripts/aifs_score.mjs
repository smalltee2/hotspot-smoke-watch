// AIFS ENS against the current weather (ECMWF IFS), scored on the measurements (TEST of the developer page, owner 3 Dec 2026).
// Rows: the comparison logs aifscmp-*.csv (update.mjs, once per AIFS run, at the Air4Thai stations, 6-hourly valid times to 120 h,
// both forecasts issued in the same pipeline run). Truth: Air4Thai temperature and wind (a4tw-*.csv, hourly means ending at the hour;
// the wind is measured a few metres above the ground at urban sites, so both models' bias is large and only the comparison counts)
// and the observed rain of the station (rainobs-*.csv, kind a4t: the gauge-adjusted radar where a radar sees it, GSMaP otherwise;
// as the weather ML's truth). Rain is judged on 6-h totals (AIFS has no hourly rain): a wet block is >= 3 mm in 6 h (0.5 mm/h on
// average, the project's rain-hour threshold); caught = wet blocks forecast wet, false alarms = share of the forecast-wet blocks that
// were dry; for AIFS also the ensemble's chance of the same >= 3 mm (p3_ai) read as "wet" at >= 50 %. Only rows where both forecasts
// exist count, so the two are always scored on the same station-hours; and only logs issued within MAXAGE_H of the AIFS run, so
// AIFS is not a day older than the IFS forecast it is compared with (the first log, of 3 Dec 2026, was written 22 h after its run).
// Run: node scripts/aifs_score.mjs [days]   (also once a day from update.mjs; writes data/aifs-score.json)
import fs from 'node:fs/promises';
import path from 'node:path';
import { dropFromStateFile } from './wxqc.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const H = 3600e3, WET6 = 3, MAXAGE_H = 12, n = v => (v === '' || v == null ? NaN : +v);
const parse = txt => { const [h, ...l] = txt.trim().split('\n'), k = h.split(','); return l.map(x => { const v = x.split(','); return Object.fromEntries(k.map((c, i) => [c, v[i]])); }); };

async function files(dir, re) { const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    for (const f of await fs.readdir(path.join(dir, e.name)).catch(() => [])) if (re.test(f)) out.push(path.join(dir, e.name, f));
  return out.sort(); }

/** rows of the comparison logs joined with the truth -> scores by lead day */
export function score(cmp, T, W, R) {
  const by = new Map();
  for (const r of cmp) {
    const d = Math.ceil(n(r.lead_h) / 24), V = Date.parse(r.valid_utc), id = r.station_id; if (!(d >= 1)) continue;
    if (r.issued_utc && r.run_utc && Date.parse(r.issued_utc) - Date.parse(r.run_utc) > MAXAGE_H * H) continue;   // AIFS run much older than the IFS one
    const s = by.get(d) || by.set(d, { t2: { ec: [], ai: [], aiRaw: [], aiTer: [] }, ws: { ec: [], ai: [], obs: [] }, pr: { n: 0, wet: 0, hitEc: 0, faEc: 0, fcEc: 0, hitAi: 0, faAi: 0, fcAi: 0, hitP: 0, faP: 0, fcP: 0, ec: [], ai: [] } }).get(d);
    const To = T.get(`${id}|${V}`), eD = n(r.t2_ec_down), aD = n(r.t2_ai_down);
    if (Number.isFinite(To) && Number.isFinite(eD) && Number.isFinite(aD)) { s.t2.ec.push(eD - To); s.t2.ai.push(aD - To); s.t2.aiRaw.push(n(r.t2_ai_raw) - To); s.t2.aiTer.push(n(r.t2_ai_terrain) - To); }
    const Wo = W.get(`${id}|${V}`), we = n(r.ws10_ec), wa = n(r.ws10_ai);
    if (Number.isFinite(Wo) && Number.isFinite(we) && Number.isFinite(wa)) { s.ws.ec.push(we - Wo); s.ws.ai.push(wa - Wo); s.ws.obs.push(Wo); }
    let ob = 0, k = 0; for (let h = 0; h < 6; h++) { const v = R.get(`${id}|${V - h * H}`); if (Number.isFinite(v)) { ob += v; k++; } }
    const pe = n(r.pr6_ec) * 6, pa = n(r.pr6_ai) * 6, p3 = n(r.p3_ai);
    if (k === 6 && Number.isFinite(pe) && Number.isFinite(pa)) { const P = s.pr, wet = ob >= WET6; P.n++; P.wet += wet; P.ec.push(pe - ob); P.ai.push(pa - ob);
      if (pe >= WET6) { P.fcEc++; if (wet) P.hitEc++; else P.faEc++; }
      if (pa >= WET6) { P.fcAi++; if (wet) P.hitAi++; else P.faAi++; }
      if (Number.isFinite(p3) && p3 >= 50) { P.fcP++; if (wet) P.hitP++; else P.faP++; } }
  }
  const rmse = a => (a.length ? +Math.sqrt(a.reduce((x, e) => x + e * e, 0) / a.length).toFixed(2) : null), bias = a => (a.length ? +(a.reduce((x, e) => x + e, 0) / a.length).toFixed(2) : null);
  const out = [];
  for (const d of [...by.keys()].sort((a, b) => a - b)) { const s = by.get(d), P = s.pr, fa = (f, c) => (c ? Math.round(f / c * 100) : null);
    out.push({ day: d,
      t2: { n: s.t2.ec.length, ec: { rmse: rmse(s.t2.ec), bias: bias(s.t2.ec) }, ai: { rmse: rmse(s.t2.ai), bias: bias(s.t2.ai) }, aiRaw: { rmse: rmse(s.t2.aiRaw), bias: bias(s.t2.aiRaw) }, aiTerrain: { rmse: rmse(s.t2.aiTer), bias: bias(s.t2.aiTer) } },
      ws10: { n: s.ws.ec.length, obsMean: bias(s.ws.obs), ec: { rmse: rmse(s.ws.ec), bias: bias(s.ws.ec) }, ai: { rmse: rmse(s.ws.ai), bias: bias(s.ws.ai) } },
      rain6: { n: P.n, wet: P.wet, ec: { caught: P.hitEc, falseAlarmPct: fa(P.faEc, P.fcEc), rmse: rmse(P.ec) }, ai: { caught: P.hitAi, falseAlarmPct: fa(P.faAi, P.fcAi), rmse: rmse(P.ai) }, aiP50: { caught: P.hitP, falseAlarmPct: fa(P.faP, P.fcP) } } }); }
  return out;
}

export async function scoreAifs(histDir, { days = 35, now = Date.now(), drop = () => false } = {}) {
  const from = now - days * 864e5, cmp = [], T = new Map(), W = new Map(), R = new Map(); let runs = 0;
  for (const f of await files(histDir, /^aifscmp-\d{10}\.csv$/)) { const rows = parse(await fs.readFile(f, 'utf8')).filter(r => Date.parse(r.run_utc) >= from); if (rows.length) { runs++; cmp.push(...rows); } }
  for (const f of await files(histDir, /^a4tw-\d{8}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { const t = Date.parse(r.hour_end_utc); if (t < from) continue;
    if (Number.isFinite(n(r.temp_c)) && !drop(r.station_id, 't2', t)) T.set(`${r.station_id}|${t}`, n(r.temp_c)); if (Number.isFinite(n(r.ws_ms)) && !drop(r.station_id, 'ws', t)) W.set(`${r.station_id}|${t}`, n(r.ws_ms)); }   // left out by the weather sensor check (wxqc.mjs)
  for (const f of await files(histDir, /^rainobs-\d{8}\.csv$/)) for (const r of parse(await fs.readFile(f, 'utf8'))) { if (r.kind !== 'a4t') continue; const t = Date.parse(r.hour_end_utc); if (t < from) continue;
    const rd = n(r.radar_mmh), v = Number.isFinite(rd) ? rd : n(r.gsmap_fine); if (Number.isFinite(v)) R.set(`${r.station_id}|${t}`, v); }
  return { generated: now, days, runs, wet6mm: WET6, byDay: score(cmp, T, W, R) };
}

async function main() {
  const days = +(process.argv[2] || 35), S = await scoreAifs(path.join(ROOT, 'data', 'history'), { days, drop: await dropFromStateFile(path.join(ROOT, 'data', 'state.json')) });
  await fs.writeFile(path.join(ROOT, 'data', 'aifs-score.json'), JSON.stringify(S));
  console.log(`AIFS ENS vs current weather: ${S.runs} runs`);
  for (const d of S.byDay) console.log(`day ${d.day}: t2 (${d.t2.n}) RMSE/bias current ${d.t2.ec.rmse}/${d.t2.ec.bias}, AIFS ${d.t2.ai.rmse}/${d.t2.ai.bias} (raw ${d.t2.aiRaw.rmse}, terrain ${d.t2.aiTerrain.rmse}) °C; ` +
    `wind (${d.ws10.n}) ${d.ws10.ec.rmse}/${d.ws10.ec.bias} vs ${d.ws10.ai.rmse}/${d.ws10.ai.bias} m/s; rain 6 h (${d.rain6.n}, ${d.rain6.wet} wet) caught ${d.rain6.ec.caught} vs ${d.rain6.ai.caught} (chance of >= 3 mm >= 50 %: ${d.rain6.aiP50.caught}), ` +
    `false alarms ${d.rain6.ec.falseAlarmPct} % vs ${d.rain6.ai.falseAlarmPct} % (${d.rain6.aiP50.falseAlarmPct} %)`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => console.log(`AIFS score failed: ${e.message}`));
