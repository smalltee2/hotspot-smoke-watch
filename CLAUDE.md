# SEA-HAF (hotspot-smoke-watch) — project rules

Hourly PM2.5 and fire-smoke forecast page for mainland Southeast Asia. Vanilla JS + Leaflet page (`index.html`), Node 20+ data
pipeline (`scripts/*.mjs`, no dependencies; the workflows run Node 22) run by GitHub Actions (`.github/workflows/update.yml`) and published to Cloudflare Pages.
See `README.md` for the method and data sources.

## Rules

1. **Keys stay only in GitHub Secrets.** `OPENAQ_API_KEY`, `FIRMS_MAP_KEY`, `GSMAP_USER`, `GSMAP_PASS`, `IQAIR_API_KEY`, `CHAT_EXPORT_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `DEV_USER`, `DEV_PASS`, `RESEND_API_KEY`, `FEEDBACK_TO`, `WINDY_WEBCAMS_KEY`
   are read from `process.env` in the workflow. Never write a key, token or password into any file in the repository (code,
   data, workflow YAML, comments, commit messages) or into `data/*.json`.

2. **Rebuild `index_modern.html` after editing `index.html`.** The redesign (`index_modern.html`) holds only the markup and
   styles; its page code is copied from `index.html` by `scripts/build_modern.mjs`. After any change to the code of
   `index.html` run

       node scripts/build_modern.mjs index.html index_modern.html index_modern.html

   and commit both files. If the builder warns about missing ids, bring the redesign's markup up to date instead of leaving the
   two pages apart. New element ids added to `index.html` must also be added to `index_modern.html`.

3. **Don't turn off certificate checks.** Never set `NODE_TLS_REJECT_UNAUTHORIZED=0`, `rejectUnauthorized: false`, `curl -k`,
   `verify=False` or the like. Servers that fail to send their intermediate certificates (Air4Thai) are handled by adding the
   chain to `scripts/certs/*.pem` and passing it through `NODE_EXTRA_CA_CERTS` in the workflow.

4. **Keep the rain and radar blend weights at zero until `scripts/fit_rain_blend.py` has been run.** `CFG.rainBlend` in
   `scripts/update.mjs` (`shift`, `amount`, `persist`) must stay `[[1, 0], [48, 0]]`, and `nowcast` keeps its provisional
   weights, until the fit has been run on enough radar history (`rainfc-*.csv` / `rainobs-*.csv` on the `history` branch).
   Only paste in weights that the fit script produced; don't hand-tune them. The first fit was run on 8 Nov 2026, and
   `CFG.rainBlend` now holds the weights of the monthly refit of 1 Dec 2026 (leads 1–2 h; 3–48 h stay zero).

5. **Keep the climatology-blend weights at zero until `scripts/fit_clim_blend.mjs` has been run.** `CFG.climBlend` in
   `scripts/update.mjs` (`cams`, `silam`: pull of long-lead PM2.5 forecasts toward the station climatology) stays all zero until
   the fit has been run on about 2 weeks of `climfc-*.csv` logs (`data/history` for CAMS, `data/history/silam` for SILAM). Only
   paste in weights the fit printed; it keeps a weight only where high hours caught and false alarms are no worse.
   `scripts/climblend.mjs` applies the weights to the published series of the hourly reference monitors; the logs keep the
   forecast before the blend, so the fit can be rerun at any time. The first fit was run on 5 Dec 2026 (logs from 21 Nov): CAMS keeps 36–72 h, SILAM all zero; refit 8 Dec 2026 (owner's decision): CAMS 0.85 / 0.8 / 0.8 / 0.75 at 36–72 h; refit 9 Dec 2026 (logs 21 Nov–9 Dec, owner's
   decision): all zero (36/48 h no gain; 60/72 h failed leave-one-day-out). From 9 Dec (owner): a lead gets a weight above zero only
   when two refits at least 7 days apart both print one for it (paste the newer); a lead whose refit prints 0 goes to 0 at once.

## Working notes

- Commits and PRs: no model name and no Claude co-author line (owner, 26 Nov 2026), whatever an attribution template says. Where a
  co-author is wanted, the system signs: `Co-Authored-By: SEA-HAF <noreply@sea-haf.pages.dev>` (it checks itself every day).
- Test before changing a method (owner, 28 Nov 2026): a change to the forecast, a correction, a check or a threshold is backtested on
  the logs first, and is not made when the test shows the results get worse (fewer high hours caught, a larger false-alarm share,
  or a larger RMSE) or no better; report the test and leave the code as it is. Say so too when a change could not be tested.
- Same methods, new inputs (owner, 4 Dec 2026): the verified system (CAMS PM2.5, ECMWF IFS weather) is the reference. A new data set
  under test (SILAM, GEOS-FP, CAMS 5 days, AIFS ENS, ...) goes through all the same methods by the same code, only the input changes:
  the same corrections with its own state and fitted weights (zero until fitted), the same gates, the same page code and the same
  scoring on the same station-hours. No model-only copies or shortcuts. The methods stay on a scientific basis (owner, 4 Dec 2026): a
  step is left out only where the new input already contains what the step adds or the step has no physical meaning for it, with
  the reason in a comment. Example: the fire steps (assimilation and the puff model's fire input) are for CAMS only; SILAM and
  GEOS-FP carry their own fire emissions and get neither.
- High PM2.5 means above 37.5 µg/m³ (owner, 4 Dec 2026), as in the Thai PCD bands on values to 0.1: 37.5 is still yellow, orange
  starts at 37.6. Scores, gates, alerts and the page all compare with `> 37.5`; don't write `>= 37.5` in new code. Results logged
  or quoted before that date counted 37.5 itself as high.
- Argue on science (owner, 4 Dec 2026): the owner's suggestions are not orders to carry out whatever they say. Where one conflicts
  with science or with facts that can be checked, say so first, with the evidence, and discuss it; it need not be done as said.
  The owner decides after hearing the argument.
- The whole system is what is in the repository today (owner, 4 Dec 2026), not a list written in an instruction. Its parts are
  listed in `scripts/checklist.json`: what each is, its code, its workflow step, and what a healthy run leaves (a file, a log line).
  `scripts/health.mjs` checks them at the end of every hourly run (one warning, `data/health.json`); the daily check reads the same
  list and looks for parts missing from it. A new part is not finished until its line is in the checklist, in the same PR
  (`scripts/checklist.test.mjs` fails when a script or a workflow step is in no part). An outage already reported goes in `known`.
- Fix without asking (owner, 29 Nov 2026): what does not change the forecast system or the core of the pipeline (bugs in logging,
  checks of the logs, fit and analysis scripts, docs, comments, page texts and layout, tests, workflow upkeep) is decided on
  scientific grounds and fixed directly (PR, merge, check the next run), then reported. Changes to the forecast or a correction
  (its weights, constants, inputs, the gates and thresholds that decide what is published) still go to the owner first.
  - Act on abnormal findings (owner, 8 Dec 2026: "อนุมัติ พบสิ่งผิดปกติให้ตัดสินใจและแก้ได้เลย"): when a check finds something
  abnormal (a faulty sensor or weather station, a broken or shifted input, a correction or weight that the logs show is now doing
  harm), decide on scientific grounds and fix it directly (PR, merge, check the next run), then report the evidence and what was
  done. The evidence must be checked numbers (the sensor against its neighbours, a backtest on the logs judged by high hours
  caught, false-alarm share and RMSE), and "Test before changing a method" still applies: no change that the test shows makes
  things worse or no better. Fitted weights still come only from their fit scripts (rules 4 and 5). New methods, new data sets
  on the public page and switches between models are still proposed to the owner first.
- `data/latest.json`, `data/met.json`, `data/state.json` are not committed: they are carried between runs in the Actions cache, and
  `latest.json` is published to Pages (the meteorology as its compact copy `met-web.json`; `state.json` is not published). Git keeps the per-run CSVs in
  `data/history/` and the static grids in `data/static/`.
- Check syntax before committing: `for f in scripts/*.mjs; do node --check "$f"; done`.
- The page is bilingual (Thai/English via `data-th` and `T()`); keep both strings when changing user-facing text.
- Judge rain corrections by rain hours caught (>= 0.5 mm/h) and false alarms, not only by error on ln(R + 0.2): that error
  can be lowered by forecasting less rain everywhere. `fit_rain_blend.py` and the weather-ML rain gate (`rainDetectCheck` in
  `scripts/update.mjs`) both require catching at least as many rain hours as uncorrected ECMWF, with no more false alarms. A tie in which the
  correction moves no station-hour across 0.5 mm/h does not pass the weather-ML gate (owner, 10 Dec 2026).
- Observed satellite rain: Google DeepMind PARDIG (`scripts/pardig.mjs`, public bucket, no key; its cache rides inside
  `gsmap-cache.json`) with GSMaP for the newest hours and as fallback; `obsRainCheck` in `scripts/update.mjs` scores both against the
  ThaiWater gauges daily (rainobs `pardig_cell`, `gsmap_cell`) and hands the page back to GSMaP if PARDIG falls behind. PARDIG uses
  ECMWF fields among its inputs: don't use it as the truth for fitting or judging ECMWF rain corrections. One exception (owner,
  28 Nov 2026): the rain scores on the performance page (`scripts/perf.mjs`) use GSMaP as the observation and fall back to PARDIG on
  days without GSMaP, with those days named in the note; the fits and the gates stay off PARDIG. Don't add files to the
  workflow's Actions-cache path list: it changes the cache key and the next run starts without its state.
- PM2.5 correction v2 (`scripts/ml2.mjs`) is a candidate run beside the live correction (`scripts/ml.mjs`): station-history inputs
  and a µg/m³ target, logged as `correctedML2` (the live one as `correctedML1`; `correctedML` is whichever is published).
  `pmHighCheck` publishes v2 only while it is better over 14 days by `highScore` (owner, 12 Dec 2026, also for the nowcast and the
  diurnal shape): higher ETS for hours above 37.5 µg/m³ with the 95 % lower bound of the difference above 0 (bootstrap of whole
  Thai days), no larger RMSE, and a frequency bias no further from 1. It replaced "no fewer hits, no larger false-alarm share, no
  larger RMSE" after a backtest (1–12 Dec 2026, out of sample: more high hours caught, the same false-alarm share, lower RMSE).
  Don't switch it on by hand or loosen the check to make it pass; judge PM2.5 changes by high hours caught and false alarms as
  well as RMSE (`analysis/highpm_replay.py` reruns the diagnosis on any copy of the logs).
- Long-lead correction `ll` (`scripts/longlead.mjs`, owner approved 17 Dec 2026 after shadow test #198): published in the CAMS
  station series of the hourly reference monitors at 36–72 h (blended in over 24–36 h and out over 72–84 h; ll0 where the same-hour
  SILAM input is missing; SILAM up to 1 h newer than the CAMS run is accepted, owner 18 Dec 2026), as a step after the SILAM chain; not for SILAM / GEOS-FP and not on the map. `llfc-*.csv` keeps `forecast`
  as the forecast before ll. Published only while its daily check passes (`state.longlead`, highScore over 14 days of llfc rows at
  36–72 h, ll against `forecast`); don't loosen the check or publish by hand. `CFG.climBlend.cams` stays zero at 24–84 h while ll is
  published. Retest in the burning season (Feb–Mar 2027: `node scripts/longlead.mjs --replay` and `--check` on the history logs) and
  report to the owner.
- Station climatology (`scripts/climatology.mjs`, `.github/workflows/climatology.yml`, built once by hand) writes `data/static/pm-clim.json`,
  read by v2 as inputs. Changing v2's input list (`HIST_NAMES` in `scripts/ml2.mjs`) restarts its learning (`state.ml2.nFeat`) and
  its check counts only rows logged since (`state.ml2.since`): that is intended, don't carry old experts over.
- Hindcast expert (`scripts/hindcast.mjs`, model `data/static/hc-model.json`, trained once by `scripts/hindcast_train.mjs` from the
  `hindcast` branch's `data/hindcast/`): a fixed expert of the PM2.5 correction v1, trained on archived CAMS, so loaded in the CAMS
  run only (never for SILAM) and active 18 Dec – 30 Apr. Don't give it weight by hand; the daily scoring decides. Keep the
  Copernicus notice of the hindcast data when copying it.
- SILAM (FMI) is a second model beside CAMS: `scripts/silam.py` extracts the runs (the one Python step: NetCDF-4), then
  `scripts/silam_chain.mjs` runs `update.mjs` again with `HSW_MODEL=silam`, so SILAM goes through the same program as CAMS
  (without the fire assimilation: SILAM has its own fire emissions). Don't
  write SILAM-only copies of pipeline steps: change `update.mjs` once and both models get it; guard with `SIL` only what must differ.
  Its state is `state.silamState` (keys `MODEL_KEYS` in `silam_chain.mjs`: add a key there when `update.mjs` gets new per-model
  state), logs in `data/history/silam/`, page files in `data/silam/`. The default page data, the warnings shown first and the
  accuracy card stay CAMS until the logged comparison shows SILAM is at least as good.
- GEOS-FP (NASA GMAO, owner 3 Dec 2026) is a third model, a test on the developer page only: `scripts/geosfp.mjs` extracts the 10-day
  00 UTC run (OPeNDAP text, no key), and `node scripts/silam_chain.mjs geos` runs it through `update.mjs` (`HSW_MODEL=geos`; `SIL` is
  true for both other models, `MODEL`/`MNAME` say which). State `geosState`, logs `data/history/geos/`, page files `data/geos/`. Like
  SILAM, it stays off the public page until its logged scores are at least as good as CAMS. The developer page's long-range table
  (`scripts/longrange.mjs`) shows CAMS days 1–5, SILAM, GEOS-FP and the ensemble outlook side by side; none of it is checked yet.
- Weather ML (`scripts/mlwx.mjs`): temperature (published), rain (published only while `rainDetectCheck` passes), humidity and 10-m wind
  (learned and logged as `rh_ml` / `ws_ml` in `wxf-*.csv` since 4 Dec 2026, checked daily by `wxCandCheck`). Both passed on 11 Dec 2026 and the
  owner had them shown: they are on the page only while `wxCandCheck` passes (fields `rh`, `ws` in `wx-ml.json`; the page adds the humidity
  correction to the ECMWF RH and then takes it to the 0.025° temperature, and scales the wind vector to the corrected speed). The heat index
  and the chat fog verdict keep the ECMWF values. Don't loosen their check by hand.
  SYNOP wind test (owner, 11 Dec 2026): the MicroMet terrain adjustment changed nothing measurable (not used), but ECMWF 10-m wind was about
  1.1 m/s too strong at the SYNOP stations. update.mjs logs the model wind at the SYNOP stations (`synwx-*.csv`, AIFS `synwxai-*.csv`; runs of
  00/06/12/18 UTC, leads 3–48 h) and synop.mjs adds `wd`, `anem` to `synop-*.csv`, so that a wind correction trained on the stations' 10-m
  anemometers can be tested after about 2 weeks. Logging only; nothing uses it yet, and using it goes to the owner.
  Silent test since 27 Dec 2026 (owner): `scripts/synopwind.mjs` learns the correction from those anemometers with the weather-ML experts
  (past reports only, no fitted weights: the plain mean `mix_map` is judged) and logs it beside the live one (`synwc-*.csv` IFS,
  `synwcai-*.csv` AIFS). Judge about 10 Jan 2027 with `node scripts/synopwind.mjs --score`: RMSE, calm hours (< 1 m/s) and winds >= 4 and
  >= 5 m/s, caught, false alarms and ETS. Don't change the method while it runs; any use goes to the owner.
- AIFS ENS (ECMWF machine-learning ensemble, owner 3 Dec 2026) is a weather test on the developer page only: `scripts/aifs_ens.py` reads
  all members of the 00 UTC run once a day, `scripts/aifs.mjs` makes it a met-like object read by the same code as the IFS weather (owner,
  3 Dec 2026: "the same methods, only the input differs"): downscaling, observed hours, the radar diagnosis and rain blend (`CFG.rainBlendAifs`,
  rainfc `aifs_*` columns, `fit_rain_blend.py --base aifs`), the weather ML with its own experts (`state.wxmlAi`, `wxfai-*.csv`,
  `data/mltrain/ai/`, the same gates, `wx-ml-aifs.json`) and the nowcast. Don't write AIFS-only copies of these steps; its weights follow
  the same rules (zero until fitted). `aifscmp-*.csv` logs both at the stations and `scripts/aifs_score.mjs` scores them. It stays off the
  pipeline's IFS weather (smoke model, IFS fits and gates) and the public page until the logged scores show it is at least as good; any
  switch goes to the owner.
- "CAMS 5 days" (developer page, test; owner 3 Dec 2026): the CAMS run writes `data/cams5/latest.json` (the main data set continued over
  `state.cams.ext`, corrected with the same filters) and a `cams5` entry in latest.json; the page treats it as one more data set
  (`ALTINFO`, `wantAlt`). The public page keeps the 4-day horizon (`CFG.camsPubDays`) until the days-4–5 shadow test is judged.
  Silent shadow log `ll5fc-*.csv` since 19 Dec 2026 (owner): the `ll` model trained on climfc 36–72 h pooled with cams5 72–96 h (`shadow5`
  in `scripts/longlead.mjs`), applied to each cams5 log, with a daily log-only check line (`--check5`); judged when it has >= 20,000
  measured rows (highScore); nothing is published, and publishing it goes to the owner.
- Ask SEA-HAF (chat): the topic classifier is `scripts/chatml.mjs` (page copy `chatMLfeat` / `chatMLpredict` in index.html must stay identical; `scripts/chatml.test.mjs` checks). Retrain with `node scripts/chat_train.mjs` after changing `scripts/chat_data.mjs` or `chat/data/`; never train on `chat/test.json` or `chat/test_real.json` (real questions the admin labelled on the dev page; `chat_learn.mjs` keeps a fixed third of the admin's labels there). The model kind (linear or the small network) is picked by the development set, not by hand; keep the MASSIVE attribution (`chat/data/README.md`). The local-LLM helper (`scripts/chat_llm_label.mjs`, run on the admin's own computer) only suggests topics (`api/suggest.js`) and writes training questions (`--generate`, `api/generated.js`, kind llmgen: training rows only, never test questions); never let a suggestion become a label without the admin's click, and keep its topic list equal to `INTENTS` (tested). Answers come only from the page's data, never from the model.
- Cloudflare Pages copy (`cloudflare/pages/`, deployed by the "Deploy to Cloudflare Pages" step of update.yml, before the push alerts): run wrangler only in a folder outside the repository (inside it wrangler rewrites the project as a Worker); keep page paths relative; a Cloudflare failure must never fail the run.
- ECMWF rain on the page comes from ECMWF open data at 0.25° (`scripts/ecmwf_pr.py`, `data/ecmwf-pr.json`, history `ecpr-*.json`); the pipeline keeps the Open-Meteo rain (the rain blend and weather-ML fits are on it): don't switch the pipeline's rain to the open-data field without refitting.
- PM2.5 alerts on the phone (owner, 3 Dec 2026): Web Push, `scripts/push.mjs` (run in update.yml after the deploy), `sw.js`,
  `cloudflare/pages/functions/api/push.js` (D1 table `push_sub`). The values come from the page itself in headless Chrome
  (`window.SEAHAF_pushCheck`), so an alert says what the page says: don't write a second copy of the map's corrections for it. One exception
  (owner, 6 Dec 2026, on a backtest): with `--live-obs`, "this hour" within 20 km of an Air4Thai station is that station's newest
  spike-checked 1-h value (at most 3 h old; only stations on the page's station list, so a monitor left out by hand does not alert, owner 15 Dec 2026), not the page's 12-h NowCast; as the value of the current hour 1–3 h later it caught
  significantly more hours above 37.5 with no larger false-alarm share and no larger RMSE (31 Oct–5 Dec, 70–170 thousand pairs,
  day-block bootstrap). The next 6 h stay the page's values. Only a
  0.05° cell (about 5 km) of the location is stored (owner's choice). The VAPID private key lives in the Cloudflare KV namespace
  (`push:vapid`, made by the first run), never in the repository, a log or chat. The page's test button was removed (owner, 3 Dec 2026); `/api/push` still accepts
  a test request (`functions/_webpush.js`, Web Crypto) only for a subscription already stored, at most 5 a day.
  My places (up to 10) get the same alerts with their names (table `push_place`, a 0.05° cell and the name; owner, 3 Dec 2026).
- Home-screen widget (owner, 12 Dec 2026): `scripts/widget.mjs` (step "Widget data", before the deploy) asks the built page in headless
  Chrome for the Home number at every 0.025° cell of the Thai districts (`window.SEAHAF_widgetGrid`, using `heroVals`, the one copy the
  Home view uses too; this hour and the next 3) and writes `_site/data/widget/` tiles; `/api/now` (`functions/api/now.js`, `_widget.js`) answers with one cell;
  the iPhone widget is a Scriptable script (`assets/sea-haf-widget.js`, steps on `widget.html`). Don't compute the widget's value
  anywhere but the page; the location is rounded to the cell on the phone and not stored. The Home view reads its PM2.5 (number, strip,
  chart, day cards) and the district of "my location" at the same cell centre (`widgetCell`), so Home and the widget show the same number.
  While the forecast is still loading, Home shows that cell's `/api/now` value with its run time (`quickNow`, owner 13 Dec 2026); the full data replace it.
- Feedback form and announcements (owner, 9 Dec 2026): `cloudflare/pages/functions/api/contact.js` stores a viewer's message in D1
  (table `contact`) and e-mails it to the owner through Resend (Pages secrets `RESEND_API_KEY`, `FEEDBACK_TO`, set by
  `cloudflare-setup.yml` from the GitHub secrets of the same names); the owner's address stays out of the page and the repository.
  `api/announce.js` keeps the announcements in KV, written on the dev page (EXPORT_TOKEN); the page shows them as text only.
- Sky webcams (owner, 29 Dec 2026): Windy Webcams API v3, free tier, only through `cloudflare/pages/functions/api/webcams.js` (Pages secret
  `WINDY_WEBCAMS_KEY`; without it the page shows nothing of webcams). Keep Windy's terms: their line under every picture, every picture linked to
  its player (Windy's embed, opened inside our page, `camPlay`; owner, 30 Dec 2026) or its page, no copy of a picture stored or committed, no automatic reading of the pictures. Picture links die after 10 minutes, so answers are kept 8
  minutes from the moment Windy gave them (`fetchedAt`). For the eye only: no value, check or forecast uses them.
- Extra low-cost sensors, silent test (owner, 12 Dec 2026): `scripts/extrasensors.mjs` fetches the AirGradient sensors of the AirGradient map
  service that are not in the station list (more than 0.2 km from every station; source AirGradient only, CC BY-SA 4.0) and the outdoor
  Sensor.Community sensors (ODbL), in the CAMS run only. They pass the same 30-day neighbour check as the low-cost sensors, are logged
  (`extra-*.csv`) and go into a log-only copy of the map correction (`mapx-*.csv`, the LOO RMSE beside the live one in the run log).
  Nothing is published and no correction uses them. After about 2 weeks of mapx logs, compare with map-*.csv at the reference monitors
  (RMSE, high hours caught, false-alarm share); using them goes to the owner. Sources that do not allow API access (DustBoy, AirBKK,
  Clarity, CNEMC, ...) are not fetched from the map service; DustBoy needs its own key.
- Where the fire smoke comes from, a test (owner, 30 Dec 2026): `scripts/smokeorigin.mjs` (CAMS run, every 3 h) runs the page's smoke model with 5 days of
  fires and winds, tagged by the country of the fire (`opts.maxAgeH` in the MODEL block; the forecast keeps 72 h and 2 days). `data/smoke-origin.json` is shown in the
  place card of the public redesign and the developer page (owner, 30 Dec 2026), marked as a test until it is judged: keep the mark and the note under it; `smo-*.csv` (daily, hourly reference monitors) and `smw-*.json` (winds of each UTC day) are the logs. Nothing of the forecast,
  the assimilation or the map uses it. It is the share of the fire smoke, never call it the share of PM2.5. Judge in the burning season (Feb-Apr 2027) with
  `node scripts/smokeorigin.mjs --score` and `--cwt` on the history logs: modelled smoke must follow the measured PM2.5 and the main source must agree with PSCF / CWT;
  the logs keep 35 days, so judge once a month and report to the owner, who decides whether the test mark goes or the card does. By country only, not by province (owner, 30 Dec 2026).
  `scripts/smokebayes.mjs` (owner, 30 Dec 2026) is a Bayesian inversion run by hand on the same logs: one factor per country on the modelled smoke, from the
  measured PM2.5, with a 90 % range. Silent: its factors go nowhere (not the page's shares, not the forecast) until it describes left-out days better in the
  burning season and the owner agrees. Don't loosen its minimum of smoky days (`MIN`) or its priors to get an answer.
- PM2.5 that is not fire smoke, and local or carried in, a silent test (owner, 31 Dec 2026): `scripts/pmsource.mjs` (CAMS run, once a day) logs one row per hourly
  reference monitor and Thai day in `data/history/src/pmsrc-YYYY-MM.csv`; the name holds no day on purpose, so the 35-day clean-up leaves it (the winter is the
  baseline for the burning season). Report by hand: `node scripts/pmsource.mjs <history> [YYYY-MM] [station id]`. The difference holds every error of the modelled
  smoke; the regional local share depends on the definition of the background, so compare stations and never quote it as a finding; CBPF is a frequency, no share
  and no country. Judged with the smoke origin (28 Feb, Mar, Apr 2027); anything on the page goes to the owner.
- Sensors left out by hand (`CFG.excludeStations`, owner 12 Dec 2026): `scripts/exclsensors.mjs` logs their raw hourly OpenAQ values (an Air4Thai station, `a4t:…`: its Air4Thai hourly value) beside the
  reference monitors within 30 km (`excl-*.csv`, CAMS run) and reports the last 14 days once a day in the run log. Logging only;
  putting a sensor back is the owner's call.
- Skip list (owner, 21 Dec 2026: "แก้ไขทุกจุดตามหลักทางวิทยาศาสตร์ได้เลย"): `scripts/skiplist.mjs` with `scripts/skiplist.json` is the one list of measured station-hours that every PM2.5 gate,
  fit, learning set and score leaves out: each sensor of `CFG.excludeStations` with the period its readings were wrong, and the hours the run's own checks decided
  against (QC log `qc-*.csv`). Adding an id to `CFG.excludeStations` means adding its period to `skiplist.json` in the same PR (first wrong hour, from its logs;
  the test fails otherwise); a sensor put back gets its period closed (`to`), not deleted. A new script that pairs logged forecasts with the obs / a4t logs calls
  `applySkip` on its measured values (tested); no model-only or script-only skip rules. `exclsensors.mjs` is not filtered: it watches these sensors.
- OpenAQ late hours (owner, 21 Dec 2026): `scripts/oaqlate.mjs` asks OpenAQ for the hour a station's newest reading skipped (only the
  hour directly before it; a reply is used only when it also holds the newest reading), in the CAMS run, at most `CFG.budget.lateMin`
  minutes. The value goes through the same spike rule, into `state.obsHist` and `obs-*.csv` at its own time, and into the Kalman filters
  before the newest reading; SILAM / GEOS-FP take the CAMS run's values (`state.oaqLate`). Don't widen it to older hours (the station
  history of the corrections assumes a value is known one hour later) and don't drop the newest-reading check.
- Observed visibility and fog (owner, 11 Dec 2026): `scripts/synop.mjs` reads the 3-hourly SYNOP reports of the weather stations (WMO block 48)
  from Ogimet (one request an hour, no key; positions in `data/static/synop-stations.json`), writes `data/visibility.json` (published; the home
  view and the point sheet show the nearest station within 50 km with its name (Thai names of the Thai stations in the station file), distance and time; the weather card of the point sheet says fog when a station within 30 km reported fog in the last 3 h) and logs `synop-*.csv` on the history branch. These are
  observations at a station, never spread over the map. A visibility estimate from PM2.5 and a fog forecast are not made yet: both are
  to be tested against these logs first and go to the owner.
- Upper-air soundings, silent test (owner, 12 Dec 2026): `scripts/sounding.mjs` reads the radiosonde reports (TEMP) of the stations
  in and around the map from Ogimet (one request per station in the runs of 02-03 and 14-15 UTC; Ogimet keeps only about 2 days, so
  there was no archive to backtest on). In Dec 2026 only Chiang Mai, Ubon Ratchathani and Prachuap Khiri Khan sent real soundings in
  Thailand, mostly at 00 UTC (07 local). It logs `sond-*.csv` (the lowest inversion, the parcel mixing height, the θ gradient of the
  lowest 500 m, the ECMWF BLH the pipeline used for the same place and hour, and the levels to 500 hPa). Logging only; after 4-6 weeks
  (within the 35 days the history branch keeps) test whether the ECMWF BLH error goes with the morning PM2.5 forecast errors at the
  stations nearby; any use goes to the owner.
- Heat index (owner, 11 Dec 2026): page only (`heatIdx`, `HEAT_LV` in index.html): NWS Rothfusz from temperature and humidity in the Thai
  levels (27 caution, 33 extreme caution, 42 danger, 52 extreme danger). Measured at an Air4Thai station within 25 km, else the page
  temperature (0.025°, weather ML) with ECMWF humidity; home tile, daily highest in the day cards, sheet tile and table column. Backtest
  4–11 Dec 2026: extreme caution+ caught 90–92 % with about 20 % false alarms, danger+ 84–85 % false alarms, so a forecast danger level
  carries a note. Retest in the hot season (Mar–May) before dropping the note or using the humidity candidate. The page humidity is RH at the 0.025° temperature (ECMWF dew point kept; backtest 4–11 Dec 2026: RMSE 10.0–10.5 % vs 11.6–12.2 %), but the heat index and the chat fog verdict keep the ECMWF RH (`rhE`): with the new RH the heat index caught fewer hot hours (owner, 11 Dec 2026: keep as is).
- Main site: https://sea-haf.pages.dev (Cloudflare Pages); the GitHub Pages backup was switched off (owner, 3 Dec 2026). Public page is `/` (redesign), the original layout is `/classic.html`, the developer page `/dev.html`.
- The redesign's glass menu frames: styles in `index_modern.html` ("Glass menu frames"), motion in `glass/nav.mjs`, WebGL2 water
  (wide layout only) in `glass/water.mjs`, wired by `glass/boot.mjs`; the workflow publishes these three to `_site/glass/`.
  Run `node --test glass/*.test.mjs` after changing them. Text on the glass must keep >= 4.5:1 in both themes.

## Scheduled work

- **Rain-blend refit, monthly** (1st of the month, 08:51 Bangkok, a scheduled task in Claude Code): run `scripts/fit_rain_blend.py`
  on the `history` branch logs (the last ~35 days), set `CFG.rainBlend` exactly from its output if it changed, PR, merge and
  check the run. First fit 8 Nov 2026 (15 Oct - 8 Nov): kept 1-2 h, 3-48 h on ECMWF. Refit 1 Dec 2026 (27 Oct - 1 Dec): the same leads, weights slightly changed. Refit 1 Jan 2027: no change.
  Run it with `--base ecpr` too (the rain the page shows): a lead is added only when it is kept on both (1 Jan 2027: 3 h passed on the
  Open-Meteo rain but caught 144 vs 167 rain hours on the page's). Expect weights to return with the rainy season.
- **Fire input for SILAM / GEOS-FP, retest in the burning season** (15 Feb 2027, a scheduled task in Claude Code): run
  `analysis/fire_input_test.py` on the `history` branch logs for `silam` and `geos`. First run 20 Nov - 3 Dec 2026 (SILAM): no
  better, and only 412 test pairs with fire smoke >= 1 µg/m³, so not a judgement of the burning season. Report to the owner; any
  change to the fire step of these models is the owner's call.
