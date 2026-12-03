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

test('one alert when it gets high, the next only after it dropped and 6 h later', () => {
  const now = Date.parse('2026-12-03T06:00:00Z'), hi = { max: 40, t: now }, lo = { max: 20, t: now };
  assert.equal(decide({ alerted: 0 }, hi, now), 'send');
  assert.equal(decide({ alerted: 1, t_alert: '2026-12-03T05:00:00Z' }, hi, now), null);
  assert.equal(decide({ alerted: 1, t_alert: '2026-12-03T05:00:00Z' }, lo, now), 'rearm');
  assert.equal(decide({ alerted: 0, t_alert: '2026-12-03T03:00:00Z' }, hi, now), null);      // dropped, but within 6 h
  assert.equal(decide({ alerted: 0, t_alert: '2026-12-02T23:00:00Z' }, hi, now), 'send');
  assert.equal(decide({ alerted: 0 }, { max: 37.4, t: now }, now), null);
  assert.equal(decide({ alerted: 0 }, { max: null }, now), null);
});

test('messages in Thai and English', () => {
  const t = Date.parse('2026-12-03T07:00:00Z') + 864e5 * 3650;
  const th = message({ max: 52.3, t }, 'th'), en = message({ max: 80, t }, 'en');
  assert.match(th.body, /14:00 น\..*52 µg\/m³.*สีส้ม/); assert.match(en.body, /14:00: 80 µg\/m³ \(red/);
});
