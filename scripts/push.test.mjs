// scripts/push.mjs: Web Push encryption against the worked example of RFC 8291 §5, the VAPID signature, and the alert rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encrypt, vapidHeader, decide, message, alertRows, mergeLiveObs, pageA4T, PUSH } from './push.mjs';

test('RFC 8291 example message', () => {
  const body = encrypt('When I grow up, I want to be a watermelon',
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
    'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'));
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('VAPID token verifies with the public key it names', () => {
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const h = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', jwk, Date.parse('2026-12-03T00:00:00Z'));
  const [, t, k] = /^vapid t=([^,]+), k=(\S+)$/.exec(h), [a, b, s] = t.split('.');
  const claims = JSON.parse(Buffer.from(b, 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com'); assert.equal(claims.sub, PUSH.subject);
  const raw = Buffer.from(k, 'base64url'); assert.equal(raw.length, 65);
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(a + '.' + b), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('ahead, then now; each once; re-armed when all below', () => {
  const now = Date.parse('2026-12-03T06:00:00Z'), H = 3600e3, v = (n, m) => ({ now: n, tNow: now, max: m, t: now + 3 * H });
  assert.equal(decide({ alerted: 0 }, v(20, 40), now), 'ahead');
  assert.equal(decide({ alerted: 0 }, v(37.5, 37.5), now), null);                                      // 37.5 is still yellow (Thai PCD): no alert
  assert.equal(decide({ alerted: 0 }, v(37.5, 37.6), now), 'ahead');
  assert.equal(decide({ alerted: 1, t_alert: '2026-12-03T05:00:00Z' }, v(30, 45), now), null);          // ahead already sent
  assert.equal(decide({ alerted: 1, t_alert: '2026-12-03T05:00:00Z' }, v(40, 45), now), 'now');         // it got there
  assert.equal(decide({ alerted: 0 }, v(45, 50), now), 'now');                                          // straight to now
  assert.equal(decide({ alerted: 3, t_now: '2026-12-03T05:00:00Z' }, v(45, 50), now), null);            // now already sent
  assert.equal(decide({ alerted: 3, t_now: '2026-12-03T05:00:00Z' }, v(30, 45), now), null);            // dipped, still high ahead: no new ahead
  assert.equal(decide({ alerted: 3 }, v(20, 30), now), 'rearm');                                        // all below
  assert.equal(decide({ alerted: 0, t_alert: '2026-12-03T03:00:00Z' }, v(20, 40), now), null);          // ahead again within 6 h
  assert.equal(decide({ alerted: 0, t_now: '2026-12-03T03:00:00Z' }, v(40, 40), now), null);            // now again within 6 h
  assert.equal(decide({ alerted: 0, t_now: '2026-12-02T23:00:00Z' }, v(40, 40), now), 'now');
  assert.equal(decide({ alerted: 0 }, v(37.4, 37.4), now), null);
  assert.equal(decide({ alerted: 0 }, { now: null, max: null }, now), null);
});

test('messages in Thai and English', () => {
  const tNow = Date.parse('2026-12-03T06:00:00Z'), v = { now: 41.2, tNow, max: 52.3, t: tNow + 3 * 3600e3 };
  const a = message('ahead', v, 'th'), n = message('now', v, 'th'), e = message('ahead', { ...v, max: 80 }, 'en');
  assert.match(a.body, /พยากรณ์เวลา 16:00 น\. \(อีกราว 3 ชม\.\): 52 µg\/m³ \(สีส้ม/); assert.match(a.title, /จะสูงขึ้น/);
  assert.match(n.body, /ขณะนี้ \(13:00 น\.\): 41 µg\/m³/); assert.match(n.title, /สูงแล้ว/);
  assert.match(e.body, /Forecast for 16:00, in about 3 h: 80 µg\/m³ \(red/);
  // with a live station value 2 h old, the hours ahead are still counted from the page's hour
  const m = mergeLiveObs({ ...v, now: 20 }, { v: 30, t: tNow - 2 * 3600e3, name: 'X' }, tNow + 60e3);
  assert.equal(m.tNow, tNow - 2 * 3600e3); assert.match(message('ahead', m, 'en').body, /Forecast for 16:00, in about 3 h/);
});

test('the Pages Function copy (Web Crypto) gives the same RFC 8291 message and a valid VAPID token', async () => {
  const W = await import('../cloudflare/pages/functions/_webpush.js');
  const d = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', e = crypto.createECDH('prime256v1'); e.setPrivateKey(Buffer.from(d, 'base64url'));
  const pub = e.getPublicKey(), x = pub.subarray(1, 33).toString('base64url'), y = pub.subarray(33).toString('base64url');
  const asKeys = { privateKey: await crypto.webcrypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y, d }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    publicKey: await crypto.webcrypto.subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, true, []) };
  const body = await W.encrypt('When I grow up, I want to be a watermelon', 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    'BTBZMqHH6r4Tts7J_aSIgg', asKeys, new Uint8Array(Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url')));
  assert.equal(Buffer.from(body).toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const h = await W.vapidHeader('https://web.push.apple.com/abc', jwk, PUSH.subject);
  const [, t, k] = /^vapid t=([^,]+), k=(\S+)$/.exec(h), [a, b, s] = t.split('.');
  assert.equal(JSON.parse(Buffer.from(b, 'base64url')).aud, 'https://web.push.apple.com');
  const raw = Buffer.from(k, 'base64url'), pk = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(a + '.' + b), { key: pk, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('saved places: named messages, the rows checked, and the list the Function keeps', async () => {
  const tNow = Date.parse('2026-12-03T06:00:00Z'), v = { now: 41.2, tNow, max: 52.3, t: tNow + 3 * 3600e3 };
  assert.equal(message('ahead', v, 'th', 'บ้าน').title, 'ฝุ่น PM2.5 จะสูงขึ้นที่ บ้าน');
  assert.equal(message('now', v, 'en', 'Home').title, 'PM2.5 is high at Home now');
  assert.equal(message('now', v, 'th').title, 'ฝุ่น PM2.5 สูงแล้วที่ตำแหน่งของคุณ');                 // the location as before
  const subs = [{ endpoint: 'a', lat: 18.8, lon: 98.95 }, { endpoint: 'b', lat: 13.75, lon: 100.5 }];
  const rows = alertRows(subs, [{ endpoint: 'a', lat: 18.8, lon: 98.95, name: 'here too' }, { endpoint: 'a', lat: 13.75, lon: 100.5, name: 'Office' },
    { endpoint: 'gone', lat: 1, lon: 1, name: 'x' }]);
  assert.deepEqual(rows.map(r => [r.endpoint, r.place]), [['a', null], ['b', null], ['a', 'Office']]);   // same cell as the location: left out
  const { cleanPlaces } = await import('../cloudflare/pages/functions/api/push.js');
  assert.equal(cleanPlaces(undefined), null);
  const p = cleanPlaces([{ name: ' <b>Home</b>\n', lat: 18.7912, lon: 98.9731 }, { name: 'dup', lat: 18.79, lon: 98.97 }, { name: 'far', lat: 40, lon: 0 },
    ...Array.from({ length: 20 }, (_, i) => ({ name: 'p' + i, lat: 14 + i * 0.1, lon: 100 }))]);
  assert.deepEqual(p[0], { lat: 18.8, lon: 98.95, name: 'bHome/b' });
  assert.equal(p.length, 10); assert.ok(!p.some(q => q.name === 'dup' || q.name === 'far'));
});

test('hybrid live station observation: fresh overrides model now, stale is ignored, message notes measured', () => {
  const now = Date.parse('2026-12-05T01:17:00Z'), H = 3600e3;
  const base = { now: 32.0, tNow: now - 17 * 60e3, max: 35.0, t: now + 2 * H };
  const freshHigh = mergeLiveObs(base, { v: 44.6, t: now - 30 * 60e3, name: 'Phayao' }, now);
  assert.equal(freshHigh.now, 44.6); assert.equal(freshHigh.obs, true);
  assert.equal(decide({ alerted: 0 }, freshHigh, now), 'now');
  assert.match(message('now', freshHigh, 'th').body, /ค่าวัด 1 ชม\. สถานีPhayao\): 45 .*ค่าเฉลี่ย 12 ชม\./);
  assert.match(message('now', freshHigh, 'en').body, /, measured 1-h value at Phayao\): 45 .*12-h mean/);
  assert.doesNotMatch(message('now', base, 'th').body, /12 ชม/);   // the page's own value: no note
  assert.match(message('now', { ...base, now: 75.0 }, 'en').body, /orange/); assert.match(message('now', { ...base, now: 75.1 }, 'en').body, /red/);   // > 75 is red, 75.0 still orange
  const freshLow = mergeLiveObs({ ...base, now: 45.0 }, { v: 35.1, t: now - 20 * 60e3, name: 'Phayao' }, now);
  assert.equal(freshLow.now, 35.1); assert.equal(decide({ alerted: 0 }, freshLow, now), null);
  const at3h = mergeLiveObs(base, { v: 55.0, t: now - 3 * H + 60e3, name: 'Phayao' }, now);   // Air4Thai's hour H at about H+1:10: still used at the :02 check
  assert.equal(at3h.now, 55.0); assert.equal(at3h.obs, true);
  const stale = mergeLiveObs(base, { v: 55.0, t: now - 4 * H, name: 'Phayao' }, now);
  assert.equal(stale.now, 32.0); assert.equal(stale.obs, undefined);
});

test('live Air4Thai values only from stations on the page\'s list (a station left out by hand does not alert)', () => {
  const ok = pageA4T({ stations: [{ id: 'a4t:119t' }, { id: 'a4t:36t' }, { id: '1236013' }] });
  assert.deepEqual([...ok].sort(), ['119t', '36t']);
  assert.equal(ok.has('47t'), false);
  assert.equal(pageA4T(null).size, 0);
});
