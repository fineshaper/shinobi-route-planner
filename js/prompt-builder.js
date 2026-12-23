/**
 * 忍び猟プロンプト生成器 ＆ AI回答ルートJSONパーサー
 * - 国土地理院DEM解析結果・候補地形テーブル(A1..An)・グリッド付き地図画像と連動
 * - ChatGPTアプリ / Geminiアプリの自由文混じり回答からも確実にルートJSONを抽出
 */

import { haversineMeters, polygonAreaHectares } from './dem-analyzer.js';

export function computeAreaSummary(areaLatLngs) {
  if (!Array.isArray(areaLatLngs) || areaLatLngs.length < 3) return null;
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const p of areaLatLngs) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  return {
    minLat,
    maxLat,
    minLng,
    maxLng,
    centerLat,
    centerLng,
    widthM: Math.round(haversineMeters(centerLat, minLng, centerLat, maxLng)),
    heightM: Math.round(haversineMeters(minLat, centerLng, maxLat, centerLng)),
    areaHa: polygonAreaHectares(areaLatLngs)
  };
}

export function buildDemMarkdownSection(demAnalysis) {
  if (!demAnalysis || !demAnalysis.stats || demAnalysis.stats.minElevationM === null) {
    return '・国土地理院DEM事前解析：未取得（等高線画像と座標から地形を読み取ってください）';
  }
  const st = demAnalysis.stats;
  const lines = [
    `・国土地理院10mメッシュDEM 事前解析データ（実測計算値）：`,
    `  - 標高帯：${st.minElevationM}m 〜 ${st.maxElevationM}m（標高差 約${st.reliefM}m）／ 平均斜度：${st.meanSlopeDeg}°`,
    `  - 朝の太陽位置（${st.morningTime} JST）：高度 ${st.morningSolar.altitudeDeg}° / 方位 ${st.morningSolar.azimuthJa}(${st.morningSolar.azimuthDeg}°)` +
      (st.sunnyAspectsMorning.length > 0
        ? ` → 尾根影にならず朝日が差す日向：${st.sunnyAspectsMorning.join('・')}`
        : ''),
    `  - 基準風向・風速：${st.windFromJa}(${st.windFromDeg}°) ${st.windSpeedMs}m/s` +
      (st.shelteredAspects.length > 0
        ? ` → 風が当たりにくい風裏シェルター斜面：${st.shelteredAspects.join('・')}`
        : '')
  ];

  if (st.steepCliffRatioPct > 0.5 && st.steepSpots.length > 0) {
    const cliffStr = st.steepSpots
      .map((s) => `(${s.lat}, ${s.lng} 斜度${s.slopeDeg}°/${s.elevationM}m)`)
      .join('、');
    lines.push(
      `  - ⚠ 38°以上の急崖・危険斜面（全体の${st.steepCliffRatioPct}%、歩行ルート回避推奨）：${cliffStr}`
    );
  }

  if (Array.isArray(demAnalysis.candidates) && demAnalysis.candidates.length > 0) {
    lines.push(
      `  - 自動抽出された実在微地形候補（添付地図画像の A1〜 ラベルと1対1対応）：`
    );
    for (const c of demAnalysis.candidates) {
      lines.push(
        `    * [${c.id}] ${c.typeJa}: (${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}) 標高${c.elevationM}m / 斜度${c.slopeDeg}° ${c.aspectJa} / ${c.note}`
      );
    }
  }
  return lines.join('\n');
}

