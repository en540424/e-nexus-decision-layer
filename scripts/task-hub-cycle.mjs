#!/usr/bin/env node
/**
 * Task Hub の 1 回の回し（2026-11-11・MA-24）。VPS から取る → 取り込む → 安全な queue を回す → Hermes の結果を取る → 結果を VPS へ返す。
 * 常駐しない。Human が手で、または 5 分ごとの LaunchAgent（com.e-nexus.task-hub・Human の承認で登録）が呼ぶ。host-health は最後の回の結果を読むだけ。AI／課金なし（hermes.task の受け渡しは承認の後だけ・休眠の時は何もしない）。
 *
 *   node scripts/task-hub-cycle.mjs [--store <dir>] [--max <N>]
 *
 * 休眠：<store>/config.json が無い時は何もしない（not_configured・exit 0）。Keychain に VPS の URL・鍵が無い時は pull・push が not_configured。
 * 出力は 1 行の JSON（段ごとの code と exit だけ。鍵・本文・params は出さない）。exit：0＝全部 ok か休眠／1＝どこかの段が問題あり
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobStatus } from './lib/task-hub/hermes-jobs.mjs';
import { openStore, tryLockDir } from './lib/task-hub/store.mjs';
import { isHermesJobTask } from './lib/task-hub/work-route.mjs';
import { modelWatchDue } from './model-watch.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STORE = path.join(homedir(), 'e-nexus-runtime', 'mac-runtime-state', 'task-hub');
const STEP_TIMEOUT_MS = 45_000;
/** run だけ長め。途中で殺すと再開できない handler（hermes.task）が止まったままになる */
const RUN_TIMEOUT_MS = 120_000;
/** run に渡す時間の予算（秒）。強制終了の枠（RUN_TIMEOUT_MS）より短くし、予算に入らない task は始めずに次の回へ回す（2026-11-18：Dropbox の handler の timeout は 30〜60 秒＝5 件が重なれば枠を越えうる） */
export const RUN_BUDGET_SEC = 90;
const DEFAULT_MAX = 5;
/** 最後の回の結果（host-health が読み、続けて問題なら知らせる＝lib/task-hub/audit-watch.mjs の taskHubCycleItem）。コードと段の名前だけ */
export const CYCLE_LAST_FILE = 'cycle-last.json';
/** deploy/macos/hermes-work-run.sh が Hermes を動かしている間の印（store の中）。この間は collect-hermes を呼ばない（渡した 1 件以外の file を消す前に取り込まない） */
export const HERMES_RUN_MARK = 'hermes-run.active';
const HERMES_RUN_MAX_MS = 10 * 60_000; // 印が残っても 10 分で無視（script が強制終了された時）

function pauseCodeOf(store) {
  try { return readFileSync(path.join(store, 'PAUSE'), 'utf8').trim().slice(0, 40); } catch { return null; }
}
function hermesRunning(store, now = Date.now()) {
  try { return now - statSync(path.join(store, HERMES_RUN_MARK)).mtimeMs < HERMES_RUN_MAX_MS; } catch { return false; }
}

/**
 * 無人の Hermes の 1 件を走らせる回か（2026-12-18）：local config の hermes_unattended.enabled が true で、渡し終えて実行待ち（waiting）の hermes.task が 1 件以上ある時だけ。
 * 読むだけ（承認も実行もしない）。読めなければ false（休眠）
 */
export function hermesAutoDue(store) {
  try {
    const cfg = JSON.parse(readFileSync(path.join(store, 'config.json'), 'utf8'));
    if (cfg?.hermes_unattended?.enabled !== true) return false;
    const st = openStore(store);
    // hermes.task と、Jev が Hermes に振って渡した work.request（2026-12-21）
    return st.listTasks().some((t) => isHermesJobTask(t) && jobStatus(st, t.task_id) === 'waiting');
  } catch { return false; }
}

function lastJson(text) {
  const lines = String(text ?? '').trim().split('\n').reverse();
  for (const l of lines) { try { const j = JSON.parse(l); if (j && typeof j === 'object') return j; } catch { /* 次の行 */ } }
  return null;
}

