// PM2.5 alerts on the phone (owner, 3 Dec 2026): Web Push to the viewers who turned alerts on in the my-location box of the page.
// Run (Cloudflare secrets needed; without them it does nothing):
//   node scripts/push.mjs _site --live-obs                         by .github/workflows/update.yml, after the site is built
//   node scripts/push.mjs https://sea-haf.pages.dev/ --live-obs    by .github/workflows/push-fast.yml (PR #273), between the hourly
//                                                                  runs (cron :02, :17, :47), on the deployed page
// 1. The subscriptions come from the Cloudflare D1 table push_sub (written by cloudflare/pages/functions/api/push.js): push
//    endpoint, its keys, a 0.05° cell (about 5 km; never the exact position), language, and whether an alert is out.
// 2. The values come from the page itself: the built site is served on localhost and opened in headless Chrome, and
//    window.SEAHAF_pushCheck gives PM2.5 at each cell this hour and the highest of the next 6 h, as the my-location box shows it
//    (no second copy of the map's corrections here).
//    With --live-obs (PR #273) "this hour" is replaced by the newest Air4Thai hourly value (spike-checked, at most PUSH.obsMaxAgeH
//    old) of the nearest station within PUSH.nearKm of the cell (mergeLiveObs), and the alert names the station. That is the raw
//    1-h value, not the NowCast the page shows near a station, so such an alert can differ from the page; the next 6 h stay the
//    page's values. Only stations on the page's own station list (the a4t: ids of data/latest.json) are used, so a monitor left out
//    by hand (CFG.excludeStations) or by the station checks does not alert either (owner, 15 Dec 2026: a4t:47t, stuck near 182
//    µg/m³, would have sent alerts); without that list no live value is used.
// 3. Two kinds of alert above PUSH.thr (37.5 µg/m³; Thai PCD orange starts at 37.6: starting to affect health; owner, 3 Dec 2026): "ahead" when the
//    next 6 h reach it while this hour is still below, and "now" when this hour reaches it (with or without an earlier "ahead").
//    Each kind once (bits 1 and 2 of push_sub.alerted); both re-arm when this hour and the next 6 h are all below again, and a kind
//    is sent again only PUSH.gapH hours after its last (t_alert for ahead, t_now for now). Ended subscriptions (404/410) are removed.
//    An alert is claimed in D1 before it is sent (the row changes only if it still holds the state this run read), so the hourly
//    run and push-fast.yml checking at the same moment cannot both send it; a send that fails puts the state back.
// 4. Saved places (owner, 3 Dec 2026): the viewer's "My places" (D1 table push_place, at most 10 a subscription, a 0.05° cell and
//    the name given on the page) get the same alerts, each with its own state and its name in the message. A place in the same
//    cell as the current location is left to the location's alert.
// The VAPID key pair (the site's identity towards the push services) is made on the first run and kept in the Cloudflare KV
// namespace of the site (push:vapid, private; push:vapid_pub, public, served by /api/push), never in the repository or a log.
// Web Push encryption: RFC 8291 (aes128gcm, RFC 8188) and VAPID: RFC 8292, with node:crypto only (no dependencies).
// The log says how many subscriptions, cells and alerts; never an endpoint or a place.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dropSpikes } from './obsqc.mjs';

export const PUSH = {
  thr: 37.5, gapH: 6, ttl: 3 * 3600, subject: 'https://sea-haf.pages.dev', site: 'https://sea-haf.pages.dev/',
  nearKm: 20, obsMaxAgeH: 3,   // within NC_NEAR_KM (20 km, owner 29 Nov 2026), a fresh reference monitor beats the map. 3 h (owner, 6 Dec
  // 2026; 2 h before): Air4Thai publishes hour H at about H+1:10, so with 2 h the :02 check found no fresh value, "now" fell back to
  // the page's model and could re-arm and alert again within one episode
  a4tList: 'https://air4thai.pcd.go.th/services/getNewAQI_JSON.php',
  a4tHist: 'https://air4thai.pcd.go.th/webV2/history/api/data.php',
};
const b64u = b => Buffer.from(b).toString('base64url'), unb64u = s => Buffer.from(s, 'base64url');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();

