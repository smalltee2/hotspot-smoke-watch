"""The skip list for the analysis scripts (owner, 21 Dec 2026): the station-hours of sensors judged faulty, read from
scripts/skiplist.json, the same list scripts/skiplist.mjs applies to every gate, fit and score of the pipeline.
skipped(station_id, 'YYYY-MM-DDTHH')  ->  True when that hour (UTC, hour-ending stamp) of that station is left out.
Only the list of sensors left out by hand; the QC-log part of skiplist.mjs (single hours of the neighbour-spike and stuck
checks) is applied by the pipeline's own scripts."""
import json, os

_DOC = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'scripts', 'skiplist.json'), encoding='utf8'))
_k13 = lambda s: None if s is None else str(s)[:13]
SKIP = {i: [(_k13(p.get('from')) or '', _k13(p.get('to')) or '9999') for p in ps] for i, ps in _DOC['stations'].items()}

def skipped(station_id, hour):
    """hour: 'YYYY-MM-DDTHH' (longer stamps are cut to the hour)"""
    ps = SKIP.get(str(station_id))
    if not ps: return False
    h = str(hour)[:13]
    return any(a <= h < b for a, b in ps)

def drop(df, id_col, hour_col):
    """a pandas frame without the skipped rows; hour_col holds 'YYYY-MM-DDTHH…' strings or timestamps"""
    if not len(df): return df
    sub = df[id_col].astype(str).isin(SKIP)
    if not sub.any(): return df
    hrs = df.loc[sub, hour_col]
    hrs = hrs.dt.strftime('%Y-%m-%dT%H') if hasattr(hrs, 'dt') and not hrs.dtype == object else hrs.astype(str).str[:13]
    bad = [i for i, s, h in zip(hrs.index, df.loc[sub, id_col].astype(str), hrs) if skipped(s, h)]
    return df.drop(index=bad)
