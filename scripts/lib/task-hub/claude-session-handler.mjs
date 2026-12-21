/**
 * claude.session.start（2026-12-18・Human 決定「Duet から Mac mini の Claude Code を使う」・docs/claude-code-remote.md）。
 * 承認（human_required・Duet のカードか Mac の端末）の後だけ、Mac mini で Claude Code の新しいセッションを background で始める：
 *
 *   ~/.local/bin/claude --bg --remote-control <name> --permission-mode auto -- <prompt>
 *
 * 守り（文ではなく code で強制）：
 *   - 権限は auto 固定（2026-12-21 Human 決定：普段どおり自動モード。deny〈approve_task・reject_task〉と Hook の拒否は auto でも効く）。bypassPermissions・dontAsk・--dangerously-skip-permissions・他の mode は組み立てに存在しない
 *   - prompt は argv の 1 要素（shell を通さない・`--` の後ろ＝先頭が - でも option と読まれない）
 *   - env は許可した名前だけを新しく作る（HOME・PATH・USER・LANG・TMPDIR）。ANTHROPIC_*・CLAUDE_CODE_*・CLAUDECODE・VSCODE_*・CURSOR_* 等は process.env から写さない
 *     （従量課金の鍵を持ち込まない＝claude.ai の login〈Max の定額〉だけを使う）
 *   - cwd は folder の enum の 2 つだけ（任意の path は受けない）
 *   - 出力は返さない：background の session id の形（uuid か英数 8〜12 桁）に合った時だけ id を返す。それ以外の文は捨てる
 * 失敗は coded error：claude_missing・claude_spawn_failed・claude_timeout・folder_missing・params_invalid。どれも再試行しない（もう始まっているかもしれない）・expected（Hub 全体の連続失敗の数えに入れない＝この intent の失敗で Task Hub が PAUSE しない）
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fail } from './handler-error.mjs';

/** folder の enum → HOME からの相対（intents.json の params_schema と同じ 2 つ） */
export const FOLDERS = Object.freeze({
  'e-nexus-runtime': 'e-nexus-runtime',
  'e-nexus-decision-layer': path.join('e-nexus-runtime', 'e-nexus-decision-layer'),
});
export const PERMISSION_MODE = 'auto';
export const OPEN_HINT = 'claude.ai/code の Remote Control（Mac mini）か Duet';
/** 子 process に渡してよい環境変数の名前（これ以外は渡さない） */
export const ENV_ALLOW = Object.freeze(['HOME', 'PATH', 'USER', 'LANG', 'TMPDIR']);
const SAFE_PATH = (home) => `${home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
/** params.name（先頭は英数字＝`--…` が option に読まれない）。argv の name は必ず duet- を前に付けた物（先頭が - になる道を作らない） */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
/** 台帳の params_schema の prompt の上限（依頼の封筒の上限に合わせて 2000・2026-12-18） */
export const PROMPT_MAX = 2000;
const SPAWN_TIMEOUT_MS = 25_000; // intents.json の timeout_ms（30 秒）より短く
const STDOUT_MAX = 8192;
const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const BG_RE = /backgrounded\s*[·•-]\s*([a-z0-9]{8,12})\b/i; // 実機の出力：`backgrounded · 42373f54`（2.1.352）
const ATTACH_RE = /\bclaude\s+attach\s+([a-z0-9]{8,12})\b/i;
const LABELED_RE = /\b(?:session(?:\s+id)?|id)\s*[:=]?\s*([A-Za-z0-9]{8,12})\b/i;

/** 子 process の環境（新しく作る・process.env の他の物は写さない） */
export function cleanEnv(home, src = process.env) {
  const env = { HOME: home, PATH: SAFE_PATH(home), LANG: typeof src.LANG === 'string' && /^[A-Za-z0-9_.@-]{1,40}$/.test(src.LANG) ? src.LANG : 'en_US.UTF-8' };
  if (typeof src.USER === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(src.USER)) env.USER = src.USER;
  if (typeof src.TMPDIR === 'string' && src.TMPDIR.startsWith('/') && src.TMPDIR.length < 256) env.TMPDIR = src.TMPDIR;
  return env;
}

/** claude に渡す argv（先頭の claude の path は含めない）。name・prompt は 1 要素のまま */
export function buildArgs({ name, prompt }) {
  return ['--bg', '--remote-control', name, '--permission-mode', PERMISSION_MODE, '--', prompt];
}

/** background の session id を stdout から読む（形が合う物だけ。合わなければ undefined） */
export function parseSessionId(stdout) {
  const text = String(stdout ?? '').slice(0, STDOUT_MAX);
  return UUID_RE.exec(text)?.[1] ?? BG_RE.exec(text)?.[1] ?? ATTACH_RE.exec(text)?.[1] ?? LABELED_RE.exec(text)?.[1];
}

/** 既定の起動：shell なし・stdin なし・出力は小さく集める・signal／時間切れで殺す。{ status, stdout, timedOut, error } を返す */
export function defaultSpawner({ cmd, args, cwd, env, signal, timeoutMs = SPAWN_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let child;
    try { child = nodeSpawn(cmd, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (error) { resolve({ status: null, stdout: '', error }); return; }
    const stop = () => { try { child.kill('SIGKILL'); } catch { /* 終わっている */ } };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener?.('abort', () => { timedOut = true; stop(); }, { once: true });
    child.stdout.on('data', (d) => { if (out.length < STDOUT_MAX) out += d.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: null, stdout: '', error }); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout: out.slice(0, STDOUT_MAX), timedOut }); });
  });
}

const FAIL = Object.freeze({ retryable: false, expected: true });
const executable = (file) => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } };

/** handler を作る。spawner・home・bin・env は test が差し替える */
export function createClaudeSessionHandler({ spawner = defaultSpawner, home = homedir(), bin = null, env = process.env, isExecutable = executable } = {}) {
  const claude = bin ?? path.join(home, '.local', 'bin', 'claude');
  return {
    resumable: false, // 始めてしまった session は二度始めない（途中で止まったら Human が見る）
    async run({ task, signal }) {
      const p = task?.params ?? {};
      if (typeof p.prompt !== 'string' || p.prompt.length < 1 || p.prompt.length > PROMPT_MAX) throw fail('params_invalid', FAIL);
      const folder = p.folder ?? 'e-nexus-runtime';
      if (!Object.hasOwn(FOLDERS, folder)) throw fail('params_invalid', FAIL);
      const short = String(task?.task_id ?? '').replace(/[^0-9a-f]/g, '').slice(-8) || 'task';
      if (p.name !== undefined && (typeof p.name !== 'string' || !NAME_RE.test(p.name))) throw fail('params_invalid', FAIL);
      const name = `duet-${p.name ?? short}`;
      if (!isExecutable(claude)) throw fail('claude_missing', FAIL);
      const cwd = path.join(home, FOLDERS[folder]);
      let st = null;
      try { st = statSync(cwd); } catch { st = null; }
      if (!st?.isDirectory()) throw fail('folder_missing', FAIL);
      const r = await spawner({ cmd: claude, args: buildArgs({ name, prompt: p.prompt }), cwd, env: cleanEnv(home, env), signal, timeoutMs: SPAWN_TIMEOUT_MS });
      if (r?.timedOut) throw fail('claude_timeout', FAIL);
      if (r?.error?.code === 'ENOENT' && r.error.path === claude) throw fail('claude_missing', FAIL);
      if (r?.error || r?.status !== 0) throw fail('claude_spawn_failed', FAIL);
      const id = parseSessionId(r.stdout);
      return { result: { started: true, session: { ...(id ? { id } : {}), name, folder, permission_mode: PERMISSION_MODE }, open: OPEN_HINT, ...(id ? { follow: `Mac で claude attach ${id} / claude logs ${id}、または claude.ai/code（Remote Control）` } : {}) } };
    },
  };
}

export const CLAUDE_SESSION_HANDLER = createClaudeSessionHandler();
