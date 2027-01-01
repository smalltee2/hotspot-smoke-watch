#!/usr/bin/env python3
"""Fit the weights of the rain blend (CFG.rainBlend in scripts/update.mjs, applied by rainBlend() in index.html) from the hourly logs
on the "history" branch, as replay/fit_blend.py did for the PM2.5 persistence weights:
   rainfc-YYYYMMDD.csv   every 3 h, at the hourly stations, by lead L (h): ECMWF, ECMWF read shiftH later (timing), ECMWF x the
                         72-h radar/ECMWF factor (amount), the radar of the same hour on the latest observed day (persistence),
                         the radar nowcast (L <= 3), and the CHELSA pattern factor the page applies to ECMWF
   rainobs-YYYYMMDD.csv  the truth: gauge-adjusted radar of the hour at the stations (radar_mmh)
For each lead the forecast is   y = b + sum_m w_m (x_m - b)   on ln(R + 0.2), b = ln(ECMWF x CHELSA + 0.2); weights are fitted by
non-negative least squares (a member with no value on a row counts as equal to b there), capped at 1, and checked by leaving one
week out at a time. A lead keeps its weights only if, over the left-out weeks, the blend (1) has a lower MSE than ECMWF alone,
(2) catches at least as many rain hours (>= 0.5 mm/h) and (3) has no larger share of false alarms among its rain forecasts.
(2) and (3) guard against a blend that lowers the log error only by forecasting less rain everywhere: in the Oct-Nov 2026 data
the MSE fit alone kept the 3-48 h leads while they caught a third fewer rain hours than ECMWF.
--base ecpr: b = ln(ECMWF open data x CHELSA + 0.2), from the column ecpr_mmh (the 0.25° open-data rain the page uses as its base,
read as the page's ecprAt does; logged since Nov 2026), instead of the Open-Meteo ECMWF of ecmwf_mmh; rows without ecpr_mmh (older
files, or hours where the page falls back to the met rain) are skipped. Everything else (members, left-out weeks, keep rule) is the same.
--base aifs: the same blend for AIFS ENS (developer page, TEST): b from aifs_mmh (the AIFS ensemble-mean rain of the hour: its 6-h
block rate), the timing and amount members from aifs_shift_mmh / aifs_amount_mmh (AIFS's own rainDiag against the radar), persistence
and nowcast as for ECMWF; logged from 4 Dec 2026; prints CFG.rainBlendAifs.
Lead 1 (1 Jan 2027): from 29 Nov 2026 to 1 Jan 2027 update.mjs left nowcast_mmh empty at lead 1 whenever the newest radar frame was
later than the start of the issue hour (every run at :28), although the page blends the nowcast there. Such rows (no nowcast at lead 1
but one at lead 2 of the same issue and station) are skipped: fitted as "no nowcast", they gave the other members its weight.
The page reads the tables linearly between leads and holds the last value after them. So a lead that is kept before one that is not is
followed by a zero one hour later: the hours between were not fitted (1 Jan 2027: 3 h kept, 6 h not; the weights between them, tried
on the 3 h and 6 h rows, caught 7-18 % fewer rain hours), and the nowcast's fourth hour is not logged.
usage: python3 fit_rain_blend.py [<history dir>] [--base ecmwf|ecpr|aifs]   (the folder holding the YYYY-MM/ subfolders; default base ecmwf)
"""
import argparse, csv, glob, math, os
from datetime import datetime, timedelta
import numpy as np

ap = argparse.ArgumentParser(description='Fit CFG.rainBlend from rainfc/rainobs logs')
ap.add_argument('hist', nargs='?', default='data/history')
ap.add_argument('--base', choices=['ecmwf', 'ecpr', 'aifs'], default='ecmwf', help='ecmwf: Open-Meteo ECMWF (ecmwf_mmh, default); ecpr: ECMWF open data (ecpr_mmh, the page base); aifs: AIFS ENS (aifs_*_mmh)')
A = ap.parse_args(); hist, BASE = A.hist, A.base + '_mmh'
MPFX = 'aifs' if A.base == 'aifs' else 'ecmwf'   # the timing and amount members of that model
EPS, MEMBERS = 0.2, ['shift', 'amount', 'persist', 'nowcast']
BINS = [1, 2, 3, 6, 9, 12, 18, 24, 30, 36, 42, 48]
truth = {}
for f in glob.glob(os.path.join(hist, '*', 'rainobs-*.csv')):
    with open(f) as fh:
        for r in csv.DictReader(fh):
            if r.get('kind') == 'a4t' and r.get('radar_mmh'):
                try: truth[(r['station_id'], r['hour_end_utc'])] = float(r['radar_mmh'])
                except ValueError: pass
