#!/usr/bin/env node
/**
 * n8n の中継（docs/repair.md §7・2026-12-23）。VPS の loopback だけで待つ。依存なし。
 *
 * なぜ要るか：n8n の公開 API の鍵は「実行の記録・削除」まで何でもできる。Mac には置かず、ここが持つ。Mac が持つのは中継の鍵（x-relay-key）だけで、
 * できるのは下の一覧の道だけ。一覧に無い物は 403 {"error":"not_allowed"}（kit の client はこれを「その機能は無い」と読む）。
 *
 * 設定 /etc/e-nexus/n8n-relay.json（root が書く・秘密は無い）：{"upstream":"http://<n8n>:<port>","port":8798,"key_sha256":"<64 hex>","workflows":["名前1","名前2","名前3"]}
 * API キー：systemd の LoadCredential の n8n-api-key（無ければ起きるが、鍵の合う要求には 503 not_configured）
 * log は method・path の形・status だけ（id・query・本文・header は書かない）
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMITS = Object.freeze({
  body_bytes: 4 * 1024 * 1024,
  response_bytes: 8 * 1024 * 1024,
  writes_per_hour: 60,
  reads_per_hour: 900,
  upstream_ms: 30_000,
  cache_ms: 60_000,
});
const HOUR = 3_600_000;
const ID = '([A-Za-z0-9_-]{1,64})';
/** 通す道の全部。shape は log に出す形。pins＝pinData を落とす（workflow の読み） */
const ROUTES = [
  { method: 'GET', re: /^\/api\/v1\/workflows$/, shape: '/api/v1/workflows', query: true, pins: true },
  { method: 'GET', re: new RegExp(`^/api/v1/workflows/${ID}$`), shape: '/api/v1/workflows/{id}', query: true, pins: true },
  { method: 'GET', re: /^\/api\/v1\/credentials$/, shape: '/api/v1/credentials', query: true, only: ['id', 'name', 'type', 'createdAt', 'updatedAt'] },
  { method: 'GET', re: /^\/api\/v1\/data-tables$/, shape: '/api/v1/data-tables', query: true },
  { method: 'GET', re: new RegExp(`^/api/v1/data-tables/${ID}/columns$`), shape: '/api/v1/data-tables/{id}/columns', query: true },
  { method: 'PUT', re: new RegExp(`^/api/v1/workflows/${ID}$`), shape: '/api/v1/workflows/{id}', write: 'put' },
  { method: 'POST', re: new RegExp(`^/api/v1/workflows/${ID}/activate$`), shape: '/api/v1/workflows/{id}/activate', write: 'activate' },
  { method: 'POST', re: new RegExp(`^/api/v1/workflows/${ID}/deactivate$`), shape: '/api/v1/workflows/{id}/deactivate', write: 'deactivate' },
  { method: 'GET', re: /^\/rest\/settings$/, shape: '/rest/settings', settings: true },
];
const PUT_KEYS = ['name', 'nodes', 'connections', 'settings'];
const ONCE_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'x-relay-key']);
const KEY_HEADER_RE = /^[\x21-\x7e]{16,512}$/;

class Refuse extends Error {
  constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra; }
}

export function parseConfig(raw) {
  const u = new URL(String(raw?.upstream ?? ''));
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('upstream');
  if (typeof raw.key_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.key_sha256)) throw new Error('key_sha256');
  const w = raw.workflows;
  // eslint-disable-next-line no-control-regex
  if (!Array.isArray(w) || w.length < 1 || w.length > 3 || !w.every((n) => typeof n === 'string' && n.length >= 1 && n.length <= 128 && !/[\u0000-\u001f\u007f]/.test(n))) throw new Error('workflows');
  const port = raw.port ?? 8798;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port');
  return { upstream: u, keyHash: Buffer.from(raw.key_sha256, 'hex'), workflows: [...w], port };
}

