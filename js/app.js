import {
  degToCompass16,
  destPoint,
  fetchAndAnalyzeGsiDem,
  analyzeRouteOnDem,
  serializeDemSummary
} from './dem-analyzer.js';
import {
  computeAreaSummary,
  buildHuntingPrompt,
  extractRouteJson
} from './prompt-builder.js';
import {
  exportToGpx,
  exportToGeoJson,
  exportToHyogoHunterMapPins
} from './exporters.js';
import { generateMapContextPng } from './map-exporter.js';
import {
  loadLocalState,
  saveLocalState,
  loadGasConfig,
  saveGasConfig,
  loadGeminiDirectConfig,
  saveGeminiDirectConfig,
  isGeminiDirectConfigured,
  consumePairingHash,
  isGasConfigured,
  callGasApi,
  callGeminiDirectApi
} from './gas-client.js';

const INIT_CENTER = [34.95303, 134.38677]; // 兵庫県佐用町周辺
const INIT_ZOOM = 14;
const SHEET_SNAPS = ['snap-min', 'snap-mid', 'snap-full'];

const defaultDateStr = new Date(Date.now() + 86400000 + 9 * 3600000)
  .toISOString()
  .slice(0, 10);

const appState = {
  mode: 'pan',
  baseLayerKey: 'std',
  hillshadeVisible: true,
  hillshadeOpacity: 0.35,
  showDemMarkers: true,
  isDrawing: false,
  areaLatLngs: [],
  parking: null,
  memos: [],
  weather: {
    fetched: false,
    locationLabel: '',
    nightSnow: '',
    hourlyRows: [],
    summaryText: '',
    primaryWindDeg: 315,
    primaryWindSpeed: 3.0
  },
  demAnalysis: null, // フルオブジェクト（grid含む、メモリ保持）
  demSummary: null,  // localStorage永続化用の軽量版
  routeData: null,
  demRouteStats: null,
  lastContextPng: null,
  geminiReady: false,
  sheetSnapIdx: 1
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function circledNum(n) {
  const s = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
  return n >= 1 && n <= s.length ? s[n - 1] : String(n);
}

let toastTimer = null;
function showToast(msg, duration = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}

async function copyTextSafe(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function setSheetSnap(idx) {
  appState.sheetSnapIdx = Math.max(0, Math.min(SHEET_SNAPS.length - 1, idx));
  const sheet = $('controlSheet');
  SHEET_SNAPS.forEach((cls, i) => sheet.classList.toggle(cls, i === appState.sheetSnapIdx));
  $('sheetSnapBtn').textContent = appState.sheetSnapIdx === 2 ? '縮小' : appState.sheetSnapIdx === 0 ? '開く' : '拡大';
  setTimeout(() => map.invalidateSize(), 240);
}

function switchTab(name) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.id !== `tab-${name}`);
  });
  if (appState.sheetSnapIdx === 0) setSheetSnap(1);
}

// --- Initialize Map ---
const map = L.map('map', {
  center: INIT_CENTER,
  zoom: INIT_ZOOM,
  zoomControl: false
});
L.control.scale({ metric: true, imperial: false, position: 'bottomleft' }).addTo(map);

const gsiAttr = '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>';
const baseLayers = {
  std: L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', {
    attribution: gsiAttr,
    maxZoom: 18,
    crossOrigin: 'anonymous'
  }),
  pale: L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
    attribution: gsiAttr,
    maxZoom: 18,
    crossOrigin: 'anonymous'
  }),
  photo: L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg', {
    attribution: gsiAttr,
    maxZoom: 18,
    crossOrigin: 'anonymous'
  })
};
const hillshadeLayer = L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/hillshademap/{z}/{x}/{y}.png', {
  attribution: gsiAttr,
  maxZoom: 16,
  opacity: appState.hillshadeOpacity,
  crossOrigin: 'anonymous'
});

baseLayers.std.addTo(map);
hillshadeLayer.addTo(map);

let areaPolygon = null;
let tempPolyline = null;
let parkingMarker = null;
let userGpsCircle = null;
const memoLayer = L.layerGroup().addTo(map);
const demLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);

// --- Persistence Helpers ---
function buildCurrentParams() {
  return {
    areaLatLngs: appState.areaLatLngs.map((p) => ({ lat: p.lat, lng: p.lng })),
    mapCenter: { lat: map.getCenter().lat, lng: map.getCenter().lng },
    parking: appState.parking,
    memos: appState.memos,
    huntDate: $('huntDate').value || defaultDateStr,
    entryTime: $('entryTime').value || '06:30',
    exitTime: $('exitTime').value || '14:00',
    weather: appState.weather,
    manualWeather: $('manualWeather').value.trim(),
    condSolo: $('condSolo').checked,
    condHeadshot: $('condHeadshot').checked,
    condAmbush: $('condAmbush').checked,
    condExtra: $('condExtra').value.trim(),
    includeDriveSaveNote: $('condDriveNote').checked,
    baseLayerKey: appState.baseLayerKey
  };
}

function persistLocal() {
  const params = buildCurrentParams();
  saveLocalState({
    ...params,
    demSummary: appState.demSummary,
    routeData: appState.routeData,
    savedAt: new Date().toISOString()
  });
}

function updateSummariesAndPrompt() {
  const area = computeAreaSummary(appState.areaLatLngs);
  $('cardAreaSummary').textContent = area
    ? `約${area.areaHa.toFixed(1)}ha (${area.widthM}×${area.heightM}m)`
    : '未指定';
  $('cardParkingSummary').textContent = appState.parking
    ? `${appState.parking.lat.toFixed(4)}, ${appState.parking.lng.toFixed(4)}`
    : '未指定';

  const memoRow = $('memoSummaryRow');
  if (appState.memos.length > 0) {
    memoRow.classList.remove('hidden');
    memoRow.textContent = `危険/目印 (${appState.memos.length}): ${appState.memos.map((m) => m.label).join('、')}`;
  } else {
    memoRow.classList.add('hidden');
  }

  const promptMd = buildHuntingPrompt(buildCurrentParams(), appState.demAnalysis || appState.demSummary);
  $('promptOutput').value = promptMd;
  persistLocal();
}

// --- Map Rendering ---
function renderAreaPolygon() {
  if (areaPolygon) {
    map.removeLayer(areaPolygon);
    areaPolygon = null;
  }
  if (appState.areaLatLngs.length >= 3) {
    areaPolygon = L.polygon(appState.areaLatLngs, {
      color: '#f43f5e',
      weight: 3,
      fillColor: '#f43f5e',
      fillOpacity: 0.12
    }).addTo(map);
  }
}

