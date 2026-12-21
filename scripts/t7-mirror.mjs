#!/usr/bin/env node
/**
 * T7 → 外付けハードディスクの夜中の控え（2026-12-21・Human 決定・docs/t7-mirror-guide.md・lib/t7/mirror.mjs）。依存ゼロ。
 *
 *   node scripts/t7-mirror.mjs nightly [--until 05:30]     launchd（com.e-nexus.t7-mirror・毎晩 2:30）が呼ぶ。印のあるディスクが無ければ何もしない（exit 0）
 *   node scripts/t7-mirror.mjs enroll --volume "/Volumes/<名前>"   えんさんが 1 回だけ：そのディスクを控え用にする印を置く（消す・初期化はしない）
 *   node scripts/t7-mirror.mjs status                     最後の回の結果（読むだけ）
 *
 * 状態：~/e-nexus-runtime/mac-runtime-state/t7-mirror/status.json。記録に file の名前は書かない（数と大きさだけ。消えた物の一覧はディスクの中だけ）
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MirrorError, enroll, nightly } from './lib/t7/mirror.mjs';

export const MIRROR_STATE = path.join(homedir(), 'e-nexus-runtime', 'mac-runtime-state', 't7-mirror');

/** 今日（日本時間）の HH:MM を ms に。今の時刻より前なら翌日の物（夜中に始めて朝に止まる） */
export function untilMs(hhmm, now = Date.now()) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return Infinity;
  const jst = new Date(now + 9 * 3_600_000);
  let t = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(), Number(m[1]), Number(m[2])) - 9 * 3_600_000;
  if (t <= now) t += 24 * 3_600_000;
  return t;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === 'status') { try { console.log(readFileSync(path.join(MIRROR_STATE, 'status.json'), 'utf8')); } catch { console.log(JSON.stringify({ available: false })); } return 0; }
  if (cmd === 'enroll') {
    try { console.log(JSON.stringify({ ok: true, ...enroll(opt('--volume') ?? '') })); return 0; } catch (e) { console.log(JSON.stringify({ ok: false, code: e instanceof MirrorError ? e.code : e.code ?? 'failed' })); return 1; }
  }
  if (cmd === 'nightly') {
    const now = Date.now();
    let r;
    try { r = nightly({ now, until: untilMs(opt('--until') ?? '05:30', now) }); } catch (e) { r = { status: 'failed', code: e?.code ?? 'failed' }; } // 失敗でも状況を必ず書く（独立検品 S5）
    const out = { component: 't7-mirror', at: new Date(now).toISOString(), finished_at: new Date().toISOString(), ...r };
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
