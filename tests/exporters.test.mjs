import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exportToGpx,
  exportToGeoJson,
  exportToHyogoHunterMapPins
} from '../js/exporters.js';

const routeData = {
  summary: 'テスト忍び猟ルート',
  windDirectionDeg: 315,
  fallbackAdvice: '風向反転時は東尾根から進入',
  points: [
    { id: 1, time: '06:50', lat: 34.95195, lng: 134.38720, lookDeg: 335, action: '源頭の窪を覗く', reason: '風上' },
    { id: 2, time: '08:45', lat: 34.95325, lng: 134.38470, lookDeg: 80, action: '谷越し確認', reason: '匂い逃がし' }
  ],
  noShootZones: [
    { lat: 34.95285, lng: 134.38885, bearingDeg: 80, label: '東の集落・道路' }
  ]
};

const reqState = {
  huntDate: '2026-12-24',
  entryTime: '06:30',
  exitTime: '14:00',
  areaLatLngs: [
    { lat: 34.950, lng: 134.384 },
    { lat: 34.955, lng: 134.384 },
    { lat: 34.955, lng: 134.390 },
    { lat: 34.950, lng: 134.390 }
  ],
  parking: { lat: 34.95104, lng: 134.38793 },
  memos: [
    { lat: 34.95210, lng: 134.38910, label: '人家・民家' },
    { lat: 34.95290, lng: 134.38600, label: '鹿の痕跡' }
  ]
};

const demStats = {
  horizontalDistM: 640,
  totalAscentM: 82,
  pointChecks: [
    { id: 1, elevationM: 312, losVisibleM: 150, obstructed: false, downhillDownwindViolation: false },
    { id: 2, elevationM: 348, losVisibleM: 96, obstructed: true, downhillDownwindViolation: false }
  ]
};

test('exportToGpx outputs valid GPX 1.1 with DEM elevation and waypoints', () => {
  const gpx = exportToGpx(routeData, reqState, demStats);
  assert.match(gpx, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(gpx, /<gpx version="1\.1"/);
  assert.match(gpx, /<ele>312<\/ele>/);
  assert.match(gpx, /P 駐車位置/);
  assert.match(gpx, /射撃厳禁1/);
  assert.match(gpx, /<trkseg>/);
});

test('exportToGeoJson outputs extended FeatureCollection with sector no-shoot polygon', () => {
  const geo = exportToGeoJson(routeData, reqState, demStats);
  assert.equal(geo.type, 'FeatureCollection');
  assert.equal(geo.metadata.schema, 'shinobi-route-geojson-v1');
  const types = new Set(geo.features.map((f) => f.properties.featureType));
  assert.ok(types.has('hunting_area'));
  assert.ok(types.has('parking'));
  assert.ok(types.has('route_track'));
  assert.ok(types.has('look_point'));
  assert.ok(types.has('sightline'));
  assert.ok(types.has('no_shoot_zone'));
  assert.ok(types.has('hazard_memo'));

  const cone = geo.features.find((f) => f.properties.featureType === 'no_shoot_zone');
  assert.equal(cone.geometry.type, 'Polygon');
  assert.ok(cone.geometry.coordinates[0].length >= 10);
});

test('exportToHyogoHunterMapPins conforms strictly to Android PinRepository schema v1', () => {
  const out = exportToHyogoHunterMapPins(routeData, reqState, demStats);
  assert.equal(out.schema_version, 1);
  assert.ok(Array.isArray(out.pins));
  // 1 parking + 2 look points + 1 noShoot + 2 memos = 6
  assert.equal(out.pins.length, 6);

  for (const pin of out.pins) {
    assert.equal(typeof pin.id, 'string');
    assert.equal(typeof pin.lat, 'number');
    assert.equal(typeof pin.lon, 'number', 'HyogoHunterMap requires "lon" key');
    assert.equal('lng' in pin, false, 'must not emit "lng" key');
    assert.ok(Array.isArray(pin.tags) && pin.tags.length > 0);
  }

  const parkingPin = out.pins.find((p) => p.id.endsWith('-parking'));
  assert.ok(parkingPin.tags.includes('駐車・入口'));

  const lookPin = out.pins.find((p) => p.id.endsWith('-pt-1'));
  assert.ok(lookPin.tags.includes('待ち場'));
  assert.match(lookPin.memo, /標高: 312m/);

  const noShootPin = out.pins.find((p) => p.id.endsWith('-noshoot-1'));
  assert.ok(noShootPin.tags.includes('境界注意'));

  const tracePin = out.pins.find((p) => p.name === '鹿の痕跡');
  assert.ok(tracePin.tags.includes('獣道・痕跡'));
});