/** RFC 8291 message encryption (one aes128gcm record). asPriv / salt only for the test vector; otherwise random. */
export function encrypt(payload, p256dh, auth, asPriv = null, salt = crypto.randomBytes(16)) {
  const ua = unb64u(p256dh), secret = unb64u(auth), ecdh = crypto.createECDH('prime256v1');
  if (asPriv) ecdh.setPrivateKey(unb64u(asPriv)); else ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), shared = ecdh.computeSecret(ua);
  const ikm = hmac(hmac(secret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16), nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce), body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, body]);
}
/** VAPID (RFC 8292) Authorization header for one push service origin */
export function vapidHeader(endpoint, jwk, now = Date.now()) {
  const key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: PUSH.subject }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]))}`;
}
/** the alert decision for one subscription: 'now', 'ahead', 'rearm' (all below the threshold again) or null */
export function decide(sub, v, now = Date.now()) {
  if (!v || (v.now == null && v.max == null)) return null;
  const a = sub.alerted | 0, since = t => t ? now - Date.parse(t) : Infinity, gap = PUSH.gapH * 3600e3;
  if (v.now != null && v.now > PUSH.thr) return !(a & 2) && since(sub.t_now) >= gap ? 'now' : null;
  if (v.max != null && v.max > PUSH.thr) return !(a & 1) && !(a & 2) && since(sub.t_alert) >= gap ? 'ahead' : null;
  return a ? 'rearm' : null;
}
/** merge a fresh nearby station measurement (within PUSH.nearKm, <= PUSH.obsMaxAgeH old) into the page's cell values */
export function mergeLiveObs(v, obs, now = Date.now()) {
  if (!v || !obs || !Number.isFinite(obs.v) || !Number.isFinite(obs.t)) return v;
  if (now - obs.t > PUSH.obsMaxAgeH * 3600e3 || obs.t > now + 3600e3) return v;
  return { ...v, now: Math.round(obs.v * 10) / 10, tNow: obs.t, tPage: v.tNow, obs: true, stName: obs.name || '' };   // tPage: the page's hour, from which "in about N h" is counted
}
const hmTH = t => new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' });
/** the text of an alert of kind 'now' or 'ahead', in the viewer's language; place: the name of a saved place (else: where you are) */
export function message(kind, v, lang, place = null) {
  const x = kind === 'now' ? v.now : v.max, val = Math.round(x), red = x > 75, hm = hmTH(kind === 'now' ? v.tNow : v.t);
  // hours ahead from the page's own hour: with a live station value tNow is that measurement's hour, up to PUSH.obsMaxAgeH old,
  // and "in about N h" counted from it said up to 3 h too many (12 Dec 2026)
  const inH = kind === 'ahead' ? Math.max(1, Math.round((v.t - (v.tPage ?? v.tNow ?? Date.now())) / 3600e3)) : 0;
  const band = lang === 'en' ? (red ? 'red: affects health' : 'orange: starting to affect health') : (red ? 'สีแดง มีผลกระทบต่อสุขภาพ' : 'สีส้ม เริ่มมีผลกระทบต่อสุขภาพ');
  // a live station value (--live-obs): name it as the station's 1-h value and say why the map can still read lower (it shows the
  // 12-h NowCast near a monitor, which lags when the air turns bad fast; owner, 6 Dec 2026)
  const obs = kind === 'now' && v.obs, st = obs && v.stName ? v.stName : '';
  const src = obs ? (lang === 'en' ? `, measured 1-h value${st ? ' at ' + st : ''}` : ` ค่าวัด 1 ชม.${st ? ' สถานี' + st : ''}`) : '';
  const lag = obs ? (lang === 'en' ? ' The map shows a 12-h mean, so it can still read lower.' : ' แผนที่แสดงค่าเฉลี่ย 12 ชม. จึงอาจยังต่ำกว่านี้') : '';
  if (lang === 'en') { const at = place ? `at ${place}` : 'where you are';
    return kind === 'now'
      ? { title: place ? `PM2.5 is high at ${place} now` : 'PM2.5 is high where you are now', body: `Now (${hm}${src}): ${val} µg/m³ (${band}). Cut down time outdoors.${lag} Tap to see the map.` }
      : { title: `PM2.5 will rise ${at}`, body: `Forecast for ${hm}, in about ${inH} h: ${val} µg/m³ (${band}). Tap to see the map.` }; }
  const at = place ? `ที่ ${place}` : 'ที่ตำแหน่งของคุณ';
  return kind === 'now'
    ? { title: `ฝุ่น PM2.5 สูงแล้ว${at}`, body: `ขณะนี้ (${hm} น.${src}): ${val} µg/m³ (${band}) ควรลดเวลาทำกิจกรรมกลางแจ้ง${lag} แตะเพื่อดูแผนที่` }
    : { title: `ฝุ่น PM2.5 จะสูงขึ้น${at}`, body: `พยากรณ์เวลา ${hm} น. (อีกราว ${inH} ชม.): ${val} µg/m³ (${band}) แตะเพื่อดูแผนที่` };
}
// ---- Cloudflare (D1 and KV over the REST API; the ids are those of cloudflare/pages/wrangler.toml)
async function cloudflare() {
  const tok = process.env.CLOUDFLARE_API_TOKEN, acc = process.env.CLOUDFLARE_ACCOUNT_ID;
  const toml = await fs.readFile(new URL('../cloudflare/pages/wrangler.toml', import.meta.url), 'utf8');
  const db = /database_id\s*=\s*"([0-9a-f-]{36})"/.exec(toml)?.[1], kv = /\[\[kv_namespaces\]\][^[]*?id\s*=\s*"([0-9a-f]{32})"/.exec(toml)?.[1];
  if (!tok || !acc || !db || !kv) return null;
  const base = `https://api.cloudflare.com/client/v4/accounts/${acc}`, auth = { Authorization: `Bearer ${tok}` };
  return {
    async sql(sql, params = []) {
      const r = await fetch(`${base}/d1/database/${db}/query`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ sql, params }) });
      const j = await r.json().catch(() => ({})); if (!r.ok || !j.success) throw new Error(`D1: HTTP ${r.status} ${(j.errors || []).map(e => e.message).join('; ')}`);
      return j.result?.[0]?.results || [];
    },
    /** a write; -> the number of rows it changed */
    async run(sql, params = []) {
      const r = await fetch(`${base}/d1/database/${db}/query`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ sql, params }) });
      const j = await r.json().catch(() => ({})); if (!r.ok || !j.success) throw new Error(`D1: HTTP ${r.status} ${(j.errors || []).map(e => e.message).join('; ')}`);
      return j.result?.[0]?.meta?.changes ?? 0;
    },
    async kvGet(k) { const r = await fetch(`${base}/storage/kv/namespaces/${kv}/values/${encodeURIComponent(k)}`, { headers: auth }); if (r.status === 404) return null; if (!r.ok) throw new Error(`KV: HTTP ${r.status}`); return r.text(); },
    async kvPut(k, v) { const r = await fetch(`${base}/storage/kv/namespaces/${kv}/values/${encodeURIComponent(k)}`, { method: 'PUT', headers: auth, body: v }); if (!r.ok) throw new Error(`KV: HTTP ${r.status}`); },
  };
}
async function vapidKey(cf) {
  const old = await cf.kvGet('push:vapid'); if (old) return JSON.parse(old);
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  await cf.kvPut('push:vapid', JSON.stringify(jwk));
  await cf.kvPut('push:vapid_pub', b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])));
  console.log('push alerts: new VAPID key pair made and kept in the Cloudflare KV namespace');
  return jwk;
}