function renderParkingMarker() {
  if (parkingMarker) {
    map.removeLayer(parkingMarker);
    parkingMarker = null;
  }
  if (!appState.parking) return;
  const icon = L.divIcon({
    className: '',
    html: '<div class="marker-parking">P</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });
  parkingMarker = L.marker([appState.parking.lat, appState.parking.lng], { icon })
    .bindPopup(`<strong>駐車位置 (P)</strong><br>${appState.parking.lat.toFixed(5)}, ${appState.parking.lng.toFixed(5)}`)
    .addTo(map);
}

function renderMemoMarkers() {
  memoLayer.clearLayers();
  for (const m of appState.memos) {
    const icon = L.divIcon({
      className: '',
      html: `<div class="marker-memo">! ${escapeHtml(m.label)}</div>`,
      iconSize: [null, 22],
      iconAnchor: [12, 11]
    });
    L.marker([m.lat, m.lng], { icon })
      .bindPopup(`<strong>${escapeHtml(m.label)}</strong><br>${m.lat.toFixed(5)}, ${m.lng.toFixed(5)}`)
      .addTo(memoLayer);
  }
}

function renderDemCandidates() {
  demLayer.clearLayers();
  const src = appState.demAnalysis || appState.demSummary;
  const box = $('demSummaryBox');
  if (!src || !src.stats || src.stats.minElevationM === null) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const st = src.stats;
  $('demElevStat').textContent = `${st.minElevationM}〜${st.maxElevationM}m / ${st.meanSlopeDeg}°`;
  const sunTxt = st.sunnyAspectsMorning?.length ? st.sunnyAspectsMorning[0] : '-';
  const shTxt = st.shelteredAspects?.length ? st.shelteredAspects[0] : '-';
  $('demAspectStat').textContent = `${sunTxt} / ${shTxt}`;

  const shortMap = {
    NOSE: '鼻',
    SHOULDER: '肩',
    SADDLE: '鞍',
    HEADWATER_HOLLOW: '窪',
    PEAK: '峰'
  };

  const listEl = $('demCandidatesList');
  const cands = Array.isArray(src.candidates) ? src.candidates : [];
  listEl.innerHTML = cands
    .map(
      (c) => `
      <button type="button" class="cand-item" data-lat="${c.lat}" data-lng="${c.lng}">
        <span><strong>[${escapeHtml(c.id)}]</strong> ${escapeHtml(c.typeJa)} <span style="color:#94a3b8;">${c.elevationM}m/${c.slopeDeg}°</span></span>
        <span class="badge ${c.morningSunny ? 'amber' : 'sky'}">${escapeHtml(c.note)}</span>
      </button>`
    )
    .join('');

  listEl.querySelectorAll('.cand-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      map.setView([Number(btn.dataset.lat), Number(btn.dataset.lng)], 16);
      setSheetSnap(0);
    });
  });

  if (!appState.showDemMarkers) return;
  for (const c of cands) {
    const icon = L.divIcon({
      className: '',
      html: `<div class="marker-dem ${escapeHtml(c.type)}">${escapeHtml(c.id)}:${shortMap[c.type] || ''}${c.elevationM}m</div>`,
      iconSize: [null, 20],
      iconAnchor: [14, 10]
    });
    L.marker([c.lat, c.lng], { icon })
      .bindPopup(
        `<strong>[${escapeHtml(c.id)}] ${escapeHtml(c.typeJa)}</strong><br>` +
          `標高: ${c.elevationM}m / 斜度: ${c.slopeDeg}° (${escapeHtml(c.aspectJa)})<br>` +
          `判定: ${escapeHtml(c.note)}<br>` +
          `座標: ${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}`
      )
      .addTo(demLayer);
  }
}

function buildConeLatLngs(lat, lng, bearingDeg, halfDeg = 22.5, radiusM = 240) {
  const pts = [[lat, lng]];
  const steps = 10;
  for (let i = 0; i <= steps; i++) {
    const b = bearingDeg - halfDeg + (2 * halfDeg * i) / steps;
    const d = destPoint(lat, lng, b, radiusM);
    pts.push([d.lat, d.lng]);
  }
  return pts;
}

function renderElevationChart(stats) {
  const wrap = $('elevChartWrap');
  const svg = $('elevChartSvg');
  if (!stats || !Array.isArray(stats.profile)) {
    wrap.classList.add('hidden');
    return;
  }
  const valid = stats.profile.filter((p) => Number.isFinite(p.elevationM));
  if (valid.length < 2) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  const maxDist = Math.max(1, valid[valid.length - 1].distM);
  const minEl = Math.min(...valid.map((p) => p.elevationM)) - 10;
  const maxEl = Math.max(...valid.map((p) => p.elevationM)) + 10;
  const elSpan = Math.max(10, maxEl - minEl);

  const W = 360, H = 88, padL = 32, padR = 12, padT = 10, padB = 18;
  const xOf = (d) => padL + (d / maxDist) * (W - padL - padR);
  const yOf = (z) => padT + (1 - (z - minEl) / elSpan) * (H - padT - padB);

  const linePts = valid.map((p) => `${xOf(p.distM).toFixed(1)},${yOf(p.elevationM).toFixed(1)}`).join(' ');
  const areaPts = `${xOf(valid[0].distM).toFixed(1)},${H - padB} ${linePts} ${xOf(valid[valid.length - 1].distM).toFixed(1)},${H - padB}`;

  const dots = valid
    .map(
      (p) =>
        `<circle cx="${xOf(p.distM).toFixed(1)}" cy="${yOf(p.elevationM).toFixed(1)}" r="2.8" fill="#10b981" />` +
        `<text x="${xOf(p.distM).toFixed(1)}" y="${H - 4}" fill="#94a3b8" font-size="8" text-anchor="middle">${escapeHtml(p.label)}</text>`
    )
    .join('');

  svg.innerHTML =
    `<polygon points="${areaPts}" fill="rgba(16,185,129,0.22)" />` +
    `<polyline points="${linePts}" fill="none" stroke="#10b981" stroke-width="2" />` +
    `<text x="2" y="${padT + 4}" fill="#94a3b8" font-size="8">${Math.round(maxEl)}m</text>` +
    `<text x="2" y="${H - padB}" fill="#94a3b8" font-size="8">${Math.round(minEl)}m</text>` +
    dots;
}

