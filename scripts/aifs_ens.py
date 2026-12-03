#!/usr/bin/env python3
"""ECMWF AIFS ENS (the machine-learning ensemble, Set X of ECMWF open data) over the map box, TEST (owner, 3 Dec 2026).

Developer page only: the weather layers of AIFS ENS are drawn beside the current ones (ECMWF IFS, scripts/met.mjs and
scripts/ecmwf_pr.py) and go through the same downscaling, corrections and rain blend (with AIFS's own fits), and scripts/update.mjs logs both at the Air4Thai stations (aifscmp-*.csv) so the two
can be compared on the measurements (scripts/aifs_score.mjs). Nothing of the IFS forecast system uses it.

AIFS ENS runs 4 times a day, 51 members (control + 50), 6-hourly steps to 360 h, on a 0.25° grid (interpolated from its N320 grid).
ECMWF open data has no ensemble mean or spread for most fields, so every member is read: for the 00 UTC run only, steps 0–120 h,
the fields 2t, 2d, 10u, 10v and tp of the control (cf) and perturbed (pf) files, as byte ranges from the .index files (about 2.6 GB per
run, adjacent messages fetched in one request), cropped to 92–110 E × 5–25 N and reduced to:
  t2    ensemble mean 2-m temperature (°C)            t2sd  its spread (standard deviation over the members, °C)
  u10, v10  ensemble mean 10-m wind (m/s)             ws10  ensemble mean of the members' 10-m wind speed (m/s)
  pr    ensemble mean rain rate over the 6 h ending at the step (mm/h)
  p1    share of members with at least 1 mm in those 6 h (%)
  p3    share of members with at least 3 mm in those 6 h (%; the wet-block threshold of scripts/aifs_score.mjs)
  rh    ensemble mean 2-m relative humidity (%, each member's from 2t and 2d, Magnus over water; null where 2d is missing)
and the model orography (oro, m; z of the control at step 0 / g) when the files have it, for the terrain step of the downscaling.
Written as data/history/<YYYY-MM>/aifsens-<YYYYMMDD>00.json (the history branch keeps 35 days) and copied to AIFS_OUT (default
data/aifs-ens.json; not a run older than MAX_AGE_H). The workflow runs this after the forecast step with AIFS_OUT elsewhere: update.mjs
writes data/aifs-ens.json from the run it used, so the page file and latest.json always describe the same run:
  { run, source, lon0, lat0, step, nx, ny, members, times: [valid ms], enc: 'deflate-int16', scale: {...}, oro: b64|null,
    fields: { t2: [b64 per step], ... } }   rows south to north; pr and p1 are null at step 0; -32768 = missing
Never fails the job.
Run: python3 scripts/aifs_ens.py
"""
import base64, datetime as dt, json, os, shutil, sys, time, zlib
from concurrent.futures import ProcessPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ecmwf_pr as E   # noqa: E402  (mirrors, byte-range GET, crop to the box, pygrib set-up)

STEPS = list(range(0, 121, 6))
PARAMS = ['2t', '10u', '10v', 'tp', '2d']
SCALE = {'t2': 10, 't2sd': 10, 'u10': 10, 'v10': 10, 'ws10': 10, 'pr': 100, 'p1': 1, 'p3': 1, 'rh': 10}
MAX_AGE_H = 36
HIST = os.environ.get('AIFS_HIST') or E.HIST
OUT = os.environ.get('AIFS_OUT') or os.path.join(E.ROOT, 'data', 'aifs-ens.json')
MIRRORS = E.MIRRORS + ['https://data.ecmwf.int/forecasts']


def warn(msg):
    print(f'AIFS ENS: {msg}')
    if os.environ.get('GITHUB_ACTIONS'):
        print(f'::warning title=AIFS ENS::{msg}')


def path(day, step, kind):
    return f'{day}/00z/aifs-ens/0p25/enfo/{day}000000-{step}h-enfo-{kind}'


