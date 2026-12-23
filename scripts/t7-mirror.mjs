#!/usr/bin/env node
/**
 * T7 → 外付けハードディスクの夜中の控え（2026-12-21・Human 決定・docs/t7-mirror-guide.md・lib/t7/mirror.mjs）。依存ゼロ。
 *
 *   node scripts/t7-mirror.mjs nightly [--until 05:30]     launchd（com.e-nexus.t7-mirror・毎晩 2:30）が呼ぶ。印のあるディスクが無ければ何もしない（exit 0）
 *       先に家の外の控え（t7-offsite.mjs・最大 1 時間）、次にハードディスク：取り外してあればつなぎ直し → 写す → 取り外す（2026-12-23）
 *   node scripts/t7-mirror.mjs enroll --volume "/Volumes/<名前>"   えんさんが 1 回だけ：そのディスクを控え用にする印を置く（消す・初期化はしない）
 *   node scripts/t7-mirror.mjs status                     最後の回の結果（読むだけ）
 *
 * 状態：~/e-nexus-runtime/mac-runtime-state/t7-mirror/status.json。記録に file の名前は書かない（数と大きさだけ。消えた物の一覧はディスクの中だけ）
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rememberDisk, volumeUuid } from './lib/t7/hikae-disk.mjs';
import { MirrorError, enroll, nightly } from './lib/t7/mirror.mjs';
import { jstParts, untilMs } from './lib/t7/t7.mjs';

export { untilMs };

export const MIRROR_STATE = path.join(homedir(), 'e-nexus-runtime', 'mac-runtime-state', 't7-mirror');

/** 家の外の控え（t7-offsite.mjs）を先に。別の process・時間の上限つき（固まっても、失敗しても、ハードディスクの控えは必ず続ける） */
const OFFSITE_MAX_MS = 60 * 60_000;
export function runOffsiteFirst({ now = Date.now(), until = Infinity, run = spawnSync } = {}) {
  const hm = jstParts(Math.min(now + OFFSITE_MAX_MS, until)).hm;
  const r = run(process.execPath, [fileURLToPath(new URL('./t7-offsite.mjs', import.meta.url)), 'nightly', '--until', `${hm.slice(0, 2)}:${hm.slice(2)}`], { encoding: 'utf8', timeout: OFFSITE_MAX_MS + 15 * 60_000, stdio: ['ignore', 'pipe', 'inherit'] });
  try { return JSON.parse(String(r.stdout).trim().split('\n').pop()).status; } catch { return r.error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed'; }
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === 'status') { try { console.log(readFileSync(path.join(MIRROR_STATE, 'status.json'), 'utf8')); } catch { console.log(JSON.stringify({ available: false })); } return 0; }
  if (cmd === 'enroll') {
    try { const v = opt('--volume') ?? ''; const e = enroll(v); rememberDisk(MIRROR_STATE, volumeUuid(v)); console.log(JSON.stringify({ ok: true, ...e })); return 0; } catch (e) { console.log(JSON.stringify({ ok: false, code: e instanceof MirrorError ? e.code : e.code ?? 'failed' })); return 1; }
  }
  if (cmd === 'nightly') {
    const now = Date.now();
    const until = untilMs(opt('--until') ?? '05:30', now);
    const offsite = runOffsiteFirst({ now, until }); // 家の外の控え（最大 1 時間）→ ハードディスク（つなぐ・写す・外す）の順に 1 つずつ
    let r;
    try { r = nightly({ now: Date.now(), until, state: MIRROR_STATE }); } catch (e) { r = { status: 'failed', code: e?.code ?? 'failed' }; } // 失敗でも状況を必ず書く（独立検品 S5）
    const out = { component: 't7-mirror', at: new Date(now).toISOString(), finished_at: new Date().toISOString(), offsite, ...r };
    mkdirSync(MIRROR_STATE, { recursive: true, mode: 0o700 });
    const p = path.join(MIRROR_STATE, 'status.json');
    writeFileSync(`${p}.tmp`, `${JSON.stringify(out, null, 1)}\n`);
    renameSync(`${p}.tmp`, p);
    console.log(JSON.stringify(out));
    return 0;
  }
  console.error('usage: t7-mirror.mjs nightly [--until HH:MM] | enroll --volume /Volumes/<名前> | status');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
