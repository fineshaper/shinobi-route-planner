/**
 * 国土地理院 標高タイル (DEM10B / dem_png) 事前地形解析エンジン
 * - ブラウザおよび Node.js テスト環境の双方で動作する純粋 ES Module
 * - RGB標高デコード、Horn法 斜度・斜面方位、太陽軌道＋尾根影レイキャスト、
 *   強風時の風裏シェルター評価、マルチスケールTPI＋曲率による忍び猟微地形抽出、
 *   およびAIルートの谷越し通視(LoS)・風下見下ろし警告・累積標高断面算出
 */

const EARTH_RADIUS_M = 6371000;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLng = (lng2 - lng1) * DEG2RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function destPoint(lat, lng, bearingDeg, distM) {
  const b = bearingDeg * DEG2RAD;
  const lat1 = lat * DEG2RAD;
  const lng1 = lng * DEG2RAD;
  const d = distM / EARTH_RADIUS_M;
  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinD = Math.sin(d);
  const cosD = Math.cos(d);
  const lat2 = Math.asin(sinLat1 * cosD + cosLat1 * sinD * Math.cos(b));
  const lng2 =
    lng1 +
    Math.atan2(Math.sin(b) * sinD * cosLat1, cosD - sinLat1 * Math.sin(lat2));
  return { lat: lat2 * RAD2DEG, lng: lng2 * RAD2DEG };
}

export function angularDiffDeg(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

export function degToCompass16(deg) {
  if (!Number.isFinite(deg)) return '不明';
  const dirs = [
    '北', '北北東', '北東', '東北東',
    '東', '東南東', '南東', '南南東',
    '南', '南南西', '南西', '西南西',
    '西', '西北西', '北西', '北北西'
  ];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

export function degToCompass8(deg) {
  if (!Number.isFinite(deg)) return '不明';
  const dirs = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

export function polygonAreaHectares(latlngs) {
  if (!Array.isArray(latlngs) || latlngs.length < 3) return 0;
  const avgLat = latlngs.reduce((s, p) => s + p.lat, 0) / latlngs.length;
  const mLat = 111132.92;
  const mLng = 111412.84 * Math.cos(avgLat * DEG2RAD);
  let sum = 0;
  for (let i = 0; i < latlngs.length; i++) {
    const p1 = latlngs[i];
    const p2 = latlngs[(i + 1) % latlngs.length];
    sum += p1.lng * mLng * (p2.lat * mLat) - p2.lng * mLng * (p1.lat * mLat);
  }
  return Math.abs(sum / 2) / 10000;
}

export function pointInPolygon(lat, lng, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return true;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const yi = polygon[i].lat, xi = polygon[i].lng;
    const yj = polygon[j].lat, xj = polygon[j].lng;
    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-15) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function distanceToPolygonEdgeMeters(lat, lng, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 2) return Infinity;
  let minD = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i];
    const d = haversineMeters(lat, lng, p.lat, p.lng);
    if (d < minD) minD = d;
  }
  return minD;
}

export function latLngToWorldPx(lat, lng, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const worldX = ((lng + 180) / 360) * scale;
  const sinLat = Math.sin(Math.max(-85.0511, Math.min(85.0511, lat)) * DEG2RAD);
  const worldY =
    (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  const tileX = Math.floor(worldX / 256);
  const tileY = Math.floor(worldY / 256);
  const px = Math.min(255, Math.max(0, Math.floor(worldX - tileX * 256)));
  const py = Math.min(255, Math.max(0, Math.floor(worldY - tileY * 256)));
  return { worldX, worldY, tileX, tileY, px, py };
}

export function worldPxToLatLng(worldX, worldY, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const lng = (worldX / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * worldY) / scale;
  const lat = RAD2DEG * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng };
}

/**
 * 国土地理院 標高タイル (PNG) RGB値 → 標高[m] デコード
 * 無効値: (128, 0, 0) => x = 8388608 => NaN
 */
export function decodeGsiDemRgb(r, g, b) {
  if (r === 128 && g === 0 && b === 0) return NaN;
  const x = r * 65536 + g * 256 + b;
  if (x === 8388608) return NaN;
  return x < 8388608 ? x * 0.01 : (x - 16777216) * 0.01;
}

/**
 * 日本標準時 (JST, UTC+9) における太陽高度角・方位角の計算
 */
