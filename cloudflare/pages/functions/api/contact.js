// The viewers' feedback form (owner, 9 Dec 2026; index.html "Feedback").
//   POST {"msg", "kind", "name"?, "email"?, "ctx", "lang", "hp"}  (JSON sent as text/plain: no CORS preflight)
//        → stored in D1 (table contact) and e-mailed to the owner through Resend (https://resend.com), from its shared sender
//          onboarding@resend.dev, with Reply-To set to the viewer's address when one was given.
//   GET  /api/contact?n=50  (admin, "Authorization: Bearer <EXPORT_TOKEN>")  → the newest messages, for the dev page.
// Pages secrets RESEND_API_KEY and FEEDBACK_TO (the owner's address) are set by .github/workflows/cloudflare-setup.yml from the GitHub
// secrets of the same names; the address is never in the page or the repository. Without them a message is stored only.
// Stored: the message, its kind, the name and address the viewer chose to give (both optional), the page context the form shows
// the viewer before sending (address of the page, area, time shown, map point, language, page build), the time, and whether it
// was mailed. Rows older than a year are deleted. The IP is never stored.
// Refused: other sites, a message under 5 or over 2000 characters, a malformed address, more than 5 messages a sender a day
// (KV, SHA-256 of IP + date, kept one day). hp is a field people do not see: a robot that fills it gets "ok" and nothing happens.
import { cors, isAdmin } from '../_common.js';
const KINDS = ['bug', 'data', 'idea', 'question', 'other'], PER_DAY = 5;
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);
const reply = (c, body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { ...c.headers, 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', 'Cache-Control': 'no-store' } });
let ready = null;
const table = env => ready || (ready = env.DB.prepare('CREATE TABLE IF NOT EXISTS contact (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT NOT NULL, ' +
  'kind TEXT NOT NULL, msg TEXT NOT NULL, name TEXT, email TEXT, ctx TEXT, lang TEXT, mailed INTEGER NOT NULL DEFAULT 0)').run().catch(e => { ready = null; throw e; }));

export async function onRequestOptions({ request, env }) { return new Response(null, { status: 204, headers: cors(request, env).headers }); }

export async function onRequestPost({ request, env }) {
  const c = cors(request, env); if (!c.ok || !request.headers.get('Origin')) return new Response('origin not allowed', { status: 403 });
  let b; try { b = JSON.parse(await request.text()); } catch (e) { return reply(c, 'bad json', 400); }
  if (String(b.hp || '').trim()) return reply(c, 'ok');
  const msg = String(b.msg ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  const kind = KINDS.includes(b.kind) ? b.kind : 'other', name = clean(b.name, 80), email = clean(b.email, 120), ctx = clean(b.ctx, 600), lang = b.lang === 'en' ? 'en' : 'th';
  if (msg.length < 5 || msg.length > 2000) return reply(c, 'refused', 400);
  if (email && !/^[^\s@<>",;]+@[^\s@<>",;]+\.[A-Za-z]{2,}$/.test(email)) return reply(c, 'bad email', 400);
  const day = new Date().toISOString().slice(0, 10), ip = request.headers.get('CF-Connecting-IP') || '';
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + '|' + day + '|contact')))].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
  const n = +((await env.KV.get('rl:' + h)) || 0); if (n >= PER_DAY) return reply(c, 'limit', 429);
  await env.KV.put('rl:' + h, String(n + 1), { expirationTtl: 86400 });
  await table(env);
  const t = new Date().toISOString();
  const row = await env.DB.prepare('INSERT INTO contact (t, kind, msg, name, email, ctx, lang) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING id')
    .bind(t, kind, msg, name || null, email || null, ctx || null, lang).first();
  await env.DB.prepare('DELETE FROM contact WHERE t < ?1').bind(new Date(Date.now() - 365 * 864e5).toISOString()).run();
  let mailed = false;
  if (env.RESEND_API_KEY && env.FEEDBACK_TO) {
    const KN = { bug: 'Problem / bug', data: 'Data looks wrong', idea: 'Suggestion', question: 'Question', other: 'Other' };
    const text = [`${KN[kind]} (#${row?.id ?? '?'}, ${t})`, '', msg, '', '---', `Name: ${name || '-'}`, `E-mail: ${email || '-'}`, `Language: ${lang}`, `Page: ${ctx || '-'}`].join('\n');
    try {
      const r = await fetch('https://api.resend.com/emails', { method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'SEA-HAF feedback <onboarding@resend.dev>', to: [env.FEEDBACK_TO], subject: `SEA-HAF feedback: ${KN[kind]} – ${msg.replace(/\s+/g, ' ').slice(0, 60)}`,
          text, ...(email ? { reply_to: email } : {}) }) });
      mailed = r.ok;
    } catch (e) { mailed = false; }
    if (mailed && row?.id) await env.DB.prepare('UPDATE contact SET mailed = 1 WHERE id = ?1').bind(row.id).run();
  }
  return reply(c, { ok: true, mailed });
}

export async function onRequestGet({ request, env }) {
  const c = cors(request, env); if (!c.ok) return new Response('origin not allowed', { status: 403 });
  if (!isAdmin(request, env)) return reply(c, 'unauthorized', 401);
  await table(env);
  const n = Math.max(1, Math.min(200, +new URL(request.url).searchParams.get('n') || 50));
  const rows = (await env.DB.prepare('SELECT id, t, kind, msg, name, email, ctx, lang, mailed FROM contact ORDER BY id DESC LIMIT ?1').bind(n).all()).results || [];
  return reply(c, { rows, mail: !!(env.RESEND_API_KEY && env.FEEDBACK_TO) });
}
