/**
 * plan と run を 1 つずつにする lock（docs/repair.md §4）。持ち主の pid を書き、持ち主が死んでいれば引き継ぐ。
 * run では lock を切り離した子へ渡すので「取る」と「返す」を別の関数にしている。
 */
import { statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createExclusive, pidAlive, readJson, writeAtomic } from './util.mjs';

/** 子が最長で動く時間より長い。pid が別の process に使い回されても永久には止まらない */
const MAX_AGE_MS = 60 * 60_000;
export const lockPath = (deps) => join(deps.homeDir, 'lock');
const stale = (deps, l) => !l || !pidAlive(l.pid) || deps.now() - l.at > MAX_AGE_MS;

export function acquireLock(deps, pid = process.pid) {
  const path = lockPath(deps);
  for (let i = 0; i < 3; i += 1) {
    if (createExclusive(path, { pid, at: deps.now() })) return true;
    if (!stale(deps, readJson(path))) return false;
    // 古い lock を消すのは 1 人だけ（2 人が同時に消すと、先に取り直した人の lock を消してしまう）
    const breaker = `${path}.break`;
    if (!createExclusive(breaker, { pid })) {
      try { if (Date.now() - statSync(breaker).mtimeMs > 30_000) unlinkSync(breaker); } catch { /* もう無い */ }
      return false;
    }
    try { if (stale(deps, readJson(path))) unlinkSync(path); } catch { /* もう無い */ } finally { unlinkSync(breaker); }
  }
  return false;
}
export const takeOverLock = (deps, pid) => writeAtomic(lockPath(deps), { pid, at: deps.now() });
/**
 * 子が親から lock を受け取る。持ち主が自分（親が書いてくれた）か親の時だけ。
 * 親が死んで別の実行が lock を取り直した後なら false（2 つ同時に動かさない）。古い lock を消す人と同じ番（.break）の中で見て書く
 */
export async function inheritLock(deps, parentPid) {
  const breaker = `${lockPath(deps)}.break`;
  for (let i = 0; i < 40; i += 1) {
    if (createExclusive(breaker, { pid: process.pid })) {
      try {
        const owner = lockOwner(deps);
        if (owner !== process.pid && owner !== parentPid) return false;
        takeOverLock(deps, process.pid);
        return true;
      } finally { unlinkSync(breaker); }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
export function releaseLock(deps, pid = process.pid) {
  const path = lockPath(deps);
  if (readJson(path)?.pid !== pid) return;
  try { unlinkSync(path); } catch { /* もう無い */ }
}
export const lockOwner = (deps) => readJson(lockPath(deps))?.pid ?? null;
