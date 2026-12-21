#!/usr/bin/env node
/**
 * Dropbox の「Mac mini受付」→ T7（2026-12-21・Human 決定・docs/t7-inbox.md・lib/inbox/dropbox-inbox.mjs）。依存ゼロ。
 *
 *   node scripts/t7-inbox.mjs setup              受付のフォルダ（/アプリ/EN-AI-Output/Mac mini受付/E-STEP・E-NEXUS・各「受付できなかった」）を作る（無い物だけ）
 *   node scripts/t7-inbox.mjs cycle [--dry-run]  1 回の見回り（launchd の com.e-nexus.t7-inbox が 5 分ごとに呼ぶ）
 *   node scripts/t7-inbox.mjs status             Duet に出す形の状況（読むだけ）
 *
 * 資格情報は Keychain の書きの app（App folder・E-NEXUS/edl/dropbox-write-*）。値は出さない。
 * 状態：~/e-nexus-runtime/mac-runtime-state/inbox/（status.json・received.jsonl・failed.jsonl）。記録に中身は書かない（名前・大きさ・hash だけ）
 * exit：0＝ok（T7 が無い・lock 中も 0＝騒がない）／1＝失敗／2＝引数
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dropboxCredentials } from './lib/dropbox/keychain.mjs';
import { createInboxClient, inboxSummary, runInboxCycle, setupInbox } from './lib/inbox/dropbox-inbox.mjs';
import { loadT7Layout } from './lib/t7/t7.mjs';

export const INBOX_STATE = path.join(homedir(), 'e-nexus-runtime', 'mac-runtime-state', 'inbox');

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'status') { console.log(JSON.stringify(inboxSummary(INBOX_STATE), null, 1)); return 0; }
  if (!['setup', 'cycle'].includes(cmd)) { console.error('usage: t7-inbox.mjs setup|cycle [--dry-run]|status'); return 2; }
  const credentials = dropboxCredentials('write');
  if (!credentials) { console.log(JSON.stringify({ ok: false, code: 'dropbox_write_not_configured' })); return 1; }
  const dbx = createInboxClient({ credentials });
  try {
    if (cmd === 'setup') { console.log(JSON.stringify({ ok: true, ...(await setupInbox(dbx)) })); return 0; }
    const layout = loadT7Layout();
    const s = await runInboxCycle({ dbx, root: layout.volume, state: INBOX_STATE, layout, dryRun: rest.includes('--dry-run'), log: (x) => console.log(JSON.stringify({ at: new Date().toISOString(), ...x })) });
    const sum = Object.fromEntries(Object.entries(s.brands ?? {}).map(([b, v]) => [b, { received: v.received, failed_now: v.failed_now, waiting: v.waiting, waiting_night: v.waiting_night, waiting_t7: v.waiting_t7, errors: v.errors }]));
    console.log(JSON.stringify({ component: 't7-inbox', ok: true, ...(s.skipped ? { skipped: s.skipped } : {}), t7: s.t7, brands: sum }));
    return 0;
  } catch (e) {
    console.log(JSON.stringify({ component: 't7-inbox', ok: false, code: e?.code ?? 'failed' }));
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main(process.argv.slice(2));
