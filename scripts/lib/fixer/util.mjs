/**
 * 実行役（fixer）の小さな共通部品（docs/repair.md §4）。実行役は呼び出し元（enexus）を信じないので、
 * 返す失敗は code だけ（path・stack・値を外へ出さない）。file は「誰の物か・誰が書けるか」を開いた後の fstat で確かめる。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const CODE_RE = /^[a-z0-9_]{1,40}$/;
export class FixerError extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; this.extra = extra; }
}
export const fail = (code, extra) => { throw new FixerError(code, extra); };

export const sha256hex = (v) => createHash('sha256').update(v).digest('hex');
export const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
export const onlyKeys = (v, keys) => isPlain(v) && Object.keys(v).every((k) => keys.includes(k));

/** 誰の物で、誰が書ける（読める）かを確かめてから読む。link は追わない。検査と読み取りは同じ fd（すり替えを防ぐ） */
export function readGuarded(path, { uid, forbid, missing, unsafe, max = 1024 * 1024 }) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) { fail(e.code === 'ENOENT' ? missing : unsafe); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & forbid) !== 0 || st.size > max) fail(unsafe);
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function checkDir(path, { uid, forbid, missing, unsafe }) {
  let st;
  try { st = lstatSync(path); } catch { fail(missing); }
  if (!st.isDirectory() || st.uid !== uid || (st.mode & forbid) !== 0) fail(unsafe);
}

export const ensureDir = (path) => { mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };

function syncDir(path) {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function writeTemp(path, text) {
  const tmp = join(dirname(path), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  return tmp;
}
/** 途中で落ちても「前の中身」か「新しい中身」のどちらかになる書き方 */
export function writeAtomic(path, value) {
  const tmp = writeTemp(path, typeof value === 'string' ? value : JSON.stringify(value));
  renameSync(tmp, path);
  syncDir(dirname(path));
}
/** まだ無い時だけ、中身ごと一度に作る（空の file が見える瞬間を作らない）。あれば false */
export function createExclusive(path, value) {
  const tmp = writeTemp(path, typeof value === 'string' ? value : JSON.stringify(value));
  try {
    linkSync(tmp, path);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally { unlinkSync(tmp); }
  syncDir(dirname(path));
  return true;
}
export function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** VPS や kit から来た物を外へ返す前に、大きさ・深さ・制御文字を抑える */
export function tame(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return [...v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, ' ')].slice(0, 300).join('');
  if (depth >= 5) return null;
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => tame(x, depth + 1));
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).slice(0, 60).filter(([k]) => /^[A-Za-z0-9 _.-]{1,60}$/.test(k) && !['__proto__', 'constructor', 'prototype'].includes(k)).map(([k, x]) => [k, tame(x, depth + 1)]));
  return null;
}