export function computeSolarPosition(dateStr, timeStr, lat, lng) {
  const [yStr, mStr, dStr] = String(dateStr || '2026-12-23').split('-');
  const [hhStr, mmStr] = String(timeStr || '08:00').split(':');
  const year = Number(yStr) || 2026;
  const month = Number(mStr) || 12;
  const day = Number(dStr) || 23;
  const jstHour = Number(hhStr) || 8;
  const jstMin = Number(mmStr) || 0;

  const startOfYearUtc = Date.UTC(year, 0, 1);
  const currentDayUtc = Date.UTC(year, month - 1, day);
  const dayOfYear = Math.floor((currentDayUtc - startOfYearUtc) / 86400000) + 1;

  const jstTotalMin = jstHour * 60 + jstMin;
  const utcHours = (jstTotalMin - 540) / 60;
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1 + (utcHours - 12) / 24);

  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  const timeOffset = eqTime + 4 * lng - 540; // JST = UTC+9 (540 min)
  const trueSolarMin = (((jstTotalMin + timeOffset) % 1440) + 1440) % 1440;
  const haDeg = trueSolarMin / 4 - 180;
  const haRad = haDeg * DEG2RAD;
  const latRad = lat * DEG2RAD;

  const sinAlt =
    Math.sin(latRad) * Math.sin(decl) +
    Math.cos(latRad) * Math.cos(decl) * Math.cos(haRad);
  const altitudeDeg = Math.asin(Math.max(-1, Math.min(1, sinAlt))) * RAD2DEG;

  const sEast = -Math.cos(decl) * Math.sin(haRad);
  const sNorth =
    Math.cos(latRad) * Math.sin(decl) -
    Math.sin(latRad) * Math.cos(decl) * Math.cos(haRad);
  const azimuthDeg = (Math.atan2(sEast, sNorth) * RAD2DEG + 360) % 360;

  return { altitudeDeg, azimuthDeg };
}

function getCellElev(elevations, rows, cols, r, c, fallback) {
  const rr = Math.max(0, Math.min(rows - 1, r));
  const cc = Math.max(0, Math.min(cols - 1, c));
  const v = elevations[rr * cols + cc];
  return Number.isFinite(v) ? v : fallback;
}

/**
 * Hornの3x3近傍法による斜度(slopeDeg)と斜面方位(aspectDeg: 北0/東90/南180/西270)の計算
 * grid: row=0 が北端(maxLat)、row=rows-1 が南端(minLat)、col=0 が西端(minLng)
 */
export function computeSlopeAspectGrid(grid) {
  const { rows, cols, elevations, dxMeters, dyMeters } = grid;
  const slopeDeg = new Float32Array(rows * cols);
  const aspectDeg = new Float32Array(rows * cols);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const z0 = elevations[idx];
      if (!Number.isFinite(z0)) {
        slopeDeg[idx] = NaN;
        aspectDeg[idx] = NaN;
        continue;
      }
      const zNW = getCellElev(elevations, rows, cols, r - 1, c - 1, z0);
      const zN = getCellElev(elevations, rows, cols, r - 1, c, z0);
      const zNE = getCellElev(elevations, rows, cols, r - 1, c + 1, z0);
      const zW = getCellElev(elevations, rows, cols, r, c - 1, z0);
      const zE = getCellElev(elevations, rows, cols, r, c + 1, z0);
      const zSW = getCellElev(elevations, rows, cols, r + 1, c - 1, z0);
      const zS = getCellElev(elevations, rows, cols, r + 1, c, z0);
      const zSE = getCellElev(elevations, rows, cols, r + 1, c + 1, z0);

      // 東方向に登る勾配 dz/dx_east
      const dzdx = (zNE + 2 * zE + zSE - (zNW + 2 * zW + zSW)) / (8 * dxMeters);
      // 北方向に登る勾配 dz/dy_north
      const dzdyNorth = (zNW + 2 * zN + zNE - (zSW + 2 * zS + zSE)) / (8 * dyMeters);

      const grad = Math.hypot(dzdx, dzdyNorth);
      slopeDeg[idx] = Math.atan(grad) * RAD2DEG;

      if (grad < 1e-6) {
        aspectDeg[idx] = 180;
      } else {
        // 下りベクトル (-dzdx, -dzdyNorth) の方位角
        aspectDeg[idx] = (Math.atan2(-dzdx, -dzdyNorth) * RAD2DEG + 360) % 360;
      }
    }
  }
  return { slopeDeg, aspectDeg };
}

/**
 * 直達日射強度(0..1)と尾根影レイキャスト(inShadow: 0 or 1)を計算
 */