// ---- the page's own values (headless Chrome on the built site)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain', '.webmanifest': 'application/manifest+json' };
function serve(dir) {
  const root = path.resolve(dir);
  const srv = http.createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html';
    const f = path.resolve(root, '.' + p); if (!f.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    try { const b = await fs.readFile(f); res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }).end(b); } catch (e) { res.writeHead(404).end(); }
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok(srv)));
}
async function chromeBin() {
  for (const c of [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/opt/pw-browsers/chromium'].filter(Boolean)) {
    try { const st = await fs.stat(c); if (st.isFile()) return c; if (st.isDirectory()) { const g = await findIn(c, 'chrome'); if (g) return g; } } catch (e) { /* next */ } }
  return null;
}
async function findIn(dir, name, depth = 4) {
  if (depth < 0) return null;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) { const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p; if (e.isDirectory()) { const r = await findIn(p, name, depth - 1); if (r) return r; } }
  return null;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const kmDist = (la1, lo1, la2, lo2) => { const R = 6371, dLa = (la2 - la1) * Math.PI / 180, dLo = (lo2 - lo1) * Math.PI / 180;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * Math.PI / 180) * Math.cos(la2 * Math.PI / 180) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(a)); };
const thaiTime = s => { const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/.exec(String(s || '').trim());
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 7, +m[5]) : NaN; };
const thaiYMD = t => new Date(t + 7 * 3600e3).toISOString().slice(0, 10);

