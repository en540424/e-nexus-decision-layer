#!/usr/bin/env node
/**
 * Hermes の無人の実行を、取り込みの回を止めずに続けて回す（2026-12-21・Human 決定「Hermes の返事を速く」）。
 *
 *   node scripts/hermes-auto.mjs [--store <dir>]
 *
 * task-hub-cycle（1 分の quick 回・5 分の回）が、実行待ちの Hermes の仕事がある時だけ background で 1 つ起こす（spawnHermesAuto）。
 * 中身は今までの `hermes-work.mjs run --unattended`（承認か上限の中の根拠がある 1 件・root 所有の hermes-op・課金は Haiku の上限の中）を、
 * 待ちが無くなるまで（最大 MAX_RUNS 件）続けて呼び、1 件ごとに結果を VPS へ返す（push）＝5 分の回を待たない。承認はしない・やり直さない。
 * 同時に 2 つは動かない（store の hermes-auto.lock）。最後の結果は store の hermes-auto-last.json（code だけ）＝5 分の回が読み、問題なら知らせる。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_STORE, HERMES_RUN_MARK, hermesAutoDue } from './task-hub-cycle.mjs';
import { tryLockDir } from './lib/task-hub/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUTO_LOCK_DIR = 'hermes-auto.lock';
export const AUTO_LAST_FILE = 'hermes-auto-last.json';
/** 1 回の起動で続けて実行する最大の件数（残りは次の起動） */
export const MAX_RUNS = 5;
/** 1 件の枠（task-hub-cycle の HERMES_AUTO_TIMEOUT_MS と同じ考え：preflight＋実行＋取り込み） */
export const RUN_TIMEOUT_MS = 600_000;
/** lock を持ち主が死んだと見なす長さ（MAX_RUNS 件 × 枠より長く） */
export const AUTO_LOCK_MAX_MS = 60 * 60_000;
/** 続けてよい終わり方（次の 1 件へ進む）。それ以外（sudo・preflight・時間切れ等）は止めて Human が見る */
const CONTINUE = new Set(['done', 'failed', 'budget_hold', 'result_waiting', 'approval_stale']);
/** 問題ではない終わり方（hermes-work.mjs の UNATTENDED_QUIET と同じ考え） */
export const QUIET = new Set(['unattended_disabled', 'nothing', 'not_connected', 'busy', 'approval_stale', 'done', 'failed', 'result_waiting', 'budget_hold', 'locked', 'paused']);

function lastJson(text) {
  for (const l of String(text ?? '').trim().split('\n').reverse()) { try { const j = JSON.parse(l); if (j && typeof j === 'object') return j; } catch { /* 次 */ } }
  return null;
}

function writeLast(store, obj) {
  try {
    const file = path.join(store, AUTO_LAST_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(obj)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* 書けなくても実行は止めない */ }
}

export function autoLoop({ store = DEFAULT_STORE, run = spawnSync, node = process.execPath, due = hermesAutoDue, lock = (s, at) => tryLockDir(path.join(s, AUTO_LOCK_DIR), at, { maxAgeMs: AUTO_LOCK_MAX_MS }), clock = Date.now, maxRuns = MAX_RUNS } = {}) {
  let release;
  try { release = lock(store, clock()); } catch { release = null; }
  if (!release) return { code: 'locked', runs: [] };
  const runs = [];
  let code = 'nothing';
  try {
    for (let i = 0; i < maxRuns; i += 1) {
      if (existsSync(path.join(store, 'PAUSE'))) { code = 'paused'; break; }
      try { if (clock() - statSync(path.join(store, HERMES_RUN_MARK)).mtimeMs < 10 * 60_000) { code = 'busy'; break; } } catch { /* 印なし */ }
      if (!due(store)) break;
      const r = run(node, [path.join(HERE, 'hermes-work.mjs'), 'run', '--unattended', '--store', store], { encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGTERM', maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      const j = lastJson(r.stdout);
      code = r.error ? (r.error.code === 'ETIMEDOUT' ? 'timeout' : 'spawn_failed') : (typeof j?.code === 'string' ? j.code.slice(0, 40) : 'no_output');
      runs.push(code);
      // 1 件ごとに依頼元へ返す（Duet の get_task_status がすぐ結果を見る）
      run(node, [path.join(HERE, 'task-intake-sync.mjs'), 'push', '--outbox', path.join(store, 'outbox'), '--sent', path.join(store, 'outbox-sent')], { encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
      if (!CONTINUE.has(code)) break;
    }
  } finally { release(); }
  const result = { code, runs };
  writeLast(store, { at: new Date(clock()).toISOString(), ...result });
  return result;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--store');
  const store = i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : DEFAULT_STORE;
  const r = autoLoop({ store });
  console.log(JSON.stringify({ component: 'edl-hermes-auto', ...r }));
  process.exitCode = QUIET.has(r.code) ? 0 : 1;
}