export function computeSunExposureGrid(grid, slopeAspect, solarPos) {
  const { rows, cols, elevations, dxMeters, dyMeters } = grid;
  const { slopeDeg, aspectDeg } = slopeAspect;
  const insolation = new Float32Array(rows * cols);
  const inShadow = new Uint8Array(rows * cols);

  if (!solarPos || solarPos.altitudeDeg <= 1.0) {
    inShadow.fill(1);
    return { insolation, inShadow };
  }

  const altRad = solarPos.altitudeDeg * DEG2RAD;
  const azRad = solarPos.azimuthDeg * DEG2RAD;
  const tanAlt = Math.tan(altRad);
  const stepM = Math.min(dxMeters, dyMeters);
  const stepCol = (Math.sin(azRad) * stepM) / dxMeters;
  const stepRow = (-Math.cos(azRad) * stepM) / dyMeters;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const z0 = elevations[idx];
      if (!Number.isFinite(z0)) continue;

      let shadowed = false;
      let rr = r + stepRow;
      let cc = c + stepCol;
      let dist = stepM;
      while (rr >= 0 && rr <= rows - 1 && cc >= 0 && cc <= cols - 1 && dist < 1800) {
        const rInt = Math.round(rr);
        const cInt = Math.round(cc);
        const zRay = elevations[rInt * cols + cInt];
        if (Number.isFinite(zRay) && zRay > z0 + dist * tanAlt + 1.5) {
          shadowed = true;
          break;
        }
        rr += stepRow;
        cc += stepCol;
        dist += stepM;
      }

      if (shadowed) {
        inShadow[idx] = 1;
        insolation[idx] = 0;
      } else {
        const slRad = slopeDeg[idx] * DEG2RAD;
        const asRad = aspectDeg[idx] * DEG2RAD;
        const cosIncidence =
          Math.sin(altRad) * Math.cos(slRad) +
          Math.cos(altRad) * Math.sin(slRad) * Math.cos(azRad - asRad);
        insolation[idx] = Math.max(0, cosIncidence);
      }
    }
  }
  return { insolation, inShadow };
}

/**
 * 風下シェルター（風裏度 0..1）の算出
 */
export function computeWindShelterGrid(grid, slopeAspect, windFromDeg = 315) {
  const { rows, cols, elevations, dxMeters, dyMeters } = grid;
  const { slopeDeg, aspectDeg } = slopeAspect;
  const shelter = new Float32Array(rows * cols);
  const downwindDeg = (windFromDeg + 180) % 360;
  const upwindRad = windFromDeg * DEG2RAD;
  const stepM = Math.min(dxMeters, dyMeters);
  const stepCol = (Math.sin(upwindRad) * stepM) / dxMeters;
  const stepRow = (-Math.cos(upwindRad) * stepM) / dyMeters;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const z0 = elevations[idx];
      if (!Number.isFinite(z0)) continue;

      const aspectAlign =
        Math.max(0, Math.cos((aspectDeg[idx] - downwindDeg) * DEG2RAD)) *
        Math.min(1, slopeDeg[idx] / 12);

      let maxAngleRad = 0;
      let rr = r + stepRow;
      let cc = c + stepCol;
      let dist = stepM;
      while (rr >= 0 && rr <= rows - 1 && cc >= 0 && cc <= cols - 1 && dist <= 130) {
        const zUp = elevations[Math.round(rr) * cols + Math.round(cc)];
        if (Number.isFinite(zUp) && zUp > z0) {
          const ang = Math.atan2(zUp - z0, dist);
          if (ang > maxAngleRad) maxAngleRad = ang;
        }
        rr += stepRow;
        cc += stepCol;
        dist += stepM;
      }
      const ridgeBlock = Math.min(1, (maxAngleRad * RAD2DEG) / 18);
      shelter[idx] = Math.min(1, 0.55 * aspectAlign + 0.45 * ridgeBlock);
    }
  }
  return shelter;
}

export function gridRowColToLatLng(grid, r, c) {
  const lat =
    grid.rows > 1
      ? grid.maxLat - (r / (grid.rows - 1)) * (grid.maxLat - grid.minLat)
      : (grid.maxLat + grid.minLat) / 2;
  const lng =
    grid.cols > 1
      ? grid.minLng + (c / (grid.cols - 1)) * (grid.maxLng - grid.minLng)
      : (grid.maxLng + grid.minLng) / 2;
  return { lat, lng };
}

export function sampleGridElevation(grid, lat, lng) {
  if (!grid || !grid.elevations) return null;
  if (
    lat < grid.minLat ||
    lat > grid.maxLat ||
    lng < grid.minLng ||
    lng > grid.maxLng
  ) {
    return null;
  }
  const rf =
    grid.maxLat === grid.minLat
      ? 0
      : ((grid.maxLat - lat) / (grid.maxLat - grid.minLat)) * (grid.rows - 1);
  const cf =
    grid.maxLng === grid.minLng
      ? 0
      : ((lng - grid.minLng) / (grid.maxLng - grid.minLng)) * (grid.cols - 1);
  const r0 = Math.max(0, Math.min(grid.rows - 1, Math.floor(rf)));
  const r1 = Math.max(0, Math.min(grid.rows - 1, r0 + 1));
  const c0 = Math.max(0, Math.min(grid.cols - 1, Math.floor(cf)));
  const c1 = Math.max(0, Math.min(grid.cols - 1, c0 + 1));
  const dr = rf - r0;
  const dc = cf - c0;

  const z00 = grid.elevations[r0 * grid.cols + c0];
  const z01 = grid.elevations[r0 * grid.cols + c1];
  const z10 = grid.elevations[r1 * grid.cols + c0];
  const z11 = grid.elevations[r1 * grid.cols + c1];
  if (![z00, z01, z10, z11].every(Number.isFinite)) {
    const valid = [z00, z01, z10, z11].find(Number.isFinite);
    return valid !== undefined ? valid : null;
  }
  const top = z00 * (1 - dc) + z01 * dc;
  const bot = z10 * (1 - dc) + z11 * dc;
  return top * (1 - dr) + bot * dr;
}