ln = lambda x: math.log(max(0.0, x) + EPS)
WET = math.log(0.5 + EPS)   # a forecast of >= 0.5 mm/h, on ln(R + 0.2)
num = lambda v: float(v) if v not in ('', None) else None
rows, seen, dup, nobase, nonow = [], set(), 0, 0, 0
for f in sorted(glob.glob(os.path.join(hist, '*', 'rainfc-*.csv'))):
    with open(f) as fh:
        day = list(csv.DictReader(fh))
        has2 = {(r['issued_utc'], r['station_id']) for r in day if r['lead_h'] == '2' and r['nowcast_mmh']}
        for r in day:
            # two runs in one hour (backup cron, manual run) logged the same issue hour twice before update.mjs skipped it: keep the first
            k = (r['issued_utc'][:13], r['station_id'], r['lead_h'])
            if k in seen: dup += 1; continue
            seen.add(k)
            if r['lead_h'] == '1' and not r['nowcast_mmh'] and (r['issued_utc'], r['station_id']) in has2: nonow += 1; continue   # not logged, see above
            he = (datetime.strptime(r['hour_start_utc'][:13], '%Y-%m-%dT%H') + timedelta(hours=1)).strftime('%Y-%m-%dT%H:00Z')
            y = truth.get((r['station_id'], he))
            if y is None: continue
            ch = num(r['chelsa_factor']) or 1.0
            e = num(r.get(BASE))
            if e is None: nobase += 1; continue
            b = ln(e * ch)
            xs = {'shift': num(r.get(MPFX + '_shift_mmh')), 'amount': num(r.get(MPFX + '_amount_mmh')), 'persist': num(r['persist_mmh']), 'nowcast': num(r['nowcast_mmh'])}
            d = [(ln(xs[m] * (ch if m in ('shift', 'amount') else 1.0)) - b) if xs[m] is not None else 0.0 for m in MEMBERS]
            rows.append((int(float(r['lead_h'])), r['issued_utc'][:10], ln(y) - b, d, y >= 0.5, b))
print(f'{len(rows)} station-leads with a radar observation ({sum(r[4] for r in rows)} wet >= 0.5 mm); {dup} rows of repeated issue hours dropped; {nonow} rows at lead 1 without their logged nowcast skipped'
      + (f'; base {BASE}: {nobase} rows without it skipped' if BASE != 'ecmwf_mmh' else ''))
def nnls(X, y):
    act = list(range(X.shape[1]))
    while act:
        w = np.linalg.lstsq(X[:, act], y, rcond=None)[0]
        if (w >= 0).all(): out = np.zeros(X.shape[1]); out[act] = np.minimum(w, 1.0); return out
        act = [a for a, v in zip(act, w) if v > 0]
    return np.zeros(X.shape[1])
week = lambda d: datetime.strptime(d, '%Y-%m-%d').isocalendar()[:2]
out = {m: [] for m in MEMBERS}
for L in BINS:
    R = [r for r in rows if r[0] == L]
    if len(R) < 300 or sum(r[4] for r in R) < 30: print(f'lead {L:2d} h: {len(R)} rows, {sum(r[4] for r in R)} wet: too few, weights stay 0'); [out[m].append([L, 0]) for m in MEMBERS]; continue
    X, y = np.array([r[3] for r in R]), np.array([r[2] for r in R]); w = nnls(X, y)
    wk = sorted({week(r[1]) for r in R}); loo = []; wet = np.array([r[4] for r in R]); base = np.array([r[5] for r in R])
    cnt = {'hit_e': 0, 'hit_b': 0, 'rain_e': 0, 'rain_b': 0, 'fa_e': 0, 'fa_b': 0}   # left-out weeks: forecasts >= 0.5 mm/h
    for k in wk:
        tr = [i for i, r in enumerate(R) if week(r[1]) != k]; te = [i for i, r in enumerate(R) if week(r[1]) == k]
        if len(tr) < 200 or len(te) < 30: continue
        wt = nnls(X[tr], y[tr]); loo.append((float(np.mean((y[te] - X[te] @ wt) ** 2)), float(np.mean(y[te] ** 2))))
        for tag, f in (('e', base[te]), ('b', base[te] + X[te] @ wt)):
            fw = f >= WET; cnt['hit_' + tag] += int((fw & wet[te]).sum()); cnt['rain_' + tag] += int(fw.sum()); cnt['fa_' + tag] += int((fw & ~wet[te]).sum())
    fa = lambda t: cnt['fa_' + t] / max(1, cnt['rain_' + t])
    ok_mse = bool(loo) and sum(a for a, _ in loo) < sum(b for _, b in loo)
    ok_hit = cnt['hit_b'] >= cnt['hit_e']; ok_fa = fa('b') <= fa('e')
    keep = ok_mse and ok_hit and ok_fa
    msg = (f'; out-of-week MSE blend {np.mean([a for a, _ in loo]):.3f} vs ECMWF {np.mean([b for _, b in loo]):.3f}'
           f', rain hours caught {cnt["hit_b"]} vs {cnt["hit_e"]}, false alarms {fa("b"):.0%} vs {fa("e"):.0%}') if loo else '; no week to leave out'
    why = ', '.join(t for t, ok in (('MSE', ok_mse), ('fewer rain hours caught', ok_hit), ('more false alarms', ok_fa)) if not ok)
    print(f'lead {L:2d} h: n {len(R)}, wet {sum(r[4] for r in R)}, weights ' + ', '.join(f'{m} {v:.2f}' for m, v in zip(MEMBERS, w)) + msg + ('' if keep else f' -> NOT kept ({why}; weights 0)'))
    for m, v in zip(MEMBERS, w): out[m].append([L, round(float(v), 2) if keep else 0])
print(f'\nPaste into CFG.{"rainBlendAifs" if A.base == "aifs" else "rainBlend"} in scripts/update.mjs:')
kept = [any(out[m][i][1] for m in MEMBERS) for i in range(len(BINS))]
stop = [L + 1 for i, L in enumerate(BINS[:-1]) if kept[i] and not kept[i + 1] and BINS[i + 1] > L + 1]   # see the top
for m in MEMBERS: out[m] = sorted(out[m] + [[L, 0] for L in stop])
nc = [p for p in out['nowcast'] if p[0] <= 4]
print(f'  {"rainBlendAifs" if A.base == "aifs" else "rainBlend"}: {{ ' + ', '.join(f'{m}: {out[m]}' for m in ['shift', 'amount', 'persist']) + f', nowcast: {nc} }},')
