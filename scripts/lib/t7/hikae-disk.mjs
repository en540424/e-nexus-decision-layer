/**
 * 控えのハードディスクのつなぎ直しと取り外し（2026-12-23・2026-12-22 Human 決定・docs/t7-mirror-guide.md）。macOS の diskutil だけ・sudo なし。
 *
 * - 取り外し＝volume を unmount（線はつながったまま・Finder からも消えて使えない）。無理に外さない（force は付けない）：使用中なら少し待って 3 回まで、だめなら in_use
 * - つなぎ直し＝前に控えを取ったディスクの UUID だけを mount。他のディスクには触れない。線が抜けていれば not_connected
 * - 取り外してよいのは、控えの印（MARKER）のある /Volumes/<名前> だけ（T7・起動ディスク・印の無いディスクは断る）
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadT7Layout, nfc } from './t7.mjs';

const UUID = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;
const run0 = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 90_000, ...opts });
const wait0 = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** diskutil info の 1 項目（無ければ null）。target：/Volumes/<名前> か UUID */
export function diskField(target, field, { run = run0 } = {}) {
  const i = run('/usr/sbin/diskutil', ['info', '-plist', target]);
  if (i.error || i.status !== 0) return null;
  const x = run('/usr/bin/plutil', ['-extract', field, 'raw', '-o', '-', '-'], { input: i.stdout });
  return x.error || x.status !== 0 ? null : String(x.stdout).trim();
}
export function volumeUuid(volume, deps) { const u = diskField(volume, 'VolumeUUID', deps); return u && UUID.test(u) ? u.toUpperCase() : null; }

const file = (state) => path.join(state, 'disk.json');
export function rememberDisk(state, uuid) {
  if (!uuid || !UUID.test(uuid)) return;
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(`${file(state)}.tmp`, `${JSON.stringify({ uuid })}\n`, { mode: 0o600 }); renameSync(`${file(state)}.tmp`, file(state));
}
export function rememberedDisk(state) { try { const u = JSON.parse(readFileSync(file(state), 'utf8')).uuid; return UUID.test(u) ? u : null; } catch { return null; } }

/** 覚えているディスクをつなぎ直す：unknown（まだ覚えていない）・not_connected・attached・attach_failed */
export function attachDisk(state, { run = run0 } = {}) {
  const uuid = rememberedDisk(state);
  if (!uuid) return 'unknown';
  if (diskField(uuid, 'VolumeUUID', { run })?.toUpperCase() !== uuid.toUpperCase()) return 'not_connected';
  const r = run('/usr/sbin/diskutil', ['mount', uuid]);
  return !r.error && r.status === 0 ? 'attached' : 'attach_failed';
}

/** 取り外す：detached・in_use（使用中などで外せない）・refused（控えのディスクではない） */
export function detachDisk(volume, { marker, run = run0, wait = wait0, tries = 3, gapMs = 20_000, t7 = loadT7Layout().volume, mounted = (v) => lstatSync(v).dev !== lstatSync('/Volumes').dev } = {}) {
  if (!/^\/Volumes\/[^/]+$/.test(volume) || nfc(volume) === nfc(t7)) return 'refused';
  try { const st = lstatSync(volume); if (st.isSymbolicLink() || !st.isDirectory() || st.dev === lstatSync('/').dev || !existsSync(path.join(volume, marker))) return 'refused'; } catch { return 'refused'; }
  const still = () => { try { return mounted(volume); } catch { return false; } };
  for (let i = 0; i < tries; i += 1) {
    if (i) wait(gapMs);
    run('/usr/sbin/diskutil', ['unmount', volume]);
    if (!still()) return 'detached';
  }
  return 'in_use';
}