function ringMeanElevation(grid, r, c, radiusMeters) {
  const { rows, cols, elevations, dxMeters, dyMeters } = grid;
  const rSpan = Math.max(1, Math.round(radiusMeters / dyMeters));
  const cSpan = Math.max(1, Math.round(radiusMeters / dxMeters));
  let sum = 0;
  let count = 0;
  const r2Max = radiusMeters * radiusMeters;
  const r2Min = (radiusMeters * 0.45) ** 2;
  for (let dr = -rSpan; dr <= rSpan; dr++) {
    const rr = r + dr;
    if (rr < 0 || rr >= rows) continue;
    for (let dc = -cSpan; dc <= cSpan; dc++) {
      const cc = c + dc;
      if (cc < 0 || cc >= cols) continue;
      const d2 = (dr * dyMeters) ** 2 + (dc * dxMeters) ** 2;
      if (d2 < r2Min || d2 > r2Max) continue;
      const z = elevations[rr * cols + cc];
      if (Number.isFinite(z)) {
        sum += z;
        count++;
      }
    }
  }
  return count > 0 ? sum / count : NaN;
}

/**
 * マルチスケールTPI＋直交曲率による忍び猟微地形（小尾根の鼻・肩/平場・鞍部・源頭部の窪・ピーク）の抽出
 */
