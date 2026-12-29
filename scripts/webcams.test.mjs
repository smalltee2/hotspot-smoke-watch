// /api/webcams (cloudflare/pages/functions/api/webcams.js) with a mocked Windy v3 answer: node --test scripts/webcams.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet, onRequestOptions, parseQuery, normalize } from '../cloudflare/pages/functions/api/webcams.js';

const SITE = 'https://sea-haf.pages.dev', P = s => parseQuery(new URLSearchParams(s));
const get = (qs, env = { WINDY_WEBCAMS_KEY: 'test-key' }, origin = SITE) => onRequestGet({ env, request: new Request(`${SITE}/api/webcams?${qs}`, { headers: { Origin: origin } }) });
const cam = (id, latitude, longitude, x = {}) => ({ webcamId: id, title: `Cam ${id}`, status: 'active', lastUpdatedOn: '2026-12-29T09:10:00.000Z',
  images: { current: { preview: `https://img.example/${id}?token=t`, thumbnail: `https://img.example/s${id}` } }, location: { latitude, longitude },
  urls: { detail: `https://www.windy.com/webcams/${id}` }, player: { day: `https://webcams.windy.com/${id}/day` }, ...x });
const PAY = { total: 6, webcams: [cam(1, 19.40, 99.90), cam(2, 19.17, 99.90), cam(3, 19.20, 99.95, { status: 'inactive' }), cam(4, 19.30, 99.90), cam(5, 19.25, 99.90, { player: { day: { embed: 'https://webcams.windy.com/5' } } }),
  cam(6, 19.16, 99.90, { images: {} }), cam(7, 19.16, 99.90, { images: { current: { preview: 'javascript:alert(1)' } } })] };
/** Windy and the Cache API replaced for one test */
async function mocked(answer, fn) {
  const f0 = globalThis.fetch, c0 = Object.getOwnPropertyDescriptor(globalThis, 'caches'), calls = [], kept = new Map();
  globalThis.fetch = async (u, o) => { calls.push({ u: new URL(u), o }); return answer(); };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: { match: async r => kept.get(r.url)?.clone(), put: async (r, s) => { kept.set(r.url, s); } } } });
  try { await fn(calls, kept); } finally { globalThis.fetch = f0; if (c0) Object.defineProperty(globalThis, 'caches', c0); else delete globalThis.caches; }
}

test('no key: enabled false, and Windy is not asked', () => mocked(() => assert.fail('asked'), async calls => {
  const r = await get('lat=19.16&lon=99.9', {}); assert.equal(r.status, 200); assert.deepEqual(await r.json(), { enabled: false, webcams: [] }); assert.equal(calls.length, 0);
}));

test('queries: checked, rounded, and in Windy\'s own order', () => {
  for (const bad of ['', 'lat=19', 'lat=&lon=99', 'lat=x&lon=99', 'lat=30&lon=99', 'lat=19&lon=80', 'lat=19&lon=99&r=far', 'bbox=97,5,106', 'bbox=97,5,,21', 'bbox=106,5,97,21', 'bbox=97,21,106,5', 'bbox=89,5,106,21', 'bbox=97,5,106,26.1']) assert.ok(P(bad).error, bad);
  assert.equal(P('lat=19.163&lon=99.911').search.nearby, '19.15,99.9,30');
  assert.equal(P('lat=19&lon=99&r=1').r, 5); assert.equal(P('lat=19&lon=99&r=900').r, 50); assert.equal(P('lat=19&lon=99').search.limit, '10');
  assert.deepEqual(P('bbox=97.3,5.6,105.6,20.4').search, { bbox: '20.5,106,5.5,97', limit: '50' });   // north,east,south,west
  assert.equal(P('bbox=90,4,112,26').search.bbox, '26,112,4,90');
});

test('normalized: active ones with a picture, nearest first, 3 at most; all of them for the map', () => {
  const near = normalize(PAY, P('lat=19.15&lon=99.9'));
  assert.deepEqual(near.map(c => c.id), ['windy:2', 'windy:5', 'windy:4']); assert.ok(near[0].distKm > 2 && near[0].distKm < 2.5);
  assert.deepEqual(near[0], { id: 'windy:2', title: 'Cam 2', lat: 19.17, lon: 99.9, distKm: near[0].distKm, updatedAt: '2026-12-29T09:10:00.000Z', previewUrl: 'https://img.example/2?token=t',
    detailUrl: 'https://www.windy.com/webcams/2', playerUrl: 'https://webcams.windy.com/2/day', provider: 'windy' });
  assert.equal(near[1].playerUrl, 'https://webcams.windy.com/5');
  const all = normalize(PAY, P('bbox=97,5,106,21')); assert.deepEqual(all.map(c => c.id), ['windy:1', 'windy:2', 'windy:4', 'windy:5']); assert.equal(all[0].distKm, null);
  assert.deepEqual(normalize({}, P('lat=19&lon=99')), []);
});

test('one request to Windy per place and 8 minutes; the key only in the header', () => mocked(() => Response.json(PAY), async (calls, kept) => {
  const a = await get('lat=19.16&lon=99.91'), b = await get('lat=19.14&lon=99.89'), j = await a.json(), k = await b.json();
  assert.equal(calls.length, 1); assert.deepEqual(j, k); assert.equal(j.enabled, true); assert.equal(j.webcams.length, 3); assert.ok(Math.abs(Date.now() - j.fetchedAt) < 5000);
  assert.equal(calls[0].o.headers['x-windy-api-key'], 'test-key'); assert.ok(!calls[0].u.href.includes('test-key') && !JSON.stringify(j).includes('test-key'));
  assert.equal(calls[0].u.searchParams.get('include'), 'images,location,urls,player');
  assert.equal([...kept.values()][0].headers.get('Cache-Control'), 'public, max-age=480'); assert.equal(a.headers.get('Cache-Control'), 'no-store');
}));

test('Windy fails: 502, kept a minute; bad query 400; other sites refused; preflight', () => mocked(() => new Response('no', { status: 429 }), async (calls, kept) => {
  assert.equal((await get('lat=19&lon=99')).status, 502); assert.equal((await get('lat=19&lon=99')).status, 502); assert.equal(calls.length, 1);
  assert.equal([...kept.values()][0].headers.get('Cache-Control'), 'public, max-age=60');
  assert.equal((await get('lat=99&lon=99')).status, 400); assert.equal((await get('lat=19&lon=99', undefined, 'https://evil.example')).status, 403);
  const o = await onRequestOptions({ env: {}, request: new Request(SITE + '/api/webcams', { method: 'OPTIONS', headers: { Origin: SITE } }) }); assert.equal(o.status, 204); assert.equal(o.headers.get('Access-Control-Allow-Origin'), SITE);
}));
