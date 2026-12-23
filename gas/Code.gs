/**
 * 忍び猟ルート作成PWA - Google Apps Script (GAS) ヘッドレス JSON API バックエンド v2
 *
 * 【アーキテクチャ】
 * - フロントエンド（GitHub Pages PWA）から POST (Content-Type: text/plain) で呼び出される純粋JSON API
 * - 操作対象フォルダを「プロジェクト/忍び猟ルート作成」配下にハードロック
 * - ScriptProperties の API_TOKEN で定数時間比較認証
 * - バイナリPNG (latest_map_context.png) は setContent() を使わず setTrashed(true) -> createFile() で安全更新
 * - フェーズ2（Gemini API 直結）は ScriptProperties に GEMINI_API_KEY を設定するだけで有効化
 */

const TARGET_PROJECT_FOLDER_ID = '1TH6dl0RHvARCwrHtvNaX8Lv0L6WpA9lz';
const FOLDER_HOT = '01_最新リクエスト・ルート';
const FOLDER_HISTORY = '02_ルート履歴・GPX';

const FILE_REQ_MD = 'latest_request.md';
const FILE_REQ_JSON = 'latest_request.json';
const FILE_MAP_PNG = 'latest_map_context.png';
const FILE_ROUTE_JSON = 'latest_route.json';
const FILE_ROUTE_MD = 'latest_route.md';

const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';

/**
 * 初回セットアップ用：GASエディタから1回実行してランダムな32文字APIトークンを発行
 * すでに設定済みの場合は現在のトークンをログに表示（誤リセット防止）
 */
function initApiToken() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('API_TOKEN');
  if (!token) {
    token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 32);
    props.setProperty('API_TOKEN', token);
    Logger.log('【新規発行】API_TOKEN を作成・保存しました:');
  } else {
    Logger.log('【既存設定】API_TOKEN はすでに設定済みです:');
  }
  Logger.log(token);
  Logger.log('※ 再発行したい場合は regenerateApiToken() を実行してください。');
  return token;
}

/**
 * トークンを強制再発行したい場合のみ実行
 */
function regenerateApiToken() {
  const props = PropertiesService.getScriptProperties();
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 32);
  props.setProperty('API_TOKEN', token);
  Logger.log('【再発行】新しい API_TOKEN: ' + token);
  return token;
}

/**
 * 疎通確認用 GET エンドポイント（機密情報は返さない）
 */
function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'shinobi-route-planner-gas-api',
    version: '2.0.0',
    message: 'POST (text/plain JSON) でアクセスしてください。'
  });
}

/**
 * メイン API エントリポイント
 */
function doPost(e) {
  try {
    const rawBody = e && e.postData && e.postData.contents ? String(e.postData.contents) : '';
    if (!rawBody) {
      return jsonResponse_({ ok: false, error: 'リクエストボディが空です。' });
    }
    const req = JSON.parse(rawBody);
    const props = PropertiesService.getScriptProperties();
    const expectedToken = props.getProperty('API_TOKEN') || '';

    if (!expectedToken) {
      return jsonResponse_({
        ok: false,
        error: 'GAS側で API_TOKEN が未設定です。エディタで initApiToken() を1回実行してください。'
      });
    }
    if (!timingSafeEqual_(String(req.token || ''), expectedToken)) {
      return jsonResponse_({ ok: false, error: '認証トークンが一致しません。' });
    }

    const action = String(req.action || '');
    switch (action) {
      case 'ping':
        return handlePing_(props);
      case 'saveRequest':
        return handleSaveRequest_(req);
      case 'loadLatest':
        return handleLoadLatest_(props);
      case 'saveRoute':
        return handleSaveRoute_(req);
      case 'generateRoute':
        return handleGenerateRoute_(req, props);
      default:
        return jsonResponse_({ ok: false, error: '不明なアクションです: ' + action });
    }
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: String(err && err.message ? err.message : err)
    });
  }
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 定数時間比較（タイミング攻撃対策）
 */
function timingSafeEqual_(a, b) {
  const lenA = a.length;
  const lenB = b.length;
  const maxLen = Math.max(lenA, lenB);
  let diff = lenA ^ lenB;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < lenA ? a.charCodeAt(i) : 0;
    const cb = i < lenB ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function getProjectRootFolder_() {
  return DriveApp.getFolderById(TARGET_PROJECT_FOLDER_ID);
}

function getOrCreateSubFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return parent.createFolder(name);
}

function upsertTextFile_(folder, filename, content, mimeType) {
  const it = folder.getFilesByName(filename);
  if (it.hasNext()) {
    const file = it.next();
    file.setContent(content);
    // 同名重複があれば古いものをゴミ箱へ
    while (it.hasNext()) {
      it.next().setTrashed(true);
    }
    return file;
  }
  return folder.createFile(filename, content, mimeType || 'text/plain');
}

/**
 * バイナリPNGを破損させずに更新（既存ファイルをゴミ箱移動後に新規作成）
 */