/** Fetch the newest spike-checked Air4Thai hourly PM2.5 for subscribed cells within PUSH.nearKm (20 km). Returns Map "lat,lon" -> {v,t,name,km}. */
async function fetchLiveA4T(cells, allowed, now = Date.now()) {
  const out = new Map();
  if (!cells.length || !allowed?.size) return out;
  const rList = await fetch(PUSH.a4tList, { signal: AbortSignal.timeout(15e3) });
  if (!rList.ok) throw new Error(`Air4Thai list HTTP ${rList.status}`);
  const stations = ((await rList.json()).stations || [])
    .filter(x => (x.stationType || 'GROUND') === 'GROUND' && Number.isFinite(+x.lat) && Number.isFinite(+x.long) && allowed.has(x.stationID))
    .map(x => ({ id: x.stationID, name: x.nameTH || x.nameEN || x.stationID, lat: +x.lat, lon: +x.long }));
  const cellNear = new Map(), needed = new Set();
  for (const [la, lo] of cells) {
    let best = null, dBest = Infinity;
    for (const s of stations) { const d = kmDist(la, lo, s.lat, s.lon); if (d <= PUSH.nearKm && d < dBest) { best = s; dBest = d; } }
    if (best) { cellNear.set(`${la},${lo}`, { ...best, km: dBest }); needed.add(best.id); }
  }
  if (!needed.size) return out;
  const ids = [...needed], d0 = thaiYMD(now - 24 * 3600e3), d1 = thaiYMD(now), latest = new Map();
  for (let i = 0; i < ids.length; i += 40) {
    const q = `stationID=${ids.slice(i, i + 40).join(',')}&param=PM25&type=hr&sdate=${d0}&edate=${d1}&stime=00&etime=23`;
    const rH = await fetch(`${PUSH.a4tHist}?${q}`, { signal: AbortSignal.timeout(20e3) });
    if (!rH.ok) throw new Error(`Air4Thai history HTTP ${rH.status}`);
    const js = await rH.json();
    for (const st of js.stations || []) {
      const rows = [];
      for (const d of st.data || []) {
        const v = d.PM25 == null || d.PM25 === '' ? NaN : +d.PM25, t = thaiTime(d.DATETIMEDATA);
        if (Number.isFinite(v) && v >= 0 && v < 1500 && Number.isFinite(t) && t <= now + 3600e3) rows.push([t, v]);
      }
      const kept = dropSpikes(rows.sort((a, b) => a[0] - b[0])).kept;
      if (kept.length) { const [t, v] = kept[kept.length - 1]; latest.set(st.stationID, { t, v }); }
    }
  }
  for (const [k, s] of cellNear) { const obs = latest.get(s.id); if (obs) out.set(k, { ...obs, name: s.name, km: s.km }); }
  return out;
}

