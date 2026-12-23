/**
 * 3形式エクスポーター
 * 1. GPX 1.1 (DEM標高 <ele> 付き) — YAMAP / ジオグラフィカ / Garmin 等
 * 2. 拡張 GeoJSON FeatureCollection — 将来の HyogoHunterMap ルートオーバーレイ取込用マスター形式
 * 3. HyogoHunterMap ピンJSON (schema_version: 1, "lon" キー準拠) — 既存Androidアプリ無改修で即取込可能
 */

import { destPoint, degToCompass16 } from './dem-analyzer.js';

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function circledNumber(n) {
  const map = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
  return n >= 1 && n <= map.length ? map[n - 1] : `(${n})`;
}

/**
 * 1. GPX 1.1 出力
 */
export function exportToGpx(routeData, requestState = {}, demRouteStats = null) {
  const points = Array.isArray(routeData?.points) ? routeData.points : [];
  if (points.length === 0) {
    throw new Error('出力するルートポイントがありません。');
  }
  const dateStr = requestState.huntDate || 'latest';
  const parking = requestState.parking || null;
  const checksById = new Map();
  if (demRouteStats && Array.isArray(demRouteStats.pointChecks)) {
    for (const c of demRouteStats.pointChecks) checksById.set(c.id, c);
  }

  const wpts = [];
  if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng)) {
    wpts.push(
      `  <wpt lat="${parking.lat}" lon="${parking.lng}"><name>P 駐車位置</name><sym>Parking Area</sym></wpt>`
    );
  }

  points.forEach((p, idx) => {
    const id = p.id || idx + 1;
    const chk = checksById.get(id);
    const eleTag =
      chk && chk.elevationM !== null ? `<ele>${chk.elevationM}</ele>` : '';
    const lookStr =
      typeof p.lookDeg === 'number' ? `視線:${degToCompass16(p.lookDeg)}(${p.lookDeg}°) ` : '';
    const desc = `${lookStr}${p.action || ''} / ${p.reason || ''}`.trim();
    wpts.push(
      `  <wpt lat="${p.lat}" lon="${p.lng}">${eleTag}<name>${escapeXml(
        `P${id} ${p.time || ''}`.trim()
      )}</name><desc>${escapeXml(desc)}</desc><sym>Flag, Green</sym></wpt>`
    );
  });

  if (Array.isArray(routeData.noShootZones)) {
    routeData.noShootZones.forEach((z, idx) => {
      if (!Number.isFinite(z.lat) || !Number.isFinite(z.lng)) return;
      wpts.push(
        `  <wpt lat="${z.lat}" lon="${z.lng}"><name>${escapeXml(
          `射撃厳禁${idx + 1} ${degToCompass16(z.bearingDeg || 0)}`
        )}</name><desc>${escapeXml(z.label || '射撃禁止方向')}</desc><sym>Danger</sym></wpt>`
      );
    });
  }

  const trkCoords = [];
  if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng)) {
    trkCoords.push({ lat: parking.lat, lng: parking.lng, ele: null });
  }
  points.forEach((p, idx) => {
    const id = p.id || idx + 1;
    const chk = checksById.get(id);
    trkCoords.push({
      lat: p.lat,
      lng: p.lng,
      ele: chk && chk.elevationM !== null ? chk.elevationM : null
    });
  });
  if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng) && points.length >= 2) {
    trkCoords.push({ lat: parking.lat, lng: parking.lng, ele: null });
  }

  const trkpts = trkCoords
    .map((pt) =>
      pt.ele !== null
        ? `      <trkpt lat="${pt.lat}" lon="${pt.lng}"><ele>${pt.ele}</ele></trkpt>`
        : `      <trkpt lat="${pt.lat}" lon="${pt.lng}"></trkpt>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ShinobiRoutePlannerPWA" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(`忍び猟ルート ${dateStr}`)}</name>
    <desc>${escapeXml(routeData.summary || '忍び猟ルート作成PWAで生成')}</desc>
  </metadata>
${wpts.join('\n')}
  <trk>
    <name>${escapeXml(`忍び猟ルート_${dateStr}`)}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

/**
 * 扇形（コーン）ポリゴン座標を [lng, lat] の GeoJSON 順で生成
 */
function buildConePolygonRing(lat, lng, centerBearingDeg, halfAngleDeg = 22.5, radiusM = 240, steps = 10) {
  const ring = [[Number(lng.toFixed(6)), Number(lat.toFixed(6))]];
  for (let i = 0; i <= steps; i++) {
    const b = centerBearingDeg - halfAngleDeg + (2 * halfAngleDeg * i) / steps;
    const pt = destPoint(lat, lng, b, radiusM);
    ring.push([Number(pt.lng.toFixed(6)), Number(pt.lat.toFixed(6))]);
  }
  ring.push([Number(lng.toFixed(6)), Number(lat.toFixed(6))]);
  return ring;
}

/**
 * 2. 拡張 GeoJSON FeatureCollection 出力
 */
export function exportToGeoJson(routeData, requestState = {}, demRouteStats = null) {
  const points = Array.isArray(routeData?.points) ? routeData.points : [];
  const features = [];
  const checksById = new Map();
  if (demRouteStats && Array.isArray(demRouteStats.pointChecks)) {
    for (const c of demRouteStats.pointChecks) checksById.set(c.id, c);
  }

  // 対象範囲ポリゴン
  if (Array.isArray(requestState.areaLatLngs) && requestState.areaLatLngs.length >= 3) {
    const ring = requestState.areaLatLngs.map((p) => [
      Number(p.lng.toFixed(6)),
      Number(p.lat.toFixed(6))
    ]);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push(first);
    features.push({
      type: 'Feature',
      properties: { featureType: 'hunting_area', name: '対象猟場範囲' },
      geometry: { type: 'Polygon', coordinates: [ring] }
    });
  }

  // 駐車位置 P
  const parking = requestState.parking;
  if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng)) {
    features.push({
      type: 'Feature',
      properties: { featureType: 'parking', name: '駐車位置 (P)' },
      geometry: { type: 'Point', coordinates: [Number(parking.lng.toFixed(6)), Number(parking.lat.toFixed(6))] }
    });
  }

  // ルート軌跡 LineString
  if (points.length > 0) {
    const line = [];
    if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng)) {
      line.push([Number(parking.lng.toFixed(6)), Number(parking.lat.toFixed(6))]);
    }
    points.forEach((p) => {
      line.push([Number(p.lng.toFixed(6)), Number(p.lat.toFixed(6))]);
    });
    if (parking && Number.isFinite(parking.lat) && Number.isFinite(parking.lng) && points.length >= 2) {
      line.push([Number(parking.lng.toFixed(6)), Number(parking.lat.toFixed(6))]);
    }
    features.push({
      type: 'Feature',
      properties: {
        featureType: 'route_track',
        name: `忍び猟ルート ${requestState.huntDate || ''}`.trim(),
        summary: routeData.summary || '',
        windDirectionDeg: routeData.windDirectionDeg ?? null,
        horizontalDistM: demRouteStats?.horizontalDistM ?? null,
        totalAscentM: demRouteStats?.totalAscentM ?? null
      },
      geometry: { type: 'LineString', coordinates: line }
    });
  }

  // 覗きポイント & 視線ベクトル
  points.forEach((p, idx) => {
    const id = p.id || idx + 1;
    const chk = checksById.get(id) || null;
    features.push({
      type: 'Feature',
      properties: {
        featureType: 'look_point',
        id,
        time: p.time || '',
        lookDeg: p.lookDeg ?? null,
        candidateRef: p.candidateRef || '',
        action: p.action || '',
        reason: p.reason || '',
        elevationM: chk?.elevationM ?? null,
        losVisibleM: chk?.losVisibleM ?? null,
        downhillDownwindViolation: Boolean(chk?.downhillDownwindViolation)
      },
      geometry: {
        type: 'Point',
        coordinates: [Number(p.lng.toFixed(6)), Number(p.lat.toFixed(6))]
      }
    });

    if (typeof p.lookDeg === 'number') {
      const len = chk?.losVisibleM ? Math.max(80, Math.min(220, chk.losVisibleM)) : 160;
      const target = destPoint(p.lat, p.lng, p.lookDeg, len);
      features.push({
        type: 'Feature',
        properties: {
          featureType: 'sightline',
          pointId: id,
          lookDeg: p.lookDeg,
          obstructed: Boolean(chk?.obstructed)
        },
        geometry: {
          type: 'LineString',
          coordinates: [
            [Number(p.lng.toFixed(6)), Number(p.lat.toFixed(6))],
            [Number(target.lng.toFixed(6)), Number(target.lat.toFixed(6))]
          ]
        }
      });
    }
  });

  // 射撃禁止方向（扇形ポリゴン）
  if (Array.isArray(routeData.noShootZones)) {
    routeData.noShootZones.forEach((z, idx) => {
      if (!Number.isFinite(z.lat) || !Number.isFinite(z.lng)) return;
      features.push({
        type: 'Feature',
        properties: {
          featureType: 'no_shoot_zone',
          id: idx + 1,
          bearingDeg: z.bearingDeg ?? 0,
          halfAngleDeg: 22.5,
          radiusM: 240,
          label: z.label || '射撃厳禁'
        },
        geometry: {
          type: 'Polygon',
          coordinates: [buildConePolygonRing(z.lat, z.lng, z.bearingDeg ?? 0, 22.5, 240)]
        }
      });
    });
  }

  // ユーザー配置の目印・危険ピン
  if (Array.isArray(requestState.memos)) {
    requestState.memos.forEach((m, idx) => {
      features.push({
        type: 'Feature',
        properties: {
          featureType: 'hazard_memo',
          id: idx + 1,
          label: m.label || '目印'
        },
        geometry: {
          type: 'Point',
          coordinates: [Number(m.lng.toFixed(6)), Number(m.lat.toFixed(6))]
        }
      });
    });
  }

  return {
    type: 'FeatureCollection',
    metadata: {
      schema: 'shinobi-route-geojson-v1',
      huntDate: requestState.huntDate || null,
      windDirectionDeg: routeData.windDirectionDeg ?? null,
      summary: routeData.summary || '',
      fallbackAdvice: routeData.fallbackAdvice || ''
    },
    features
  };
}

/**
 * 3. 『兵庫ハンターマップ (HyogoHunterMap)』Androidアプリ PinRepository.kt 完全準拠JSON出力
 * - schema_version: 1
 * - 必須キー: "lat", "lon" (※ lng ではなく lon)
 * - プリセットタグ一致: 駐車・入口 / 待ち場 / 境界注意 / 獣道・痕跡
 */
export function exportToHyogoHunterMapPins(routeData, requestState = {}, demRouteStats = null) {
  const now = Date.now();
  const dateTag = String(requestState.huntDate || new Date().toISOString().slice(0, 10)).replace(
    /[^0-9-]/g,
    ''
  );
  const pins = [];
  const checksById = new Map();
  if (demRouteStats && Array.isArray(demRouteStats.pointChecks)) {
    for (const c of demRouteStats.pointChecks) checksById.set(c.id, c);
  }

  // 駐車位置 (P) — 色 0xFF2563EB (4280640491)
  if (requestState.parking && Number.isFinite(requestState.parking.lat)) {
    pins.push({
      id: `shinobi-${dateTag}-parking`,
      name: `P 駐車位置 (${dateTag.slice(5)})`,
      lat: Number(requestState.parking.lat.toFixed(6)),
      lon: Number(requestState.parking.lng.toFixed(6)),
      tags: ['駐車・入口', '忍び猟'],
      memo: `忍び猟ルート起点 (${requestState.entryTime || ''}〜${requestState.exitTime || ''})`,
      color: 0xff2563eb,
      created_at: now,
      updated_at: now
    });
  }

  // 覗きポイント①〜 — タグ "待ち場" / 色 0xFF0284C7
  const points = Array.isArray(routeData?.points) ? routeData.points : [];
  points.forEach((p, idx) => {
    const id = p.id || idx + 1;
    const chk = checksById.get(id);
    const lookJa = typeof p.lookDeg === 'number' ? degToCompass16(p.lookDeg) : '指定なし';
    const memoParts = [];
    if (typeof p.lookDeg === 'number') memoParts.push(`視線: ${lookJa}(${p.lookDeg}°)`);
    if (chk && chk.elevationM !== null) memoParts.push(`標高: ${chk.elevationM}m`);
    if (chk && chk.losVisibleM !== null) {
      memoParts.push(`通視: 約${chk.losVisibleM}m${chk.obstructed ? '(遮蔽注意)' : ''}`);
    }
    if (chk && chk.downhillDownwindViolation) {
      memoParts.push('⚠ 風下見下ろし警告あり');
    }
    if (p.action) memoParts.push(`行動: ${p.action}`);
    if (p.reason) memoParts.push(`根拠: ${p.reason}`);

    pins.push({
      id: `shinobi-${dateTag}-pt-${id}`,
      name: `${circledNumber(id)} ${p.time || ''} 覗き(${lookJa})`.replace(/\s+/g, ' ').trim(),
      lat: Number(p.lat.toFixed(6)),
      lon: Number(p.lng.toFixed(6)),
      tags: ['待ち場', '忍び猟'],
      memo: memoParts.join('\n'),
      color: 0xff0284c7,
      created_at: now,
      updated_at: now
    });
  });

  // 射撃禁止方向 — タグ "境界注意" / 色 0xFFDC2626
  if (Array.isArray(routeData?.noShootZones)) {
    routeData.noShootZones.forEach((z, idx) => {
      if (!Number.isFinite(z.lat) || !Number.isFinite(z.lng)) return;
      const dirJa = degToCompass16(z.bearingDeg || 0);
      pins.push({
        id: `shinobi-${dateTag}-noshoot-${idx + 1}`,
        name: `射撃厳禁(${dirJa})`,
        lat: Number(z.lat.toFixed(6)),
        lon: Number(z.lng.toFixed(6)),
        tags: ['境界注意', '忍び猟'],
        memo: `${z.label || '射撃禁止方向'}（方位 ${z.bearingDeg ?? 0}°）`,
        color: 0xffdc2626,
        created_at: now,
        updated_at: now
      });
    });
  }

  // ユーザー登録の危険/目印ピン
  if (Array.isArray(requestState.memos)) {
    requestState.memos.forEach((m, idx) => {
      const label = String(m.label || '目印');
      const isTrace = label.includes('痕跡') || label.includes('採食');
      pins.push({
        id: `shinobi-${dateTag}-memo-${idx + 1}`,
        name: label,
        lat: Number(m.lat.toFixed(6)),
        lon: Number(m.lng.toFixed(6)),
        tags: [isTrace ? '獣道・痕跡' : '境界注意', '忍び猟'],
        memo: `忍び猟ルート作成PWAから登録 (${dateTag})`,
        color: isTrace ? 0xff15803d : 0xffdc2626,
        created_at: now,
        updated_at: now
      });
    });
  }

  return {
    schema_version: 1,
    pins
  };
}
