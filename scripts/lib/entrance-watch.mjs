/**
 * 外の入口（電話 AI 受付・Discord の電話帳登録）の見張り（2026-12-23・VPS の再起動の後に n8n が止まったまま 5 週間気づけなかったため）。
 *
 * 外から Cloudflare → VPS → n8n を通して GET を 1 回だけ送る（失敗した時だけもう 1 回）。鍵・本文は送らない。
 * 入口は POST 専用の Webhook だけを置く：n8n は GET に「この Webhook は GET では登録されていない」の 404 を返すだけで、workflow は動かない。
 * GET を受ける Webhook を置いてはいけない（見張りのたびに動く）。
 * URL は repo に書かない（公開 repo）。<mac-runtime-state>/entrances.json に置く。無ければ項目なし（休眠）。
 *   {"schema":"entrances/v1","entrances":{"phone":"https://…","discord":"https://…"}}
 * 値はコードだけ（URL・応答の中身は記録にも通知にも出さない）。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from './task-hub/safe-read.mjs';

export const ENTRANCE_FILE = 'entrances.json';
/** 置いてよい名前と項目の id。文言は alert-policy・ops-classify */
export const ENTRANCE_IDS = Object.freeze({ phone: 'phone_entrance', discord: 'discord_entrance' });
export const ENTRANCE_CODES = Object.freeze(['ok', 'down', 'inactive', 'unreachable', 'unexpected', 'config_invalid']);
/** 2 回で最長 11 秒。host-health は資源の読み取りと並べて待つ */
export const PROBE = Object.freeze({ timeout_ms: 5000, retry_ms: 1000, max_body: 2048 });

/** n8n の応答の読み分け。動いている n8n は、POST 専用の Webhook への GET に 404 と固定の文を返す */
export function classifyReply(status, body) {
  const text = String(body ?? '');
  if (status === 404 && /not registered for GET requests/i.test(text)) return 'ok';
  if (status === 404 && /webhook .{0,200}is not registered/is.test(text)) return 'inactive'; // n8n は動いているが workflow が止まっている
  if (status >= 500) return 'down'; // Cloudflare の 502・52x・530 と n8n の 5xx
  return 'unexpected';
}

async function readSome(res, max) {
  const reader = res.body?.getReader?.();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString('utf8').slice(0, max);
}

async function probeOnce(url, { fetchImpl, timeoutMs }) {
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return classifyReply(res.status, await readSome(res, PROBE.max_body));
  } catch {
    return 'unreachable';
  }
}

/** 戻り値は ENTRANCE_CODES のどれか。投げない */
export async function probeEntrance(url, { fetchImpl = globalThis.fetch, timeoutMs = PROBE.timeout_ms, retryMs = PROBE.retry_ms } = {}) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return 'config_invalid';
  }
  if (target.protocol !== 'https:' || target.username || target.password) return 'config_invalid';
  const first = await probeOnce(target.href, { fetchImpl, timeoutMs });
  if (first === 'ok') return first;
  await new Promise((resolve) => { setTimeout(resolve, retryMs); });
  return probeOnce(target.href, { fetchImpl, timeoutMs });
}

/** 設定の全部を同時に見る。戻り値は { id, code } の並び（設定が無ければ []）。投げない */
export async function observeEntrances(dir, options = {}) {
  try {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !existsSync(path.join(dir, ENTRANCE_FILE))) return [];
    const all = (code) => Object.values(ENTRANCE_IDS).map((id) => ({ id, code }));
    const j = readJsonSafe(path.join(dir, ENTRANCE_FILE), 4096);
    const entries = j?.schema === 'entrances/v1' && j.entrances && typeof j.entrances === 'object' && !Array.isArray(j.entrances) ? Object.entries(j.entrances) : [];
    if (!entries.length || entries.some(([name]) => !Object.hasOwn(ENTRANCE_IDS, name))) return all('config_invalid');
    return await Promise.all(entries.map(async ([name, url]) => ({ id: ENTRANCE_IDS[name], code: await probeEntrance(url, options) })));
  } catch {
    return [];
  }
}

/** 項目。hasRoute が false（Mac の回線が無い）の時の unreachable は入口の異常と言わない */
export function entranceItems(observed, { hasRoute = true } = {}) {
  return (observed ?? []).map(({ id, code }) => ({ id, level: code === 'ok' ? 'ok' : code === 'unreachable' && !hasRoute ? 'unknown' : 'warn', value: code, kind: 'state' }));
}