export function buildHuntingPrompt(params, demAnalysis = null) {
  const {
    areaLatLngs = [],
    mapCenter = { lat: 34.95303, lng: 134.38677 },
    parking = null,
    memos = [],
    huntDate = '2026-12-24',
    entryTime = '06:30',
    exitTime = '14:00',
    weather = null,
    manualWeather = '',
    condSolo = true,
    condHeadshot = true,
    condAmbush = false,
    condExtra = '',
    includeDriveSaveNote = false
  } = params || {};

  const area = computeAreaSummary(areaLatLngs);
  const areaText = area
    ? `中心 (${area.centerLat.toFixed(5)}, ${area.centerLng.toFixed(5)}) / 東西約${area.widthM}m × 南北約${area.heightM}m / 面積約${area.areaHa.toFixed(1)}ha（北端:${area.maxLat.toFixed(5)}, 南端:${area.minLat.toFixed(5)}, 西端:${area.minLng.toFixed(5)}, 東端:${area.maxLng.toFixed(5)}）`
    : `地図中心 (${Number(mapCenter.lat).toFixed(5)}, ${Number(mapCenter.lng).toFixed(5)}) ※赤枠未指定`;

  const parkingText = parking
    ? `(${Number(parking.lat).toFixed(5)}, ${Number(parking.lng).toFixed(5)})`
    : '未指定（範囲外縁の林道・作業道取り付きから安全な駐車位置を提案してください）';

  const memoText =
    Array.isArray(memos) && memos.length > 0
      ? '\n・指定済みの危険地点・目印：' +
        memos
          .map((m) => `${m.label}(${Number(m.lat).toFixed(5)}, ${Number(m.lng).toFixed(5)})`)
          .join('、')
      : '';

  const conds = [];
  if (condSolo) conds.push('単独忍び猟');
  if (condHeadshot) conds.push('ヘッドショットのみ（静止個体への精密射撃前提）');
  conds.push(condAmbush ? '待ち伏せ併用あり' : '待ち伏せなし（歩き中心）');
  if (condExtra && String(condExtra).trim()) conds.push(String(condExtra).trim());

  let weatherBlock = '';
  if (weather && weather.fetched && weather.summaryText) {
    weatherBlock =
      `（Open-Meteo取得値 ${weather.locationLabel || ''}）\n` +
      `  ・前夜〜未明：${weather.nightSnow || '降雪・降雨なし'}\n` +
      weather.summaryText
        .split('\n')
        .map((l) => `  ・${l}`)
        .join('\n') +
      (manualWeather ? `\n  ・補足：${manualWeather}` : '');
  } else {
    weatherBlock = manualWeather || '未取得（上記座標の当日時間別予報を推定または検索して適用してください）';
  }

  const demSection = buildDemMarkdownSection(demAnalysis);
  const driveLine = includeDriveSaveNote
    ? '\n※ Googleドライブ書込ツールが使える環境では、`プロジェクト/忍び猟ルート作成/01_最新リクエスト・ルート/latest_route.json` にも下記JSONを保存してください。'
    : '';

  return `あなたは日本の山林における忍び猟（単独で歩いてニホンジカを探す猟）の熟練ガイドです。
添付の座標グリッド＆地形候補ラベル付き地形図画像（ある場合）および下記の国土地理院DEM地形解析データ・気象条件をもとに、実在地形に厳密に沿った忍び猟ルートを設計してください。

■ 1. 猟場・気象・条件データ
・対象範囲（赤枠）：${areaText}
・駐車位置（P）：${parkingText}${memoText}
・日程・入下山時刻：${huntDate} / 入山 ${entryTime} 〜 下山 ${exitTime}
・猟の条件：${conds.join('、')}
・時間別天気・風向予報：
${weatherBlock}
${demSection}

■ 2. 地形の読み取りルール
・主稜線・小尾根・小尾根の鼻・肩や平場・鞍部・沢・源頭部の窪を特定する（DEM抽出の A1〜 ラベルと添付画像の緯度経度目盛を積極的に活用し、存在しない尾根を創作しないこと）。
・38°以上の急崖や危険斜面は歩行ラインから外すこと。

■ 3. 鹿の居場所の絞り込みルール
・時間帯行動：夜間は採食場 → 明け方は寝屋へ移動し警戒心が強い → 午前は寝屋で休息 → 昼前後は一度起きて寝屋近くで採食 → 午後は寝屋周辺で採食開始 → 夕方は採食場へ下りる。
・寝屋になりやすい場所：小尾根の鼻、肩・平場、晴れて冷えた日の日向斜面（東尾根の影にならない斜面）、強風日は風が当たらない風裏斜面や針葉樹林内。
・風速5m/s以上の時間帯は、上昇・下降気流よりも季節風（天気予報の風向）が優先するため、風下側の風裏斜面を重点的に狙う。
・鞍部（コル）は休む場所ではなく「通り道」として扱う。

■ 4. ルート設計・安全の絶対原則
・基本は風上へ向かってアプローチし、自分の匂いが見る先の斜面へ流れないようにする。
・盛り上がった地形（平場・肩・頂上・鼻）は下からは中が見えないため、同高度の横から見るか、やや上から覗く。ただし「鹿が自分の風下にいる位置から見下ろす」配置は厳禁。
・窪や沢は下や横からでも中が見える。
・谷を挟んだ向かいの斜面を、同程度の標高から谷越しに観察できるポイントを組み込む。
・縁・尾根の肩・カーブ・下り始めなど「見える範囲が変わる手前」を停止して双眼鏡で覗くポイント（①②…）にする。
・トラバース中は上側斜面を数歩ごとに確認し、稜線の真上（スカイライン）は歩かず少し斜面側を歩く。
・早朝の移動中の鹿は深追いしない。
・人家・道路・送電線・作業道方向への射撃禁止方向（矢先・バックストップ欠如）を必ず明示し、鳥獣保護区・休猟区・銃猟禁止区域の事前確認も促す。

■ 5. 出力してほしい内容
1. ポイント（①②…）ごとの予定時刻、どこから・どの方位を・どう覗くか、なぜそこか（地形・風・日当たり・バックストップ）の簡潔な解説
2. 当日、現地で風向きが予報と違った場合のルート切り替え方針
3. **【必須：地図アプリ自動描画用JSON】** 回答の最後に必ず以下の \`\`\`json コードブロックをそのまま出力してください（キー名厳守、座標は赤枠内またはPからのアプローチ上の実在座標を小数第5位まで記載）：${driveLine}

\`\`\`json
{
  "summary": "ルートの全体戦略と狙い（1〜2文）",
  "windDirectionDeg": 315,
  "fallbackAdvice": "風向きが予報と逆だった場合の切り替え方",
  "points": [
    {
      "id": 1,
      "time": "06:50",
      "lat": 34.95195,
      "lng": 134.38720,
      "lookDeg": 335,
      "candidateRef": "A1",
      "action": "どこで止まり、どの地形をどう覗くか",
      "reason": "地形・風向・気流・日当たり・バックストップの根拠"
    }
  ],
  "noShootZones": [
    {
      "lat": 34.95285,
      "lng": 134.38885,
      "bearingDeg": 80,
      "label": "東：集落・道路方向のため射撃厳禁"
    }
  ]
}
\`\`\``;
}

