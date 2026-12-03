// scripts/push.mjs: Web Push encryption against the worked example of RFC 8291 §5, the VAPID signature, and the alert rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encrypt, vapidHeader, decide, message, PUSH } from './push.mjs';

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
});