/** the Air4Thai station codes on the page's station list (a4t:<code> in data/latest.json of the built site or the deployed page) */
export function pageA4T(latest) {
  return new Set((latest?.stations || []).map(s => String(s.id)).filter(id => id.startsWith('a4t:')).map(id => id.slice(4)));
}
async function readLatest(siteOrUrl) {
  if (/^https?:\/\//i.test(siteOrUrl)) { const r = await fetch(new URL('data/latest.json', siteOrUrl.endsWith('/') ? siteOrUrl : siteOrUrl + '/'), { signal: AbortSignal.timeout(20e3) });
    if (!r.ok) throw new Error(`latest.json HTTP ${r.status}`); return r.json(); }
  return JSON.parse(await fs.readFile(path.join(siteOrUrl, 'data', 'latest.json'), 'utf8'));
}

export const pageValues = (siteOrUrl, cells, opts) => pageEval(siteOrUrl, 'SEAHAF_pushCheck', [cells], opts);
/** call window[fn](...args) on the page (the built site served on localhost, or a URL) in headless Chrome, once it is there;
 *  also used by scripts/widget.mjs (window.SEAHAF_widgetGrid) */
export async function pageEval(siteOrUrl, fn, args = [], { timeoutMs = 180e3 } = {}) {
  const bin = await chromeBin(); if (!bin) throw new Error('no Chrome found');
  const isUrl = /^https?:\/\//i.test(siteOrUrl);
  const srv = isUrl ? null : await serve(siteOrUrl);
  const targetUrl = isUrl ? siteOrUrl : `http://127.0.0.1:${srv.address().port}/index.html`;
  const prof = await fs.mkdtemp(path.join(os.tmpdir(), 'pushchrome-'));
  const ch = spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${prof}`, 'about:blank'], { stdio: 'ignore' });
  try {
    const t0 = Date.now(); let dport = null;
    while (!dport && Date.now() - t0 < 30e3) { await sleep(300); dport = (await fs.readFile(path.join(prof, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0] || null; }
    if (!dport) throw new Error('Chrome did not start');
    const tgt = await (await fetch(`http://127.0.0.1:${dport}/json/new?${encodeURIComponent(targetUrl)}`, { method: 'PUT' })).json();
    const ws = new WebSocket(tgt.webSocketDebuggerUrl); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('DevTools connection failed')); });
    let id = 0; const wait = new Map(); ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } };
    const call = (method, params) => new Promise(ok => { const i = ++id; wait.set(i, ok); ws.send(JSON.stringify({ id: i, method, params })); });
    // the timer is cleared when the page answers: a pending one kept node (and the workflow step) alive for the whole time-out
    const evalJS = async (expression, ms) => { let tm; const d = await Promise.race([call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
      new Promise(ok => { tm = setTimeout(() => ok({ timeout: true }), ms); })]).finally(() => clearTimeout(tm));
      if (d.timeout) throw new Error('the page did not answer in time'); if (d.result?.exceptionDetails) throw new Error('page: ' + (d.result.exceptionDetails.exception?.description || d.result.exceptionDetails.text)); return d.result?.result?.value; };
    while ((await evalJS(`typeof window.${fn}`, 5e3).catch(() => 'undefined')) !== 'function') { if (Date.now() - t0 > 60e3) throw new Error('the page did not load'); await sleep(500); }
    const v = await evalJS(`window.${fn}(${args.map(a => JSON.stringify(a)).join(',')})`, Math.max(10e3, timeoutMs - (Date.now() - t0)));
    ws.close(); return v;
  } finally { ch.kill('SIGKILL'); if (srv) srv.close(); await fs.rm(prof, { recursive: true, force: true }).catch(() => {}); }
}

