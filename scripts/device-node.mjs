#!/usr/bin/env node
/**
 * 端末の登録・診断・交換（2026-12-04・docs/device-lifecycle.md）。依存ゼロ・Windows／macOS 共通。
 *
 *   node scripts/device-node.mjs init --role <role> [--label <t>] [--scratch-root <abs>] [--state-root <abs>] [--work-root <abs>]… [--protected-root <abs>]… [--gdrive <mode>] [--gdrive-root <abs>] [--dropbox <mode>] [--dropbox-root <abs>] [--replaces <device_id>]
 *   node scripts/device-node.mjs show [--json]
 *   node scripts/device-node.mjs set-role <role>
 *   node scripts/device-node.mjs doctor [--json]                 読むだけ（PASS／INFO／WARN／FAIL）。FAIL があれば exit 1
 *   node scripts/device-node.mjs handover-plan --role <role> [--from <device_id>] [--to <device_id>]   役割の引き継ぎの順番（実行しない）
 *   node scripts/device-node.mjs retire-plan                      この端末を退役させる順番（実行しない）
 *   node scripts/device-node.mjs mark-retired --confirm <device_id>   退役の印だけを付ける（何も止めない・消さない。doctor が残った仕事を WARN にする）
 *   node scripts/device-node.mjs roles                            役割の一覧
 *
 * 役割（論理）と実機（device_id・path・クラウドの接続）を分ける。共通の規則は policies/storage/、実機の値は ~/.enexus/node.json だけ。
 * DR の machineId（~/.enexus/dr.config.json）は読まない・書かない。exit：0＝ok／1＝FAIL・拒否／2＝引数／3＝設定が無い
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultConfigPath, initNodeConfig, loadPolicy, markRetired, readNodeConfig, setRole, thresholdsFor } from './lib/storage/node-config.mjs';
import { canon, freeBytesOf, inside, policyProtected } from './lib/storage/session-ledger.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;

function parse(argv) {
  const a = { _: [], json: false, workRoot: [], protectedRoot: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--json') { a.json = true; continue; }
    if (!k.startsWith('--')) { a._.push(k); continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw Object.assign(new Error(`${k} needs a value`), { exit: 2 });
    const key = k.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (Array.isArray(a[key])) a[key].push(v); else a[key] = v;
    i += 1;
  }
  return a;
}

/** 実機の様子を読むだけの道具（test で差し替える） */
export const realProbe = {
  platform: process.platform,
  nodeMajor: Number(process.versions.node.split('.')[0]),
  home: homedir(),
  exists: (p) => existsSync(p),
  isDir: (p) => { try { return statSync(p).isDirectory(); } catch { return false; } },
  mode: (p) => { try { return statSync(p).mode & 0o777; } catch { return null; } },
  freeBytes: freeBytesOf,
  hasGit: () => spawnSync('git', ['--version'], { timeout: 5000, windowsHide: true }).status === 0,
  /** macOS の LaunchAgent（自分の gui domain）の label があるか。macOS 以外は null */
  launchdLabels: () => {
    if (process.platform !== 'darwin') return null;
    const r = spawnSync('launchctl', ['list'], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return null;
    return r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[2]).filter((x) => x && x.startsWith('com.e-nexus.'));
  },
  launchDaemonPlists: () => { try { return readdirSync('/Library/LaunchDaemons').filter((n) => n.startsWith('com.e-nexus.')); } catch { return []; } },
  /** クラウドの client が作る local の場所の「数」だけ（名前・アカウントは出さない） */
  cloudHints: (home) => {
    const hints = { google_drive: 0, dropbox: 0 };
    const cs = join(home, 'Library', 'CloudStorage');
    try { for (const n of readdirSync(cs)) { if (n.startsWith('GoogleDrive')) hints.google_drive += 1; if (n.startsWith('Dropbox')) hints.dropbox += 1; } } catch { /* 無い */ }
    if (existsSync(join(home, 'Dropbox'))) hints.dropbox += 1;
    // Windows：Drive for desktop の stream は drive 文字（既定 G:）の「マイドライブ／My Drive」。数えるだけ（init の --gdrive-root は Human が書く）
    if (process.platform === 'win32') for (const d of ['G:\\マイドライブ', 'G:\\My Drive']) if (existsSync(d)) hints.google_drive += 1;
    return hints;
  },
  reposConf: () => { try { return readFileSync(join(REPO, 'deploy', 'macos', 'repos.conf'), 'utf8'); } catch { return ''; } },
};

