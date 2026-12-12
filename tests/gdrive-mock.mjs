/**
 * 試験用の模擬の Google Drive（2026-12-12）。loopback の http server。OAuth の token と Drive API v3 の読み取り（files.list・files.get・alt=media・export）だけ。
 * 実の Google・資格情報には接続しない。名前は作り物だけ。書く要求（GET 以外）は記録して 405 を返す（呼ばれないことを試験で確かめる）。
 */
import http from 'node:http';

export const FOLDER = 'application/vnd.google-apps.folder';
export const GDOC = 'application/vnd.google-apps.document';
export const GSHEET = 'application/vnd.google-apps.spreadsheet';

export async function startGdriveMock({ clientId = 'client-id-test-0001.apps.googleusercontent.com', clientSecret = 'GOCSPX-test-secret-0001', refreshToken = '1//refresh-token-test-0001', scope = 'https://www.googleapis.com/auth/drive.readonly' } = {}) {
  const items = new Map(); // id → { id, name, mimeType, parents, bytes?, modifiedTime }
  const state = { calls: [], scope };
  let n = 0;
  items.set('ROOT', { id: 'ROOT', name: 'マイドライブ', mimeType: FOLDER, parents: [] });
  const add = (parent, name, { mimeType = 'text/plain', bytes = null } = {}) => {
    n += 1;
    const id = `id${String(n).padStart(4, '0')}`;
    items.set(id, { id, name, mimeType, parents: parent ? [parent] : [], bytes: bytes === null ? null : Buffer.from(bytes), modifiedTime: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString() });
    return id;
  };
  /** path（/a/b/c.txt）で作る。途中の folder も作る。戻り値：最後の id */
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
  const tokens = new Set();
  const meta = (x) => ({ id: x.id, name: x.name, mimeType: x.mimeType, parents: x.parents, modifiedTime: x.modifiedTime, ...(x.bytes ? { size: String(x.bytes.length) } : {}) });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      state.calls.push({ method: req.method, path: url.pathname, q: url.searchParams.get('q') });
      const send = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
      if (url.pathname === '/token') {
        const q = new URLSearchParams(Buffer.concat(chunks).toString());
        if (req.method !== 'POST' || q.get('grant_type') !== 'refresh_token' || q.get('refresh_token') !== refreshToken || q.get('client_id') !== clientId || q.get('client_secret') !== clientSecret) return send(400, { error: 'invalid_grant' });
        const t = `ya29.tok-${tokens.size + 1}`;
        tokens.add(t);
        return send(200, { access_token: t, expires_in: 3599, token_type: 'Bearer', scope: state.scope });
      }
      if (req.method !== 'GET') return send(405, { error: { code: 405, message: 'method not allowed in mock' } });
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (!auth || !tokens.has(auth[1])) return send(401, { error: { code: 401, message: 'unauthorized' } });
      if (url.pathname === '/drive/v3/files') {
        const q = url.searchParams.get('q') ?? '';
        let hits = [...items.values()].filter((x) => x.id !== 'ROOT');
        const inParents = /^'([^']+)' in parents and trashed = false$/.exec(q);
        const nameHas = /^name contains '((?:[^'\\]|\\.)*)' and trashed = false$/.exec(q);
        if (inParents) { const id = inParents[1] === 'root' ? 'ROOT' : inParents[1]; hits = hits.filter((x) => x.parents.includes(id)); }
        else if (nameHas) { const w = nameHas[1].replace(/\\(.)/g, '$1').toLowerCase(); hits = hits.filter((x) => x.name.toLowerCase().includes(w)); }
        else return send(400, { error: { code: 400, message: 'bad q' } });
        const size = Number(url.searchParams.get('pageSize') ?? 100);
        return send(200, { files: hits.slice(0, size).map(meta), ...(hits.length > size ? { nextPageToken: 'more' } : {}) });
      }
      const m = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(url.pathname);
      if (m) {
        const id = m[1] === 'root' ? 'ROOT' : m[1];
        const x = items.get(id);
        if (!x) return send(404, { error: { code: 404, message: 'File not found' } });
        if (m[2]) {
          const mt = url.searchParams.get('mimeType');
          if (!x.mimeType.startsWith('application/vnd.google-apps.') || !x.bytes) return send(400, { error: { code: 400, message: 'export not supported' } });
          res.writeHead(200, { 'content-type': mt, 'content-length': x.bytes.length });
          return res.end(x.bytes);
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
    credentials: { clientId, clientSecret, refreshToken },
    close: () => new Promise((r) => server.close(r)),
  };
}
