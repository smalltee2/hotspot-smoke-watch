import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchExtra, updateExtra, extra24 } from './extrasensors.mjs';

const H = 3600e3, now = Date.UTC(2026, 11, 12, 6);
const fake = map => async u => { const k = Object.keys(map).find(p => u.includes(p)); if (!k) throw new Error('404 ' + u); return { json: async () => map[k] }; };

test('fetchExtra keeps reporting outdoor sensors that are not in the station list', async () => {
  const get = fake({
    'measurements/current/cluster': { data: [
      { type: 'sensor', dataSource: 'AirGradient', sensorType: 'Small Sensor', locationId: 1, latitude: 18.7, longitude: 99.0, value: 20 },
      { type: 'sensor', dataSource: 'AirGradient', sensorType: 'Small Sensor', locationId: 2, latitude: 13.70001, longitude: 100.5, value: 30 },   // next to a station
      { type: 'sensor', dataSource: 'OpenAQ', sensorType: 'Reference', locationId: 3, latitude: 15, longitude: 100, value: 9 } ] },
    'world/location/1': { location: { locationName: 'A', latitude: 18.7, longitude: 99.0, pm25: 21.5, latestMeasuredAt: new Date(now - 600e3).toISOString(), isReporting: true } },
    'filter/box=': [
      { timestamp: new Date(now - 300e3).toISOString().slice(0, 19).replace('T', ' '), location: { id: 9, latitude: '16.4', longitude: '102.8', indoor: 0 }, sensordatavalues: [{ value_type: 'P2', value: '10' }] },
      { timestamp: new Date(now - 100e3).toISOString().slice(0, 19).replace('T', ' '), location: { id: 9, latitude: '16.4', longitude: '102.8', indoor: 0 }, sensordatavalues: [{ value_type: 'P2', value: '20' }] },
      { timestamp: new Date(now - 100e3).toISOString().slice(0, 19).replace('T', ' '), location: { id: 8, latitude: '16.5', longitude: '102.8', indoor: 1 }, sensordatavalues: [{ value_type: 'P2', value: '50' }] } ] });
  const rows = await fetchExtra({ get, sleep: async () => {}, log: () => {}, bbox: [92, 5.5, 110, 24.5], stations: [{ lat: 13.7, lon: 100.5 }], now });
  assert.deepEqual(rows.map(r => [r.id, r.v]).sort(), [['ag:1', 21.5], ['sc:9', 15]]);
});

test('updateExtra keeps one value per hour and drops old hours; extra24 needs 18 of 24 hours', () => {
  const ex = {};
  for (let h = 0; h < 20; h++) updateExtra(ex, [{ id: 'sc:1', src: 'Sensor.Community', name: 'x', lat: 1, lon: 2, v: 10 + h, t: now - h * H }], now);
  updateExtra(ex, [{ id: 'sc:1', src: 'Sensor.Community', name: 'x', lat: 1, lon: 2, v: 99, t: now }], now);   // same hour: replaced
  assert.equal(ex['sc:1'].h.length, 20);
  assert.equal(ex['sc:1'].h.at(-1)[1], 99);
  const o = extra24(ex['sc:1'], now, 3); assert.equal(o.n, 20); assert.equal(o.valid, true);
  updateExtra(ex, [], now + 60 * H); assert.equal(ex['sc:1'], undefined);
  assert.equal(extra24({ h: [[now, 5]] }, now, 3).valid, false);
});
