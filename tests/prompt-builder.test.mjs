import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHuntingPrompt, extractRouteJson } from '../js/prompt-builder.js';

test('buildHuntingPrompt embeds DEM stats, candidate IDs, and hunting rules', () => {
  const prompt = buildHuntingPrompt(
    {
      areaLatLngs: [
        { lat: 34.950, lng: 134.384 },
        { lat: 34.955, lng: 134.384 },
        { lat: 34.955, lng: 134.390 },
        { lat: 34.950, lng: 134.390 }
      ],
      parking: { lat: 34.951, lng: 134.387 },
      memos: [{ lat: 34.952, lng: 134.389, label: '人家・民家' }],
      huntDate: '2026-12-24',
      entryTime: '06:30',
      exitTime: '14:00',
      condSolo: true,
      condHeadshot: true,
      condAmbush: false,
      includeDriveSaveNote: true
    },
    {
      stats: {
        minElevationM: 210,
        maxElevationM: 385,
        reliefM: 175,
        meanSlopeDeg: 22.4,
        steepCliffRatioPct: 3.1,
        steepSpots: [{ lat: 34.953, lng: 134.385, slopeDeg: 41, elevationM: 340 }],
        morningTime: '07:30',
        morningSolar: { altitudeDeg: 14.2, azimuthDeg: 126.4, azimuthJa: '南東' },
        sunnyAspectsMorning: ['南東斜面', '南斜面'],
        windFromDeg: 315,
        windFromJa: '北西',
        windSpeedMs: 5.5,
        shelteredAspects: ['南東斜面']
      },
      candidates: [
        {
          id: 'A1',
          typeJa: '肩・平場',
          lat: 34.95312,
          lng: 134.38654,
          elevationM: 332,
          slopeDeg: 9,
          aspectJa: '南東向き',
          note: '朝日向・風裏'
        }
      ]
    }
  );

  assert.match(prompt, /\[A1\] 肩・平場/);
  assert.match(prompt, /210m 〜 385m/);
  assert.match(prompt, /風速5m\/s以上/);
  assert.match(prompt, /人家・民家/);
  assert.match(prompt, /01_最新リクエスト・ルート\/latest_route\.json/);
  assert.match(prompt, /ヘッドショットのみ/);
});

test('extractRouteJson parses raw JSON, fenced markdown, and ChatGPT/Gemini mixed prose', () => {
  const sampleJson = JSON.stringify({
    summary: 'テストルート',
    windDirectionDeg: 315,
    fallbackAdvice: '逆風時は反対回り',
    points: [
      { id: 1, time: '06:50', lat: 34.952, lng: 134.387, lookDeg: 335, action: '覗く', reason: '風上' }
    ],
    noShootZones: [
      { lat: 34.953, lng: 134.389, bearingDeg: 80, label: '人家' }
    ]
  });

  // 1. Direct JSON
  const r1 = extractRouteJson(sampleJson);
  assert.equal(r1.points.length, 1);
  assert.equal(r1.points[0].lat, 34.952);

  // 2. Markdown fenced inside conversational prose
  const mixed = `了解しました！以下の通り設計します。\n\n### 解説\n1. 朝は北西風です。\n\n\`\`\`json\n${sampleJson}\n\`\`\`\n\n安全に注意してください。`;
  const r2 = extractRouteJson(mixed);
  assert.equal(r2.summary, 'テストルート');
  assert.equal(r2.noShootZones.length, 1);

  // 3. Unfenced JSON with braces in prose before it
  const unfenced = `メモ: {風速5m}\n結果はこちら: ${sampleJson} 以上です。`;
  const r3 = extractRouteJson(unfenced);
  assert.equal(r3.points[0].lng, 134.387);

  // 4. Accepts lon alias
  const lonAlias = extractRouteJson(
    JSON.stringify({ points: [{ lat: 34.95, lon: 134.38, action: 'ok' }] })
  );
  assert.equal(lonAlias.points[0].lng, 134.38);

  // 5. Rejects empty / missing points
  assert.throws(() => extractRouteJson('ここにはJSONがありません'));
});
