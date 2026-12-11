import test from 'node:test';
import assert from 'node:assert/strict';
import { vvKm, wxKind, parseLine, latest, MAX_AGE_H } from './synop.mjs';

test('visibility code table 4377', () => {
  assert.equal(vvKm('00'), 0); assert.equal(vvKm('02'), 0.2); assert.equal(vvKm('50'), 5); assert.equal(vvKm('53'), null);
  assert.equal(vvKm('56'), 6); assert.equal(vvKm('60'), 10); assert.equal(vvKm('80'), 30); assert.equal(vvKm('81'), 35); assert.equal(vvKm('88'), 70);
  assert.equal(vvKm('94'), 1); assert.equal(vvKm('97'), 10); assert.equal(vvKm('//'), null);
});

test('present weather: manned and automatic tables', () => {
  assert.equal(wxKind(47, false), 'fog'); assert.equal(wxKind(10, false), 'mist'); assert.equal(wxKind(5, false), 'haze'); assert.equal(wxKind(4, false), 'smoke');
  assert.equal(wxKind(61, false), 'precip'); assert.equal(wxKind(2, false), null); assert.equal(wxKind(null, false), null);
  assert.equal(wxKind(33, true), 'fog'); assert.equal(wxKind(47, true), 'precip');
});

test('a fog report of Phayao (11 Dec 2026, 00 UTC)', () => {
  const r = parseLine('48310,2026,12,11,00,00,AAXX 11004 48310 31/02 90000 10187 20185 39665 40129 52010 74700 333 20173 59003=');
  assert.deepEqual(r, { id: '48310', t: Date.UTC(2026, 11, 11, 0), vis: 0.2, ww: 47, kind: 'fog', t2: 18.7, td: 18.5, ws: 0, wd: 0, anem: 1 });
});

test('reports without visibility, NIL, section 3 groups and knots', () => {
  const a = parseLine('48310,2026,12,10,19,00,AAXX 10194 48310 26/// ///00 10176 39657 40095 57009 333 10310 20160 60005==');
  assert.equal(a.vis, null); assert.equal(a.t2, 17.6); assert.equal(a.td, null); assert.equal(a.ww, null);
  assert.equal(parseLine('48019,2026,12,11,00,00,AAXX 11004 48019 NIL='), null);
  const b = parseLine('48303,2026,12,11,00,00,AAXX 11004 48303 31920 00000 10167 20125 39690 40143 52015 72840 333 20164 58004=');
  assert.equal(b.vis, 2); assert.equal(b.ww, 28); assert.equal(b.kind, null); assert.equal(b.td, 12.5);   // 333 20164 is a minimum temperature, not a dew point
  const k = parseLine('48001,2026,12,11,00,00,AAXX 11003 48001 41906 00010 10108 20105==');
  assert.equal(k.vis, 0.6); assert.equal(k.ws, 5.1); assert.equal(k.ww, null);
  assert.equal(parseLine('not a report'), null);
});

test('newest report with a visibility, within the age limit, listed stations only', () => {
  const now = Date.UTC(2026, 11, 11, 4), h = 3600e3, st = [['48310', 'Phayao', 'TH', 19.19, 99.88, 397, 'พะเยา'], ['48327', 'Chiang Mai', 'TH', 18.77, 98.97, 313]];
  const rs = [{ id: '48310', t: now - 4 * h, vis: 0.2, ww: 47, kind: 'fog' }, { id: '48310', t: now - h, vis: null }, { id: '48310', t: now - 7 * h, vis: 9 },
    { id: '48327', t: now - (MAX_AGE_H + 1) * h, vis: 8 }, { id: '99999', t: now - h, vis: 1 }];
  const o = latest(rs, st, now); assert.equal(o.length, 1); assert.equal(o[0].name, 'Phayao'); assert.equal(o[0].nameTH, 'พะเยา'); assert.equal(o[0].vis, 0.2); assert.equal(o[0].kind, 'fog');
});

test('wind direction and the anemometer flag', () => {
  const a = parseLine('48327,2026,12,11,06,00,AAXX 11064 48327 32965 42305 10287 20152 39565 40115 82100 333 58004=');
  assert.equal(a.ws, 2.6); assert.equal(a.wd, 230); assert.equal(a.anem, 1);   // iw 4: knots, anemometer
  const k = parseLine('48042,2026,12,11,06,00,AAXX 11063 48042 32970 70906 10300 20170 39880 40120 333=');
  assert.equal(k.ws, 3.1); assert.equal(k.wd, 90); assert.equal(k.anem, 0);
  const c = parseLine('48310,2026,12,11,00,00,AAXX 11004 48310 31/02 90000 10187 20185 39665 40129 52010 74700 333 20173 59003=');
  assert.equal(c.ws, 0); assert.equal(c.wd, 0);
  const v = parseLine('48327,2026,12,11,09,00,AAXX 11094 48327 32965 49902 10287 20152 39565 40115 333=');
  assert.equal(v.ws, 1); assert.equal(v.wd, null);   // dd 99: variable
});
