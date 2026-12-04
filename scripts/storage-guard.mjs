#!/usr/bin/env node
/**
 * 全 PC 共通の容量管理と作業終了時の整理（2026-12-04・docs/storage-operations.md）。依存ゼロ・Windows／macOS 共通。
 *
 *   node scripts/storage-guard.mjs status [--json]                         この端末の空き・基準・session の一覧（active／stale／ended…）
 *   node scripts/storage-guard.mjs start [--session <sid>] [--repo <dir>] [--label <t>] [--json]   作業の開始（scratch を作る・同じ sid は再開）
 *   node scripts/storage-guard.mjs register --session <sid> --path <abs> --kind <kind> [--regenerate "<作り直し方>"]
 *   node scripts/storage-guard.mjs use --session <sid> --path <abs>         他の session に片づけさせない印（読む・参照する物）
 *   node scripts/storage-guard.mjs preserve add --session <sid> --path <abs> --dest <class> [--local-required]
 *   node scripts/storage-guard.mjs preserve confirm --session <sid> --path <abs> --method <m> --evidence "<短い根拠>"
 *   node scripts/storage-guard.mjs admit --session <sid> --gib <N> [--label <t>] [--path <abs>]   大きな作業を始めてよいか（予約を記録）
 *   node scripts/storage-guard.mjs release --session <sid> [--reservation <id>]
 *   node scripts/storage-guard.mjs finish --session <sid> --as <sid> [--dry-run] [--json]          自分の作業の終了と片づけ
 *   node scripts/storage-guard.mjs finish --session <sid> --recover [--dry-run]                    途中で終わった（ended／stale）session の片づけ
 *   node scripts/storage-guard.mjs end --session <sid>                      片づけずに「終わった」印だけ（SessionEnd と同じ）
 *   node scripts/storage-guard.mjs classify --kind <class>                  保存先の固定ルール（policies/storage/storage-policy.json destinations）
 *   node scripts/storage-guard.mjs hook session-start|session-end|heartbeat Claude Code の hook（stdin の JSON・必ず exit 0・設定が無い端末では何もしない。heartbeat は UserPromptSubmit 用＝作業中の session を stale と取り違えない）
 *
 * 端末の設定は ~/.enexus/node.json（scripts/device-node.mjs init）。無ければ hook 以外は exit 3。
 * exit：0＝ok／1＝止めた（block・拒否）／2＝引数／3＝端末の設定が無い・壊れている
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPolicy, readNodeConfig, thresholdsFor } from './lib/storage/node-config.mjs';
import { addPreserve, admit, confirmPreserve, endSession, finishSession, freeBytesOf, heartbeat, listSessions, registerEntry, registerUse, release, startSession } from './lib/storage/session-ledger.mjs';

const GIB = 1024 ** 3;
const runGit = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000, windowsHide: true });

export function parseArgs(argv) {
  const a = { _: [], json: false, dryRun: false, recover: false, localRequired: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--recover') a.recover = true;
    else if (k === '--local-required') a.localRequired = true;
    else if (k.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw Object.assign(new Error(`${k} needs a value`), { exit: 2 });
      a[k.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
      i += 1;
    } else a._.push(k);
  }
  return a;
}

function need(a, ...keys) {
  for (const k of keys) if (a[k] === undefined) throw Object.assign(new Error(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`), { exit: 2 });
}

function gitTop(dir) {
  const r = runGit('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
  return r.status === 0 ? r.stdout.trim() : null;
}

const newSid = (now) => `s-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(4).toString('hex')}`;

function nearestExisting(p) {
  let cur = resolve(p);
  for (;;) { if (existsSync(cur)) return cur; const up = dirname(cur); if (up === cur) return cur; cur = up; }
}

function levelOf(freeGib, t) {
  if (freeGib == null) return 'unknown';
  return freeGib < t.block_gib ? 'block' : freeGib < t.warn_gib ? 'warn' : 'ok';
}

function out(a, obj, text) {
  console.log(a.json ? JSON.stringify(obj, null, 2) : text);
}

function shortPath(p, root) {
  if (!p || !root) return p;
  const r = relative(root, p);
  return r && !r.startsWith('..') ? `<scratch>/${r}` : p;
}

/** SessionStart：この端末の空き・他の session・scratch を数行で返す（Claude の文脈に入る）。失敗しても何も出さない */
export function hookSessionStart(input, { node, policy, now = new Date(), freeBytes = freeBytesOf, top = gitTop } = {}) {
  const sid = typeof input?.session_id === 'string' ? input.session_id : null;
  if (!sid) return '';
  const cwd = typeof input?.cwd === 'string' ? input.cwd : process.cwd();
  const repo = top(cwd); // git の repo でなければ作業の範囲に足さない（home や / を範囲にしない）
  const t = thresholdsFor(node, policy);
  const { session, resumed } = startSession({ stateRoot: node.state_root, scratchRoot: node.scratch_root, sid, repo, label: input?.source ?? null, deviceId: node.device_id, now });
  const free = freeBytes(session.scratch_dir);
  const freeGib = free == null ? null : Math.round((free / GIB) * 10) / 10;
  const list = listSessions({ stateRoot: node.state_root, policy, now }).filter((x) => x.session !== sid);
  const active = list.filter((x) => x.status === 'active');
  const leftover = list.filter((x) => ['stale', 'ended', 'finishing'].includes(x.status));
  const lvl = levelOf(freeGib, t);
  const lines = [
    `[storage-guard] session ${sid}${resumed ? '（再開）' : ''}・端末の役割 ${node.role}・空き ${freeGib ?? '?'} GiB（${lvl === 'ok' ? '基準内' : lvl === 'warn' ? `注意：${t.warn_gib} GiB 未満＝原因を調べる` : lvl === 'block' ? `${t.block_gib} GiB 未満＝大きな作業を始めない` : '不明'}）`,
    `一時出力は ${session.scratch_dir} に置く（終了時に片づく）。大きな作業の前に \`node scripts/storage-guard.mjs admit --session ${sid} --gib <N>\`、終わる時に \`finish --session ${sid} --as ${sid}\`（decision-layer の repo で）`,
  ];
  if (active.length) lines.push(`並列の作業中 session：${active.length} 件（その scratch・登録・使用中の物は触らない）`);
  if (leftover.length) lines.push(`途中で終わった session：${leftover.length} 件（片づけは \`finish --session <sid> --recover --dry-run\` で計画を見てから）`);
  return lines.join('\n');
}

