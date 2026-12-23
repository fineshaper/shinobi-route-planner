import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeGsiDemRgb,
  computeSlopeAspectGrid,
  computeSolarPosition,
  computeSunExposureGrid,
  computeWindShelterGrid,
  analyzeDemGrid,
  analyzeRouteOnDem
} from '../js/dem-analyzer.js';

function makeGrid(rows, cols, elevFn, dxMeters = 10, dyMeters = 10) {
  const elevations = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      elevations[r * cols + c] = elevFn(r, c);
    }
  }
  return {
    rows,
    cols,
    elevations,
    dxMeters,
    dyMeters,
    minLat: 34.950,
    maxLat: 34.950 + ((rows - 1) * dyMeters) / 111132.92,
    minLng: 134.380,
    maxLng: 134.380 + ((cols - 1) * dxMeters) / (111412.84 * Math.cos((34.95 * Math.PI) / 180))
  };
}

test('decodeGsiDemRgb handles positive, zero, negative, and nodata values', () => {
  assert.equal(decodeGsiDemRgb(0, 0, 0), 0);
  assert.equal(decodeGsiDemRgb(0, 0, 100), 1.0); // 1m
  assert.equal(decodeGsiDemRgb(0, 136, 184), 350.0); // 35000 * 0.01 = 350m
  assert.ok(Number.isNaN(decodeGsiDemRgb(128, 0, 0))); // invalid nodata
  // -1.00m => 16777216 - 100 = 16777116 => r=255, g=255, b=156
  assert.equal(decodeGsiDemRgb(255, 255, 156), -1.0);
});

test('computeSlopeAspectGrid calculates exact slope and south aspect', () => {
  // North is higher (row=0 is maxLat), descending southward at 45 degrees (10m drop per 10m cell)
  const grid = makeGrid(11, 11, (r) => 500 - r * 10, 10, 10);
  const { slopeDeg, aspectDeg } = computeSlopeAspectGrid(grid);
  const centerIdx = 5 * 11 + 5;
  assert.ok(Math.abs(slopeDeg[centerIdx] - 45) < 0.5, `expected ~45deg, got ${slopeDeg[centerIdx]}`);
  assert.ok(Math.abs(aspectDeg[centerIdx] - 180) < 0.5, `expected south(180deg), got ${aspectDeg[centerIdx]}`);
});

test('computeSolarPosition places morning sun in southeast in winter JST', () => {
  const pos = computeSolarPosition('2026-12-23', '09:00', 34.95, 134.38);
  assert.ok(pos.altitudeDeg > 10 && pos.altitudeDeg < 30, `unexpected alt: ${pos.altitudeDeg}`);
  assert.ok(pos.azimuthDeg > 120 && pos.azimuthDeg < 165, `unexpected az: ${pos.azimuthDeg}`);
});

test('computeSunExposureGrid detects ridge shadow behind tall eastern wall', () => {
  const grid = makeGrid(31, 31, (r, c) => (c >= 20 ? 300 : 100), 10, 10);
  const sa = computeSlopeAspectGrid(grid);
  const sunPos = { altitudeDeg: 25, azimuthDeg: 90 }; // due east low sun
  const { inShadow, insolation } = computeSunExposureGrid(grid, sa, sunPos);
  // Cell at col=15 is 50m west of 200m wall => shadowed
  assert.equal(inShadow[15 * 31 + 15], 1);
  assert.equal(insolation[15 * 31 + 15], 0);
  // Cell on top of plateau col=25 => sunlit
  assert.equal(inShadow[15 * 31 + 25], 0);
  assert.ok(insolation[15 * 31 + 25] > 0.2);
});

test('computeWindShelterGrid scores leeward SE slope higher than windward NW slope', () => {
  // Ridge running SW-NE: high at NW (r low, c low), dropping SE (r high, c high)
  const grid = makeGrid(25, 25, (r, c) => 400 - (r + c) * 6, 10, 10);
  const sa = computeSlopeAspectGrid(grid);
  const shelter = computeWindShelterGrid(grid, sa, 315); // NW wind -> blowing toward SE (135)
  const leeVal = shelter[12 * 25 + 12];
  const windwardShelter = computeWindShelterGrid(grid, sa, 135); // Opposite wind hits slope head-on
  const headOnVal = windwardShelter[12 * 25 + 12];
  assert.ok(leeVal > 0.6, `expected strong shelter, got ${leeVal}`);
  assert.ok(headOnVal < 0.2, `expected weak shelter, got ${headOnVal}`);
});

test('analyzeDemGrid extracts landform candidates including saddle/peak/hollow', () => {
  // Create synthetic terrain with a central saddle between north/south peaks
  const grid = makeGrid(55, 55, (r, c) => {
    const x = (c - 27) * 10;
    const y = (r - 27) * 10;
    const peakN = 120 * Math.exp(-((x) ** 2 + (y + 150) ** 2) / (2 * 70 ** 2));
    const peakS = 120 * Math.exp(-((x) ** 2 + (y - 150) ** 2) / (2 * 70 ** 2));
    const shoulder = 45 * Math.exp(-((x - 160) ** 2 + (y) ** 2) / (2 * 45 ** 2));
    const hollow = -35 * Math.exp(-((x + 140) ** 2 + (y) ** 2) / (2 * 40 ** 2));
    return 250 + peakN + peakS + shoulder + hollow;
  }, 10, 10);

  const report = analyzeDemGrid(grid, { dateStr: '2026-12-23', entryTime: '06:30', windFromDeg: 315, windSpeedMs: 6 });
  assert.ok(report.stats.minElevationM < 245);
  assert.ok(report.stats.maxElevationM > 350);
  assert.ok(report.candidates.length >= 2, `expected >=2 candidates, got ${report.candidates.length}`);
  assert.ok(report.candidates[0].id === 'A1');
});

test('analyzeRouteOnDem computes elevation gain, LoS obstruction, and downwind downhill warning', () => {
  // High ridge descending toward SE (downwind of NW 315 wind)
  const grid = makeGrid(41, 41, (r, c) => {
    const base = 400 - (r + c) * 4;
    return base;
  }, 10, 10);

  const latHigh = grid.minLat + 0.0028;
  const lngHigh = grid.minLng + 0.0008;
  const latLow = grid.minLat + 0.0008;
  const lngLow = grid.minLng + 0.0028;

  const route = {
    windDirectionDeg: 315, // NW -> downwind is 135 (SE)
    points: [
      { id: 1, time: '07:00', lat: latHigh, lng: lngHigh, lookDeg: 135, action: 'test', reason: 'test' },
      { id: 2, time: '08:00', lat: latLow, lng: lngLow, lookDeg: 315, action: 'test', reason: 'test' }
    ]
  };
  const stats = analyzeRouteOnDem(route, null, grid, 315);
  assert.ok(stats.horizontalDistM > 200);
  assert.ok(stats.totalDescentM > 20);
  assert.equal(stats.pointChecks[0].downhillDownwindViolation, true);
  assert.equal(stats.pointChecks[1].downhillDownwindViolation, false);
});
