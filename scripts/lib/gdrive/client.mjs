/**
 * Google Drive の読み取りの client（2026-12-12・Human 決定）。Drive API v3 の GET だけ＋OAuth の token の更新。
 *
 * 守り（文ではなく、この code で強制）：
 *   - scope は drive.readonly だけ。token の応答の scope にそれ以外（drive・drive.file など書ける scope）が 1 つでも在れば使わない（gdrive_scope_too_broad）
 *   - 書く道は作らない：この client に在るのは children・get・search・download・exportAs だけ（どれも GET）。削除・移動・上書き・共有・ゴミ箱は無い
 *   - 資格情報（client_id・client_secret・refresh_token）は呼び出し側が渡す（Keychain から読むのは keychain.mjs）。値は出力・エラーに入れない
 * 共有ドライブ・「共有アイテム」（My Drive の外）は扱わない（handler が My Drive の root からの path で判定する）。
 */
export const API = 'https://www.googleapis.com';
export const OAUTH = 'https://oauth2.googleapis.com';
export const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const FIELDS = 'id,name,mimeType,parents,size,modifiedTime';
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

export class GdriveError extends Error {
  constructor(code, { status = null, retryable = false } = {}) { super(code); this.code = code; this.status = status; this.retryable = retryable; }
}

/** token の応答の scope を確かめる：drive.readonly が在り、他に何も無いこと。null＝よい・それ以外は code */
export function checkGrantedScope(scopeText) {
  const s = new Set(String(scopeText ?? '').split(/\s+/).filter(Boolean));
  if (!s.has(GDRIVE_SCOPE)) return 'gdrive_scope_missing';
  if (s.size !== 1) return 'gdrive_scope_too_broad';
  return null;
}

/** Drive の検索の式の文字列の中身（' と \ を escape する。式を壊させない） */
export const qString = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const errorCode = (status, j) => {
  if (status === 401) return 'gdrive_auth';
  if (status === 404) return 'gdrive_not_found';
  if (status === 403) {
    const why = `${String(j?.error?.message ?? '')} ${JSON.stringify(j?.error?.errors ?? '')}`;
    if (/storageQuotaExceeded|storage quota/i.test(why)) return 'gdrive_storage_full'; // 容量切れ：待っても直らない（混雑と分ける・L1 実装後）
    return /rateLimitExceeded|userRateLimit|rate limit|quota/i.test(why) ? 'gdrive_rate_limited' : 'gdrive_forbidden';
  }
  if (status === 429) return 'gdrive_rate_limited';
  if (status >= 500) return 'gdrive_unavailable';
  return 'gdrive_bad_request';
};
const item = (f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, tag: f.mimeType === FOLDER_MIME ? 'folder' : 'file', parents: Array.isArray(f.parents) ? f.parents : [], ...(f.size !== undefined ? { size: Number(f.size) } : {}), ...(f.modifiedTime ? { modified: f.modifiedTime } : {}) });

/**
 * token の更新と HTTP の共通の部品（読みの client・書きの client が使う）。checkScope：token の応答の scope を確かめる関数（null＝よい・それ以外は code）
 */
