/**
 * 実行役（fix-op）の呼び出し（2026-12-23・docs/repair.md §4・§12）。Task Hub は信じない側の `enexus` で動き、鍵は持たない。
 * ここは「別ユーザーの決まった入口へ JSON を 1 つ渡して、JSON を 1 つ受ける」だけ：shell を通さない・引数なし・env は最小・出力と時間に上限。
 * 返事は画面と LLM に出る「信じない文」として扱う＝形を確かめ、長さを切り、制御・不可視の文字を除く。例外は投げない（失敗は { ok:false, code }）。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export const FIX_OP = '/usr/local/libexec/e-nexus-fixer/fix-op';
export const SUDO = '/usr/bin/sudo';
export const FIX_USER = 'enexus-fixer';
export const FIX_TIMEOUT_MS = 50_000; // intents.json の timeout_ms（60 秒）より短く
export const FIX_STDOUT_MAX = 512 * 1024;
export const FIX_STDIN_MAX = 2 * 1024 * 1024;
export const NOT_INSTALLED_JA = 'Mac mini に実行役がまだ入っていません。Human が準備のスクリプトを 1 回動かすと使えます。';

const CODE_RE = /^[a-z0-9_]{1,40}$/;
const PLAN_RE = /^fx-[0-9a-f]{40}$/;
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const UNSAFE_CHARS_G = new RegExp(UNSAFE_CHARS.source, 'gu');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 表示用に切りそろえる（文字 500・配列 60・項目 40・深さ 6） */
export function cleanValue(v, depth = 0) {
  if (typeof v === 'string') return [...v.replace(UNSAFE_CHARS_G, ' ')].slice(0, 500).join('');
  if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (v === null || depth >= 6) return null;
  if (Array.isArray(v)) return v.slice(0, 60).map((x) => cleanValue(x, depth + 1));
  if (!isPlain(v)) return null;
  return Object.fromEntries(Object.entries(v).slice(0, 40).filter(([k]) => /^[A-Za-z0-9_.-]{1,64}$/.test(k) && k !== '__proto__').map(([k, x]) => [k, cleanValue(x, depth + 1)]));
}

/** plan の params はカードと指紋の対象＝直さずに確かめる（少しでも外れたら返事ごと捨てる） */
function exactParams(p) {
  if (!isPlain(p) || Object.keys(p).sort().join(',') !== 'action,plan,say') return null;
  if (typeof p.action !== 'string' || !/^[a-z0-9.]{1,30}$/.test(p.action)) return null;
  if (typeof p.plan !== 'string' || !PLAN_RE.test(p.plan)) return null;
  if (!Array.isArray(p.say) || p.say.length > 30 || p.say.some((s) => typeof s !== 'string' || [...s].length > 200 || UNSAFE_CHARS.test(s))) return null;
  return { action: p.action, plan: p.plan, say: [...p.say] };
}

/** 返事 1 つの形。合わなければ null */
export function parseReply(text) {
  let r;
  try { r = JSON.parse(text); } catch { return null; }
  if (!isPlain(r) || typeof r.ok !== 'boolean' || typeof r.code !== 'string' || !CODE_RE.test(r.code)) return null;
  const out = { ok: r.ok, code: r.code };
  if (r.params !== undefined) { const p = exactParams(r.params); if (!p) return null; out.params = p; }
  if (typeof r.card_sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.card_sha256)) out.card_sha256 = r.card_sha256;
  if (r.result !== undefined) out.result = cleanValue(r.result);
  if (Array.isArray(r.say)) out.say = r.say.filter((s) => typeof s === 'string').slice(0, 30).map((s) => cleanValue(s));
  for (const k of ['version', 'vps', 'phone']) if (r[k] !== undefined) out[k] = cleanValue(r[k]);
  return out;
}

/** 既定の起動。{ status, stdout, stderr, timedOut, tooLarge, error } を返す（投げない） */
export function defaultSpawner({ cmd, args, env, input, signal, timeoutMs, maxBytes }) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let err = '';
    let settled = false;
    let child;
    let timer;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout: Buffer.concat(chunks).toString('utf8'), stderr: err, ...r });
    };
    try { child = nodeSpawn(cmd, args, { cwd: '/', env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (error) { done({ error }); return; }
    // 別ユーザーの子は kill が届かない・pipe を握り続けることがある＝待たずに返す（実行役の run は自分で最後まで進む）
    const give = (r) => { try { child.kill('SIGTERM'); } catch { /* 終わっている */ } child.stdout.destroy(); child.stderr.destroy(); child.unref(); done(r); };
    timer = setTimeout(() => give({ timedOut: true }), timeoutMs);
    signal?.addEventListener?.('abort', () => give({ timedOut: true }), { once: true });
    child.stdout.on('data', (d) => { size += d.length; if (size > maxBytes) give({ tooLarge: true }); else chunks.push(d); });
    child.stderr.on('data', (d) => { if (err.length < 2048) err += d.toString('utf8'); });
    child.stdin.on('error', () => { /* 読まずに終わった入口：返事の側で分かる */ });
    child.on('error', (error) => done({ error }));
    child.on('close', (status) => done({ status }));
    child.stdin.end(input);
  });
}

/** spawner・exists は試験が差し替える */
export function createFixClient({ spawner = defaultSpawner, exists = existsSync, timeoutMs = FIX_TIMEOUT_MS } = {}) {
  const no = (code, extra = {}) => ({ ok: false, code, ...extra });
  return {
    async call(request, { signal, timeoutMs: budget } = {}) {
      try {
        if (!exists(FIX_OP)) return no('fixer_not_installed', { say: [NOT_INSTALLED_JA] });
        const input = JSON.stringify(request);
        if (Buffer.byteLength(input, 'utf8') > FIX_STDIN_MAX) return no('kit_too_large');
        const r = await spawner({ cmd: SUDO, args: ['-n', '-u', FIX_USER, FIX_OP], env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, input, signal, timeoutMs: Math.min(budget ?? timeoutMs, timeoutMs), maxBytes: FIX_STDOUT_MAX });
        if (r?.timedOut) return no('fixer_timeout');
        if (r?.tooLarge || Buffer.byteLength(r?.stdout ?? '', 'utf8') > FIX_STDOUT_MAX) return no('fixer_reply_invalid');
        const reply = parseReply(r?.stdout ?? '');
        if (reply) return reply;
        // sudoers の 1 行やユーザーがまだ無い＝準備が済んでいない
        if (/password is required|unknown user/i.test(r?.stderr ?? '')) return no('fixer_not_installed', { say: [NOT_INSTALLED_JA] });
        return no(r?.status === 0 ? 'fixer_reply_invalid' : 'failed');
      } catch {
        return no('failed');
      }
    },
  };
}