/** 1 段を子 process で動かす（時間切れつき）。{ step, exit, code? } だけ返す */
export function step(name, script, args, { run = spawnSync, node = process.execPath, timeout = STEP_TIMEOUT_MS } = {}) {
  const r = run(node, [path.join(HERE, script), ...args], { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { step: name, exit: 1, code: r.error.code === 'ETIMEDOUT' ? 'timeout' : 'spawn_failed' };
  const j = lastJson(r.stdout);
  const out = { step: name, exit: r.status ?? 1 };
  if (j?.code) out.code = String(j.code).slice(0, 40);
  for (const k of ['pulled', 'written', 'kept', 'sent', 'rejected', 'quarantined']) if (Number.isInteger(j?.[k]) && j[k]) out[k] = j[k];
  return out;
}

/** quick 回（2026-12-07・P1）の最後の結果。5 分の回の cycle-last.json とは分ける（host-health の見方を変えない） */
export const QUICK_LAST_FILE = 'cycle-quick-last.json';
/** 回どうしの排他（2026-12-07）：5 分の回と quick 回が同時に pull・intake しない。中身は owner.json（pid・started_at） */
export const CYCLE_LOCK_DIR = 'cycle.lock';
/**
 * Hermes の無人の 1 件（hermes-auto・2026-12-18）の枠。途中で殺すと job が interrupted になる（有料のやり直しが要る）＝最悪の合計より長くする。
 * 最悪：preflight（前の profile の隔離の待ち 70 秒＋launcher 50 秒＋課金なしの起動の確かめ 140 秒＋他の確かめ ≒ 280 秒）＋ hermes -z の実行 150 秒（120 秒＋30 秒）＋ run.lock の待ち 160 秒（defaultWaitRunLock）＋取り込み ≒ 600 秒。
 */
export const HERMES_AUTO_TIMEOUT_MS = 600_000;
/** 回の最長（pull 45＋intake 45＋run 120＋collect 45＋業務 120＋push 45＋写し 60 ＝ 480 秒 ≒ 8 分。無人の Hermes が走る回は＋600 秒 ＝ 1080 秒 ＝ 18 分＝下の 25 分の中）。これより古い lock は持ち主が死んだと見なす */
export const CYCLE_LOCK_MAX_MS = 25 * 60_000;
/** 5 分の回が quick 回の終わりを待つ最長（quick 回は普通 数秒〜60 秒） */
export const FULL_WAIT_MS = 90_000;
const QUICK_MAX = 3;
const QUICK_BUDGET_SEC = 75; // file.read（60 秒）＋猶予が 2 件目でも入る（強制終了の枠 RUN_TIMEOUT_MS 120 秒より短い）

/**
 * 回の lock を取る（store の tryLockDir と同じ作り＝owner.json を入れた一時 folder を rename する・古い lock は trash へ rename してから確かめて消す。監査 L-1）。
 * 取れたら release 関数、別の回が生きて持っていれば null。持ち主の pid が居ない・CYCLE_LOCK_MAX_MS より古い lock は取り直す。二重の持ち主になりかけたら null（busy）
 */
export function tryCycleLock(store, { now = Date.now(), hooks } = {}) {
  try {
    return tryLockDir(path.join(store, CYCLE_LOCK_DIR), now, { maxAgeMs: CYCLE_LOCK_MAX_MS, hooks });
  } catch (e) {
    if (e?.code === 'lock_conflict') return null;
    throw e;
  }
}

/**
 * quick 回（2026-12-07・P1）：VPS から取る → 取り込む → 承認の要らない短い task（読み取り等）だけを走らせる → 結果を返す。
 * Hermes の結果の取り込み・業務の週 1 回の段・状態の写しはしない（5 分の回のまま）。別の回が動いていれば何もしない（busy・exit 0）
 */
/**
 * quick 回の中で VPS を取りに行く間隔と、1 回の起動で回す長さ（2026-12-21・返事を速く：LaunchAgent は 60 秒ごとのまま、その中で 10 秒ごとに取る）。
 * この Mac の launchd は StartInterval を「前の回が終わってから」数える（2026-12-21 実機：終わり 01:18:20 → 次の始まり 01:19:21）＝回を短くしても
 * 終わるたびに 60 秒の空きができる。だから 1 回の起動で長く回し（14 分）、空きは 14 分に 1 回だけにする。lock は 1 回ごとに取り直す（5 分の回が入れる）。
 * 長く回る間の code の更新は次の起動から効く（14 分以内）
 */
export const QUICK_PULL_INTERVAL_MS = 10_000;
export const QUICK_LOOP_MS = 14 * 60_000;

/**
 * Hermes の実行待ちがあれば、scripts/hermes-auto.mjs を background で 1 つ起こす（2026-12-21）。回は待たない（取り込みを止めない）。
 * hermes-auto は自分の lock で 2 つ目を断る。新しい session（detached）で起こす＝起こした回が終わっても止まらない。出力は store の hermes-auto.log
 */
export function spawnHermesAuto(store, { node = process.execPath, spawnImpl = spawn } = {}) {
  try {
    const owner = JSON.parse(readFileSync(path.join(store, 'hermes-auto.lock', 'owner.json'), 'utf8'));
    if (Number.isInteger(owner?.pid)) { try { process.kill(owner.pid, 0); return 'running'; } catch { /* 居ない＝古い lock（hermes-auto が取り直す） */ } }
  } catch { /* lock なし */ }
  let fd = null;
  try {
    fd = openSync(path.join(store, 'hermes-auto.log'), 'a', 0o600);
    const child = spawnImpl(node, [path.join(HERE, 'hermes-auto.mjs'), '--store', store], { detached: true, stdio: ['ignore', fd, fd], cwd: path.dirname(HERE) });
    child.unref?.();
    return 'spawned';
  } catch { return 'spawn_failed'; } finally { if (fd !== null) closeSync(fd); }
}

/**
 * quick 回（2026-12-07・P1）：VPS から取る → 取り込む → 承認の要らない短い task（読み取り等）だけを走らせる → 結果を返す。
 * Hermes の結果の取り込み・業務の週 1 回の段・状態の写しはしない（5 分の回のまま）。別の回が動いていれば何もしない（busy・exit 0）
 * loop（2026-12-21・LaunchAgent から）：QUICK_LOOP_MS の間、QUICK_PULL_INTERVAL_MS ごとに取りに行く（取れた時だけ取り込み・実行・返却）。
 * 回の lock は 1 回ごとに取り直す（間は持たない＝5 分の回が入れる）。Hermes の実行待ちがあれば hermes-auto を起こす（待たない）
 */
export function quickCycle({ store = DEFAULT_STORE, run = spawnSync, node = process.execPath, now = Date.now, lock = tryCycleLock, loop = false, sleep = sleepSync, intervalMs = QUICK_PULL_INTERVAL_MS, loopMs = QUICK_LOOP_MS, hermesDue = hermesAutoDue, spawnAuto = spawnHermesAuto } = {}) {
  if (!existsSync(path.join(store, 'config.json'))) return { code: 'not_configured', exit: 0, steps: [] };
  const start = now();
  const steps = [];
  let passes = 0;
  for (;;) {
    if (existsSync(path.join(store, 'PAUSE'))) { if (!passes) return { code: 'paused', exit: 0, steps: [] }; break; } // Human の PAUSE・回路遮断の間は何もしない（5 分の回が知らせる）
    const release = lock(store, { now: now(), mode: 'quick' });
    if (!release) { if (!passes) return { code: 'busy', exit: 0, steps: [] }; break; }
    try {
      const inbox = path.join(store, 'inbox', 'vps-intake');
      mkdirSync(inbox, { recursive: true, mode: 0o700 });
      const s = ['--store', store];
      const go = (name, script, args, timeout) => { const r = step(name, script, args, { run, node, timeout }); steps.push(r); return r; };
      const pull = go('pull', 'task-intake-sync.mjs', ['pull', '--inbox', inbox]);
      if (pull.code === 'not_configured') return { code: 'not_configured', exit: 0, steps };
      // 2 回目からは、何か取れた時（依頼・承認の封）だけ取り込み・実行・返却（空の時に子 process を増やさない）
      if (passes === 0 || pull.pulled || pull.exit !== 0) {
        go('intake', 'task-hub.mjs', ['intake', '--inbox', inbox, ...s]);
        go('run', 'task-hub.mjs', ['run', '--quick', '--max', String(QUICK_MAX), '--budget', String(QUICK_BUDGET_SEC), ...s], RUN_TIMEOUT_MS);
        go('push', 'task-intake-sync.mjs', ['push', '--outbox', path.join(store, 'outbox'), '--sent', path.join(store, 'outbox-sent')]);
      } else steps.pop(); // 空の pull は段の一覧に残さない
    } finally { release(); }
    passes += 1;
    if (!hermesRunning(store) && hermesDue(store)) steps.push({ step: 'hermes-auto', exit: 0, code: spawnAuto(store, { node }) });
    // 長く回る間も記録が育ちすぎないように：問題の段は全部、ほかは最近の 40 段だけ残す。最後の結果は 1 回ごとに書く（止まった時も新しい）
    if (steps.length > 200) { const keep = steps.filter((x) => x.exit !== 0).slice(-100); steps.splice(0, steps.length, ...keep, ...steps.slice(-40)); }
    const failedNow = [...new Set(steps.filter((x) => x.exit !== 0).map((x) => x.step))];
    writeLast(store, { at: new Date(now()).toISOString(), started: new Date(start).toISOString(), code: failedNow.length ? 'problem' : 'ok', failed: failedNow, passes }, QUICK_LAST_FILE);
    if (!loop || now() - start + intervalMs > loopMs) break;
    sleep(intervalMs);
  }
  const bad = steps.filter((x) => x.exit !== 0);
  return { code: bad.length ? 'problem' : 'ok', exit: bad.length ? 1 : 0, steps: steps.slice(-40), passes };
}

export function cycle({ store = DEFAULT_STORE, max = DEFAULT_MAX, run = spawnSync, node = process.execPath, lock = tryCycleLock, clock = Date.now, sleep = sleepSync, waitMs = FULL_WAIT_MS, hermesDue = hermesAutoDue, spawnAuto = spawnHermesAuto } = {}) {
  if (!existsSync(path.join(store, 'config.json'))) return { code: 'not_configured', exit: 0, steps: [] };
  // quick 回（数秒〜60 秒）が動いていれば終わるまで待つ（2026-12-07）。待っても取れない＝問題として残す（host-health が続けば知らせる）
  let release = lock(store, { now: clock(), mode: 'full' });
  for (const end = clock() + waitMs; !release && clock() < end;) { sleep(2_000); release = lock(store, { now: clock(), mode: 'full' }); }
  if (!release) {
    writeLast(store, { at: new Date(clock()).toISOString(), code: 'problem', failed: ['cycle_lock'] });
    return { code: 'problem', exit: 1, steps: [{ step: 'cycle_lock', exit: 1, code: 'busy' }] };
  }
  try { return fullCycle({ store, max, run, node, hermesDue, spawnAuto }); } finally { release(); }
}

/** hermes-auto の最後の結果（code だけ・scripts/hermes-auto.mjs の AUTO_LAST_FILE）。1 時間より古い物は見ない */
export const HERMES_AUTO_QUIET = new Set(['unattended_disabled', 'nothing', 'not_connected', 'busy', 'approval_stale', 'done', 'failed', 'result_waiting', 'budget_hold', 'locked', 'paused']);
function hermesAutoLast(store, nowMs = Date.now()) {
  try {
    const j = JSON.parse(readFileSync(path.join(store, 'hermes-auto-last.json'), 'utf8'));
    return typeof j?.code === 'string' && nowMs - Date.parse(j.at) < 60 * 60_000 ? { code: j.code.slice(0, 40) } : null;
  } catch { return null; }
}

function fullCycle({ store, max, run, node, hermesDue = hermesAutoDue, spawnAuto = spawnHermesAuto }) {
  const inbox = path.join(store, 'inbox', 'vps-intake');
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const s = ['--store', store];
  const steps = [];
  const go = (name, script, args, timeout) => { const r = step(name, script, args, { run, node, timeout }); steps.push(r); return r; };
  const pull = go('pull', 'task-intake-sync.mjs', ['pull', '--inbox', inbox]);
  go('intake', 'task-hub.mjs', ['intake', '--inbox', inbox, ...s]);
  // PAUSE（Human が止めた）の間は run を呼ばない（run は PAUSE で exit 1＝失敗に見える）。取り込み・結果の返却は続ける
  const paused = existsSync(path.join(store, 'PAUSE'));
  // runner の回路遮断（circuit_open）は Human の PAUSE と分ける＝知らせる
  const breaker = paused && pauseCodeOf(store) === 'circuit_open';
  if (!paused) go('run', 'task-hub.mjs', ['run', '--max', String(max), '--budget', String(RUN_BUDGET_SEC), ...s], RUN_TIMEOUT_MS);
  if (!hermesRunning(store)) go('collect_hermes', 'task-hub.mjs', ['collect-hermes', ...s]);
  // Hermes の無人の 1 件（2026-12-18・docs/hermes-work.md §13）：5 分の回だけ（quick 回では走らせない）。config の hermes_unattended.enabled で、承認済みの実行待ちが在る時だけ。
  // 承認・やり直しはしない（承認が古い物は飛ばす）。結果は下の push が依頼元へ返す。出力は code だけ
  // 2026-12-21：回の中で待たずに background の hermes-auto を起こす（scripts/hermes-auto.mjs・quick 回と同じ）。前の hermes-auto の結果が問題なら段の問題として残す（host-health が続けば知らせる）
  if (!paused && !hermesRunning(store) && hermesDue(store)) steps.push({ step: 'hermes-auto', exit: 0, code: spawnAuto(store, { node }) });
  {
    const last = hermesAutoLast(store);
    if (last && !HERMES_AUTO_QUIET.has(last.code)) steps.push({ step: 'hermes-auto-last', exit: 1, code: last.code });
  }
  // 業務の週 1 回のバックアップ（2026-11-13・dropbox の設定が無ければ何もしない＝休眠。時刻が来た週だけ通信する）
  // Human の PAUSE の間は業務の段も動かさない（Task Hub を止めた＝Dropbox にも触らない・監査 nit 9）
  if (!paused) {
    const biz = go('business', 'business-cycle.mjs', ['--store', store], RUN_TIMEOUT_MS);
    if (biz.exit === 0 && ['not_configured', 'not_due'].includes(biz.code)) steps.pop(); // 休眠・時刻前は段の一覧に残さない
  }
  // 使っている AI のモデルの終了の見張り（2026-12-23・docs/model-watch.md）：config.models がある時だけ・1 日 1 回。公式の公開ページを読むだけ。
  // 読めない日が続いた時は状況のまとめ（models.attention）で知らせる＝段の問題にはしない
  const watch = paused ? null : modelWatchDue(store);
  if (watch) {
    go('model_watch', 'model-watch.mjs', ['run', '--if-due', '--state', watch.state], 60_000);
    if (watch.card) go('model_cards', 'model-watch.mjs', ['cards', '--store', store]);
  }
  if (pull.code !== 'not_configured') go('push', 'task-intake-sync.mjs', ['push', '--outbox', path.join(store, 'outbox'), '--sent', path.join(store, 'outbox-sent')]);
  // 状態の写し（2026-12-04・docs/claude-duet.md §8）：config.snapshot.enabled の時だけ。無効なら段の一覧に残さない
  if (pull.code !== 'not_configured' && !paused) {
    const snap = go('snapshot', 'task-intake-sync.mjs', ['snapshot', '--store', store], 60_000); // Vault の fetch（20 秒・設定した時だけ）＋送り（15 秒）が入る枠
    if (snap.exit === 0 && snap.code === 'disabled') steps.pop();
  }
  const bad = steps.filter((x) => x.exit !== 0);
  // VPS の URL・鍵が Keychain に無い＝受け渡しは休眠（ok と区別して残す。定期の job がある時は host-health が warn にする）
  const code = bad.length ? 'problem' : breaker ? 'paused_breaker' : paused ? 'paused' : pull.code === 'not_configured' ? 'not_configured' : 'ok';
  const result = { code, exit: bad.length ? 1 : 0, steps };
  writeLast(store, { at: new Date().toISOString(), code: result.code, failed: bad.map((x) => x.step) });
  return result;
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function writeLast(store, obj, name = CYCLE_LAST_FILE) {
  try {
    const file = path.join(store, name);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(obj)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* 書けなくても回しは失敗にしない（host-health が stale として見る） */ }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const store = opt('--store') ? path.resolve(opt('--store')) : DEFAULT_STORE;
  if (argv.includes('--quick')) {
    const { exit, ...rest } = quickCycle({ store, loop: !argv.includes('--once') });
    console.log(JSON.stringify({ component: 'edl-task-hub-cycle', mode: 'quick', ...rest }));
    process.exitCode = exit;
  } else {
  const max = opt('--max') === undefined ? DEFAULT_MAX : Number(opt('--max'));
  if (!Number.isInteger(max) || max < 1 || max > 100) { console.error('usage: task-hub-cycle.mjs [--store <dir>] [--max 1..100]'); process.exit(2); }
  const { exit, ...rest } = cycle({ store, max });
  console.log(JSON.stringify({ component: 'edl-task-hub-cycle', ...rest }));
  process.exitCode = exit;
  }
}
