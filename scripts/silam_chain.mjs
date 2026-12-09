// SILAM through the whole chain CAMS goes through: runs scripts/update.mjs a second time with HSW_MODEL=silam, so the Kalman
// filters, the station forecasts, the self-learning corrections, the 0.025° map correction and the logs are the same program,
// fed with the SILAM forecast instead of CAMS (the fire assimilation is off for SILAM: it has its own fire emissions). This wrapper only keeps the two runs apart:
//   work folder   data/silam-run/ (made new each time, removed afterwards)
//   state         the model's own filter and learning state rides inside data/state.json as `silamState` (the Actions cache
//                 list is not changed); everything else (station list, measurements history, …) is the CAMS run's, fresh
//   logs          data/history/silam/YYYY-MM/…  and  data/mltrain/silam/…  (same branches, 35 days / 2 years)
//   page files    data/silam/latest.json (+ rk-bias.json, rk-bias-A.json, ml-field.json), and a `silam` entry in data/latest.json
//                 that tells the page the layer is there; without a good run the entry is absent and the page hides the layer
// Model-independent parts of latest.json (temperature, observed rain) are taken from the CAMS run's file.
// GEOS-FP (TEST, developer page only; owner, 3 Dec 2026) goes through the same wrapper: node scripts/silam_chain.mjs geos runs
// update.mjs with HSW_MODEL=geos, work folder data/geos-run/, state `geosState`, logs data/history/geos/ and data/mltrain/geos/,
// page files data/geos/, and a `geos` entry in data/latest.json. The two runs never see each other's model state.
// Run: node scripts/silam_chain.mjs [geos]   (after update.mjs; never fails the job)
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), DATA = path.join(ROOT, 'data');
const MODEL = process.argv[2] === 'geos' ? 'geos' : 'silam', NAME = { silam: 'SILAM', geos: 'GEOS-FP' }[MODEL], SKEY = `${MODEL}State`;
const RUN = path.join(DATA, `${MODEL}-run`), OUT = path.join(DATA, MODEL);
const ALT_KEYS = ['silamState', 'geosState'];   // each other model's saved state: never passed into a run
// state of update.mjs that belongs to the PM2.5 model; all other keys are shared and come from the CAMS run each time
export const MODEL_KEYS = ['kf', 'kfA', 'kfSlow', 'incFc', 'assimKappa', 'ml', 'ml2', 'spikeSeen', 'pmNow', 'pmNowFc', 'stuck', 'stuckT', 'stuckFlat', 'obsCarry', 'kfSlowW', 'kfAW', 'incFcW', 'assimKappaW', 'diurnal'];   // spikeSeen: which dropped spikes each model's filters were already reset for; stuck, stuckT, stuckFlat: the sensors each model's run found stuck (at zero; stuckFlat: at another value); obsCarry: measurements a second run in an hour used, waiting for the next hour's obs log (each model's own raw values); kfSlowW, kfAW, incFcW, assimKappaW: the slow-bias shadow test (CAMS only)
const readJSON = async (p, d) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return d; } };
const writeJSON = async (p, o) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p + '.tmp', JSON.stringify(o)); await fs.rename(p + '.tmp', p); };
const warn = m => { console.log(`${NAME} chain: ` + m); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=${NAME} chain::${m}`); };

/** The state the SILAM (GEOS-FP: key 'geosState') run starts from: shared keys of the CAMS run + the model keys saved by its last run. */
export function stateFor(main, key = 'silamState') {
  const st = { ...main }, sil = main[key] || {}; for (const k of ALT_KEYS) delete st[k]; delete st.cams;
  for (const k of MODEL_KEYS) { if (k in sil) st[k] = sil[k]; else delete st[k]; }
  return st;
}
/** The model keys of a finished SILAM run, to keep in the main state. */
export const pickModel = st => Object.fromEntries(MODEL_KEYS.filter(k => k in st).map(k => [k, st[k]]));
/** latest.json of the SILAM run for the page: its own files under data/silam/, shared parts from the CAMS run's file. */
export function pageDoc(sil, cams, model = 'silam') {
  const d = { ...sil }, fix = f => (typeof f === 'string' ? f.replace(/^data\/(rk-bias(-A)?\.json|ml-field\.json)$/, `data/${model}/$1`) : f);
  for (const k of ['rk', 'rkA']) if (d[k]?.biasFine) d[k] = { ...d[k], biasFine: { ...d[k].biasFine, file: fix(d[k].biasFine.file) } };
  if (d.ml?.field?.file) d.ml = { ...d.ml, field: { ...d.ml.field, file: fix(d.ml.field.file) } };
  // aifs: the AIFS weather layers of the developer page are the same whichever PM2.5 model is shown
  for (const k of ['t2down', 'rainObs', 'met', 'metTraj', 'dem', 'obsWx', 'iqair', 'aifs']) if (cams && cams[k] != null) d[k] = cams[k];
  delete d.runlog;
  return d;
}

async function main() {
  const t0 = Date.now(), mainState = await readJSON(path.join(DATA, 'state.json'), null), camsLatest = await readJSON(path.join(DATA, 'latest.json'), null);
  if (!mainState || !camsLatest) return warn('no state or latest.json from the CAMS run: skipped');
  await fs.rm(RUN, { recursive: true, force: true }); await fs.mkdir(RUN, { recursive: true });
  await fs.mkdir(path.join(DATA, 'history', MODEL), { recursive: true }); await fs.mkdir(path.join(DATA, 'mltrain', MODEL), { recursive: true });
  await fs.symlink(path.join(DATA, 'history', MODEL), path.join(RUN, 'history')); await fs.symlink(path.join(DATA, 'mltrain', MODEL), path.join(RUN, 'mltrain'));
  await fs.symlink(path.join(DATA, 'static'), path.join(RUN, 'static')).catch(() => {});
  for (const f of ['met.json', 'landcover.bin', 'latest.json']) await fs.copyFile(path.join(DATA, f), path.join(RUN, f)).catch(() => {});
  await writeJSON(path.join(RUN, 'state.json'), stateFor(mainState, SKEY));
  // timeout: the run is stopped here, a minute before the step's own limit (timeout-minutes: 8 in update.yml). A step that hits its
  // limit is only marked as ended: this script and its update.mjs kept running beside the next steps (7 Dec 2026 21-22Z, OpenAQ
  // down: the SILAM run went on under the GEOS-FP step, the GEOS-FP run under the state save and the history commit, and the job
  // ended with "Terminate orphan process"), writing state and logs while they were being saved.
  const code = await new Promise(res => { const c = spawn(process.execPath, [path.join(ROOT, 'scripts', 'update.mjs')], { stdio: 'inherit', timeout: 7 * 60e3, env: { ...process.env, HSW_MODEL: MODEL, HSW_DATA: RUN } }); c.on('exit', (code, sig) => res(code ?? sig)); c.on('error', () => res(1)); });
  const sil = code === 0 ? await readJSON(path.join(RUN, 'latest.json'), null) : null, st = await readJSON(path.join(RUN, 'state.json'), null);
  if (!sil || sil.model?.name !== NAME || !st) { await fs.rm(OUT, { recursive: true, force: true }); await fs.rm(RUN, { recursive: true, force: true }); return warn(`the ${NAME} run failed (exit ${code}${code === 'SIGTERM' ? ': stopped after 7 min' : ''}); layer off this hour`); }
  await fs.rm(OUT, { recursive: true, force: true }); await fs.mkdir(OUT, { recursive: true });
  for (const f of ['rk-bias.json', 'rk-bias-A.json', 'ml-field.json']) await fs.copyFile(path.join(RUN, f), path.join(OUT, f)).catch(() => {});
  await writeJSON(path.join(OUT, 'latest.json'), pageDoc(sil, camsLatest, MODEL));
  // the CAMS run's state may have been rewritten since it was read: read it again, add the model keys
  const cur = await readJSON(path.join(DATA, 'state.json'), mainState); cur[SKEY] = pickModel(st); await writeJSON(path.join(DATA, 'state.json'), cur);
  const lat = await readJSON(path.join(DATA, 'latest.json'), camsLatest);
  lat[MODEL] = { file: `data/${MODEL}/latest.json`, generated: sil.generated, run: sil.model.run, runs: sil.model.runs, t1: sil.hours.at(-1) };
  await writeJSON(path.join(DATA, 'latest.json'), lat);
  await fs.rm(RUN, { recursive: true, force: true });
  console.log(`${NAME} chain: run ${sil.model.run}, ${sil.hours.length} h to ${new Date(sil.hours.at(-1)).toISOString().slice(0, 13)}Z, ${sil.stations.length} stations, ${((Date.now() - t0) / 1e3).toFixed(0)} s`);
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(async e => { warn(`failed: ${e.message}`); await fs.rm(RUN, { recursive: true, force: true }).catch(() => {}); process.exitCode = 0; });
