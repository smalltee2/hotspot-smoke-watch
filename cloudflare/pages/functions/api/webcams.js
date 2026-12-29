// GET /api/webcams?lat=..&lon=..[&r=30]  → the up to 3 nearest active public webcams within r km (5–50, default 30)
// GET /api/webcams?bbox=w,s,e,n          → up to 50 active webcams of a map view, for the pins (owner, 29 Dec 2026)
// → { enabled, fetchedAt, webcams: [{ id, title, lat, lon, distKm, updatedAt, previewUrl, detailUrl, playerUrl, provider }] }
// Source: Windy Webcams API v3 (free tier). The key is the Pages secret WINDY_WEBCAMS_KEY and never leaves this Function; without it
// the answer is { enabled: false, webcams: [] } and the page shows nothing of webcams. Pictures are never downloaded or kept here: the
// answer holds Windy's own links, whose tokens expire 10 minutes after the request on the free tier. So an answer is kept 8 minutes
// (Cache API), and fetchedAt says when Windy gave the links: the page counts its own 8 minutes from there, not from its request.
// Only places inside the SEA-HAF map are answered, on a 0.05° / 0.5° raster, so the function is no open door to the key's quota.
// Cameras of agencies or universities can be added later as more items of the same shape (provider other than "windy").
import { cors } from '../_common.js';
export const DOMAIN = [90, 4, 112, 26], TTL = 480, FAIL_TTL = 60;   // w, s, e, n; seconds
const API = 'https://api.windy.com/webcams/api/v3/webcams', INCLUDE = 'images,location,urls,player';
const num = v => v == null || String(v).trim() === '' ? NaN : Number(v);
const snap = (x, step, f) => +(f(+(x / step).toFixed(6)) * step).toFixed(2);

/** the request as { key, search } or { error }; key = the rounded question the cache is kept under, search = Windy's query */
export function parseQuery(p) {
  const [W, S, E, N] = DOMAIN;
  if (p.has('bbox')) {
    const b = p.get('bbox').split(',').map(num), [w, s, e, n] = b;
    if (b.length !== 4 || !b.every(Number.isFinite)) return { error: 'bbox needs four numbers: west,south,east,north' };
    if (w >= e || s >= n) return { error: 'bbox: west must be below east and south below north' };
    if (w < W || s < S || e > E || n > N) return { error: `bbox must lie inside ${DOMAIN.join(',')}` };
    const o = [snap(w, 0.5, Math.floor), snap(s, 0.5, Math.floor), snap(e, 0.5, Math.ceil), snap(n, 0.5, Math.ceil)];
    // Windy's order is north,east,south,west
    return { mode: 'bbox', key: `bbox=${o.join(',')}`, search: { bbox: [o[3], o[2], o[1], o[0]].join(','), limit: '50' } };
  }
  const lat = num(p.get('lat')), lon = num(p.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { error: 'lat and lon (degrees), or bbox, are needed' };
  if (lat < S || lat > N || lon < W || lon > E) return { error: `the place must lie inside ${DOMAIN.join(',')}` };
  let r = 30; if (p.has('r')) { r = num(p.get('r')); if (!Number.isFinite(r)) return { error: 'r must be a number (km)' }; r = Math.round(Math.min(50, Math.max(5, r))); }
  const la = snap(lat, 0.05, Math.round), lo = snap(lon, 0.05, Math.round);
  return { mode: 'near', lat: la, lon: lo, r, key: `lat=${la}&lon=${lo}&r=${r}`, search: { nearby: `${la},${lo},${r}`, limit: '10' } };
}
export function km(a, b, c, d) { const p = Math.PI / 180, h = Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); }
const https = u => { try { const x = new URL(u); return x.protocol === 'https:' ? x.href : null; } catch (e) { return null; } };

/** Windy's answer in the page's shape; only active webcams with a place and a picture. With q.mode 'near': distKm, nearest first, 3 at most */
export function normalize(js, q) {
  const near = q.mode === 'near', out = [];
  for (const w of Array.isArray(js?.webcams) ? js.webcams : []) {
    const lat = num(w?.location?.latitude), lon = num(w?.location?.longitude), im = w?.images?.current || {}, id = String(w?.webcamId ?? '');
    const previewUrl = https(im.preview) || https(im.thumbnail), day = w?.player?.day, t = Date.parse(w?.lastUpdatedOn);
    if (w?.status !== 'active' || !/^\w+$/.test(id) || !Number.isFinite(lat) || !Number.isFinite(lon) || !previewUrl) continue;
    out.push({ id: `windy:${id}`, title: String(w.title || '').trim() || 'Webcam', lat, lon, distKm: near ? +km(q.lat, q.lon, lat, lon).toFixed(1) : null,
      updatedAt: Number.isFinite(t) ? new Date(t).toISOString() : null, previewUrl, detailUrl: https(w?.urls?.detail) || `https://www.windy.com/webcams/${id}`,
      playerUrl: https(typeof day === 'object' ? day?.embed : day), provider: 'windy' });
  }
  return near ? out.sort((a, b) => a.distKm - b.distKm).slice(0, 3) : out;
}

const reply = (c, body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { ...c.headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });   // the browser keeps it by fetchedAt, not by its own clock

export async function onRequestOptions({ request, env }) { return new Response(null, { status: 204, headers: cors(request, env).headers }); }

export async function onRequestGet(ctx) {
  const { request, env } = ctx, c = cors(request, env); if (!c.ok) return new Response('origin not allowed', { status: 403 });
  if (!env.WINDY_WEBCAMS_KEY) return reply(c, { enabled: false, webcams: [] });
  const url = new URL(request.url), q = parseQuery(url.searchParams); if (q.error) return reply(c, { error: q.error }, 400);
  const cache = globalThis.caches?.default, ck = new Request(`${url.origin}/api/webcams?${q.key}`);
  try { const hit = await cache?.match(ck); if (hit) { const b = await hit.json(); return reply(c, b, b.error ? 502 : 200); } } catch (e) { /* no cache: ask Windy */ }
  let body; const fetchedAt = Date.now();
  try {
    const r = await fetch(`${API}?${new URLSearchParams({ ...q.search, include: INCLUDE })}`, { headers: { 'x-windy-api-key': env.WINDY_WEBCAMS_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    body = { enabled: true, fetchedAt, webcams: normalize(await r.json(), q) };
  } catch (e) { console.log(`webcams: Windy did not answer (${e.name === 'TimeoutError' ? 'timeout' : /^HTTP \d+$/.test(e.message) ? e.message : 'failed'})`); body = { enabled: true, error: 'webcams are not available now', webcams: [] }; }
  if (cache) { const p = cache.put(ck, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${body.error ? FAIL_TTL : TTL}` } })).catch(() => {}); if (ctx.waitUntil) ctx.waitUntil(p); else await p; }
  return reply(c, body, body.error ? 502 : 200);
}
