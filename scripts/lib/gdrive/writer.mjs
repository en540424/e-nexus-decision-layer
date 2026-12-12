/**
 * Google Drive の成果物の保存の client（2026-12-12・Human 方針 2026-12-09「原本を守り、コピーを加工して成果物を返す」）。
 *
 * 守り（文ではなく、この code で強制）：
 *   - scope は drive.file だけ（token の応答にそれ以外が 1 つでも在れば使わない）。Google の公式の説明では drive.file は「app が作った物・ユーザーが picker で開いた物」だけ
 *     ＝この資格情報では Human が置いた原本を読むことも変えることもできない（Google 側の守り）
 *   - 作る関数（createFolder・upload）・見る関数（get・findByApp・exportAs）だけ。**更新・削除・ゴミ箱・移動・共有・権限の関数は無い**
 *   - どの folder の中に作るかは呼び出し側（gdrive-artifact-handlers の成果物の folder の確かめ）が決める＝Mac 側の守り
 */
import { API, createSession, FOLDER_MIME, GdriveError, idOk, OAUTH, qString } from './client.mjs';

export const GDRIVE_WRITE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const GDOC_MIME = 'application/vnd.google-apps.document';
const FIELDS = 'id,name,mimeType,parents,appProperties,description,webViewLink,createdTime,modifiedTime,size,shared,trashed';

/** 書く役の token の scope：drive.file が在り、他に何も無いこと */
export function checkWriteScope(scopeText) {
  const s = new Set(String(scopeText ?? '').split(/\s+/).filter(Boolean));
  if (!s.has(GDRIVE_WRITE_SCOPE)) return 'gdrive_scope_missing';
  if (s.size !== 1) return 'gdrive_scope_too_broad';
  return null;
}

const meta = (f) => ({
  id: f.id, name: f.name, mimeType: f.mimeType, parents: Array.isArray(f.parents) ? f.parents : [],
  appProperties: f.appProperties && typeof f.appProperties === 'object' ? f.appProperties : {},
  ...(f.description ? { description: f.description } : {}),
  ...(f.webViewLink ? { link: f.webViewLink } : {}),
  ...(f.createdTime ? { created: f.createdTime } : {}),
  ...(f.size !== undefined ? { size: Number(f.size) } : {}),
  shared: f.shared === true, trashed: f.trashed === true,
});
/** appProperties の key・value（Google の上限：key と value で 124 bytes）。英数字と「_ - : .」だけにする */
const PROP_RE = /^[A-Za-z0-9_.:-]{1,60}$/;
function props(p) {
  const out = {};
  for (const [k, v] of Object.entries(p ?? {})) {
    if (!PROP_RE.test(k) || !PROP_RE.test(String(v)) || Buffer.byteLength(k + String(v)) > 120) throw new GdriveError('gdrive_property_invalid');
    out[k] = String(v);
  }
  return out;
}

export function createGdriveWriter({ uploadApi, ...opts }) {
  const api = opts.api ?? API;
  const { getJson, getBytes, postJson } = createSession({ ...opts, api, oauth: opts.oauth ?? OAUTH, checkScope: checkWriteScope });
  const fieldsQ = new URLSearchParams({ fields: FIELDS });
  return Object.freeze({
    /** 1 件の要点（drive.file＝app が作った物だけが見える。他は gdrive_not_found） */
    async get(id, { signal } = {}) {
      return meta(await getJson(`/drive/v3/files/${idOk(id)}?${fieldsQ}`, signal));
    },
    /** app が付けた印（appProperties）で探す。parentId を付けるとその folder の直下だけ */
    async findByApp(key, value, { parentId = null, signal } = {}) {
      if (!PROP_RE.test(key) || !PROP_RE.test(String(value))) throw new GdriveError('gdrive_property_invalid');
      const q = `appProperties has { key='${qString(key)}' and value='${qString(value)}' } and trashed = false`;
      const all = [];
      let pageToken = null;
      for (let i = 0; i < 10; i += 1) { // 作った順（古い物が先）・ページ送り（同じ印の物が 100 を越えても取りこぼさない）
        const j = await getJson(`/drive/v3/files?${new URLSearchParams({ q, fields: `nextPageToken,files(${FIELDS})`, pageSize: '100', spaces: 'drive', orderBy: 'createdTime', ...(pageToken ? { pageToken } : {}) })}`, signal);
        all.push(...(j.files ?? []).map(meta));
        pageToken = j.nextPageToken ?? null;
        if (!pageToken) break;
      }
      return parentId ? all.filter((x) => x.parents.includes(parentId)) : all;
    },
    /** folder を作る（parentId の中・'root' は My Drive の直下） */
    async createFolder(name, parentId, { appProperties = {}, signal } = {}) {
      const body = JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId], appProperties: props(appProperties) });
      return meta(await postJson(`/drive/v3/files?${fieldsQ}`, { body }, signal));
    },
    /**
     * file を新しく作る（multipart）。asGoogleDoc：本文（Markdown・HTML・文字）を Google ドキュメントに取り込む。既存の file を上書きする道は無い
     */
    async upload({ name, parentId, bytes, mediaType, asGoogleDoc = false, appProperties = {}, description = '' }, { signal } = {}) {
      if (!Buffer.isBuffer(bytes)) throw new GdriveError('gdrive_upload_invalid');
      const md = { name, parents: [parentId], appProperties: props(appProperties), ...(description ? { description: String(description).slice(0, 4000) } : {}), ...(asGoogleDoc ? { mimeType: GDOC_MIME } : {}) };
      const boundary = `enexus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const head = Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(md)}\r\n--${boundary}\r\ncontent-type: ${mediaType}\r\n\r\n`, 'utf8');
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const path = `/upload/drive/v3/files?${new URLSearchParams({ uploadType: 'multipart', fields: FIELDS })}`;
      return meta(await postJson(path, { body: Buffer.concat([head, bytes, tail]), contentType: `multipart/related; boundary=${boundary}` }, signal));
    },
    /** app が作った Google の文書を別の形式（PDF・docx など）に書き出して取る */
    async exportAs(id, mimeType, { maxBytes = 16 * 1024 * 1024, signal } = {}) {
      return getBytes(`/drive/v3/files/${idOk(id)}/export?${new URLSearchParams({ mimeType })}`, signal, maxBytes);
    },
  });
}

/** Keychain の名前（書く役。読む役とは別の refresh token） */
export const GDRIVE_WRITE_KEYCHAIN_NAMES = Object.freeze({ clientId: 'gdrive-write-client-id', clientSecret: 'gdrive-write-client-secret', refreshToken: 'gdrive-write-refresh-token' });
