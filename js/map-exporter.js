/**
 * マルチモーダルAI送信用「座標グリッド＆候補ラベル焼き込み地形図PNG」生成器
 * - 地理院タイル (std/pale) + 陰影起伏 (hillshademap) を 1024x1024 Canvas に合成
 * - オフライン等でタイルが取得できない場合は DEM標高グリッドから陰影起伏を純粋描画フォールバック
 * - 緯度経度グリッド線・座標目盛・赤枠・Pピン・危険ピン・DEM抽出候補(A1..)・風向・スケールバーを描画
 */

import {
  latLngToWorldPx,
  worldPxToLatLng,
  haversineMeters,
  degToCompass16
} from './dem-analyzer.js';

function loadImageCors(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 5500);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = url;
  });
}

function chooseTileZoom(widthM, heightM, centerLat) {
  const maxDim = Math.max(widthM, heightM, 400);
  // 1024px の Canvas に対して 1m/px〜2.5m/px 程度が等高線視認性に最適
  const targetMpp = maxDim / 780;
  const latFactor = 156543.03392804097 * Math.cos((centerLat * Math.PI) / 180);
  const idealZ = Math.round(Math.log2(latFactor / targetMpp));
  return Math.max(13, Math.min(16, idealZ));
}

function niceGridStepDeg(spanDeg) {
  const raw = spanDeg / 4.5;
  const candidates = [0.0005, 0.001, 0.002, 0.0025, 0.005, 0.01, 0.02, 0.05];
  return candidates.find((c) => c >= raw) || 0.05;
}

function drawDemFallbackBackground(ctx, size, demAnalysis, bounds, project) {
  ctx.fillStyle = '#e8ecf0';
  ctx.fillRect(0, 0, size, size);
  const grid = demAnalysis?.grid;
  const sa = demAnalysis?.slopeAspect;
  if (!grid || !grid.elevations) return;

  let minEl = Infinity, maxEl = -Infinity;
  for (let i = 0; i < grid.elevations.length; i++) {
    const z = grid.elevations[i];
    if (Number.isFinite(z)) {
      if (z < minEl) minEl = z;
      if (z > maxEl) maxEl = z;
    }
  }
  const span = Math.max(1, maxEl - minEl);

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;
  const sunAz = (315 * Math.PI) / 180;
  const sunAlt = (45 * Math.PI) / 180;

  for (let y = 0; y < size; y += 2) {
    const lat = bounds.maxLat - (y / (size - 1)) * (bounds.maxLat - bounds.minLat);
    if (lat < grid.minLat || lat > grid.maxLat) continue;
    const rf = Math.min(
      grid.rows - 1,
      Math.max(0, Math.round(((grid.maxLat - lat) / (grid.maxLat - grid.minLat)) * (grid.rows - 1)))
    );
    for (let x = 0; x < size; x += 2) {
      const lng = bounds.minLng + (x / (size - 1)) * (bounds.maxLng - bounds.minLng);
      if (lng < grid.minLng || lng > grid.maxLng) continue;
      const cf = Math.min(
        grid.cols - 1,
        Math.max(0, Math.round(((lng - grid.minLng) / (grid.maxLng - grid.minLng)) * (grid.cols - 1)))
      );
      const idx = rf * grid.cols + cf;
      const z = grid.elevations[idx];
      if (!Number.isFinite(z)) continue;

      let shade = 0.8;
      if (sa) {
        const sl = (sa.slopeDeg[idx] * Math.PI) / 180;
        const asp = (sa.aspectDeg[idx] * Math.PI) / 180;
        shade =
          0.45 +
          0.55 *
            Math.max(
              0,
              Math.sin(sunAlt) * Math.cos(sl) +
                Math.cos(sunAlt) * Math.sin(sl) * Math.cos(sunAz - asp)
            );
      }

      const norm = (z - minEl) / span;
      const isContour = Math.abs((z % 10)) < 0.8;
      const isMajorContour = Math.abs((z % 50)) < 1.2;

      let r = (225 - norm * 65) * shade;
      let g = (232 - norm * 42) * shade;
      let b = (205 - norm * 65) * shade;
      if (isMajorContour) {
        r = 120; g = 86; b = 56;
      } else if (isContour) {
        r *= 0.8; g *= 0.78; b *= 0.75;
      }

      for (let dy = 0; dy < 2 && y + dy < size; dy++) {
        for (let dx = 0; dx < 2 && x + dx < size; dx++) {
          const p = ((y + dy) * size + (x + dx)) * 4;
          data[p] = Math.max(0, Math.min(255, Math.round(r)));
          data[p + 1] = Math.max(0, Math.min(255, Math.round(g)));
          data[p + 2] = Math.max(0, Math.min(255, Math.round(b)));
          data[p + 3] = 255;
        }
      }
    }
  }
  ctx.putImageData(imgData, 0, 0);
  void project;
}