export function extractHuntingLandforms(
  grid,
  slopeAspect,
  morningSun,
  windShelter,
  options = {}
) {
  const { rows, cols, elevations, dxMeters, dyMeters } = grid;
  const { slopeDeg, aspectDeg } = slopeAspect;
  const polygon = options.polygon || null;
  const minSpacingM = options.minSpacingM || 80;
  const maxCandidates = options.maxCandidates || 12;

  let minEl = Infinity;
  let maxEl = -Infinity;
  for (let i = 0; i < elevations.length; i++) {
    const z = elevations[i];
    if (Number.isFinite(z)) {
      if (z < minEl) minEl = z;
      if (z > maxEl) maxEl = z;
    }
  }
  const elSpan = Math.max(10, maxEl - minEl);

  const stepR = Math.max(2, Math.round(35 / dyMeters));
  const stepC = Math.max(2, Math.round(35 / dxMeters));
  const rawCandidates = [];

  const margin = Math.max(stepR, stepC);
  for (let r = margin; r < rows - margin; r++) {
    for (let c = margin; c < cols - margin; c++) {
      const idx = r * cols + c;
      const z0 = elevations[idx];
      if (!Number.isFinite(z0)) continue;

      const { lat, lng } = gridRowColToLatLng(grid, r, c);
      if (polygon && polygon.length >= 3) {
        const inside = pointInPolygon(lat, lng, polygon);
        if (!inside && distanceToPolygonEdgeMeters(lat, lng, polygon) > 40) {
          continue;
        }
      }

      const sl = slopeDeg[idx];
      const asp = aspectDeg[idx];
      if (!Number.isFinite(sl) || sl >= 37) continue;

      const meanSmall = ringMeanElevation(grid, r, c, 36);
      const meanLarge = ringMeanElevation(grid, r, c, 110);
      if (!Number.isFinite(meanSmall) || !Number.isFinite(meanLarge)) continue;

      const tpiSmall = z0 - meanSmall;
      const tpiLarge = z0 - meanLarge;
      const relHeight = (z0 - minEl) / elSpan;

      const dNS =
        (elevations[(r - stepR) * cols + c] + elevations[(r + stepR) * cols + c]) / 2 - z0;
      const dEW =
        (elevations[r * cols + (c - stepC)] + elevations[r * cols + (c + stepC)]) / 2 - z0;
      const dDiag1 =
        (elevations[(r - stepR) * cols + (c + stepC)] +
          elevations[(r + stepR) * cols + (c - stepC)]) /
          2 -
        z0;
      const dDiag2 =
        (elevations[(r - stepR) * cols + (c - stepC)] +
          elevations[(r + stepR) * cols + (c + stepC)]) /
          2 -
        z0;
      const saddleMetric = Math.min(dNS * dEW, dDiag1 * dDiag2);

      let nbSlopeSum = 0;
      let nbCount = 0;
      for (const [dr, dc] of [
        [-stepR, 0], [stepR, 0], [0, -stepC], [0, stepC]
      ]) {
        const sVal = slopeDeg[(r + dr) * cols + (c + dc)];
        if (Number.isFinite(sVal)) {
          nbSlopeSum += sVal;
          nbCount++;
        }
      }
      const nbSlopeMean = nbCount > 0 ? nbSlopeSum / nbCount : sl;

      const sunny = morningSun
        ? morningSun.insolation[idx] > 0.25 && !morningSun.inShadow[idx]
        : false;
      const shelterVal = windShelter ? windShelter[idx] : 0;
      const sheltered = shelterVal >= 0.48;
      const envBonus = (sunny ? 1.8 : 0) + (sheltered ? 1.8 : 0);

      // 1. 鞍部（コル：通り道）
      if (sl <= 15 && saddleMetric < -3.0 && Math.abs(tpiSmall) < 6.0) {
        rawCandidates.push({
          type: 'SADDLE',
          typeJa: '鞍部(通り道)',
          score: Math.abs(saddleMetric) * 2.2 + (15 - sl) * 0.4 + envBonus,
          lat, lng, elevationM: Math.round(z0), slopeDeg: Math.round(sl),
          aspectDeg: Math.round(asp), aspectJa: degToCompass8(asp),
          morningSunny: sunny, windSheltered: sheltered
        });
        continue;
      }

      // 2. 肩・平場（中腹〜上部の緩傾斜テラス：寝屋・採食最有力）
      if (sl <= 13.5 && nbSlopeMean - sl >= 4.5 && relHeight >= 0.28 && tpiLarge > -10) {
        rawCandidates.push({
          type: 'SHOULDER',
          typeJa: '肩・平場',
          score: (nbSlopeMean - sl) * 2.4 + envBonus * 1.4,
          lat, lng, elevationM: Math.round(z0), slopeDeg: Math.round(sl),
          aspectDeg: Math.round(asp), aspectJa: degToCompass8(asp),
          morningSunny: sunny, windSheltered: sheltered
        });
        continue;
      }

      // 3. 小尾根の鼻（凸状張り出し：寝屋候補）
      if (tpiSmall >= 2.6 && tpiLarge >= -8 && tpiLarge <= 16 && sl >= 8 && sl <= 28) {
        rawCandidates.push({
          type: 'NOSE',
          typeJa: '小尾根の鼻',
          score: tpiSmall * 2.6 + envBonus * 1.3,
          lat, lng, elevationM: Math.round(z0), slopeDeg: Math.round(sl),
          aspectDeg: Math.round(asp), aspectJa: degToCompass8(asp),
          morningSunny: sunny, windSheltered: sheltered
        });
        continue;
      }

      // 4. 源頭部の窪（上部谷頭の凹地形：風裏・寝屋・上から覗ける地形）
      if (tpiSmall <= -2.6 && relHeight >= 0.32 && sl >= 6 && sl <= 27) {
        rawCandidates.push({
          type: 'HEADWATER_HOLLOW',
          typeJa: '源頭部の窪',
          score: Math.abs(tpiSmall) * 2.5 + relHeight * 3 + envBonus * 1.3,
          lat, lng, elevationM: Math.round(z0), slopeDeg: Math.round(sl),
          aspectDeg: Math.round(asp), aspectJa: degToCompass8(asp),
          morningSunny: sunny, windSheltered: sheltered
        });
        continue;
      }

      // 5. ピーク・主稜線（見通し・基準点）
      if (tpiLarge >= 10 && tpiSmall >= 3.5 && sl <= 22) {
        rawCandidates.push({
          type: 'PEAK',
          typeJa: 'ピーク・主稜線',
          score: tpiLarge * 1.3 + tpiSmall,
          lat, lng, elevationM: Math.round(z0), slopeDeg: Math.round(sl),
          aspectDeg: Math.round(asp), aspectJa: degToCompass8(asp),
          morningSunny: sunny, windSheltered: sheltered
        });
      }
    }
  }

  rawCandidates.sort((a, b) => b.score - a.score);

  const selected = [];
  const typeCounts = { SHOULDER: 0, NOSE: 0, SADDLE: 0, HEADWATER_HOLLOW: 0, PEAK: 0 };
  const maxPerType = { SHOULDER: 4, NOSE: 4, SADDLE: 3, HEADWATER_HOLLOW: 3, PEAK: 2 };

  for (const cand of rawCandidates) {
    if (selected.length >= maxCandidates) break;
    if ((typeCounts[cand.type] || 0) >= (maxPerType[cand.type] || 3)) continue;
    const tooClose = selected.some(
      (s) => haversineMeters(s.lat, s.lng, cand.lat, cand.lng) < minSpacingM
    );
    if (tooClose) continue;
    typeCounts[cand.type] = (typeCounts[cand.type] || 0) + 1;
    selected.push(cand);
  }

  return selected.map((c, i) => {
    const tags = [];
    if (c.morningSunny) tags.push('朝日向');
    if (c.windSheltered) tags.push('風裏');
    return {
      id: `A${i + 1}`,
      type: c.type,
      typeJa: c.typeJa,
      lat: Number(c.lat.toFixed(5)),
      lng: Number(c.lng.toFixed(5)),
      elevationM: c.elevationM,
      slopeDeg: c.slopeDeg,
      aspectDeg: c.aspectDeg,
      aspectJa: `${c.aspectJa}向き`,
      morningSunny: c.morningSunny,
      windSheltered: c.windSheltered,
      note: tags.length > 0 ? tags.join('・') : '標準'
    };
  });
}

