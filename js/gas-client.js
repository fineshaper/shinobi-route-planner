/**
 * GAS JSON API バックエンド通信・ブラウザ直結 Gemini API ＆ localStorage 永続化クライアント
 * - CORSプリフライト(OPTIONS)を回避するため GAS 呼び出しは Content-Type: text/plain;charset=utf-8 の POST を使用
 * - GAS不要でフェーズ2を利用できる「ブラウザ直結 Gemini API モード」にも対応（キーは端末内 localStorage のみ保持）
 * - URLハッシュ (#gas=...&token=...&geminiKey=...&model=...) によるワンタップスマホ設定取込後、即座にURLから消去
 */

const STORAGE_KEYS = {
  STATE: 'shinobi_pwa_state_v2',
  GAS_CONFIG: 'shinobi_pwa_gas_config_v2',
  GEMINI_DIRECT: 'shinobi_pwa_gemini_direct_v1'
};

export const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';

export function loadLocalState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.STATE);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveLocalState(snapshot) {
  try {
    localStorage.setItem(STORAGE_KEYS.STATE, JSON.stringify(snapshot));
  } catch {
    // 容量超過時は無視
  }
}

export function loadGasConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.GAS_CONFIG);
    if (!raw) return { gasUrl: '', apiToken: '' };
    const parsed = JSON.parse(raw);
    return {
      gasUrl: String(parsed.gasUrl || '').trim(),
      apiToken: String(parsed.apiToken || '').trim()
    };
  } catch {
    return { gasUrl: '', apiToken: '' };
  }
}

export function saveGasConfig(gasUrl, apiToken) {
  const cfg = {
    gasUrl: String(gasUrl || '').trim(),
    apiToken: String(apiToken || '').trim()
  };
  localStorage.setItem(STORAGE_KEYS.GAS_CONFIG, JSON.stringify(cfg));
  return cfg;
}

export function loadGeminiDirectConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.GEMINI_DIRECT);
    if (!raw) return { apiKey: '', model: GEMINI_DEFAULT_MODEL };
    const parsed = JSON.parse(raw);
    const model = parsed.model === 'gemini-2.5-pro' ? 'gemini-2.5-pro' : GEMINI_DEFAULT_MODEL;
    return {
      apiKey: String(parsed.apiKey || '').trim(),
      model
    };
  } catch {
    return { apiKey: '', model: GEMINI_DEFAULT_MODEL };
  }
}

export function saveGeminiDirectConfig(apiKey, model = GEMINI_DEFAULT_MODEL) {
  const safeModel = model === 'gemini-2.5-pro' ? 'gemini-2.5-pro' : GEMINI_DEFAULT_MODEL;
  const cfg = {
    apiKey: String(apiKey || '').trim(),
    model: safeModel
  };
  localStorage.setItem(STORAGE_KEYS.GEMINI_DIRECT, JSON.stringify(cfg));
  return cfg;
}

export function isGeminiDirectConfigured(cfg = loadGeminiDirectConfig()) {
  return Boolean(cfg.apiKey && cfg.apiKey.length >= 16);
}

/**
 * URLハッシュ #gas=<url>&token=<token>&geminiKey=<key>&model=<model> を自動取り込みし、履歴・URLバーから即時消去
 */
export function consumePairingHash() {
  const hash = window.location.hash;
  if (!hash || (!hash.includes('gas=') && !hash.includes('token=') && !hash.includes('geminiKey='))) {
    return null;
  }
  const params = new URLSearchParams(hash.slice(1));
  const gasUrl = params.get('gas');
  const apiToken = params.get('token');
  const geminiKey = params.get('geminiKey');
  const geminiModel = params.get('model') || GEMINI_DEFAULT_MODEL;

  let pairedGas = false;
  let pairedGemini = false;

  if (gasUrl && apiToken) {
    saveGasConfig(gasUrl, apiToken);
    pairedGas = true;
  }
  if (geminiKey) {
    saveGeminiDirectConfig(geminiKey, geminiModel);
    pairedGemini = true;
  }

  if (pairedGas || pairedGemini) {
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      // ignore
    }
    return { pairedGas, pairedGemini };
  }
  return null;
}

export function isGasConfigured(cfg = loadGasConfig()) {
  return Boolean(cfg.gasUrl && cfg.apiToken && /^https:\/\/script\.google\.com\//.test(cfg.gasUrl));
}

export async function callGasApi(action, payload = {}, timeoutMs = 45000) {
  const cfg = loadGasConfig();
  if (!isGasConfigured(cfg)) {
    throw new Error('GASバックエンドが未設定です。右上の設定アイコンからURLとトークンを登録してください。');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(cfg.gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        token: cfg.apiToken,
        action,
        ...payload
      }),
      signal: controller.signal
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`GAS応答がJSONではありません (HTTP ${res.status})。デプロイ設定「アクセスできるユーザー: 全員」を確認してください。`);
    }
    if (!json || json.ok === false) {
      throw new Error(json?.error || `GASエラー (${action})`);
    }
    return json;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('GASへの接続がタイムアウトしました。電波状況を確認してください。');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ブラウザから直接 Gemini API (Structured Outputs + 地形図PNGマルチモーダル) を呼び出す
 * GASデプロイ不要・APIキーは端末内 localStorage のみに保持
 */
export async function callGeminiDirectApi({ promptMd, mapPngBase64 }, timeoutMs = 90000) {
  const cfg = loadGeminiDirectConfig();
  if (!isGeminiDirectConfigured(cfg)) {
    throw new Error('Gemini APIキーが未設定です。設定アイコンからAPIキーを登録してください。');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  const parts = [{ text: String(promptMd || '') }];
  const cleanedPng = String(mapPngBase64 || '').replace(/^data:image\/png;base64,/, '');
  if (cleanedPng) {
    parts.push({
      inlineData: {
        mimeType: 'image/png',
        data: cleanedPng
      }
    });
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cfg.apiKey
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema
        }
      }),
      signal: controller.signal
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Gemini API エラー (HTTP ${res.status}): ${text.slice(0, 240)}`);
    }
    const parsedRes = JSON.parse(text);
    const outText =
      parsedRes?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!outText) {
      throw new Error('Gemini API の応答が空でした。');
    }
    return {
      model: cfg.model,
      rawText: outText
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Gemini API への接続がタイムアウトしました。');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
