// Hourly update for SEA-HAF, the Southeast Asia Hybrid Air-quality Forecast (formerly Hotspot Smoke Watch).
// Runs in GitHub Actions (Node 20+, no dependencies; the workflows run Node 22). Reads keys from env:
//   OPENAQ_API_KEY (required), FIRMS_MAP_KEY, IQAIR_API_KEY (optional), GSMAP_USER / GSMAP_PASS (through gsmap.mjs, optional)
// and the settings HSW_MODEL (=silam / =geos for the SILAM and GEOS-FP runs), HSW_DATA (their data folder), HSW_HTTP_CACHE (replies shared by the runs)
// Writes:
//   data/latest.json   – what the web page reads
//   data/state.json    – Kalman filter state, station list, cached CAMS forecast
//   data/static/elev.json – terrain elevation grid (built once)
//   data/met.json      – ECMWF IFS HRES meteorology on nested grids (refreshed every 12 h, CFG.met.refreshH)
//   data/history/YYYY-MM/obs-YYYYMMDDTHH.csv, fcst-YYYYMMDDTHH.csv – for verification (committed)
//   none of latest/met/state/runlog/verify JSON is committed: latest, runlog and verify are published with the site (met.json as its
//   compact copy met-web.json; state.json is not published), and latest, met, state and verify are carried between runs in the Actions cache
import fs from 'node:fs/promises';
import { mergeStations } from './stationlist.mjs';
import { PMNOW, errNow, nowcastSeries, storeForecast, pmNowCheck } from './pmnow.mjs';
import { warnScore } from './warnscore.mjs';
import { skipLine } from './skiplist.mjs';
import { DIURNAL, diurnalCheck, loadRows as diurnalRows, fitAt as diurnalFit, applyShape } from './diurnal.mjs';
import path from 'node:path';
import { buildDEM, sampleGrid } from './dem.mjs';
import { regressionKriging, krigeField, clampAux } from './rk.mjs';
import { fetchMet, sampleMet, packMet, packTraj, MET_MODEL } from './met.mjs';
import { updateRadar, scoreRadar, mergeRadarIntoMet, nowcast as radarNowcast, webRadar, radarAt, radarDay, rainDiag, diagFactorAt, persistAt } from './radar.mjs';
import { updateGsmap, mergeIntoMet, webRain, GSCFG } from './gsmap.mjs';
import { fetchGauges, scoreGauges, faultyInLogs, gsmapAt, rainFactor } from './thaiwater.mjs';
import { updatePardig, obsRain } from './pardig.mjs';
import { dropSpikes, isSpike, latestCheck, resetAfterSpikes, neighbourSpikes, stuckNow, flatNow, rememberSeen, STUCK, SPIKE } from './obsqc.mjs';
import { judgeDays, loadA4tw, loadEcLead1, wxqcDrop, cleanWx, prune as wxqcPrune, WXQC_REF, wxqcSeasonDrop } from './wxqc.mjs';
import { ENG2, ML2, NAMES2, loadObsHourly, rows2From, predict2, pmHighCheck, setClimatology, climFeatures } from './ml2.mjs';
import { climActive, climBlendSeries, persistW } from './climblend.mjs';
import { loadSilam, seriesAt } from './silam.mjs';
import { WXML, T2_NAMES, PR_NAMES, T2ENG, PRENG, t2Features, prFeatures, loadWxDataset, storeWxDay, loadWxSeason, RH_NAMES, WS_NAMES, RHENG, WSENG, rhFeatures, wsFeatures, wxCandCheck } from './mlwx.mjs';
import { downscaleT2, packDEM, T2CFG, t2SeaLevel, t2Bin, t2Down } from './t2down.mjs';
import { buildLandcover, landcoverAt, packLandcover, unpackLandcover } from './landcover.mjs';
import { loadModel } from './model.mjs';
import { loadEcpr, ecprAt, logCols } from './ecpr.mjs';
import { AIFS, loadAifsRuns, aifsMet, aifsAt, aifsBlockAt, CMP_HEADER as AIFS_CMP_HEADER } from './aifs.mjs';
import { scoreAifs } from './aifs_score.mjs';
import { assimilateFires, assimSummary } from './assim.mjs';
import { LOWCOST, scaleLowcost, updateDaily, lowcostQC } from './lowcost.mjs';
import { EXTRA, fetchExtra, updateExtra, extra24 } from './extrasensors.mjs';
import { lateWanted, fetchLate, lateLine } from './oaqlate.mjs';
import { updateLog as pmSourceLog } from './pmsource.mjs';
import { LOOK as SMO, SMO_HEADER, archiveWinds, smokeOrigin } from './smokeorigin.mjs';
import { EXCL, EXCL_HEADER, refreshMeta, sensorHours, pickHour, exclRows, parseExcl, summarize, fmtSummary, copiesOf } from './exclsensors.mjs';
import { loadDataset, dailyLearn, mlCorrection, mlActive, FEAT_COLS, storeDay, loadSeasonRows, MLCFG, setHindcastModel } from './ml.mjs';
import { updateIqair, forPage as iqairForPage } from './iqair.mjs';
import { updatePmMean } from './pmmean.mjs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

// ------------------------------------------------------------------ config
const CFG = {
  // area for stations, hotspots and the corrected PM2.5 grid [W,S,E,N]
  bbox: [92.0, 5.5, 110.0, 24.5],
  gridBbox: [92.0, 5.5, 110.0, 24.0],  // covers every region in the page's drop-down
  gridStep: 0.5,                 // deg; keeps Open-Meteo calls inside the free tier
  camsRefreshH: 12,              // CAMS is issued twice a day; with the met pulls this stays under Open-Meteo's 10k/day free limit
  // CAMS days 4–5, SHADOW TEST (owner, 3 Dec 2026): CAMS is read to forecast_days=camsDays (6: the request day and 5 more), but the
  // page and every step of the pipeline keep the old horizon (the end of the third day after the request day, = forecast_days 4);
  // the hours after it are kept at the stations only (state.cams.ext) and logged every 3 h as cams5-*.csv (same columns as climfc,
  // leads camsShadowLeads, F = raw CAMS hour mean with the station's fading Kalman bias, as the published series has at long leads).
  // Judged after 14 days against the hourly reference monitors: shown only if better than the station climatology on high hours
  // caught, false-alarm share and RMSE (the climatology blend included). Open-Meteo counts a location as one call up to 2 weeks of
  // data, so the longer series costs no more calls.
  camsDays: 6, camsPubDays: 4, camsShadowLeads: [72, 84, 96, 108, 120],
  met: { refreshH: 12,   // ECMWF HRES full runs are 00/12 UTC; 12 h keeps Open-Meteo use under the free daily limit
          grids: [ { name: 'north', bbox: [96.5, 14.5, 102.5, 21.5], step: 0.25 }, { name: 'domain', bbox: [92, 5, 110, 25], step: 1.0 } ] },
  stationRefreshH: 24,
  // time budget (min from the start of the run; the job is killed at 35, at 25 until 19 Dec 2026): optional blocks (radar frames, GSMaP/gauges, t2/weather ML)
  // are skipped once passed, so the essential forecast and the state are still written; the per-station OpenAQ fallback stops at fallbackMin.
  // lateMin: the most the recovery of an hour OpenAQ brought in late may take (scripts/oaqlate.mjs: about 255 requests at 1.05 s
  // after a late hour, 2 in an ordinary run); with a slow met refresh (12 min on 21 Dec 2026 05Z, that run about 22 min) still under 35
  budget: { optionalMin: 16, fallbackMin: 6, lateMin: 5 },
  maxStations: 700,              // reference monitors first, then low-cost sensors (the MSEA low-cost networks, e.g. AirGradient in Laos, need room)
  obsMaxAgeH: 3,                 // ignore station values older than this
  firmsSources: ['VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT'],   // S-NPP removed 1 Dec 2026: NASA ended its FIRMS products on 2 Nov 2026 (0 detections since)
  firmsDays: 2,                  // UTC today + yesterday: the hotspots the smoke model, the page's puff model, the cards and the alerts use
  // the map's hotspot layer can also show the last 48 h (owner, 9 Dec 2026): FIRMS is asked for firmsMapDays UTC days in the same
  // request, and the detections older than the firmsDays window go to hotspots.older in latest.json, drawn by the map only. The smoke
  // model's input stays the firmsDays window, so the forecast does not change. Log 16 Nov-8 Dec 2026: 9 % of the detections were seen
  // again at the same place (0.75 km) on a later overpass within 24 h, 14 % within 48 h (cropland 5 / 10 %, forest 18 / 21 %).
  firmsMapDays: 3,
  // shadow source (1 Dec 2026, logged only, never used by the smoke model or the page): MODIS Terra/Aqua, candidate to replace S-NPP;
  // Terra's morning pass is the one view VIIRS lacks. Archived once a day in hotm-YYYYMMDD.csv beside hot-YYYYMMDD.csv
  firmsShadow: ['MODIS_NRT'],
  // Kalman filter on log-ratio bias b = ln(obs+1) - ln(raw+1)
  // No cap on |b|: backtested 1 Jan 2027 (owner asked; logs 11 Nov - 1 Jan, 699,590 pairs at the hourly reference monitors, leads 1-48 h,
  // published series approximated). Caps of x2.0-x3.5 lost high hours and ETS; x7.4 changed RMSE at 1-6 h by 0.03 (9.618 -> 9.589) and nothing at 48 h.
  kf: { Q: 0.02, R: 0.15, P0: 0.5, maxGapH: 48 },
  // slow station bias: removed from the innovations of the fire-emission assimilation so that only the episodic, fire-driven part
  // of the CAMS error is attributed to fires. With these constants the steady gain is 0.11: a memory of about 9 fire-free hours.
  // A memory of about two weeks (Q 1.3e-6, gain 1/336 per hour) was run as a logged-only shadow from 29 Nov to 17 Dec 2026 and was
  // not taken (owner's rule of 29 Nov): forecasts issued 2-16 Dec at the hourly reference monitors, leads 1-48 h, 193,660 station-
  // hours, 15 Thai days: hours above 37.5 caught 14,900 vs 14,910 of 39,240 (difference -10, 95 % day-block bootstrap -19 to -2),
  // false-alarm share 46.3 % both, RMSE 14.159 vs 14.157 µg/m³. Kept at Q 0.002.
  kfSlow: { Q: 0.002, R: 0.15, P0: 0.5, maxGapH: 168 },
  assimilate: true,              // fire-emission assimilation; both pages forecast with it (the developer page can switch it off)
  biasLeadEfoldH: 48,            // bias correction fades with lead time
  // map: correction on a 0.025° grid from reference monitors + quality-checked low-cost sensors (2024–26 hindcast: leave-one-out RMSE
  // 10.9 → 10.6 µg/m³ at reference monitors, 23.5 → 19.3 at low-cost sensors vs reference monitors only on 0.1°; manuscript Section 5.6)
  // regression kriging; residual grid and DEM resolution, cell declustering of the regression (0.25° ≈ 28 km cells)
  rk: { residStep: 0.025, coarseStep: 0.1, demStep: 0.05, minStations: 15, K: 16, declusterDeg: 0.25, lowcost: LOWCOST },
  mlField: 0.1,                  // deg; grid of the learned map correction (kriged station corrections, every 3 h to MLCFG.applyMaxLeadH = 24 h)
  logLeads: [1, 3, 6, 12, 24, 48],
  // Pull of long-lead forecasts toward the station climatology (data/static/pm-clim.json): ln(B+1) = (1−w)·ln(F+1) + w·ln(C+1),
  // w by lead, separately for CAMS and SILAM. Zero (no effect) until scripts/fit_clim_blend.mjs has been run on the climfc-*.csv
  // logs below (about 2 weeks; data/history for CAMS, data/history/silam for SILAM) and its weights pasted here unchanged. The
  // fit keeps a weight only where it catches at least as many hours above 37.5 µg/m³ with no larger false-alarm share; don't hand-tune.
  // Applied by scripts/climblend.mjs to the published series of the hourly reference monitors (not to the map, and not to the logs).
  // While the long-lead correction ll is published (scripts/longlead.mjs, owner 17 Dec 2026: the CAMS series of the same monitors at
  // 36-72 h, blended over 24-36 and 72-84 h), climBlend.cams stays zero at 24-84 h: both would correct the same low bias, and the
  // blend's fit ran on the forecast without ll. longlead.mjs publishes nothing in a run that logged an active climatology blend.
  climBlend: { cams: [[24, 0], [36, 0], [48, 0], [60, 0], [72, 0], [84, 0]],   // CAMS: fit_clim_blend.mjs, refit 9 Dec 2026 (logs 21 Nov-9 Dec): all zero (first fit 5 Dec, refit 8 Dec)
               silam: [[24, 0], [48, 0], [72, 0], [96, 0], [120, 0]], geos: [[24, 0], [48, 0], [72, 0], [96, 0], [120, 0], [240, 0]] },
  climLogLeads: [24, 36, 48, 60, 72, 84, 96, 108, 120],   // h; logged every 3 h at the hourly reference monitors (climfc-*.csv)
  // Air4Thai stations on OpenAQ report PM2.5 as a 24-h running mean, not hourly values (verified on Jan–Apr 2026: flat daily cycle,
  // mean hour-to-hour change 0.4 µg/m3); their correction and kriging therefore compare like with like (24-h means)
  avg24Providers: ['Air4Thai', 'Air4Thai · Bangkok (BMA)'],
  // Thailand: hourly PM2.5 straight from the Pollution Control Department (Air4Thai); these replace the OpenAQ copies of the
  // same monitors (24-h means). Their server sends an incomplete certificate chain, so the workflow adds Let's Encrypt's
  // intermediates (scripts/certs/air4thai-chain.pem, chaining to ISRG Root X1) through NODE_EXTRA_CA_CERTS.
  // The file holds every current Let's Encrypt intermediate (YR1-3, YE1-3; letsencrypt.org/certificates): on 29 Dec 2026 a renewed certificate came
  // from another one than before and all Air4Thai readings stopped (UNABLE_TO_VERIFY_LEAF_SIGNATURE).
  // If Air4Thai cannot be reached when the station list is rebuilt, the OpenAQ copies are used as before.
  a4t: { list: 'https://air4thai.pcd.go.th/services/getNewAQI_JSON.php', hist: 'https://air4thai.pcd.go.th/webV2/history/api/data.php',
         dedupKm: 1.0, chunk: 40, retryH: 3, types: ['GROUND', 'BKK'] },   // BKK = Bangkok Metropolitan Administration network (not in the hourly history service: read from the
  // live feed, which gives the 24-h mean used for the AQI, so they are handled like the 24-h-mean stations); MOBILE units left out
  stationListVer: 10,             // bump to force a rebuild of the station list on the next run
  // sensors left out of the station list by hand (owner, 8 Dec 2026), each with the evidence: faults the automatic checks
  // (spike, neighbour, stuck-at-zero, low-cost QC) do not catch because they read plausible values most hours, so their station
  // forecasts (Kalman, learning) followed the fault. Remove an id once the sensor is repaired and agrees with its neighbours again.
  // An OpenAQ location id, or an Air4Thai station as a4t:<code>. The list is rebuilt once a day: bump stationListVer with a change here.
  // With a new id, add the period its readings were wrong to scripts/skiplist.json (owner, 21 Dec 2026): the rows it logged before it
  // was left out stay in the windows of the gates, fits and scores otherwise (scripts/skiplist.test.mjs fails without it).
  // An Air4Thai station also needs its place in excludePos below (tested).
  excludeStations: {
    '1236013': 'AirGradient, Some-Ngam, Lampang: daily median 105-143 ug/m3 since 30 Nov (52-64 on 14-18 Nov) against 19-24 at the 4 reference monitors within 40 km; peaks 599 and 893',
    '6301503': 'AirGradient, Ban Doi Chang, Chiang Rai: daily median 0.3-1.1 ug/m3 on 6-8 Dec (2-4 on 2-3 Dec) against 15-23 at the reference monitor within 40 km',
    '3510962': 'AirGradient, Viengthong, Bolikhamxai (Laos): daily median 0-2 ug/m3 every day 25 Nov - 8 Dec, dry season; Kalman bias -1.9 (forecast 0.2-0.7)',
    '5551122': 'AirGradient, 7-eleven, Chiang Mai (18.944, 98.943): fell from 34 to 2-5 ug/m3 during 15 Dec and stays at 0-10 (daily median 2-3 on 16-18 Dec) against 18-36 at the 14 sensors within 15 km (it agreed with them before, ratio 1.0) and 18-21 at Air4Thai 35t 12 km away; Kalman bias 0.1 -> -1.9 in 3 days',
    // an Air4Thai reference monitor (daily check, 15 Dec 2026, under "Act on abnormal findings"): a level that lasts is kept by the neighbour
    // spike check by design, and 182, 183, 182 ... is not one repeated value for the stuck-at-a-value check
    'a4t:47t': 'Air4Thai 47t, Nakhon Ratchasima: back after 4 silent hours on 14 Dec 13Z at 169 ug/m3 (16-18 before; highest of the 35 days before 51), then 182-185 in each of the 12 hours reported to 15 Dec 03Z, day and night alike; AirGradient 5851170 62 km away 35-41 (66 at most), CAMS 8-17; no reference monitor within 60 km; Kalman bias +2.7 (x15), station forecast 88-255',
    // an Air4Thai reference monitor stuck at one value (daily check, 27 Dec 2026, under "Act on abnormal findings"): the stuck-at-a-value check
    // (flatNow) reads the Air4Thai history of each run, and Air4Thai itself took the repeated hours out of that history a few hours later
    // (3 of them left in the run of 27 Dec 05:28Z), so the run of identical values never reached STUCK.flatH there while every run used the newest 21 (since 28 Dec the check counts the values as first seen)
    'a4t:17t': 'Air4Thai 17t, Phra Pradaeng, Samut Prakan: exactly 21 ug/m3 in each of the 27 hours it reported from 26 Dec 01Z to 27 Dec 05Z (20 in a row at the end; longest run of one value in the 25 days before: 3 h; 24-h standard deviation 7.6 as a rule, never below 3.1), while Air4Thai 08t 2 km away went 13-31, 16t 3-27 and 18t 15-46',
    // an Air4Thai reference monitor reading far too low since it came back from an outage (daily check, 28 Dec 2026, under "Act on abnormal
    // findings"): a level that lasts is no spike, and the values still move, so neither the spike nor the stuck checks can see it
    'a4t:31t': 'Air4Thai 31t, Field Crop Research Center, Rayong: silent 20 Dec 06Z - 22 Dec 17Z, back at 0.3-0.5 of its neighbours: daily median 10.5, 8.5, 9, 6, 10 ug/m3 on 24-28 Dec against 18-37 at Air4Thai 29t (4 km), 74t (6 km) and 30t (12 km) and 22 at AirGradient 2847196 (10 km); median ratio to the reference monitors within 30 km 0.42 over 25-28 Dec (72 h), 1.11 over 1-19 Dec',
    // an Air4Thai reference monitor that reads 0-2 ug/m3 in a third of its hours (daily check, 29 Dec 2026, under "Act on abnormal findings"):
    // the zeros come one to a few at a time between plausible values, so the stuck-at-zero rule (0.5 or less, hours in a row) and the neighbour
    // spike check (it looks for values far above the neighbours) do not see them, and its Kalman bias went from +0.2..+0.8 to -0.4..-1.6
    'a4t:84t': 'Air4Thai 84t, Samut Songkhram Health Office: 0-2 ug/m3 in 94 of the 251 hours it reported from 18 Dec 18Z to 29 Dec 04Z (none in the 426 hours of 1-18 Dec) while the reference monitors 26t (25 km) and 27t (29 km) read 21-74 in those hours; its other hours fell too: median ratio to 26t/27t 0.72 (1.05 on 1-18 Dec), to AirGradient 5482624 7.5 km away 1.01 (1.67 before); station forecast 27 against 39 and 55 at 26t and 27t',
    // an Air4Thai reference monitor reading about a sixth of everything around it (daily check, 30 Dec 2026, under "Act on abnormal findings"): it still
    // moves through the day, so no stuck or spike rule sees it, and it has no reference monitor within 100 km for the neighbour checks; the haze of
    // 27-30 Dec, measured alike at every monitor and sensor around it, showed it. Its Kalman bias had gone to -1.57 (forecast 5 ug/m3 for Bueng Kan)
    'a4t:106t': 'Air4Thai 106t, Nong Bueng Kan Park, Bueng Kan: daily median 4, 6.5, 7 and 6 ug/m3 on 27-30 Dec (Thai days) against 18.5-54 at the 4 nearest reference monitors (82t Nong Khai 112 km, 91t Udon Thani, 90t Sakon Nakhon, 88t Nakhon Phanom: ratio to their median 0.2, 0.3, 0.2, 0.1) and 37-55 at the sensors 6 km (OpenAQ 3561013) and 49 km (3478631) away; the map without it gave 46-48 at its place (leave-one-out, 29-30 Dec 05Z) where it read 8, and with it 25-26 at the sensor 6 km away that read 40-46; its temperature sensor is left out by the weather check as well',
  },
  // where the Air4Thai stations above stand: the 1-km rule finds OpenAQ copies by the Air4Thai list, which holds no such station when it cannot be read or
  // when the station has no value at that moment (31t, 22 Dec 2026: silent, and its copy OpenAQ 225603 was in the list), so their copies
  // (OpenAQ reference monitors within a4t.dedupKm) are taken out by these places (owner, 28 Dec 2026)
  excludePos: { 'a4t:47t': [14.979537, 102.098335], 'a4t:17t': [13.652141, 100.531805], 'a4t:31t': [12.735183, 101.13565], 'a4t:84t': [13.428581, 100.024664], 'a4t:106t': [18.362, 103.6598] },
  // station 24-h forecast = w(L)·persistence + (1−w(L))·corrected forecast: weights, their fit and the northern fire belt in PERSIST24
  // (scripts/climblend.mjs, shared with the steps that move the 24-h mean after this program)
  // rain forecast, the PM2.5 way (scripts/radar.mjs rainDiag; page rainBlend): weights by lead (h) of the members blended with ECMWF on
  // ln(R + 0.2): ECMWF read shiftH later (timing), ECMWF × the 72-h radar/ECMWF factor (amount), the radar of the same hour on the
  // latest observed day (diurnal persistence), and the radar nowcast (fitted weights replace the page's provisional ones; null = page
  // default). Fitted with scripts/fit_rain_blend.py on rainfc-*.csv against the gauge-adjusted radar, refit 1 Dec 2026 on 27 Oct - 1 Dec
  // 2026 (307k station-leads, 18.6k wet hours; first fit 15 Oct - 8 Nov), checked leaving one week out; a lead is kept only if it lowers
  // the error, catches at least as many rain hours and adds no false alarms. Kept: 1-2 h (left-out weeks, rain hours caught 892 vs 510 at
  // 1 h, 602 vs 518 at 2 h; false alarms 39 % vs 79 %, 48 % vs 77 %). 3-48 h stay on ECMWF: there the blend caught 15-35 % fewer rain
  // hours. Refit monthly; expect more leads back in the rainy season.
  // Refit 1 Jan 2027 (27 Nov - 1 Jan, 8.2k wet hours): weights left as they are. 3 h passed on the Open-Meteo rain (139 vs 135 rain hours
  // caught) but not on the open-data rain the page shows (--base ecpr: 144 vs 167), and the new 1-2 h weights scored as these do.
  rainBlend: { shift: [[1, 0.1], [2, 0.14], [3, 0], [6, 0], [9, 0], [12, 0], [18, 0], [24, 0], [30, 0], [36, 0], [42, 0], [48, 0]], amount: [[1, 0.0], [2, 0.0], [3, 0], [6, 0], [9, 0], [12, 0], [18, 0], [24, 0], [30, 0], [36, 0], [42, 0], [48, 0]], persist: [[1, 0.14], [2, 0.17], [3, 0], [6, 0], [9, 0], [12, 0], [18, 0], [24, 0], [30, 0], [36, 0], [42, 0], [48, 0]], nowcast: [[1, 0.73], [2, 0.51], [3, 0]] },
  // the same blend for AIFS ENS (developer page, TEST, owner 3 Dec 2026: same methods, other input): zero until fit_rain_blend.py
  // --base aifs has been run on enough logged AIFS rows (rainfc aifs_* columns, from 4 Dec 2026); nowcast null = the page's provisional weights
  rainBlendAifs: { shift: [[1, 0], [48, 0]], amount: [[1, 0], [48, 0]], persist: [[1, 0], [48, 0]], nowcast: null },
  rainLogLeads: [1, 2, 3, 6, 9, 12, 18, 24, 30, 36, 42, 48],   // leads (h) logged every 3 h at the hourly stations
};
const PM25_ID = 2; // OpenAQ parameter id for pm25
const blendW = persistW;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
// SILAM mode (scripts/silam_chain.mjs runs this same program a second time): HSW_MODEL=silam takes the SILAM forecast in the place
// of CAMS, so SILAM goes through every step CAMS does except the fire assimilation (switched off below: SILAM has its own fire
// emissions): Kalman filters, station forecasts, self-learning corrections, map correction, logs, with its own state, logs and
// outputs under HSW_DATA. Steps that do not depend on the PM2.5
// model (radar, observed rain, temperature, weather learning) are left to the CAMS run.
// GEOS-FP mode (HSW_MODEL=geos, TEST, developer page only; owner, 3 Dec 2026): the same, with the NASA GEOS-FP extracts of
// scripts/geosfp.mjs (10 days, 3-h means read as hourly) on their own 0.25° nodes. SIL is true in both modes ("not the CAMS run");
// MODEL / MNAME say which one.
const MODEL = ['silam', 'geos'].includes(process.env.HSW_MODEL) ? process.env.HSW_MODEL : 'cams', MNAME = { cams: 'CAMS', silam: 'SILAM', geos: 'GEOS-FP' }[MODEL];
const SIL = MODEL !== 'cams'; let SILRUN = null;
const DATA = SIL && process.env.HSW_DATA ? path.resolve(process.env.HSW_DATA) : path.join(ROOT, 'data');
if (MODEL === 'silam') { CFG.gridBbox = [92.0, 5.4, 110.0, 24.2]; CFG.gridStep = 0.2; }   // SILAM's own 0.2° nodes
if (MODEL === 'geos') { CFG.gridBbox = [92.0, 5.5, 110.0, 24.0]; CFG.gridStep = 0.25; }   // the 0.25° nodes of the GEOS-FP extracts
if (SIL) CFG.assimilate = false;   // no fire-emission assimilation for SILAM (decided 21 Nov 2026) or GEOS-FP: they carry their own fire emissions
// (the puff model's fire smoke itself is still computed for them: it is an input of the PM2.5 correction, as in the CAMS run; see 3d)
if (MODEL === 'geos') CFG.climLogLeads = [...CFG.climLogLeads, 144, 168, 192, 216, 240];   // GEOS-FP's days 6-10, so they can be judged and fitted (climBlend.geos to 240 h)
const now = Date.now();
const HOUR = 3600e3;
const RUNLOG = [];
// values masked in the log: the API keys (longer than 6 characters, so a short common string is never masked by mistake) and the
// GSMaP account and IQAir key whatever their length (a short user name must not reach the log either)
const SECRETS = [...[process.env.FIRMS_MAP_KEY, process.env.OPENAQ_API_KEY].map(k => (k || '').trim()).filter(k => k.length > 6),
  ...[process.env.GSMAP_USER, process.env.GSMAP_PASS, process.env.IQAIR_API_KEY].map(k => (k || '').trim()).filter(k => k.length > 0)];
const log = (...a) => { let line = a.join(' '); for (const k of SECRETS) line = line.split(k).join('***'); RUNLOG.push(line); console.log(new Date().toISOString().slice(11, 19), line); };

