/**
 * 試験用の模擬の Google Drive（2026-12-12）。loopback の http server。OAuth の token と Drive API v3 の読み取り（files.list・files.get・alt=media・export）と、
 * 成果物の保存に使う作成（files.create：folder・multipart の upload・Google ドキュメントへの取り込み）だけ。
 * 実の Google・資格情報には接続しない。名前は作り物だけ。
 *
 * drive.file の挙動（Google の公式の説明）を真似る：drive.file の token は「その app が作った物」だけを見られる・作れる場所は My Drive の直下か app が作った folder。
 * drive.readonly の token は全部を読めるが、作れない（403）。更新・削除・共有（PATCH・DELETE・permissions）は記録して 405 を返す＝呼ばれないことを試験で確かめる。
 */
import http from 'node:http';

export const FOLDER = 'application/vnd.google-apps.folder';
export const GDOC = 'application/vnd.google-apps.document';
export const GSHEET = 'application/vnd.google-apps.spreadsheet';
const READ = 'https://www.googleapis.com/auth/drive.readonly';
const FILE = 'https://www.googleapis.com/auth/drive.file';

export async function startGdriveMock({ clientId = 'client-id-test-0001.apps.googleusercontent.com', clientSecret = 'GOCSPX-test-secret-0001', refreshToken = '1//refresh-token-test-0001', scope = READ, writeRefreshToken = '1//refresh-token-write-0001', writeScope = FILE } = {}) {
  const items = new Map(); // id → { id, name, mimeType, parents, bytes?, modifiedTime, createdTime, app, appProperties, description }
  const state = { calls: [], scope, writeScope };
  let n = 0;
  items.set('ROOT', { id: 'ROOT', name: 'マイドライブ', mimeType: FOLDER, parents: [], app: false });
  const add = (parent, name, { mimeType = 'text/plain', bytes = null, app = false, appProperties = {}, description = '' } = {}) => {
    n += 1;
    const id = `id${String(n).padStart(4, '0')}`;
    const t = new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();
    items.set(id, { id, name, mimeType, parents: parent ? [parent] : [], bytes: bytes === null ? null : Buffer.from(bytes), modifiedTime: t, createdTime: t, app, appProperties, description });
    return id;
  };
  /** path（/a/b/c.txt）で作る（Human が置いた物＝app ではない）。途中の folder も作る。戻り値：最後の id */
  const put = (p, bytes = 'x', opts = {}) => {
    const parts = p.split('/').filter(Boolean);
    let parent = 'ROOT';
    for (let i = 0; i < parts.length - 1; i += 1) {
      const hit = [...items.values()].find((x) => x.mimeType === FOLDER && x.parents.includes(parent) && x.name === parts[i]);
      parent = hit ? hit.id : add(parent, parts[i], { mimeType: FOLDER });
    }
    return add(parent, parts[parts.length - 1], { bytes, ...opts });
  };
  /** My Drive の外（共有されたもの）：parents が無い */
  const putShared = (name, bytes = 'x') => add(null, name, { bytes });
  const tokens = new Map(); // token → 'read' | 'write'
  const meta = (x) => ({ id: x.id, name: x.name, mimeType: x.mimeType, parents: x.parents, modifiedTime: x.modifiedTime, createdTime: x.createdTime, ...(x.bytes ? { size: String(x.bytes.length) } : {}), ...(x.app ? { appProperties: x.appProperties } : {}), ...(x.description ? { description: x.description } : {}), webViewLink: `https://drive.google.com/file/d/${x.id}/view?usp=drivesdk`, shared: x.shared === true });
  /** multipart/related の本文（metadata の JSON と media）を分ける */
  const parseMultipart = (req, body) => {
    const m = /boundary=([^;]+)/.exec(req.headers['content-type'] ?? '');
    if (!m) return null;
    const b = `--${m[1]}`;
    const text = body.toString('latin1');
    const parts = text.split(b).slice(1, -1).map((p) => { const i = p.indexOf('\r\n\r\n'); return { head: p.slice(0, i), body: Buffer.from(p.slice(i + 4, p.length - 2), 'latin1') }; });
    if (parts.length !== 2) return null;
    return { metadata: JSON.parse(parts[0].body.toString('utf8')), media: parts[1].body, mediaType: /content-type:\s*([^\r\n]+)/i.exec(parts[1].head)?.[1] ?? '' };
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      state.calls.push({ method: req.method, path: url.pathname, q: url.searchParams.get('q') });
      const send = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
      if (url.pathname === '/token') {
        const q = new URLSearchParams(body.toString());
        if (req.method !== 'POST' || q.get('grant_type') !== 'refresh_token' || q.get('client_id') !== clientId || q.get('client_secret') !== clientSecret) return send(400, { error: 'invalid_grant' });
        const role = q.get('refresh_token') === refreshToken ? 'read' : q.get('refresh_token') === writeRefreshToken ? 'write' : null;
        if (!role) return send(400, { error: 'invalid_grant' });
        const t = `ya29.${role}-${tokens.size + 1}`;
        tokens.set(t, role);
        return send(200, { access_token: t, expires_in: 3599, token_type: 'Bearer', scope: role === 'read' ? state.scope : state.writeScope });
      }
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      const role = auth ? tokens.get(auth[1]) : null;
      if (!role) return send(401, { error: { code: 401, message: 'unauthorized' } });
      const sees = (x) => role === 'read' || x.app === true;
      if (req.method === 'PATCH' || req.method === 'PUT' || req.method === 'DELETE' || /permissions/.test(url.pathname)) return send(405, { error: { code: 405, message: 'method not allowed in mock' } });
      if (req.method === 'POST') {
        if (state.failNextPost) { const x = state.failNextPost; state.failNextPost = null; return send(x.status, x.body); } // 次の作成を 1 回だけ失敗させる（試験）
        if (role !== 'write' || !String(state.writeScope).split(' ').includes(FILE)) return send(403, { error: { code: 403, message: 'insufficientPermissions' } });
        let md;
        let media = null;
        let mediaType = '';
        if (url.pathname === '/upload/drive/v3/files' && url.searchParams.get('uploadType') === 'multipart') {
          const mp = parseMultipart(req, body);
          if (!mp) return send(400, { error: { code: 400, message: 'bad multipart' } });
          ({ metadata: md, media, mediaType } = mp);
        } else if (url.pathname === '/drive/v3/files') md = JSON.parse(body.toString() || '{}');
        else return send(404, { error: { code: 404, message: 'not found' } });
        const parent = (md.parents ?? ['ROOT'])[0] === 'root' ? 'ROOT' : (md.parents ?? ['ROOT'])[0];
        const p = items.get(parent);
        if (!p || (parent !== 'ROOT' && !p.app)) return send(404, { error: { code: 404, message: 'File not found: parent' } });
        const id = add(parent, md.name, { mimeType: md.mimeType ?? mediaType ?? 'application/octet-stream', bytes: media, app: true, appProperties: md.appProperties ?? {}, description: md.description ?? '' });
        const x = items.get(id);
        if (md.mimeType === GDOC && media) x.converted = { from: mediaType, text: media.toString('utf8') };
        return send(200, meta(x));
      }
      if (url.pathname === '/drive/v3/files') {
        const q = url.searchParams.get('q') ?? '';
        let hits = [...items.values()].filter((x) => x.id !== 'ROOT' && sees(x));
        const inParents = /^'([^']+)' in parents and trashed = false$/.exec(q);
        const nameHas = /^name contains '((?:[^'\\]|\\.)*)' and trashed = false$/.exec(q);
        const appProp = /^appProperties has \{ key='([^']+)' and value='((?:[^'\\]|\\.)*)' \} and trashed = false$/.exec(q);
        if (inParents) { const id = inParents[1] === 'root' ? 'ROOT' : inParents[1]; hits = hits.filter((x) => x.parents.includes(id)); }
        else if (nameHas) { const w = nameHas[1].replace(/\\(.)/g, '$1').toLowerCase(); hits = hits.filter((x) => x.name.toLowerCase().includes(w)); }
        else if (appProp) { const v = appProp[2].replace(/\\(.)/g, '$1'); hits = hits.filter((x) => x.app && x.appProperties?.[appProp[1]] === v); }
        else return send(400, { error: { code: 400, message: 'bad q' } });
        const size = Number(url.searchParams.get('pageSize') ?? 100);
        return send(200, { files: hits.slice(0, size).map(meta), ...(hits.length > size ? { nextPageToken: 'more' } : {}) });
      }
      const m = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(url.pathname);
      if (m) {
        const id = m[1] === 'root' ? 'ROOT' : m[1];
        const x = items.get(id);
        if (!x || (id !== 'ROOT' && !sees(x))) return send(404, { error: { code: 404, message: 'File not found' } });
        if (m[2]) {
          const mt = url.searchParams.get('mimeType');
          if (!x.mimeType.startsWith('application/vnd.google-apps.')) return send(400, { error: { code: 400, message: 'export not supported' } });
          if (!x.converted && !x.bytes) return send(400, { error: { code: 400, message: 'export not supported' } });
          // 取り込んだ文書は文字から作る（PDF は印を付ける）。Human が置いた Google の文書は、模擬では置いた bytes をそのまま返す（xlsx などのバイナリを壊さない）
          const out = x.converted ? (mt === 'application/pdf' ? Buffer.from(`%PDF-1.4 mock\n${x.converted.text}`) : Buffer.from(x.converted.text)) : x.bytes;
          res.writeHead(200, { 'content-type': mt, 'content-length': out.length });
          return res.end(out);
        }
        if (url.searchParams.get('alt') === 'media') {
          if (!x.bytes || x.mimeType.startsWith('application/vnd.google-apps.')) return send(403, { error: { code: 403, message: 'fileNotDownloadable' } });
          res.writeHead(200, { 'content-type': x.mimeType, 'content-length': x.bytes.length });
          return res.end(x.bytes);
        }
        return send(200, meta(x));
      }
      return send(404, { error: { code: 404, message: 'not found' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, items, state, put, putShared,
    /** Human が Drive の画面で共有した、の代わり（試験だけ） */
    share: (id) => { items.get(id).shared = true; },
    credentials: { clientId, clientSecret, refreshToken },
    writeCredentials: { clientId, clientSecret, refreshToken: writeRefreshToken },
    close: () => new Promise((r) => server.close(r)),
  };
}
