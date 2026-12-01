"""Emission grid for SEA-HAF (test input, owner 1 Dec 2026): EDGAR annual TOTAL emissions of PM2.5, NOx, SO2, NH3 and CO at 0.1°,
cut to the map box (CFG.bbox of scripts/update.mjs) and written as data/static/emis.json: ln(1 + t/yr per 0.1° cell) on the cell
grid, rounded to 0.01. Used first only offline, to test whether emissions explain the error left by the map correction at the
monitors (Aurora, Bodnar et al. Nature 641, 2025, gives its air-pollution model static emission fields for the same reason).
Data: EDGAR (European Commission, JRC), licence CC BY 4.0; cite the EDGAR air-pollutant dataset version printed in the file.
Run in GitHub Actions (.github/workflows/emission-grid.yml): python3 scripts/emis_grid.py <root URL of the EDGAR datasets>
"""
import io, json, re, sys, urllib.request, zipfile
import numpy as np
from netCDF4 import Dataset

ROOT = sys.argv[1].rstrip('/') + '/'
BOX = [92.0, 5.5, 110.0, 24.5]
SUBS = ['PM2.5', 'NOx', 'SO2', 'NH3', 'CO']

def get(url):
    with urllib.request.urlopen(url, timeout=300) as r: return r.read()
def links(url): return re.findall(r'href="([^"?/][^"]*)"', get(url).decode('utf-8', 'replace'))

# newest air-pollutant dataset folder (vNN_FTYYYY_AP...)
ds = sorted([l.rstrip('/') for l in links(ROOT) if re.match(r'v\d+_FT\d{4}_AP', l)], key=lambda s: (re.search(r'FT(\d{4})', s).group(1), s))
if not ds: sys.exit('no AP dataset folder found under ' + ROOT)
D = ds[-1]; print('dataset', D)
out = {'source': f'EDGAR {D} (European Commission, JRC), annual totals, CC BY 4.0', 'box': BOX, 'step': 0.1, 'unit': 'ln(1 + t/yr per 0.1° cell)', 'fields': {}}
for s in SUBS:
    base = f'{ROOT}{D}/{s}/TOTALS/'
    try: sub = links(base)
    except Exception as e: print('skip', s, e); continue
    fold = [l for l in sub if 'emi_nc' in l] or [l for l in sub if 'nc' in l]
    if not fold: print('skip', s, 'no nc folder in', sub); continue
    url = base + fold[0]
    if not url.endswith('.zip'):
        zs = sorted([l for l in links(url) if l.endswith('.zip')]); url = url.rstrip('/') + '/' + zs[-1]   # the newest year
    print(s, url)
    z = zipfile.ZipFile(io.BytesIO(get(url))); ncs = [n for n in z.namelist() if n.endswith('.nc')]
    yr = lambda n: max([int(y) for y in re.findall(r'_(19\d\d|20\d\d)_', n.split('/')[-1])] or [0])   # the year field, not the FTyyyy release tag
    nc = max(ncs, key=yr); print('  files in zip', len(ncs), 'newest', nc)   # the zip holds one file per year: use the newest
    d = Dataset('mem', memory=z.read(nc)); var = [v for v in d.variables if d.variables[v].ndim == 2][0]
    lat = d.variables['lat'][:]; lon = d.variables['lon'][:]; f = np.array(d.variables[var][:], dtype=float)
    unit = getattr(d.variables[var], 'units', '?'); print('  var', var, unit, f.shape)
    lon = np.where(lon > 180, lon - 360, lon)
    iy = np.where((lat >= BOX[1]) & (lat < BOX[3]))[0]; ix = np.where((lon >= BOX[0]) & (lon < BOX[2]))[0]
    g = f[np.ix_(iy, ix)]
    if 'kg m-2 s-1' in unit or 'kg/m2/s' in unit:   # flux -> t/yr per cell
        R = 6371e3; dl = np.deg2rad(0.1); area = (R * dl) ** 2 * np.cos(np.deg2rad(lat[iy]))[:, None]
        g = g * area * 3.1536e7 / 1e3
    order = np.argsort(lat[iy]); g = g[order]
    out['fields'][s] = np.round(np.log1p(np.nan_to_num(np.maximum(g, 0))), 2).tolist()
    out.setdefault('lat0', float(np.sort(lat[iy])[0])); out.setdefault('lon0', float(lon[ix][0]))
    out.setdefault('ny', int(len(iy))); out.setdefault('nx', int(len(ix)))
    out.setdefault('files', {})[s] = nc.split('/')[-1]; out.setdefault('units_in', {})[s] = unit
json.dump(out, open('data/static/emis.json', 'w'), separators=(',', ':'))
print('wrote data/static/emis.json with', list(out['fields']))