/** 診断（読むだけ）。[{ level, id, text }] */
export function doctor(cfg, probe = realProbe, { roles = loadPolicy('device-roles'), policy = loadPolicy('storage-policy'), base = resolve(REPO, '..') } = {}) {
  const r = [];
  const add = (level, id, text) => r.push({ level, id, text });
  add(probe.nodeMajor >= 20 ? 'PASS' : 'FAIL', 'node', `node ${probe.nodeMajor}（20 以上）`);
  add(probe.hasGit() ? 'PASS' : 'FAIL', 'git', 'git がある');
  const role = roles.roles[cfg.role];
  add(role.os.includes(probe.platform) ? 'PASS' : 'FAIL', 'role_os', `役割 ${cfg.role} はこの OS（${probe.platform}）で使える`);
  if (cfg.retired_at) add('WARN', 'retired', `この端末は退役の印がある（${cfg.retired_at}）。役割の仕事が残っていないか下を見る`);

  // 置き場
  const sr = canon(cfg.scratch_root, probe.platform);
  const hard = policyProtected(sr, policy, probe.platform);
  add(hard ? 'FAIL' : 'PASS', 'scratch_policy', hard ? `scratch_root が触らない場所に当たる（${hard}）` : 'scratch_root は触らない場所に当たらない');
  const cloudRoots = Object.values(cfg.cloud ?? {}).map((c) => c?.local_root).filter(Boolean).map((p) => canon(p, probe.platform));
  const clash = [...cloudRoots, ...(cfg.protected_roots ?? []).map((p) => canon(p, probe.platform))].find((p) => inside(sr, p) || inside(p, sr));
  add(clash ? 'FAIL' : 'PASS', 'scratch_separate', clash ? 'scratch_root がクラウドの同期 folder・守る場所と重なる' : 'scratch_root はクラウドの同期 folder・守る場所と重ならない');
  add(probe.isDir(cfg.scratch_root) ? 'PASS' : 'INFO', 'scratch_exists', probe.isDir(cfg.scratch_root) ? 'scratch_root がある' : 'scratch_root はまだ無い（最初の start で作る）');
  if (probe.platform !== 'win32' && probe.isDir(cfg.state_root)) {
    const m = probe.mode(cfg.state_root);
    add(m !== null && (m & 0o077) === 0 ? 'PASS' : 'WARN', 'state_mode', `state_root の権限 ${m === null ? '?' : m.toString(8)}（700 を推奨）`);
  }

  // 容量
  const t = thresholdsFor(cfg, policy);
  const free = probe.freeBytes(probe.isDir(cfg.scratch_root) ? cfg.scratch_root : probe.home);
  const g = free == null ? null : Math.round((free / GIB) * 10) / 10;
  add(g == null ? 'WARN' : g < t.block_gib ? 'WARN' : g < t.warn_gib ? 'WARN' : 'PASS', 'free_space', `空き ${g ?? '?'} GiB（warn ${t.warn_gib}・block ${t.block_gib}${t.provisional ? '・仮の基準＝実測して決める' : ''}${t.overridden ? '・端末で上書き' : ''}）`);

  // クラウド
  const hints = probe.cloudHints(probe.home);
  for (const svc of ['google_drive', 'dropbox']) {
    const c = cfg.cloud?.[svc] ?? { mode: 'unknown' };
    if (c.mode === 'unknown') add('WARN', `cloud_${svc}`, `${svc} の接続の形が未記入（見つかった client の folder ${hints[svc]} 件。stream／online-only／api-only／none を init で書く）`);
    else if (c.local_root) add(probe.exists(c.local_root) ? 'PASS' : 'WARN', `cloud_${svc}`, `${svc}=${c.mode}・local の場所が${probe.exists(c.local_root) ? 'ある' : '無い（client が止まっている・未ログイン）'}`);
    else add('INFO', `cloud_${svc}`, `${svc}=${c.mode}（local の場所なし）`);
  }

  // 役割の仕事（同じ仕事を 2 台で動かさない）
  const labels = probe.launchdLabels();
  const daemons = probe.platform === 'darwin' ? probe.launchDaemonPlists() : [];
  const duties = roles.duties;
  const running = [];
  for (const [id, d] of Object.entries(duties)) {
    const on = (d.probe?.darwin_launchd_label && labels?.includes(d.probe.darwin_launchd_label)) || (d.probe?.darwin_launchdaemon_plist && daemons.includes(d.probe.darwin_launchdaemon_plist));
    if (on) running.push(id);
  }
  const mine = role.exclusive_duties;
  for (const id of running) {
    if (!mine.includes(id) || cfg.retired_at) add('WARN', `duty_${id}`, `${id} がこの端末で動いているが、役割 ${cfg.role}${cfg.retired_at ? '（退役の印あり）' : ''} の仕事ではない＝別の端末と二重に動く恐れ（${duties[id].double_run_hazard}）`);
    else add('PASS', `duty_${id}`, `${id} が動いている（この役割の仕事）`);
  }
  if (labels !== null) for (const id of mine.filter((x) => duties[x].probe && Object.keys(duties[x].probe).length && !running.includes(x))) add('INFO', `duty_${id}`, `${id} はこの端末では動いていない（引き継ぎの途中なら handover-plan の順）`);
  if (labels === null && mine.length) add('INFO', 'duties', 'この OS では役割の仕事の常駐を確かめられない');

  // repo・relay・DR（読むだけ・中身は見ない）
  const conf = probe.reposConf().split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/[|\s]+/)[0]);
  if (conf.length) { const have = conf.filter((n) => probe.isDir(join(base, n))); add(have.length === conf.length ? 'PASS' : 'INFO', 'repos', `repos.conf の repo ${have.length}/${conf.length} がある`); }
  add(probe.exists(join(probe.home, '.enexus', 'devlog-relay.json')) ? 'PASS' : 'INFO', 'relay', probe.exists(join(probe.home, '.enexus', 'devlog-relay.json')) ? 'devlog relay の送り手の設定がある' : 'devlog relay の送り手の設定が無い（Vault を書けない端末なら要る）');
  add('INFO', 'dr', probe.exists(join(probe.home, '.enexus', 'dr.config.json')) ? 'DR の設定がある（この道具は読まない・machineId を替えない）' : 'DR の設定は無い（Windows の 2 台だけが DR に入る＝移行キット正本 §9）');
  return r;
}

