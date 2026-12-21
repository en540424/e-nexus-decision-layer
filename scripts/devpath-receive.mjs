#!/usr/bin/env node
/**
 * 開発用の道の受け口（2026-12-21・docs/devpath.md）。依存ゼロ。
 * Mac mini の「専用 sshd」の ForceCommand（authorized_keys の command="…"）として動く。ノート PC からの
 * 1 回の ssh につき 1 回起動し、SSH_ORIGINAL_COMMAND の 1 行だけを見て、下の動詞のどれかだけをする。shell は一度も使わない。
 *
 *   node scripts/devpath-receive.mjs --pc <PC の名前>
 *
 * 動詞（これ以外は {ok:false, code:"not_allowed"}）：
 *   put  <area> <相対 path>                      標準入力が中身。T7 の決まった置き場へ（上書きしない）
 *   putv <area> <size> <sha256> <相対 path>      put と同じ。中身の大きさと sha256 が合わなければ置かずに消す（途中で切れた時の保険）
 *   git-pull <repo>                              許可した repo だけ `git pull --ff-only`
 *   ping                                         T7 が付いているかと空き
 * area：dev-e-step／dev-e-nexus／dev-ai（各ブランドの「01_開発」）と laptop-backup（「03_AI基盤/02_ノートPCの控え/<--pc の名前>」）。
 * laptop-backup の PC の名前は --pc（authorized_keys に書く＝Human が決める）で決まり、クライアントは他の PC の場所を選べない。
 * 応答は標準出力に JSON 1 行 {ok, code, path, size, sha256}。exit：0＝ok／1＝それ以外。
 *
 * 守ること：消す・上書きする・移す処理は無い（temp は自分が作った物だけ消す）。path は 1 段ずつ lstat で解き、symlink・フォルダでない物が
 * 途中にあれば拒否（T7 は exFAT で macOS は NFD の名前を返すので、比べる時だけ NFC。scripts/t7-backup.mjs と同じ型）。
 * 監査の 1 行（時刻・PC・動詞・area・大きさ・コード。中身と path は書かない）を mac-runtime-state/devpath/audit.jsonl へ足す。
 *
 * 試験用の差し替え（EDL_DEVPATH_T7_ROOT など）は EDL_DEVPATH_TEST=1 が一緒にある時だけ効く。ssh のクライアントは環境変数を渡せない
 * （専用 sshd は PermitUserEnvironment no・AcceptEnv なし）ので、本番の置き場は変えられない。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, statfsSync, unlinkSync, renameSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { t7Accessible } from './lib/t7/t7.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;
export const LAYOUT_FILE = join(REPO, 'policies', 'storage', 't7-layout.json');
export const MAX_BYTES = 20 * GIB;
export const MIN_FREE_BYTES = 20 * GIB;
export const MAX_SEGMENTS = 4;
export const MAX_SEGMENT_CHARS = 120;
export const GIT_REPOS = ['e-nexus-decision-layer', 'en-generate-hub', 'en-product-hub', 'en-sns-hub', 'e-nexus-crm-core'];
export const GIT_TIMEOUT_MS = 120_000;
export const STALE_PART_MS = 24 * 3600 * 1000;
export const DEV_AREAS = { 'dev-e-step': 'e-step', 'dev-e-nexus': 'e-nexus', 'dev-ai': 'ai-base' };
const nfc = (s) => s.normalize('NFC');

/** 制御文字・書式文字（ゼロ幅・bidi を含む）・行区切り・exFAT で使えない文字 */
const BAD_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"*/:<>?\\|]/u;

/** 相対 path の 1 段の検査。ok なら NFC にそろえた名前、だめなら null */
export function cleanSegment(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  const s = nfc(raw);
  if (s === '.' || s === '..' || s.startsWith('.')) return null;
  if (s.length > MAX_SEGMENT_CHARS || BAD_CHARS.test(s)) return null;
  if (s !== s.trim() || s.endsWith('.')) return null; // 前後の空白・末尾の点は exFAT／Windows で別の名前になる
  return s;
}

/** 「a/b/c」を 4 段以内の NFC の名前の並びに。だめなら null */
export function parseRelPath(rel) {
  if (typeof rel !== 'string' || rel === '') return null;
  const parts = rel.split('/');
  if (parts.length > MAX_SEGMENTS) return null;
  const out = [];
  for (const p of parts) { const c = cleanSegment(p); if (c === null) return null; out.push(c); }
  return out;
}

export function loadLayout(file = LAYOUT_FILE) {
  const l = JSON.parse(readFileSync(file, 'utf8'));
  if (l.schema !== 'enexus-t7-layout-v1' || !l.brands || !l.roles) throw new Error('t7-layout の形が違う');
  return l;
}

