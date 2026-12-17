import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// the page's parseLatLon (index.html, search box on the map), taken from the page itself: the redesign gets the same code by build_modern
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const src = html.slice(html.indexOf('function parseLatLon('), html.indexOf('const MS='));
const parseLatLon = new Function(`${src}; return parseLatLon;`)();

test('decimal "lat, lon" in the forms people type', () => {
  for (const s of ['18.79, 98.98', '18.79,98.98', ' 18.79  98.98 ', '18.79; 98.98', '18.79N 98.98E', '18.79°N, 98.98°E', 'N18.79 E98.98', '18.79 n, 98.98 e', '98.98E 18.79N', '+18.79, +98.98'])
    assert.deepEqual(parseLatLon(s), { lat: 18.79, lon: 98.98 }, s);
  assert.deepEqual(parseLatLon('-33.9, 151.2'), { lat: -33.9, lon: 151.2 });
  assert.deepEqual(parseLatLon('33.9S 151.2E'), { lat: -33.9, lon: 151.2 });
  assert.deepEqual(parseLatLon('40.71, -74.01'), { lat: 40.71, lon: -74.01 });   // valid, outside the map: the page says so
  assert.deepEqual(parseLatLon('19, 99'), { lat: 19, lon: 99 });
});

test('numbers that are no latitude / longitude', () => {
  for (const s of ['95, 200', '18.79, 181', '-90.5, 10', '18.79N 98.98N', '98.98E 100E', 'N18.79S 98.98', '-18.79S 98.98E'])
    assert.deepEqual(parseLatLon(s), { err: 'range' }, s);
});

test('anything else is a name to search', () => {
  for (const s of ['', 'Chiang Mai', 'เชียงใหม่', 'แม่ริม เชียงใหม่', '18.79', '18.79, 98.98, 3', 'Mae 2', 'E', '18.79 abc 98.98'])
    assert.equal(parseLatLon(s), null, s);
});