// ------------------------------------------------------------------ helpers
async function readJSON(p, dflt) { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return dflt; } }
async function writeJSON(p, o) { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p + '.tmp', JSON.stringify(o)); await fs.rename(p + '.tmp', p); }   // atomic: a run killed mid-write must not leave a truncated state.json for the cache
// days of the last 30 with no file in a training store (a failed save to the "mltrain" branch lost them while the day was
// already marked done in the state) are rebuilt with store(dayStart) from the logs on "history", kept 35 days; a day without
// verified rows stores nothing. base holds one folder per season; the weather store's own folder "wx" is not a season.
async function backfillStore(base, dayStart, store) {
  const seas = (await fs.readdir(base, { withFileTypes: true }).catch(() => [])).filter(e => e.isDirectory() && e.name !== 'wx').map(e => e.name);
  let n = 0;
  for (let d0 = dayStart - 30 * 864e5; d0 < dayStart; d0 += 864e5) {
    const dn = new Date(d0 + 7 * HOUR).toISOString().slice(0, 10).replace(/-/g, '');
    let have = false; for (const sea of seas) if (await fs.access(path.join(base, sea, `train-${dn}.csv.gz`)).then(() => true, () => false)) { have = true; break; }
    if (!have && await store(d0)) n++;
  }
  return n;
}
// The weather-ML rain experts are weighted by log error, which a correction can lower just by forecasting less rain everywhere
// (Oct-Nov 2026: the corrected rain caught 7 % of rain hours against 31 % uncorrected, at 0.26 of the observed total). So the
// rain correction reaches the page only while, over the last 14 verified days of the weather log (wxf, the candidate correction
// in pr_ml), it catches at least as many hours >= 0.5 mm/h of the gauge-adjusted radar (rainobs, a4t rows) as the uncorrected
// pr_fine, with no larger share of false alarms, on >= 2000 station-hours with >= 50 wet ones from >= 7 days (owner, 6 Dec 2026: the
// same minimum as wxCandCheck; on 5 Dec the AIFS check passed on about 1.5 days of rows, an untrained correction in a tie).
// Only hours valid before dayEnd count, as in wxCandCheck (10 Dec 2026): forecasts issued in the window reach up to 48 h past it, and
// the hours already observed of the running day were counted as one more day ("15 with rows" of 14), so on 10 Dec the AIFS check
// reached its 7 days with 6 verified days and 7 hours and passed in a tie (175 = 175 rain hours; no row changed sides of 0.5 mm/h).
// A correction that changes no row's side of 0.5 mm/h (diff = 0) does not pass (owner, 10 Dec 2026): such a tie says nothing about
// it, as the ensemble check (ensCheck) already requires rows that differ from CAMS.
async function rainDetectCheck(histDir, dayEnd, days = 14, prefix = 'wxf') {   // prefix: the source's weather log (wxf IFS, wxfai AIFS ENS; same columns)
  const from = dayEnd - days * 864e5, truth = new Map(), c = { n: 0, wet: 0, hit_f: 0, hit_m: 0, fc_f: 0, fc_m: 0, diff: 0 }, dset = new Set();
  for (let d = from; d < dayEnd + 864e5; d += 864e5) { const td = thaiDate(d);
    const txt = await fs.readFile(path.join(histDir, td.slice(0, 7), `rainobs-${td.replace(/-/g, '')}.csv`), 'utf8').catch(() => '');
    for (const l of txt.split('\n')) { const v = l.split(','); if (v[1] === 'a4t' && v[10] !== undefined && v[10] !== '' && isFinite(+v[10])) truth.set(`${v[2]}|${v[0]}`, +v[10]); } }
  for (let t = from; t < dayEnd; t += HOUR) { const iso = new Date(t).toISOString();
    const txt = await fs.readFile(path.join(histDir, iso.slice(0, 7), `${prefix}-${iso.slice(0, 13).replace(/[-:]/g, '')}.csv`), 'utf8').catch(() => '');
    for (const l of txt.split('\n').slice(1)) { const v = l.split(','); if (v.length < 12 || v[9] === '' || v[11] === '') continue;
      const y = truth.get(`${v[2]}|${v[1]}`); if (y === undefined || !(Date.parse(v[1]) < dayEnd)) continue;
      const wet = y >= 0.5, f = +v[9], m = +v[11]; c.n++; c.wet += wet; dset.add(thaiDate(Date.parse(v[1])));   // Thai days, as the window is (UTC dates made 14 days read "15 with rows")
      if (f >= 0.5) { c.fc_f++; c.hit_f += wet; } if (m >= 0.5) { c.fc_m++; c.hit_m += wet; } if ((f >= 0.5) !== (m >= 0.5)) c.diff++; } }
  const fa = k => (c['fc_' + k] - c['hit_' + k]) / Math.max(1, c['fc_' + k]);
  return { days, ...c, nDays: dset.size, fa_f: +fa('f').toFixed(3), fa_m: +fa('m').toFixed(3), ok: c.n >= 2000 && c.wet >= 50 && dset.size >= 7 && c.diff > 0 && c.hit_m >= c.hit_f && fa('m') <= fa('f') };
}
// Observed rain of the page: PARDIG or GSMaP. Scored daily against the ThaiWater gauges of the last 14 days (rainobs gauge rows
// holding both, 0.1° cells; decided from 3 logged days): PARDIG stays the page's observed rain while it catches at least as many gauge rain hours (>= 0.5 mm/h)
// as GSMaP with no larger share of false alarms; otherwise GSMaP returns by itself. Until enough rows are logged (decided: false)
// PARDIG is used on the strength of the 9–15 Nov 2026 evaluation (scripts/pardig.mjs).
async function obsRainCheck(histDir, dayEnd, days = 14) {
  const c = { days, nDays: 0, n: 0, wet: 0, hit_g: 0, fc_g: 0, hit_p: 0, fc_p: 0 }, files = [];
  for (let d = dayEnd - days * 864e5; d < dayEnd; d += 864e5) { const td = thaiDate(d); files.push(path.join(histDir, td.slice(0, 7), `rainobs-${td.replace(/-/g, '')}.csv`)); }
  const bad = await faultyInLogs(files);   // stuck and isolated gauge readings (thaiwater.mjs)
  for (const f of files) { const txt = await fs.readFile(f, 'utf8').catch(() => '');
    const [head, ...lines] = txt.trim().split('\n'); if (!head) continue; const h = head.split(','), ix = k => h.indexOf(k);
    const iK = ix('kind'), iO = ix('gauge_mm'), iG = ix('gsmap_cell'), iP = ix('pardig_cell'), iT = ix('hour_end_utc'), iA = ix('lat'), iL = ix('lon'); if (iP < 0) continue; const n0 = c.n;
    for (const l of lines) { const v = l.split(','); if (v[iK] !== 'gauge' || v[iO] === '' || v[iG] === '' || v[iP] === '' || bad.has(`${v[iT].slice(0, 13)}|${v[iA]},${v[iL]}`)) continue;
      const wet = +v[iO] >= 0.5, g = +v[iG] >= 0.5, p = +v[iP] >= 0.5; c.n++; c.wet += wet;
      if (g) { c.fc_g++; c.hit_g += wet; } if (p) { c.fc_p++; c.hit_p += wet; } }
    if (c.n > n0) c.nDays++; }
  const fa = k => (c['fc_' + k] - c['hit_' + k]) / Math.max(1, c['fc_' + k]);
  const decided = c.nDays >= 3 && c.n >= 20000 && c.wet >= 300;   // one dry or odd day does not switch the page
  return { ...c, fa_g: +fa('g').toFixed(3), fa_p: +fa('p').toFixed(3), csi_g: +(c.hit_g / Math.max(1, c.wet + c.fc_g - c.hit_g)).toFixed(3), csi_p: +(c.hit_p / Math.max(1, c.wet + c.fc_p - c.hit_p)).toFixed(3),
    decided, pardigOK: decided ? c.hit_p >= c.hit_g && fa('p') <= fa('g') : true };
}
async function appendCSV(p, header, rows) {
  if (!rows.length) return;
  await fs.mkdir(path.dirname(p), { recursive: true });
  let exists = true; try { await fs.access(p); } catch { exists = false; }
  await fs.appendFile(p, (exists ? '' : header + '\n') + rows.map(r => r.join(',')).join('\n') + '\n');
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// HSW_HTTP_CACHE (a folder, set by the workflow): the CAMS run keeps every reply it got there and the SILAM run that follows reads
// them back, so both work from the same measurements and the data sources are asked once. A miss falls through to the network.
const HTTPC = process.env.HSW_HTTP_CACHE || '';
const httpFile = url => path.join(HTTPC, crypto.createHash('sha1').update(url).digest('hex'));
async function get(url, opt = {}, tries = 3, waitMs = 2000, timeoutMs = 60e3) {
  if (HTTPC && SIL && !opt.method) { try { return new Response(await fs.readFile(httpFile(url))); } catch { } }
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 429) { await sleep(5000 * (i + 1)); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      // the reply is kept for the SILAM run. Its body is read here, once, inside the retry: read from a copy with the error swallowed,
      // a download cut by the time limit left the reply unreadable and unretried ("Body is unusable", met refresh of 24 Nov 2026 07Z)
      if (HTTPC && !SIL && !opt.method) { const buf = Buffer.from(await r.arrayBuffer()); try { await fs.mkdir(HTTPC, { recursive: true }); await fs.writeFile(httpFile(url), buf); } catch { } return new Response(buf); }
      return r;
    } catch (e) {
      if (e.cause?.code && !e.message.includes(e.cause.code)) e.message += ` (${e.cause.code})`;   // e.g. ECONNRESET, UND_ERR_CONNECT_TIMEOUT
      if (i === tries - 1) throw e; await sleep(waitMs * (i + 1)); }
  }
  throw new Error(`HTTP 429 (rate limited) after ${tries} tries: ${url.split('?')[0]}`);
}
function km(a, b, c, d) { const p = Math.PI / 180, dl = (c - a) * p, dn = (d - b) * p;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin(dn / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); }
const inBox = (lat, lon, b) => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
const r1 = x => Math.round(x * 10) / 10;

// ------------------------------------------------------------------ OpenAQ
const OAQ = 'https://api.openaq.org/v3';
const oaqHeaders = () => ({ 'X-API-Key': (process.env.OPENAQ_API_KEY || '').trim(), Accept: 'application/json' });

async function oaqStations() {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const q = `bbox=${CFG.bbox.join(',')}&parameters_id=${PM25_ID}&limit=1000&page=${page}`;
    const js = await (await get(`${OAQ}/locations?${q}`, { headers: oaqHeaders() })).json();
    const res = js.results || [];
    for (const L of res) {
      const s = (L.sensors || []).find(s => s.parameter?.id === PM25_ID || s.parameter?.name === 'pm25');
      if (!s || !L.coordinates) continue;
      out.push({ id: L.id, sensor: s.id, name: L.name || `OpenAQ ${L.id}`, lat: L.coordinates.latitude, lon: L.coordinates.longitude,
        monitor: !!L.isMonitor, provider: L.provider?.name || '', country: L.country?.code || '', area: L.locality || '',
        last: Date.parse(L.datetimeLast?.utc || '') || 0 });
    }
    if (res.length < 1000) break;
    await sleep(1100);
  }
  return out;
}
// latest pm25 for many stations; try the one-call endpoint, fall back to per-location
async function oaqLatest(stations) {
  const bySensor = new Map(stations.map(s => [s.sensor, s]));
  const byLoc = new Map(stations.map(s => [s.id, s]));
  const vals = new Map();
  try {
    for (let page = 1; page <= 20; page++) {
      const js = await (await get(`${OAQ}/parameters/${PM25_ID}/latest?limit=1000&page=${page}`, { headers: oaqHeaders() })).json();
      const res = js.results || [];
      for (const m of res) {
        const st = bySensor.get(m.sensorsId) || byLoc.get(m.locationsId);
        const t = Date.parse(m.datetime?.utc || '');
        if (st && isFinite(m.value) && isFinite(t)) vals.set(st.id, { t, v: m.value });
      }
      if (res.length < 1000) break;
      await sleep(1100);
    }
    log(`OpenAQ latest (bulk): ${vals.size} stations`);
  } catch (e) { log('bulk latest failed:', e.message); }
  if (vals.size < stations.length * 0.3) {
    // OpenAQ down (HTTP 500 on every request, 7 Dec 2026 21-22Z): each failed request took 55 s with its retries, the three model
    // runs spent the 6-min budget each and the job was cancelled at its 25-min limit (no SILAM, GEOS-FP or AIFS ENS that hour).
    // So: stop after 3 failed requests in a row, and the SILAM / GEOS-FP runs take only the replies the CAMS run got minutes before
    // (HSW_HTTP_CACHE: the same measurements, the source asked once) instead of asking a server that has just failed again.
    const t0 = Date.now(); let failed = 0, skipped = 0;
    for (const st of stations) {
      if (vals.has(st.id)) continue;
      if (Date.now() - t0 > CFG.budget.fallbackMin * 60e3) { log(`OpenAQ latest (per location): stopped after ${CFG.budget.fallbackMin} min (time budget)`); break; }
      if (failed >= 3) { log('OpenAQ latest (per location): stopped after 3 failed requests in a row'); break; }
      const url = `${OAQ}/locations/${st.id}/latest`;
      if (HTTPC && SIL && await fs.access(httpFile(url)).then(() => false, () => true)) { skipped++; continue; }
      try {
        const js = await (await get(url, { headers: oaqHeaders() })).json();
        const m = (js.results || []).find(m => m.sensorsId === st.sensor);
        const t = Date.parse(m?.datetime?.utc || '');
        if (m && isFinite(m.value) && isFinite(t)) vals.set(st.id, { t, v: m.value });
        failed = 0;
      } catch (e) { failed++; log(`latest ${st.id}: ${e.message}`); }
      if (!(HTTPC && SIL)) await sleep(1100); // stay under 60 requests/min
    }
    if (skipped) log(`OpenAQ latest (per location): ${skipped} locations not read by the CAMS run, not asked again`);
    log(`OpenAQ latest (per location): ${vals.size} stations`);
  }
  return vals;
}

// ------------------------------------------------------------------ Air4Thai (Pollution Control Department, Thailand)
const thaiTime = s => Date.parse(String(s).trim().replace(' ', 'T') + '+07:00');   // their times are Thai local time (UTC+7)
const thaiDate = t => new Date(t + 7 * HOUR).toISOString().slice(0, 10);
async function a4tStations() {
  const js = await (await get(CFG.a4t.list, {}, 3, 3000)).json();
  return (js.stations || []).filter(x => CFG.a4t.types.includes(x.stationType || 'GROUND')).map(x => {
    const L = x.AQILast || {}, pm = +(L.PM25?.value ?? -1), bkk = x.stationType === 'BKK', last = pm >= 0 && L.date ? thaiTime(`${L.date} ${L.time || '00:00'}:00`) : 0;
    return { id: 'a4t:' + x.stationID, code: x.stationID, name: x.nameEN || x.nameTH || x.stationID, nameTH: x.nameTH || '', area: x.areaEN || '', areaTH: x.areaTH || '', lat: +x.lat, lon: +x.long,
      monitor: true, provider: bkk ? 'Air4Thai · Bangkok (BMA)' : 'Air4Thai', ...(bkk ? { feed24: true } : { hourly: true }), country: 'TH', last, pm: pm >= 0 ? pm : null };
  }).filter(s => isFinite(s.lat) && isFinite(s.lon) && inBox(s.lat, s.lon, CFG.bbox));
}
// hourly PM2.5 (µg/m³) for many stations between two Thai dates. Each value is the mean of the hour ENDING at its time stamp
// (the latest hour appears about 20 min after it closes). Returns Map code → [[t_utc_ms, value], …]
async function a4tHourly(codes, d0, d1) {
  const out = new Map();
  for (let i = 0; i < codes.length; i += CFG.a4t.chunk) {
    // PM2.5 plus the weather the PCD stations measure (wind 10 m, temperature, humidity); many stations report 0 / 360 / none
    // where the sensor is missing, so those are treated as missing. Each row: [t, pm25, {ws, wd, t2, rh} | null]
    const q = `stationID=${codes.slice(i, i + CFG.a4t.chunk).join(',')}&param=PM25,WS,WD,TEMP,RH&type=hr&sdate=${d0}&edate=${d1}&stime=00&etime=23`;
    const js = await (await get(`${CFG.a4t.hist}?${q}`, {}, 3, 3000)).json();
    if (js.result && js.result !== 'OK') throw new Error(`Air4Thai history: ${js.error || js.result}`);
    const num = x => (x == null || x === '' ? NaN : +x);
    for (const st of js.stations || []) {
      const rows = [];
      for (const d of st.data || []) { const v = num(d.PM25), t = thaiTime(d.DATETIMEDATA);
        if (!(isFinite(v) && v >= 0 && v < 1500 && isFinite(t) && t <= now + HOUR)) continue;
        const ws = num(d.WS), wd = num(d.WD), t2 = num(d.TEMP), rh = num(d.RH);
        const wsOK = isFinite(ws) && ws > 0 && ws < 40 && isFinite(wd) && wd >= 0 && wd <= 360, t2OK = isFinite(t2) && t2 > 5 && t2 < 50, rhOK = isFinite(rh) && rh >= 5 && rh <= 100;
        const w = wsOK || t2OK || rhOK ? { ws: wsOK ? ws : null, wd: wsOK ? wd : null, t2: t2OK ? t2 : null, rh: rhOK ? rh : null } : null;
        rows.push([t, v, w]); }
      const qc = dropSpikes(rows.sort((a, b) => a[0] - b[0]));   // an instrument's isolated spike (scripts/obsqc.mjs)
      for (const r of qc.dropped) { (out.dropped ||= []).push(`${st.stationID} ${new Date(r[0]).toISOString().slice(0, 13)}Z ${r[1]}`); (out.droppedAt ||= []).push({ id: 'a4t:' + st.stationID, t: r[0], v: r[1] }); }
      out.set(st.stationID, qc.kept);
    }
    if (i + CFG.a4t.chunk < codes.length) await sleep(800);
  }
  return out;
}

// ------------------------------------------------------------------ FIRMS
async function firmsHotspots() {
  const key = (process.env.FIRMS_MAP_KEY || '').trim();
  if (!key) { log('FIRMS_MAP_KEY missing, skipping hotspots'); return []; }
  const rows = []; firmsHotspots.ok = false;
  for (const src of CFG.firmsSources) {
    try {
      // FIRMS sometimes drops connections from cloud runners: 3 tries, 10–20 s apart, 20 s each (a hanging connection must not eat the run)
      const txt = await (await get(`https://firms.modaps.eosdis.nasa.gov/api/area/csv/${key}/${src}/${CFG.bbox.join(',')}/${Math.max(CFG.firmsDays, CFG.firmsMapDays || 0)}`, {}, 3, 10000, 20e3)).text();
      const lines = txt.trim().split('\n'); const head = lines[0].split(',');
      if (!head.includes('latitude')) { log(`FIRMS ${src}: unexpected reply: ${txt.slice(0, 120).replace(/\s+/g, ' ')}`); continue; }
      const ix = k => head.indexOf(k);
      for (const l of lines.slice(1)) {
        const v = l.split(',');
        const tm = String(v[ix('acq_time')]).padStart(4, '0');
        const t = Date.parse(`${v[ix('acq_date')]}T${tm.slice(0, 2)}:${tm.slice(2)}:00Z`);
        rows.push([+(+v[ix('latitude')]).toFixed(4), +(+v[ix('longitude')]).toFixed(4), r1(+v[ix('frp')] || 0), t,
          (v[ix('confidence')] || 'n').toLowerCase()[0], src.split('_')[1]]);
      }
      log(`FIRMS ${src}: ${lines.length - 1}`); firmsHotspots.ok = true;
    } catch (e) { log(`FIRMS ${src} failed: ${e.message}`); }
  }
  return rows;
}

