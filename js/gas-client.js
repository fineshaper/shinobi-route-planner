/**
 * GAS JSON API バックエンド通信 ＆ localStorage 永続化クライアント
 * - CORSプリフライト(OPTIONS)を回避するため Content-Type: text/plain;charset=utf-8 の POST を使用
 * - URLハッシュ (#gas=...&token=...) によるワンタップスマホ設定ペアリングに対応し、取込後は即座にURLから消去
 */

const STORAGE_KEYS = {
  STATE: 'shinobi_pwa_state_v2',
  GAS_CONFIG: 'shinobi_pwa_gas_config_v2'
};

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

/**
 * URLハッシュ #gas=<url>&token=<token> を自動取り込みし、履歴・URLバーから即時消去
 */
export function consumePairingHash() {
  const hash = window.location.hash;
  if (!hash || (!hash.includes('gas=') && !hash.includes('token='))) {
    return null;
  }
  const params = new URLSearchParams(hash.slice(1));
  const gasUrl = params.get('gas');
  const apiToken = params.get('token');
  if (gasUrl && apiToken) {
    const cfg = saveGasConfig(gasUrl, apiToken);
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      // ignore
    }
    return cfg;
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