/**
 * 座標グリッド＋候補ラベル焼き込み地形図PNGを生成
 * @returns {Promise<{ blob: Blob|null, dataUrl: string, base64: string, filename: string }>}
 */
export async function generateMapContextPng(state, demAnalysis = null, size = 1024) {
  const poly = Array.isArray(state.areaLatLngs) ? state.areaLatLngs : [];
  let minLat, maxLat, minLng, maxLng;

  if (poly.length >= 3) {
    minLat = Infinity; maxLat = -Infinity; minLng = Infinity; maxLng = -Infinity;
    for (const p of poly) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lng < minLng) minLng = p.lng;
      if (p.lng > maxLng) maxLng = p.lng;
    }
    if (state.parking && Number.isFinite(state.parking.lat)) {
      minLat = Math.min(minLat, state.parking.lat);
      maxLat = Math.max(maxLat, state.parking.lat);
      minLng = Math.min(minLng, state.parking.lng);
      maxLng = Math.max(maxLng, state.parking.lng);
    }
  } else {
    const c = state.mapCenter || { lat: 34.95303, lng: 134.38677 };
    minLat = c.lat - 0.005;
    maxLat = c.lat + 0.005;
    minLng = c.lng - 0.0065;
    maxLng = c.lng + 0.0065;
  }

  // 外周24%余白（グリッドラベルやアプローチ確認用）
  const dLat = Math.max(0.003, maxLat - minLat);
  const dLng = Math.max(0.003, maxLng - minLng);
  minLat -= dLat * 0.24;
  maxLat += dLat * 0.24;
  minLng -= dLng * 0.24;
  maxLng += dLng * 0.24;

  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  const rawWidthM = haversineMeters(centerLat, minLng, centerLat, maxLng);
  const rawHeightM = haversineMeters(minLat, centerLng, maxLat, centerLng);
  const zoom = chooseTileZoom(rawWidthM, rawHeightM, centerLat);

  // Webメルカトル上で正方形表示範囲へ揃える
  const nw0 = latLngToWorldPx(maxLat, minLng, zoom);
  const se0 = latLngToWorldPx(minLat, maxLng, zoom);
  const cx = (nw0.worldX + se0.worldX) / 2;
  const cy = (nw0.worldY + se0.worldY) / 2;
  const halfSpanPx = Math.max(se0.worldX - nw0.worldX, se0.worldY - nw0.worldY) / 2;

  const minWX = cx - halfSpanPx;
  const maxWX = cx + halfSpanPx;
  const minWY = cy - halfSpanPx;
  const maxWY = cy + halfSpanPx;

  const nwGeo = worldPxToLatLng(minWX, minWY, zoom);
  const seGeo = worldPxToLatLng(maxWX, maxWY, zoom);
  const bounds = {
    minLat: seGeo.lat,
    maxLat: nwGeo.lat,
    minLng: nwGeo.lng,
    maxLng: seGeo.lng
  };

  const project = (lat, lng) => {
    const wp = latLngToWorldPx(lat, lng, zoom);
    return {
      x: ((wp.worldX - minWX) / (maxWX - minWX)) * size,
      y: ((wp.worldY - minWY) / (maxWY - minWY)) * size
    };
  };

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(0, 0, size, size);

  // 1. 地理院タイル＋陰影起伏を描画
  const minTX = Math.floor(minWX / 256);
  const maxTX = Math.floor(maxWX / 256);
  const minTY = Math.floor(minWY / 256);
  const maxTY = Math.floor(maxWY / 256);
  const baseKey = state.baseLayerKey === 'pale' ? 'pale' : 'std';
  const tileSizeOut = (256 / (maxWX - minWX)) * size;

  let loadedAnyTile = false;
  const tileJobs = [];
  for (let ty = minTY; ty <= maxTY; ty++) {
    for (let tx = minTX; tx <= maxTX; tx++) {
      tileJobs.push(
        (async () => {
          const baseImg = await loadImageCors(
            `https://cyberjapandata.gsi.go.jp/xyz/${baseKey}/${zoom}/${tx}/${ty}.png`
          );
          const shadeImg = await loadImageCors(
            `https://cyberjapandata.gsi.go.jp/xyz/hillshademap/${zoom}/${tx}/${ty}.png`
          );
          return { tx, ty, baseImg, shadeImg };
        })()
      );
    }
  }
  const tiles = await Promise.all(tileJobs);
  for (const t of tiles) {
    const dx = ((t.tx * 256 - minWX) / (maxWX - minWX)) * size;
    const dy = ((t.ty * 256 - minWY) / (maxWY - minWY)) * size;
    if (t.baseImg) {
      loadedAnyTile = true;
      ctx.globalAlpha = 1.0;
      ctx.drawImage(t.baseImg, dx, dy, tileSizeOut + 0.6, tileSizeOut + 0.6);
    }
    if (t.shadeImg) {
      ctx.globalAlpha = 0.34;
      ctx.drawImage(t.shadeImg, dx, dy, tileSizeOut + 0.6, tileSizeOut + 0.6);
      ctx.globalAlpha = 1.0;
    }
  }

  if (!loadedAnyTile) {
    drawDemFallbackBackground(ctx, size, demAnalysis, bounds, project);
  }

  // 2. 緯度経度グリッド線と目盛ラベル
  const latStep = niceGridStepDeg(bounds.maxLat - bounds.minLat);
  const lngStep = niceGridStepDeg(bounds.maxLng - bounds.minLng);
  ctx.save();
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.34)';
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 5]);
  ctx.font = 'bold 13px sans-serif';

  const startLat = Math.ceil(bounds.minLat / latStep) * latStep;
  for (let lat = startLat; lat <= bounds.maxLat; lat += latStep) {
    const pt = project(lat, bounds.minLng);
    if (pt.y < 24 || pt.y > size - 24) continue;
    ctx.beginPath();
    ctx.moveTo(0, pt.y);
    ctx.lineTo(size, pt.y);
    ctx.stroke();

    const lbl = lat.toFixed(4);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.strokeText(lbl, 6, pt.y - 4);
    ctx.fillStyle = '#0f172a';
    ctx.fillText(lbl, 6, pt.y - 4);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.34)';
  }

  const startLng = Math.ceil(bounds.minLng / lngStep) * lngStep;
  for (let lng = startLng; lng <= bounds.maxLng; lng += lngStep) {
    const pt = project(bounds.maxLat, lng);
    if (pt.x < 40 || pt.x > size - 40) continue;
    ctx.beginPath();
    ctx.moveTo(pt.x, 0);
    ctx.lineTo(pt.x, size);
    ctx.stroke();

    const lbl = lng.toFixed(4);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.strokeText(lbl, pt.x - 24, 16);
    ctx.fillStyle = '#0f172a';
    ctx.fillText(lbl, pt.x - 24, 16);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.34)';
  }
  ctx.restore();

  // 3. 対象範囲ポリゴン（赤枠）
  if (poly.length >= 3) {
    ctx.save();
    ctx.beginPath();
    poly.forEach((p, i) => {
      const pt = project(p.lat, p.lng);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(244, 63, 94, 0.10)';
    ctx.fill();
    ctx.strokeStyle = '#e11d48';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.restore();
  }

  // 4. DEM抽出候補バッジ (A1:鼻340m 等)
  if (demAnalysis && Array.isArray(demAnalysis.candidates)) {
    const colorMap = {
      NOSE: '#ea580c',
      SHOULDER: '#0284c7',
      SADDLE: '#7c3aed',
      HEADWATER_HOLLOW: '#0d9488',
      PEAK: '#475569'
    };
    const shortMap = {
      NOSE: '鼻',
      SHOULDER: '肩',
      SADDLE: '鞍',
      HEADWATER_HOLLOW: '窪',
      PEAK: '峰'
    };
    ctx.save();
    ctx.font = 'bold 12px sans-serif';
    for (const c of demAnalysis.candidates) {
      const pt = project(c.lat, c.lng);
      const col = colorMap[c.type] || '#334155';
      const label = `${c.id}:${shortMap[c.type] || ''}${c.elevationM}m`;
      const tw = ctx.measureText(label).width;
      const bw = tw + 10;
      const bh = 20;

      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
      ctx.fillRect(pt.x + 7, pt.y - bh / 2, bw, bh);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(pt.x + 7, pt.y - bh / 2, bw, bh);
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(label, pt.x + 12, pt.y + 4);
    }
    ctx.restore();
  }

  // 5. 危険・目印ピン
  if (Array.isArray(state.memos)) {
    ctx.save();
    ctx.font = 'bold 12px sans-serif';
    for (const m of state.memos) {
      const pt = project(m.lat, m.lng);
      const label = `! ${m.label}`;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(pt.x - tw / 2 - 5, pt.y - 11, tw + 10, 22);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.strokeRect(pt.x - tw / 2 - 5, pt.y - 11, tw + 10, 22);
      ctx.fillStyle = '#0f172a';
      ctx.fillText(label, pt.x - tw / 2, pt.y + 4);
    }
    ctx.restore();
  }

  // 6. 駐車位置 (P)
  if (state.parking && Number.isFinite(state.parking.lat)) {
    const pt = project(state.parking.lat, state.parking.lng);
    ctx.save();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 15, 0, Math.PI * 2);
    ctx.fillStyle = '#2563eb';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 17px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('P', pt.x, pt.y + 1);
    ctx.restore();
  }

  // 7. 右上：方位記号＋風向バッジ
  ctx.save();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
  ctx.fillRect(size - 166, 26, 150, 58);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.5)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(size - 166, 26, 150, 58);
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 14px sans-serif';
  ctx.fillText('N ↑ (真北)', size - 154, 48);
  const wFrom = demAnalysis?.stats?.windFromDeg;
  const wSpd = demAnalysis?.stats?.windSpeedMs;
  const windText = Number.isFinite(wFrom)
    ? `風: ${degToCompass16(wFrom)} ${wSpd ?? ''}m/s`
    : '風: 未取得';
  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 12px sans-serif';
  ctx.fillText(windText, size - 154, 71);
  ctx.restore();

  // 8. 左下：スケールバー＆出典表記
  const mapWidthM = haversineMeters(bounds.minLat, bounds.minLng, bounds.minLat, bounds.maxLng);
  const barMeters = mapWidthM > 2200 ? 500 : mapWidthM > 900 ? 200 : 100;
  const barPx = (barMeters / mapWidthM) * size;
  ctx.save();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
  ctx.fillRect(14, size - 52, Math.max(barPx + 24, 210), 40);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(24, size - 36);
  ctx.lineTo(24 + barPx, size - 36);
  ctx.stroke();
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 12px sans-serif';
  ctx.fillText(`${barMeters}m`, 24 + barPx + 8, size - 32);
  ctx.fillStyle = '#cbd5e1';
  ctx.font = '11px sans-serif';
  ctx.fillText('出典: 国土地理院 地形図・DEM10B', 24, size - 18);
  ctx.restore();

  // PNG出力 (CORS汚染等で失敗した場合は DEM背景で再描画して必ず成功させる)
  let dataUrl;
  try {
    dataUrl = canvas.toDataURL('image/png');
  } catch {
    drawDemFallbackBackground(ctx, size, demAnalysis, bounds, project);
    dataUrl = canvas.toDataURL('image/png');
  }

  const base64 = dataUrl.split(',')[1] || '';
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  const dateTag = String(state.huntDate || 'latest').replace(/[^0-9-]/g, '');
  return {
    blob,
    dataUrl,
    base64,
    filename: `shinobi_map_${dateTag}.png`
  };
}
