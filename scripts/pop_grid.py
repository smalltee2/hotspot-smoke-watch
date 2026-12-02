"""Population grid for the 3-D view (owner, 2 Dec 2026): where people live under the haze.

WorldPop 2020 population counts at 30 arc-seconds (about 1 km; "ppp_2020_1km_Aggregated", CC BY 4.0, www.worldpop.org) for the
countries in the map box, summed into 0.025° cells (3 × 3 pixels; the PM2.5 map's grid). Written to data/static/pop.json:
  {lon0, lat0, step, nx, ny, scale, data}  data = base64 of little-endian uint16, row-major from the south-west corner (as the
  other static grids), each value = persons in the cell / scale, rounded (cells above 65535 × scale are capped).
Run by .github/workflows/population-grid.yml (the session that builds the page cannot reach WorldPop; GitHub's runners can).
usage: python3 scripts/pop_grid.py [out.json]
"""
import base64, io, json, sys, urllib.request
import numpy as np
import rasterio
from rasterio.windows import from_bounds

BOX = (92.0, 5.5, 110.0, 24.5)          # lon0, lat0, lon1, lat1 (CFG.bbox of the pipeline)
STEP, SUB, SCALE = 0.025, 3, 4           # 0.025° cells = 3 × 3 pixels of 30"; values stored as persons / 4 (up to 262,140 a cell)
ISO = ['THA', 'LAO', 'KHM', 'VNM', 'MMR', 'MYS', 'CHN', 'BGD', 'IND']   # every country that reaches into the box
URL = 'https://data.worldpop.org/GIS/Population/Global_2000_2020_1km/2020/{iso}/{low}_ppp_2020_1km_Aggregated.tif'

nx = round((BOX[2] - BOX[0]) / STEP) + 1
ny = round((BOX[3] - BOX[1]) / STEP) + 1
grid = np.zeros((ny, nx), dtype=np.float64)   # row 0 = southernmost (lat0)
px = STEP / SUB

for iso in ISO:
    url = URL.format(iso=iso, low=iso.lower())
    try:
        with urllib.request.urlopen(url, timeout=600) as r:
            raw = r.read()
    except Exception as e:
        print(f'{iso}: download failed ({e}); skipped'); continue
    with rasterio.MemoryFile(io.BytesIO(raw)) as mf, mf.open() as ds:
        t = ds.transform
        if abs(t.a - px) > 1e-9 or abs(-t.e - px) > 1e-9:
            print(f'{iso}: pixel {t.a} x {t.e}, expected {px}; skipped'); continue
        # the part of the raster inside the box, on the 30" lattice of the cells (cell centre lon0 + i·STEP spans ±STEP/2)
        w0, s0, e0, n0 = BOX[0] - STEP / 2, BOX[1] - STEP / 2, BOX[2] + STEP / 2, BOX[3] + STEP / 2
        win = from_bounds(max(w0, ds.bounds.left), max(s0, ds.bounds.bottom), min(e0, ds.bounds.right), min(n0, ds.bounds.top), t)
        win = win.round_offsets().round_lengths()
        if win.width <= 0 or win.height <= 0:
            print(f'{iso}: outside the box'); continue
        a = ds.read(1, window=win).astype(np.float64)
        nd = ds.nodata
        if nd is not None: a[a == nd] = 0
        a[~np.isfinite(a)] = 0; a[a < 0] = 0
        wt = ds.window_transform(win)
        lon_l, lat_t = wt.c, wt.f
        # each pixel's centre → its cell
        cols = lon_l + (np.arange(a.shape[1]) + 0.5) * px
        rows = lat_t - (np.arange(a.shape[0]) + 0.5) * px
        ci = np.floor((cols - w0) / STEP).astype(int)
        rj = np.floor((rows - s0) / STEP).astype(int)
        okc = (ci >= 0) & (ci < nx); okr = (rj >= 0) & (rj < ny)
        sub = a[np.ix_(okr, okc)]
        np.add.at(grid, (rj[okr][:, None].repeat(okc.sum(), 1), ci[okc][None, :].repeat(okr.sum(), 0)), sub)
        print(f'{iso}: {a.sum():,.0f} persons read, {sub.sum():,.0f} inside the box')

tot = grid.sum()
q = np.minimum(np.round(grid / SCALE), 65535).astype('<u2')
out = {'lon0': BOX[0], 'lat0': BOX[1], 'step': STEP, 'nx': nx, 'ny': ny, 'scale': SCALE, 'unit': 'persons per cell',
       'source': 'WorldPop 2020, ppp_2020_1km_Aggregated (www.worldpop.org, CC BY 4.0), summed to 0.025°',
       'total': int(tot), 'data': base64.b64encode(q.tobytes()).decode()}
path = sys.argv[1] if len(sys.argv) > 1 else 'data/static/pop.json'
with open(path, 'w') as f: json.dump(out, f, separators=(',', ':'))
print(f'{path}: {nx} x {ny} cells, {tot:,.0f} persons, {int((q > 0).sum()):,} cells with people, {len(out["data"]) / 1e6:.2f} MB')