def get(p, rng=None):
    E.MIRRORS[:] = MIRRORS   # data.ecmwf.int as the last mirror
    return E.get(p, rng)


def index(day, step, kind):
    """[(param, member, offset, length)] of the surface fields we need"""
    out = []
    for line in get(path(day, step, kind) + '.index').decode().splitlines():
        try:
            j = json.loads(line)
        except ValueError:
            continue
        if j.get('levtype') == 'sfc' and (j.get('param') in PARAMS or (step == 0 and kind == 'cf' and j.get('param') == 'z')):
            out.append((j['param'], int(j.get('number', 0)), int(j['_offset']), int(j['_length'])))
    return out


def ranges(msgs, gap=0):
    """adjacent messages merged into one request: [(offset, length, [msgs])]"""
    out = []
    for m in sorted(msgs, key=lambda m: m[2]):
        if out and m[2] <= out[-1][0] + out[-1][1] + gap:
            o, l, ms = out[-1]
            out[-1] = (o, max(l, m[2] + m[3] - o), ms + [m])
        else:
            out.append((m[2], m[3], [m]))
    return out


def read_step(args):
    """all members of one step -> {param: {member: field}} (numpy arrays of the box)"""
    day, step = args
    import pygrib
    got = {}
    for kind in ('cf', 'pf'):
        for off, ln, ms in ranges(index(day, step, kind)):
            blob = get(path(day, step, kind) + '.grib2', (off, ln))
            for p, num, o, l in ms:
                got.setdefault(p, {})[num] = E.crop(pygrib.fromstring(blob[o - off:o - off + l]))
    return step, got


def pack(a, sc):
    import numpy as np
    q = np.where(np.isfinite(a), np.round(a * sc), -32768).clip(-32768, 32767).astype('<i2')
    return base64.b64encode(zlib.compress(q.tobytes(), 9)).decode()


def extract(day):
    import numpy as np
    base = dt.datetime.strptime(day, '%Y%m%d').replace(tzinfo=dt.timezone.utc)
    with ProcessPoolExecutor(max_workers=int(os.environ.get('AIFS_WORKERS', '8'))) as ex:
        steps = dict(ex.map(read_step, [(day, s) for s in STEPS]))
    F = {k: [] for k in SCALE}
    prev_tp, oro, members = {}, None, 0
    for s in STEPS:
        g = steps[s]
        if s == 0 and 'z' in g:
            z0 = g['z'].get(0); oro = z0 / 9.80665 if z0 is not None else None
        mem = sorted(set(g.get('2t', {})) & set(g.get('10u', {})) & set(g.get('10v', {})))
        if len(mem) < 20:
            raise RuntimeError(f'step {s}: only {len(mem)} complete members')
        members = max(members, len(mem))
        T = np.stack([g['2t'][m] for m in mem]) - 273.15
        U = np.stack([g['10u'][m] for m in mem]); V = np.stack([g['10v'][m] for m in mem])
        F['t2'].append(pack(T.mean(0), SCALE['t2'])); F['t2sd'].append(pack(T.std(0, ddof=1), SCALE['t2sd']))
        F['u10'].append(pack(U.mean(0), SCALE['u10'])); F['v10'].append(pack(V.mean(0), SCALE['v10']))
        F['ws10'].append(pack(np.hypot(U, V).mean(0), SCALE['ws10']))
        md = [m for m in mem if m in g.get('2d', {})]
        if len(md) >= 20:   # relative humidity of each member (Magnus, over water), then the mean
            es = lambda c: np.exp(17.62 * c / (243.12 + c))
            Td = np.stack([g['2d'][m] for m in md]) - 273.15; Tm = np.stack([g['2t'][m] for m in md]) - 273.15
            F['rh'].append(pack(np.clip(100 * es(Td) / es(Tm), 1, 100).mean(0), SCALE['rh']))
        else:
            F['rh'].append(None)
        tp = g.get('tp', {})
        if s == 0:
            F['pr'].append(None); F['p1'].append(None); F['p3'].append(None)
        else:   # tp is accumulated from the run start (kg m-2 = mm): the 6 h ending at s are tp(s) - tp(s - 6), tp(0) = 0
            both = [m for m in sorted(tp) if s == STEPS[1] or m in prev_tp]
            if len(both) < 20:
                raise RuntimeError(f'step {s}: rain of only {len(both)} members')
            D = np.stack([np.clip(tp[m] - (prev_tp[m] if s != STEPS[1] else 0), 0, None) for m in both])
            F['pr'].append(pack(D.mean(0) / 6, SCALE['pr'])); F['p1'].append(pack((D >= 1).mean(0) * 100, SCALE['p1'])); F['p3'].append(pack((D >= 3).mean(0) * 100, SCALE['p3']))
        prev_tp = tp
    ny, nx = steps[0]['2t'][0].shape
    return {'run': int(base.timestamp() * 1000), 'model': 'aifs-ens',
            'source': 'ECMWF AIFS ENS (Set X), ECMWF open data, CC BY 4.0: 2t, 2d, 10u, 10v, tp of all members at 0.25°, 00 UTC run, 6-hourly steps to 120 h',
            'lon0': E.BOX[0], 'lat0': E.BOX[1], 'step': 0.25, 'nx': int(nx), 'ny': int(ny), 'members': members,
            'times': [int((base + dt.timedelta(hours=s)).timestamp() * 1000) for s in STEPS], 'prBlockH': 6,
            'enc': 'deflate-int16', 'scale': SCALE, 'oro': pack(oro, 1) if oro is not None else None, 'fields': F}


