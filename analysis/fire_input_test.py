"""Would the puff model's fire smoke help the PM2.5 correction of a model that has no fire step (SILAM, GEOS-FP)?

Those models carry their own fire emissions, so the pipeline gives them no fire assimilation and their correction's `fire` input is
0 (owner, 21 Nov and 4 Dec 2026). That was decided by reasoning; this script tests it on the logs. For each row of the model's
forecast log (hourly Air4Thai monitors, leads 1-24 h) it takes the modelled fire smoke the CAMS run logged for the same issue hour,
station and valid hour, and trains a correction of the model's forecast (correctedA -> measurement, in ln(PM + 1)) walk-forward,
one day at a time, on all earlier days but the last, once without and once with that fire input. A gradient-boosted regressor
stands in for the pipeline's experts: the test is about the input, not the learner.

Scores: RMSE, bias, hours above 37.5 ug/m3 caught, false alarms; for all rows and for the rows with modelled fire smoke.
The rule (CLAUDE.md, "Test before changing a method"): no change unless high hours caught, false-alarm share and RMSE are no worse
and something is better. First run, 20 Nov - 3 Dec 2026 (SILAM, 154,875 test pairs, only 412 with fire smoke >= 1 ug/m3): RMSE
11.89 -> 11.92, caught 1644 -> 1609 of 9110, false-alarm share 77.4 -> 78.7 %: no better, and too few fires to judge the burning
season. Not tested here: the fire assimilation itself for these models (it needs a parallel run, not the logs).

Run: python3 analysis/fire_input_test.py <history dir of the history branch> [silam|geos] [first day YYYY-MM-DD]
"""
import glob, os, sys
import numpy as np, pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor as GB

H = sys.argv[1].rstrip('/') + '/'; MODEL = sys.argv[2] if len(sys.argv) > 2 else 'silam'; FROM = sys.argv[3] if len(sys.argv) > 3 else ''
THR = 37.5
FE = ['blh', 'ws', 'pr', 'obs_last', 'obs24_last', 'kfAb', 'hloc', 'doy', 't2', 'rh', 'ws10', 'wd', 'o_ws', 'o_wd', 'o_t2', 'o_rh', 'lead_h']
day_of = lambda f: f.rsplit('-', 1)[1][:8]
def rd(pat, cols):
    fs = [f for f in sorted(glob.glob(H + pat)) if day_of(f) >= FROM.replace('-', '')]
    return pd.concat([pd.read_csv(f, usecols=lambda c: c in cols, low_memory=False) for f in fs])
S = rd(f'{MODEL}/*/fcst-*.csv', ['issued_utc', 'valid_utc', 'station_id', 'lead_h', 'correctedA', 'correctedML'] + FE)
C = rd('2*/fcst-*.csv', ['issued_utc', 'valid_utc', 'station_id', 'fire']).rename(columns={'fire': 'fireC'})
O = rd('2*/obs-*.csv', ['time_utc', 'station_id', 'obs_pm25']).drop_duplicates(['time_utc', 'station_id'])
S = S[S.station_id.str.startswith('a4t:') & S.lead_h.between(1, 24) & S.correctedA.notna()]
for d in (S, C): d['ki'] = d.issued_utc.str[:13]; d['kv'] = d.valid_utc.str[:13]
O['kv'] = O.time_utc.str[:13]
# sensors judged faulty (scripts/skiplist.json, owner 21 Dec 2026): the same station-hours the pipeline's gates, fits and scores leave out
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import skiplist
_n = len(O); O = skiplist.drop(O, 'station_id', 'kv'); print(f'skip list: {_n - len(O)} measured station-hours left out')
d = S.merge(C[['ki', 'kv', 'station_id', 'fireC']], on=['ki', 'kv', 'station_id']).merge(O[['kv', 'station_id', 'obs_pm25']], on=['kv', 'station_id'])
d['fireC'] = d.fireC.fillna(0); d['day'] = d.kv.str[:10]; d['y'] = np.log1p(d.obs_pm25) - np.log1p(d.correctedA)
print(f'{MODEL}: {len(d)} pairs, {d.station_id.nunique()} stations, {d.day.nunique()} days ({d.day.min()} to {d.day.max()})')
print(f'modelled fire smoke >= 0.1: {(d.fireC >= 0.1).sum()} pairs, >= 1: {(d.fireC >= 1).sum()}, >= 5: {(d.fireC >= 5).sum()}, highest {d.fireC.max():.1f} ug/m3')
e = d.obs_pm25 - d.correctedA
print(f'measured - forecast: {e[d.fireC >= 1].mean():+.2f} where fire smoke >= 1, {e[d.fireC < 1].mean():+.2f} elsewhere')
days = sorted(d.day.unique()); out = []
for k in range(5, len(days)):
    tr = d[d.day < days[k - 1]]; te = d[d.day == days[k]].copy()   # a day's gap: the day before is not all measured at issue
    if len(tr) < 5000 or not len(te): continue
    for nm, cols in (('no', FE), ('fire', FE + ['fireC'])):
        m = GB(max_iter=150, learning_rate=0.06, max_leaf_nodes=15, min_samples_leaf=40, random_state=0).fit(tr[cols], tr.y)
        te[nm] = np.expm1(np.log1p(te.correctedA) + m.predict(te[cols])).clip(0)
    out.append(te)
if not out: sys.exit('not enough days to test')
t = pd.concat(out); print(f'walk-forward test: {len(t)} pairs on {t.day.nunique()} days')
def sc(x, o, lab):
    h = o > THR; f = x > THR
    print(f'  {lab:24s} RMSE {np.sqrt(((x - o) ** 2).mean()):.2f}  bias {(x - o).mean():+.2f}  high {h.sum()}  caught {(h & f).sum()}  false alarms {(~h & f).sum()} ({(~h & f).sum() / max(1, f.sum()):.1%} of the forecast high hours)')
for sub, lab in ((t, 'all rows'), (t[t.fireC >= 0.1], 'fire smoke >= 0.1'), (t[t.fireC >= 1], 'fire smoke >= 1')):
    print(f'{lab}: {len(sub)} pairs')
    if len(sub) < 50: print('  too few'); continue
    sc(sub.correctedA, sub.obs_pm25, 'before the correction'); sc(sub.correctedML.fillna(sub.correctedA), sub.obs_pm25, 'published')
    sc(sub['no'], sub.obs_pm25, 'replay without fire'); sc(sub['fire'], sub.obs_pm25, 'replay with fire')