function tryParseRouteCandidate(text) {
  try {
    const obj = JSON.parse(text);
    if (obj && Array.isArray(obj.points) && obj.points.length > 0) {
      return normalizeRouteObject(obj);
    }
  } catch {
    // ignore
  }
  return null;
}

export function normalizeRouteObject(raw) {
  if (!raw || !Array.isArray(raw.points) || raw.points.length === 0) {
    throw new Error('有効な points 配列を含むルートJSONが見つかりませんでした。');
  }
  const points = raw.points
    .map((p, idx) => {
      const lat = Number(p.lat ?? p.latitude);
      const lng = Number(p.lng ?? p.lon ?? p.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
      const lookRaw = Number(p.lookDeg ?? p.bearingDeg);
      return {
        id: Number(p.id) || idx + 1,
        time: String(p.time || '').trim(),
        lat: Number(lat.toFixed(6)),
        lng: Number(lng.toFixed(6)),
        lookDeg: Number.isFinite(lookRaw) ? ((lookRaw % 360) + 360) % 360 : null,
        candidateRef: p.candidateRef ? String(p.candidateRef).trim() : '',
        action: String(p.action || '').trim(),
        reason: String(p.reason || '').trim()
      };
    })
    .filter(Boolean);

  if (points.length === 0) {
    throw new Error('ルートポイントの緯度・経度が不正です。');
  }

  const noShootZones = Array.isArray(raw.noShootZones)
    ? raw.noShootZones
        .map((z) => {
          const lat = Number(z.lat ?? z.latitude);
          const lng = Number(z.lng ?? z.lon ?? z.longitude);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
          const b = Number(z.bearingDeg ?? 0);
          return {
            lat: Number(lat.toFixed(6)),
            lng: Number(lng.toFixed(6)),
            bearingDeg: Number.isFinite(b) ? ((b % 360) + 360) % 360 : 0,
            label: String(z.label || '射撃禁止方向').trim()
          };
        })
        .filter(Boolean)
    : [];

  const windDeg = Number(raw.windDirectionDeg);
  return {
    summary: String(raw.summary || '').trim(),
    windDirectionDeg: Number.isFinite(windDeg) ? ((windDeg % 360) + 360) % 360 : null,
    fallbackAdvice: String(raw.fallbackAdvice || '').trim(),
    points,
    noShootZones
  };
}

/**
 * ChatGPT / Gemini の回答全文（解説テキスト＋コードブロック混在、または生JSON）からルートJSONを抽出
 */
export function extractRouteJson(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('テキストが空です。ChatGPTやGeminiの回答をコピーしてから押してください。');
  }
  const trimmed = rawText.trim();

  // 1. そのままJSONとして解釈を試行
  const direct = tryParseRouteCandidate(trimmed);
  if (direct) return direct;

  // 2. ```json ... ``` または ``` ... ``` コードブロックを後ろ（最終出力）から優先探索
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const blocks = [];
  let match;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) blocks.push(match[1].trim());
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = tryParseRouteCandidate(blocks[i]);
    if (parsed) return parsed;
  }

  // 3. 波括弧のバランス走査で "points" を含むJSONオブジェクトを抽出
  let depth = 0;
  let startIdx = -1;
  let inString = false;
  let escaped = false;
  const candidates = [];

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) startIdx = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && startIdx !== -1) {
          const slice = trimmed.slice(startIdx, i + 1);
          if (slice.includes('"points"')) {
            candidates.push(slice);
          }
          startIdx = -1;
        }
      }
    }
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    const parsed = tryParseRouteCandidate(candidates[i]);
    if (parsed) return parsed;
  }

  throw new Error('回答テキスト内にルート用のJSON（"points"配列）が見つかりませんでした。');
}