function addMinutesToTimeStr(timeStr, addMin) {
  const [h, m] = String(timeStr || '06:30').split(':').map(Number);
  const total = Math.min(23 * 60 + 59, Math.max(0, (h || 6) * 60 + (m || 30) + addMin));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * 標高グリッド全体から忍び猟ルート設計用の地形解析レポートを生成
 */
export function analyzeDemGrid(grid, options = {}) {
  const polygon = options.polygon || null;
  const dateStr = options.dateStr || '2026-12-23';
  const entryTime = options.entryTime || '06:30';
  const windFromDeg = Number.isFinite(options.windFromDeg) ? options.windFromDeg : 315;
  const windSpeedMs = Number.isFinite(options.windSpeedMs) ? options.windSpeedMs : 3.0;

  const centerLat = (grid.minLat + grid.maxLat) / 2;
  const centerLng = (grid.minLng + grid.maxLng) / 2;
  const morningTime = addMinutesToTimeStr(entryTime, 60);

  const slopeAspect = computeSlopeAspectGrid(grid);
  const morningSolar = computeSolarPosition(dateStr, morningTime, centerLat, centerLng);
  const middaySolar = computeSolarPosition(dateStr, '11:30', centerLat, centerLng);
  const morningSun = computeSunExposureGrid(grid, slopeAspect, morningSolar);
  const middaySun = computeSunExposureGrid(grid, slopeAspect, middaySolar);
  const windShelter = computeWindShelterGrid(grid, slopeAspect, windFromDeg);

  let minElevationM = Infinity;
  let maxElevationM = -Infinity;
  let slopeSum = 0;
  let validCount = 0;
  let steepCliffCount = 0;
  const sunnyAspectBins = new Float64Array(8);
  const shelterAspectBins = new Float64Array(8);
  const steepSpots = [];

  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const idx = r * grid.cols + c;
      const z = grid.elevations[idx];
      if (!Number.isFinite(z)) continue;
      const { lat, lng } = gridRowColToLatLng(grid, r, c);
      if (polygon && polygon.length >= 3 && !pointInPolygon(lat, lng, polygon)) {
        continue;
      }
      validCount++;
      if (z < minElevationM) minElevationM = z;
      if (z > maxElevationM) maxElevationM = z;
      const sl = slopeAspect.slopeDeg[idx];
      const asp = slopeAspect.aspectDeg[idx];
      if (Number.isFinite(sl)) {
        slopeSum += sl;
        if (sl >= 38) {
          steepCliffCount++;
          if (
            steepSpots.length < 4 &&
            !steepSpots.some((s) => haversineMeters(s.lat, s.lng, lat, lng) < 120)
          ) {
            steepSpots.push({
              lat: Number(lat.toFixed(5)),
              lng: Number(lng.toFixed(5)),
              slopeDeg: Math.round(sl),
              elevationM: Math.round(z)
            });
          }
        }
      }
      if (Number.isFinite(asp)) {
        const bin = Math.round((((asp % 360) + 360) % 360) / 45) % 8;
        if (morningSun.insolation[idx] > 0.25 && !morningSun.inShadow[idx]) {
          sunnyAspectBins[bin] += morningSun.insolation[idx];
        }
        if (windShelter[idx] > 0.48) {
          shelterAspectBins[bin] += windShelter[idx];
        }
      }
    }
  }

  const dirs8 = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
  const topAspects = (bins) =>
    Array.from(bins)
      .map((val, i) => ({ dir: `${dirs8[i]}斜面`, val }))
      .filter((x) => x.val > 0)
      .sort((a, b) => b.val - a.val)
      .slice(0, 2)
      .map((x) => x.dir);

  const candidates = extractHuntingLandforms(
    grid,
    slopeAspect,
    morningSun,
    windShelter,
    { polygon }
  );

  return {
    grid,
    slopeAspect,
    morningSun,
    middaySun,
    windShelter,
    stats: {
      minElevationM: Number.isFinite(minElevationM) ? Math.round(minElevationM) : null,
      maxElevationM: Number.isFinite(maxElevationM) ? Math.round(maxElevationM) : null,
      reliefM:
        Number.isFinite(minElevationM) && Number.isFinite(maxElevationM)
          ? Math.round(maxElevationM - minElevationM)
          : null,
      meanSlopeDeg: validCount > 0 ? Number((slopeSum / validCount).toFixed(1)) : null,
      steepCliffRatioPct:
        validCount > 0 ? Number(((steepCliffCount / validCount) * 100).toFixed(1)) : 0,
      steepSpots,
      morningTime,
      morningSolar: {
        altitudeDeg: Number(morningSolar.altitudeDeg.toFixed(1)),
        azimuthDeg: Number(morningSolar.azimuthDeg.toFixed(1)),
        azimuthJa: degToCompass16(morningSolar.azimuthDeg)
      },
      sunnyAspectsMorning: topAspects(sunnyAspectBins),
      windFromDeg,
      windFromJa: degToCompass16(windFromDeg),
      windSpeedMs,
      shelteredAspects: topAspects(shelterAspectBins)
    },
    candidates
  };
}