/** area → 既にあるはずの T7 内の path の段（NFC）と、自動で作ってよい 1 段（laptop-backup の PC の名前） */
export function areaSlots(layout, area, pc) {
  if (area === 'laptop-backup') return { base: [layout.brands['ai-base'].dir, layout.roles.laptop_backup].map(nfc), make: [pc] };
  const b = DEV_AREAS[area];
  if (!b) return null;
  return { base: [layout.brands[b].dir, layout.roles.dev].map(nfc), make: [] };
}

/** dir の中の名前を NFC で比べて生の名前と lstat に解く。無ければ null・同じ NFC が 2 つあれば ambiguous */
function child(dir, name) {
  const hits = readdirSync(dir).filter((n) => nfc(n) === nfc(name));
  if (hits.length > 1) return { ambiguous: true };
  if (!hits.length) return null;
  const p = join(dir, hits[0]);
  return { raw: hits[0], path: p, st: lstatSync(p) };
}

/** 1 段ずつ本物のフォルダへ進む。create なら無い段は mkdir。symlink・フォルダでない・曖昧は throw（code を持つ） */
function walkDirs(start, names, create) {
  let cur = start;
  for (const n of names) {
    let c = child(cur, n);
    if (c === null) {
      if (!create) throw coded('area_missing');
      mkdirSync(join(cur, n), { mode: 0o755 });
      c = child(cur, n);
      if (c === null || c.ambiguous) throw coded('path_blocked');
    }
    if (c.ambiguous || c.st.isSymbolicLink() || !c.st.isDirectory()) throw coded('path_blocked');
    cur = c.path;
  }
  return cur;
}

function coded(code) { const e = new Error(code); e.code_ = code; return e; }

/** 本番の設定（試験の差し替えは EDL_DEVPATH_TEST=1 の時だけ） */
export function resolveConfig(env = process.env, layout = loadLayout()) {
  const test = env.EDL_DEVPATH_TEST === '1';
  const num = (v, d) => (test && v !== undefined && /^\d+$/.test(v) ? Number(v) : d);
  return {
    test,
    root: test && env.EDL_DEVPATH_T7_ROOT ? env.EDL_DEVPATH_T7_ROOT : layout.volume,
    stateDir: test && env.EDL_DEVPATH_STATE_DIR ? env.EDL_DEVPATH_STATE_DIR : join(homedir(), 'e-nexus-runtime', 'mac-runtime-state', 'devpath'),
    gitBase: test && env.EDL_DEVPATH_GIT_BASE ? env.EDL_DEVPATH_GIT_BASE : join(homedir(), 'e-nexus-runtime'),
    maxBytes: num(env.EDL_DEVPATH_MAX_BYTES, MAX_BYTES),
    minFree: num(env.EDL_DEVPATH_MIN_FREE_BYTES, MIN_FREE_BYTES),
    gitTimeoutMs: num(env.EDL_DEVPATH_GIT_TIMEOUT_MS, GIT_TIMEOUT_MS),
    accessible: test && env.EDL_DEVPATH_FAKE_UNREADABLE === '1' ? () => false : test ? () => true : t7Accessible,
    layout,
  };
}

/** T7 が付いているか。本番は「/Volumes の別の volume」であること（空のフォルダだけが残っている状態を付いているとみなさない）。試験は存在だけ */
function t7Mounted(cfg) {
  try {
    const st = lstatSync(cfg.root);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (cfg.test) return true;
    return st.dev !== lstatSync(dirname(cfg.root)).dev;
  } catch { return false; }
}

function freeBytes(cfg) {
  try { const s = statfsSync(cfg.root); return Number(s.bavail) * Number(s.bsize); } catch { return NaN; }
}

