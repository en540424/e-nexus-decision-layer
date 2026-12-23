/**
 * 家の外の控えだけに触る Dropbox の client（2026-12-23・docs/offsite-backup.md）。書く app（App folder の資格情報）を使い、全部の path を /Mac mini控え/ の下に限る。
 * できるのは：一覧・新しく置く（add）・同じ file の新しい版（rev つきの update＝前の版は Dropbox の履歴に 30 日）・アカウントの空きを見る、だけ。
 * **消す・動かす・共有する呼び出しは無い**（一方通行。T7 で消しても控えに残る）。
 * 上げる速さ：1 回の本文を 32 KiB ずつ、上限の速さで書く（MT5 の通信に響かせない）。Mac 本体に file を作らない。
 */
import http from 'node:http';
import https from 'node:https';
import { API, CONTENT, headerJson } from '../dropbox/client.mjs';
import { contentHash } from '../dropbox/content-hash.mjs';

export const OFFSITE_ROOT = '/Mac mini控え';
export const SINGLE_MAX = 8 * 1024 * 1024;
export const CHUNK = 8 * 1024 * 1024;
const PIECE = 32 * 1024;

export class OffsiteError extends Error {
  constructor(code, { retryable = false, retryAfter = null } = {}) { super(code); this.code = code; this.retryable = retryable; this.retryAfter = retryAfter; }
}
const key = (p) => p.normalize('NFC').toLowerCase();

export function assertOffsitePath(p) {
  if (typeof p !== 'string' || p.includes('\0') || p.split('/').some((s) => s === '.' || s === '..') || p.includes('//')) throw new OffsiteError('offsite_path_outside');
  if (key(p) !== key(OFFSITE_ROOT) && !key(p).startsWith(`${key(OFFSITE_ROOT)}/`)) throw new OffsiteError('offsite_path_outside');
  return p;
}

function errorOf(status, j, headers = {}) {
  const parts = typeof j?.error_summary === 'string' ? j.error_summary.split('/').map((x) => x.replace(/[^a-z_]/g, '')).filter(Boolean) : [];
  if (status === 401) return new OffsiteError(parts[0] === 'missing_scope' ? 'dropbox_missing_scope' : 'dropbox_auth');
  if (status === 409) return new OffsiteError(`dropbox_${parts.slice(0, 2).join('_') || 'conflict'}`.slice(0, 48));
  if (status === 429) return new OffsiteError('dropbox_rate_limited', { retryable: true, retryAfter: Number(headers['retry-after']) || null });
  if (status >= 500) return new OffsiteError('dropbox_unavailable', { retryable: true });
  return new OffsiteError('dropbox_bad_request');
}

