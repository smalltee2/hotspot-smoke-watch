// PM2.5 alerts on the phone (owner, 3 Dec 2026; index.html "PM2.5 alerts", scripts/push.mjs sends them).
//   GET  /api/push?key=1                                    → {"key": the site's VAPID public key (base64url)}, from KV push:vapid_pub
//   POST {"sub": PushSubscription.toJSON(), "lat", "lon", "lang", "places"?}  → stored (or updated) in D1 table push_sub;
//        places [{name, lat, lon}] (the viewer's saved places, at most 10) replace the subscription's rows in push_place
//   POST {"del": 1, "endpoint": ...}                         → removed
//   POST {"test": 1, "endpoint": ...}                        → a test alert to that subscription (it must be stored already;
//                                                              at most 5 a subscription a day), with Web Crypto (_webpush.js)
// Stored: the push endpoint and its two public keys (made by the browser for this site only), the location rounded to a 0.05° cell
// (about 5 km; the page rounds it too; never the exact position), the language, the time, and whether an alert is out. Nothing else.
// Refused: other sites, endpoints that are not a browser push service, places outside the map, more than 30 requests a sender a day.
// The daily count is kept in KV under a SHA-256 of IP + date for one day; the IP itself is never stored.
import { cors } from '../_common.js';
import { send } from '../_webpush.js';
const CELL = 0.05, BOX = [92, 5.5, 110, 24.5], PER_DAY = 30, MAX_PLACES = 10;
const cellOf = v => +(Math.round(+v / CELL) * CELL).toFixed(2), inBox = (lat, lon) => lon >= BOX[0] && lon <= BOX[2] && lat >= BOX[1] && lat <= BOX[3];
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const B64U = /^[A-Za-z0-9_-]+$/;
const reply = (c, body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { ...c.headers, 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', 'Cache-Control': 'no-store' } });
let ready = null;
const table = env => ready || (ready = env.DB.prepare('CREATE TABLE IF NOT EXISTS push_sub (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, ' +
  'lat REAL NOT NULL, lon REAL NOT NULL, lang TEXT NOT NULL, t TEXT NOT NULL, alerted INTEGER NOT NULL DEFAULT 0, t_alert TEXT, t_now TEXT)').run()
  .then(() => env.DB.prepare('CREATE TABLE IF NOT EXISTS push_place (endpoint TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, name TEXT NOT NULL, ' +
    'alerted INTEGER NOT NULL DEFAULT 0, t_alert TEXT, t_now TEXT, PRIMARY KEY (endpoint, lat, lon))').run()).catch(e => { ready = null; throw e; }));
const drop = (env, ep) => env.DB.batch([env.DB.prepare('DELETE FROM push_sub WHERE endpoint = ?1').bind(ep), env.DB.prepare('DELETE FROM push_place WHERE endpoint = ?1').bind(ep)]);
/** the saved places sent by the page: cells inside the map, one a cell, names cleaned and cut to 40 characters; null when not sent */
export function cleanPlaces(list) {
  if (!Array.isArray(list)) return null;
  const out = new Map();
  for (const p of list.slice(0, 50)) {
    const lat = cellOf(p?.lat), lon = cellOf(p?.lon), name = String(p?.name ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBox(lat, lon) || out.has(lat + ',' + lon)) continue;
    out.set(lat + ',' + lon, { lat, lon, name: name || '★' }); if (out.size >= MAX_PLACES) break;
  }
  return [...out.values()];
}
export async function onRequestOptions({ request, env }) { return new Response(null, { status: 204, headers: cors(request, env).headers }); }
export async function onRequestGet({ request, env }) {
  const c = cors(request, env), k = await env.KV.get('push:vapid_pub');
  return k ? reply(c, { key: k }) : reply(c, 'not ready', 503);
}
export async function onRequestPost({ request, env }) {
  const c = cors(request, env); if (!c.ok || !request.headers.get('Origin')) return new Response('origin not allowed', { status: 403 });
  let b; try { b = JSON.parse(await request.text()); } catch (e) { return reply(c, 'bad json', 400); }
  const ep = String(b.del || b.test ? b.endpoint : b.sub?.endpoint || '');
  let host = ''; try { const u = new URL(ep); if (u.protocol === 'https:') host = u.hostname; } catch (e) { /* not a URL */ }
  if (ep.length > 1000 || !PUSH_HOSTS.test(host)) return reply(c, 'not a push service', 400);
  const day = new Date().toISOString().slice(0, 10), ip = request.headers.get('CF-Connecting-IP') || '';
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + '|' + day + '|push')))].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
  const n = +((await env.KV.get('rl:' + h)) || 0); if (n >= PER_DAY) return reply(c, 'limit', 429);
  await env.KV.put('rl:' + h, String(n + 1), { expirationTtl: 86400 });
  await table(env);
  if (b.del) { await drop(env, ep); return reply(c, 'ok'); }
  if (b.test) {   // only to a subscription that is stored, so this cannot send to anyone else
    const sub = await env.DB.prepare('SELECT endpoint, p256dh, auth, lang FROM push_sub WHERE endpoint = ?1').bind(ep).first();
    if (!sub) return reply(c, 'not subscribed', 404);
    const tk = 'pt:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ep + '|' + day)))].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
    const nt = +((await env.KV.get(tk)) || 0); if (nt >= 5) return reply(c, 'limit', 429);
    await env.KV.put(tk, String(nt + 1), { expirationTtl: 86400 });
    const jwk = JSON.parse((await env.KV.get('push:vapid')) || 'null'); if (!jwk) return reply(c, 'not ready', 503);
    const en = sub.lang === 'en', st = await send(sub, en
      ? { title: 'SEA-HAF: test alert', body: 'Alerts work on this phone. You will get one when PM2.5 where you are is forecast to reach orange (above 37.5 µg/m³), and another when it gets there.', lang: 'en', url: './' }
      : { title: 'SEA-HAF: ทดสอบการแจ้งเตือน', body: 'การแจ้งเตือนใช้ได้แล้วบนมือถือเครื่องนี้ จะแจ้งเมื่อพยากรณ์ฝุ่นที่ตำแหน่งของคุณถึงระดับสีส้ม (เกิน 37.5 µg/m³) และอีกครั้งเมื่อถึงเวลานั้น', lang: 'th', url: './' },
      jwk, 'https://sea-haf.pages.dev');
    if (st === 404 || st === 410) { await drop(env, ep); return reply(c, 'subscription ended', 410); }
    return st >= 200 && st < 300 ? reply(c, 'sent') : reply(c, 'push service HTTP ' + st, 502);
  }
  const p256dh = String(b.sub?.keys?.p256dh || ''), auth = String(b.sub?.keys?.auth || '');
  if (!B64U.test(p256dh) || p256dh.length < 86 || p256dh.length > 88 || !B64U.test(auth) || auth.length < 21 || auth.length > 24) return reply(c, 'bad keys', 400);
  const lat = cellOf(b.lat), lon = cellOf(b.lon);
  if (!inBox(lat, lon)) return reply(c, 'outside the map', 400);
  // a new cell starts afresh (an alert out for the old cell says nothing about the new one)
  await env.DB.prepare('INSERT INTO push_sub (endpoint, p256dh, auth, lat, lon, lang, t) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ' +
    'ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang, t = excluded.t, ' +
    'alerted = CASE WHEN push_sub.lat = excluded.lat AND push_sub.lon = excluded.lon THEN push_sub.alerted ELSE 0 END, lat = excluded.lat, lon = excluded.lon')
    .bind(ep, p256dh, auth, lat, lon, b.lang === 'en' ? 'en' : 'th', new Date().toISOString()).run();
  const places = cleanPlaces(b.places);
  if (places) {   // the whole list: keep the alert state of places still in it, drop the others
    const keep = new Set(places.map(p => p.lat + ',' + p.lon));
    const old = (await env.DB.prepare('SELECT lat, lon FROM push_place WHERE endpoint = ?1').bind(ep).all()).results || [];
    const st = old.filter(o => !keep.has(cellOf(o.lat) + ',' + cellOf(o.lon))).map(o => env.DB.prepare('DELETE FROM push_place WHERE endpoint = ?1 AND lat = ?2 AND lon = ?3').bind(ep, o.lat, o.lon))
      .concat(places.map(p => env.DB.prepare('INSERT INTO push_place (endpoint, lat, lon, name) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(endpoint, lat, lon) DO UPDATE SET name = excluded.name').bind(ep, p.lat, p.lon, p.name)));
    if (st.length) await env.DB.batch(st);
  }
  return reply(c, 'ok');
}