def hist_file(day):
    return os.path.join(HIST, f'{day[:4]}-{day[4:6]}', f'aifsens-{day}00.json')


def main():
    if err := E.need_pygrib():
        return warn(f'pygrib not available ({err})')
    now = dt.datetime.now(dt.timezone.utc)
    for k in range(3):
        day = (now - dt.timedelta(days=k)).strftime('%Y%m%d')
        if os.path.exists(hist_file(day)):
            print(f'AIFS ENS: run {day} 00 UTC already extracted'); break
        try:
            get(path(day, STEPS[-1], 'pf') + '.index')
        except Exception:   # noqa: BLE001
            continue   # not complete yet (or not published): the previous day's run
        t0 = time.time()
        try:
            doc = extract(day)
        except Exception as e:   # noqa: BLE001
            warn(f'run {day} 00 UTC not extracted: {e}'); break
        f = hist_file(day); os.makedirs(os.path.dirname(f), exist_ok=True)
        with open(f + '.tmp', 'w') as fh:
            json.dump(doc, fh, separators=(',', ':'))
        os.replace(f + '.tmp', f)
        print(f'AIFS ENS: run {day} 00 UTC: {len(STEPS)} steps, {doc["members"]} members, {doc["nx"]}x{doc["ny"]}, orography '
              f'{"yes" if doc["oro"] else "no"}, {os.path.getsize(f) / 1e6:.1f} MB, {time.time() - t0:.0f} s')
        break
    # the page file: the newest extracted run, unless it is too old
    best = None
    for dp, _, fs in os.walk(HIST):
        for fn in fs:
            if fn.startswith('aifsens-') and fn.endswith('.json') and (best is None or fn > os.path.basename(best)):
                best = os.path.join(dp, fn)
    if best:
        run = dt.datetime.strptime(os.path.basename(best)[8:18], '%Y%m%d%H').replace(tzinfo=dt.timezone.utc)
        if (now - run).total_seconds() / 3600 <= MAX_AGE_H:
            shutil.copyfile(best, OUT)
        elif os.path.exists(OUT):
            os.remove(OUT)


if __name__ == '__main__':
    try:
        main()
    except Exception as e:   # noqa: BLE001
        warn(f'failed: {e}')
