#!/usr/bin/env node
/**
 * 家の外の控え（T7 の大事な物 → Dropbox の /アプリ/EN-AI-Output/Mac mini控え/・2026-12-23・docs/offsite-backup.md・lib/offsite/）。依存ゼロ。
 *
 *   node scripts/t7-offsite.mjs nightly [--until 03:30] [--accept-changes]   夜の 1 回（t7-mirror.mjs の nightly が先に呼ぶ＝launchd の登録は増やさない）
 *   node scripts/t7-offsite.mjs setup       控えの場所の説明の file を置く（無い時だけ）
 *   node scripts/t7-offsite.mjs status      最後の回の結果（読むだけ・名前は出ない）
 *   node scripts/t7-offsite.mjs excluded    入れなかった物の名前と理由（この Mac だけの一覧）
 *
 * 資格情報は受付と同じ Keychain の書く app（App folder だけ）。値は出さない。状態：~/e-nexus-runtime/mac-runtime-state/offsite/
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dropboxCredentials } from './lib/dropbox/keychain.mjs';
import { createOffsiteClient } from './lib/offsite/client.mjs';
import { loadOffsitePolicy, runOffsite, setupOffsite, writeFailedStatus } from './lib/offsite/offsite.mjs';
import { untilMs } from './lib/t7/t7.mjs';

export const OFFSITE_STATE = path.join(homedir(), 'e-nexus-runtime', 'mac-runtime-state', 'offsite');

async function main(argv) {
  const [cmd, ...rest] = argv;
  const show = (f) => { try { console.log(readFileSync(path.join(OFFSITE_STATE, f), 'utf8').trim()); } catch { console.log(JSON.stringify({ available: false })); } return 0; };
  if (cmd === 'status') return show('status.json');
  if (cmd === 'excluded') return show('excluded.json');
  if (!['nightly', 'setup'].includes(cmd)) { console.error('usage: t7-offsite.mjs nightly [--until HH:MM] [--accept-changes] | setup | status | excluded'); return 2; }
  const policy = loadOffsitePolicy();
  const credentials = dropboxCredentials('write');
  if (!credentials) throw Object.assign(new Error('credentials'), { code: 'dropbox_write_not_configured' });
  const dbx = createOffsiteClient({ credentials, maxBytesPerSec: policy.max_bytes_per_sec });
  if (cmd === 'setup') { console.log(JSON.stringify({ ok: true, ...(await setupOffsite(dbx)) })); return 0; }
  const i = rest.indexOf('--until');
  const now = Date.now();
  const r = await runOffsite({ dbx, state: OFFSITE_STATE, policy, now, until: i >= 0 ? untilMs(rest[i + 1], now) : Infinity, acceptChanges: rest.includes('--accept-changes') });
  console.log(JSON.stringify({ component: 'offsite', ...r }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
  const code = typeof e?.code === 'string' ? e.code : 'failed';
  if (process.argv[2] === 'nightly') { try { writeFailedStatus(OFFSITE_STATE, code); } catch { /* 下の 1 行は出す */ } }
  console.log(JSON.stringify({ component: 'offsite', status: 'failed', errors: [code] })); process.exitCode = 1;
});