/** query は limit・cursor だけ。送られてきたままの文字で見る。cursor の % は base64 の 3 文字（%2B %2F %3D）だけ */
function parseQuery(q) {
  const out = new Map();
  if (q === null) return out;
  for (const part of q.split('&')) {
    const m = /^(limit|cursor)=(.*)$/s.exec(part);
    if (!m || out.has(m[1])) throw new Refuse(403, 'not_allowed');
    if (m[1] === 'limit' && !/^(?:[1-9][0-9]?|1[0-9][0-9]|2[0-4][0-9]|250)$/.test(m[2])) throw new Refuse(403, 'not_allowed');
    if (m[1] === 'cursor' && !(m[2].length <= 1024 && /^(?:[A-Za-z0-9_=+/.-]|%2B|%2F|%3D)+$/i.test(m[2]) && !/\.\.|\/\//.test(m[2]))) throw new Refuse(403, 'not_allowed');
    out.set(m[1], decodeURIComponent(m[2]));
  }
  return out;
}

/** 要求の行き先を決める。{ route, id, query } */
export function matchRoute(method, target) {
  if (typeof target !== 'string' || target.length > 2048 || !target.startsWith('/')) throw new Refuse(403, 'not_allowed'); // absolute-form・* は通さない
  const at = target.indexOf('?');
  const p = at < 0 ? target : target.slice(0, at);
  if (/%|\.\.|\/\/|;|\\|#/.test(p)) throw new Refuse(403, 'not_allowed');
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const m = route.re.exec(p);
    if (!m) continue;
    if (at >= 0 && !route.query) throw new Refuse(403, 'not_allowed');
    return { route, id: m[1] ?? null, query: parseQuery(at < 0 ? null : target.slice(at + 1)) };
  }
  throw new Refuse(403, 'not_allowed');
}

/** 返事から外へ出さない物を落とす：留めたデータ（電話の内容が入りうる）・staticData・持ち主の情報・credential の中身 */
function strip(v) {
  if (Array.isArray(v)) return v.map(strip);
  if (!v || typeof v !== 'object') return v;
  const out = { ...v };
  for (const k of ['pinData', 'staticData', 'shared']) delete out[k];
  if (out.activeVersion) out.activeVersion = strip(out.activeVersion);
  if (Array.isArray(out.data)) out.data = out.data.map(strip);
  return out;
}

function readBody(req, length) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > length) reject(new Refuse(400, 'bad_request')); else chunks.push(c); });
    req.on('end', () => (n === length ? resolve(Buffer.concat(chunks)) : reject(new Refuse(400, 'bad_request'))));
    req.on('error', () => reject(new Refuse(400, 'bad_request')));
    req.on('close', () => { if (!req.complete) reject(new Refuse(400, 'bad_request')); });
  });
}