// ------------------------------------------------------------------ CAMS via Open-Meteo
async function camsSeries(points, days = 4) {
  const out = []; let times = null;
  for (let i = 0; i < points.length; i += 100) {
    const c = points.slice(i, i + 100);
    const url = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${c.map(p => p[0].toFixed(3)).join(',')}` +
      `&longitude=${c.map(p => p[1].toFixed(3)).join(',')}&hourly=pm2_5&timeformat=unixtime&timezone=GMT&past_days=2&forecast_days=${days}`;
    let js = await (await get(url)).json(); if (!Array.isArray(js)) js = [js];
    for (const o of js) { if (!times) times = o.hourly.time.map(s => s * 1000); out.push(o.hourly.pm2_5.map(v => v == null ? null : r1(v))); }
    if (i + 100 < points.length) await sleep(12000); // ≤ 500 locations/min (free tier allows 600)
  }
  return { times, series: out };
}

// ------------------------------------------------------------------ Kalman bias
function kfStep(st, y, tObs, par = CFG.kf) {
  const { Q, R, P0, maxGapH } = par;
  if (!st || (tObs - st.t) > maxGapH * HOUR) st = { b: 0, P: P0, t: tObs - HOUR };
  const steps = Math.max(1, Math.round((tObs - st.t) / HOUR));
  let P = st.P + Q * steps;                 // predict (random walk)
  const K = P / (P + R);
  const b = st.b + K * (y - st.b);          // update
  P = (1 - K) * P;
  return { b, P, t: tObs, n: (st.n || 0) + 1 };
}
const correct = (raw, b, leadH) => Math.max(0, (raw + 1) * Math.exp(b * Math.exp(-Math.max(0, leadH) / CFG.biasLeadEfoldH)) - 1);
function interpT(times, arr, t) {
  const f = (t - times[0]) / HOUR; if (f < 0 || f > times.length - 1) return null;
  const i = Math.floor(f), a = f - i, x = arr[i], y = arr[Math.min(i + 1, arr.length - 1)];
  if (x == null || y == null) return x ?? y; return x + (y - x) * a;
}

// 24-h mean of an hourly series ending at time t (≥ 18 of 24 hours)
function mean24T(times, arr, t) { let s = 0, n = 0; for (let h = 0; h < 24; h++) { const v = interpT(times, arr, t - h * HOUR); if (v != null) { s += v; n++; } } return n >= 18 ? s / n : null; }
const isAvg24 = s => !s.hourly && CFG.avg24Providers.includes(s.provider);   // OpenAQ copies of Air4Thai: 24-h running means

// ------------------------------------------------------------------ main
async function main() {
  const T0 = Date.now(); let tPrev = T0, tLab = 'start', tAcc = [];
  const late = lab => { if (SIL) return true; const min = (Date.now() - T0) / 60e3, over = min > CFG.budget.optionalMin; if (over) log(`time budget: ${lab} skipped, ${min.toFixed(0)} min into the run`); return over; };
  globalThis.TIMER = lab => { const t = Date.now(); tAcc.push(`${tLab} ${((t - tPrev) / 1000).toFixed(0)} s`); tPrev = t; tLab = lab; if (lab === 'outputs' && process.env.GITHUB_ACTIONS) console.log(`::notice title=timing::${tAcc.join(' · ')}`); };
  if (!process.env.OPENAQ_API_KEY) throw new Error('OPENAQ_API_KEY is not set');
  const state = await readJSON(path.join(DATA, 'state.json'), {});
  state.kf ||= {}; state.kfSlow ||= {}; state.obsHist ||= {};
  // multi-year background of the monitors for the correction v2 (scripts/climatology.mjs, built once by hand: climatology.yml is workflow_dispatch only); v2 learning
  // restarts when its inputs change (the stored experts were fitted to the old input list), and its check then counts only
  // rows logged since
  { const nC = setClimatology(await readJSON(path.join(DATA, 'static', 'pm-clim.json'), null)); if (nC) log(`station climatology: ${nC} monitors`); }
  // hindcast expert of the PM2.5 correction (scripts/hindcast.mjs): trained on archived CAMS forecasts, so the CAMS run only
  if (!SIL && setHindcastModel((await readJSON(path.join(DATA, 'static', 'hc-model.json'), null))?.model)) log('hindcast expert loaded (data/static/hc-model.json)');
  if (state.ml2 && state.ml2.nFeat !== NAMES2.length) { if (state.ml2.weights) log(`PM2.5 correction v2: inputs changed (${state.ml2.nFeat ?? 35} -> ${NAMES2.length}), learning restarts`); state.ml2 = { nFeat: NAMES2.length, since: now }; }

  // 1. station list (daily)
  const a4tRetry = state.stations && !state.stations.some(s => s.hourly || s.feed24) && now - (state.a4tTried || 0) > CFG.a4t.retryH * HOUR;
  // SILAM mode takes the station list the CAMS run left in the state: it starts a few minutes later, so an age limit passed in
  // between made it rebuild the list for itself (and work on other stations than the CAMS run that hour); its copy is not kept
  if (!state.stations || (!SIL && (state.stationsCap !== CFG.maxStations || state.stationListVer !== CFG.stationListVer || now - (state.stationsAt || 0) > CFG.stationRefreshH * HOUR || a4tRetry))) {
    try {
      const all = await oaqStations();
      let fresh = all.filter(s => now - s.last < 7 * 24 * HOUR);
      { const n0 = fresh.length; fresh = fresh.filter(s => !CFG.excludeStations[String(s.id)]); if (n0 > fresh.length) log(`stations left out by hand (CFG.excludeStations): ${n0 - fresh.length}`);
        const cp = copiesOf(fresh, CFG.excludePos, CFG.a4t.dedupKm, km); if (cp.length) { fresh = fresh.filter(s => !cp.includes(s)); log(`OpenAQ copies of Air4Thai stations left out by hand: ${cp.map(s => s.id).join(', ')}`); } }
      state.a4tTried = now;
      try {
        const a4 = (await a4tStations()).filter(s => now - s.last < 7 * 24 * HOUR);
        if (a4.length < 20) throw new Error(`only ${a4.length} active stations`);
        // drop OpenAQ copies of the same monitors (any OpenAQ site within dedupKm of an Air4Thai station)
        const before = fresh.length, dropped = fresh.filter(o => a4.some(a => km(o.lat, o.lon, a.lat, a.lon) <= CFG.a4t.dedupKm));
        fresh = fresh.filter(o => !dropped.includes(o));
        log(`Air4Thai direct: ${a4.length} active stations; replaced ${before - fresh.length} OpenAQ copies`);
        // what the 1-km rule took out, by provider: reference copies, but also low-cost sensors (e.g. AirGradient) beside a monitor
        { const by = {}; for (const o of dropped) { const k = `${o.provider || '?'} (${o.monitor ? 'monitor' : 'low-cost'})`; by[k] = (by[k] || 0) + 1; }
          log(`OpenAQ sites within ${CFG.a4t.dedupKm} km of Air4Thai, left out: ${Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`); }
        // CFG.excludeStations may name an Air4Thai station (a4t:…): taken out here, after its OpenAQ copy went with the 1-km rule above
        { const n0 = a4.length, a4k = a4.filter(s => !CFG.excludeStations[s.id]); if (n0 > a4k.length) log(`Air4Thai stations left out by hand (CFG.excludeStations): ${n0 - a4k.length}`);
          fresh = a4k.concat(fresh); }
      } catch (e) { log(`Air4Thai station list unavailable (${e.message}); using OpenAQ copies of Thai monitors`); }
      fresh.sort((a, b) => (b.monitor - a.monitor) || ((b.hourly ? 1 : 0) - (a.hourly ? 1 : 0)) || (b.last - a.last));
      if (state.stations) { for (const s of state.stations) delete s.obs; state.prevStations = state.stations; }
      state.stations = fresh.slice(0, CFG.maxStations);
      state.stationsAt = now; state.stationsCap = CFG.maxStations; state.stationListVer = CFG.stationListVer;
      log(`stations: ${all.length} with pm25 in area, ${fresh.length} active, keeping ${state.stations.length}`);
    } catch (e) {
      if (!state.stations) throw e;
      log(`station list refresh failed (${e.message}); keeping the previous list`);
    }
  }
  // readings are attached fresh each run, so a station that stops reporting does not keep an old value
  for (const s of state.stations) delete s.obs;
  let stations = state.stations;

  // 2. CAMS forecast at stations + grid (every few hours)
  const g = CFG.gridBbox, step = CFG.gridStep;
  const nx = Math.round((g[2] - g[0]) / step) + 1, ny = Math.round((g[3] - g[1]) / step) + 1;
  const gridPts = []; for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) gridPts.push([g[1] + iy * step, g[0] + ix * step]);
  const stIds = stations.map(s => s.id).join(',');
  const gridKey = `${g.join(',')}|${step}`;
  if (SIL || !state.cams || now - state.cams.at > CFG.camsRefreshH * HOUR || state.cams.stIds !== stIds || state.cams.gridKey !== gridKey || (state.cams.ext && !state.cams.ext.grid)) {   // ext without grid: saved before the CAMS 5-day layer (once)
    const pts = stations.map(s => [s.lat, s.lon]).concat(gridPts);
    try {
      let times, series;
      if (SIL) {   // the newest SILAM runs (extracts of scripts/silam.py on the main history folder), at the stations and on its own grid
        SILRUN = await loadSilam(path.join(ROOT, 'data', 'history'), now, MODEL === 'geos' ? { keep: 2, maxAgeD: 3, log, prefix: 'geosfp' } : { keep: 3, maxAgeD: 4, log }); if (!SILRUN) throw new Error(`no ${MNAME} run extracted`);
        times = SILRUN.times; series = pts.map(([la, lo]) => seriesAt(SILRUN, la, lo));
      } else ({ times, series } = await camsSeries(pts, CFG.camsDays));
      state.cams = { at: now, times, stIds, gridKey, st: series.slice(0, stations.length), grid: series.slice(stations.length) };
      if (!SIL) {   // keep the published horizon as it was (forecast_days 4); the later hours go to the shadow log only (state.cams.ext)
        const end = Math.floor(now / 864e5) * 864e5 + CFG.camsPubDays * 864e5, cut = times.findIndex(t => t >= end);
        if (cut > 0) { const C_ = state.cams;
          C_.ext = { times: times.slice(cut - 1), st: C_.st.map(a => a.slice(cut - 1)), grid: C_.grid.map(a => a.slice(cut - 1)) };   // from the last published hour (the hour means need it); grid: the developer page's "CAMS 5 days" layer
          C_.times = times.slice(0, cut); C_.st = C_.st.map(a => a.slice(0, cut)); C_.grid = C_.grid.map(a => a.slice(0, cut)); } }
      log(`${SIL ? MNAME + ' loaded' : 'CAMS refreshed'}: ${pts.length} points × ${times.length} h`);
    } catch (e) {
      log(`${SIL ? MNAME + ' load' : 'CAMS refresh'} failed: ${e.message}`);
      const prevOK = state.cams && state.cams.gridKey === gridKey;
      if (prevOK && state.cams.stIds !== stIds && state.prevStations && state.prevStations.map(s => s.id).join(',') === state.cams.stIds) {
        stations = state.stations = state.prevStations; state.stationsAt = now - (CFG.stationRefreshH - CFG.a4t.retryH) * HOUR; state.a4tTried = now;   // go back to the list the old forecast matches; retry in retryH hours, not every hour (a rate-limited CAMS refetch would otherwise repeat hourly)
        log(`using the previous ${MNAME} forecast and the previous station list`);
      } else if (!prevOK || state.cams.stIds !== stIds) throw e;   // cannot continue without a forecast for these stations
      else log(`using the previous ${MNAME} forecast`);
    }
  }
  const C = state.cams;
  if (C.times[C.times.length - 1] < Math.floor(now / HOUR) * HOUR + 24 * HOUR) throw new Error(`${MNAME} forecast too old (ends ${new Date(C.times[C.times.length - 1]).toISOString()})`);

  // 3a. observations (no correction yet: the fire assimilation runs first, and the corrections are then fitted to what it leaves)
  const tOaq = Date.now(), obs = await oaqLatest(stations.filter(s => !s.hourly && !s.feed24));
  // how fresh the OpenAQ readings are at this minute (2 Dec 2026: deciding whether a second run each hour would show newer readings):
  // readings stamped in this hour, in the hour before, older
  { const h0 = Math.floor(now / HOUR) * HOUR, c = [0, 0, 0]; for (const o of obs.values()) { if (!o || !isFinite(o.t)) continue; c[o.t >= h0 ? 0 : o.t >= h0 - HOUR ? 1 : 2]++; }
    log(`OpenAQ freshness at minute ${new Date(now).getUTCMinutes()}: ${c[0]} readings stamped ${new Date(h0).toISOString().slice(11, 16)}Z or later, ${c[1]} in the hour before, ${c[2]} older`); }
  // An hour OpenAQ brought in late (scripts/oaqlate.mjs, owner 21 Dec 2026): a station whose newest reading skipped the hour before
  // it is asked for that hour's measurement. lateIn: id -> [{t, v}], taken below through the same checks as a newest reading, before
  // it. The CAMS run asks (not when the per-station fallback above already took its minutes) and keeps the values of this hour in
  // state.oaqLate; the SILAM / GEOS-FP runs take them from there (the same measurements, the source asked once).
  const lateIn = new Map();
  try { const h0 = Math.floor(now / HOUR) * HOUR;
    if (SIL) { const L = state.oaqLate; if (L?.at === h0) for (const [id, a] of Object.entries(L.vals || {})) lateIn.set(isNaN(+id) ? id : +id, a.map(([t, v]) => ({ t, v })));
      log(`OpenAQ late hours: ${[...lateIn.values()].reduce((n, a) => n + a.length, 0)} values of the CAMS run taken`); }
    else { if (state.oaqLate?.at !== h0) state.oaqLate = { at: h0, asked: {}, vals: {} };
      const L = state.oaqLate, want = Date.now() - tOaq > 2 * 60e3 ? [] : lateWanted(stations.filter(s => !s.hourly && !s.feed24 && !isAvg24(s)), obs, state.obsHist, state.obsPending, now, CFG.obsMaxAgeH, L.asked);
      const res = want.length ? await fetchLate(want, { get, sleep, oaq: OAQ, headers: oaqHeaders(), budgetMs: CFG.budget.lateMin * 60e3, log }) : { vals: new Map(), asked: [], n: {}, stopped: '' };
      for (const w of want) if (res.asked.includes(w.s.id)) L.asked[w.s.id] = Math.round(w.o.t / HOUR) * HOUR;
      for (const [id, a] of res.vals) L.vals[id] = a.map(({ t, v }) => [t, v]);
      for (const [id, a] of Object.entries(L.vals)) lateIn.set(isNaN(+id) ? id : +id, a.map(([t, v]) => ({ t, v })));   // an earlier run of this hour may have asked already
      log(lateLine(want, res)); }
  } catch (e) { log(`OpenAQ late hours: failed (${e.message})`); }
  // Air4Thai direct: the last ~2 days of hourly values in one or a few requests; also kept as a daily archive (one file per Thai day)
  const a4tSt = stations.filter(s => s.hourly), a4tH = new Map(), spikeDrops = [], held = new Map();   // spikeDrops: {id, t} of every value the spike check dropped this run; held: id -> {t, v}, a station's newest reading when the check dropped it (shown on the page as unconfirmed, not used for any correction)
  const qcRows = [], hr = t => new Date(t).toISOString().slice(0, 13) + 'Z';   // qcRows: this run's new decisions of the neighbour spike and stuck-at-zero checks, for the log qc-YYYYMMDD.csv
  let a4tLive = null;   // the Air4Thai live feed (station list with the latest AQI values), when read this run
  if (stations.some(s => s.feed24)) {   // Bangkok (BMA) stations: latest 24-h mean from the live feed
    try { const cur = new Map((await a4tStations()).map(x => [x.id, x])); a4tLive = cur;
      let n = 0; for (const s of stations) if (s.feed24) { const x = cur.get(s.id); if (x && x.pm != null && x.last) { obs.set(s.id, { t: x.last, v: x.pm }); n++; } }
      log(`Air4Thai Bangkok (BMA) feed: ${n} stations`); } catch (e) { log(`Air4Thai live feed unavailable: ${e.message}`); }
  }
  if (a4tSt.length) {
    try {
      const got = await a4tHourly(a4tSt.map(s => s.code), thaiDate(now - 48 * HOUR), thaiDate(now));   // ≥ 48 h for the assimilation window
      for (const s of a4tSt) a4tH.set(s.id, got.get(s.code) || []);
      // weather sensor check (scripts/wxqc.mjs, owner 8 Dec 2026): each station's temperature, humidity and wind judged once per Thai
      // day against ECMWF (lead 1 h of the forecast logs), on the raw values; a variable is left out while flagged, everywhere downstream
      // (the filters' weather inputs, obsWx, the o_* columns, the archive, the downscaling, the weather ML). First run: seeded from the archive.
      try { const hist = path.join(DATA, 'history'), yday = thaiDate(now - 24 * HOUR), ev = [];
        if (!state.wxqc) { state.wxqc = {}; const from = now - 40 * 864e5;
          ev.push(...judgeDays(state.wxqc, await loadA4tw(hist, from, now), await loadEcLead1(hist, from, now), thaiDate(now - 48 * HOUR))); }
        if (state.wxqc.judged !== yday && new Date(now + 7 * HOUR).getUTCHours() >= 3) {   // yesterday complete (published ~20 min late)
          const raw = new Map(a4tSt.map(s => [s.id, (a4tH.get(s.id) || []).map(r => [r[0], r[2]])]));
          ev.push(...judgeDays(state.wxqc, raw, await loadEcLead1(hist, now - 72 * HOUR, now), yday)); state.wxqc.judged = yday; }
        wxqcPrune(state.wxqc, now);
        const drop = wxqcDrop(state.wxqc); let nOut = 0;
        for (const s of a4tSt) for (const r of a4tH.get(s.id) || []) { const w = cleanWx(drop, s.id, r[0], r[2]); if (w !== r[2]) { r[2] = w; nOut++; } }
        const fmt = e => `${e.id} ${e.v} (${e.day}: ${e.s ? `bias ${e.s.b}, range ratio ${e.s.rr}, max diff ${e.s.mx}, run ${e.s.run} h` : ''})`;
        log(`weather sensor check: left out ${Object.keys(state.wxqc.out || {}).map(k => k.replace('|', ' ')).join(', ') || 'none'}; by reference station (WXQC_REF): ${Object.entries(WXQC_REF).map(([id, x]) => `${id} ${Object.keys(x).join('+')}`).join(', ') || 'none'} (${nOut} hourly values this run)` +
          `${ev.filter(e => e.ev === 'flagged').length ? `; flagged ${ev.filter(e => e.ev === 'flagged').map(fmt).join(', ')}` : ''}${ev.filter(e => e.ev === 'restored').length ? `; restored ${ev.filter(e => e.ev === 'restored').map(fmt).join(', ')}` : ''}`); }
      catch (e) { log(`weather sensor check failed (nothing left out this run): ${e.message}`); }
      // neighbour spike test (scripts/obsqc.mjs, 28 Nov 2026): a jump the stations within 50 km do not share is held until the station's
      // own next hours decide. The hours it drops or still holds leave a4tH here, so the filters, obsHist and the archive never see
      // them. The other hourly stations (their last hours in state.obsHist and the value just fetched) are neighbours only. It does
      // not feed spikeDrops: the restart of the Kalman filters stays with the 300 µg/m³ rule.
      const nsOut = [];
      try { const ser = new Map(a4tH), xy = new Map();   // a failure here must not cost the run its Air4Thai values: the check is skipped
        for (const s of stations) { if (isAvg24(s)) continue; xy.set(s.id, s); if (s.hourly) continue;
          const H = (state.obsHist[s.id] || []).slice(), o = obs.get(s.id), hk = o ? Math.round(o.t / HOUR) * HOUR : 0;
          if (o && o.v >= 0 && o.v <= 1500 && !H.some(([t]) => t === hk)) H.push([hk, o.v]);
          if (H.length) ser.set(s.id, H.sort((a, b) => a[0] - b[0])); }
        const q = neighbourSpikes(ser, xy, undefined, new Set(a4tSt.map(s => s.id)));
        nsOut.push(...q.dropped.map(d => ({ ...d, dec: 'dropped' })), ...q.pending.map(d => ({ ...d, dec: 'pending' })));
        const out = new Map(); for (const d of nsOut) { if (!out.has(d.id)) out.set(d.id, new Set()); out.get(d.id).add(d.t); }
        for (const [id, ts] of out) a4tH.set(id, a4tH.get(id).filter(r => !ts.has(r[0])));
        log(`neighbour spike check: ${q.dropped.length} dropped, ${q.pending.length} unconfirmed${nsOut.length ? ` (${nsOut.map(d => `${d.id} ${hr(d.t)} ${d.v}${d.dec === 'pending' ? '?' : ''}`).join(', ')})` : ''}`);
        if (!SIL) { const seen = (state.qcSeen ||= {});   // each decision logged once (the fetch window reports it for 2–3 days); the SILAM run sees the same measurements
          for (const d of nsOut) { const k = `${d.id}|${d.t}|${d.dec}`; if (seen[k]) continue; seen[k] = now; qcRows.push([new Date(now).toISOString(), d.id, 'nspike', d.dec, hr(d.t), d.v, d.base, d.nNb]); }
          for (const k of Object.keys(seen)) if (now - seen[k] > 96 * HOUR) delete seen[k]; } }
      catch (e) { nsOut.length = 0; log(`neighbour spike check failed (skipped this run): ${e.message}`); }
      for (const s of a4tSt) { const rows = a4tH.get(s.id), last = rows[rows.length - 1]; if (last) obs.set(s.id, { t: last[0], v: last[1] }); }
      if (got.dropped) log(`Air4Thai hourly: spike check dropped ${got.dropped.length} value(s): ${got.dropped.join(', ')}`);
      spikeDrops.push(...(got.droppedAt || []));
      for (const d of [...(got.droppedAt || []), ...nsOut]) { const rows = a4tH.get(d.id) || [], lastKept = rows.length ? rows[rows.length - 1][0] : 0;   // only when nothing newer was kept
        if (d.t > lastKept && now - d.t <= CFG.obsMaxAgeH * HOUR && !(held.get(d.id)?.t > d.t)) held.set(d.id, { t: d.t, v: d.v }); }
      log(`Air4Thai hourly: ${[...a4tH.values()].filter(r => r.length).length}/${a4tSt.length} stations, latest hour ${new Date(Math.max(0, ...[...a4tH.values()].filter(r => r.length).map(r => r[r.length - 1][0]))).toISOString().slice(0, 16)}Z`);   // of the hourly stations themselves (the Bangkok feed's 24-h means carry the live feed's time, an hour ahead)
      // how fresh the hourly stations are at this minute of the hour (1 Dec 2026: at :40 most still end one hour back, so the run
      // minute set at cron-job.org is checked against when Air4Thai publishes): stations whose newest hour is the one that just ended,
      // the one before, or older
      { const h0 = Math.floor(now / HOUR) * HOUR, c = [0, 0, 0];
        for (const s of a4tSt) { const r = a4tH.get(s.id); if (!r?.length) continue; const t = r[r.length - 1][0]; c[t >= h0 ? 0 : t >= h0 - HOUR ? 1 : 2]++; }
        log(`Air4Thai freshness at minute ${new Date(now).getUTCMinutes()}: ${c[0]} stations with the hour ending ${new Date(h0).toISOString().slice(11, 16)}Z, ${c[1]} with the hour before, ${c[2]} older`);
        // the Air4Thai web pages can show a newer hour than the history service read above: the same count for the live feed, and
        // how its PM2.5 compares with the history service's 1-h value and 24-h mean at the same hour (which of the two it is)
        if (a4tLive) { const L = [0, 0, 0]; let n1 = 0, d1 = 0, d24 = 0;
          for (const s of a4tSt) { const x = a4tLive.get(s.id); if (!x?.last || x.pm == null) continue; L[x.last >= h0 ? 0 : x.last >= h0 - HOUR ? 1 : 2]++;
            // the history service is an hour behind, so the live value of hour t is compared with its 1-h value and its 24-h mean of
            // hour t − 1: a 1-h value is close to the 1-h value an hour before, a 24-h mean to the 24-h mean an hour before
            const r = a4tH.get(s.id) || [], tc = x.last - (r.some(q => q[0] === x.last) ? 0 : HOUR), i = r.findIndex(q => q[0] === tc); if (i < 0) continue;
            const w = r.filter(q => q[0] > tc - 24 * HOUR && q[0] <= tc); if (w.length < 18) continue; const m24 = w.reduce((a, q) => a + q[1], 0) / w.length; n1++; d1 += Math.abs(x.pm - r[i][1]); d24 += Math.abs(x.pm - m24);
            (a4tLive.cmp ||= []).push(`${s.id} live ${x.pm} at ${new Date(x.last).toISOString().slice(11, 13)}Z, 1-h ${r[i][1]}, 24-h ${m24.toFixed(1)} at ${new Date(tc).toISOString().slice(11, 13)}Z`); }
          log(`Air4Thai live feed: ${L[0]} stations with the hour ending ${new Date(h0).toISOString().slice(11, 16)}Z, ${L[1]} with the hour before, ${L[2]} older; PM2.5 vs history at the same hour or the one before (${n1} stations): mean |diff| ${n1 ? (d1 / n1).toFixed(1) : '–'} to the 1-h value, ${n1 ? (d24 / n1).toFixed(1) : '–'} to the 24-h mean`);
          log(`Air4Thai live vs history by station: ${(a4tLive.cmp || []).join('; ')}`); } }
      const yday = thaiDate(now - 24 * HOUR), arch = path.join(DATA, 'history', yday.slice(0, 7), `a4t-${yday.replace(/-/g, '')}.csv`);
      const dayRows = []; for (const s of a4tSt) for (const [t, v] of a4tH.get(s.id) || []) if (thaiDate(t - HOUR) === yday) dayRows.push([new Date(t).toISOString().slice(0, 16) + 'Z', s.id, v]);
      // written once, from 03:00 Thai time, so the last hours of the day (published ~20 min late) are complete
      if (new Date(now + 7 * HOUR).getUTCHours() >= 3 && dayRows.length > a4tSt.length * 12 && await fs.access(arch).then(() => false, () => true)) {
        await appendCSV(arch, 'hour_end_utc,station_id,pm25', dayRows); log(`Air4Thai archive ${path.basename(arch)}: ${dayRows.length} hourly values`);
        // measured weather at the same stations (wind 10 m, temperature, humidity), one file per Thai day
        const wx = []; for (const s of a4tSt) for (const [t, , w] of a4tH.get(s.id) || []) if (w && thaiDate(t - HOUR) === yday) wx.push([new Date(t).toISOString().slice(0, 16) + 'Z', s.id, w.ws ?? '', w.wd ?? '', w.t2 ?? '', w.rh ?? '']);
        if (wx.length) { await appendCSV(path.join(DATA, 'history', yday.slice(0, 7), `a4tw-${yday.replace(/-/g, '')}.csv`), 'hour_end_utc,station_id,ws_ms,wd_deg,temp_c,rh_pct', wx); log(`Air4Thai weather archive: ${wx.length} rows`); } }
      // latest measured weather per station (for the ML features "observed weather at issue time")
      state.obsWx ||= {}; let nWx = 0;
      for (const s of a4tSt) { const rows = (a4tH.get(s.id) || []).filter(r => r[2]); const last = rows[rows.length - 1]; if (last && now - last[0] < 6 * HOUR) { state.obsWx[s.id] = { t: last[0], ...last[2] }; nWx++; } else delete state.obsWx[s.id]; }
      log(`Air4Thai measured weather: ${nWx} stations with a value in the last 6 h`);
    } catch (e) { log(`Air4Thai hourly unavailable: ${e.message}`); }
  }
  // IQAir real-time AQI at Thai and neighbouring cities (page layer "compared with IQAir"): CAMS run only, 9 cities each hour in
  // groups of 5 a minute apart (free plan), so it runs beside the next steps and is awaited before the outputs
  const iqairP = !SIL && process.env.IQAIR_API_KEY ? updateIqair(state, now, process.env.IQAIR_API_KEY, log).catch(() => 0) : Promise.resolve(0);
  const spikeLatest = [], pendLog = [], lateOK = new Map();
  // one reading of a station that gives only its latest value, against the spike rule; false = not used (held or dropped).
  // newest: the reading /latest gave (shown on the page as unconfirmed when not used); a recovered earlier hour is not shown.
  const vet = (s, o, newest) => { const hk = Math.round(o.t / HOUR) * HOUR, P = (state.obsPending ||= {}), r = latestCheck(state.obsHist[s.id], P[s.id] || null, hk, o.v);
    // a high value with nothing before it waits for the next hour (obsqc.mjs latestCheck, 30 Nov 2026); a confirmed one joins the history
    if (r.confirmed) { const Hc = (state.obsHist[s.id] ||= []); if (!Hc.some(([t]) => t === r.confirmed.t)) { Hc.push([r.confirmed.t, r1(r.confirmed.v)]); Hc.sort((a, b) => a[0] - b[0]); } pendLog.push(`${s.id} ${new Date(r.confirmed.t).toISOString().slice(0, 13)}Z ${r.confirmed.v} confirmed`); delete P[s.id]; }
    if (r.rejected) { pendLog.push(`${s.id} ${new Date(r.rejected.t).toISOString().slice(0, 13)}Z ${r.rejected.v} dropped`); delete P[s.id]; }
    if (r.action === 'hold') { if (!P[s.id]) { P[s.id] = { t: hk, v: o.v }; pendLog.push(`${s.id} ${new Date(hk).toISOString().slice(0, 13)}Z ${o.v} held`); } if (newest) held.set(s.id, { t: o.t, v: o.v }); return false; }
    if (r.action === 'drop') { spikeDrops.push({ id: s.id, t: o.t }); if (newest) held.set(s.id, { t: o.t, v: o.v }); spikeLatest.push(`${s.id} ${new Date(o.t).toISOString().slice(0, 13)}Z ${o.v}`); return false; }
    return true; };
  stations.forEach(s => {
    const o = obs.get(s.id); if (!o || now - o.t > CFG.obsMaxAgeH * HOUR || o.v < 0 || o.v > 1500) return;
    // stations that give only their latest value (OpenAQ, the BMA feed): the same spike rule against their last hours (27 Nov 2026;
    // on the Oct–Nov 2026 logs, 134,452 OpenAQ station-hours, it drops the 5 values above 300 µg/m³ and nothing else)
    if (!s.hourly) {
      // the hour before, recovered above: the same checks first, in time order; a kept value joins the history at its own hour and
      // waits in lateOK for the Kalman update (3e). s.obs, `held` and the page's newest value stay the newest reading's.
      for (const L of lateIn.get(s.id) || []) { if (!(L.t < o.t) || now - L.t > CFG.obsMaxAgeH * HOUR || L.v < 0 || L.v > 1500 || !vet(s, L, false)) continue;
        const hk = Math.round(L.t / HOUR) * HOUR, H = (state.obsHist[s.id] ||= []); if (!H.some(([t]) => t === hk)) { H.push([hk, r1(L.v)]); H.sort((a, b) => a[0] - b[0]); }
        if (!lateOK.has(s.id)) lateOK.set(s.id, []); lateOK.get(s.id).push(L); }
      if (!vet(s, o, true)) return; }
    s.obs = o;
    if (s.hourly) { state.obsHist[s.id] = (a4tH.get(s.id) || []).filter(([t]) => t > now - 50 * HOUR).map(([t, v]) => [t, r1(v)]); return; }
    const hk = Math.round(o.t / HOUR) * HOUR, H = (state.obsHist[s.id] ||= []);
    if (!H.some(([t]) => t === hk)) H.push([hk, r1(o.v)]);
  });
  if (spikeLatest.length) log(`latest values: spike check dropped ${spikeLatest.length} value(s): ${spikeLatest.join(', ')}`);
  { const P = state.obsPending || {};   // held values whose station sent nothing newer within SPIKE.backH hours: dropped
    for (const [id, p] of Object.entries(P)) if (now - p.t > (SPIKE.backH + 1) * HOUR) { pendLog.push(`${id} ${new Date(p.t).toISOString().slice(0, 13)}Z ${p.v} dropped (no next value)`); delete P[id]; }
    if (pendLog.length) log(`latest values above ${SPIKE.min} with nothing before them: ${pendLog.join(', ')}`); }
  for (const id of Object.keys(state.obsHist)) { state.obsHist[id] = state.obsHist[id].filter(([t]) => t > now - 50 * HOUR); if (!state.obsHist[id].length) delete state.obsHist[id]; }
  // stuck-at-zero sensors (scripts/obsqc.mjs, 28 Nov 2026), on the raw values of every station with hourly values: the reading goes
  // to `held` (the page shows it as unconfirmed) and s.obs is removed, so the Kalman filters, the map correction and the page's
  // measured value skip the station. state.stuckT: the last hour each sensor was found stuck; obsH() leaves its zeros up to that
  // hour out of the Kalman updates, the 24-h means, the fire assimilation and the page's measured series, also after it recovers.
  // state.obsHist itself keeps them: the test needs them at the next run.
  state.stuckT ||= {};
  // Stuck at a non-zero value (flatNow, owner 9 Dec 2026): every station incl. the 24-h-mean feeds, same handling, no latch
  // (state.stuckFlat: the ids found so last run, kept out of the zero test's latch). Counted on the values as first seen (state.seen, owner
  // 28 Dec 2026): Air4Thai later takes repeated hours out of the history obsHist holds. The other stations' obsHist is first-seen already.
  // state.flatRun: { id: { v, from, to } }, the repeated hours of the last such run; obsH() leaves them out, also after the sensor recovers.
  state.seen ||= {}; state.flatRun ||= {}; rememberSeen(state.seen, state.obsHist, stations.filter(s => s.hourly).map(s => s.id), now);
  const stuck = (() => { try { const hs = stations.filter(s => !isAvg24(s)), prevAll = new Set((state.stuck || []).map(String)), wasFlat = new Set((state.stuckFlat || []).map(String));
    const prev = new Set([...prevAll].filter(id => !wasFlat.has(id)));
    const st = stuckNow(Object.fromEntries(hs.filter(s => state.obsHist[s.id]).map(s => [s.id, state.obsHist[s.id]])), new Map(hs.map(s => [String(s.id), s])), now, prev);
    const fl = flatNow(Object.fromEntries(stations.filter(s => state.obsHist[s.id]).map(s => [s.id, state.obsHist[s.id]])), now, STUCK, state.seen);
    for (const [id, i] of fl.info) state.flatRun[id] = { v: i.v, from: i.from, to: i.t };
    for (const id of Object.keys(state.flatRun)) if (now - state.flatRun[id].to > 50 * HOUR) delete state.flatRun[id];
    for (const [id, i] of fl.info) if (!st.has(id)) { st.add(id); st.info.set(id, i); }
    state.stuckFlat = [...fl].filter(id => st.info.get(id)?.kind === 'flat');
    for (const [id, i] of st.info) { if (i.kind !== 'flat') state.stuckT[id] = i.t; if (!prevAll.has(id)) qcRows.push([new Date(now).toISOString(), id, 'stuck', i.kind === 'isolated' ? 'stuck (isolated)' : i.kind === 'flat' ? `stuck (flat ${i.span} h, ${i.run} values)` : 'stuck', hr(i.t), i.v, i.nbMed == null ? '' : r1(i.nbMed), i.nNb ?? '']); }
    for (const id of prevAll) if (!st.has(id)) { const H = state.obsHist[id] || [], last = H[H.length - 1]; qcRows.push([new Date(now).toISOString(), id, 'stuck', 'cleared', last ? hr(last[0]) : '', last ? last[1] : '', '', '']); }
    for (const id of Object.keys(state.stuckT)) if (now - state.stuckT[id] > 50 * HOUR) delete state.stuckT[id];
    for (const s of stations) if (st.has(String(s.id)) && s.obs) { if (!(held.get(s.id)?.t > s.obs.t)) held.set(s.id, s.obs); delete s.obs; }
    state.stuck = [...st]; log(`stuck sensors: ${st.size}${st.size ? ` (${state.stuck.join(', ')})` : ''}`);
    return st; } catch (e) { log(`stuck-sensor check failed (skipped this run): ${e.message}`); return new Set(); } })();
  const stuckZero = (id, t, v) => v <= STUCK.Z && t <= state.stuckT[id];
  const flatHour = (id, t, v) => { const f = state.flatRun?.[id]; return !!f && r1(v) === f.v && t >= f.from && t <= f.to; };   // a repeated hour of the last stuck-at-a-value run
  const obsH = id => { const H = state.obsHist[id] || []; return state.stuckT[id] == null && !state.flatRun?.[id] ? H : H.filter(([t, v]) => !stuckZero(id, t, v) && !flatHour(id, t, v)); };
  // 24-h mean of observations ending at the latest hour; valid with ≥ 18 of 24 hourly values (75 %) and a recent last value
  function obs24(id, s) {
    if (s && isAvg24(s)) return s.obs ? { v: r1(s.obs.v), n: 24, tEnd: s.obs.t, valid: now - s.obs.t <= CFG.obsMaxAgeH * HOUR, native: true } : null;   // already a 24-h mean
    const H = obsH(id); if (!H.length) return null;
    const tEnd = Math.max(...H.map(([t]) => t)), w = H.filter(([t]) => t > tEnd - 24 * HOUR);
    return { v: r1(w.reduce((a, [, v]) => a + v, 0) / w.length), n: w.length, tEnd, valid: w.length >= 18 && now - tEnd <= CFG.obsMaxAgeH * HOUR };
  }
  // kind of a station's values: 'hm' = mean of the hour ending at t (Air4Thai direct), '24' = 24-h mean ending at t, 'h' = hourly (OpenAQ)
  const kindOf = s => s.hourly ? 'hm' : isAvg24(s) ? '24' : 'h';
  // low-cost sensors in the map (scripts/lowcost.mjs): daily 24-h means kept 35 days, rolling neighbour check on earlier days only
  const LCc = CFG.rk.lowcost, dayNow = Math.floor(now / 864e5); state.daily ||= {};
  updateDaily(state.daily, stations, obs24, dayNow, LCc);
  const lcQC = LCc.use ? lowcostQC(state.daily, stations, dayNow, LCc) : new Map();
  { const c = {}; for (const v of lcQC.values()) c[v] = (c[v] || 0) + 1; log(`low-cost check (${LCc.windowD} d, past only): ${Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ') || 'no sensors'}`); }
  const lcIn = s => !s.monitor && (lcQC.get(s.id) === 'pass' || lcQC.get(s.id) === 'isolated');
  // extra low-cost sensors, silent test (owner, 12 Dec 2026; scripts/extrasensors.mjs): sensors not in the station list, in their own
  // hourly store, with daily means and the same rolling check (neighbours: the station list and each other) on a merged copy of the
  // daily stores, so the check of the existing sensors is unchanged. They enter only the log-only copy of the map correction
  // (mapx-*.csv), so the CAMS run reads them; the SILAM and GEOS-FP runs leave them out (nothing of theirs would use them).
  let xSt = [];
  if (EXTRA.use && !SIL) {
    state.extra ||= {}; state.extraDaily ||= {};
    try { updateExtra(state.extra, await fetchExtra({ get, sleep, log, bbox: CFG.bbox, stations, now }), now); } catch (e) { log(`extra sensors failed: ${e.message}`); }
    xSt = Object.entries(state.extra).map(([id, o]) => ({ id, src: o.src, name: o.name, lat: o.lat, lon: o.lon, monitor: false }));
    const x24 = id => extra24(state.extra[id], now, CFG.obsMaxAgeH);
    updateDaily(state.extraDaily, xSt, x24, dayNow, LCc);
    const qcX = lowcostQC({ ...state.daily, ...state.extraDaily }, stations.concat(xSt), dayNow, LCc);
    for (const s of xSt) { s.qc = qcX.get(s.id) || 'none'; s.o24 = x24(s.id); }
    const c = {}; for (const s of xSt) c[s.qc] = (c[s.qc] || 0) + 1;
    log(`extra sensors (silent test): ${xSt.length} kept, ${xSt.filter(s => s.o24?.valid).length} with a 24-h mean; check: ${Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  }

  // 3b. meteorology (fixed model, nested grids), refreshed every few hours
  let met = await readJSON(path.join(DATA, 'met.json'), null);
  const metKey = JSON.stringify(CFG.met.grids) + MET_MODEL + '|n2t2rh|elev|cc|up60';
  // SILAM mode uses the met.json of the CAMS run as it is: its work folder is removed afterwards, so a refresh of its own (the
  // 12 h passing between the two runs' starts, 23 Nov 2026: 5 min in a step limited to 8) was fetched twice, the CAMS run asking again an hour later
  if (!met || (!SIL && (met.key !== metKey || now - met.fetched > CFG.met.refreshH * HOUR))) {
    try {
      const tMet = Date.now();
      met = await fetchMet(CFG.met.grids, { get, sleep, log, keepFrom: now - 60 * HOUR });   // 60 h back: 48-h backward trajectories (met refreshed every 12 h)
      met.key = metKey; await writeJSON(path.join(DATA, 'met.json'), met);
      const metMin = (Date.now() - tMet) / 60000;
      log(`met refresh: ${metMin.toFixed(1)} min`);
      // a slow Open-Meteo is what brought runs near the job's time limit (19 Dec 2026): say so in the run's warnings
      if (metMin > 5) console.log(`::warning::met refresh took ${metMin.toFixed(1)} min (Open-Meteo slow; the job limit is 35 min)`);
    } catch (e) { log(`met refresh failed: ${e.message}${met ? ' (keeping previous)' : ''}`); }
  }
  // 3b''. observed rain (JAXA GSMaP gauge-calibrated, 0.1°; scripts/gsmap.mjs): replaces the ECMWF rain of the hours already
  //       observed, in memory only (met.json keeps the pure ECMWF fields), so wet removal in the smoke model, the assimilation and
  //       the page use measured rain for the past; the page also draws the 0.1° observed field for those hours
  let rainInfo = null, gcacheG = null;
  // 3b'. weather radar (scripts/radar.mjs): frames of the last 2 h -> hourly 0.025° means in radar-cache.json; scored, merged and
  //      extrapolated below once the gauges are in. The factor of the previous run adjusts the archive values written this run.
  globalThis.TIMER('radar');
  let rcache = await readJSON(path.join(DATA, 'radar-cache.json'), null); const RADAR_F0 = state.radarFactor || 1;
  if (!late('radar frames')) try { rcache = await updateRadar(rcache, now, { get, sleep, log }); await writeJSON(path.join(DATA, 'radar-cache.json'), rcache); }
  catch (e) { log(`radar update failed: ${e.message}${rcache ? ' (keeping previous frames)' : ''}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=radar::${e.message}`); }
  globalThis.TIMER('rain');
  if (met && !late('GSMaP, gauges and rain diagnostic')) try {
    // gauges first: ThaiWater serves only the latest reading, so an error further down must not cost the hour's gauge values
    state.gaugeRain = await fetchGauges(state.gaugeRain, now, { get, log });
    let gcache = await readJSON(path.join(DATA, 'gsmap-cache.json'), null);
    gcache = await updateGsmap(gcache, now, { log });
    gcacheG = gcache;
    await writeJSON(path.join(DATA, 'gsmap-cache.json'), gcache);
    // Google DeepMind PARDIG (scripts/pardig.mjs; anonymous, no key): the page's observed rain where it has the hour, GSMaP for the
    // newest hours (PARDIG runs ~4-5 h behind) and as the fallback; the daily check below can hand the page back to GSMaP
    // (its cache rides inside gsmap-cache.json: a new file in the workflow's cache list would change the cache key and lose the state)
    let pcache = gcache.pardig || null;
    try { pcache = await updatePardig(pcache, now, { log, deadline: Date.now() + 3 * 60e3 }); /* at most 3 min: the block may start late in the job (minute 16 of the 25 it had then; the job limit is 35 min since 19 Dec 2026) */ gcache.pardig = pcache; await writeJSON(path.join(DATA, 'gsmap-cache.json'), gcache); }
    catch (e) { log(`PARDIG failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=PARDIG rain::${e.message}`); }
    // once a day, after yesterday's rainobs file is written (from 06:00 Thai), so the newest day is in the check; from noon regardless
    const ydayRO = thaiDate(now - 24 * HOUR), thHourRO = new Date(now + 7 * HOUR).getUTCHours();
    const roReady = await fs.access(path.join(DATA, 'history', ydayRO.slice(0, 7), `rainobs-${ydayRO.replace(/-/g, '')}.csv`)).then(() => true, () => false);
    if (state.obsRainCheck?.day !== thaiDate(now) && (roReady || thHourRO >= 12 || !state.obsRainCheck)) {
      const k = await obsRainCheck(path.join(DATA, 'history'), Date.parse(thaiDate(now) + 'T00:00:00+07:00'));
      state.obsRainCheck = { day: thaiDate(now), ...k };
      const m = `observed rain vs ThaiWater gauges (${k.nDays} of 14 d logged, ${k.n} gauge-hours, ${k.wet} wet >= 0.5 mm): rain hours caught PARDIG ${k.hit_p} vs GSMaP ${k.hit_g}, false alarms ${Math.round(k.fa_p * 100)} % vs ${Math.round(k.fa_g * 100)} %, CSI ${k.csi_p} vs ${k.csi_g} -> ${!k.decided ? 'too few days logged yet, PARDIG kept' : k.pardigOK ? 'PARDIG on the page' : 'GSMaP on the page'}`;
      log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=observed rain source::${m}`);
    }
    const usePardig = state.obsRainCheck?.pardigOK !== false;
    const obs = obsRain(pcache, gcache, GSCFG, usePardig), nSrc = {}; for (const h of Object.values(obs.hours)) nSrc[h.src] = (nSrc[h.src] || 0) + 1;
    const v = mergeIntoMet(met, obs), web = webRain(obs, now, usePardig
      ? 'Google DeepMind PARDIG (CC BY 4.0) where it has the hour, JAXA GSMaP gauge-calibrated for the newest hours; hourly mean rain rate over the hour starting at each time'
      : 'JAXA GSMaP gauge-calibrated (Gauge_NRT v6 / Gauge_NOW), hourly mean rain rate over the hour starting at each time (PARDIG off: it scored below GSMaP against the gauges)');
    if (web) { await writeJSON(path.join(DATA, 'rain-obs.json'), web); rainInfo = { file: 'data/rain-obs.json', times: [web.times[0], web.times[web.times.length - 1]], src: web.source, verify: v }; }
    if (v?.n) { const m = `observed rain (hours by source ${JSON.stringify(nSrc)}) replaced ECMWF rain at ${v.nRep} node-hours up to ${new Date(v.tLast).toISOString().slice(0, 13)}Z; ECMWF vs observed at ${v.n} north-grid node-hours: total ratio ${v.ratio}, r ${v.r}, hits of ≥0.5 mm/h ${v.pod}, false alarms ${v.far}; node totals r ${v.diag?.rTotals} (${v.diag?.nNodes} nodes); hourly r with the observation shifted -3..+3 h: ${JSON.stringify(v.diag?.rByShiftH)}`;
      log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=observed rain::${m}`); state.rainScore ||= []; state.rainScore.push([new Date(now).toISOString().slice(0, 13) + 'Z', v.n, v.ratio, v.r, v.pod, v.far]); state.rainScore = state.rainScore.slice(-400); }
    // independent check against ThaiWater rain gauges (hourly), pooled over the last 7 days (the readings were fetched above)
    state.gaugeScored ||= {}; for (const k of Object.keys(state.gaugeScored)) if (+k < now - 48 * HOUR) delete state.gaugeScored[k];
    const sc = await scoreGauges(state.gaugeRain, gcache, DATA, state.gaugeScored);
    state.rainGaugeScore = [...(state.rainGaugeScore || []).filter(r => !sc.some(x => x.hour === r.hour)), ...sc].filter(r => Date.parse(r.hour.replace('Z', ':00Z')) > now - 7 * 24 * HOUR).slice(-200);
    if (state.rainGaugeScore.length) {
      const R = state.rainGaugeScore, N = R.reduce((a, r) => a + r.n, 0), pool = k => +Math.sqrt(R.reduce((a, r) => a + r.n * r[k][0] ** 2, 0) / N).toFixed(3),
            mr = k => { const Rk = R.filter(r => r[k][1] != null), Nk = Rk.reduce((a, r) => a + r.n, 0); return Nk ? +(Rk.reduce((a, r) => a + r.n * r[k][1], 0) / Nk).toFixed(3) : null; };   // hours with no variance (all dry) excluded
      const m = `rain vs ThaiWater gauges, ${R.length} hours, ${N} gauge-hours (${R.reduce((a, r) => a + r.wet, 0)} wet ≥0.5 mm): RMSE / mean hourly r — GSMaP 0.1° cell ${pool('cell')} / ${mr('cell')}, interpolated ${pool('bil')} / ${mr('bil')}, 0.025° with CHELSA pattern ${pool('fine')} / ${mr('fine')} mm/h` + `; cell r by GSMaP hour shift (h): ${JSON.stringify(Object.fromEntries([-2, -1, 1, 2].map(L => [L, +(R.filter(r => r.lag?.[L] != null).reduce((a, r) => a + r.n * r.lag[L], 0) / Math.max(1, R.filter(r => r.lag?.[L] != null).reduce((a, r) => a + r.n, 0))).toFixed(3)])))}` + (sc.length ? `; this run scored ${sc.map(x => x.hour + ' ' + x.src).join(', ')}` : '');
      log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=rain vs gauges::${m}`);
      const cnt = (RR, k) => RR.reduce((a, r) => { const x = r[k]; if (x?.length >= 6) { a[0] += x[3]; a[1] += x[4]; a[2] += x[5]; } return a; }, [0, 0, 0]),
            hf = ([h, mi, fa]) => `caught ${h}/${h + mi}, false ${Math.round(100 * fa / Math.max(1, h + fa))} %`;
      log(`rain hours >= 0.5 mm/h at the gauges (7 d): GSMaP cell ${hf(cnt(R, 'cell'))}`);
      rainInfo && (rainInfo.gauges = { hours: R.length, gaugeHours: N, rmse: { cell: pool('cell'), bil: pool('bil'), fine: pool('fine') }, r: { cell: mr('cell'), bil: mr('bil'), fine: mr('fine') } });
    }
    if (pcache) {   // the same check for PARDIG (its own scored hours)
      state.gaugeScoredP ||= {}; for (const k of Object.keys(state.gaugeScoredP)) if (+k < now - 48 * HOUR) delete state.gaugeScoredP[k];
      const scP = await scoreGauges(state.gaugeRain, pcache, DATA, state.gaugeScoredP);
      state.rainGaugeScoreP = [...(state.rainGaugeScoreP || []).filter(r => !scP.some(x => x.hour === r.hour)), ...scP].filter(r => Date.parse(r.hour.replace('Z', ':00Z')) > now - 7 * 24 * HOUR).slice(-200);
      const R = state.rainGaugeScoreP; if (R.length) { const N = R.reduce((a, r) => a + r.n, 0), rm = +Math.sqrt(R.reduce((a, r) => a + r.n * r.cell[0] ** 2, 0) / N).toFixed(3),
        Rk = R.filter(r => r.cell[1] != null), Nk = Rk.reduce((a, r) => a + r.n, 0), mr = Nk ? +(Rk.reduce((a, r) => a + r.n * r.cell[1], 0) / Nk).toFixed(3) : null,
        c = R.reduce((a, r) => { const x = r.cell; if (x.length >= 6) { a[0] += x[3]; a[1] += x[4]; a[2] += x[5]; } return a; }, [0, 0, 0]);
        log(`PARDIG vs ThaiWater gauges, ${R.length} hours, ${N} gauge-hours: RMSE ${rm} mm/h, mean hourly r ${mr}; rain hours >= 0.5 mm/h caught ${c[0]}/${c[0] + c[1]}, false ${Math.round(100 * c[2] / Math.max(1, c[0] + c[2]))} %`);
        rainInfo && (rainInfo.gaugesPardig = { hours: R.length, gaugeHours: N, rmse: rm, r: mr, caught: c[0], wet: c[0] + c[1], falseAlarms: c[2] }); }
    }
    // daily observed-rain archive for the Mac evaluation (rainobs-YYYYMMDD.csv, Thai day, written once from 06:00 Thai time, when the
    // GSMaP NRT hours of the day have arrived): GSMaP (cell, bilinear, 0.025° value), radar and PARDIG (cell, fine) at the Air4Thai
    // stations and at the ThaiWater gauges
    try {
      const yday = thaiDate(now - 24 * HOUR), rf = path.join(DATA, 'history', yday.slice(0, 7), `rainobs-${yday.replace(/-/g, '')}.csv`);
      if (new Date(now + 7 * HOUR).getUTCHours() >= 6 && await fs.access(rf).then(() => false, () => true)) {   // from 06:00 Thai (GSMaP NRT for 24:00 arrives ~05:00; NOW fills any gap), before the Mac's 09:30 evaluation
        const d0 = Date.parse(yday + 'T00:00:00+07:00'), rowsR = []; let nH = 0;
        for (let te = d0 + HOUR; te <= d0 + 24 * HOUR; te += HOUR) { const ts = te - HOUR, hasG = !!gcache.hours?.[ts], hasP = !!pcache?.hours?.[ts]; if (!hasG && !hasP && !rcache?.hours?.[ts]) continue; nH++;   // an hour counts with GSMaP or the radar: the radar truth is written even when GSMaP is missing
          const he = new Date(te).toISOString().slice(0, 13) + ':00Z';
          for (const s of a4tSt) { const g = hasG ? await gsmapAt(gcache, DATA, s.lat, s.lon, ts) : null, pd = hasP ? await gsmapAt(pcache, DATA, s.lat, s.lon, ts) : null, rd = radarAt(rcache, s.lat, s.lon, ts, RADAR_F0);
            if (g || pd || rd != null) rowsR.push([he, 'a4t', s.id, s.lat, s.lon, '', g?.cell ?? '', g?.bil ?? '', g?.fine ?? '', g?.src ?? '', rd ?? '', pd?.cell ?? '', pd?.fine ?? '']); }
          for (const [la, lo, mm] of state.gaugeRain?.[ts] || []) { const g = hasG ? await gsmapAt(gcache, DATA, la, lo, ts) : null, pd = hasP ? await gsmapAt(pcache, DATA, la, lo, ts) : null;
            rowsR.push([he, 'gauge', '', la, lo, mm, g?.cell ?? '', g?.bil ?? '', g?.fine ?? '', g?.src ?? '', radarAt(rcache, la, lo, ts, RADAR_F0) ?? '', pd?.cell ?? '', pd?.fine ?? '']); } }
        // pardig_* at the end, so readers by position (rainDetectCheck: radar_mmh = column 10) are unchanged
        if (nH >= 20) { await appendCSV(rf, 'hour_end_utc,kind,station_id,lat,lon,gauge_mm,gsmap_cell,gsmap_bil,gsmap_fine,gsmap_src,radar_mmh,pardig_cell,pardig_fine', rowsR); log(`observed-rain archive ${path.basename(rf)}: ${nH} hours, ${rowsR.length} rows`); }
        else log(`observed-rain archive for ${yday}: only ${nH} GSMaP/PARDIG/radar hours held, not written`);
        // the whole radar field of the day, per 0.025° cell: hours seen, hours >= 0.5 mm/h, daily sum (radarDay in radar.mjs), for a fixed
        // ground-clutter map fitted on days the gauges around a cell stay dry (owner, 4 Dec 2026); not read by the forecast
        if (rcache) { const D = radarDay(rcache, d0); if (D.hours >= 20) { await writeJSON(rf.replace(/rainobs-(\d+)\.csv$/, 'radarday-$1.json'), { ...D, factor: RADAR_F0 }); log(`radar day summary ${yday}: ${D.hours} hours, ${D.wetCells} cells wet at least once`); } }
      }
    } catch (e) { log(`observed-rain archive failed: ${e.message}`); }
  } catch (e) { log(`GSMaP observed rain failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=GSMaP rain::${e.message}`); }

  // AIFS ENS as a met-like object (developer page, TEST; scripts/aifs.mjs): read by the same code as the IFS weather below (rain
  // diagnosis against the radar, rain-blend log, temperature downscaling, weather ML), with its own state, logs and fitted weights
  let aiRuns = [], Mai = null;
  if (!SIL) try { aiRuns = await loadAifsRuns(path.join(DATA, 'history'), now);
    if (aiRuns[0] && aiRuns[0].run > now - AIFS.maxAgeH * HOUR) Mai = aifsMet(aiRuns, now - 80 * HOUR, aiRuns[0].times[aiRuns[0].times.length - 1]); } catch (e) { log(`AIFS ENS read failed: ${e.message}`); }

  // 3b'''. radar: score against the gauges (adjustment factor gauge/radar over 7 days), replace ECMWF rain in the met grids where the
  //        radar sees (after GSMaP, so the radar wins inside its coverage), nowcast for the next 3 h, ECMWF timing and amount against
  //        the radar, page file, and the station log used to fit the rain blend (rainfc-YYYYMMDD.csv)
  if (rcache?.hours) try {
    state.radarScored ||= {}; for (const k of Object.keys(state.radarScored)) if (+k < now - 48 * HOUR) delete state.radarScored[k];
    state.radarScore = (state.radarScore || []).filter(r => Date.parse(r.hour.replace('Z', ':00Z')) > now - 7 * 24 * HOUR);
    const sc = scoreRadar(state.gaugeRain, rcache, state.radarScored, state.radarScore); state.radarScore = [...state.radarScore.filter(r => !sc.rows.some(x => x.hour === r.hour)), ...sc.rows].slice(-200); state.radarFactor = sc.factor;
    const R = state.radarScore, N = R.reduce((a, r) => a + r.n, 0);
    if (R.length) { const m = `radar vs ThaiWater gauges, ${R.length} hours, ${N} gauge-hours (${sc.nWet} wet ≥0.5 mm): RMSE ${+Math.sqrt(R.reduce((a, r) => a + r.n * r.rmse ** 2, 0) / N).toFixed(3)} mm/h, mean hourly r ${+(R.filter(r => r.r != null).reduce((a, r) => a + r.n * r.r, 0) / Math.max(1, R.filter(r => r.r != null).reduce((a, r) => a + r.n, 0))).toFixed(3)}, hits ${+(R.reduce((a, r) => a + (r.pod ?? 0) * r.wet, 0) / Math.max(1, R.reduce((a, r) => a + r.wet, 0))).toFixed(2)}, false alarms ${+(R.filter(r => r.far != null).reduce((a, r) => a + r.far, 0) / Math.max(1, R.filter(r => r.far != null).length)).toFixed(2)}; gauge/radar factor ${sc.factor}${sc.nWet < 200 ? ' (1 until 200 wet pairs)' : ''}`;
      log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=radar vs gauges::${m}`); }
    let nRep = 0; if (met) nRep = mergeRadarIntoMet(met, rcache, sc.factor);
    const nc = radarNowcast(rcache);
    log(`radar: ECMWF rain replaced at ${nRep} node-hours; nowcast ${nc ? `${nc.hours.length} h from ${new Date(nc.t0).toISOString().slice(11, 16)}Z, echo motion ${nc.motion.u} / ${nc.motion.v} km/h E/N (${nc.motion.blocks} of ${nc.motion.of} blocks)` : 'not possible (fewer than 3 consecutive frames)'}`);
    const webR = webRadar(rcache, now, sc.factor, nc);
    if (webR) { const ro = await readJSON(path.join(DATA, 'rain-obs.json'), null) || { times: [], d: [], src: [] }; ro.radar = webR; await writeJSON(path.join(DATA, 'rain-obs.json'), ro);
      rainInfo ||= { file: 'data/rain-obs.json', times: [], src: null }; rainInfo.radar = { latest: rcache.latest, factor: sc.factor, hours: webR.times.length, nowcast: nc ? { t0: nc.t0, hours: nc.hours, motion: nc.motion } : null, covered: rcache.cover?.covered ?? rcache.mask?.covered ?? null, apiCovered: rcache.mask?.covered ?? null }; }
    // ECMWF against the radar over the last 72 h: timing shift and amount factor field (published; applied by the page with CFG.rainBlend)
    let D = null;
    if (met) { const metPure = await readJSON(path.join(DATA, 'met.json'), null);   // as issued: met.json is written before any observation is merged
      if (metPure) { D = rainDiag(metPure, rcache, sc.factor, now, sampleMet);
        if (D) { state.rainDiag = D; const m = `ECMWF vs radar, last ${D.hours} h: best timing shift ${D.shiftH} h (r by shift ${JSON.stringify(D.rByShift)}; kept only with ≥ ${200} wet node-hours and a gain ≥ 0.02, ${D.nWet} wet), amount factor radar/ECMWF ${D.meanFactor} (mean over ${D.nNodes} nodes)`;
          log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=ECMWF vs radar::${m}`); } } }
    D ||= state.rainDiag || null;
    let Dai = null;   // the same diagnosis of AIFS ENS (its ensemble-mean rain of each hour = the 6-h block rate)
    if (Mai) { try { Dai = rainDiag(Mai, rcache, sc.factor, now, sampleMet); } catch (e) { log(`AIFS ENS vs radar failed: ${e.message}`); }
      if (Dai) { state.rainDiagAi = Dai; log(`AIFS ENS vs radar, last ${Dai.hours} h: best timing shift ${Dai.shiftH} h (r by shift ${JSON.stringify(Dai.rByShift)}, ${Dai.nWet} wet), amount factor radar/AIFS ${Dai.meanFactor} (mean over ${Dai.nNodes} nodes)`); }
      else Dai = state.rainDiagAi || null; }
    // station log for fitting the rain blend (every 3 h): ECMWF, ECMWF shifted, ECMWF × amount factor, diurnal persistence and nowcast
    // at the hourly stations by lead; the truth is the gauge-adjusted radar of the hour in rainobs-*.csv (radar_mmh)
    if (met && a4tSt.length && new Date(now).getUTCHours() % 3 === 0) { const rows = [], iss = new Date(now).toISOString().slice(0, 16) + 'Z', H0 = Math.floor(now / HOUR) * HOUR;
      const Hobs = rcache.latest ? Math.floor(rcache.latest / HOUR) * HOUR - HOUR : H0 - 2 * HOUR;   // latest complete radar hour (start)
      // The "shift" member is read from the met grids AFTER observed rain replaced their past hours, as the page reads it: with a
      // negative shift, leads 1-2 take hours already observed, so the member is partly recent observed rain, not ECMWF read
      // earlier (found Nov 2026; the fitted 1-2 h weights were fitted and verified on exactly this member, so they stand).
      // ecmwf_shift_pure_mmh logs the same reading from the pure ECMWF fields (met.json), so a later fit can tell the two apart.
      const metPure = D && D.shiftH ? await readJSON(path.join(DATA, 'met.json'), null) : null;
      // ecpr_mmh (last column): the ECMWF open-data rain the page uses as its base (data/ecmwf-pr.json, written by ecmwf_pr.py before
      // this step and published with this run), read as the page's ecprAt reads it, before CHELSA and any blend; empty where the page
      // falls back to the met rain. Logged only, so the blend can be refitted on the page's base (fit_rain_blend.py --base ecpr).
      const ECPR = await loadEcpr(path.join(DATA, 'ecmwf-pr.json'));
      for (const L of CFG.rainLogLeads) { const H = H0 + (L - 1) * HOUR, ki = nc ? nc.hours.indexOf(H) : -1;
        for (const st of a4tSt) { const e = sampleMet(met, st.lat, st.lon, H + HOUR)?.pr; if (e == null) continue;
          const es = D ? sampleMet(met, st.lat, st.lon, H + HOUR + D.shiftH * HOUR)?.pr : null, fa = D ? diagFactorAt(D, st.lat, st.lon) : null, pe = persistAt(rcache, sc.factor, st.lat, st.lon, H, Hobs);
          const esP = !D ? null : D.shiftH ? (metPure ? sampleMet(metPure, st.lat, st.lon, H + HOUR + D.shiftH * HOUR)?.pr : null) : es;
          let nv = ''; if (ki >= 0) {   // also the running hour, which the page blends at lead 1 (until 1 Jan 2027 it was left empty when the newest frame was later than H)
             const G = webR, ix = Math.round((st.lon - G.lon0) / G.step), iy = Math.round((st.lat - G.lat0) / G.step); if (ix >= 0 && iy >= 0 && ix < G.nx && iy < G.ny) { const q = nc.fields[ki][iy * G.nx + ix]; if (q >= 0) nv = +(q / 10 * sc.factor).toFixed(2); } }
          // AIFS ENS (aifs_*: the same three model members from AIFS and its own diagnosis; persistence and nowcast are shared)
          // (aifs_shift_mmh reads the pure AIFS fields, as the page does: compare an AIFS fit with an IFS fit on ecmwf_shift_pure_mmh)
          const ok = v => (v != null && Number.isFinite(v) ? +v.toFixed(2) : ''), ea = Mai ? sampleMet(Mai, st.lat, st.lon, H + HOUR).pr : null;
          const eaS = Mai && Dai ? sampleMet(Mai, st.lat, st.lon, H + HOUR + Dai.shiftH * HOUR).pr : null, faA = Dai ? diagFactorAt(Dai, st.lat, st.lon) : null;
          rows.push([iss, new Date(H).toISOString().slice(0, 13) + ':00Z', L, st.id, st.lat, st.lon, +e.toFixed(2), es == null ? '' : +es.toFixed(2), fa == null ? '' : +(e * fa).toFixed(2), pe ?? '', nv, +(await rainFactor(DATA, st.lat, st.lon, H)).toFixed(3), esP == null ? '' : +esP.toFixed(2), (v => v === undefined ? '' : +v.toFixed(3))(ecprAt(ECPR, st.lat, st.lon, H + HOUR)),
            ok(ea), ok(eaS), faA == null ? '' : ok(ea * faA)]); } }
      const d = thaiDate(now), rfc = path.join(DATA, 'history', d.slice(0, 7), `rainfc-${d.replace(/-/g, '')}.csv`);
      const rfcHdr = 'issued_utc,hour_start_utc,lead_h,station_id,lat,lon,ecmwf_mmh,ecmwf_shift_mmh,ecmwf_amount_mmh,persist_mmh,nowcast_mmh,chelsa_factor,ecmwf_shift_pure_mmh,ecpr_mmh,aifs_mmh,aifs_shift_mmh,aifs_amount_mmh';
      const rfcText = await fs.readFile(rfc, 'utf8').catch(() => null);
      if (rfcText != null && rfcText.includes('\n' + iss.slice(0, 13))) log('rain forecast log: this issue hour is already logged (second run in the hour)');   // fit_rain_blend.py does not dedupe
      else { // a day's file begun before a column was added keeps its own header's columns (rows cut to that header: no column under
        // a wrong name, as happened in rainfc-20261116.csv); a new file gets the full header, so ecpr_mmh starts with the next day's file
        const nCol = logCols(rfcText, rfcHdr); await appendCSV(rfc, rfcHdr, nCol < rfcHdr.split(',').length ? rows.map(r => r.slice(0, nCol)) : rows);
      log(`rain forecast log: ${rows.length} station-leads${nCol < rfcHdr.split(',').length ? ` (${nCol} columns, as the file's header)` : ''}`); } }
    if (D) rainInfo && (rainInfo.corr = { t: D.t, shiftH: D.shiftH, lon0: D.lon0, lat0: D.lat0, step: D.step, nx: D.nx, ny: D.ny, lnf100: D.lnf100, w: CFG.rainBlend, latestH: rcache.latest ? Math.floor(rcache.latest / HOUR) * HOUR - HOUR : null });
    if (Dai) rainInfo && (rainInfo.corrAifs = { t: Dai.t, shiftH: Dai.shiftH, lon0: Dai.lon0, lat0: Dai.lat0, step: Dai.step, nx: Dai.nx, ny: Dai.ny, lnf100: Dai.lnf100, w: CFG.rainBlendAifs, latestH: rcache.latest ? Math.floor(rcache.latest / HOUR) * HOUR - HOUR : null });
  } catch (e) { log(`radar scoring/nowcast failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=radar::${e.message}`); }

  // compact copy for the page: 36 h back (dispersion spin-up) to 75 h ahead (longest forecast option + interpolation)
  if (met) { const web = packMet(met, now - 36 * HOUR, now + 75 * HOUR); await writeJSON(path.join(DATA, 'met-web.json'), web);
    log(`met-web: ${web.times.length} h, ${(JSON.stringify(web).length / 1024).toFixed(0)} KB (full ${(JSON.stringify(met).length / 1024).toFixed(0)} KB)`);
    // winds at several heights for the page's backward trajectories: 48 h back from now, to the end of the forecast
    const tr = packTraj(met, now - 49 * HOUR, now + 75 * HOUR);
    if (tr) { await writeJSON(path.join(DATA, 'met-traj.json'), tr); log(`met-traj: ${tr.times.length} h, ${(JSON.stringify(tr).length / 1024).toFixed(0)} KB`); }
    else log('met-traj: no upper winds in met.json yet (written after the next meteorology refresh)'); }

  globalThis.TIMER('t2+wxml');
  // 3b'. 2-m temperature downscaled to 0.025° (live forecast only; scripts/t2down.mjs): terrain lapse-rate correction on a 0.025° DEM
  //      plus the Air4Thai stations' residuals kriged (24-h mean kept, latest anomaly faded with lead). The page assembles the field.
  let t2Info = null, aifsInfo = null;
  if (met && !late('t2 downscaling and weather ML')) try {
    let dem25 = await readJSON(path.join(DATA, 'static', 'elev025.json'), null);
    const key25 = `${CFG.bbox.join(',')}|${T2CFG.demStep}`;
    if (!dem25 || dem25.key !== key25) {
      const d = await buildDEM(CFG.bbox, T2CFG.demStep, { log, fetchTile: async (z, x, y) =>
        Buffer.from(await (await get(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`)).arrayBuffer()) });
      d.key = key25; dem25 = packDEM(d); await writeJSON(path.join(DATA, 'static', 'elev025.json'), dem25);
      log(`DEM 0.025° for temperature: ${d.nx}×${d.ny}, ${(JSON.stringify(dem25).length / 1048576).toFixed(1)} MB`);
    }
    const demV = { ...dem25, values: (() => { const v = new Float64Array(dem25.nx * dem25.ny); for (let iy = 0; iy < dem25.ny; iy++) { let q = 0; for (let ix = 0; ix < dem25.nx; ix++) { q += dem25.values[iy * dem25.nx + ix]; v[iy * dem25.nx + ix] = q; } } return v; })() };
    const obsT = a4tSt.map(s => ({ id: s.id, lat: s.lat, lon: s.lon, rows: (a4tH.get(s.id) || []).filter(r => r[2]?.t2 != null).map(r => [r[0], r[2].t2]) }));
    const note = m => { log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=t2 downscaling::${m}`); };   // annotation: readable through the API
    const r = downscaleT2(met, demV, obsT, now, { sampleMet, sampleGrid, log: note }), t2SeaLevelAt = (la, lo, t) => t2SeaLevel(met, la, lo, t);
    if (r?.file) await writeJSON(path.join(DATA, 't2-corr.json'), r.file);
    if (r?.cv) { state.t2cv ||= []; state.t2cv.push([r.cv.hour, r.cv.n, r.cv.ecmwf.rmse, r.cv.terrain.rmse, r.cv.stations.rmse, +r.cv.useMean, +r.cv.useAnom]); state.t2cv = state.t2cv.slice(-200); }
    // true forecast check at the stations: +24 h predictions stored now, scored when that hour has been measured (state.t2fc → state.t2score)
    if (r?.cv) {
      const F = r.file, fieldAt = (arr, lat, lon) => { if (!F || !arr) return 0; const fx = Math.round((lon - F.lon0) / F.step), fy = Math.round((lat - F.lat0) / F.step);
        if (fx < 0 || fy < 0 || fx >= F.nx || fy >= F.ny) return 0; let q = 0; for (let ix = 0; ix <= fx; ix++) q += arr[fy * F.nx + ix]; return q / F.scale; };
      const tA = F?.tA ?? Math.floor(now / HOUR) * HOUR, tv = tA + 24 * HOUR, fade = F?.use?.anom ? Math.exp(-24 / T2CFG.efoldH) : 0, meanV = F?.use?.[t2Bin(tv)] ? F[t2Bin(tv) === 'day' ? 'meanDay' : 'meanNight'] : null;
      state.t2fc ||= {}; state.t2fc[tv] = Object.fromEntries(obsT.map(o => { const z = sampleGrid(demV, o.lat, o.lon) ?? 0, sl = t2SeaLevelAt(o.lat, o.lon, tv), b = sampleMet(met, o.lat, o.lon, tv)?.t2;
        if (sl == null || b == null) return null; const ter = sl - T2CFG.lapse * z;
        return [o.id, [+b.toFixed(2), +ter.toFixed(2), +(ter + fieldAt(meanV, o.lat, o.lon) + fade * fieldAt(F?.anom, o.lat, o.lon)).toFixed(2)]]; }).filter(Boolean));
      state.t2score ||= [];
      for (const k of Object.keys(state.t2fc)) { const tk = +k; if (tk > now - HOUR) continue;
        const e = [[], [], []]; for (const o of obsT) { const p = state.t2fc[k][o.id], ob = o.rows.find(r => r[0] === tk); if (!p || !ob) continue; p.forEach((v, i) => e[i].push(v - ob[1])); }
        if (e[0].length >= 10 || tk < now - 30 * HOUR) { if (e[0].length >= 10) { const rm = a => +Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length).toFixed(2);
            state.t2score.push([new Date(tk).toISOString().slice(0, 13) + 'Z', e[0].length, rm(e[0]), rm(e[1]), rm(e[2])]);
            note(`t2 +24 h forecast at ${e[0].length} stations, valid ${new Date(tk).toISOString().slice(0, 13)}Z: RMSE ECMWF ${rm(e[0])} → terrain ${rm(e[1])} → + stations ${rm(e[2])} °C`); }
          delete state.t2fc[k]; } }
      state.t2score = state.t2score.slice(-400);
    }
    // self-learning correction of temperature and rain (scripts/mlwx.mjs, same five experts as PM2.5): once a day, from 07:00 Thai time
    // (the observed-rain archive of yesterday is written from 06:00), score and retrain; every hour, correct the stations' forecasts
    // when an expert has earned weight, log both versions, and spread the corrections over the map (wx-ml.json)
    const wxMeta = new Map(a4tSt.map(s => [String(s.id), { lat: s.lat, lon: s.lon }])), thH = new Date(now + 7 * HOUR).getUTCHours(), ydayW = thaiDate(now - 24 * HOUR);
    state.wxml ||= { t2: {}, pr: {} }; state.wxml.rh ||= {}; state.wxml.ws ||= {};   // rh, ws: candidates (logged and checked, not shown yet)
    // the rain engine and the rain check need yesterday's observed-rain archive: wait for it until noon (it is written from 06:00
    // unless the rain block was skipped or too few hours were held), then go on without it rather than never learn the day
    // AIFS ENS (developer page, TEST, owner 3 Dec 2026: the same methods, only the input differs): the same temperature downscaling
    // and the same weather ML with its own experts (state.wxmlAi), log (wxfai-*.csv), training store (mltrain/ai/) and gates;
    // nothing of it reaches the IFS weather, the smoke model or the public page
    let rAi = null;
    if (Mai) try { rAi = downscaleT2(Mai, demV, obsT, now, { sampleMet, sampleGrid, log: m => log('AIFS ENS ' + m) });
      if (rAi?.file) await writeJSON(path.join(DATA, 'aifs-t2corr.json'), rAi.file); } catch (e) { rAi = null; log(`AIFS ENS t2 downscaling failed: ${e.message}`); }   // never the IFS steps' failure
    if (!rAi?.file) await fs.rm(path.join(DATA, 'aifs-t2corr.json'), { force: true });
    if (!SIL) { state.wxmlAi ||= {}; for (const v of ['t2', 'pr', 'rh', 'ws']) state.wxmlAi[v] ||= {}; }
    const WXS = [{ id: 'ifs', name: '', src: 'ECMWF', st: state.wxml, met, t2r: r, prefix: 'wxf', store: path.join(DATA, 'mltrain'), field: 'wx-ml.json', rec: 'mlwx' },
      ...(SIL ? [] : [{ id: 'aifs', name: 'AIFS ENS ', src: 'AIFS', st: state.wxmlAi, met: Mai, t2r: rAi, prefix: 'wxfai', store: path.join(DATA, 'mltrain', 'ai'), field: 'wx-ml-aifs.json', rec: 'mlwxai' }])];
    const roW = await fs.access(path.join(DATA, 'history', ydayW.slice(0, 7), `rainobs-${ydayW.replace(/-/g, '')}.csv`)).then(() => true, () => false);
    for (const W of WXS) if (thH >= 7 && W.st.lastDay !== ydayW && (roW || thH >= 12)) {
      try {
        const dayStart = Date.parse(ydayW + 'T00:00:00+07:00'), dayEnd = dayStart + 864e5;
        const D = await loadWxDataset(path.join(DATA, 'history'), wxMeta, { from: dayEnd - 36 * 864e5, to: dayEnd, prefix: W.prefix, drop: wxqcDrop(state.wxqc) }), recs = {};
        for (const [v, eng, names] of [['t2', T2ENG, T2_NAMES], ['pr', PRENG, PR_NAMES], ['rh', RHENG, RH_NAMES], ['ws', WSENG, WS_NAMES]]) {
          if (W.st[v].lastDay === ydayW) continue;   // already learned this day (a retry after the other variable failed): do not score it twice
          const nSt = await storeWxDay(W.store, v, names, D[v], dayStart, zlib.gzipSync);
          const nBack = await backfillStore(path.join(W.store, 'wx', v), dayStart, d0 => storeWxDay(W.store, v, names, D[v], d0, zlib.gzipSync));
          if (nBack) log(`${W.name}ML ${v}: ${nBack} missing day(s) of the training store rebuilt from the logs`);
          const sea = await loadWxSeason(W.store, v, names, dayStart + 12 * HOUR, zlib.gunzipSync, dayEnd, wxqcSeasonDrop(state.wxqc));
          if (D[v].length) recs[v] = eng.dailyLearn(W.st[v], D[v], { now, dayStart, dayEnd, seasonRows: sea, label: W.name + v, log });
          else log(`${W.name}ML ${v}: no verified rows yet (weather logs start ${W.id === 'ifs' ? '7 Oct' : '4 Dec'} 2026)`);
          if (recs[v]) recs[v].stored = nSt;
        }
        W.st.pr.detect = await rainDetectCheck(path.join(DATA, 'history'), dayEnd, 14, W.prefix);
        { const k = W.st.pr.detect; log(`${W.name}weather ML rain correction check (${k.days} d, ${k.nDays} with rows, ${k.n} station-hours, ${k.wet} wet): rain hours caught ${k.hit_m} corrected vs ${k.hit_f} uncorrected, ${k.diff} station-hours on the other side of 0.5 mm/h, false alarms ${Math.round(k.fa_m * 100)} % vs ${Math.round(k.fa_f * 100)} % -> ${k.ok ? 'published' : 'NOT published'}`); }
        for (const v of ['rh', 'ws']) { const k = W.st[v].check = await wxCandCheck(path.join(DATA, 'history'), v, dayEnd, 14, W.prefix, wxqcDrop(state.wxqc));
          log(`${W.name}weather ML ${v === 'rh' ? 'humidity' : 'wind'} candidate check (${k.days} d, ${k.n} station-hours from ${k.nDays} days): ${k.n ? `RMSE ${k.rmse_m} corrected vs ${k.rmse_f} ${W.src}, bias ${k.bias_m} vs ${k.bias_f} -> ${k.ok ? 'passed' : 'not passed'}` : 'no verified rows yet -> not passed'} (shown on the page while it passes)`); }
        W.st.lastDay = ydayW;
        await writeJSON(path.join(DATA, 'history', ydayW.slice(0, 7), `${W.rec}-${ydayW.replace(/-/g, '')}.json`), recs);
      } catch (e) { log(`${W.name}weather ML daily learning failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=weather ML::${e.message}`); }
    }
    let wxmlInfo = null, wxmlAiInfo = null;
    for (const W of WXS) if (W.met) try {
      let info = null; const met = W.met, r = W.t2r;   // the source's weather and its temperature downscaling (IFS: the met grids and r above)
      const iso0 = new Date(now).toISOString(), stamp0 = iso0.slice(0, 13).replace(/[-:]/g, ''), wxf = path.join(DATA, 'history', iso0.slice(0, 7), `${W.prefix}-${stamp0}.csv`);
      const tI = Math.floor(now / HOUR) * HOUR, onT = T2ENG.active(W.st.t2), candP = PRENG.active(W.st.pr), onP = candP && W.st.pr.detect?.ok === true;   // candP: logged (pr_ml) for the check; onP: published
      // issue-time inputs: measured temperature of the last full hour and its lead-1 forecast (previous runs' logs); observed rain 2 h back
      const prevF = new Map(), pIso = new Date(tI - 2 * HOUR).toISOString();
      const prevH = new Map(), prevW = new Map();
      try { const txt = await fs.readFile(path.join(DATA, 'history', pIso.slice(0, 7), `${W.prefix}-${pIso.slice(0, 13).replace(/[-:]/g, '')}.csv`), 'utf8');
        const [hd, ...ls] = txt.trim().split('\n'), hc = hd.split(','), iH = hc.indexOf('rh_ecmwf'), iW = hc.indexOf('ws_ecmwf');
        for (const l of ls) { const v = l.split(','); if (v[3] !== '1') continue; if (v[7] !== '' && isFinite(+v[7])) prevF.set(v[2], +v[7]);
          if (iH >= 0 && v[iH] !== '' && isFinite(+v[iH])) prevH.set(v[2], +v[iH]); if (iW >= 0 && v[iW] !== '' && isFinite(+v[iW])) prevW.set(v[2], +v[iW]); } } catch {}   // '' stays missing, as in training
      // humidity and wind: logged (rh_ml, ws_ml) once an expert is active; published on the page only while wxCandCheck passes (owner, 11 Dec 2026)
      const onH = RHENG.active(W.st.rh), onW = WSENG.active(W.st.ws), pubH = onH && W.st.rh.check?.ok === true, pubW = onW && W.st.ws.check?.ok === true, obsW = (id, t) => (a4tH.get(id) || []).find(x => x[0] === t)?.[2] || null;
      const obsAt = (id, t) => { const row = (a4tH.get(id) || []).find(x => x[0] === t); return row?.[2]?.t2 ?? null; };
      const leads = [...new Set([...CFG.logLeads, ...WXML.leads])].sort((a, b) => a - b), rowsW = [], corrT = new Map(), corrP = new Map(), corrH = new Map(), corrW = new Map();
      for (const s of a4tSt) {
        const z = sampleGrid(demV, s.lat, s.lon) ?? 0, oT = obsAt(s.id, tI - HOUR), fT = prevF.get(String(s.id)), oWx = obsW(s.id, tI - HOUR), fH = prevH.get(String(s.id)), fW = prevW.get(String(s.id));
        let obsLast = NaN, obs6 = 0, k6 = 0;
        // recent rain as in training (mlwx loadWxObs): the gauge-adjusted radar where it sees the station, GSMaP otherwise
        { const rd = radarAt(rcache, s.lat, s.lon, tI - 3 * HOUR, RADAR_F0); if (rd != null) obsLast = rd; else if (gcacheG) { const g = await gsmapAt(gcacheG, DATA, s.lat, s.lon, tI - 3 * HOUR); if (g) obsLast = g.fine; }
          for (let te = tI - 7 * HOUR; te <= tI - 2 * HOUR; te += HOUR) { const r6 = radarAt(rcache, s.lat, s.lon, te - HOUR, RADAR_F0); if (r6 != null) { obs6 += r6; k6++; continue; }
            if (gcacheG) { const q = await gsmapAt(gcacheG, DATA, s.lat, s.lon, te - HOUR); if (q) { obs6 += q.fine; k6++; } } } }
        for (const L of leads) {
          const tv = tI + L * HOUR, tm = tv - T2CFG.obsOffsetMs, m = sampleMet(met, s.lat, s.lon, tm), mp = sampleMet(met, s.lat, s.lon, tv), d = t2Down(met, demV, r?.file || null, s.lat, s.lon, tm, sampleGrid, tv);
          const prF = mp?.pr != null ? mp.pr * await rainFactor(DATA, s.lat, s.lon, tv) : null;
          const o = { lead: L, tValid: tv, lat: s.lat, lon: s.lon, elev: Math.round(z), t2: d.down, t2e: m?.t2, pr: prF, oT2: oT ?? NaN, lastErr: oT != null && fT != null && isFinite(fT) ? oT - fT : NaN, obsLast, obs6: k6 >= 4 ? obs6 * 6 / k6 : NaN };
          const cT = onT && d.down != null ? T2ENG.correction(W.st.t2, { lead: L, hloc: new Date(tv + 7 * HOUR).getUTCHours(), x: t2Features(o) }) : 0;
          const cP = candP && prF != null ? PRENG.correction(W.st.pr, { lead: L, hloc: new Date(tv + 7 * HOUR).getUTCHours(), x: prFeatures(o) }) : 0;
          // humidity and 10-m wind at the station (ECMWF at valid − 30 min, as the Air4Thai hourly means), and their candidate corrections
          const rhE = m?.rh != null && Number.isFinite(m.rh) ? m.rh : null, wsE = m && Number.isFinite(m.ws10) ? m.ws10 : m && Number.isFinite(m.u10) ? Math.hypot(m.u10, m.v10) : null;   // ws10: an ensemble's mean member speed (AIFS; the speed of the mean wind is lower), else the model's own speed
          Object.assign(o, { rh: rhE ?? NaN, oRH: oWx?.rh ?? NaN, lastErrRH: oWx?.rh != null && fH != null ? oWx.rh - fH : NaN, ws: wsE ?? NaN, ws100: m?.ws ?? NaN, oWS: oWx?.ws ?? NaN, lastErrWS: oWx?.ws != null && fW != null ? oWx.ws - fW : NaN });
          const cH = onH && rhE != null ? RHENG.correction(W.st.rh, { lead: L, hloc: new Date(tv + 7 * HOUR).getUTCHours(), x: rhFeatures(o) }) : 0;
          const cW = onW && wsE != null ? WSENG.correction(W.st.ws, { lead: L, hloc: new Date(tv + 7 * HOUR).getUTCHours(), x: wsFeatures(o) }) : 0;
          if (WXML.leads.includes(L)) { (corrT.get(L) || corrT.set(L, []).get(L)).push({ lat: s.lat, lon: s.lon, y: cT }); (corrP.get(L) || corrP.set(L, []).get(L)).push({ lat: s.lat, lon: s.lon, y: cP });
            if (rhE != null) (corrH.get(L) || corrH.set(L, []).get(L)).push({ lat: s.lat, lon: s.lon, y: cH }); if (wsE != null) (corrW.get(L) || corrW.set(L, []).get(L)).push({ lat: s.lat, lon: s.lon, y: cW }); }
          if (CFG.logLeads.includes(L)) rowsW.push([new Date(tI).toISOString().slice(0, 13) + ':00Z', new Date(tv).toISOString().slice(0, 13) + ':00Z', s.id, L, Math.round(z),
            m?.t2 != null ? +m.t2.toFixed(2) : '', d.terrain != null ? +d.terrain.toFixed(2) : '', d.down != null ? +d.down.toFixed(2) : '', mp?.pr != null ? +mp.pr.toFixed(2) : '',
            prF != null ? +prF.toFixed(2) : '', d.down != null ? +(d.down + cT).toFixed(2) : '', prF != null ? +Math.max(0, (prF + WXML.rainEps) * Math.exp(cP) - WXML.rainEps).toFixed(2) : '',
            rhE != null ? +rhE.toFixed(1) : '', wsE != null ? +wsE.toFixed(2) : '', m?.ws != null && Number.isFinite(m.ws) ? +m.ws.toFixed(2) : '',
            rhE != null ? +Math.min(100, Math.max(1, rhE + cH)).toFixed(1) : '', wsE != null ? +Math.max(0, wsE + cW).toFixed(2) : '']);
        }
      }
      // weather forecast log for the daily evaluation on the Mac (wxf-YYYYMMDDTHH.csv, one per issue hour): 2-m temperature at valid − 30 min
      // (Air4Thai TEMP is the hourly mean ending at valid) as ECMWF bilinear, terrain-corrected, as shown on the page before learning
      // (t2_down) and after (t2_ml); rain in the hour ending at valid as ECMWF interpolated (pr_ecmwf), × CHELSA factor (pr_fine), after learning (pr_ml)
      // humidity (rh_ecmwf, %) and 10-m / 100-m wind speed (ws_ecmwf, ws100_ecmwf, m/s) at valid − 30 min with their candidate corrections
      // (rh_ml, ws_ml; equal to ECMWF until an expert earns weight; checked daily by wxCandCheck, shown on the page only while it passes)
      if (await fs.access(wxf).then(() => false, () => true)) {
        await appendCSV(wxf, 'issued_utc,valid_utc,station_id,lead_h,elev_m,t2_ecmwf,t2_terrain,t2_down,pr_ecmwf,pr_fine,t2_ml,pr_ml,rh_ecmwf,ws_ecmwf,ws100_ecmwf,rh_ml,ws_ml', rowsW);
        log(`${W.name}weather forecast log ${path.basename(wxf)}: ${rowsW.length} rows`);
      }
      // 10-m wind at the SYNOP weather stations (owner, 11 Dec 2026; logging for a test only, nothing uses it yet): the MicroMet test of
      // 11 Dec (243 stations, 6 Nov-10 Dec) found ECMWF 10-m wind about 1.1 m/s too strong against the stations' 10-m anemometers, while
      // the wind correction learns from Air4Thai sensors a few metres up in towns. Model wind at the 3-hourly report times (the SYNOP wind is
      // the 10-min mean ending at the hour, so at the valid time itself), leads 3-48 h, from the runs issued at 00, 06, 12 and 18 UTC;
      // the reports (ws, wd, anem) are in synop-*.csv. synwx-* for the IFS weather, synwxai-* for AIFS ENS (same columns).
      if (tI % (6 * HOUR) === 0) try {
        const synF = path.join(DATA, 'history', iso0.slice(0, 7), `syn${W.prefix.replace(/^wxf/, 'wx')}-${stamp0}.csv`);
        if (await fs.access(synF).then(() => false, () => true)) {
          const { stations: syn = [] } = await readJSON(path.join(DATA, 'static', 'synop-stations.json'), {}), rowsS = [];
          for (const [id, , , lat, lon, alt] of syn) for (let L = 3; L <= 48; L += 3) {
            const tv = tI + L * HOUR, m = sampleMet(met, lat, lon, tv); if (!m) continue;
            const u = m.u10 ?? m.u, v = m.v10 ?? m.v, ws = Number.isFinite(m.ws10) ? m.ws10 : Number.isFinite(u) && Number.isFinite(v) ? Math.hypot(u, v) : null;
            if (ws == null) continue;
            rowsS.push([new Date(tI).toISOString().slice(0, 13) + ':00Z', new Date(tv).toISOString().slice(0, 13) + ':00Z', id, L, alt ?? '', +ws.toFixed(2),
              Number.isFinite(u) && Number.isFinite(v) ? Math.round((Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360) : '', Number.isFinite(m.ws) ? +m.ws.toFixed(2) : '',
              Number.isFinite(m.t2) ? +m.t2.toFixed(1) : '']);
          }
          await appendCSV(synF, 'issued_utc,valid_utc,wmo,lead_h,elev_m,ws_ecmwf,wd_ecmwf,ws100_ecmwf,t2_ecmwf', rowsS);
          log(`${W.name}SYNOP wind log ${path.basename(synF)}: ${rowsS.length} rows`);
        }
      } catch (e) { log(`${W.name}SYNOP wind log failed: ${e.message}`); }
      // map: the stations' corrections kriged to 0.1° for each lead (fading to 0 far from stations); the page adds them (temperature, °C)
      // or multiplies (rain, (R + 0.2)·e^c − 0.2) on top of its 0.025° values; humidity (%) and 10-m wind speed (m/s) are added to the ECMWF
      // values (the page then takes the humidity to its 0.025° temperature and scales the wind vector to the corrected speed)
      if (onT || onP || pubH || pubW) {
        const xs = a4tSt.map(s => s.lon), ys = a4tSt.map(s => s.lat), st_ = WXML.fieldStep, pad = 3.6;   // kriging fades to 0 within ≤ 400 km
        const W0 = Math.floor((Math.min(...xs) - pad) / st_) * st_, S0 = Math.floor((Math.min(...ys) - pad) / st_) * st_, E0 = Math.ceil((Math.max(...xs) + pad) / st_) * st_, N0 = Math.ceil((Math.max(...ys) + pad) / st_) * st_;
        const spec = { lon0: +W0.toFixed(3), lat0: +S0.toFixed(3), step: st_, nx: Math.round((E0 - W0) / st_) + 1, ny: Math.round((N0 - S0) / st_) + 1 };
        const enc = (vals, sc) => { const out = new Array(spec.nx * spec.ny); for (let iy = 0; iy < spec.ny; iy++) { let prev = 0; for (let ix = 0; ix < spec.nx; ix++) { const q = Math.round(vals[iy * spec.nx + ix] * sc); out[iy * spec.nx + ix] = q - prev; prev = q; } } return out; };
        const field = (pts, sc) => { if (pts.every(p => Math.abs(p.y) < 1e-6)) return null; const f = krigeField(pts, spec, { K: 16, declusterDeg: 0.25 }); return f ? enc(f.values, sc) : null; };
        const file = { t0: tI, ...spec, enc: 'int-dx', leads: WXML.leads, scaleT2: 100, scalePr: 1000, scaleRh: 10, scaleWs: 100, active: { t2: onT, pr: onP, rh: pubH, ws: pubW },
          t2: onT ? WXML.leads.map(L => field(corrT.get(L) || [], 100)) : null, pr: onP ? WXML.leads.map(L => field(corrP.get(L) || [], 1000)) : null,
          rh: pubH ? WXML.leads.map(L => field(corrH.get(L) || [], 10)) : null, ws: pubW ? WXML.leads.map(L => field(corrW.get(L) || [], 100)) : null };
        await writeJSON(path.join(DATA, W.field), file);
        info = { file: 'data/' + W.field, t0: tI, active: file.active, weights: { t2: W.st.t2.weights, pr: W.st.pr.weights } };
        log(`${W.name}weather ML field: ${WXML.leads.length} leads at ${st_}°, temperature ${onT ? 'on' : 'off'}, rain ${onP ? 'on' : 'off'}, humidity ${pubH ? 'on' : 'off'}, wind ${pubW ? 'on' : 'off'}`);
      }
      if (!info) { await fs.rm(path.join(DATA, W.field), { force: true }); info = { file: null, active: { t2: onT, pr: onP, rh: pubH, ws: pubW }, weights: { t2: W.st.t2.weights || null, pr: W.st.pr.weights || null } }; }
      if (W.id === 'ifs') wxmlInfo = info; else wxmlAiInfo = info;
    } catch (e) { log(`${W.name}weather forecast log / ML failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=weather ML::${e.message}`); }
    // AIFS ENS beside the current weather (developer page, TEST, owner 3 Dec 2026; scripts/aifs.mjs, extracts of scripts/aifs_ens.py):
    // the same downscaling, weather ML and rain blend as the IFS weather (above and in the radar block, with its own experts and weights).
    // Once per AIFS run both forecasts are logged at the Air4Thai stations (aifscmp-*.csv), and once a day both are scored (scripts/aifs_score.mjs).
    if (!SIL) try {
      const R = aiRuns[0];
      // the page file is the run this run used (aifs_ens.py runs after this step and writes only the history file)
      const aiPage = path.join(DATA, 'aifs-ens.json');
      if (R && R.run > now - AIFS.maxAgeH * HOUR) { const iso = new Date(R.run).toISOString();
        await fs.copyFile(path.join(DATA, 'history', iso.slice(0, 7), `aifsens-${iso.slice(0, 13).replace(/[-T]/g, '')}.json`), aiPage);
      } else await fs.rm(aiPage, { force: true });
      if (R && R.run > now - AIFS.maxAgeH * HOUR) {
        state.aifs ||= {};
        if (state.aifs.logged !== R.run) {
          const ECPR = await loadEcpr(path.join(DATA, 'ecmwf-pr.json')), tI = Math.floor(now / HOUR) * HOUR, rows = [], met1 = met.times[met.times.length - 1];
          const iso = t => new Date(t).toISOString().slice(0, 13) + ':00Z', f2 = v => (v == null || !Number.isFinite(v) ? '' : +v.toFixed(2));
          for (const V of R.times) { if (V <= tI || V > tI + AIFS.maxLeadH * HOUR) continue; const tm = V - T2CFG.obsOffsetMs;
            for (const s of a4tSt) {
              const ec = tm <= met1 ? t2Down(met, demV, r?.file || null, s.lat, s.lon, tm, sampleGrid, V) : null, ai = Mai ? t2Down(Mai, demV, rAi?.file || null, s.lat, s.lon, tm, sampleGrid, V) : null;
              let pe = 0, ne = 0;   // the page's rain of the 6 h ending V (ECMWF open data, else the met rain; × CHELSA)
              for (let h = 0; h < 6; h++) { const t = V - h * HOUR, e = ecprAt(ECPR, s.lat, s.lon, t), v = e !== undefined ? e : t <= met1 ? sampleMet(met, s.lat, s.lon, t)?.pr : null;
                if (v != null && Number.isFinite(v)) { pe += v > 0 ? v * await rainFactor(DATA, s.lat, s.lon, t) : 0; ne++; } }
              const pa = aifsBlockAt(R, 'pr', s.lat, s.lon, V), m = V <= met1 ? sampleMet(met, s.lat, s.lon, V) : null;
              rows.push([iso(tI), iso(R.run), iso(V), (V - tI) / HOUR, s.id, Math.round(sampleGrid(demV, s.lat, s.lon) ?? 0), f2(ec?.down), f2(ec?.terrain), f2(aifsAt(R, 't2', s.lat, s.lon, tm)),
                f2(ai?.terrain), f2(ai?.down), f2(aifsAt(R, 't2sd', s.lat, s.lon, tm)), ne === 6 ? f2(pe / 6) : '', pa == null ? '' : f2(pa > 0 ? pa * await rainFactor(DATA, s.lat, s.lon, V) : 0),
                f2(aifsBlockAt(R, 'p1', s.lat, s.lon, V)), m ? f2(Math.hypot(m.u10, m.v10)) : '', f2(aifsAt(R, 'ws10', s.lat, s.lon, V)), R.f.p3 ? f2(aifsBlockAt(R, 'p3', s.lat, s.lon, V)) : '']); } }
          const cf = path.join(DATA, 'history', new Date(R.run).toISOString().slice(0, 7), `aifscmp-${new Date(R.run).toISOString().slice(0, 13).replace(/[-T]/g, '')}.csv`);
          if (rows.length && await fs.access(cf).then(() => false, () => true)) { await appendCSV(cf, AIFS_CMP_HEADER, rows); log(`AIFS ENS comparison log ${path.basename(cf)}: ${rows.length} rows`); }
          state.aifs.logged = R.run;
        }
        if (state.aifs.scored !== thaiDate(now)) { const S = await scoreAifs(path.join(DATA, 'history'), { now, drop: wxqcDrop(state.wxqc) });   // without the measurements the weather sensor check leaves out, as the script run by hand does
          await writeJSON(path.join(DATA, 'aifs-score.json'), S); state.aifs.scored = thaiDate(now);   // (10 Dec 2026: these two had slipped behind the comment above on 9 Dec, so the file was not written and the score ran every hour)
          state.aifs.score = S.byDay.slice(0, 5); state.aifs.scoreDoc = S; log(`AIFS ENS vs current weather scored: ${S.runs} runs, ${S.byDay.reduce((a, d) => a + d.t2.n, 0)} temperature pairs`); }
        // data/aifs-score.json is not carried between runs (not in the Actions cache), so the day's score is kept in the state and the
        // file written again every run: before 11 Dec 2026 only the one run a day that scored published it, and the next deploy dropped it
        else if (state.aifs.scoreDoc) await writeJSON(path.join(DATA, 'aifs-score.json'), state.aifs.scoreDoc);
        aifsInfo = { file: 'data/aifs-ens.json', run: R.run, members: R.members, t1: R.times[R.times.length - 1], oro: !!R.oro, lapse: T2CFG.lapse, efoldH: T2CFG.efoldH,
          corr: rAi?.file ? 'data/aifs-t2corr.json' : null, tA: rAi?.file?.tA ?? null, cv: rAi?.cv ? { ecmwf: rAi.cv.ecmwf, terrain: rAi.cv.terrain, stations: rAi.cv.stations, n: rAi.cv.n } : null,
          cvCurrent: r?.cv ? { ecmwf: r.cv.ecmwf, terrain: r.cv.terrain, stations: r.cv.stations, n: r.cv.n } : null, score: state.aifs.score || null,
          wxml: wxmlAiInfo, rh: !!R.f.rh };
        log(`AIFS ENS (developer page): run ${new Date(R.run).toISOString().slice(0, 13)}Z, ${R.members} members, orography ${R.oro ? 'yes' : 'no'}, station correction ${rAi?.file ? 'on' : 'off'}`);
      }
    } catch (e) { log(`AIFS ENS (developer page) failed: ${e.message}`); }
    t2Info = { wxml: wxmlInfo, dem: 'data/static/elev025.json', demKey: key25, lapse: T2CFG.lapse, efoldH: T2CFG.efoldH, corr: r?.file ? 'data/t2-corr.json' : null, tA: r?.file?.tA ?? null, cv: r?.cv ?? null, score24: (state.t2score || []).slice(-14) };
  } catch (e) { log(`t2 downscaling failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=t2 downscaling::${e.message}`); }

  globalThis.TIMER('hotspots...');
  // 3c. hotspots
  let hot = await firmsHotspots(); let hotReused = false, hotOld = [];
  { // split off the detections before the firmsDays window (UTC days): the map's 48-h view only (CFG.firmsMapDays)
    const cut = Math.floor(now / (24 * HOUR)) * 24 * HOUR - (CFG.firmsDays - 1) * 24 * HOUR;
    hotOld = hot.filter(r => r[3] < cut && r[3] >= now - 48 * HOUR); hot = hot.filter(r => r[3] >= cut);
    if (hotOld.length) log(`FIRMS: ${hotOld.length} older detections (before ${new Date(cut).toISOString().slice(0, 10)}, within 48 h) kept for the map only`); }
  if (!hot.length) {   // FIRMS unreachable or empty: keep the last good set (≤ 12 h old) rather than blanking the map
    const prev = await readJSON(path.join(DATA, 'latest.json'), null);
    const rows = prev?.hotspots?.rows || [], age = now - (prev?.hotspots?.fetched || prev?.generated || 0);
    if (rows.length && age < 12 * HOUR) { hot = rows; hotOld = prev?.hotspots?.older || []; hotReused = true; log(`FIRMS returned nothing; reusing ${rows.length} hotspots from ${Math.round(age / 6e4)} min ago`); }
  }
  // MODIS IGBP land cover at each detection (per-fire fuel type, as in FINN); map cached, refreshed for a new year
  let LC = null;
  try { LC = unpackLandcover(await fs.readFile(path.join(DATA, 'landcover.bin'))); } catch { }
  const yNow = new Date(now).getUTCFullYear();
  if (!LC || (LC.year < yNow - 1 && now - (LC.built || 0) > 30 * 864e5)) {
    try { const nl = await buildLandcover(CFG.bbox, { get, log, year: yNow }); nl.built = now; LC = nl; await fs.writeFile(path.join(DATA, 'landcover.bin'), packLandcover(LC)); }
    catch (e) { log(`land cover unavailable: ${e.message}${LC ? ' (keeping previous map)' : ''}`); if (LC) { LC.built = now; await fs.writeFile(path.join(DATA, 'landcover.bin'), packLandcover(LC)); } }
  }
  if (LC) {
    hot = hot.map(r => [...r.slice(0, 6), landcoverAt(LC, r[0], r[1])]); hotOld = hotOld.map(r => [...r.slice(0, 6), landcoverAt(LC, r[0], r[1])]);
    const cnt = {}; for (const r of hot) cnt[r[6]] = (cnt[r[6]] || 0) + 1;
    log(`land cover at hotspots (IGBP ${LC.year}): ${Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(' ')}`);
  }
  const hotFetched = firmsHotspots.ok && !hotReused ? now : null;   // only a real FIRMS reply resets the age of the hotspot set
  // Daily hotspot archive (hot-YYYYMMDD.csv, by UTC day of detection): the fire-smoke model could not be checked against the
  // stations afterwards, because the detections (time, strength, satellite) were kept nowhere. Written once, from 08:00 UTC, when
  // yesterday's UTC day is complete in FIRMS near-real-time (late passes arrive ~3 h after the overpass).
  try { const dU = new Date(now - 24 * HOUR).toISOString().slice(0, 10), hf = path.join(DATA, 'history', dU.slice(0, 7), `hot-${dU.replace(/-/g, '')}.csv`);
    if (hotFetched && new Date(now).getUTCHours() >= 8 && await fs.access(hf).then(() => false, () => true)) {
      const rowsH = hot.filter(r => new Date(r[3]).toISOString().slice(0, 10) === dU).map(r => [new Date(r[3]).toISOString().slice(0, 16) + 'Z', r[0], r[1], r[2], r[4] ?? '', r[5] ?? '', r[6] ?? '']);
      if (rowsH.length) { await appendCSV(hf, 'time_utc,lat,lon,frp_mw,conf,sat,igbp', rowsH); log(`hotspot archive ${path.basename(hf)}: ${rowsH.length} detections`); } } }
  catch (e) { log(`hotspot archive failed: ${e.message}`); }
  // shadow archive of the candidate sources (CFG.firmsShadow), same day and hour rule; one request a day, CAMS run only
  if (!SIL) try { const dU = new Date(now - 24 * HOUR).toISOString().slice(0, 10), hf = path.join(DATA, 'history', dU.slice(0, 7), `hotm-${dU.replace(/-/g, '')}.csv`);
    const key = (process.env.FIRMS_MAP_KEY || '').trim();
    // state.hotmAsked: the day already asked with a readable reply. A day without detections writes no file, and the request was then
    // repeated every hour until midnight (16 a day on 5 and 6 Dec 2026, when FIRMS had almost no MODIS detections left for the area)
    if (key && CFG.firmsShadow.length && state.hotmAsked !== dU && new Date(now).getUTCHours() >= 8 && await fs.access(hf).then(() => false, () => true)) {
      const rowsM = []; let asked = true;
      for (const src of CFG.firmsShadow) {
        const txt = await (await get(`https://firms.modaps.eosdis.nasa.gov/api/area/csv/${key}/${src}/${CFG.bbox.join(',')}/${CFG.firmsDays}`, {}, 3, 10000, 20e3)).text();
        const lines = txt.trim().split('\n'), head = lines[0].split(','), ix = k => head.indexOf(k);
        if (!head.includes('latitude')) { log(`FIRMS shadow ${src}: unexpected reply: ${txt.slice(0, 120).replace(/\s+/g, ' ')}`); asked = false; continue; }
        let n = 0;
        for (const l of lines.slice(1)) { const v = l.split(','), tm = String(v[ix('acq_time')]).padStart(4, '0'), d = v[ix('acq_date')];
          if (d !== dU) continue; n++;
          rowsM.push([`${d}T${tm.slice(0, 2)}:${tm.slice(2)}Z`, +(+v[ix('latitude')]).toFixed(4), +(+v[ix('longitude')]).toFixed(4), r1(+v[ix('frp')] || 0),
            v[ix('confidence')] ?? '', `${src.split('_')[0]}${ix('satellite') >= 0 ? '-' + v[ix('satellite')] : ''}`, ix('daynight') >= 0 ? v[ix('daynight')] : '']); }
        log(`FIRMS shadow ${src}: ${lines.length - 1} in ${CFG.firmsDays} d, ${n} on ${dU}`);
      }
      if (rowsM.length) { await appendCSV(hf, 'time_utc,lat,lon,frp_mw,conf,sat,daynight', rowsM); log(`shadow hotspot archive ${path.basename(hf)}: ${rowsM.length} detections`); }
      if (asked) state.hotmAsked = dU; } }
  catch (e) { log(`shadow hotspot archive failed: ${e.message}`); }

  // 3d. fire-emission data assimilation (scripts/assim.mjs): the last ~48 h of measurements correct the emissions of each fire
  //     group (0.5° × local day) in our puff model; the rescaled fires give a forecast increment that moves with the wind.
  //     Innovations: measured − CAMS with the station's slow bias removed. The slow bias is learned only from hours with little
  //     modelled fire smoke, so persistent burning-season smoke is not absorbed into it.
  let assim = null;
  // the slow-bias shadow test (29 Nov - 17 Dec 2026, not taken; see CFG.kfSlow) is over: its states are dropped once
  for (const k of ['kfSlowW', 'kfAW', 'incFcW', 'assimKappaW']) if (k in state) { delete state[k]; log(`slow-bias shadow test ended: state.${k} removed`); }
  if (CFG.assimilate && met && hot.length) {
    try {
      const M = loadModel();
      const hots = hot.map(([lat, lon, frp, t, conf, sat, igbp]) => ({ lat, lon, frp, t, igbp: igbp ?? null, sat: sat || 'VIIRS', level: conf === 'l' ? 'l' : conf === 'h' ? 'h' : 'n', pass: `${sat}|${Math.round(t / 6e5)}` }));
      const aobs = [];
      stations.forEach((s, i) => {
        if (!s.monitor) return;   // reference monitors only: uncorrected low-cost sensors (humidity growth of optical PM) would bias the emission factors
        const kind = kindOf(s), bs = state.kfSlow[s.id]?.b || 0, H = obsH(s.id);
        // 24-h-mean stations: two non-overlapping values (latest and 24 h before) to limit correlated repeats
        const use = kind === '24' ? H.filter(([t]) => { const last = H[H.length - 1][0]; return t === last || Math.abs(t - (last - 24 * HOUR)) < HOUR / 2; }) : H;
        for (const [t, v] of use) {
          const raw = kind === '24' ? mean24T(C.times, C.st[i], t) : interpT(C.times, C.st[i], kind === 'hm' ? t - HOUR / 2 : t); if (raw == null) continue;
          aobs.push({ id: s.id, lat: s.lat, lon: s.lon, t, y: v, c: (raw + 1) * Math.exp(bs) - 1, kind }); } });
      assim = assimilateFires({ M, hots, W: { times: met.times, sample: (la, lo, t) => sampleMet(met, la, lo, t) }, obs: aobs, now, kappa: state.assimKappa || undefined, log });
      assim.at = now;
      if (assim.status === 'ok') state.assimKappa = assim.kappaNext; else log(`fire assimilation: ${assim.status}`);
      if (assim.diag) log(`fire model at the monitors (last ${assim.cfg.windowH} h): ${assim.diag.nObs} observations, modelled fire smoke >= 0.1 µg/m³ at ${assim.diag.n01}, >= 1 at ${assim.diag.n1}, highest ${assim.diag.maxF}; ${assim.diag.nSrc} fire clusters, FRP total ${assim.diag.frp} MW`);
    } catch (e) { log(`fire assimilation failed: ${e.message}`); assim = null; }
  }
  const incAt = (s, t, kind) => assim?.inc ? assim.incAt(s.lat, s.lon, t, kind) : 0;
  const fireAt = (s, t, kind) => assim?.prior ? assim.fireAt(s.lat, s.lon, t, kind) : 0;

  // 3e. Kalman filters, in sequence after the assimilation:
  //     kf   — bias of CAMS (public forecast, unchanged method)
  //     kfA  — bias of CAMS + assimilation increment (corrects only what the assimilation leaves; no double counting)
  //     kfSlow — slow bias of CAMS, updated only at hours with < 1 µg/m³ of modelled fire smoke
  state.kfA ||= {}; state.incFc ||= {};
  // a spike whose hour the filters already took in (dropped only now): start that station's filters again, once (obsqc.mjs)
  { const rs = resetAfterSpikes(spikeDrops, (state.spikeSeen ||= {}), [state.kf, state.kfA, state.kfSlow], now); if (rs.length) log(`Kalman filters reset after a dropped spike: ${rs.join(', ')}`); }
  // the increment used to update kfA is the one FORECAST for that hour by an earlier run (stored in state.incFc), not this
  // run's posterior, which was fitted to the same observations; this run's value is the fallback when none was stored
  const incPrev = (s, t, kind) => { const v = state.incFc[s.id]?.[kind === '24' ? 'm' : 'h']?.[t]; return v != null ? v : incAt(s, t, kind); };
  const obsRows = [];
  const kf24 = { ...CFG.kf, R: CFG.kf.R * 24 }, kfSlow24 = { ...CFG.kfSlow, R: CFG.kfSlow.R * 24 };   // 24-h running means updated hourly overlap 23/24: one hour carries 1/24 of the information
  const updateAll = (s, t, v, raw, kind) => {
    const inc = incPrev(s, t, kind), rawA = Math.max(0, raw + inc), par = kind === '24' ? kf24 : CFG.kf, parS = kind === '24' ? kfSlow24 : CFG.kfSlow;
    const y = Math.log(v + 1) - Math.log(raw + 1), yA = Math.log(v + 1) - Math.log(rawA + 1);
    if (!(state.kf[s.id] && t <= state.kf[s.id].t)) state.kf[s.id] = kfStep(state.kf[s.id], y, t, par);
    if (!(state.kfA[s.id] && t <= state.kfA[s.id].t)) state.kfA[s.id] = kfStep(state.kfA[s.id], yA, t, par);
    if (!(state.kfSlow[s.id] && t <= state.kfSlow[s.id].t) && fireAt(s, t, kind) < 1) state.kfSlow[s.id] = kfStep(state.kfSlow[s.id], y, t, parS);
    obsRows.push([new Date(t).toISOString(), s.id, r1(v), r1(raw), r1(rawA)]);
  };
  let nLate = 0;
  stations.forEach((s, i) => {
    // an hour OpenAQ brought in late (lateOK, scripts/oaqlate.mjs): measured before the newest reading and received in this run, so
    // it updates the filters now, before the newest one; a filter that already holds a newer value does not take it (t <= its time)
    if (lateOK.has(s.id) && !stuck.has(String(s.id))) for (const L of lateOK.get(s.id)) {
      if (state.kf[s.id] && L.t <= state.kf[s.id].t && state.kfA[s.id] && L.t <= state.kfA[s.id].t) continue;
      const raw = interpT(C.times, C.st[i], L.t); if (raw == null) continue;
      updateAll(s, L.t, L.v, raw, 'h'); nLate++; }
    if (!s.obs) return; const kind = kindOf(s);
    if (s.hourly) {   // every hour not yet used, in time order; the hour-ending mean is compared with CAMS at mid-hour
      for (const [t, v] of (a4tH.get(s.id) || []).filter(([t, v]) => t > now - 12 * HOUR && !stuckZero(s.id, t, v) && !flatHour(s.id, t, v))) {   // not the zeros or the repeated value of a sensor that was stuck (the hours before it recovered)
        if (state.kf[s.id] && t <= state.kf[s.id].t && state.kfA[s.id] && t <= state.kfA[s.id].t) continue;
        const raw = interpT(C.times, C.st[i], t - HOUR / 2); if (raw == null) continue;
        updateAll(s, t, v, raw, kind);
      }
      return;
    }
    const o = s.obs; if (state.kf[s.id] && o.t <= state.kf[s.id].t && state.kfA[s.id] && o.t <= state.kfA[s.id].t) return;   // already used
    const raw = kind === '24' ? mean24T(C.times, C.st[i], o.t) : interpT(C.times, C.st[i], o.t); if (raw == null) return;
    updateAll(s, o.t, o.v, raw, kind);   // 24-h-mean stations: observed 24-h mean vs CAMS (+ increment) 24-h mean
  });
  log(`Kalman updated at ${new Set(obsRows.map(r => r[1])).size} stations (${obsRows.length} values${nLate ? `, ${nLate} of them late hours recovered from OpenAQ` : ''})`);
  { const ids = new Set(stations.map(s => s.id)); let pruned = 0;   // filters of stations that left the list and went quiet
    for (const K of [state.kf, state.kfA, state.kfSlow]) for (const id of Object.keys(K)) if (!ids.has(isNaN(+id) ? id : +id) && !ids.has(id) && now - K[id].t > 14 * 864e5) { delete K[id]; pruned++; }
    for (const F_ of [state.incFc]) for (const id of Object.keys(F_)) if (!ids.has(isNaN(+id) ? id : +id) && !ids.has(id)) delete F_[id];
    if (pruned) log(`pruned ${pruned} stale filter states`); }

  // 4. corrected forecasts at stations: without (corr, fc24) and with (corrA, fc24A) the fire assimilation
  const t0 = Math.floor(now / HOUR) * HOUR;
  const iNow = Math.max(0, C.times.findIndex(t => t >= t0));
  const i0 = Math.max(0, iNow - 24);        // output starts 24 h back so 24-h running means are complete
  const hours = C.times.slice(i0), jNow = iNow - i0;
  function stationForecast(s, raw, k, H = hours) {   // H: the hour axis of raw (the CAMS 5-day copy passes a longer one)
    const b = k && now - k.t < CFG.kf.maxGapH * HOUR ? k.b : 0, a24 = isAvg24(s);
    const corr = raw.map((v, j) => v == null ? null : r1(correct(v, b, (H[j] - (k?.t || now)) / HOUR)));
    let fc24 = null;
    const o24n = !a24 ? obs24(s.id, s) : null;
    if (!a24 && o24n && o24n.valid) {
      // hourly monitors: 24-h mean ending at each hour = observed hours up to now, corrected forecast after; future hours are
      // blended with persistence of the current observed 24-h mean (same weight as for the 24-h-mean stations)
      const hist = new Map(obsH(s.id).map(([t, v]) => [t, v]));
      const val = H.map((t, j) => j <= jNow ? (hist.has(t) ? hist.get(t) : null) : corr[j]);
      fc24 = H.map((t, j) => {
        let su = 0, n = 0; for (let q = j - 23; q <= j; q++) { const v = q >= 0 ? val[q] : null; if (v != null) { su += v; n++; } }
        if (n < 18) return null; const m = su / n, w = blendW(j - jNow, s); return r1(j <= jNow ? m : w * o24n.v + (1 - w) * m);
      });
    }
    if (a24) {   // 24-h-mean stations: past hours carry the observed 24-h means; future = blend of persistence and corrected forecast (no fade)
      const hist = new Map((state.obsHist[s.id] || []).map(([t, v]) => [t, v])), nf = raw.map(v => v == null ? null : Math.max(0, (v + 1) * Math.exp(b) - 1));
      const o0 = s.obs && now - s.obs.t <= CFG.obsMaxAgeH * HOUR ? s.obs.v : null;
      fc24 = H.map((t, j) => {
        if (j <= jNow) return hist.has(t) ? hist.get(t) : null;
        let su = 0, n = 0; for (let q = j - 23; q <= j; q++) { const v = q >= 0 ? nf[q] : null; if (v != null) { su += v; n++; } }
        if (n < 18) return null; const m = su / n, w = blendW(j - jNow, s); return r1(o0 != null ? w * o0 + (1 - w) * m : m);
      });
    }
    return { b, corr, fc24 };
  }
  const anyInc = !!assim?.inc;
  // "CAMS 5 days" (developer page, test; owner 3 Dec 2026): the station series continued over the hours after the published horizon
  // (state.cams.ext), corrected with the same filters; written as data/cams5/latest.json beside the main file (section 7)
  // CAMS global runs 120 h from its 00 UTC run, but Open-Meteo returns the 6 days asked for (CFG.camsDays) with the hours past the run's end
  // empty: those hours are cut here (after the last hour any grid node has a value), so the page's time bar ends where the forecast does
  const X5 = (() => { const E = !SIL && C.ext?.grid && C.ext.times.length > 1 && C.ext.times[0] === hours[hours.length - 1] ? C.ext : null; if (!E) return null;
    let L = 0; for (const a of E.grid) for (let q = a.length - 1; q > L; q--) if (a[q] != null) { L = q; break; }
    return L < 1 ? null : L === E.times.length - 1 ? E : { times: E.times.slice(0, L + 1), st: E.st.map(a => a.slice(0, L + 1)), grid: E.grid.map(a => a.slice(0, L + 1)) }; })();
  const H5 = X5 ? hours.concat(X5.times.slice(1)) : null, cams5Of = new Map();
  const outStations = stations.map((s, i) => {
    // hourly (hour-ending mean) stations are compared with, and corrected on, the CAMS mean of the same hour: (C[t−1] + C[t])/2
    const inst = C.st[i].slice(i0), raw = s.hourly ? inst.map((v, j) => { const p = i0 + j - 1 >= 0 ? C.st[i][i0 + j - 1] : null; return v == null ? null : p == null ? v : (p + v) / 2; }) : inst;
    const k = state.kf[s.id], F = stationForecast(s, raw, k), kind = kindOf(s);
    let A = null, incS = null, rawAUsed = raw;
    if (anyInc) { incS = hours.map(t => r1(incAt(s, t, kind === '24' ? 'h' : kind))); const rawA = raw.map((v, j) => v == null ? null : Math.max(0, v + incS[j]));
      A = stationForecast(s, rawA, state.kfA[s.id]); rawAUsed = rawA; }
    else { const kA = state.kfA[s.id]; A = stationForecast(s, raw, kA); }   // no increment: same as CAMS, but with its own filter state
    if (H5 && X5.st[i]) try { const e = X5.st[i], ext = X5.times.slice(1).map((_, q) => { const v = e[q + 1], p = e[q]; return v == null ? null : s.hourly && p != null ? (v + p) / 2 : v; });
      const F5 = stationForecast(s, raw.concat(ext), k, H5), A5 = stationForecast(s, rawAUsed.concat(ext), state.kfA[s.id], H5);
      cams5Of.set(s.id, { raw: raw.concat(ext).map(v => (v == null ? null : r1(v))), corr: F5.corr, fc24: F5.fc24, corrA: A5.corr, fc24A: A5.fc24 }); } catch { }   // the station keeps the main series in the 5-day copy
    // remember the increment forecast for the next 12 h (hourly basis, and 24-h basis for 24-h stations): the next runs' kfA updates use it
    { const F_ = (state.incFc[s.id] ||= { h: {}, m: {} });
      for (const key of ['h', 'm']) for (const t of Object.keys(F_[key])) if (+t < now - 50 * HOUR) delete F_[key][t];
      hours.forEach((t, j) => { if (j > jNow && j <= jNow + 12) { F_.h[t] = anyInc ? r1(incAt(s, t, s.hourly ? 'hm' : 'h')) : 0; F_.m[t] = anyInc ? r1(incAt(s, t, '24')) : 0; } }); }
    return { id: s.id, name: s.name, lat: s.lat, lon: s.lon, monitor: s.monitor, provider: s.provider, cc: s.country, avg24: isAvg24(s), hourly: !!s.hourly, ...(s.nameTH ? { nameTH: s.nameTH } : {}),
      ...(!s.monitor && LCc.use ? { qc: lcQC.get(s.id) || 'none' } : {}),   // low-cost sensor check (accuracy.mjs scores only 'pass' / 'isolated')
      obs: s.obs ? { t: s.obs.t, v: r1(s.obs.v) } : null, ...(held.has(s.id) ? { held: { t: held.get(s.id).t, v: r1(held.get(s.id).v) } } : {}), obs24: obs24(s.id, s), bias: k ? +F.b.toFixed(3) : null, nUpd: k?.n || 0, raw, corr: F.corr, fc24: F.fc24,
      corrA: A.corr, fc24A: A.fc24, ...(incS && incS.some(v => Math.abs(v) >= 0.1) ? { inc: incS } : {}),
      // measured values on the page's hour axis up to now (hourly values, or the reported 24-h means for 24-h stations), for the map comparison layer
      obsSeries: (() => { const h = new Map(obsH(s.id).map(([t, v]) => [t, v])); const a = hours.slice(0, jNow + 1).map(t => h.has(t) ? h.get(t) : null); return a.some(v => v != null) ? a : null; })() };
  });

  globalThis.TIMER('ml...');
  // 4c. self-learning post-processing (scripts/ml.mjs): once a day, score yesterday's experts on the newly verified day and
  //     retrain them; every hour, apply the weighted correction to the hourly stations' forecasts (only once an expert has
  //     earned weight). Features are the values known now, also written to the forecast log for training.
  const season = await readJSON(path.join(DATA, 'ml', 'season.json'), null);
  const thaiHour = new Date(now + 7 * HOUR).getUTCHours(), yday = thaiDate(now - 24 * HOUR);
  let mlRec = null;
  if (thaiHour >= 4 && state.ml?.lastDay !== yday) {
    try {
      const meta = new Map(stations.map(s => [String(s.id), { lat: s.lat, lon: s.lon }]));
      const dayStart = Date.parse(yday + 'T00:00:00+07:00'), dayEnd = dayStart + 864e5;
      const lcOK = new Set(stations.filter(lcIn).map(s => String(s.id)));   // low-cost sensors passing today's rolling check
      const rows = await loadDataset(path.join(DATA, 'history'), meta, { from: dayEnd - 36 * 864e5, to: dayEnd, lowcost: id => lcOK.has(id) });
      log(`PM2.5 learning and daily checks, ${skipLine(rows.skip)}`);   // scripts/skiplist.mjs (owner, 21 Dec 2026): the same station-hours are left out of every gate, fit and score
      // long-term training store (branch "mltrain", 2 years): the verified day's rows, then the season expert's data
      const nStored = await storeDay(path.join(DATA, 'mltrain'), rows, dayStart, zlib.gzipSync);
      // rebuilt days take today's low-cost sensor check (lcOK), not the one of their own day: the only difference from the original
      const nBackPM = await backfillStore(path.join(DATA, 'mltrain'), dayStart, d0 => storeDay(path.join(DATA, 'mltrain'), rows, d0, zlib.gzipSync));
      if (nBackPM) log(`ML store: ${nBackPM} missing day(s) rebuilt from the logs`);
      const seasonRows = await loadSeasonRows(path.join(DATA, 'mltrain'), dayStart + 12 * HOUR, zlib.gunzipSync, dayEnd);
      log(`ML store: ${nStored} rows for ${yday}; season ${seasonRows.season}: ${seasonRows.days} days, ${seasonRows.rows.length} rows${seasonRows.skipped ? ` (${seasonRows.skipped} stored rows of sensors on the skip list left out)` : ''}`);
      mlRec = dailyLearn(state, rows, { now, dayStart, dayEnd, season, seasonRows, log });
      await writeJSON(path.join(DATA, 'history', yday.slice(0, 7), `ml-${yday.replace(/-/g, '')}.json`), mlRec);
      // candidate correction v2 (scripts/ml2.mjs): the same rows with station history added and the error on the concentration
      // scale as the target; then the daily check that decides whether v2 or the live correction is published
      try {
        const obsH = await loadObsHourly(path.join(DATA, 'history'), dayEnd - 46 * 864e5);
        state.ml2 ||= { nFeat: NAMES2.length, since: now };
        const rec2 = ENG2.dailyLearn(state.ml2, rows2From(rows, obsH), { now, dayStart, dayEnd, label: 'PM2.5 v2', log });
        const k = state.ml2.check = await pmHighCheck(path.join(DATA, 'history'), dayEnd, obsH, ML2.checkDays, state.ml2.since || 0);
        const m = `PM2.5 correction v2 check (${k.days} d, ${k.n} station-hours at hourly reference monitors, ${k.high} above ${ML2.thr}): caught ${k.hit2} v2 vs ${k.hit1} live, false alarms ${Math.round(k.fa2 * 100)} % vs ${Math.round(k.fa1 * 100)} %, RMSE ${k.rmse2} vs ${k.rmse1}, ETS ${k.ets2} vs ${k.ets1} (95 % low ${k.etsLo ?? '-'}), bias ${k.bias2} vs ${k.bias1} -> ${!k.decided ? 'too few rows yet, live correction kept' : k.ok ? 'v2 published' : 'live correction kept'}`;
        log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=PM2.5 correction v2::${m}`);
        mlRec.v2 = { ...rec2, check: k }; await writeJSON(path.join(DATA, 'history', yday.slice(0, 7), `ml-${yday.replace(/-/g, '')}.json`), mlRec);
      } catch (e) { log(`PM2.5 correction v2 daily learning failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=PM2.5 correction v2::${e.message}`); }
      // the nowcast's daily check (scripts/pmnow.mjs): last 14 days, published only while it passes
      try {
        state.pmNow ||= { since: now };
        const obsN = await loadObsHourly(path.join(DATA, 'history'), dayEnd - (PMNOW.checkDays + 2) * 864e5);
        const k = state.pmNow.check = await pmNowCheck(path.join(DATA, 'history'), dayEnd, obsN, PMNOW.checkDays);
        const m = `PM2.5 nowcast check (${k.days} d, ${k.n} station-hours at leads 1–${PMNOW.maxLeadH} h, ${k.high} above 37.5): all rebuilt on the hours each run really had, with the current definition; caught ${k.hit2} with vs ${k.hit1} without, false alarms ${Math.round(k.fa2 * 100)} % vs ${Math.round(k.fa1 * 100)} %, RMSE ${k.rmse2} vs ${k.rmse1}, ETS ${k.ets2} vs ${k.ets1} (95 % low ${k.etsLo ?? '-'}), bias ${k.bias2} vs ${k.bias1} -> ${!k.decided ? 'not enough days of rows yet, logged only' : k.ok ? 'published' : 'logged only'}`;
        log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=PM2.5 nowcast::${m}`);
        if (mlRec) { mlRec.nowcast = k; await writeJSON(path.join(DATA, 'history', yday.slice(0, 7), `ml-${yday.replace(/-/g, '')}.json`), mlRec); }
      } catch (e) { log(`PM2.5 nowcast check failed: ${e.message}`); }
      // the diurnal shape correction (scripts/diurnal.mjs, owner 2 Dec 2026): refitted daily on the last winDays days of logged
      // forecasts (without the step) and measurements; published only while its 14-day walk-forward check passes
      try {
        const obsD = await loadObsHourly(path.join(DATA, 'history'), dayEnd - (DIURNAL.checkDays + DIURNAL.winDays + 2) * 864e5);
        const fitRows = await diurnalRows(path.join(DATA, 'history'), dayEnd - (DIURNAL.winDays + 3) * 864e5, dayEnd, obsD);
        state.diurnal = { fit: diurnalFit(fitRows, dayEnd), fitted: now, nFit: fitRows.length, check: await diurnalCheck(path.join(DATA, 'history'), dayEnd, obsD) };
        const k = state.diurnal.check, ev = [19, 20, 21, 22].map(h => state.diurnal.fit.G[h]);
        const m = `PM2.5 diurnal shape check (${k.days} d, ${k.n} station-hours at leads 1–${DIURNAL.maxLeadH} h, ${k.high} above ${DIURNAL.thr}): caught ${k.hit2} with vs ${k.hit1} without, false alarms ${Math.round(k.fa2 * 100)} % vs ${Math.round(k.fa1 * 100)} %, RMSE ${k.rmse2} vs ${k.rmse1}, ETS ${k.ets2} vs ${k.ets1} (95 % low ${k.etsLo ?? '-'}), bias ${k.bias2} vs ${k.bias1} -> ${!k.decided ? 'not enough rows yet, logged only' : k.ok ? 'published' : 'logged only'}; fit on ${fitRows.length} rows, shape at 19–22 h ${ev.map(v => (v >= 0 ? '+' : '') + v.toFixed(3)).join(' ')}`;
        log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=PM2.5 diurnal shape::${m}`);
        if (mlRec) { mlRec.diurnal = k; await writeJSON(path.join(DATA, 'history', yday.slice(0, 7), `ml-${yday.replace(/-/g, '')}.json`), mlRec); }
      } catch (e) { log(`PM2.5 diurnal shape check failed: ${e.message}`); }
      // daily score of the warnings at the Air4Thai stations (scripts/warnscore.mjs, owner 2 Dec 2026): logged only
      try {
        const obsW = await loadObsHourly(path.join(DATA, 'history'), dayEnd - 33 * 864e5), w = await warnScore(path.join(DATA, 'history'), dayEnd, obsW);
        await writeJSON(path.join(DATA, 'history', yday.slice(0, 7), `warn-${yday.replace(/-/g, '')}.json`), { day: yday, ...w });
        const f = x => `POD ${x.POD} FAR ${x.FAR} CSI ${x.CSI} (${x.hits} hits, ${x.missed} missed, ${x.false} false)`;
        const m = `warning score (${w.days} d, ${w.cases} station-days, ${w.events} events, next 48 h from the 06:28 issue): warnings ${f(w.warn)}; watch ${f(w.watch)}; page with measured ${f(w.page)}; persistence ${f(w.persistence)}; raw ${MNAME} ${f(w.cams)}`;
        log(m); if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Warning score::${m}`);
      } catch (e) { log(`warning score failed: ${e.message}`); }
    } catch (e) { log(`ML daily learning failed: ${e.message}`); }
  }
  const mlOn = mlActive(state, season); let mlField = null;
  const featAt = (s, i, j) => {   // features of station s for output hour j (known at issue time)
    const t = hours[j], m = met ? sampleMet(met, s.lat, s.lon, t) : null, o24 = obs24(s.id, s);
    return { inc: incAt(s, t, 'h'), fire: fireAt(s, t, 'h'), blh: m ? m.blh : '', ws: m ? m.ws : '', pr: m ? m.pr : '',
      // weather known at issue time (ECMWF forecast for the valid hour): temperature, humidity, 10-m wind speed, 100-m wind direction
      t2: m && m.t2 != null ? m.t2 : '', rh: m && m.rh != null ? m.rh : '', ws10: m && m.u10 != null ? Math.hypot(m.u10, m.v10) : '', wd: m ? (Math.atan2(-m.u, -m.v) * 180 / Math.PI + 360) % 360 : '',
      // measured weather at the station at issue time (Air4Thai, last valid hour ≤ 6 h old); empty elsewhere
      o_ws: state.obsWx?.[s.id]?.ws ?? '', o_wd: state.obsWx?.[s.id]?.wd ?? '', o_t2: state.obsWx?.[s.id]?.t2 ?? '', o_rh: state.obsWx?.[s.id]?.rh ?? '',
      obs_last: s.obs && !isAvg24(s) ? s.obs.v : '', obs24_last: o24 && o24.valid ? o24.v : '', kfAb: (kA => (kA && now - kA.t < CFG.kf.maxGapH * HOUR ? kA.b : 0))(state.kfA[s.id]),   // as stationForecast: a filter not updated for maxGapH no longer corrects, so its old bias is not an input either (a4t:19t, silent since 24 Nov 2026, kept 3.39)
      hloc: new Date(t + 7 * HOUR).getUTCHours(), doy: Math.floor((t - Date.UTC(new Date(t).getUTCFullYear(), 0, 1)) / 864e5) + 1 };
  };
  const featCache = new Map();
  const feats = (s, i, j) => { const k = `${i}|${j}`; if (!featCache.has(k)) featCache.set(k, featAt(s, i, j)); return featCache.get(k); };
  // candidate correction v2: computed and logged at every hourly station once an expert has weight; published in place of the
  // live correction only while yesterday's check says so (state.ml2.check.ok)
  let use2 = false; const corr1Of = new Map(), corr2Of = new Map();   // per station id, for the forecast log (kept out of latest.json)
  if (ENG2.active(state.ml2)) try {
    const obsH = await loadObsHourly(path.join(DATA, 'history'), now - ML2.obsDays * 864e5, state.obsHist); let n2 = 0;
    outStations.forEach((o, i) => { const s = stations[i]; if (isAvg24(s) || !o.corrA) return;
      corr2Of.set(s.id, o.corrA.map((v, j) => { if (v == null || j <= jNow || (hours[j] - t0) / HOUR > ML2.maxLeadH) return v;
        return r1(predict2(state.ml2, { ...feats(s, i, j), lead: (hours[j] - t0) / HOUR, F: v, cams: o.raw[j], lat: s.lat, lon: s.lon }, obsH, String(s.id), t0, hours[j])); })); n2++; });
    use2 = mlOn && state.ml2.check?.ok === true;
    log(`PM2.5 correction v2 computed at ${n2} hourly stations (weights ${JSON.stringify(Object.fromEntries(Object.entries(state.ml2.weights).map(([k, v]) => [k, +v.toFixed(3)])))}); ${use2 ? 'published' : 'logged only'}`);
  } catch (e) { use2 = false; log(`PM2.5 correction v2 failed: ${e.message}`); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=PM2.5 correction v2::${e.message}`); }
  // CAMS 24-h mean ending at hour j (as logged in the forecast log's cams24 column, which is written only where the station has its
  // 24-h forecast mean, fc24), for the hindcast expert: applied on the same rows it is scored on
  // (owner, 4 Dec 2026). Those are also the rows it was trained for: hindcast_train.mjs keeps only rows with the measured 24-h mean
  // at issue (obs24_last), and in the logs cams24 is empty exactly where obs24_last is (18 % of the corrected rows, 20 Nov - 3 Dec)
  const rawM24 = (arr, j) => { let su = 0, n = 0; for (let q = j - 23; q <= j; q++) { const v = q >= 0 ? arr?.[q] : null; if (v != null) { su += v; n++; } } return n >= 18 ? su / n : null; };
  if (mlOn) {
    let nAdj = 0;
    outStations.forEach((o, i) => {
      const s = stations[i]; if (isAvg24(s) || !o.corrA) return;
      const corrV1 = o.corrA.map((v, j) => { if (v == null || j <= jNow || (hours[j] - t0) / HOUR > MLCFG.applyMaxLeadH) return v;
        const f = feats(s, i, j), q = mlCorrection(state, { ...f, lead: (hours[j] - t0) / HOUR, F: v, cams: o.raw[j], cams24: o.fc24 ? rawM24(o.raw, j) : null, tValid: hours[j], lat: s.lat, lon: s.lon, x: null }, season);
        return r1(Math.max(0, (v + 1) * Math.exp(q) - 1)); });
      corr1Of.set(s.id, corrV1); const corrM = use2 && corr2Of.has(s.id) ? corr2Of.get(s.id) : corrV1;   // published: v2 while its check passes, else the live correction; both are logged
      // 24-h means for the AQI: measured hours up to now, ML-corrected forecast after, blended with persistence as before
      const o24n = obs24(s.id, s); let fc24M = o.fc24A;
      if (o24n && o24n.valid) { const hist = new Map(obsH(s.id).map(([t, v]) => [t, v]));
        const val = hours.map((t, j) => j <= jNow ? (hist.has(t) ? hist.get(t) : null) : corrM[j]);
        fc24M = hours.map((t, j) => { let su = 0, n = 0; for (let q = j - 23; q <= j; q++) { const v = q >= 0 ? val[q] : null; if (v != null) { su += v; n++; } }
          if (n < 18) return null; const m = su / n, w = blendW(j - jNow, s); return r1(j <= jNow ? m : w * o24n.v + (1 - w) * m); }); }
      o.corrM = corrM; o.fc24M = fc24M; nAdj++;
    });
    log(`ML correction applied at ${nAdj} hourly stations (weights ${JSON.stringify(state.ml.weights)})`);
    // map: the stations' learned log-corrections r̂ = ln((corrM+1)/(corrA+1)) kriged to a 0.1° grid every 3 h out to MLCFG.applyMaxLeadH (24 h);
    // the page interpolates in space and time and applies (C+1)·e^r̂ − 1 on top of the assimilated, kriged map
    try {
      const fs_ = CFG.mlField, fnx = Math.round((g[2] - g[0]) / fs_) + 1, fny = Math.round((g[3] - g[1]) / fs_) + 1, leads = [], fields = [];
      for (let L = 3; L <= MLCFG.applyMaxLeadH; L += 3) { const j = jNow + L; if (j >= hours.length) break;
        const pts = []; outStations.forEach((o, i) => { if (!o.monitor || !o.corrM || o.corrM[j] == null || o.corrA[j] == null) return; pts.push({ lat: o.lat, lon: o.lon, y: Math.log((o.corrM[j] + 1) / (o.corrA[j] + 1)) }); });
        const f = krigeField(pts, { lon0: g[0], lat0: g[1], step: fs_, nx: fnx, ny: fny }, { K: CFG.rk.K, declusterDeg: CFG.rk.declusterDeg }); if (!f) continue;
        leads.push(L); fields.push(f.values); if (L === 24) log(`ML map field at +24 h: ${pts.length} stations, mean ${f.mean}, range ${f.vario.a_km} km`); }
      if (leads.length) {
        // crop to the cells that carry a correction in any lead (the field fades to 0 far from monitors), store as integers ×1000 (log units),
        // each row as differences along x (the field is smooth, so most numbers are 0 or ±1); written to its own file, not latest.json
        let x0 = fnx, x1 = -1, y0 = fny, y1 = -1;
        for (const f of fields) for (let iy = 0; iy < fny; iy++) for (let ix = 0; ix < fnx; ix++) if (f[iy * fnx + ix] !== 0) { if (ix < x0) x0 = ix; if (ix > x1) x1 = ix; if (iy < y0) y0 = iy; if (iy > y1) y1 = iy; }
        if (x1 >= 0) {
          const nx = x1 - x0 + 1, ny = y1 - y0 + 1, SC = 1000;
          const enc = fields.map(f => { const out = new Array(nx * ny); for (let iy = 0; iy < ny; iy++) { let prev = 0;
            for (let ix = 0; ix < nx; ix++) { const q = Math.round(Math.max(-Math.LN2, Math.min(Math.LN2, f[(iy + y0) * fnx + ix + x0])) * SC); out[iy * nx + ix] = q - prev; prev = q; } } return out; });
          const file = { t0, lon0: +(g[0] + x0 * fs_).toFixed(4), lat0: +(g[1] + y0 * fs_).toFixed(4), step: fs_, nx, ny, leads, enc: 'int-dx', scale: SC, values: enc };
          await writeJSON(path.join(DATA, 'ml-field.json'), file);
          mlField = { file: 'data/ml-field.json', t0, step: fs_, nx, ny, leads, bbox: [file.lon0, file.lat0, +(file.lon0 + (nx - 1) * fs_).toFixed(4), +(file.lat0 + (ny - 1) * fs_).toFixed(4)] };
          log(`ML map field: ${leads.length} leads at ${fs_}°, ${nx}×${ny} cells, ${(JSON.stringify(file).length / 1024).toFixed(0)} KB`);
        }
      }
    } catch (e) { log(`ML map field failed: ${e.message}`); }
  }
  // short-range nowcast at the hourly stations (scripts/pmnow.mjs, owner 28 Nov 2026): the newest measured hour's error against the
  // forecast an earlier run made for it, carried into the next 1–6 h with a fade. Always computed and logged (correctedPre /
  // correctedNC); it replaces the published station series only while its 14-day check passes. The map is not changed.
  const ncOf = new Map(), preOf = new Map(); state.pmNow ||= { since: now }; state.pmNowFc ||= {};
  { const useNC = state.pmNow.check?.ok === true, ids = new Set(); let nE = 0; const why = { skip: 0, stuck: 0, noRow: 0, old: 0, noFc: 0 }, ages = {};   // why: stations without an error, by reason (diagnostic)
    outStations.forEach((o, i) => { const s = stations[i]; if (!s.hourly) return; const base = o.corrM || o.corrA || o.corr; if (!base) return; ids.add(String(s.id));
      const rows = a4tH.get(s.id) || [], e = errNow(stuck.has(String(s.id)) ? null : rows[rows.length - 1], state.pmNowFc[s.id], now, PMNOW, s.id), nc = nowcastSeries(base, hours, t0, jNow, e);
      preOf.set(s.id, base); ncOf.set(s.id, nc); if (e != null) nE++;
      else { const last = rows[rows.length - 1], fc = state.pmNowFc[s.id];
        if (PMNOW.skip?.includes(String(s.id))) why.skip++; else if (stuck.has(String(s.id))) why.stuck++; else if (!last) why.noRow++;
        else if (t0 - last[0] > PMNOW.maxAgeH * HOUR) why.old++; else if (!fc || fc[last[0]] == null) why.noFc++; }
      { const last = rows[rows.length - 1]; if (last) { const a = Math.round((t0 - last[0]) / HOUR); ages[a] = (ages[a] || 0) + 1; } }
      storeForecast(state.pmNowFc, s.id, base, hours, jNow, now);
      if (useNC && e != null) { if (o.corrM) o.corrM = nc; else if (o.corrA) o.corrA = nc; else o.corr = nc; } });
    for (const id of Object.keys(state.pmNowFc)) if (!ids.has(String(id))) delete state.pmNowFc[id];
    log(`PM2.5 nowcast (1–${PMNOW.maxLeadH} h): ${nE} of ${preOf.size} hourly stations with a recent measured error; ${useNC ? 'published' : 'logged only'} (none: ${Object.entries(why).filter(([, n]) => n).map(([k, n]) => k + ' ' + n).join(', ') || '–'}; newest hour age in h on the run hour: ${JSON.stringify(ages)}; stored forecasts for ${Object.keys(state.pmNowFc).length} stations)`); }
  // diurnal shape correction (scripts/diurnal.mjs, owner 2 Dec 2026): reshapes the published series of the Air4Thai hourly stations
  // at leads 1–48 h (after the nowcast, as backtested) while its daily check passes; the series without it is always logged
  // (correctedPreDS) so the fit never learns from its own output. The 24-h means (fc24M) and the map are not changed.
  const preDSOf = new Map();
  { const ds = state.diurnal, useDS = ds?.check?.ok === true && !!ds.fit; let nD = 0;
    outStations.forEach((o, i) => { const s = stations[i]; if (!s.hourly || !String(s.id).startsWith('a4t:')) return; const base = o.corrM || o.corrA || o.corr; if (!base) return;
      preDSOf.set(s.id, base);
      if (!useDS) return;
      const adj = base.map((v, j) => { if (v == null || j <= jNow || (hours[j] - t0) / HOUR > DIURNAL.maxLeadH) return v; return applyShape(ds.fit, String(s.id), hours[j], v); });
      if (o.corrM) o.corrM = adj; else if (o.corrA) o.corrA = adj; else o.corr = adj; nD++; });
    log(`PM2.5 diurnal shape: ${useDS ? `published at ${nD} hourly stations` : `logged only (${ds?.check ? (ds.check.decided ? 'check not passed' : 'not enough rows yet') : 'no check yet'})`}`); }

  globalThis.TIMER('rk...');
  // 5. regression kriging (RIMM-type) at the analysis hour, in log space:
  //    ln(obs+1) = b0 + b1 ln(C+1) + b2 elev_km + b3 ln(BLH/1000) + b4 wind100 + residual;  residual → ordinary kriging on a 0.025° grid; inputs: reference monitors + quality-checked low-cost sensors.
  //    Two versions: C = CAMS (rk, public) and C = CAMS + assimilation increment (rkA): the kriging then corrects only what the
  //    assimilation leaves, so the same error is not corrected twice. The page applies B to the hourly C with a lead-time fade.
  let dem = await readJSON(path.join(DATA, 'static', 'elev.json'), null);
  const demBox = SIL ? [92.0, 5.5, 110.0, 24.0] : g;   // SILAM mode shares the CAMS run's terrain file (its grid reaches 0.1–0.2° further: no elevation there)
  const demKey = `${demBox.join(',')}|${CFG.rk.demStep}`;
  if (!dem || dem.key !== demKey) {
    try {
      dem = await buildDEM(demBox, CFG.rk.demStep, { log, fetchTile: async (z, x, y) =>
        Buffer.from(await (await get(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`)).arrayBuffer()) });
      dem.key = demKey;
      await writeJSON(path.join(DATA, 'static', 'elev.json'), dem);
    } catch (e) { log(`DEM unavailable, regression without elevation: ${e.message}`); dem = null; }
  }
  const rs = CFG.rk.residStep, rnx = Math.round((g[2] - g[0]) / rs) + 1, rny = Math.round((g[3] - g[1]) / rs) + 1;
  // M: the model corrected (CAMS by default; SILAM for its own layer): times, st[i] = series at station i, grid[p] = series at the
  // model's grid node p on gdef, name, file suffix of the 0.025° correction
  const CAMSM = { name: 'CAMS', times: C.times, st: C.st, grid: C.grid, gdef: { lon0: g[0], lat0: g[1], step, nx, ny } };
  // the model's 24-h mean at a point from its grid (bilinear), for sites without a station series (the extra sensors)
  const mean24At = (M, lat, lon, tEnd) => { const GD = M.gdef, fx = (lon - GD.lon0) / GD.step, fy = (lat - GD.lat0) / GD.step;
    if (fx < 0 || fy < 0 || fx > GD.nx - 1 || fy > GD.ny - 1) return null;
    const x0 = Math.min(Math.floor(fx), GD.nx - 2), y0 = Math.min(Math.floor(fy), GD.ny - 2), ax = fx - x0, ay = fy - y0;
    const P = [[y0 * GD.nx + x0, (1 - ax) * (1 - ay)], [y0 * GD.nx + x0 + 1, ax * (1 - ay)], [(y0 + 1) * GD.nx + x0, (1 - ax) * ay], [(y0 + 1) * GD.nx + x0 + 1, ax * ay]];
    let su = 0, n = 0; for (let h = 0; h < 24; h++) { let v = 0, ok = true; for (const [p, w] of P) { const q = interpT(M.times, M.grid[p], tEnd - h * HOUR); if (q == null) { ok = false; break; } v += w * q; } if (ok) { su += v; n++; } }
    return n >= 18 ? su / n : null; };
  // opt.extra: the extra sensors (silent test) added as low-cost inputs; opt.shadow: return after the leave-one-out (no files, no fields)
  function runRK(withInc, M = CAMSM, opt = {}) {
    const label = withInc ? 'RK+assim' : M === CAMSM ? 'RK' : `RK ${M.name}`, suffix = withInc ? '-A' : M === CAMSM ? '' : '-' + M.name[0];
    const rkObs = [];
    // the kriging works on 24-h means (what Air4Thai reports and what the AQI uses): observed 24-h mean vs model 24-h mean
    stations.forEach((s, i) => {
      if (!(s.monitor || lcIn(s)) || !s.obs || now - s.obs.t > CFG.obsMaxAgeH * HOUR) return;
      const o24 = obs24(s.id, s); if (!o24 || !o24.valid) return;
      const ov = s.monitor ? o24.v : scaleLowcost(o24.v, LCc);   // low-cost sensors on the reference scale
      let c = mean24T(M.times, M.st[i], s.obs.t); if (c == null) return;
      if (withInc) c = Math.max(0, c + incPrev(s, s.obs.t, '24'));   // the increment forecast for this hour by an earlier run (out of sample)
      const x = [Math.log(c + 1)]; if (dem) { const e = sampleGrid(dem, s.lat, s.lon); if (e == null) return; x.push(e / 1000); }
      if (met) { const m = sampleMet(met, s.lat, s.lon, s.obs.t); x.push(Math.log(Math.max(m.blh, 50) / 1000), m.ws); }
      rkObs.push({ id: s.id, lat: s.lat, lon: s.lon, y: Math.log(ov + 1), x, obs: ov, raw: o24.v, cams: c, t: s.obs.t, cc: s.country, lc: !s.monitor });
    });
    if (opt.extra) for (const s of opt.extra) {
      if (!(s.qc === 'pass' || s.qc === 'isolated') || !s.o24?.valid) continue;
      const ov = scaleLowcost(s.o24.v, LCc), c = mean24At(M, s.lat, s.lon, s.o24.tEnd); if (c == null) continue;
      const x = [Math.log(c + 1)]; if (dem) { const e = sampleGrid(dem, s.lat, s.lon); if (e == null) continue; x.push(e / 1000); }
      if (met) { const m = sampleMet(met, s.lat, s.lon, s.o24.tEnd); x.push(Math.log(Math.max(m.blh, 50) / 1000), m.ws); }
      rkObs.push({ id: s.id, lat: s.lat, lon: s.lon, y: Math.log(ov + 1), x, obs: ov, raw: s.o24.v, cams: c, t: s.o24.tEnd, cc: '', lc: true });
    }
    if (rkObs.length < CFG.rk.minStations) { log(`${label} skipped: only ${rkObs.length} monitors with fresh data`); return null; }
    const out = regressionKriging(rkObs, { lon0: g[0], lat0: g[1], step: rs, nx: rnx, ny: rny }, { K: CFG.rk.K, declusterDeg: CFG.rk.declusterDeg });
    if (!out) return null;
    const err = (a, b) => ({ rmse: +Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0) / a.length).toFixed(2), mb: +(a.reduce((s, v, i) => s + v - b[i], 0) / a.length).toFixed(2) });
    // leave-one-out scores that are not dominated by the dense Bangkok network: declustering-weighted, and by area
    const W = out.weights, werr = (a, b) => { const sw = W.reduce((x, v) => x + v, 0); return { rmse: +Math.sqrt(a.reduce((s, v, i) => s + W[i] * (v - b[i]) ** 2, 0) / sw).toFixed(2), mb: +(a.reduce((s, v, i) => s + W[i] * (v - b[i]), 0) / sw).toFixed(2) }; };
    const areaOf = r => r.cc && r.cc !== 'TH' ? 'outside Thailand' : inBox(r.lat, r.lon, [100.3, 13.45, 100.95, 14.05]) ? 'Bangkok' : inBox(r.lat, r.lon, [97.3, 16.5, 101.4, 20.5]) ? 'upper North' : 'rest of Thailand';
    const byArea = {}; rkObs.forEach((r, i) => { const a = areaOf(r); (byArea[a] ||= []).push(i); });
    const areaCV = Object.fromEntries(Object.entries(byArea).map(([a, ix]) => [a, { n: ix.length, cams: err(ix.map(i => rkObs[i].cams), ix.map(i => rkObs[i].obs)), rk: err(ix.map(i => out.cv[i]), ix.map(i => rkObs[i].obs)) }]));
    // leave-one-out by input type: the hindcast's headline score is the one at reference monitors (low-cost sensors share their scale error)
    const byType = {}; rkObs.forEach((r, i) => { (byType[r.lc ? 'low-cost' : 'reference'] ||= []).push(i); });
    const typeCV = Object.fromEntries(Object.entries(byType).map(([a, ix]) => [a, { n: ix.length, cams: err(ix.map(i => rkObs[i].cams), ix.map(i => rkObs[i].obs)), rk: err(ix.map(i => out.cv[i]), ix.map(i => rkObs[i].obs)) }]));
    const o = rkObs.map(r => r.obs), tSorted = rkObs.map(r => r.t).sort((a, b) => a - b);
    const rk = { t: tSorted[Math.floor(tSorted.length / 2)], n: rkObs.length, nLowcost: rkObs.filter(r => r.lc).length, withAssim: withInc, beta: out.beta.map(b => +b.toFixed(4)), predictors: [M === CAMSM ? 'ln(CAMS+1)' : `ln(${M.name}+1)`, ...(dem ? ['elevation_km'] : []), ...(met ? ['ln(BLH_km)', 'wind100_ms'] : [])].slice(0, out.nPred),
      xRange: out.xRange.map(r => r.map(v => +v.toFixed(4))), maxLogCorr: +out.maxLogCorr.toFixed(4),
      vario: { ...out.vario, c0: +out.vario.c0.toFixed(4), c1: +out.vario.c1.toFixed(4) }, maxKm: out.maxKm, leadEfoldH: CFG.biasLeadEfoldH,
      cv: { n: o.length, cams: err(rkObs.map(r => r.cams), o), rk: err(out.cv, o), cover1s: out.cvCover1s, sdMedian: out.cvSdMedian,
        declustered: { cams: werr(rkObs.map(r => r.cams), o), rk: werr(out.cv, o) }, byArea: areaCV, byType: typeCV },
      regCov: { s2n: +out.regCov.s2n.toPrecision(4), xbar: out.regCov.xbar.map(x => +x.toPrecision(6)), covSlope: out.regCov.covSlope && out.regCov.covSlope.map(r => r.map(x => +x.toPrecision(6))) } };
    // per-site leave-one-out values of this analysis (not written to latest.json): logged to history for the daily evaluation of the map
    Object.defineProperty(rk, 'cvRows', { value: rkObs.map((r, k) => [r.id, r.lc ? 0 : 1, +r.obs.toFixed(1), +r.cams.toFixed(1), +out.cv[k].toFixed(1), r.lc ? +r.raw.toFixed(1) : '']), enumerable: false });
    if (opt.shadow) return rk;
    // bias field for the page: B = predicted ln(PM24+1) − ln(C24+1) on the residual grid, applied to the hourly C as (c+1)·e^(w·B) − 1;
    // total σ (kriged residual + regression part) on the same grid
    const R = out.resid, cg = M.grid, GD = M.gdef, gnx = GD.nx, gny = GD.ny, B = new Array(R.nx * R.ny), SD = new Array(R.nx * R.ny);
    const inc24 = withInc && assim?.inc ? assim.incGrid24({ lon0: R.lon0, lat0: R.lat0, step: R.step, nx: R.nx, ny: R.ny }, rk.t) : null;
    const cams24At = (lat, lon) => { const fx = (lon - GD.lon0) / GD.step, fy = (lat - GD.lat0) / GD.step; if (fx < 0 || fy < 0 || fx > gnx - 1 || fy > gny - 1) return null;
      const x0 = Math.min(Math.floor(fx), gnx - 2), y0 = Math.min(Math.floor(fy), gny - 2), ax = fx - x0, ay = fy - y0;
      const P = [[y0 * gnx + x0, (1 - ax) * (1 - ay)], [y0 * gnx + x0 + 1, ax * (1 - ay)], [(y0 + 1) * gnx + x0, (1 - ax) * ay], [(y0 + 1) * gnx + x0 + 1, ax * ay]];
      let su = 0, n = 0; for (let h = 0; h < 24; h++) { let v = 0, ok = true; for (const [p, w] of P) { const q = interpT(M.times, cg[p], rk.t - h * HOUR); if (q == null) { ok = false; break; } v += w * q; } if (ok) { su += v; n++; } }
      return n >= 18 ? su / n : null; };
    const { s2n, xbar, covSlope } = out.regCov; let nClamp = 0, nBound = 0;
    for (let iy = 0; iy < R.ny; iy++) for (let ix = 0; ix < R.nx; ix++) {
      const lat = R.lat0 + iy * R.step, lon = R.lon0 + ix * R.step, q = iy * R.nx + ix; let c24 = cams24At(lat, lon);
      if (c24 == null) { B[q] = 0; SD[q] = null; continue; }
      if (inc24) c24 = Math.max(0, c24 + inc24[q]);
      const xr = [Math.log(c24 + 1)]; if (dem) xr.push((sampleGrid(dem, lat, lon) ?? 0) / 1000);
      if (met) { const m = sampleMet(met, lat, lon, rk.t); xr.push(Math.log(Math.max(m.blh, 50) / 1000), m.ws); }
      const xs = xr.slice(0, out.nPred), x = clampAux(xs, out.xRange); if (x.some((v, j) => v !== xs[j])) nClamp++;   // no extrapolation beyond the monitors
      const reg = out.beta[0] + x.reduce((a, v, j) => a + out.beta[j + 1] * v, 0), b0 = reg - x[0] + R.values[q];
      const b1 = Math.max(-out.maxLogCorr, Math.min(out.maxLogCorr, b0)); if (b1 !== b0) nBound++;
      B[q] = Math.round(b1 * 1000) / 1000;
      let rv = s2n; if (covSlope) for (let a = 0; a < x.length; a++) for (let b2 = 0; b2 < x.length; b2++) rv += (x[a] - xbar[a]) * covSlope[a][b2] * (x[b2] - xbar[b2]);
      SD[q] = Math.round(Math.sqrt((R.sd[q] ?? 0) ** 2 + Math.max(0, rv)) * 100) / 100;
    }
    // the full 0.025° correction goes to its own file (integers ×1000, differences along x); latest.json keeps a 0.1° copy (every
    // k-th node) with the σ field for the uncertainty layer and for pages that cannot load the file
    const k = Math.max(1, Math.round(CFG.rk.coarseStep / R.step)), cnx = Math.floor((R.nx - 1) / k) + 1, cny = Math.floor((R.ny - 1) / k) + 1, Bc = [], SDc = [];
    for (let iy = 0; iy < cny; iy++) for (let ix = 0; ix < cnx; ix++) { const q = iy * k * R.nx + ix * k; Bc.push(B[q]); SDc.push(SD[q]); }
    rk.basis = '24h'; rk.bias = { lon0: R.lon0, lat0: R.lat0, step: +(R.step * k).toFixed(4), nx: cnx, ny: cny, values: Bc, sd: SDc };
    const enc = new Array(R.nx * R.ny); for (let iy = 0; iy < R.ny; iy++) { let prev = 0; for (let ix = 0; ix < R.nx; ix++) { const q = iy * R.nx + ix, v = Math.round(B[q] * 1000); enc[q] = v - prev; prev = v; } }
    rk.biasFine = { file: `data/rk-bias${suffix}.json`, t: rk.t, lon0: R.lon0, lat0: R.lat0, step: R.step, nx: R.nx, ny: R.ny };
    rkFineFiles.push([path.join(DATA, `rk-bias${suffix}.json`), { ...rk.biasFine, enc: 'int-dx', scale: 1000, values: enc }]);
    rk.guards = { nPred: out.nPred, clampedCells: nClamp, boundedCells: nBound, cells: R.nx * R.ny };
    rk.model = M.name; Object.defineProperty(rk, 'Bf', { value: { lon0: R.lon0, lat0: R.lat0, step: R.step, nx: R.nx, ny: R.ny, values: B }, enumerable: false });   // the 0.025° field, for the station log
    // hourly analysis at the analysis hour on a 0.05° grid (every 2nd node): hourly CAMS × the bias field, as the page shows it at
    // that hour; stored per Thai day for the weekly / monthly mean maps (scripts/pmmean.mjs). CAMS run only, without the increment
    if (!withInc && !SIL) {
      const k2 = 2, nx2 = Math.floor((R.nx - 1) / k2) + 1, ny2 = Math.floor((R.ny - 1) / k2) + 1, A = new Array(nx2 * ny2);
      const camsAtT = (lat, lon) => { const fx = (lon - GD.lon0) / GD.step, fy = (lat - GD.lat0) / GD.step; if (fx < 0 || fy < 0 || fx > gnx - 1 || fy > gny - 1) return null;
        const x0 = Math.min(Math.floor(fx), gnx - 2), y0 = Math.min(Math.floor(fy), gny - 2), ax = fx - x0, ay = fy - y0; let v = 0;
        for (const [p, w] of [[y0 * gnx + x0, (1 - ax) * (1 - ay)], [y0 * gnx + x0 + 1, ax * (1 - ay)], [(y0 + 1) * gnx + x0, (1 - ax) * ay], [(y0 + 1) * gnx + x0 + 1, ax * ay]]) {
          const q = interpT(M.times, cg[p], rk.t); if (q == null) return null; v += w * q; }
        return v; };
      for (let iy = 0; iy < ny2; iy++) for (let ix = 0; ix < nx2; ix++) { const q = iy * k2 * R.nx + ix * k2, c = camsAtT(R.lat0 + iy * k2 * R.step, R.lon0 + ix * k2 * R.step);
        A[iy * nx2 + ix] = c == null ? null : Math.round(Math.max(0, (c + 1) * Math.exp(B[q]) - 1) * 10) / 10; }
      Object.defineProperty(rk, 'ana', { value: { t: rk.t, lon0: R.lon0, lat0: R.lat0, step: +(R.step * k2).toFixed(4), nx: nx2, ny: ny2, values: A }, enumerable: false });
    }
    rk.decluster = { cellDeg: out.declusterDeg, weightRange: out.weightRange };
    log(`${label} guards: ${out.nPred} of ${1 + (dem ? 1 : 0) + (met ? 2 : 0)} predictors, aux predictors clamped to the monitors' range in ${nClamp} of ${R.nx * R.ny} cells, correction bounded to ±${out.maxLogCorr.toFixed(2)} in ${nBound}`);
    log(`${label}: ${rk.n} inputs (${rk.nLowcost} low-cost sensors; declustered, ${out.declusterDeg}° cells, weights ${out.weightRange.join('–')}), beta=[${rk.beta.join(', ')}], range ${rk.vario.a_km} km, LOO RMSE model ${rk.cv.cams.rmse} → RK ${rk.cv.rk.rmse} µg/m³ (declustered ${rk.cv.declustered.cams.rmse} → ${rk.cv.declustered.rk.rmse}), ±1σ coverage ${rk.cv.cover1s}`);
    log(`${label} LOO by area (model → RK, µg/m³): ` + Object.entries(areaCV).map(([a, v]) => `${a} n=${v.n} ${v.cams.rmse}→${v.rk.rmse}`).join(' · ') + ' · by type: ' + Object.entries(typeCV).map(([a, v]) => `${a} n=${v.n} ${v.cams.rmse}→${v.rk.rmse}`).join(' · '));
    return rk;
  }
  const rkFineFiles = [];
  const rk = runRK(false), rkA = anyInc ? runRK(true) : null;   // without an increment rkA would equal rk
  // silent test of the extra sensors: the same map correction with them added, scored by leave-one-out at the same sites (log only)
  let rkX = null;
  if (rk && xSt.some(s => (s.qc === 'pass' || s.qc === 'isolated') && s.o24?.valid)) {
    try { rkX = runRK(false, CAMSM, { extra: xSt, shadow: true });
      if (rkX) { const a = rk.cv.byType.reference, b = rkX.cv.byType.reference;
        log(`RK +extra sensors (log only): ${rkX.n - rk.n} extra inputs; LOO RMSE at the reference monitors ${a?.rk.rmse} → ${b?.rk.rmse} µg/m³ (n=${b?.n})`); }
    } catch (e) { log(`RK +extra sensors failed: ${e.message}`); }
  }
  if (!SIL) log(await updatePmMean(path.join(DATA, 'history'), path.join(DATA, 'pm-mean.json'), rk?.ana || null, now));   // weekly / monthly mean maps
  for (const [f, obj] of rkFineFiles) { await writeJSON(f, obj); log(`map correction ${path.basename(f)}: ${obj.nx}×${obj.ny} at ${obj.step}°, ${(JSON.stringify(obj).length / 1048576).toFixed(1)} MB`); }
  const gridRaw = hours.map((t, j) => gridPts.map((_, p) => { const v = C.grid[p][i0 + j]; return v == null ? -1 : r1(v); }));

  await iqairP;
  // 6b. where the fire smoke comes from, by country (scripts/smokeorigin.mjs; owner, 30 Dec 2026): a test, shown in the place card. The
  //     page's smoke model once more with 5 days of fires and winds, every puff tagged with the country of its fire. CAMS run only, every
  //     SMO.everyH hours (about 1.5 min); in between the last result is written again from the state (data/ is not carried between runs).
  //     Nothing of the forecast, the assimilation or the map reads it.
  let smoInfo = null;
  if (!SIL) try { const smo = (state.smo ||= {}), hist = path.join(DATA, 'history');
    if (met) { const w = archiveWinds(met, hist); if (w.length) log(`smoke origin: winds of ${w.join(', ')} archived`); }
    if (met && !(now - smo.at < (SMO.everyH - 0.5) * HOUR) && !late('smoke origin')) {
      const yd = thaiDate(now - 24 * HOUR), f = path.join(hist, yd.slice(0, 7), `smo-${yd.replace(/-/g, '')}.csv`), logDay = await fs.access(f).then(() => null, () => yd);
      const r = smokeOrigin({ met, hot, histDir: hist, now, logDay, sampleMet, log, stations: stations.filter(s => s.monitor && !isAvg24(s) && !s.feed24) });
      if (r.rows.length) await appendCSV(f, SMO_HEADER, r.rows);
      smo.at = now; smo.file = r.file;
      log(`smoke origin (test): computed in ${(r.info.total / 1e3).toFixed(0)} s, ${r.file.fires} detections in ${r.info.n} groups (cells ${r.info.cell.join('° / ')}°), ${r.file.lookbackH} h of look-back${r.file.missingDays.length ? `, no hotspot archive for ${r.file.missingDays.join(', ')}` : ''}, ${r.file.variants} runs, ${r.rows.length} log rows`);
    }
    if (smo.file) { await writeJSON(path.join(DATA, 'smoke-origin.json'), smo.file); smoInfo = { file: 'data/smoke-origin.json', generated: smo.file.generated };
      log(`smoke origin: result of ${new Date(smo.file.generated).toISOString().slice(0, 16)}Z for the place card`); }
  } catch (e) { log(`smoke origin (test) failed: ${e.message}`); }
  // PM2.5 that is not fire smoke, and local or carried in (scripts/pmsource.mjs; owner, 31 Dec 2026): a silent daily log, read by nothing
  if (!SIL) try { const r = await pmSourceLog(path.join(DATA, 'history'), Object.fromEntries(stations.map(s => [s.id, s])));
    log(`PM sources (log only): ${r.added.length ? `${r.added.join(', ')} added` : 'no new day'}; newest day ${r.newest || 'none yet'}`);
  } catch (e) { log(`PM sources (log only) failed: ${e.message}`); }

  globalThis.TIMER('outputs');
  // 7. outputs
  // climatology blend (CFG.climBlend): applied to the published copy of the monitors' series only; outStations itself (the logs,
  // the fit and the daily checks read it below) keeps the forecast before the blend. No effect while every weight is zero.
  let pubStations = outStations; const pubOf = new Map();   // pubOf: id -> the blended series, for the forecast log's correctedPub / blend24Pub
  { const cTab = CFG.climBlend[MODEL];
    if (climActive(cTab)) { let nSt = 0, nH = 0;
      pubStations = outStations.map(o => { if (!o.monitor || o.avg24) return o; const k = o.corrM ? 'M' : o.corrA ? 'A' : '';
        const r = climBlendSeries(o['corr' + k], o['fc24' + k], hours, jNow, cTab, t => climFeatures(String(o.id), t)[0], o); if (!r) return o;
        nSt++; nH += r.n; pubOf.set(o.id, { corr: r.corr, fc24: r.fc24 || o['fc24' + k] }); return { ...o, ['corr' + k]: r.corr, ...(r.fc24 ? { ['fc24' + k]: r.fc24 } : {}) }; });
      log(`climatology blend: ${nSt} monitors, ${nH} forecast hours pulled toward the station climatology (weights ${JSON.stringify(cTab)})`); } }
  const pageOut = {
    generated: now, camsIssued: C.at, bbox: CFG.bbox, runlog: RUNLOG,
    method: { kf: CFG.kf, biasLeadEfoldH: CFG.biasLeadEfoldH, rk: { ...CFG.rk, lowcost: { use: LCc.use, a: LCc.a, b: LCc.b, windowD: LCc.windowD, minDays: LCc.minDays } } },
    model: SIL ? { name: MNAME, run: SILRUN?.run, runs: SILRUN?.runs, source: SILRUN?.source } : { name: 'CAMS' },
    rk, rkA, assim: assimSummary(assim), ml: state.ml ? { active: mlOn, weights: state.ml.weights, lastDay: state.ml.lastDay, experts: Object.keys(state.ml.models || {}).concat(season ? ['season'] : []), last: mlRec, field: mlField,
      v2: state.ml2?.weights ? { published: use2, weights: state.ml2.weights, check: state.ml2.check || null } : null } : null, dem: dem ? { file: 'data/static/elev.json', step: dem.step, source: dem.source } : null,
    t2down: t2Info,
    aifs: aifsInfo, smokeOrigin: smoInfo,
    rainObs: rainInfo,
    met: met ? { file: 'data/met-web.json', model: met.model, fetched: met.fetched, grids: met.grids.map(g => ({ step: g.step, bbox: [g.lon0, g.lat0, g.lon0 + (g.nx - 1) * g.step, g.lat0 + (g.ny - 1) * g.step] })) } : null,
    metTraj: met && met.grids.every(g => g.up) ? { file: 'data/met-traj.json', fetched: met.fetched } : null,
    hours, stations: pubStations,
    // latest measured weather at the Air4Thai stations (hour-ending means; ≤ 6 h old): the page's "now" values at the viewer's location
    obsWx: a4tSt.filter(s => state.obsWx?.[s.id]).map(s => { const o = state.obsWx[s.id]; return { id: s.id, lat: s.lat, lon: s.lon, t: o.t, t2: o.t2 ?? null, rh: o.rh ?? null, ws: o.ws ?? null, wd: o.wd ?? null }; }),
    iqair: iqairForPage(state, now),   // IQAir real-time US AQI at Thai cities (≤ 6 h old), for the comparison layer
    grid: { lon0: g[0], lat0: g[1], step, nx, ny, values: gridRaw },  // raw CAMS; the page applies rk
    hotspots: { cols: ['lat', 'lon', 'frp', 't', 'conf', 'sat', 'igbp'], igbpYear: LC?.year ?? null, rows: hot, older: hotOld, fetched: hotFetched ?? (await readJSON(path.join(DATA, 'latest.json'), null))?.hotspots?.fetched ?? null },
  };
  // the developer page's "CAMS 5 days" layer (test): the same data set continued to the end of the CAMS read (about 5 days), the
  // grid raw (the page applies the map correction, fading with lead as on the main layer), the stations corrected as above; the
  // learned correction (corrM, first 24 h only) is continued by corrA. Not used by the public page or the logs.
  if (H5) try { const ext = X5.times.slice(1);
    const st5 = pubStations.map(o => { const c = cams5Of.get(o.id); if (!c) return o; const r = { ...o, raw: o.raw ? o.raw.concat(c.raw.slice(o.raw.length)) : c.raw, corr: c.corr, fc24: c.fc24, corrA: c.corrA, fc24A: c.fc24A };
      if (o.corrM) { r.corrM = o.corrM.concat(c.corrA.slice(o.corrM.length)); r.fc24M = (o.fc24M || []).concat((c.fc24A || []).slice((o.fc24M || []).length)); } return r; });
    const grid5 = gridRaw.concat(ext.map((_, q) => gridPts.map((__, p) => { const v = X5.grid[p]?.[q + 1]; return v == null ? -1 : r1(v); })));
    const d5 = { ...pageOut, hours: H5, stations: st5, grid: { ...pageOut.grid, values: grid5 }, model: { name: 'CAMS', ext5: true } }; delete d5.runlog;
    await writeJSON(path.join(DATA, 'cams5', 'latest.json'), d5); pageOut.cams5 = { file: 'data/cams5/latest.json', generated: now, t1: H5[H5.length - 1] };
  } catch (e) { log(`CAMS 5 days (developer page) failed: ${e.message}`); }
  else if (!SIL) await fs.rm(path.join(DATA, 'cams5'), { recursive: true, force: true });
  await writeJSON(path.join(DATA, 'latest.json'), pageOut);
  // history: one small new file per run (never rewritten), so git stores each row once
  const iso = new Date(now).toISOString(), ym = iso.slice(0, 7), stamp = iso.slice(0, 13).replace(/[-:]/g, '');
  const hdir = path.join(DATA, 'history', ym);
  // who the ids in these logs are (name, area, position): data/history/stations.json, merged once per model run (CAMS run only)
  if (!SIL) try { const sf = path.join(DATA, 'history', 'stations.json'), old = await readJSON(sf, null), nw = mergeStations(old, stations, thaiDate(now));
    if (JSON.stringify(nw) !== JSON.stringify(old)) { await fs.mkdir(path.dirname(sf), { recursive: true }); await fs.writeFile(sf, JSON.stringify(nw, null, 1)); log(`station list for the logs: ${Object.keys(nw.stations).length} stations (data/history/stations.json)`); }
  } catch (e) { log(`station list for the logs failed: ${e.message}`); }
  // Which run writes the hour's logs (owner, 29 Nov 2026; minute 28 since 2 Dec 2026): the first run at minute LOG_MINUTE or later. The
  // hourly run starts at :28 (external cron). Measured on 2 Dec 2026 (runs dispatched at :05–:28 and the :40 run, two hours): OpenAQ
  // has the new hour from about :20 (208 of 242 readings at :21, 241 at :28) and Air4Thai's newest hour (published about 70 min after
  // the hour ends) had as many stations at :28–:29 as at :41 (93 vs 95, 81 vs 81), so the :28 run sees the same measurements about
  // 12 min sooner. A run before LOG_MINUTE (a push, a late backup run) had
  // the nowcast at almost no station, so its forecast is not the one the public sees for that hour. Such a run writes no log; its
  // measurements wait in obsCarry like a second run's. A second run in the same hour must not append the rows again either.
  const LOG_MINUTE = 28, logSlot = new Date(now).getUTCMinutes() >= LOG_MINUTE;
  const newRun = logSlot && await fs.access(path.join(hdir, `obs-${stamp}.csv`)).then(() => false, () => true);
  if (!logSlot) log(`run before minute ${LOG_MINUTE}: no logs for ${stamp} (the run at :${LOG_MINUTE} writes them); its measurements are carried to the next obs log`);
  // The measurements a second run takes into the filters would never be logged (the next hour's first run finds them used already:
  // on days with many runs after merges, 21–28 Nov 2026, a fifth to a third of the Air4Thai hours and up to half of the other
  // stations' values were missing from obs-*.csv). They wait in the state (obsCarry, per model) and go into the next hour's file, whose
  // run has them too, so the file still lists what its run had (the nowcast check, scripts/pmnow.mjs, reads it that way).
  if (newRun) { await appendCSV(path.join(hdir, `obs-${stamp}.csv`), 'time_utc,station_id,obs_pm25,cams_raw,cams_plus_inc', [...(state.obsCarry || []), ...obsRows]); delete state.obsCarry; }
  else if (obsRows.length) state.obsCarry = [...(state.obsCarry || []), ...obsRows].slice(-20000);
  // decisions of the neighbour spike and stuck-at-zero checks (scripts/obsqc.mjs), only the new ones of each run; CAMS run only (the SILAM run sees the same measurements)
  if (!SIL) await appendCSV(path.join(hdir, `qc-${stamp.slice(0, 8)}.csv`), 'issued_utc,station_id,rule,decision,hour_utc,value,base,neighbours', qcRows);
  // IQAir readings of this run (scripts/iqair.mjs), for the 7-day comparison in accuracy.mjs
  if (newRun && !SIL) { const iqRows = Object.entries(state.iqair || {}).filter(([, v]) => v.asked === now && v.t).map(([id, v]) => [new Date(v.t).toISOString(), id, String(v.label || v.name).replace(/[,"]/g, ' '), v.lat, v.lon, v.aqius]);
    if (iqRows.length) await appendCSV(path.join(hdir, `iqair-${stamp}.csv`), 'time_utc,city_id,name,lat,lon,aqius', iqRows); }
  // map: leave-one-out value of the 0.025° analysis at every input site (24-h means at the analysis hour), for the daily evaluation (map vs CAMS);
  // obs24_raw: a low-cost sensor's own 24-h mean before the scaling to the reference (which clamps raw values below ~3.6 µg/m³ to 0), so a dead
  // sensor (raw 0) can be told from clean air (owner, 4 Dec 2026: test of dropping dead sensors from the map correction)
  const mapRows = [];
  for (const [ver, r] of [['map', rk], ['mapA', rkA]]) if (r && r.cvRows) for (const row of r.cvRows) mapRows.push([iso.slice(0, 13) + ':00Z', new Date(r.t).toISOString().slice(0, 13) + ':00Z', ver, ...row]);
  if (newRun) await appendCSV(path.join(hdir, `map-${stamp}.csv`), 'run_utc,analysis_utc,version,station_id,monitor,obs24,cams24,map_loo,obs24_raw', mapRows);
  // extra sensors, silent test: their hourly values (with the rolling check) and the log-only map with them, same columns as map-*.csv
  if (newRun && !SIL && xSt.length) {
    const hk = Math.round(now / HOUR) * HOUR, xr = [];
    for (const s of xSt) { const H = state.extra[s.id]?.h || [], last = H[H.length - 1]; if (last && last[0] >= hk - HOUR)
      xr.push([new Date(last[0]).toISOString().slice(0, 13) + ':00Z', s.id, s.src, String(s.name).replace(/[,"\n]/g, ' '), +(+s.lat).toFixed(5), +(+s.lon).toFixed(5), last[1], s.o24?.valid ? s.o24.v : '', s.qc]); }
    if (xr.length) await appendCSV(path.join(hdir, `extra-${stamp}.csv`), 'time_utc,sensor_id,source,name,lat,lon,pm25,pm25_24h,check', xr);
    if (rkX?.cvRows) await appendCSV(path.join(hdir, `mapx-${stamp}.csv`), 'run_utc,analysis_utc,version,station_id,monitor,obs24,cams24,map_loo,obs24_raw',
      rkX.cvRows.map(row => [iso.slice(0, 13) + ':00Z', new Date(rkX.t).toISOString().slice(0, 13) + ':00Z', 'mapx', ...row]));
  }
  // sensors left out by hand (CFG.excludeStations), silent log (owner, 12 Dec 2026; scripts/exclsensors.mjs): they leave the station
  // list when it is built, so nothing downstream ever sees them and their logs stopped; this asks OpenAQ (Air4Thai for an a4t: id) for their own raw hourly
  // values apart (nothing of the run's measurements changes) and logs them beside the hourly reference monitors within 30 km, in the
  // run that writes the hour's logs, CAMS run only (the SILAM / GEOS-FP runs see the same measurements). A sensor the source no longer
  // returns still gets its row, with an empty value. Report only: putting a sensor back stays the owner's decision.
  if (!SIL) try { const ids = Object.keys(CFG.excludeStations), ex = (state.excl ||= { meta: {} });
    if (newRun && ids.length) {
      const o = { get, oaq: OAQ, headers: oaqHeaders(), now, pm25Id: PM25_ID, log };
      await refreshMeta(ex.meta, ids, o);
      const refs = stations.filter(s => s.monitor && !isAvg24(s) && !s.feed24 && state.obsHist[s.id]?.length).map(s => ({ id: s.id, lat: s.lat, lon: s.lon, v: new Map(state.obsHist[s.id]) }));
      // every hour from the one after the last logged hour to T (at most 6): T lags the run by 1-3 h and does not move by one hour
      // each run, so one hour per run left about half the hours out and repeated others (13-16 Dec 2026: 28 of 56 hours with a value)
      const T = pickHour(refs, Math.floor(now / HOUR) * HOUR), hrs = [];
      for (let t = Math.max(T - 5 * HOUR, (ex.lastT || 0) + HOUR); t <= T; t += HOUR) hrs.push(t);
      const vals = new Map(hrs.map(t => [t, new Map()]));
      if (hrs.length) {
        for (const id of ids) { const sn = ex.meta[id]?.sensor; if (!sn) continue;
          try { const got = await sensorHours(sn, hrs[0] - 3 * HOUR, T + 2 * HOUR, o); for (const t of hrs) { const v = got.get(t); if (v != null) vals.get(t).set(id, v); } } catch (e) { log(`excluded sensor ${id}: hourly values not read (${e.message})`); } }
        // an Air4Thai station left out (a4t:…) is no OpenAQ location: its place is taken from the Air4Thai list read this run, its hourly
        // value from the Air4Thai history service (one request for these stations in the logging run; the spike rule of a4tHourly applies)
        { const a4x = ids.filter(id => id.startsWith('a4t:'));
          for (const id of a4x) { const L = a4tLive?.get(id); if (L) ex.meta[id] = { name: L.name, lat: L.lat, lon: L.lon, provider: L.provider, at: now }; }
          if (a4x.length) try { const got = await a4tHourly(a4x.map(id => id.slice(4)), thaiDate(hrs[0] - HOUR), thaiDate(T));
            for (const id of a4x) for (const [t, v] of got.get(id.slice(4)) || []) if (vals.has(t) && v != null) vals.get(t).set(id, v); } catch (e) { log(`excluded Air4Thai stations: hourly values not read (${e.message})`); } }
      }
      let nRows = 0;
      for (const t of hrs) { const xr = exclRows(t, CFG.excludeStations, ex.meta, vals.get(t), refs); nRows += xr.length;
        await appendCSV(path.join(DATA, 'history', new Date(t).toISOString().slice(0, 7), `excl-${new Date(t).toISOString().slice(0, 10).replace(/-/g, '')}.csv`), EXCL_HEADER, xr);
        if (t === T) log(`excluded sensors (log only): ${nRows === xr.length ? '' : `${nRows - xr.length} rows of ${hrs.length - 1} earlier hour(s) and `}${xr.length} rows for ${new Date(t).toISOString().slice(0, 13)}Z, ${vals.get(t).size} with a value (${xr.map(r => `${r[1]} ${r[5] === '' ? '–' : r[5]} vs ${r[7] === '' ? '–' : r[7]} (${r[6]} ref)`).join(', ')})`); }
      if (!hrs.length) log(`excluded sensors (log only): 0 rows (hour ${new Date(T).toISOString().slice(0, 13)}Z already logged)`);
      else ex.lastT = T;
    } else if (ids.length) log(`excluded sensors (log only): 0 rows (${logSlot ? 'logs of this hour already written' : `run before minute ${LOG_MINUTE}`})`);   // every CAMS run says so (the health check reads this line)
    // once a Thai day, from 02:00 Thai time (yesterday's last hour is logged by then): the last EXCL.days whole days
    const yday = thaiDate(now - 24 * HOUR);
    if (ids.length && ex.sumDay !== yday && new Date(now + 7 * HOUR).getUTCHours() >= 2) {
      const rows = [];
      for (let k = -1; k <= EXCL.days + 1; k++) { const d = new Date(Date.parse(yday + 'T00:00:00Z') - k * 864e5).toISOString().slice(0, 10);
        rows.push(...parseExcl(await fs.readFile(path.join(DATA, 'history', d.slice(0, 7), `excl-${d.replace(/-/g, '')}.csv`), 'utf8').catch(() => ''))); }
      log(fmtSummary(summarize(rows, ids, yday))); ex.sumDay = yday;
    }
  } catch (e) { log(`excluded sensors (log only) failed: ${e.message}`); }
  // forecast log: without and with the fire assimilation (corrA, blend24A), so verify.mjs scores both on the same rows
  const fRows = [], stIndex = new Map(stations.map((s, i) => [s.id, i]));
  const m24 = (arr, j) => { if (!arr) return ''; let su = 0, n = 0; for (let q = j - 23; q <= j; q++) { const v = q >= 0 ? arr[q] : null; if (v != null) { su += v; n++; } } return n >= 18 ? r1(su / n) : ''; };
  // all stations; the last column tells reference monitors (1) from low-cost sensors (0)
  for (const s of outStations) for (const L of CFG.logLeads) { const j = jNow + L; if (j < hours.length && s.raw[j] != null)
    fRows.push([new Date(now).toISOString().slice(0, 13) + ':00Z', new Date(hours[j]).toISOString().slice(0, 13) + ':00Z', s.id, L, s.raw[j], s.corr[j],
      s.fc24 ? m24(s.raw, j) : '', s.fc24 ? m24(s.corr, j) : '', s.fc24?.[j] != null ? s.fc24[j] : '', s.avg24 ? '24' : 'h',
      s.corrA?.[j] ?? '', s.fc24A?.[j] != null ? s.fc24A[j] : '', s.corrM?.[j] ?? '', s.fc24M?.[j] != null ? s.fc24M[j] : '',
      ...(() => { const i = stIndex.get(s.id), f = feats(stations[i], i, j); return FEAT_COLS.map(k => f[k] === '' || f[k] == null ? '' : (typeof f[k] === 'number' ? +f[k].toFixed(3) : f[k])); })(), s.monitor ? 1 : 0,
      corr1Of.get(s.id)?.[j] ?? '', corr2Of.get(s.id)?.[j] ?? '', preOf.get(s.id)?.[j] ?? '', ncOf.get(s.id)?.[j] ?? '', preDSOf.get(s.id)?.[j] ?? '',
      // what the page shows where the climatology blend changed the series (7 Dec 2026): the columns before these keep the forecast
      // before the blend (the fits, the learning and the gates read those); the scores of the published forecast (accuracy.mjs,
      // perf.mjs, warnscore.mjs) read these first. Empty for a station the blend does not touch.
      pubOf.get(s.id)?.corr?.[j] ?? '', pubOf.get(s.id)?.fc24?.[j] ?? '',
      // the plain mean of the published hourly series over the 24 h ending there (22 Dec 2026), at leads >= 24 h only (all 24 hours are
      // forecast): the daily mean the page shows at a station without a fresh 24-h mean of its own, where the blend24 columns are
      // empty; before, such days had no forecast to score (accuracy.mjs). Last column: longlead.mjs updates it with correctedPub.
      L >= 24 && !s.avg24 ? m24(pubOf.get(s.id)?.corr || s.corrM || s.corrA || s.corr, j) : '']); }   // the live correction and the candidate v2, whichever is published (correctedML); the series without / with the nowcast
  const fcstFile = path.join(hdir, `fcst-${stamp}.csv`);   // one file per issue hour: a second run in the same hour must not double-count it
  if (logSlot && await fs.access(fcstFile).then(() => false, () => true)) await appendCSV(fcstFile, 'issued_utc,valid_utc,station_id,lead_h,cams_raw,corrected,cams24,corr24,blend24,obs_basis,correctedA,blend24A,correctedML,blend24ML,' + FEAT_COLS.join(',') + ',monitor,correctedML1,correctedML2,correctedPre,correctedNC,correctedPreDS,correctedPub,blend24Pub,mean24Pub', fRows);
  else if (logSlot) log(`forecast log for ${stamp} already written this hour`);
  // long-lead forecasts beside the station climatology, to fit CFG.climBlend (scripts/fit_clim_blend.mjs): the hourly forecast F
  // before the climatology blend (outStations, not the published copy: the fit must not learn from its own output) and the
  // climatological mean and 90th percentile of the station for the valid month and hour; every 3 h
  if (newRun && new Date(now).getUTCHours() % 3 === 0) {
    const cRows = [];
    for (const s of outStations) { if (!s.monitor || s.avg24) continue;
      for (const L of CFG.climLogLeads) { const j = jNow + L; if (j >= hours.length) continue; const F = s.corrM?.[j] ?? s.corrA?.[j] ?? s.corr?.[j]; if (F == null) continue;
        const [lc, lp] = climFeatures(String(s.id), hours[j]); if (!Number.isFinite(lc)) continue;
        cRows.push([new Date(now).toISOString().slice(0, 13) + ':00Z', new Date(hours[j]).toISOString().slice(0, 13) + ':00Z', s.id, L, F, s.raw?.[j] ?? '', r1(Math.exp(lc) - 1), Number.isFinite(lp) ? r1(Math.exp(lp) - 1) : '']); } }
    await appendCSV(path.join(hdir, `climfc-${stamp}.csv`), 'issued_utc,valid_utc,station_id,lead_h,forecast,raw,clim_mean,clim_p90', cRows);
    // CAMS days 4–5, shadow (CFG.camsDays): the same columns from the hours after the published horizon (state.cams.ext)
    const X = !SIL && C.ext; if (X && X.times.length > 1) { const sRows = [], idx = new Map(stations.map((s, i) => [String(s.id), i]));
      for (const s of outStations) { if (!s.monitor || s.avg24) continue; const i = idx.get(String(s.id)); if (i == null || !X.st[i]) continue;
        const k = state.kfA[s.id] || state.kf[s.id], b = k && now - k.t < CFG.kf.maxGapH * HOUR ? k.b : 0;
        for (const L of CFG.camsShadowLeads) { const t = t0 + L * HOUR; if (t <= C.times[C.times.length - 1]) continue;   // published hours are in climfc
          const q = X.times.indexOf(t); if (q < 1) continue; const a = X.st[i][q], p = X.st[i][q - 1]; if (a == null) continue;
          const raw = s.hourly && p != null ? (a + p) / 2 : a, F = r1(correct(raw, b, (t - (k?.t || now)) / HOUR));
          const [lc, lp] = climFeatures(String(s.id), t); if (!Number.isFinite(lc)) continue;
          sRows.push([new Date(now).toISOString().slice(0, 13) + ':00Z', new Date(t).toISOString().slice(0, 13) + ':00Z', s.id, L, F, r1(raw), r1(Math.exp(lc) - 1), Number.isFinite(lp) ? r1(Math.exp(lp) - 1) : '']); } }
      if (sRows.length) await appendCSV(path.join(hdir, `cams5-${stamp}.csv`), 'issued_utc,valid_utc,station_id,lead_h,forecast,raw,clim_mean,clim_p90', sRows);
      log(`CAMS days 4–5 shadow (logged only): ${sRows.length} rows at ${[...new Set(sRows.map(r => r[3]))].join(', ') || '–'} h`); }
  }
  // CAMS days 4–5 for the developer page's long-range table (scripts/longrange.mjs; not on the public page): every hour after the
  // published horizon at the hourly reference monitors, corrected as the shadow log above (hour mean, fading Kalman bias)
  if (!SIL) try { const X = C.ext, ext = { generated: now, times: [], st: {} };
    if (X && X.times.length > 1) { const idx = new Map(stations.map((s, i) => [String(s.id), i])), qs = [];
      X.times.forEach((t, q) => { if (q >= 1 && t > C.times[C.times.length - 1]) { qs.push(q); ext.times.push(t); } });
      for (const s of outStations) { if (!s.monitor || s.avg24) continue; const i = idx.get(String(s.id)); if (i == null || !X.st[i]) continue;
        const k = state.kfA[s.id] || state.kf[s.id], b = k && now - k.t < CFG.kf.maxGapH * HOUR ? k.b : 0;
        ext.st[s.id] = qs.map(q => { const a = X.st[i][q], p = X.st[i][q - 1]; if (a == null) return null;
          return r1(correct(s.hourly && p != null ? (a + p) / 2 : a, b, (X.times[q] - (k?.t || now)) / HOUR)); }); } }
    await writeJSON(path.join(DATA, 'cams-ext.json'), ext); } catch (e) { log(`CAMS days 4–5 for the developer page failed: ${e.message}`); }
  await writeJSON(path.join(DATA, 'state.json'), state);
  log(`done: ${outStations.length} stations, ${hot.length} hotspots, grid ${nx}×${ny}×${hours.length}`);
}

main().catch(async e => {
  log(`FAILED: ${e.stack || e.message}`);
  process.exitCode = 1;
}).finally(async () => {
  await writeJSON(path.join(DATA, 'runlog.json'), { at: now, ok: !process.exitCode, log: RUNLOG });
});