export function createSession({ credentials, fetchImpl = fetch, api = API, oauth = OAUTH, timeoutMs = 30_000, now = () => Date.now(), checkScope = checkGrantedScope }) {
  if (!credentials?.clientId || !credentials?.refreshToken) throw new GdriveError('not_configured');
  let token = null;
  let tokenUntil = 0;

  async function call(url, init, signal, consume, ms = timeoutMs) {
    if (signal?.aborted) throw new GdriveError('aborted', { retryable: true });
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener?.('abort', onAbort);
    const timer = setTimeout(() => ac.abort(), ms);
    try {
      const res = await fetchImpl(url, { ...init, signal: ac.signal });
      return await consume(res);
    } catch (e) {
      if (e instanceof GdriveError) throw e;
      throw new GdriveError(signal?.aborted ? 'aborted' : ac.signal.aborted ? 'gdrive_timeout' : 'gdrive_network', { retryable: true });
    } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }
  }
  const asJson = async (res) => { let j = null; try { j = await res.json(); } catch { /* 空 */ } return { res, j }; };

  async function accessToken(signal) {
    if (token && now() < tokenUntil) return token;
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken, client_id: credentials.clientId, ...(credentials.clientSecret ? { client_secret: credentials.clientSecret } : {}) });
    const { res, j } = await call(`${oauth}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }, signal, asJson);
    if (!res.ok || typeof j?.access_token !== 'string') throw new GdriveError(res.status === 400 || res.status === 401 ? 'gdrive_auth' : errorCode(res.status, j), { status: res.status, retryable: res.status >= 500 });
    // 応答に scope が無い時も使わない（許された scope だけであることを確かめられない＝閉じる側）
    const bad = checkScope(j.scope);
    if (bad) throw new GdriveError(bad);
    token = j.access_token;
    tokenUntil = now() + Math.max(60, Number(j.expires_in) || 3600) * 1000 - 120_000;
    return token;
  }
  async function getJson(pathAndQuery, signal) {
    const { res, j } = await call(`${api}${pathAndQuery}`, { method: 'GET', headers: { authorization: `Bearer ${await accessToken(signal)}` } }, signal, asJson);
    if (!res.ok) throw new GdriveError(errorCode(res.status, j), { status: res.status, retryable: res.status === 429 || res.status >= 500 });
    return j;
  }
  async function getBytes(pathAndQuery, signal, maxBytes) {
    return call(`${api}${pathAndQuery}`, { method: 'GET', headers: { authorization: `Bearer ${await accessToken(signal)}` } }, signal, async (res) => {
      if (!res.ok) { let j = null; try { j = await res.json(); } catch { /* 空 */ } throw new GdriveError(errorCode(res.status, j), { status: res.status, retryable: res.status === 429 || res.status >= 500 }); }
      const len = Number(res.headers.get('content-length'));
      if (Number.isFinite(len) && len > maxBytes) throw new GdriveError('gdrive_too_large');
      const b = Buffer.from(await res.arrayBuffer());
      if (b.length > maxBytes) throw new GdriveError('gdrive_too_large');
      return b;
    }, timeoutMs * 4);
  }
  /** 書きの client だけが使う：JSON か multipart の本文で POST（files.create）。PATCH・DELETE は作らない */
  async function postJson(pathAndQuery, { body, contentType = 'application/json' }, signal) {
    const { res, j } = await call(`${api}${pathAndQuery}`, { method: 'POST', headers: { authorization: `Bearer ${await accessToken(signal)}`, 'content-type': contentType }, body }, signal, asJson, timeoutMs * 4);
    if (!res.ok) throw new GdriveError(errorCode(res.status, j), { status: res.status, retryable: res.status === 429 || res.status >= 500 });
    return j;
  }
  return { getJson, getBytes, postJson };
}

export const idOk = (id) => { if (id !== 'root' && !ID_RE.test(String(id))) throw new GdriveError('gdrive_id_invalid'); return encodeURIComponent(id); };

export function createGdrive(opts) {
  const { getJson, getBytes } = createSession({ ...opts, checkScope: checkGrantedScope });
  const listQ = async (q, { pageSize = 200, maxPages = 10, signal } = {}) => {
    const out = [];
    let pageToken = null;
    let truncated = false;
    for (let i = 0; i < maxPages; i += 1) {
      const qs = new URLSearchParams({ q, fields: `nextPageToken,files(${FIELDS})`, pageSize: String(pageSize), spaces: 'drive', ...(pageToken ? { pageToken } : {}) });
      const j = await getJson(`/drive/v3/files?${qs}`, signal);
      out.push(...(j.files ?? []).map(item));
      pageToken = j.nextPageToken ?? null;
      if (!pageToken) break;
      if (i === maxPages - 1) truncated = true;
    }
    return { items: out, truncated };
  };

  return Object.freeze({
    /** folder の子（ゴミ箱は除く）。folderId は 'root'（My Drive）か Drive の id */
    async children(folderId, { signal } = {}) {
      idOk(folderId);
      return listQ(`'${qString(folderId)}' in parents and trashed = false`, { signal });
    },
    /** 1 件の要点（名前・種類・親・大きさ・更新日時） */
    async get(id, { signal } = {}) {
      const j = await getJson(`/drive/v3/files/${idOk(id)}?${new URLSearchParams({ fields: FIELDS })}`, signal);
      return item(j);
    },
    /** 名前で探す（My Drive の外も返りうる＝handler が path で絞る） */
    async search(query, { max = 100, signal } = {}) {
      const r = await listQ(`name contains '${qString(String(query).slice(0, 200))}' and trashed = false`, { pageSize: Math.min(max, 100), maxPages: 1, signal });
      return r;
    },
    /** file の中身（Google の文書以外） */
    async download(id, { maxBytes = MAX_DOWNLOAD_BYTES, signal } = {}) {
      return getBytes(`/drive/v3/files/${idOk(id)}?alt=media`, signal, maxBytes);
    },
    /** Google の文書を別の形式に書き出して取る（読むだけ） */
    async exportAs(id, mimeType, { maxBytes = MAX_DOWNLOAD_BYTES, signal } = {}) {
      return getBytes(`/drive/v3/files/${idOk(id)}/export?${new URLSearchParams({ mimeType })}`, signal, maxBytes);
    },
  });
}

/** Keychain の名前（service：E-NEXUS/edl/<name>・account：e-nexus）。読みだけ（書く資格情報は作らない） */
export const GDRIVE_KEYCHAIN_NAMES = Object.freeze({ clientId: 'gdrive-read-client-id', clientSecret: 'gdrive-read-client-secret', refreshToken: 'gdrive-read-refresh-token' });