function audit(cfg, pc, verb, area, size, code) {
  try {
    mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
    appendFileSync(join(cfg.stateDir, 'audit.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), pc, verb, area: area ?? null, size: size ?? null, code })}\n`);
  } catch { /* 監査の書き込み失敗で本体を止めない */ }
}

const reply = (ok, code, extra = {}) => ({ ok, code, ...extra });

/** 今の 1 件の temp と、取った名前（signal で切られた時の後始末用。この process は 1 件だけ扱う） */
const active = { staging: null, reserved: null };
export function cleanupActive() {
  if (active.staging) { try { unlinkSync(active.staging); } catch { /* 無ければよい */ } }
  if (active.reserved) { try { if (lstatSync(active.reserved).size === 0) unlinkSync(active.reserved); } catch { /* 自分が取った空の物だけ */ } }
  active.staging = null; active.reserved = null;
}

/** 自分の staging の 24 時間より古い .part を消す（切れた接続で残った物。名前が .part の普通の file だけ） */
export function sweepStale(staging, now = Date.now()) {
  try {
    for (const n of readdirSync(staging)) {
      if (!n.endsWith('.part')) continue;
      const p = join(staging, n);
      try { const st = lstatSync(p); if (st.isFile() && now - st.mtimeMs > STALE_PART_MS) unlinkSync(p); } catch { /* 次へ */ }
    }
  } catch { /* staging が読めなければ何もしない */ }
}

/** put / putv。stdin は AsyncIterable<Buffer> */
async function doPut(cfg, pc, area, rel, stdin, expect) {
  const slots = areaSlots(cfg.layout, area, pc);
  if (!slots) return reply(false, 'bad_area');
  const parts = parseRelPath(rel);
  if (!parts) return reply(false, 'bad_path');
  if (!t7Mounted(cfg)) return reply(false, 't7_missing');
  // launchd 起動の node は「取り外し可能なボリューム」の許可が無いと T7 の最初の readdir で固まる（TCC）。5 秒の別 process で確かめ、固まらず断る
  if (!cfg.accessible(cfg.root)) return reply(false, 't7_unreadable');
  const free = freeBytes(cfg);
  if (!Number.isFinite(free) || free < cfg.minFree) return reply(false, 'no_space');
  const room = Math.min(cfg.maxBytes, free - cfg.minFree);
  if (expect && expect.size > room) return reply(false, expect.size > cfg.maxBytes ? 'too_large' : 'no_space');

  let stagingFile = null; let reserved = null; let done = false;
  try {
    // 置き場まで先に解く（symlink・フォルダでない物があれば、temp を作る前に拒否）
    const baseDir = walkDirs(cfg.root, slots.base, false);
    const destDir = walkDirs(baseDir, [...slots.make, ...parts.slice(0, -1)], true);
    const name = parts[parts.length - 1];
    if (child(destDir, name) !== null) return reply(false, 'exists');
    // temp は T7 の program_dir の中（同じ volume＝最後は rename だけ）
    const staging = walkDirs(cfg.root, [nfc(cfg.layout.program_dir), 'devpath-staging'], true);
    sweepStale(staging);
    stagingFile = join(staging, `${Date.now()}-${randomBytes(6).toString('hex')}.part`);
    active.staging = stagingFile;
    const fh = await open(stagingFile, 'wx', 0o644);
    const h = createHash('sha256'); let size = 0; let fail = null;
    try {
      for await (const chunk of stdin) {
        size += chunk.length;
        if (size > room) { fail = size > cfg.maxBytes ? 'too_large' : 'no_space'; break; }
        h.update(chunk);
        await fh.write(chunk);
      }
      if (!fail) await fh.sync();
    } finally { await fh.close(); }
    if (fail) return reply(false, fail);
    const sha256 = h.digest('hex');
    if (expect && (expect.size !== size || expect.sha256 !== sha256)) return reply(false, expect.size !== size ? 'size_mismatch' : 'hash_mismatch', { size, sha256 });
    // 名前を O_EXCL で先に取る（同時に来た物・直前に現れた物を上書きしない）→ 自分の空の物の上へ rename
    const target = join(destDir, name);
    if (child(destDir, name) !== null) return reply(false, 'exists');
    try { (await open(target, 'wx', 0o644)).close(); } catch (e) { if (e.code === 'EEXIST') return reply(false, 'exists'); throw e; }
    reserved = target; active.reserved = target;
    renameSync(stagingFile, target);
    stagingFile = null; reserved = null; done = true; active.staging = null; active.reserved = null;
    return reply(true, 'stored', { path: [...slots.make, ...parts].join('/'), size, sha256 });
  } catch (e) {
    if (e.code_) return reply(false, e.code_);
    return reply(false, 'write_failed');
  } finally {
    if (!done) {
      if (stagingFile) { try { unlinkSync(stagingFile); } catch { /* なければよい */ } }
      if (reserved) { try { if (lstatSync(reserved).size === 0) unlinkSync(reserved); } catch { /* 自分が取った空の物だけ消す */ } }
      active.staging = null; active.reserved = null;
    }
  }
}

function runGit(cfg, dir) {
  return new Promise((res) => {
    const env = { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', HOME: homedir(), LANG: 'C', GIT_TERMINAL_PROMPT: '0' };
    // 別の process group で動かし、時間切れは group 全体へ（git の下の ssh／transport の子も止める）。先に TERM（index.lock を git が片付けられる）→ 2 秒後に KILL
    const c = spawn('git', ['-C', dir, 'pull', '--ff-only'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const killGroup = (sig) => { try { process.kill(-c.pid, sig); } catch { try { c.kill(sig); } catch { /* 終わっている */ } } };
    let out = ''; let timedOut = false;
    c.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
    c.stderr.on('data', () => {});
    let t2 = null;
    const t = setTimeout(() => { timedOut = true; killGroup('SIGTERM'); t2 = setTimeout(() => killGroup('SIGKILL'), 2000); }, cfg.gitTimeoutMs);
    c.on('error', () => { clearTimeout(t); clearTimeout(t2); res({ code: 'git_failed' }); });
    c.on('close', (status) => {
      clearTimeout(t); clearTimeout(t2);
      if (timedOut) killGroup('SIGKILL'); // 残りの子があれば最後に片付ける
      if (timedOut) return res({ code: 'timeout' });
      if (status !== 0) return res({ code: 'git_failed' });
      res({ code: /Already up to date/i.test(out) ? 'up_to_date' : 'pulled' });
    });
  });
}

async function doGitPull(cfg, repo) {
  if (!GIT_REPOS.includes(repo)) return reply(false, 'not_allowed');
  const dir = join(cfg.gitBase, repo);
  try { const st = lstatSync(dir); if (st.isSymbolicLink() || !st.isDirectory()) return reply(false, 'repo_missing'); lstatSync(join(dir, '.git')); } catch { return reply(false, 'repo_missing'); }
  const r = await runGit(cfg, dir);
  return reply(r.code === 'pulled' || r.code === 'up_to_date', r.code, { repo });
}

/**
 * 1 つの命令を処理して { result, verb, area, size } を返す（試験はここを直接呼ぶ）。
 * cmd は SSH_ORIGINAL_COMMAND の文字列、stdin は AsyncIterable。
 */
export async function handle({ cmd, pc, stdin, env = process.env, layout }) {
  const cfg = resolveConfig(env, layout);
  const none = (code) => ({ result: reply(false, code), verb: 'unknown', area: null });
  if (!/^[a-z0-9-]{1,30}$/.test(pc ?? '')) return none('bad_pc');
  if (typeof cmd !== 'string' || cmd.length > 2000 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(cmd)) return none('not_allowed');
  const sp = cmd.indexOf(' ');
  const verb = sp < 0 ? cmd : cmd.slice(0, sp);
  const rest = sp < 0 ? '' : cmd.slice(sp + 1);
  let out;
  if (verb === 'ping' && rest === '') {
    const mounted = t7Mounted(cfg);
    if (mounted && !cfg.accessible(cfg.root)) out = { result: reply(false, 't7_unreadable', { t7: true, readable: false, free_gib: null }), verb };
    else { const f = mounted ? freeBytes(cfg) : NaN; out = { result: reply(true, 'pong', { t7: mounted, free_gib: Number.isFinite(f) ? Math.floor(f / GIB) : null }), verb }; }
  } else if (verb === 'put') {
    const m = /^([a-z-]+) (.+)$/s.exec(rest);
    if (!m) return { ...none('not_allowed'), verb: 'put' };
    const result = await doPut(cfg, pc, m[1], m[2], stdin, null);
    out = { result, verb, area: m[1] };
  } else if (verb === 'putv') {
    const m = /^([a-z-]+) (\d{1,15}) ([0-9a-f]{64}) (.+)$/s.exec(rest);
    if (!m) return { ...none('not_allowed'), verb: 'putv' };
    const result = await doPut(cfg, pc, m[1], m[4], stdin, { size: Number(m[2]), sha256: m[3] });
    out = { result, verb, area: m[1] };
  } else if (verb === 'git-pull' && /^[A-Za-z0-9._-]{1,60}$/.test(rest)) {
    out = { result: await doGitPull(cfg, rest), verb };
  } else {
    return { ...none('not_allowed'), verb: ['put', 'putv', 'git-pull', 'ping'].includes(verb) ? verb : 'unknown' };
  }
  out.size = out.result.size ?? null;
  audit(cfg, pc, out.verb, out.area, out.size, out.result.code);
  return out;
}

async function main() {
  // ssh が切れた（SIGHUP／SIGPIPE）・止められた（SIGTERM／SIGINT）時は、書きかけの temp と取った空の名前を消してから終わる
  for (const sig of ['SIGHUP', 'SIGTERM', 'SIGPIPE', 'SIGINT']) process.on(sig, () => { cleanupActive(); process.exit(1); });
  const i = process.argv.indexOf('--pc');
  const pc = i > 0 ? process.argv[i + 1] : '';
  let r;
  try { r = await handle({ cmd: process.env.SSH_ORIGINAL_COMMAND ?? '', pc, stdin: process.stdin }); } catch { r = { result: reply(false, 'internal_error') }; }
  // 受け付けなかった命令も監査に残す（handle の中で verb が unknown の時は書かないので、ここで）
  if (!r.result.ok && (r.verb === 'unknown' || r.result.code === 'not_allowed' || r.result.code === 'bad_pc')) {
    const cfg = resolveConfig(process.env);
    audit(cfg, /^[a-z0-9-]{1,30}$/.test(pc) ? pc : '?', r.verb ?? 'unknown', null, null, r.result.code);
  }
  process.stdout.write(`${JSON.stringify(r.result)}\n`);
  process.exitCode = r.result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