function replaceBinaryPng_(folder, filename, base64Data) {
  const cleaned = String(base64Data || '').replace(/^data:image\/png;base64,/, '');
  if (!cleaned) return null;
  const it = folder.getFilesByName(filename);
  while (it.hasNext()) {
    it.next().setTrashed(true);
  }
  const bytes = Utilities.base64Decode(cleaned);
  const blob = Utilities.newBlob(bytes, 'image/png', filename);
  return folder.createFile(blob);
}

function handlePing_(props) {
  const root = getProjectRootFolder_();
  const hot = getOrCreateSubFolder_(root, FOLDER_HOT);
  const geminiReady = Boolean(props.getProperty('GEMINI_API_KEY'));
  return jsonResponse_({
    ok: true,
    folderName: root.getName(),
    hotFolderUrl: hot.getUrl(),
    geminiReady: geminiReady,
    geminiModel: props.getProperty('GEMINI_MODEL') || GEMINI_DEFAULT_MODEL
  });
}

function handleSaveRequest_(req) {
  const root = getProjectRootFolder_();
  const hot = getOrCreateSubFolder_(root, FOLDER_HOT);
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  const dateTag = req.dateStr
    ? String(req.dateStr).replace(/[^0-9-]/g, '')
    : Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');

  const mdHeader = [
    '# 忍び猟ルート作成リクエスト（最新）',
    '',
    '- 更新日時: ' + nowStr + ' (JST)',
    '- 出力先フォルダ: `プロジェクト/忍び猟ルート作成/' + FOLDER_HOT + '/`',
    '- 添付地形図: `' + FILE_MAP_PNG + '`',
    '- AI出力先: `' + FILE_ROUTE_JSON + '`',
    '',
    '---',
    ''
  ].join('\n');

  const mdContent = mdHeader + String(req.promptMd || '');
  const mdFile = upsertTextFile_(hot, FILE_REQ_MD, mdContent, 'text/markdown');

  const stateObj = req.stateJson || {};
  stateObj.savedAt = nowStr;
  upsertTextFile_(hot, FILE_REQ_JSON, JSON.stringify(stateObj, null, 2), 'application/json');

  let pngSaved = false;
  let pngUrl = null;
  if (req.mapPngBase64) {
    const pngFile = replaceBinaryPng_(hot, FILE_MAP_PNG, req.mapPngBase64);
    if (pngFile) {
      pngSaved = true;
      pngUrl = pngFile.getUrl();
    }
  }

  if (req.saveHistory) {
    const hist = getOrCreateSubFolder_(root, FOLDER_HISTORY);
    const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'HHmm');
    hist.createFile(dateTag + '_' + stamp + '_request.md', mdContent, 'text/markdown');
  }

  return jsonResponse_({
    ok: true,
    savedAt: nowStr,
    folderUrl: hot.getUrl(),
    requestUrl: mdFile.getUrl(),
    pngSaved: pngSaved,
    pngUrl: pngUrl
  });
}