function renderRoute(data, fitMap = true) {
  routeLayer.clearLayers();
  const points = Array.isArray(data?.points) ? data.points : [];
  if (points.length === 0) return;

  appState.routeData = data;
  const fallbackWind = appState.weather?.primaryWindDeg ?? 315;
  const stats = analyzeRouteOnDem(
    data,
    appState.parking,
    appState.demAnalysis?.grid || null,
    fallbackWind
  );
  appState.demRouteStats = stats;

  const checkById = new Map();
  if (stats?.pointChecks) {
    for (const c of stats.pointChecks) checkById.set(c.id, c);
  }

  // ルート線（P → ①… → P）
  const trackCoords = [];
  if (appState.parking) trackCoords.push([appState.parking.lat, appState.parking.lng]);
  points.forEach((p) => trackCoords.push([p.lat, p.lng]));
  if (appState.parking && points.length >= 2) trackCoords.push([appState.parking.lat, appState.parking.lng]);
  L.polyline(trackCoords, { color: '#10b981', weight: 4, opacity: 0.92 }).addTo(routeLayer);

  // 覗きポイント & 視線ライン
  const warnings = [];
  points.forEach((p, idx) => {
    const id = p.id || idx + 1;
    const chk = checkById.get(id);
    const hasWarn = Boolean(chk?.downhillDownwindViolation);
    if (hasWarn) {
      warnings.push(`ポイント${circledNum(id)}: 風下方向への見下ろし配置の疑い（匂い発覚リスク）`);
    } else if (chk?.obstructed) {
      warnings.push(`ポイント${circledNum(id)}: 視線方向の約${chk.losVisibleM}m先に尾根・地形遮蔽あり`);
    }

    const icon = L.divIcon({
      className: '',
      html: `<div class="marker-route-pt ${hasWarn ? 'warn' : ''}">${escapeHtml(id)}</div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14]
    });
    const elTxt = chk?.elevationM != null ? ` / 標高${chk.elevationM}m` : '';
    const losTxt = chk?.losVisibleM != null ? `<br>通視: 約${chk.losVisibleM}m${chk.obstructed ? ' (手前遮蔽注意)' : ''}` : '';
    L.marker([p.lat, p.lng], { icon })
      .bindPopup(
        `<strong>${circledNum(id)} ${escapeHtml(p.time || '')}${elTxt}</strong>${losTxt}` +
          `<div style="margin-top:4px;">${escapeHtml(p.action || '')}</div>` +
          `<div style="margin-top:3px;color:#334155;">${escapeHtml(p.reason || '')}</div>`
      )
      .addTo(routeLayer);

    if (typeof p.lookDeg === 'number') {
      const len = chk?.losVisibleM ? Math.max(80, Math.min(200, chk.losVisibleM)) : 160;
      const dst = destPoint(p.lat, p.lng, p.lookDeg, len);
      L.polyline([[p.lat, p.lng], [dst.lat, dst.lng]], {
        color: hasWarn ? '#f59e0b' : '#38bdf8',
        weight: 2.6,
        dashArray: '5, 4'
      }).addTo(routeLayer);
    }
  });

  // 射撃禁止方向の赤色扇形コーン（±22.5°）
  if (Array.isArray(data.noShootZones)) {
    for (const z of data.noShootZones) {
      if (!Number.isFinite(z.lat) || !Number.isFinite(z.lng)) continue;
      const cone = buildConeLatLngs(z.lat, z.lng, Number(z.bearingDeg || 0), 22.5, 240);
      L.polygon(cone, {
        color: '#ef4444',
        weight: 2,
        dashArray: '4, 4',
        fillColor: '#ef4444',
        fillOpacity: 0.22
      })
        .bindPopup(`<strong style="color:#b91c1c;">射撃厳禁方向</strong><br>${escapeHtml(z.label || '')}`)
        .addTo(routeLayer);
    }
  }

  if (fitMap && trackCoords.length >= 2) {
    map.fitBounds(L.latLngBounds(trackCoords).pad(0.28));
  }

  // UI更新
  $('routeEmptyHint').classList.add('hidden');
  $('routeResultWrap').classList.remove('hidden');

  const km = stats ? (stats.horizontalDistM / 1000).toFixed(2) : '0.00';
  const asc = stats && stats.totalAscentM > 0 ? ` / 登り+${stats.totalAscentM}m` : '';
  $('routeMetricsText').textContent = `${km} km${asc}`;

  const sumEl = $('routeSummaryText');
  if (data.summary) {
    sumEl.textContent = data.summary;
    sumEl.classList.remove('hidden');
  } else {
    sumEl.classList.add('hidden');
  }

  const warnBox = $('routeWarningsBox');
  if (warnings.length > 0) {
    warnBox.innerHTML = warnings.map((w) => `⚠ ${escapeHtml(w)}`).join('<br>');
    warnBox.classList.remove('hidden');
  } else {
    warnBox.classList.add('hidden');
  }

  renderElevationChart(stats);

  const listEl = $('routePointsList');
  listEl.innerHTML = points
    .map((p, idx) => {
      const id = p.id || idx + 1;
      const chk = checkById.get(id);
      const lookBadge =
        typeof p.lookDeg === 'number'
          ? `<span class="badge sky">視線:${degToCompass16(p.lookDeg)}</span>`
          : '';
      const elevBadge =
        chk?.elevationM != null ? `<span class="badge emerald">${chk.elevationM}m</span>` : '';
      const warnBadge = chk?.downhillDownwindViolation
        ? `<span class="badge red">風下見下ろし注意</span>`
        : chk?.obstructed
        ? `<span class="badge amber">通視${chk.losVisibleM}m</span>`
        : '';
      return `
        <button type="button" class="route-item ${chk?.downhillDownwindViolation ? 'warn-border' : ''}" data-lat="${p.lat}" data-lng="${p.lng}">
          <div class="route-item-head">
            <span class="pt-num">${escapeHtml(id)}</span>
            <strong>${escapeHtml(p.time || '')}</strong>
            ${lookBadge}${elevBadge}${warnBadge}
          </div>
          <div style="font-size:12px;color:#e2e8f0;font-weight:600;">${escapeHtml(p.action || '')}</div>
          <div style="font-size:11px;color:#94a3b8;">${escapeHtml(p.reason || '')}</div>
        </button>`;
    })
    .join('');

  listEl.querySelectorAll('.route-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      map.setView([Number(btn.dataset.lat), Number(btn.dataset.lng)], 16);
      setSheetSnap(0);
    });
  });

  const fbCard = $('fallbackAdviceCard');
  if (data.fallbackAdvice) {
    $('fallbackAdviceText').textContent = data.fallbackAdvice;
    fbCard.classList.remove('hidden');
  } else {
    fbCard.classList.add('hidden');
  }

  persistLocal();
}

// --- Mode & Touch Drawing ---
function setMode(mode) {
  appState.mode = mode;
  const mapEl = $('map');
  const banner = $('modeBanner');
  const memoBar = $('memoPresetBar');

  document.querySelectorAll('.mode-btn[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  mapEl.classList.toggle('drawing-active', mode === 'drawArea');
  mapEl.classList.toggle('crosshair-active', mode === 'placeParking' || mode === 'placeMemo');
  memoBar.classList.toggle('hidden', mode !== 'placeMemo');

  if (mode === 'drawArea') {
    map.dragging.disable();
    banner.textContent = '指またはマウスでなぞって猟場の範囲を囲んでください';
    banner.classList.remove('hidden');
  } else if (mode === 'placeParking') {
    map.dragging.enable();
    banner.textContent = '駐車位置 (P) をタップしてください';
    banner.classList.remove('hidden');
  } else if (mode === 'placeMemo') {
    map.dragging.enable();
    banner.classList.add('hidden');
  } else {
    map.dragging.enable();
    banner.classList.add('hidden');
  }
}

document.querySelectorAll('.mode-btn[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

document.querySelectorAll('.memo-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('memoLabelInput').value = btn.dataset.label;
  });
});

const mapContainer = map.getContainer();
function pointerLatLng(e) {
  const rect = mapContainer.getBoundingClientRect();
  const touch = e.touches && e.touches[0];
  const cx = touch ? touch.clientX : e.clientX;
  const cy = touch ? touch.clientY : e.clientY;
  return map.containerPointToLatLng(L.point(cx - rect.left, cy - rect.top));
}

function onDrawStart(e) {
  if (appState.mode !== 'drawArea') return;
  if (e.target.closest('.map-toolbar-wrap') || e.target.closest('.map-right-stack') || e.target.closest('.leaflet-control')) {
    return;
  }
  e.preventDefault();
  appState.isDrawing = true;
  appState.areaLatLngs = [pointerLatLng(e)];
  if (areaPolygon) { map.removeLayer(areaPolygon); areaPolygon = null; }
  if (tempPolyline) map.removeLayer(tempPolyline);
  tempPolyline = L.polyline(appState.areaLatLngs, { color: '#f43f5e', weight: 3, dashArray: '6, 4' }).addTo(map);
}

function onDrawMove(e) {
  if (!appState.isDrawing || appState.mode !== 'drawArea') return;
  e.preventDefault();
  const ll = pointerLatLng(e);
  const last = appState.areaLatLngs[appState.areaLatLngs.length - 1];
  if (!last || map.latLngToContainerPoint(last).distanceTo(map.latLngToContainerPoint(ll)) > 6) {
    appState.areaLatLngs.push(ll);
    tempPolyline.setLatLngs(appState.areaLatLngs);
  }
}

function onDrawEnd() {
  if (!appState.isDrawing) return;
  appState.isDrawing = false;
  if (tempPolyline) { map.removeLayer(tempPolyline); tempPolyline = null; }
  if (appState.areaLatLngs.length >= 3) {
    renderAreaPolygon();
    appState.demAnalysis = null;
    appState.demSummary = null;
    renderDemCandidates();
    updateSummariesAndPrompt();
    showToast('範囲を囲みました（自動でDEM解析も可能です）');
    setMode('pan');
  } else {
    appState.areaLatLngs = [];
  }
}

mapContainer.addEventListener('mousedown', onDrawStart);
window.addEventListener('mousemove', onDrawMove);
window.addEventListener('mouseup', onDrawEnd);
mapContainer.addEventListener('touchstart', onDrawStart, { passive: false });
window.addEventListener('touchmove', onDrawMove, { passive: false });
window.addEventListener('touchend', onDrawEnd);

map.on('click', (e) => {
  if (appState.mode === 'placeParking') {
    appState.parking = { lat: Number(e.latlng.lat.toFixed(6)), lng: Number(e.latlng.lng.toFixed(6)) };
    renderParkingMarker();
    updateSummariesAndPrompt();
    setMode('pan');
    showToast('駐車位置 (P) を設定しました');
  } else if (appState.mode === 'placeMemo') {
    const label = $('memoLabelInput').value.trim() || '目印';
    appState.memos.push({ lat: Number(e.latlng.lat.toFixed(6)), lng: Number(e.latlng.lng.toFixed(6)), label });
    renderMemoMarkers();
    updateSummariesAndPrompt();
    showToast(`「${label}」を追加しました`);
  }
});

$('clearDrawingsBtn').addEventListener('click', () => {
  appState.areaLatLngs = [];
  appState.parking = null;
  appState.memos = [];
  appState.demAnalysis = null;
  appState.demSummary = null;
  renderAreaPolygon();
  renderParkingMarker();
  renderMemoMarkers();
  renderDemCandidates();
  updateSummariesAndPrompt();
  showToast('範囲とピンを消去しました');
});

// --- Layer Controls, GPS & Search ---
$('toggleLayersBtn').addEventListener('click', () => {
  $('layerPopover').classList.toggle('hidden');
});

$('toggleDemMarkersBtn').addEventListener('click', () => {
  appState.showDemMarkers = !appState.showDemMarkers;
  $('toggleDemMarkersBtn').classList.toggle('active', appState.showDemMarkers);
  $('demOverlayToggle').checked = appState.showDemMarkers;
  renderDemCandidates();
});

$('demOverlayToggle').addEventListener('change', (e) => {
  appState.showDemMarkers = e.target.checked;
  $('toggleDemMarkersBtn').classList.toggle('active', appState.showDemMarkers);
  renderDemCandidates();
});

document.querySelectorAll('.base-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.base;
    if (key === appState.baseLayerKey) return;
    map.removeLayer(baseLayers[appState.baseLayerKey]);
    baseLayers[key].addTo(map);
    if (appState.hillshadeVisible) hillshadeLayer.bringToFront();
    appState.baseLayerKey = key;
    document.querySelectorAll('.base-btn').forEach((b) => b.classList.toggle('active', b.dataset.base === key));
    persistLocal();
  });
});

$('hillshadeToggle').addEventListener('change', (e) => {
  appState.hillshadeVisible = e.target.checked;
  if (appState.hillshadeVisible) { hillshadeLayer.addTo(map); hillshadeLayer.bringToFront(); }
  else map.removeLayer(hillshadeLayer);
});

$('hillshadeOpacity').addEventListener('input', (e) => {
  appState.hillshadeOpacity = Number(e.target.value) / 100;
  hillshadeLayer.setOpacity(appState.hillshadeOpacity);
});

map.on('zoomend', () => {
  $('zoomBadge').textContent = `Z${map.getZoom()}`;
});

$('locateBtn').addEventListener('click', () => {
  if (!navigator.geolocation) {
    showToast('この端末はGPS測位に対応していません');
    return;
  }
  showToast('現在地を取得中...');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      map.setView([latitude, longitude], 15);
      if (userGpsCircle) map.removeLayer(userGpsCircle);
      userGpsCircle = L.circle([latitude, longitude], {
        radius: Math.max(15, accuracy || 20),
        color: '#38bdf8',
        fillColor: '#38bdf8',
        fillOpacity: 0.18,
        weight: 2
      }).addTo(map);
      showToast(`現在地へ移動しました（誤差 ±${Math.round(accuracy || 0)}m）`);
    },
    () => showToast('位置情報の取得が許可されていません'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

$('searchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('searchInput').value.trim();
  if (!q) return;
  const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (m) {
    map.setView([parseFloat(m[1]), parseFloat(m[2])], 14);
    showToast('指定座標へ移動しました');
    return;
  }
  try {
    const res = await fetch(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(q)}`);
    const results = await res.json();
    if (Array.isArray(results) && results.length > 0) {
      const [lng, lat] = results[0].geometry.coordinates;
      map.setView([lat, lng], 14);
      showToast(`「${results[0].properties.title || q}」へ移動しました`);
    } else {
      showToast('場所が見つかりませんでした');
    }
  } catch {
    showToast('地名検索に接続できません（オフライン中）');
  }
});

// --- Weather Fetch (Open-Meteo) ---
async function fetchWeather(silent = false) {
  const area = computeAreaSummary(appState.areaLatLngs);
  const lat = area ? area.centerLat : appState.parking ? appState.parking.lat : map.getCenter().lat;
  const lng = area ? area.centerLng : appState.parking ? appState.parking.lng : map.getCenter().lng;
  const dateStr = $('huntDate').value || defaultDateStr;
  const prevDateStr = new Date(new Date(`${dateStr}T00:00:00`).getTime() - 86400000)
    .toISOString()
    .slice(0, 10);

  $('fetchWeatherBtn').disabled = true;
  $('weatherStatusMsg').textContent = 'Open-Meteoから予報取得中...';
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}` +
      `&hourly=temperature_2m,precipitation,snowfall,wind_speed_10m,wind_direction_10m` +
      `&wind_speed_unit=ms&timezone=Asia%2FTokyo&start_date=${prevDateStr}&end_date=${dateStr}`;
    const res = await fetch(url);
    const data = await res.json();
    const h = data.hourly;
    let nightSnow = 0;
    let nightPrecip = 0;
    const rows = [];
    for (let i = 0; i < h.time.length; i++) {
      const t = h.time[i];
      const dPart = t.slice(0, 10);
      const hr = parseInt(t.slice(11, 13), 10);
      if ((dPart === prevDateStr && hr >= 20) || (dPart === dateStr && hr <= 5)) {
        nightSnow += Number(h.snowfall[i] || 0);
        nightPrecip += Number(h.precipitation[i] || 0);
      }
      if (dPart === dateStr && hr >= 5 && hr <= 16) {
        const wDeg = Number(h.wind_direction_10m[i] || 0);
        rows.push({
          hr,
          hour: `${String(hr).padStart(2, '0')}:00`,
          temp: Number(h.temperature_2m[i]).toFixed(1),
          windDeg: wDeg,
          windSpeed: Number(h.wind_speed_10m[i]).toFixed(1),
          windDir: degToCompass16(wDeg),
          precip: Number(h.precipitation[i] || 0).toFixed(1),
          snow: Number(h.snowfall[i] || 0).toFixed(1)
        });
      }
    }
    const nightSnowText =
      nightSnow > 0.1
        ? `前夜〜未明に降雪あり(計${nightSnow.toFixed(1)}cm)`
        : nightPrecip > 0.2
        ? `前夜〜未明に降雨あり(計${nightPrecip.toFixed(1)}mm)`
        : '前夜〜未明の降雪・降雨なし';

    const refRow = rows.find((r) => r.hr >= 8) || rows[0] || { windDeg: 315, windSpeed: '3.0' };
    const filtered = rows.filter((_, i) => i % 2 === 0);
    appState.weather = {
      fetched: true,
      locationLabel: `(${lat.toFixed(4)}, ${lng.toFixed(4)})`,
      nightSnow: nightSnowText,
      hourlyRows: filtered,
      primaryWindDeg: refRow.windDeg,
      primaryWindSpeed: Number(refRow.windSpeed),
      summaryText: filtered
        .map((r) => `${r.hour}: ${r.temp}℃ / ${r.windDir} ${r.windSpeed}m/s / 降水${r.precip}mm(雪${r.snow}cm)`)
        .join('\n')
    };

    $('weatherTableWrap').classList.remove('hidden');
    $('weatherTableBody').innerHTML = filtered
      .map(
        (r) =>
          `<tr><td>${r.hour}</td><td>${r.temp}℃</td>` +
          `<td class="${Number(r.windSpeed) >= 5 ? 'wind-strong' : ''}">${r.windDir} ${r.windSpeed}m/s</td>` +
          `<td>${Number(r.snow) > 0 ? `雪${r.snow}cm` : `${r.precip}mm`}</td></tr>`
      )
      .join('');
    $('weatherStatusMsg').textContent = `取得完了（${nightSnowText}）`;
    updateSummariesAndPrompt();
    if (!silent) showToast('天気予報を取得しました');
    return true;
  } catch {
    $('weatherStatusMsg').textContent = '自動取得失敗（通信状態または日付範囲を確認）';
    if (!silent) showToast('天気予報の取得に失敗しました');
    return false;
  } finally {
    $('fetchWeatherBtn').disabled = false;
  }
}

$('fetchWeatherBtn').addEventListener('click', () => fetchWeather(false));

// --- DEM Terrain Analysis ---
async function runDemAnalysis(silent = false) {
  if (appState.areaLatLngs.length < 3) {
    if (!silent) showToast('先に「範囲囲み」で猟場の範囲を囲んでください');
    return null;
  }
  $('runDemBtn').disabled = true;
  $('demStatusMsg').textContent = '国土地理院DEM10Bタイルを取得・解析中...';
  try {
    const analysis = await fetchAndAnalyzeGsiDem(appState.areaLatLngs, {
      dateStr: $('huntDate').value || defaultDateStr,
      entryTime: $('entryTime').value || '06:30',
      windFromDeg: appState.weather?.primaryWindDeg ?? 315,
      windSpeedMs: appState.weather?.primaryWindSpeed ?? 3.0
    });
    appState.demAnalysis = analysis;
    appState.demSummary = serializeDemSummary(analysis);
    renderDemCandidates();
    if (appState.routeData) renderRoute(appState.routeData, false);
    $('demStatusMsg').textContent = `解析完了：微地形候補 ${analysis.candidates.length}点抽出（A1〜）`;
    updateSummariesAndPrompt();
    if (!silent) showToast(`DEM解析完了（候補 ${analysis.candidates.length}点）`);
    return analysis;
  } catch (err) {
    $('demStatusMsg').textContent = `DEM解析エラー: ${err.message}`;
    if (!silent) showToast(`DEM解析エラー: ${err.message}`, 4000);
    return null;
  } finally {
    $('runDemBtn').disabled = false;
  }
}

$('runDemBtn').addEventListener('click', () => runDemAnalysis(false));

// --- Context Map PNG Preview ---
async function buildContextPng() {
  const res = await generateMapContextPng(
    buildCurrentParams(),
    appState.demAnalysis || appState.demSummary,
    1024
  );
  appState.lastContextPng = res;
  $('mapPreviewImg').src = res.dataUrl;
  $('mapPreviewWrap').classList.remove('hidden');
  $('mapPreviewHint').classList.add('hidden');
  return res;
}

$('regenPngBtn').addEventListener('click', async () => {
  showToast('座標グリッド付き地図PNGを生成中...');
  await buildContextPng();
  showToast('地図PNGを生成しました');
});

$('downloadPngBtn').addEventListener('click', () => {
  if (appState.lastContextPng?.blob) {
    downloadBlob(appState.lastContextPng.blob, appState.lastContextPng.filename);
  }
});

// --- GAS / Direct Gemini Status UI ---
function refreshGasStatusUi() {
  const configured = isGasConfigured();
  const directReady = isGeminiDirectConfigured();
  const pill = $('gasStatusPill');
  if (directReady && configured) {
    pill.textContent = '直結+Drive';
    pill.classList.add('connected');
  } else if (directReady) {
    pill.textContent = 'API直結可';
    pill.classList.add('connected');
  } else if (configured) {
    pill.textContent = 'Drive連携';
    pill.classList.add('connected');
  } else {
    pill.textContent = 'ローカル';
    pill.classList.remove('connected');
  }

  const gBadge = $('geminiBadge');
  if (directReady) {
    gBadge.textContent = '直結利用可';
    gBadge.className = 'badge emerald';
  } else if (appState.geminiReady) {
    gBadge.textContent = 'GAS経由可';
    gBadge.className = 'badge emerald';
  } else {
    gBadge.textContent = 'キー未設定';
    gBadge.className = 'badge amber';
  }
}

// --- Zero-Copy-Paste Workflow: Send to ChatGPT/Gemini + Save to Drive ---
$('shareToAiBtn').addEventListener('click', async () => {
  const btn = $('shareToAiBtn');
  btn.disabled = true;
  $('syncStatusText').textContent = '準備中（天気・DEM・地図画像生成）...';
  try {
    if (!appState.weather.fetched && navigator.onLine) {
      await fetchWeather(true);
    }
    if (!appState.demAnalysis && appState.areaLatLngs.length >= 3 && navigator.onLine) {
      await runDemAnalysis(true);
    }
    updateSummariesAndPrompt();
    const promptMd = $('promptOutput').value;
    const pngRes = await buildContextPng();

    // GAS設定済みなら裏でDriveへ保存（失敗しても共有シートは続行）
    let driveSavedMsg = '';
    if (isGasConfigured() && navigator.onLine) {
      try {
        const res = await callGasApi('saveRequest', {
          promptMd,
          dateStr: $('huntDate').value || defaultDateStr,
          saveHistory: $('saveHistoryToggle').checked,
          stateJson: buildCurrentParams(),
          mapPngBase64: pngRes.base64
        });
        if (res.folderUrl) {
          $('driveFolderLink').href = res.folderUrl;
          $('driveFolderLink').classList.remove('hidden');
        }
        driveSavedMsg = 'Drive保存済・';
      } catch (err) {
        driveSavedMsg = `Drive保存スキップ(${err.message.slice(0, 18)})・`;
      }
    }

    await copyTextSafe(promptMd);

    // モバイルWeb Share APIで ChatGPT / Gemini アプリへ地図PNG＋プロンプトを直接渡す
    const shareFile =
      pngRes.blob && typeof File === 'function'
        ? new File([pngRes.blob], pngRes.filename, { type: 'image/png' })
        : null;

    if (shareFile && navigator.canShare && navigator.canShare({ files: [shareFile] })) {
      try {
        await navigator.share({
          title: '忍び猟ルート作成リクエスト',
          text: promptMd,
          files: [shareFile]
        });
        $('syncStatusText').textContent = `${driveSavedMsg}AIへ共有完了`;
        showToast('AIアプリへ送信後、回答をコピーして「1タップ反映」を押してください');
        return;
      } catch (shareErr) {
        if (shareErr && shareErr.name === 'AbortError') {
          $('syncStatusText').textContent = `${driveSavedMsg}プロンプトコピー済`;
          return;
        }
      }
    } else if (navigator.share) {
      try {
        await navigator.share({ title: '忍び猟ルート作成', text: promptMd });
        $('syncStatusText').textContent = `${driveSavedMsg}テキスト共有完了`;
        return;
      } catch {
        // fallback below
      }
    }

    // PCブラウザ等 Share API 非対応環境向けフォールバック
    if (pngRes.blob) downloadBlob(pngRes.blob, pngRes.filename);
    switchTab('ai');
    $('syncStatusText').textContent = `${driveSavedMsg}プロンプトコピー＆PNG保存完了`;
    showToast('プロンプトをコピーし、地図PNGを保存しました。AIアプリに貼って送信してください', 4500);
  } finally {
    btn.disabled = false;
  }
});

// --- Zero-Copy-Paste Workflow: 1-Tap Apply from Clipboard ---
async function applyRouteTextAndBackup(rawText, sourceLabel) {
  const route = extractRouteJson(rawText);
  renderRoute(route, true);
  switchTab('route');
  $('syncStatusText').textContent = `${sourceLabel}から反映完了`;
  showToast(`ルートを描画しました（${route.points.length}ポイント）`);

  if (isGasConfigured() && navigator.onLine) {
    try {
      await callGasApi('saveRoute', {
        routeData: route,
        dateStr: $('huntDate').value || defaultDateStr,
        saveHistory: $('saveHistoryToggle').checked
      });
      $('syncStatusText').textContent = `${sourceLabel}反映＆Drive保存済`;
    } catch {
      // Drive保存失敗してもローカル描画は維持
    }
  }
}

$('applyClipboardBtn').addEventListener('click', async () => {
  if (!navigator.clipboard || !navigator.clipboard.readText) {
    switchTab('route');
    showToast('このブラウザは自動読取非対応です。「手動貼付」を開いてください');
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    await applyRouteTextAndBackup(text, 'クリップボード');
  } catch (err) {
    switchTab('route');
    showToast(err.message || 'クリップボード読取に失敗。手動貼付を使用してください', 4200);
  }
});

$('renderManualJsonBtn').addEventListener('click', async () => {
  try {
    await applyRouteTextAndBackup($('manualJsonInput').value, '手動入力');
  } catch (err) {
    showToast(err.message, 4000);
  }
});

// --- Load Latest from GAS Drive ---
async function loadFromDrive(silent = false) {
  if (!isGasConfigured()) {
    if (!silent) $('openSettingsBtn').click();
    return;
  }
  $('loadDriveBtn').disabled = true;
  $('syncStatusText').textContent = 'Driveから最新データ読込中...';
  try {
    const res = await callGasApi('loadLatest');
    appState.geminiReady = Boolean(res.geminiReady);
    refreshGasStatusUi();
    if (res.folderUrl) {
      $('driveFolderLink').href = res.folderUrl;
      $('driveFolderLink').classList.remove('hidden');
    }
    if (res.requestState && (appState.areaLatLngs.length === 0 || !silent)) {
      applyRequestStateToUi(res.requestState);
    }
    if (res.routeData && Array.isArray(res.routeData.points)) {
      renderRoute(res.routeData, true);
      $('syncStatusText').textContent = `Drive読込済 (${res.routeUpdatedAt || ''})`;
      if (!silent) {
        switchTab('route');
        showToast('Driveから最新ルートを読み込みました');
      }
    } else {
      $('syncStatusText').textContent = 'Drive接続OK（ルート未作成）';
      if (!silent) showToast('Driveフォルダに latest_route.json がまだありません');
    }
  } catch (err) {
    $('syncStatusText').textContent = `Drive読込エラー`;
    if (!silent) showToast(`Drive読込失敗: ${err.message}`, 4200);
  } finally {
    $('loadDriveBtn').disabled = false;
  }
}

$('loadDriveBtn').addEventListener('click', () => loadFromDrive(false));

// --- Phase 2: Direct Gemini API Route Generation (Browser direct first, GAS fallback) ---
$('generateDirectBtn').addEventListener('click', async () => {
  const hasDirect = isGeminiDirectConfigured();
  const hasGas = isGasConfigured();
  if (!hasDirect && !hasGas) {
    $('openSettingsBtn').click();
    showToast('設定画面に Gemini APIキー（GAS不要）を登録してください');
    return;
  }
  const btn = $('generateDirectBtn');
  btn.disabled = true;
  $('syncStatusText').textContent = 'Gemini APIでルートを直接生成中...';
  try {
    if (!appState.weather.fetched && navigator.onLine) await fetchWeather(true);
    if (!appState.demAnalysis && appState.areaLatLngs.length >= 3 && navigator.onLine) {
      await runDemAnalysis(true);
    }
    updateSummariesAndPrompt();
    const promptMd = $('promptOutput').value;
    const pngRes = await buildContextPng();

    if (hasDirect) {
      const apiRes = await callGeminiDirectApi({
        promptMd,
        mapPngBase64: pngRes.base64
      });
      const route = extractRouteJson(apiRes.rawText);
      renderRoute(route, true);
      switchTab('route');

      let suffix = '';
      if (hasGas && navigator.onLine) {
        try {
          await callGasApi('saveRequest', {
            promptMd,
            dateStr: $('huntDate').value || defaultDateStr,
            saveHistory: $('saveHistoryToggle').checked,
            stateJson: buildCurrentParams(),
            mapPngBase64: pngRes.base64
          });
          await callGasApi('saveRoute', {
            routeData: route,
            dateStr: $('huntDate').value || defaultDateStr,
            saveHistory: $('saveHistoryToggle').checked
          });
          suffix = '＆Drive保存済';
        } catch {
          suffix = '（Drive同期スキップ）';
        }
      }
      $('syncStatusText').textContent = `直結生成完了 (${apiRes.model})${suffix}`;
      showToast(`Gemini APIでルートを生成しました${suffix}`);
      return;
    }

    const res = await callGasApi(
      'generateRoute',
      {
        promptMd,
        stateJson: buildCurrentParams(),
        mapPngBase64: pngRes.base64
      },
      90000
    );
    appState.geminiReady = true;
    refreshGasStatusUi();
    renderRoute(res.routeData, true);
    switchTab('route');
    $('syncStatusText').textContent = `API直結生成完了 (${res.model || 'gemini'})`;
    showToast('Gemini APIでルートを自動生成・保存しました！');
  } catch (err) {
    $('syncStatusText').textContent = 'API直結生成エラー';
    showToast(err.message, 4800);
  } finally {
    btn.disabled = false;
  }
});

// --- Exporters & Direct HyogoHunterMap Share ---
$('shareHyogoMapBtn').addEventListener('click', async () => {
  if (!appState.routeData) {
    showToast('先に送信するルートを読み込んでください');
    return;
  }
  const geo = exportToGeoJson(appState.routeData, buildCurrentParams(), appState.demRouteStats);
  const geoText = JSON.stringify(geo, null, 2);
  const filename = `shinobi_route_${$('huntDate').value || defaultDateStr}.geojson`;

  if (navigator.share) {
    try {
      await navigator.share({
        title: `忍び猟ルート ${$('huntDate').value || defaultDateStr}`,
        text: geoText
      });
      showToast('共有先で「兵庫ハンターマップ」を選択するとルート・視線・射撃禁止コーンが表示されます', 4200);
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  await copyTextSafe(geoText);
  downloadBlob(new Blob([geoText], { type: 'application/geo+json' }), filename);
  showToast('GeoJSONをコピー＆保存しました（兵庫ハンターマップの「忍び猟ルート」タブから読込可）', 4600);
});

$('exportHyogoPinsBtn').addEventListener('click', () => {
  if (!appState.routeData) {
    showToast('先に出力するルートを読み込んでください');
    return;
  }
  const jsonObj = exportToHyogoHunterMapPins(
    appState.routeData,
    buildCurrentParams(),
    appState.demRouteStats
  );
  const blob = new Blob([JSON.stringify(jsonObj, null, 2)], { type: 'application/json' });
  downloadBlob(blob, `hyogo_hm_pins_${$('huntDate').value || defaultDateStr}.json`);
  showToast('兵庫ハンターマップ用ピンJSONを保存しました（アプリ内バックアップ読込から取込可）', 4200);
});

$('exportGpxBtn').addEventListener('click', () => {
  if (!appState.routeData) {
    showToast('先に出力するルートを読み込んでください');
    return;
  }
  const gpx = exportToGpx(appState.routeData, buildCurrentParams(), appState.demRouteStats);
  downloadBlob(new Blob([gpx], { type: 'application/gpx+xml' }), `shinobi_route_${$('huntDate').value || defaultDateStr}.gpx`);
  showToast('GPX 1.1ファイルを保存しました');
});

$('exportGeoJsonBtn').addEventListener('click', () => {
  if (!appState.routeData) {
    showToast('先に出力するルートを読み込んでください');
    return;
  }
  const geo = exportToGeoJson(appState.routeData, buildCurrentParams(), appState.demRouteStats);
  downloadBlob(new Blob([JSON.stringify(geo, null, 2)], { type: 'application/geo+json' }), `shinobi_route_${$('huntDate').value || defaultDateStr}.geojson`);
  showToast('拡張GeoJSONを保存しました');
});

$('clearRouteBtn').addEventListener('click', () => {
  routeLayer.clearLayers();
  appState.routeData = null;
  appState.demRouteStats = null;
  $('routeResultWrap').classList.add('hidden');
  $('routeEmptyHint').classList.remove('hidden');
  persistLocal();
  showToast('ルートを消去しました');
});

$('loadSampleRouteBtn').addEventListener('click', () => {
  const c = computeAreaSummary(appState.areaLatLngs) || {
    centerLat: map.getCenter().lat,
    centerLng: map.getCenter().lng
  };
  const sample = {
    summary: '北西の季節風に対する風上アプローチで、南東の日向斜面を谷越しと横方向から順に確認するサンプルルート。',
    windDirectionDeg: 315,
    fallbackAdvice: '南東風へ振れた場合はPから北西の尾根裏へ先に回り込み、逆回りで南面平場を覗く。',
    points: [
      { id: 1, time: '06:50', lat: Number((c.centerLat - 0.0011).toFixed(5)), lng: Number((c.centerLng + 0.0004).toFixed(5)), lookDeg: 335, action: '源頭部の窪の縁手前で南面平場を覗く', reason: '早朝の北西風＋下降気流に対する風上アプローチ' },
      { id: 2, time: '08:45', lat: Number((c.centerLat + 0.0002).toFixed(5)), lng: Number((c.centerLng - 0.0020).toFixed(5)), lookDeg: 80, action: '西側小尾根から谷越しに西斜面を確認', reason: '匂いを南東へ逃がしつつ同高度から精査' },
      { id: 3, time: '11:30', lat: Number((c.centerLat + 0.0012).toFixed(5)), lng: Number((c.centerLng + 0.0016).toFixed(5)), lookDeg: 250, action: '東側肩から日向平場を横から確認', reason: '昼前後の採食タイミング・山肌バックストップ確保' }
    ],
    noShootZones: [
      { lat: Number(c.centerLat.toFixed(5)), lng: Number((c.centerLng + 0.002).toFixed(5)), bearingDeg: 80, label: '東：集落・道路方向のため射撃厳禁' }
    ]
  };
  $('manualJsonInput').value = JSON.stringify(sample, null, 2);
  renderRoute(sample, true);
  showToast('サンプルルートを表示しました');
});

// --- Settings Modal ---
$('openSettingsBtn').addEventListener('click', () => {
  const cfg = loadGasConfig();
  const gCfg = loadGeminiDirectConfig();
  $('gasUrlInput').value = cfg.gasUrl;
  $('gasTokenInput').value = cfg.apiToken;
  $('geminiApiKeyInput').value = gCfg.apiKey;
  $('geminiModelSelect').value = gCfg.model;
  $('settingsFeedback').textContent = '';
  $('geminiSettingsFeedback').textContent = isGeminiDirectConfigured(gCfg)
    ? `保存済み（${gCfg.model} / ブラウザ直結モード有効）`
    : '';
  $('settingsModal').classList.remove('hidden');
});

$('closeSettingsBtn').addEventListener('click', () => {
  $('settingsModal').classList.add('hidden');
});

$('saveGeminiBtn').addEventListener('click', () => {
  const key = $('geminiApiKeyInput').value.trim();
  const model = $('geminiModelSelect').value;
  if (!key) {
    $('geminiSettingsFeedback').textContent = 'APIキーを入力してください。';
    return;
  }
  saveGeminiDirectConfig(key, model);
  refreshGasStatusUi();
  $('geminiSettingsFeedback').textContent = `保存しました！（${model} / GASなしで「⚡ AI直結」が使えます）`;
  showToast('Gemini APIキーを端末に保存しました');
});

$('clearGeminiBtn').addEventListener('click', () => {
  saveGeminiDirectConfig('', 'gemini-2.5-flash');
  $('geminiApiKeyInput').value = '';
  $('geminiModelSelect').value = 'gemini-2.5-flash';
  refreshGasStatusUi();
  $('geminiSettingsFeedback').textContent = 'Gemini APIキーを削除しました。';
});

$('saveSettingsBtn').addEventListener('click', async () => {
  const url = $('gasUrlInput').value.trim();
  const token = $('gasTokenInput').value.trim();
  if (!url || !token) {
    $('settingsFeedback').textContent = 'URLとトークンの両方を入力してください。';
    return;
  }
  saveGasConfig(url, token);
  $('settingsFeedback').textContent = '接続テスト中...';
  try {
    const res = await callGasApi('ping');
    appState.geminiReady = Boolean(res.geminiReady);
    refreshGasStatusUi();
    if (res.hotFolderUrl) {
      $('driveFolderLink').href = res.hotFolderUrl;
      $('driveFolderLink').classList.remove('hidden');
    }
    $('settingsFeedback').textContent = `接続成功！（フォルダ: ${res.folderName} / Gemini API: ${res.geminiReady ? '有効' : '未設定'}）`;
    showToast('GAS / Googleドライブ連携に接続しました');
  } catch (err) {
    refreshGasStatusUi();
    $('settingsFeedback').textContent = `接続エラー: ${err.message}`;
  }
});

$('clearSettingsBtn').addEventListener('click', () => {
  saveGasConfig('', '');
  appState.geminiReady = false;
  $('gasUrlInput').value = '';
  $('gasTokenInput').value = '';
  refreshGasStatusUi();
  $('settingsFeedback').textContent = '設定を消去しました（ローカル動作モード）。';
});

// --- UI Events ---
$('sheetHandleArea').addEventListener('click', (e) => {
  if (e.target.id === 'sheetSnapBtn') return;
  setSheetSnap((appState.sheetSnapIdx + 1) % SHEET_SNAPS.length);
});
$('sheetSnapBtn').addEventListener('click', () => {
  setSheetSnap(appState.sheetSnapIdx === 2 ? 1 : 2);
});

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('copyPromptBtn').addEventListener('click', async () => {
  await copyTextSafe($('promptOutput').value);
  showToast('送信プロンプトをコピーしました');
});

[
  'huntDate', 'entryTime', 'exitTime', 'manualWeather',
  'condSolo', 'condHeadshot', 'condAmbush', 'condDriveNote', 'condExtra'
].forEach((id) => {
  $(id).addEventListener('input', updateSummariesAndPrompt);
  $(id).addEventListener('change', updateSummariesAndPrompt);
});

function applyRequestStateToUi(rs) {
  if (!rs) return;
  if (Array.isArray(rs.areaLatLngs) && rs.areaLatLngs.length >= 3) {
    appState.areaLatLngs = rs.areaLatLngs.map((p) => L.latLng(Number(p.lat), Number(p.lng)));
    renderAreaPolygon();
  }
  if (rs.parking && Number.isFinite(Number(rs.parking.lat))) {
    appState.parking = { lat: Number(rs.parking.lat), lng: Number(rs.parking.lng) };
    renderParkingMarker();
  }
  if (Array.isArray(rs.memos)) {
    appState.memos = rs.memos;
    renderMemoMarkers();
  }
  if (rs.huntDate) $('huntDate').value = rs.huntDate;
  if (rs.entryTime) $('entryTime').value = rs.entryTime;
  if (rs.exitTime) $('exitTime').value = rs.exitTime;
  if (typeof rs.manualWeather === 'string') $('manualWeather').value = rs.manualWeather;
  if (typeof rs.condExtra === 'string') $('condExtra').value = rs.condExtra;
  if (rs.weather && rs.weather.fetched) appState.weather = rs.weather;
  if (rs.demSummary) {
    appState.demSummary = rs.demSummary;
    renderDemCandidates();
  }
  updateSummariesAndPrompt();
}

// --- Boot Sequence ---
(function init() {
  $('huntDate').value = defaultDateStr;

  const paired = consumePairingHash();
  if (paired) {
    const msgs = [];
    if (paired.pairedGemini) msgs.push('Gemini APIキー');
    if (paired.pairedGas) msgs.push('GAS連携設定');
    showToast(`URLから${msgs.join('・')}を自動保存しました！`);
  }

  const saved = loadLocalState();
  if (saved) {
    applyRequestStateToUi(saved);
    if (saved.routeData && Array.isArray(saved.routeData.points)) {
      renderRoute(saved.routeData, true);
    }
  } else {
    updateSummariesAndPrompt();
  }

  refreshGasStatusUi();

  // PWA Share Target 受信処理（AIアプリから「共有」でテキストを受け取った場合）
  const qs = new URLSearchParams(window.location.search);
  const sharedText = [qs.get('text') || '', qs.get('title') || ''].join('\n').trim();
  if (sharedText && sharedText.includes('"points"')) {
    try {
      applyRouteTextAndBackup(sharedText, '共有メニュー');
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // ignore invalid share text
    }
  }

  if (isGasConfigured() && navigator.onLine) {
    loadFromDrive(true);
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  window.addEventListener('resize', () => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 200);
})();
