// PM2.5 alerts on the phone (owner, 3 Dec 2026; index.html "PM2.5 alerts", scripts/push.mjs sends them).
//   GET  /api/push?key=1                                    → {"key": the site's VAPID public key (base64url)}, from KV push:vapid_pub
//   POST {"sub": PushSubscription.toJSON(), "lat", "lon", "lang"}  → stored (or updated) in D1 table push_sub
//   POST {"del": 1, "endpoint": ...}                         → removed
// Stored: the push endpoint and its two public keys (made by the browser for this site only), the location rounded to a 0.05° cell
// (about 5 km; the page rounds it too; never the exact position), the language, the time, and whether an alert is out. Nothing else.
// Refused: other sites, endpoints that are not a browser push service, places outside the map, more than 30 requests a sender a day.
// The daily count is kept in KV under a SHA-256 of IP + date for one day; the IP itself is never stored.
import { cors } from '../_common.js';
const CELL = 0.05, BOX = [92, 5.5, 110, 24.5], PER_DAY = 30;
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const B64U = /^[A-Za-z0-9_-]+$/;
const reply = (c, body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { ...c.headers, 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', 'Cache-Control': 'no-store' } });
let ready = null;
const table = env => ready || (ready = env.DB.prepare('CREATE TABLE IF NOT EXISTS push_sub (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, ' +
  'lat REAL NOT NULL, lon REAL NOT NULL, lang TEXT NOT NULL, t TEXT NOT NULL, alerted INTEGER NOT NULL DEFAULT 0, t_alert TEXT, t_now TEXT)').run().catch(e => { ready = null; throw e; }));
export async function onRequestOptions({ request, env }) { return new Response(null, { status: 204, headers: cors(request, env).headers }); }
export async function onRequestGet({ request, env }) {
  const c = cors(request, env), k = await env.KV.get('push:vapid_pub');
  return k ? reply(c, { key: k }) : reply(c, 'not ready', 503);
}
export async function onRequestPost({ request, env }) {
  const c = cors(request, env); if (!c.ok || !request.headers.get('Origin')) return new Response('origin not allowed', { status: 403 });
  let b; try { b = JSON.parse(await request.text()); } catch (e) { return reply(c, 'bad json', 400); }
  const ep = String(b.del ? b.endpoint : b.sub?.endpoint || '');
  let host = ''; try { const u = new URL(ep); if (u.protocol === 'https:') host = u.hostname; } catch (e) { /* not a URL */ }
  if (ep.length > 1000 || !PUSH_HOSTS.test(host)) return reply(c, 'not a push service', 400);
  const day = new Date().toISOString().slice(0, 10), ip = request.headers.get('CF-Connecting-IP') || '';
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + '|' + day + '|push')))].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
  const n = +((await env.KV.get('rl:' + h)) || 0); if (n >= PER_DAY) return reply(c, 'limit', 429);
  await env.KV.put('rl:' + h, String(n + 1), { expirationTtl: 86400 });
  await table(env);
  if (b.del) { await env.DB.prepare('DELETE FROM push_sub WHERE endpoint = ?1').bind(ep).run(); return reply(c, 'ok'); }
  const p256dh = String(b.sub?.keys?.p256dh || ''), auth = String(b.sub?.keys?.auth || '');
  if (!B64U.test(p256dh) || p256dh.length < 86 || p256dh.length > 88 || !B64U.test(auth) || auth.length < 21 || auth.length > 24) return reply(c, 'bad keys', 400);
  const lat = +(Math.round(+b.lat / CELL) * CELL).toFixed(2), lon = +(Math.round(+b.lon / CELL) * CELL).toFixed(2);
  if (!(lon >= BOX[0] && lon <= BOX[2] && lat >= BOX[1] && lat <= BOX[3])) return reply(c, 'outside the map', 400);
  // a new cell starts afresh (an alert out for the old cell says nothing about the new one)
  await env.DB.prepare('INSERT INTO push_sub (endpoint, p256dh, auth, lat, lon, lang, t) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ' +
    'ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang, t = excluded.t, ' +
    'alerted = CASE WHEN push_sub.lat = excluded.lat AND push_sub.lon = excluded.lon THEN push_sub.alerted ELSE 0 END, lat = excluded.lat, lon = excluded.lon')
    .bind(ep, p256dh, auth, lat, lon, b.lang === 'en' ? 'en' : 'th', new Date().toISOString()).run();
  return reply(c, 'ok');
}