export function createOffsiteClient({ credentials, maxBytesPerSec, api = API, content = CONTENT, fetchImpl = fetch, timeoutMs = 60_000 }) {
  if (!credentials?.appKey || !credentials?.refreshToken) throw new OffsiteError('not_configured');
  if (!(maxBytesPerSec > 0)) throw new OffsiteError('rate_missing');
  let token = null; let until = 0;
  let nextAt = 0; // 次の 1 片を送ってよい時刻（file をまたいで続く＝小さな file が並んでも上限を超えない）
  async function post(url, init) {
    try { const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }); return { status: r.status, headers: Object.fromEntries(r.headers), j: await r.json().catch(() => null) }; } catch { throw new OffsiteError('dropbox_network', { retryable: true }); }
  }
  async function access() {
    if (token && Date.now() < until) return token;
    const { status, j } = await post(`${api}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken, client_id: credentials.appKey }) });
    if (status !== 200 || typeof j?.access_token !== 'string') throw status >= 500 ? new OffsiteError('dropbox_unavailable', { retryable: true }) : new OffsiteError('dropbox_auth');
    token = j.access_token; until = Date.now() + Math.max(60, Number(j.expires_in) || 3600) * 1000 - 120_000;
    return token;
  }
  async function rpc(endpoint, args) {
    const { status, headers, j } = await post(`${api}/2/${endpoint}`, { method: 'POST', headers: { authorization: `Bearer ${await access()}`, 'content-type': 'application/json' }, body: JSON.stringify(args) });
    if (status !== 200) throw errorOf(status, j, headers);
    return j;
  }
  /** 速さの上限つきの送信。1 片ごとに、その大きさの分だけ次の送信を遅らせる */
  function send(endpoint, arg, body, auth) {
    return new Promise((resolve, reject) => {
      const u = new URL(`${content}/2/${endpoint}`);
      const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/octet-stream', 'content-length': body.length, 'dropbox-api-arg': headerJson(arg) } });
      let timer = null; let done = false;
      const end = (fn, v) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(whole); fn(v); };
      const whole = setTimeout(() => req.destroy(new Error('too_long')), timeoutMs * 2 + (body.length / maxBytesPerSec) * 3000); // 少しずつ返し続ける相手でも必ず終わる
      req.setTimeout(timeoutMs, () => req.destroy(new Error('idle')));
      req.on('error', () => end(reject, new OffsiteError('dropbox_network', { retryable: true })));
      req.on('response', (res) => {
        const parts = [];
        res.on('data', (d) => parts.push(d));
        res.on('error', () => end(reject, new OffsiteError('dropbox_network', { retryable: true })));
        res.on('end', () => {
          let j = null; try { j = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* 空 */ }
          if (res.statusCode !== 200) { req.destroy(); end(reject, errorOf(res.statusCode, j, res.headers)); } else end(resolve, j);
        });
      });
      let off = 0;
      const step = () => {
        if (done) return;
        if (off >= body.length) { req.end(); return; }
        const wait = nextAt - performance.now();
        if (wait > 0) { timer = setTimeout(step, wait); return; }
        const piece = body.subarray(off, off + PIECE); off += piece.length;
        nextAt = performance.now() + (piece.length / maxBytesPerSec) * 1000;
        if (req.write(piece)) step(); else req.once('drain', step);
      };
      step();
    });
  }
  const meta = (e) => ({ path: e.path_display, size: e.size, rev: e.rev, content_hash: e.content_hash });
  return Object.freeze({
    /** 控えの全部の file：Map(小文字・NFC の path → { path, size, rev, content_hash })。まだ無ければ空 */
    async listAll() {
      const out = new Map();
      let j;
      try { j = await rpc('files/list_folder', { path: assertOffsitePath(OFFSITE_ROOT), recursive: true, include_deleted: false, limit: 2000 }); } catch (e) { if (String(e.code).startsWith('dropbox_path_not_found')) return out; throw e; }
      for (let n = 0; n < 1000; n += 1) {
        for (const e of j.entries ?? []) if (e['.tag'] === 'file') out.set(key(e.path_display), meta(e));
        if (!j.has_more) return out;
        j = await rpc('files/list_folder/continue', { cursor: j.cursor });
      }
      throw new OffsiteError('offsite_too_many');
    },
    /** rev なし＝新しい file だけ（在れば conflict・上書きしない）／rev あり＝その版の時だけ新しい版に。上げた物の hash が手元と同じかを必ず見る */
    async upload(p, buf, { rev = null, mtimeMs = null } = {}) {
      const commit = { path: assertOffsitePath(p), mode: rev ? { '.tag': 'update', update: rev } : { '.tag': 'add' }, autorename: false, mute: true, strict_conflict: true, ...(mtimeMs ? { client_modified: `${new Date(mtimeMs).toISOString().slice(0, 19)}Z` } : {}) };
      const local = contentHash(buf);
      let j;
      if (buf.length <= SINGLE_MAX) j = await send('files/upload', { ...commit, content_hash: local }, buf, await access());
      else {
        const s = await send('files/upload_session/start', { close: false }, Buffer.alloc(0), await access());
        if (typeof s?.session_id !== 'string') throw new OffsiteError('dropbox_bad_response');
        for (let off = 0; off < buf.length; off += CHUNK) {
          const part = buf.subarray(off, off + CHUNK);
          await send('files/upload_session/append_v2', { cursor: { session_id: s.session_id, offset: off }, close: off + CHUNK >= buf.length, content_hash: contentHash(part) }, part, await access());
        }
        j = await send('files/upload_session/finish', { cursor: { session_id: s.session_id, offset: buf.length }, commit }, Buffer.alloc(0), await access());
      }
      if (j?.content_hash !== local) throw new OffsiteError('dropbox_hash_mismatch');
      return meta(j);
    },
    /** アカウント全体の空き（bytes）。許可が無い・分からない時は null */
    async accountFree() {
      try {
        const j = await rpc('users/get_space_usage', null);
        const a = j.allocation ?? {};
        return a['.tag'] === 'individual' ? a.allocated - j.used : a['.tag'] === 'team' ? a.allocated - a.used : null;
      } catch { return null; }
    },
  });
}
