// Announcements to the viewers (owner, 9 Dec 2026; index.html "Announcements"; written on the dev page).
//   GET  /api/announce  → {"list": [{id, t, th, en, level, until}]}: the announcements in force, newest first (public, cached 60 s)
//   POST (admin, "Authorization: Bearer <EXPORT_TOKEN>") {"th", "en", "level": "info" | "warn", "until": "YYYY-MM-DD" | ""}
//        → a new announcement; {"del": id} → removed. GET with the admin header also lists the expired ones.
// Kept in KV under "announce" (at most 20; an expired one is kept until a newer post pushes it out). Plain text: the page shows it
// as text (line breaks and https links only), never as HTML.
import { cors, isAdmin } from '../_common.js';
const KEY = 'announce', MAX = 20;
const reply = (c, body, status = 200, cache = 'no-store') => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { ...c.headers, 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', 'Cache-Control': cache } });
const load = async env => { try { const v = JSON.parse((await env.KV.get(KEY)) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
// in force until the end of its "until" day, Thai time
const live = (a, now = Date.now()) => !a.until || now <= Date.parse(a.until + 'T23:59:59.999+07:00');
const text = (v, n) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);

export async function onRequestOptions({ request, env }) { return new Response(null, { status: 204, headers: cors(request, env).headers }); }

export async function onRequestGet({ request, env }) {
  const c = cors(request, env); if (!c.ok) return new Response('origin not allowed', { status: 403 });
  const all = await load(env), admin = isAdmin(request, env);
  return reply(c, { list: admin ? all : all.filter(a => live(a)) }, 200, admin ? 'no-store' : 'public, max-age=60');
}

export async function onRequestPost({ request, env }) {
  const c = cors(request, env); if (!c.ok) return new Response('origin not allowed', { status: 403 });
  if (!isAdmin(request, env)) return reply(c, 'unauthorized', 401);
  let b; try { b = await request.json(); } catch (e) { return reply(c, 'bad json', 400); }
  let all = await load(env);
  if (b.del != null) all = all.filter(a => a.id !== String(b.del));
  else {
    const th = text(b.th, 1500), en = text(b.en, 1500), until = /^\d{4}-\d{2}-\d{2}$/.test(b.until || '') ? b.until : '';
    if (!th && !en) return reply(c, 'empty', 400);
    const t = new Date().toISOString();
    all = [{ id: t.replace(/\D/g, '').slice(0, 14), t, th, en, level: b.level === 'warn' ? 'warn' : 'info', until }, ...all].slice(0, MAX);
  }
  await env.KV.put(KEY, JSON.stringify(all));
  return reply(c, { list: all });
}