async function main() {
  const args = process.argv.slice(2), liveObs = args.includes('--live-obs');
  const site = args.find(a => !a.startsWith('--')) || '_site', cf = await cloudflare();
  if (!cf) { console.log('push alerts: no Cloudflare secrets or ids; skipped'); return; }
  const jwk = await vapidKey(cf);
  // t_now (time of the last "now" alert) came after the table: add it where it is missing
  await cf.sql('ALTER TABLE push_sub ADD COLUMN t_now TEXT').catch(e => { if (!/duplicate column|no such table/i.test(e.message)) throw e; });
  let subs; try { subs = await cf.sql('SELECT endpoint, p256dh, auth, lat, lon, lang, alerted, t_alert, t_now FROM push_sub'); }
  catch (e) { if (/no such table/i.test(e.message)) { console.log('push alerts: no subscriptions yet'); return; } throw e; }
  if (!subs.length) { console.log('push alerts: no subscriptions'); return; }
  // saved places (the table is made by the Function on first use; none yet is fine)
  const places = await cf.sql('SELECT p.endpoint, s.p256dh, s.auth, s.lang, p.lat, p.lon, p.name, p.alerted, p.t_alert, p.t_now FROM push_place p JOIN push_sub s ON s.endpoint = p.endpoint')
    .catch(e => { if (/no such table/i.test(e.message)) return []; throw e; });
  const rows = alertRows(subs, places);
  const keys = [...new Set(rows.map(r => `${r.lat},${r.lon}`))], cells = keys.map(k => k.split(',').map(Number));
  const [vals, obsByCell] = await Promise.all([
    pageValues(site, cells),
    liveObs ? readLatest(site).then(pageA4T).then(ok => { if (!ok.size) console.log('push alerts: live Air4Thai skipped (no Air4Thai station on the page\'s list)'); return fetchLiveA4T(cells, ok); }).catch(e => { console.log(`push alerts: live Air4Thai skipped (${e.message})`); return new Map(); }) : Promise.resolve(new Map()),
  ]);
  if (!Array.isArray(vals)) throw new Error('the page had no forecast');
  const now = Date.now();
  const byCell = new Map(keys.map((k, i) => [k, mergeLiveObs(vals[i], obsByCell.get(k), now)]));
  const n = { now: 0, ahead: 0, rearm: 0, gone: 0, failed: 0, taken: 0, highNow: 0, highAhead: 0, obsCells: 0 }, gone = new Set();
  for (const v of byCell.values()) if (v?.obs) n.obsCells++;
  // which station and hour each cell's "this hour" came from, beside the page's own value (no location in the log, only the station),
  // so an alert can be traced when the page reads differently (owner, 6 Dec 2026)
  keys.forEach((k, i) => { const v = byCell.get(k), o = obsByCell.get(k);
    if (o) console.log(`push alerts: cell ${i + 1}: live ${v?.obs ? v.now : `${o.v} (not used: older than ${PUSH.obsMaxAgeH} h)`} µg/m³ at ${o.name} (${o.km.toFixed(1)} km, ${hmTH(o.t)} Thai time), page ${vals[i]?.now ?? '–'}`); });
  for (const s of rows) {
    if (gone.has(s.endpoint)) continue;
    const v = byCell.get(`${s.lat},${s.lon}`); if (v?.now > PUSH.thr) n.highNow++; else if (v?.max > PUSH.thr) n.highAhead++;
    const d = decide(s, v, now);
    // the row: push_sub by endpoint, push_place by endpoint and cell
    const upd = (set, extra = []) => s.place == null ? cf.sql(`UPDATE push_sub SET ${set} WHERE endpoint = ?1`, [s.endpoint, ...extra])
      : cf.sql(`UPDATE push_place SET ${set} WHERE endpoint = ?1 AND lat = ?${2 + extra.length} AND lon = ?${3 + extra.length}`, [s.endpoint, ...extra, s.lat, s.lon]);
    if (d === 'rearm') { await upd('alerted = 0'); n.rearm++; continue; }
    if (d !== 'now' && d !== 'ahead') continue;
    // claim the alert before sending it (owner, 6 Dec 2026): the hourly run and push-fast.yml can check at the same time; the row is
    // changed only while it still holds the state this run read (D1 runs one write at a time), so only one of them sends
    const iso = new Date(now).toISOString(), was = [s.alerted ?? null, s.t_alert ?? null, s.t_now ?? null];
    const to = d === 'now' ? [3, was[1], iso] : [(s.alerted | 0) | 1, iso, was[2]];   // 3: no "ahead" after a "now"
    const swap = (a, b) => { const where = 'endpoint = ?1 AND alerted IS ?5 AND t_alert IS ?6 AND t_now IS ?7';
      return s.place == null ? cf.run(`UPDATE push_sub SET alerted = ?2, t_alert = ?3, t_now = ?4 WHERE ${where}`, [s.endpoint, ...b, ...a])
        : cf.run(`UPDATE push_place SET alerted = ?2, t_alert = ?3, t_now = ?4 WHERE ${where} AND lat = ?8 AND lon = ?9`, [s.endpoint, ...b, ...a, s.lat, s.lon]); };
    if (await swap(was, to) !== 1) { n.taken++; continue; }   // another run has just alerted (or changed) this row
    const undo = () => swap(to, was).catch(() => {});          // not sent: put the state back, the next check tries again
    const m = message(d, v, s.lang, s.place), body = encrypt(JSON.stringify({ ...m, lang: s.lang, url: './', tag: `sea-haf-pm-${s.lat},${s.lon}` }), s.p256dh, s.auth);
    let r; try {
      r = await fetch(s.endpoint, { method: 'POST', body, headers: { TTL: String(PUSH.ttl), Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: vapidHeader(s.endpoint, jwk, now) }, signal: AbortSignal.timeout(15e3) });
    } catch (e) { n.failed++; await undo(); continue; }
    if (r.status === 404 || r.status === 410) { await cf.sql('DELETE FROM push_sub WHERE endpoint = ?1', [s.endpoint]); await cf.sql('DELETE FROM push_place WHERE endpoint = ?1', [s.endpoint]).catch(() => {}); gone.add(s.endpoint); n.gone++; }
    else if (r.ok) n[d]++;
    else { n.failed++; await undo(); console.log(`push alerts: a push service answered HTTP ${r.status}`); }
  }
  console.log(`push alerts: ${subs.length} subscriptions, ${rows.length - subs.length} saved places, in ${keys.length} cells${liveObs ? ` (${n.obsCells} with live Air4Thai)` : ''}; ${n.highNow} above ${PUSH.thr} µg/m³ this hour, ${n.highAhead} more in the next 6 h; sent ${n.now} now and ${n.ahead} ahead, re-armed ${n.rearm}, ended ${n.gone}, failed ${n.failed}${n.taken ? `, ${n.taken} already sent by another run` : ''}`);
}
/** the places to check: each subscription's current location (place null) and its saved places, less those in the location's cell */
export function alertRows(subs, places) {
  const here = new Map(subs.map(s => [s.endpoint, `${s.lat},${s.lon}`]));
  return subs.map(s => ({ ...s, place: null })).concat(places.filter(p => here.has(p.endpoint) && here.get(p.endpoint) !== `${p.lat},${p.lon}`).map(p => ({ ...p, place: p.name || '★' })));
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.log(`::warning title=Push alerts::${e.message}`); process.exitCode = 0; });