/** 役割の引き継ぎの順番（実行しない）。旧の停止 → 新の開始の順で、二重に動く時間を作らない */
export function handoverPlan(roleId, { from = '<旧の device_id>', to = '<新の device_id>' } = {}, roles = loadPolicy('device-roles')) {
  const role = roles.roles[roleId];
  if (!role) throw Object.assign(new Error(`unknown role: ${roleId}`), { exit: 2 });
  const L = [`役割 ${roleId}（${role.label}）を ${from} → ${to} へ引き継ぐ順番（この道具は何も実行しない。[Human] は本人の操作）`, ''];
  L.push('0. 新しい端末で：repo を取得（Windows は移行キット pc-env-kit、Mac は deploy/macos/bootstrap.sh）→ `node scripts/device-node.mjs init --role ' + roleId + ` --replaces ${from}\` → \`doctor\` が FAIL なし`);
  L.push('   旧端末の ~/.enexus/node.json は写さない（device_id が 2 台で同じになる）。DR の machineId も新しく付ける（旧端末のものを写さない＝移行キット正本 §9-2）');
  if (!role.exclusive_duties.length) {
    L.push('1. この役割には「1 台だけが持つ仕事」は無い。旧端末と新端末を並べて使ってよい');
    L.push('2. 旧端末の作業中の session を終える：旧端末で `node scripts/storage-guard.mjs status` → 残りは `finish --session <sid> --recover --dry-run` で計画を見る');
  } else {
    L.push('1. 旧端末の作業中の session を終える（`storage-guard.mjs status`・未 push・relay の未送信 0）');
    L.push('2. 旧端末で、1 台だけが持つ仕事を全部止める（新を始める前に。止める順は下のとおり）：');
    for (const id of role.exclusive_duties) L.push(`   - ${id}：${roles.duties[id].stop_on_old}`);
    L.push(`3. 旧端末で \`node scripts/device-node.mjs doctor\` が「動いている仕事」を 1 つも出さないことを確かめる`);
    L.push('4. 新端末で、仕事を 1 つずつ始めて確かめる：');
    for (const id of role.exclusive_duties) L.push(`   - ${id}：${roles.duties[id].start_on_new} → 確認：${roles.duties[id].verify}`);
    L.push('5. 二重に動いた時の害（だから 2 の後に 4）：');
    for (const id of role.exclusive_duties) L.push(`   - ${id}：${roles.duties[id].double_run_hazard}`);
  }
  L.push(`6. 旧端末で \`node scripts/device-node.mjs retire-plan\` の順に退役。Vault の端末の記録（移行キット正本・MA-22 ランブック）は Windows の Claude Code が更新（Mac からは relay で提案）`);
  return L.join('\n');
}