export function startRelay({ config, apiKey = null, host = '127.0.0.1', clock = Date.now, log = defaultLog, limits = {} }) {
  const cfg = parseConfig(config);
  const L = { ...LIMITS, ...limits };
  const hits = { read: [], write: [] };
  let cache = null;

  const allow = (kind, max) => {
    const now = clock();
    hits[kind] = hits[kind].filter((t) => now - t < HOUR);
    if (hits[kind].length >= max) return false;
    hits[kind].push(now);
    return true;
  };

  /** n8n へは、ここで組み立てた要求だけを送る（相手の header は 1 つも写さない・転送は追わない） */
  function upstream(method, pathAndQuery, { body = null, auth = true } = {}) {
    const u = cfg.upstream;
    const headers = { accept: 'application/json', ...(auth ? { 'x-n8n-api-key': apiKey } : {}), ...(body !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : method === 'GET' ? {} : { 'content-length': 0 }) };
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Refuse(502, 'upstream_unreachable'));
      const r = (u.protocol === 'https:' ? httpsRequest : httpRequest)({ protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, method, path: pathAndQuery, headers, agent: false, signal: AbortSignal.timeout(L.upstream_ms) }, (res) => {
        const chunks = [];
        let n = 0;
        res.on('data', (c) => {
          n += c.length;
          if (n > L.response_bytes) { reject(new Refuse(502, 'response_too_large')); r.destroy(); } else chunks.push(c);
        });
        res.on('end', () => (res.complete ? resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }) : fail()));
        res.on('error', fail);
      });
      r.on('error', fail);
      r.end(body ?? undefined);
    });
  }

  function jsonOf(res) {
    if (res.status >= 300 && res.status < 400) throw new Refuse(502, 'upstream_redirect');
    if (res.status === 401 || res.status === 403) throw new Refuse(502, 'upstream_auth'); // 中継の鍵の誤りと取り違えないように別の code
    let j = null;
    if (res.text) { try { j = JSON.parse(res.text); } catch { if (res.status < 300) throw new Refuse(502, 'upstream_bad_json'); } }
    if (res.status < 200 || res.status >= 300) throw new Refuse(res.status, 'upstream', typeof j?.message === 'string' ? { message: j.message.slice(0, 200) } : undefined);
    return j;
  }

  /** 書いてよい id → 名前。設定の名前の workflow だけ。同じ名前が 2 つある時はどちらも書かせない */
  async function writable() {
    if (cache && clock() - cache.at < L.cache_ms) return cache.map;
    const found = new Map(cfg.workflows.map((n) => [n, []]));
    let cursor = null;
    for (let i = 0; i < 20; i += 1) {
      const j = jsonOf(await upstream('GET', `/api/v1/workflows?limit=100&excludePinnedData=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      for (const w of j?.data ?? []) if (w && !w.isArchived && typeof w.id === 'string' && found.has(w.name)) found.get(w.name).push(w.id);
      cursor = j?.nextCursor;
      if (!cursor) break;
    }
    if (cursor) throw new Refuse(502, 'upstream_too_many'); // 全部を見ていない時は、同じ名前が無いと言えない
    const map = new Map();
    for (const [name, ids] of found) if (ids.length === 1) map.set(ids[0], name);
    cache = { at: clock(), map };
    return map;
  }

  async function writeBody(req, kind) {
    const cl = req.headers['content-length'];
    if (typeof cl !== 'string' || !/^[0-9]{1,10}$/.test(cl)) throw new Refuse(411, 'length_required');
    if (Number(cl) > L.body_bytes) throw new Refuse(413, 'too_large');
    const text = (await readBody(req, Number(cl))).toString('utf8');
    if (kind !== 'put') {
      if (text !== '' && text !== '{}') throw new Refuse(400, 'bad_body');
      return kind === 'activate' ? '{}' : null;
    }
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw new Refuse(400, 'bad_body');
    let j;
    try { j = JSON.parse(text); } catch { throw new Refuse(400, 'bad_body'); }
    const obj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
    if (!obj(j) || Object.keys(j).some((k) => !PUT_KEYS.includes(k)) || typeof j.name !== 'string' || !Array.isArray(j.nodes) || !obj(j.connections) || (j.settings !== undefined && !obj(j.settings))) throw new Refuse(400, 'bad_body');
    return j;
  }

  async function handle(req, res, send, note) {
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (ONCE_HEADERS.has(name) && seen.has(name)) throw new Refuse(400, 'bad_request');
      seen.add(name);
    }
    // 生きているかだけ（鍵なし・この箱からの要求だけ。Tunnel からは Host が公開の名前なのでここに入らない）
    const local = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
    if (req.method === 'GET' && req.url === '/healthz' && local.includes(req.headers.host)) { note('/healthz'); return send(200, 'ok', 'text/plain'); }
    const key = req.headers['x-relay-key'];
    const digest = createHash('sha256').update(typeof key === 'string' && KEY_HEADER_RE.test(key) ? key : '').digest();
    if (!timingSafeEqual(digest, cfg.keyHash) || typeof key !== 'string') throw new Refuse(401, 'unauthorized');
    if (req.headers['transfer-encoding'] !== undefined) throw new Refuse(400, 'bad_request');
    const { route, id, query } = matchRoute(req.method, req.url);
    note(route.shape);
    if (!apiKey) throw new Refuse(503, 'not_configured');
    if (!route.write && !['', '0', undefined].includes(req.headers['content-length'])) throw new Refuse(400, 'bad_request');
    if (!allow(route.write ? 'write' : 'read', route.write ? L.writes_per_hour : L.reads_per_hour)) throw new Refuse(429, 'rate_limited');

    if (route.settings) {
      // 版だけに削る（他の項目には内側の URL などが入る）
      const j = jsonOf(await upstream('GET', '/rest/settings', { auth: false }));
      const v = j?.data?.versionCli ?? j?.versionCli ?? j?.data?.version ?? j?.version;
      return send(200, JSON.stringify({ data: typeof v === 'string' && /^\d+\.[0-9A-Za-z.+-]{1,30}$/.test(v) ? { versionCli: v } : {} }));
    }
    let body = null;
    if (route.write) {
      const got = await writeBody(req, route.write);
      const map = await writable();
      if (!map.has(id)) throw new Refuse(403, 'not_allowed');
      if (route.write === 'put') {
        if (got.name !== map.get(id)) throw new Refuse(403, 'not_allowed'); // 名前を替えて一覧から外したり、別の名前に化けさせない
        body = JSON.stringify(got);
      } else body = got;
    }
    const q = [...query].map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
    if (route.pins) q.push('excludePinnedData=true');
    const target = `${req.url.split('?')[0]}${q.length ? `?${q.join('&')}` : ''}`;
    const j = jsonOf(await upstream(route.method, target, { body }));
    if (route.only && Array.isArray(j?.data)) j.data = j.data.map((x) => Object.fromEntries(route.only.filter((k) => x && k in x).map((k) => [k, x[k]]))); // credential は見分ける項目だけ
    return send(200, j === null ? '' : JSON.stringify(strip(j)));
  }

  const server = createServer({ connectionsCheckingInterval: 1000, maxHeaderSize: 8 * 1024 }, (req, res) => {
    let shape = 'other';
    const method = ['GET', 'PUT', 'POST', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(req.method) ? req.method : 'OTHER';
    const send = (status, text, type = 'application/json') => {
      log('request', { method, path: shape, status });
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', connection: 'close' }).end(text);
    };
    handle(req, res, send, (s) => { shape = s; }).catch((e) => {
      const known = e instanceof Refuse;
      send(known ? e.status : 500, JSON.stringify({ error: known ? e.code : 'internal', ...(known ? e.extra : {}) }));
    });
  });
  server.maxConnections = 32;
  server.headersTimeout = 5000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 1000;
  server.maxRequestsPerSocket = 1; // 続けて送られた 2 つ目は処理しない
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, host, () => resolve({ server, port: server.address().port }));
  });
}

function defaultLog(code, extra = {}) { process.stderr.write(`${JSON.stringify({ component: 'edl-n8n-relay', code, ...extra })}\n`); }

export function loadApiKey(env) {
  if (!env.CREDENTIALS_DIRECTORY) return null;
  try {
    const k = readFileSync(path.join(env.CREDENTIALS_DIRECTORY, 'n8n-api-key'), 'utf8').trim();
    return /^[\x21-\x7e]{16,1024}$/.test(k) ? k : null;
  } catch { return null; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(readFileSync(process.env.N8N_RELAY_CONFIG || '/etc/e-nexus/n8n-relay.json', 'utf8'));
    if (process.argv[2] === '--check') { parseConfig(config); console.log('check=OK'); process.exit(0); }
    const apiKey = loadApiKey(process.env);
    const r = await startRelay({ config, apiKey });
    defaultLog('listening', { port: r.port, api_key: apiKey ? 'present' : 'missing' });
  } catch {
    defaultLog('start_failed');
    process.exit(2);
  }
}