function readStdin() {
  // Windows の PowerShell のパイプは先頭に BOM を付ける（2026-12-04 会社 PC の実機）。BOM のままでは JSON.parse が失敗し、hook が黙って何もしない
  try { const s = readFileSync(0, 'utf8'); return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s; } catch { return ''; }
}

export async function main(argv = process.argv.slice(2), { now = new Date(), nodeFile } = {}) {
  let a;
  try { a = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const [cmd, sub] = a._;
  const policy = loadPolicy('storage-policy');

  if (cmd === 'hook') {
    // hook は作業を止めない：何があっても exit 0
    try {
      const nc = readNodeConfig(nodeFile);
      if (!nc.ok) return 0;
      let input = null;
      try { input = JSON.parse(readStdin() || '{}'); } catch { return 0; }
      if (sub === 'session-start') { const text = hookSessionStart(input, { node: nc.config, policy, now }); if (text) console.log(text); }
      else if (sub === 'session-end' && typeof input?.session_id === 'string') endSession({ stateRoot: nc.config.state_root, sid: input.session_id, reason: input.reason ?? null, now });
      else if (sub === 'heartbeat' && typeof input?.session_id === 'string') heartbeat({ stateRoot: nc.config.state_root, sid: input.session_id, now });
    } catch { /* 黙って抜ける */ }
    return 0;
  }

  if (cmd === 'classify') {
    try { need(a, 'kind'); } catch (e) { console.error(e.message); return 2; }
    const d = a.kind !== '$comment' && Object.hasOwn(policy.destinations, a.kind) ? policy.destinations[a.kind] : null;
    if (!d) {
      out(a, { kind: a.kind, decided: false, next: 'rules では決めない。混ざった・新しい種類は Human か Decision Layer の判定へ（docs/storage-operations.md §3）' }, `kind=${a.kind}：固定ルールに無い → 決めない（Human／Decision Layer の判定。docs/storage-operations.md §3）。既知：${Object.keys(policy.destinations).filter((k) => k !== '$comment').join(', ')}`);
      return 1;
    }
    out(a, { kind: a.kind, decided: true, ...d }, `kind=${a.kind}：正式=${d.primary}${d.secondary ? `・副保管=${d.secondary}` : ''}・置き場=${d.path_hint}`);
    return 0;
  }

  const nc = readNodeConfig(nodeFile);
  if (!nc.ok) { console.error(`${nc.code}${nc.errors ? `: ${nc.errors.join(',')}` : ''}（先に node scripts/device-node.mjs init --role <role>）`); return 3; }
  const node = nc.config;
  const t = thresholdsFor(node, policy);
  const base = { stateRoot: node.state_root, now };
  try {
    switch (cmd) {
      case 'status': {
        // 新しい端末は最初の start まで scratch・state が無い＝statfs が測れない。scratch_root のいちばん近い既存の親で測る（同じ volume。2026-12-04 会社 PC の実機）
        const free = freeBytesOf(nearestExisting(node.scratch_root)) ?? freeBytesOf(nearestExisting(node.state_root));
        const freeGib = free == null ? null : Math.round((free / GIB) * 100) / 100;
        const sessions = listSessions({ ...base, policy });
        out(a, { device_id: node.device_id, role: node.role, free_gib: freeGib, level: levelOf(freeGib, t), thresholds: t, sessions },
          [`端末 ${node.device_id}（${node.role}）空き ${freeGib ?? '?'} GiB → ${levelOf(freeGib, t)}（warn ${t.warn_gib}・block ${t.block_gib}${t.provisional ? '・仮の基準' : ''}）`,
            ...sessions.map((s) => `  ${s.status.padEnd(9)} ${s.session}  予約 ${s.reserved_gib} GiB・保全の未確認 ${s.preserve_pending}・登録 ${s.entries}${s.repo ? `・${s.repo}` : ''}`)].join('\n'));
        return 0;
      }
      case 'start': {
        const sid = a.session ?? newSid(now);
        const repo = a.repo ? gitTop(a.repo) : gitTop(process.cwd()); // git の repo でなければ null（範囲を広げない）
        const r = startSession({ ...base, scratchRoot: node.scratch_root, sid, repo, label: a.label ?? null, deviceId: node.device_id });
        out(a, { session: sid, resumed: r.resumed, scratch_dir: r.session.scratch_dir }, `session ${sid}${r.resumed ? '（再開）' : ''}\nscratch: ${r.session.scratch_dir}`);
        return 0;
      }
      case 'register': {
        need(a, 'session', 'path', 'kind');
        const r = registerEntry({ ...base, sid: a.session, path: a.path, kind: a.kind, regenerate: a.regenerate ?? null, policy });
        out(a, r, `registered ${r.kind}: ${r.path}`);
        return 0;
      }
      case 'use': {
        need(a, 'session', 'path');
        const r = registerUse({ ...base, sid: a.session, path: a.path });
        out(a, r, `in use: ${r.path}`);
        return 0;
      }
      case 'preserve': {
        need(a, 'session', 'path');
        if (sub === 'add') { need(a, 'dest'); const r = addPreserve({ ...base, sid: a.session, path: a.path, destClass: a.dest, localRequired: a.localRequired, policy }); out(a, r, `preserve ${r.status}: ${r.path} → ${r.destination.primary}${r.destination.secondary ? ` + ${r.destination.secondary}` : ''}`); return 0; }
        if (sub === 'confirm') { need(a, 'method', 'evidence'); const r = confirmPreserve({ ...base, sid: a.session, path: a.path, method: a.method, evidence: a.evidence }); out(a, r, `preserve confirmed: ${r.path}`); return 0; }
        console.error('preserve add|confirm'); return 2;
      }
      case 'admit': {
        need(a, 'session', 'gib');
        const r = admit({ ...base, sid: a.session, gibNeeded: Number(a.gib), label: a.label ?? null, targetPath: a.path, thresholds: t, staleMinutes: policy.cleanup.stale_after_minutes });
        out(a, r, `${r.decision}: 空き ${r.free_gib} GiB − 他の予約 ${r.reserved_others_gib} − 自分の予約 ${r.reserved_own_gib} − 今回 ${r.needed_gib} − 余裕 ${r.margin_gib} = ${r.after_gib} GiB（block ${r.block_gib}・warn ${r.warn_gib}）${r.reservation ? `・予約 ${r.reservation}` : ''}`);
        return r.decision === 'block' ? 1 : 0;
      }
      case 'release': {
        need(a, 'session');
        const r = release({ ...base, sid: a.session, reservation: a.reservation });
        out(a, r, `released ${r.released}`);
        return 0;
      }
      case 'end': {
        need(a, 'session');
        const r = endSession({ ...base, sid: a.session, reason: 'manual' });
        out(a, r, r.ok ? `ended (${r.state})` : r.code);
        return r.ok ? 0 : 1;
      }
      case 'finish': {
        need(a, 'session');
        const r = finishSession({ ...base, sid: a.session, policy, node, recover: a.recover, dryRun: a.dryRun, run: runGit, callerSid: a.as ?? null });
        const sp = (p) => shortPath(p, node.scratch_root);
        out(a, r, [
          `${r.already_finished ? '既に終了済み（前回の報告）' : r.dry_run ? '計画だけ（消していない）' : '終了'}：session ${r.session}${r.recovered ? '（途中で終わった session の片づけ）' : ''}`,
          r.empty ? '空の session（SessionEnd で空の scratch を消して終わった・片づけ 0 件）' : `空き ${r.free_before_gib} → ${r.free_after_gib} GiB・片づけ ${r.deleted.length} 件 ${r.deleted_gib} GiB`,
          ...r.deleted.map((d) => `  ${r.dry_run ? '消す予定' : '消した'}: ${sp(d.path)}（${d.gib} GiB）`),
          ...r.kept.map((k) => `  残す: ${sp(k.path)}（${k.reason}）`),
          ...r.needs_human.map((k) => `  Human の判断: ${sp(k.path)}（${k.kind}・${k.reason}）`),
          ...r.failed.map((k) => `  失敗（次回やり直す）: ${sp(k.path)}（${k.code}）`),
          `保全：確認済み ${r.preserve.confirmed.length}・未確認 ${r.preserve.pending.length}${r.preserve.pending.length ? '（未確認の物とその中は消していない）' : ''}`,
          r.git ? `git：変更 ${r.git.changed}・未追跡 ${r.git.untracked}・未 push ${r.git.ahead}${r.git.upstream ? '' : '（upstream なし）'}` : r.empty ? 'git：（空の session の報告には無い）' : 'git：repo なし',
        ].join('\n'));
        return r.failed?.length ? 1 : 0;
      }
      default:
        console.error('command: status|start|register|use|preserve|admit|release|finish|end|classify|hook');
        return 2;
    }
  } catch (e) {
    if (e.exit) { console.error(e.message); return e.exit; }
    console.error(`${e.code ?? 'error'}: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().then((code) => { process.exitCode = code; });