export function retirePlan(cfg, roles = loadPolicy('device-roles')) {
  const role = roles.roles[cfg.role];
  return [
    `端末 ${cfg.device_id}（${cfg.role}）の退役の順番（この道具は何も消さない）`,
    '1. `node scripts/storage-guard.mjs status` の active／stale／ended を全部 finish（recover は dry-run で見てから）。Human の判断の候補を片づける',
    '2. 全 repo の未 commit・未 push を 0 に（git-hygiene）。devlog relay の outbox を 0 に',
    role.exclusive_duties.length ? `3. 1 台だけが持つ仕事（${role.exclusive_duties.join(', ')}）が新端末で動いていることを確かめてから、この端末で止める（handover-plan）` : '3. この役割には 1 台だけの仕事は無い',
    '4. [Human] この端末の Secret（Keychain・資格情報マネージャー）・クラウドのログイン・GitHub の認証を外す。DR に入っていたなら、DR の正本の手順で外す（machineId の data は消さない）',
    `5. この端末で \`node scripts/device-node.mjs mark-retired --confirm ${cfg.device_id}\` → \`doctor\` に役割の仕事の WARN が無いこと`,
    '6. [Human] 端末の消去・処分。Vault の端末の記録の更新は Windows 側',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), { file = defaultConfigPath(), probe = realProbe } = {}) {
  let a;
  try { a = parse(argv); } catch (e) { console.error(e.message); return 2; }
  const [cmd, arg] = a._;
  const roles = loadPolicy('device-roles');
  try {
    if (cmd === 'roles') {
      for (const [id, r] of Object.entries(roles.roles)) console.log(`${id.padEnd(15)} ${r.label}（OS: ${r.os.join('/')}・1 台だけの仕事: ${r.exclusive_duties.length}）`);
      return 0;
    }
    if (cmd === 'handover-plan') {
      if (!a.role) { console.error('--role is required'); return 2; }
      console.log(handoverPlan(a.role, { from: a.from, to: a.to }, roles));
      return 0;
    }
    if (cmd === 'init') {
      if (!a.role) { console.error('--role is required'); return 2; }
      const cloud = { google_drive: { mode: a.gdrive ?? 'unknown', ...(a.gdriveRoot ? { local_root: resolve(a.gdriveRoot) } : {}) }, dropbox: { mode: a.dropbox ?? 'unknown', ...(a.dropboxRoot ? { local_root: resolve(a.dropboxRoot) } : {}) } };
      const cfg = initNodeConfig({ file, role: a.role, label: a.label, scratchRoot: a.scratchRoot, stateRoot: a.stateRoot, workRoots: a.workRoot, protectedRoots: a.protectedRoot, cloud, replaces: a.replaces ?? null, platform: probe.platform, home: probe.home });
      console.log(`registered ${cfg.device_id}（${cfg.role}）→ ${file}\n次：node scripts/device-node.mjs doctor`);
      return 0;
    }
    const r = readNodeConfig(file);
    if (!r.ok) { console.error(`${r.code}${r.errors ? `: ${r.errors.join(',')}` : ''}（init --role <role> で作る）`); return 3; }
    if (cmd === 'show') { console.log(a.json ? JSON.stringify(r.config, null, 2) : `${r.config.device_id} role=${r.config.role} os=${r.config.os} scratch=${r.config.scratch_root} gdrive=${r.config.cloud.google_drive.mode} dropbox=${r.config.cloud.dropbox.mode}${r.config.replaces ? ` replaces=${r.config.replaces}` : ''}`); return 0; }
    if (cmd === 'set-role') { if (!arg) { console.error('set-role <role>'); return 2; } const c = setRole(file, arg); console.log(`role=${c.role}（履歴 ${c.role_history.length} 件）`); return 0; }
    if (cmd === 'retire-plan') { console.log(retirePlan(r.config, roles)); return 0; }
    if (cmd === 'mark-retired') { if (a.confirm !== r.config.device_id) { console.error('--confirm <この端末の device_id> が要る（取り違えを防ぐ）'); return 2; } const c = markRetired(file); console.log(`retired_at=${c.retired_at}`); return 0; }
    if (cmd === 'doctor') {
      const res = doctor(r.config, probe, { roles });
      if (a.json) console.log(JSON.stringify(res, null, 2));
      else for (const x of res) console.log(`${x.level.padEnd(4)} ${x.id.padEnd(22)} ${x.text}`);
      return res.some((x) => x.level === 'FAIL') ? 1 : 0;
    }
    console.error('command: init|show|set-role|doctor|handover-plan|retire-plan|mark-retired|roles');
    return 2;
  } catch (e) {
    if (e.exit) { console.error(e.message); return e.exit; }
    console.error(`${e.code ?? 'error'}: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().then((code) => { process.exitCode = code; });
