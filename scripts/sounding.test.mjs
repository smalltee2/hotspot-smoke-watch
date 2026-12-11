import test from 'node:test';
import assert from 'node:assert/strict';
import { tempC, depK, soundings, withHeights, diagnose, row, HEAD } from './sounding.mjs';

// Chiang Mai, 11 Dec 2026, as Ogimet gives it (the 23 UTC launch and its 00 UTC report are the same sounding)
const ANSWER = `<pre>
##########################################################
# 48327, Chiang Mai (Thailand)
# ICAO index: VTCC WIGOS Id: 0-20000-0-48327
# Latitude 18-46-14N. Longitude 098-58-05E. Altitude 313 m.
##########################################################
##################################################
#  TEMP from 48327, Chiang Mai (Thailand)
##################################################
202612101800 TTBB 60181 48327 NIL=
202612102300 TTBB 1023/ 48327 00979 19857 11978 18057 22968 17848 33912 19859
                  44909 21259 55896 21061 66870 18857 21212 00979 00000 31313
                  48402 82314==
202612110000 TTBB 6100/ 48327 00979 19857 11978 18057 22968 17848 33912 19859
                  44909 21259 55896 21061 66870 18857 77863 20263 88832 19876
                  99831 19876 11670 07679 22623 02868 33619 02667 44557 00980
                  55554 00381 66547 00279 21212 11979 00000 31313
                  48402 82314 41414 /////=
202612110000 TTCC 6100/ 48327 88999 77999 31313 48402 82314=
</pre>`;

test('positions with and without seconds', () => {
  const a = soundings(ANSWER.replace('18-46-14N. Longitude 098-58-05E', '10-49N. Longitude 106-40E'));
  assert.equal(a[0].lat, 10.8167); assert.equal(a[0].lon, 106.6667);
});

test('TEMP code tables', () => {
  assert.equal(tempC('198'), 19.8); assert.equal(tempC('007'), -0.7); assert.equal(tempC('///'), null);
  assert.equal(depK('57'), 7); assert.equal(depK('48'), 4.8); assert.equal(depK('53'), null);
});

test('one sounding per slot, with position, levels and the morning inversion', () => {
  const s = soundings(ANSWER);
  assert.equal(s.length, 1);
  const x = s[0];
  assert.equal(new Date(x.slot).toISOString(), '2026-12-11T00:00:00.000Z');
  assert.equal(x.lv.length, 16); assert.deepEqual(x.lv[0], { p: 979, T: 19.8, Td: 12.8 });
  assert.equal(x.lat, 18.7706); assert.equal(x.alt, 313);
  const lv = withHeights(x.lv), d = diagnose(lv);
  assert.equal(lv[0].z, 0); assert.ok(lv.at(-1).z > 4000 && lv.at(-1).z < 5000);   // 547 hPa near 4.9 km above a 313-m station
  assert.equal(d.inv_base, 97); assert.equal(d.inv_top, 637); assert.equal(d.inv_dt, 3.4);
  assert.ok(d.mh_parcel > 100 && d.mh_parcel < 400); assert.ok(d.dthdz_500 > 5);
  const r = row(x, null).split(',');
  assert.equal(r.length, HEAD.split(',').length);
  assert.equal(r[16], '');                                                         // no ECMWF BLH without met.json
});