function handleLoadLatest_(props) {
  const root = getProjectRootFolder_();
  const hot = getOrCreateSubFolder_(root, FOLDER_HOT);

  let requestState = null;
  let routeData = null;
  let routeUpdatedAt = null;
  let routeSourceFile = null;

  const reqIt = hot.getFilesByName(FILE_REQ_JSON);
  if (reqIt.hasNext()) {
    try {
      requestState = JSON.parse(reqIt.next().getBlob().getDataAsString('UTF-8'));
    } catch (e) {
      requestState = null;
    }
  }

  const routeJsonIt = hot.getFilesByName(FILE_ROUTE_JSON);
  if (routeJsonIt.hasNext()) {
    const f = routeJsonIt.next();
    routeData = extractJsonObject_(f.getBlob().getDataAsString('UTF-8'));
    routeUpdatedAt = Utilities.formatDate(f.getLastUpdated(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
    routeSourceFile = FILE_ROUTE_JSON;
  } else {
    const routeMdIt = hot.getFilesByName(FILE_ROUTE_MD);
    if (routeMdIt.hasNext()) {
      const f = routeMdIt.next();
      routeData = extractJsonObject_(f.getBlob().getDataAsString('UTF-8'));
      routeUpdatedAt = Utilities.formatDate(f.getLastUpdated(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
      routeSourceFile = FILE_ROUTE_MD;
    }
  }

  return jsonResponse_({
    ok: true,
    folderUrl: hot.getUrl(),
    geminiReady: Boolean(props.getProperty('GEMINI_API_KEY')),
    requestState: requestState,
    routeData: routeData,
    routeUpdatedAt: routeUpdatedAt,
    routeSourceFile: routeSourceFile
  });
}

function handleSaveRoute_(req) {
  const parsed =
    typeof req.routeData === 'object' && req.routeData !== null
      ? req.routeData
      : extractJsonObject_(String(req.routeJsonText || ''));
  if (!parsed || !Array.isArray(parsed.points) || parsed.points.length === 0) {
    return jsonResponse_({ ok: false, error: '有効な points 配列を含むJSONではありません。' });
  }
  const root = getProjectRootFolder_();
  const hot = getOrCreateSubFolder_(root, FOLDER_HOT);
  const f = upsertTextFile_(hot, FILE_ROUTE_JSON, JSON.stringify(parsed, null, 2), 'application/json');

  if (req.saveHistory) {
    const hist = getOrCreateSubFolder_(root, FOLDER_HISTORY);
    const dateTag = req.dateStr
      ? String(req.dateStr).replace(/[^0-9-]/g, '')
      : Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
    const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'HHmm');
    hist.createFile(dateTag + '_' + stamp + '_route.json', JSON.stringify(parsed, null, 2), 'application/json');
  }

  return jsonResponse_({
    ok: true,
    savedAt: Utilities.formatDate(f.getLastUpdated(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
    folderUrl: hot.getUrl(),
    fileUrl: f.getUrl()
  });
}

/**
 * フェーズ2：Gemini API 直結（Structured Outputs + 地形図PNGマルチモーダル）
 * ScriptProperties に GEMINI_API_KEY を追加するだけで動作
 */
function handleGenerateRoute_(req, props) {
  const apiKey = props.getProperty('GEMINI_API_KEY') || '';
  if (!apiKey) {
    return jsonResponse_({
      ok: false,
      geminiReady: false,
      error: 'GEMINI_API_KEY が未設定です。フェーズ2を使うには GAS スクリプトプロパティに GEMINI_API_KEY を追加してください。'
    });
  }

  const model = props.getProperty('GEMINI_MODEL') || GEMINI_DEFAULT_MODEL;
  const endpoint =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent';

  const parts = [{ text: String(req.promptMd || '') }];
  if (req.mapPngBase64) {
    const cleaned = String(req.mapPngBase64).replace(/^data:image\/png;base64,/, '');
    if (cleaned) {
      parts.push({
        inlineData: {
          mimeType: 'image/png',
          data: cleaned
        }
      });
    }
  }

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      summary: { type: 'STRING' },
      windDirectionDeg: { type: 'NUMBER' },
      fallbackAdvice: { type: 'STRING' },
      points: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'INTEGER' },
            time: { type: 'STRING' },
            lat: { type: 'NUMBER' },
            lng: { type: 'NUMBER' },
            lookDeg: { type: 'NUMBER' },
            candidateRef: { type: 'STRING' },
            action: { type: 'STRING' },
            reason: { type: 'STRING' }
          },
          required: ['id', 'time', 'lat', 'lng', 'lookDeg', 'action', 'reason']
        }
      },
      noShootZones: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            lat: { type: 'NUMBER' },
            lng: { type: 'NUMBER' },
            bearingDeg: { type: 'NUMBER' },
            label: { type: 'STRING' }
          },
          required: ['lat', 'lng', 'bearingDeg', 'label']
        }
      }
    },
    required: ['summary', 'windDirectionDeg', 'fallbackAdvice', 'points', 'noShootZones']
  };

  const payload = {
    contents: [{ role: 'user', parts: parts }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: responseSchema
    }
  };

  const res = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  const code = res.getResponseCode();
  const bodyText = res.getContentText('UTF-8');
  if (code < 200 || code >= 300) {
    return jsonResponse_({
      ok: false,
      error: 'Gemini API エラー (HTTP ' + code + '): ' + bodyText.slice(0, 300)
    });
  }

  const parsedRes = JSON.parse(bodyText);
  const textOut =
    parsedRes &&
    parsedRes.candidates &&
    parsedRes.candidates[0] &&
    parsedRes.candidates[0].content &&
    parsedRes.candidates[0].content.parts &&
    parsedRes.candidates[0].content.parts[0]
      ? parsedRes.candidates[0].content.parts[0].text
      : '';

  const routeData = extractJsonObject_(textOut);
  if (!routeData || !Array.isArray(routeData.points)) {
    return jsonResponse_({
      ok: false,
      error: 'Gemini API の出力から有効なルートJSONを取得できませんでした。'
    });
  }

  // 生成した最新リクエスト・画像・ルートを同時にDriveへ自動保存
  const root = getProjectRootFolder_();
  const hot = getOrCreateSubFolder_(root, FOLDER_HOT);
  const savedFile = upsertTextFile_(hot, FILE_ROUTE_JSON, JSON.stringify(routeData, null, 2), 'application/json');
  if (req.promptMd) {
    upsertTextFile_(hot, FILE_REQ_MD, String(req.promptMd), 'text/markdown');
  }
  if (req.stateJson) {
    upsertTextFile_(hot, FILE_REQ_JSON, JSON.stringify(req.stateJson, null, 2), 'application/json');
  }
  if (req.mapPngBase64) {
    replaceBinaryPng_(hot, FILE_MAP_PNG, req.mapPngBase64);
  }

  return jsonResponse_({
    ok: true,
    model: model,
    routeData: routeData,
    routeUpdatedAt: Utilities.formatDate(savedFile.getLastUpdated(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
    folderUrl: hot.getUrl()
  });
}

function extractJsonObject_(rawText) {
  if (!rawText) return null;
  const trimmed = String(rawText).trim();
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    const m = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (m && m[1]) {
      try {
        return JSON.parse(m[1].trim());
      } catch (e2) {
        return null;
      }
    }
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1));
      } catch (e3) {
        return null;
      }
    }
    return null;
  }
}
