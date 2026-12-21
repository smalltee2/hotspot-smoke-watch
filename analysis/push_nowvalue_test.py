#!/usr/bin/env python3
# Backtest behind the push alerts' "this hour" (owner, 6 Dec 2026). Run: python3 analysis/push_nowvalue_test.py <history dir with stations.json and YYYY-MM/a4t-*.csv>
# "now" value for push alerts: raw newest Air4Thai 1-h value vs the page's 12-h NowCast (index.html nowcast()), as a
# predictor of the PM2.5 at the alert's place at the current hour T, when the newest published hour ends at T-lag.
# (a) self: truth = the same station at T (a cell close to the station); (b) neighbour: truth = another station within 20 km at T.
# Spikes: the pipeline's dropped values are not available here, so values > 500 or < 0 are discarded. Paired day-block bootstrap.
import glob, csv, json, math, os, random, sys
from collections import defaultdict
H = sys.argv[1]
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import skiplist
st = json.load(open(H + '/stations.json')); st = st.get('stations', st)
pos = {k: (v['lat'], v['lon']) for k, v in st.items() if k.startswith('a4t:')}
obs = defaultdict(dict)
for f in sorted(glob.glob(H + '/20*/a4t-*.csv')):
    for r in csv.DictReader(open(f)):
        try: v = float(r['pm25'])
        except: continue
        if 0 <= v <= 500:
            t = r['hour_end_utc'][:13]
            if not skiplist.skipped(r['station_id'], t): obs[r['station_id']][t] = v   # sensors judged faulty (scripts/skiplist.json, owner 21 Dec 2026)
import datetime as dt
def T(s): return dt.datetime.strptime(s, '%Y-%m-%dT%H')
def S(t): return t.strftime('%Y-%m-%dT%H')
def km(a, b):
    la1, lo1 = map(math.radians, a); la2, lo2 = map(math.radians, b)
    return 6371 * 2 * math.asin(math.sqrt(math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2))
def nowcast(vals):
    c = vals[:12]
    if len([v for v in c[:3] if v is not None]) < 2: return None
    ok = [v for v in c if v is not None]; mx = max(ok)
    w = max(min(ok) / mx if mx > 0 else 1, 0.5); s = n = 0
    for k, v in enumerate(c):
        if v is not None: s += w ** k * v; n += w ** k
    return s / n
ids = [i for i in obs if i in pos]
nb = {a: [b for b in ids if b != a and km(pos[a], pos[b]) <= 20] for a in ids}
def pairs(lag, mode):
    out = []   # (day, raw, nc, truth)
    for a in ids:
        srcs = [a] if mode == 'self' else nb[a]
        for tS, y in obs[a].items():
            t = T(tS)
            for b in srcs:
                O = obs[b]; t0 = t - dt.timedelta(hours=lag)
                raw = O.get(S(t0))
                if raw is None: continue
                nc = nowcast([O.get(S(t0 - dt.timedelta(hours=k))) for k in range(12)])
                if nc is None: continue
                out.append((tS[:10], raw, nc, y))
    return out
def score(P, i):
    se = hit = fc = 0
    for p in P:
        x, y = p[i], p[3]; se += (x - y) ** 2
        if x > 37.5: fc += 1; hit += y > 37.5
    return math.sqrt(se / len(P)), hit, (fc - hit) / max(1, fc)
random.seed(1)
for mode in ('self', 'neighbour'):
    for lag in (1, 2, 3):
        P = pairs(lag, mode); high = sum(p[3] > 37.5 for p in P)
        r, n = score(P, 1), score(P, 2)
        byday = defaultdict(list)
        for p in P: byday[p[0]].append(p)
        days = list(byday); d = []
        for _ in range(1000):
            B = [p for dd in random.choices(days, k=len(days)) for p in byday[dd]]
            a, b = score(B, 1), score(B, 2); d.append((a[0] - b[0], a[1] - b[1], a[2] - b[2]))
        ci = lambda k: sorted(x[k] for x in d)[25], lambda k: sorted(x[k] for x in d)[974]
        lo, hi = ci
        print(f"{mode:9s} lag {lag} h: n={len(P)} high={high} | raw RMSE {r[0]:.2f} caught {r[1]} FA {r[2]:.1%} | NowCast RMSE {n[0]:.2f} caught {n[1]} FA {n[2]:.1%}"
              f" | raw-NC 95% CI: RMSE [{lo(0):+.2f},{hi(0):+.2f}] caught [{lo(1):+d},{hi(1):+d}] FA [{lo(2):+.1%},{hi(2):+.1%}]")