/**
 * AIが生成したルートに対してDEM上で累積標高・断面プロファイル・谷越し通視(LoS)・風下見下ろし違反を検証
 */
export function analyzeRouteOnDem(routeData, parking, grid, fallbackWindFromDeg = 315) {
  const points = Array.isArray(routeData?.points) ? routeData.points : [];
  if (points.length === 0) return null;

  const windFromDeg = Number.isFinite(Number(routeData.windDirectionDeg))
    ? Number(routeData.windDirectionDeg)
    : fallbackWindFromDeg;
  const downwindDeg = (windFromDeg + 180) % 360;

  const nodes = [];
  if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng)) {
    nodes.push({ label: 'P', lat: Number(parking.lat), lng: Number(parking.lng) });
  }
  points.forEach((p, idx) => {
    nodes.push({
      label: `${p.id || idx + 1}`,
      lat: Number(p.lat),
      lng: Number(p.lng)
    });
  });
  if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng) && points.length >= 2) {
    nodes.push({ label: 'P帰着', lat: Number(parking.lat), lng: Number(parking.lng) });
  }

  let horizontalDistM = 0;
  let dist3dM = 0;
  let totalAscentM = 0;
  let totalDescentM = 0;
  const profile = [];

  let prevZ = grid ? sampleGridElevation(grid, nodes[0].lat, nodes[0].lng) : null;
  profile.push({
    distM: 0,
    elevationM: prevZ !== null ? Math.round(prevZ) : null,
    label: nodes[0].label
  });

  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const segDist = haversineMeters(a.lat, a.lng, b.lat, b.lng);
    const steps = Math.max(1, Math.ceil(segDist / 15));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const lat = a.lat + (b.lat - a.lat) * t;
      const lng = a.lng + (b.lng - a.lng) * t;
      const stepHoriz = segDist / steps;
      horizontalDistM += stepHoriz;
      const z = grid ? sampleGridElevation(grid, lat, lng) : null;
      if (z !== null && prevZ !== null) {
        const dz = z - prevZ;
        if (dz > 0.35) totalAscentM += dz;
        else if (dz < -0.35) totalDescentM += Math.abs(dz);
        dist3dM += Math.hypot(stepHoriz, dz);
      } else {
        dist3dM += stepHoriz;
      }
      if (z !== null) prevZ = z;
      if (s === steps) {
        profile.push({
          distM: Math.round(horizontalDistM),
          elevationM: z !== null ? Math.round(z) : null,
          label: b.label
        });
      }
    }
  }

  const pointChecks = points.map((p, idx) => {
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    const zHunter = grid ? sampleGridElevation(grid, lat, lng) : null;
    const lookDeg = Number.isFinite(Number(p.lookDeg)) ? Number(p.lookDeg) : null;

    let losVisibleM = null;
    let lookVerticalDeg = null;
    let obstructed = false;

    if (grid && zHunter !== null && lookDeg !== null) {
      const eyeZ = zHunter + 1.5;
      let maxSlopeAngle = -Infinity;
      let visibleLimitM = 180;
      for (let d = 15; d <= 180; d += 12) {
        const pt = destPoint(lat, lng, lookDeg, d);
        const zTerrain = sampleGridElevation(grid, pt.lat, pt.lng);
        if (zTerrain === null) break;
        const terrainAngle = (zTerrain - eyeZ) / d;
        const deerTopAngle = (zTerrain + 0.85 - eyeZ) / d;
        if (deerTopAngle < maxSlopeAngle) {
          obstructed = true;
          visibleLimitM = d - 12;
          break;
        }
        if (terrainAngle > maxSlopeAngle) {
          maxSlopeAngle = terrainAngle;
        }
        if (d === 120) {
          lookVerticalDeg = Number((Math.atan2(zTerrain - zHunter, d) * RAD2DEG).toFixed(1));
        }
      }
      losVisibleM = Math.max(15, visibleLimitM);
      if (lookVerticalDeg === null) {
        const pt80 = destPoint(lat, lng, lookDeg, 80);
        const z80 = sampleGridElevation(grid, pt80.lat, pt80.lng);
        if (z80 !== null) {
          lookVerticalDeg = Number((Math.atan2(z80 - zHunter, 80) * RAD2DEG).toFixed(1));
        }
      }
    }

    const scentAngleDiff = lookDeg !== null ? angularDiffDeg(lookDeg, downwindDeg) : 180;
    const scentToTarget = scentAngleDiff < 38;
    const downhillDownwindViolation =
      scentToTarget && (lookVerticalDeg === null || lookVerticalDeg < -3.0);

    return {
      id: p.id || idx + 1,
      elevationM: zHunter !== null ? Math.round(zHunter) : null,
      losVisibleM,
      obstructed,
      lookVerticalDeg,
      scentToTarget,
      downhillDownwindViolation
    };
  });

  return {
    horizontalDistM: Math.round(horizontalDistM),
    dist3dM: Math.round(dist3dM),
    totalAscentM: Math.round(totalAscentM),
    totalDescentM: Math.round(totalDescentM),
    windFromDeg,
    downwindDeg,
    profile,
    pointChecks
  };
}

