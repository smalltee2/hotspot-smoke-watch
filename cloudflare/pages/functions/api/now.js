// GET /api/now?lat=..&lon=.. → the PM2.5 of the Home view at that place, for the phone home-screen widget (owner, 12 Dec 2026;
// assets/sea-haf-widget.js). The values are the page's own (scripts/widget.mjs reads them from the page in headless Chrome once an
// hour and writes data/widget/<tile>.json); this Function only picks the 0.025° cell. Thailand only (cells inside a Thai district).
// The position is used for the lookup and not stored or logged. Public, no key; cached 5 minutes per cell.
import { cellOf, tileOf, tileName, pick } from '../_widget.js';
const reply = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body),
  { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache, 'Access-Control-Allow-Origin': '*' } });

export async function onRequestGet({ request, env }) {
  const u = new URL(request.url), lat = Number(u.searchParams.get('lat')), lon = Number(u.searchParams.get('lon'));
  if (!u.searchParams.has('lat') || !u.searchParams.has('lon') || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
    return reply({ error: 'lat and lon (degrees) are needed' }, 400);
  const [ti, tj] = tileOf(...cellOf(lat, lon));
  let tile = null;
  try { const r = await env.ASSETS.fetch(new URL(`/data/widget/${tileName(ti, tj)}`, u.origin)); if (r.ok) tile = await r.json(); } catch (e) { tile = null; }
  const a = pick(tile, lat, lon);
  if (!a) {   // outside the cover (404), or this hour's files are missing (503: the widget keeps its last answer)
    let have = false; try { const r = await env.ASSETS.fetch(new URL('/data/widget/index.json', u.origin)); have = r.ok && Array.isArray((await r.json()).tiles); } catch (e) { have = false; }   // a missing file can come back as the page (Pages' fallback): only real JSON counts
    return have ? reply({ error: 'no value here (the widget covers Thailand)' }, 404, 'public, max-age=300') : reply({ error: 'the widget data are not available now' }, 503);
  }
  return reply({ ...a, url: `${u.origin}/` }, 200, 'public, max-age=300');
}