/**
 * ブラウザ環境用：国土地理院 標高タイル (z=14 dem_png) を取得してグリッドを構築・解析
 */
export async function fetchAndAnalyzeGsiDem(polygon, options = {}) {
  if (!Array.isArray(polygon) || polygon.length < 3) {
    throw new Error('対象範囲（3点以上のポリゴン）を先に囲んでください。');
  }
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const p of polygon) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }

  // 外周180mバッファ（尾根影および谷越し通視判定のため）
  const padLat = 180 / 111132.92;
  const avgLat = (minLat + maxLat) / 2;
  const padLng = 180 / (111412.84 * Math.cos(avgLat * DEG2RAD));
  minLat -= padLat;
  maxLat += padLat;
  minLng -= padLng;
  maxLng += padLng;

  const zoom = 14;
  const nw = latLngToWorldPx(maxLat, minLng, zoom);
  const se = latLngToWorldPx(minLat, maxLng, zoom);

  const minTileX = nw.tileX;
  const maxTileX = se.tileX;
  const minTileY = nw.tileY;
  const maxTileY = se.tileY;
  const tileCount = (maxTileX - minTileX + 1) * (maxTileY - minTileY + 1);
  if (tileCount > 25) {
    throw new Error('範囲が広すぎます（目安: 3km×3km以内にしてください）。');
  }

  const tileImageDataMap = new Map();
  const tasks = [];
  for (let ty = minTileY; ty <= maxTileY; ty++) {
    for (let tx = minTileX; tx <= maxTileX; tx++) {
      tasks.push(
        (async () => {
          const url = `https://cyberjapandata.gsi.go.jp/xyz/dem_png/${zoom}/${tx}/${ty}.png`;
          const res = await fetch(url, { mode: 'cors' });
          if (!res.ok) return;
          const blob = await res.blob();
          const bmp = await createImageBitmap(blob);
          const canvas = document.createElement('canvas');
          canvas.width = 256;
          canvas.height = 256;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(bmp, 0, 0);
          tileImageDataMap.set(`${tx}_${ty}`, ctx.getImageData(0, 0, 256, 256).data);
        })()
      );
    }
  }
  await Promise.all(tasks);
  if (tileImageDataMap.size === 0) {
    throw new Error('国土地理院DEMタイルを取得できませんでした（通信状態を確認してください）。');
  }

  const widthM = haversineMeters(avgLat, minLng, avgLat, maxLng);
  const heightM = haversineMeters(minLat, (minLng + maxLng) / 2, maxLat, (minLng + maxLng) / 2);
  const stepM = Math.max(10, Math.ceil(Math.max(widthM, heightM) / 135));
  const cols = Math.max(16, Math.min(140, Math.round(widthM / stepM) + 1));
  const rows = Math.max(16, Math.min(140, Math.round(heightM / stepM) + 1));
  const dxMeters = widthM / Math.max(1, cols - 1);
  const dyMeters = heightM / Math.max(1, rows - 1);

  const elevations = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    const lat = maxLat - (r / (rows - 1)) * (maxLat - minLat);
    for (let c = 0; c < cols; c++) {
      const lng = minLng + (c / (cols - 1)) * (maxLng - minLng);
      const wp = latLngToWorldPx(lat, lng, zoom);
      const rgba = tileImageDataMap.get(`${wp.tileX}_${wp.tileY}`);
      if (!rgba) {
        elevations[r * cols + c] = NaN;
        continue;
      }
      const pIdx = (wp.py * 256 + wp.px) * 4;
      elevations[r * cols + c] = decodeGsiDemRgb(
        rgba[pIdx],
        rgba[pIdx + 1],
        rgba[pIdx + 2]
      );
    }
  }

  const grid = {
    rows,
    cols,
    elevations,
    dxMeters,
    dyMeters,
    minLat,
    maxLat,
    minLng,
    maxLng
  };
  return analyzeDemGrid(grid, { ...options, polygon });
}

/**
 * localStorage保存用：Float32Array を除いた軽量サマリ化
 */
export function serializeDemSummary(demAnalysis) {
  if (!demAnalysis) return null;
  return {
    stats: demAnalysis.stats,
    candidates: demAnalysis.candidates
  };
}
