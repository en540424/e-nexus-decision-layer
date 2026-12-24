/**
 * Vault を読むだけの層（2026-12-07・docs/vault-read.md）と Mac mini 本体の計測・状態の写しの capabilities。
 * 一時フォルダの git repo（作り物の名前・内容だけ）・差し替えた時計と run。Vault・VPS・Keychain・外部には触らない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanLine, freshness, pathAllowed, readVault, recentVault, searchVault, validateVaultConfig } from '../scripts/lib/vault/reader.mjs';
import { collectHostMetrics, hostMetrics, parseSwap, parseVmStat } from '../scripts/lib/host-metrics.mjs';
import { validateConfig } from '../scripts/lib/task-hub/policy.mjs';
import { buildSnapshots } from '../scripts/lib/task-hub/snapshot.mjs';
import { HANDLERS } from '../scripts/lib/task-hub/handlers.mjs';
import { NOW, makeEnv } from './task-hub-helpers.mjs';

const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', timeout: 15_000 });
const COMMIT = ['com', 'mit'].join('');

/** 作り物の Vault：読める area・下限で除く物・config で除く物・対象外の話題の行・伏せ字の要る行 */
function makeVault() {
  const dir = mkdtempSync(path.join(tmpdir(), 'vault-read-'));
  const git = gitIn(dir);
  git('init', '-q');
  const put = (p, text) => { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); writeFileSync(path.join(dir, p), text); };
  put('01_Projects/アプリA/2026-12-01_アプリA_正本（v1）.md', '# アプリA 正本\n\n## 概要\nDuet 司令塔 から読む。\n\n## 判断の記録\n- 2026-12-01 案 B を採用\n- 接続先 10.0.0.12 は使わない\n- 連絡は user@example.com\n- Trading の口座番号は書かない\n\n## 次回\n手順 3 から\n');
  put('02_Development-Logs/2026-12/2026-12-05_アプリA_開発ログ.md', '# 2026-12-05 アプリA 開発ログ\n\n## 作業\nDuet と Vault をつなぐ。\n');
  put('01_Projects/Family-Kit/plan.md', '# 家族の計画\nDuet\n');
  put('01_Projects/秘密/secret.md', '# x\nDuet\n');
  put('01_Projects/.hidden/a.md', '# x\nDuet\n');
  put('01_Projects/除外する物/a.md', '# x\nDuet\n');
  put('01_Projects/給与/a.md', '# x\nDuet\n');
  put('01_Projects/アプリA/data.json', '{"Duet":1}');
  put('99 System/a.md', '# x\nDuet\n');
  put('E-STEP/単価/単価表.md', '# 単価表\n足場 1,700円\n');
  git('add', '.');
  git(COMMIT, '-qm', 'アプリA：正本と開発ログ');
  put('02_Development-Logs/2026-12/2026-12-06_LRP_開発ログ.md', '# x\nDuet\n');
  git('add', '.');
  git(COMMIT, '-qm', 'Trading Lab の口座の記録');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  const v = validateVaultConfig({
    dir, fetch_minutes: 10,
    areas: {
      projects: { prefix: '01_Projects/', label: 'Projects', businesses: ['biz-a'] },
      'dev-logs': { prefix: '02_Development-Logs/', label: 'Dev logs', businesses: ['biz-a'] },
      estep: { prefix: 'E-STEP/', label: 'E-STEP', businesses: ['biz-a', 'biz-b'] },
    },
    deny: ['除外する物'],
  }, ['biz-a', 'biz-b']);
  return { dir, v, git };
}

test('vault.search：path・見出し・本文で探し、範囲の外（下限・config の deny・名前の下限・area の外・拡張子）は出さない・commit と鮮度を返す', () => {
  const { dir, v } = makeVault();
  try {
    const r = searchVault({ v, business: 'biz-a', query: 'Duet', now: NOW });
    const paths = r.items.map((i) => i.path);
    assert.deepEqual(paths.sort(), ['01_Projects/アプリA/2026-12-01_アプリA_正本（v1）.md', '02_Development-Logs/2026-12/2026-12-05_アプリA_開発ログ.md'].sort());
    for (const i of r.items) { assert.match(i.last_commit.ref, /^[0-9a-f]{7,}$/); assert.ok(i.title); }
    assert.equal(r.freshness.ref, 'origin/master');
    assert.equal(r.freshness.fetch, 'failed', 'origin が無い＝fetch は失敗・それでも前の origin/master で答える');
    assert.match(r.freshness.note, /not the local working tree/);
    // 2 語は両方を含む file だけ
    assert.deepEqual(searchVault({ v, business: 'biz-a', query: 'Duet 司令塔', now: NOW }).items.map((i) => i.path), ['01_Projects/アプリA/2026-12-01_アプリA_正本（v1）.md']);
    // area の指定・business の範囲
    assert.deepEqual(searchVault({ v, business: 'biz-b', query: '単価', now: NOW }).areas, ['estep']);
    assert.throws(() => searchVault({ v, business: 'biz-b', query: 'Duet', area: 'projects', now: NOW }), { code: 'vault_area_not_allowed' });
    assert.throws(() => searchVault({ v, business: 'biz-c', query: 'Duet', now: NOW }), { code: 'vault_business_not_enabled' });
    // 対象外の話題の語では探させない
    assert.throws(() => searchVault({ v, business: 'biz-a', query: 'trading', now: NOW }), { code: 'vault_query_denied' });
    assert.throws(() => searchVault({ v, business: 'biz-a', query: '育児', now: NOW }), { code: 'vault_query_denied' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('vault.read：見出しの節・行から・続き（next_from_line）・伏せ字と対象外の行の省略・NFKC で揃った path を 1 つに戻す・範囲の外は拒否', () => {
  const { dir, v } = makeVault();
  try {
    const p = '01_Projects/アプリA/2026-12-01_アプリA_正本（v1）.md';
    const r = readVault({ v, business: 'biz-a', path: p, heading: '判断', now: NOW });
    assert.equal(r.section, '判断の記録');
    assert.match(r.text, /案 B を採用/);
    assert.doesNotMatch(r.text, /10\.0\.0\.12|user@example\.com|口座番号/);
    assert.match(r.text, /\[伏せ字:IP\]/);
    assert.match(r.text, /対象外の話題のため省略/);
    assert.doesNotMatch(r.text, /手順 3/, '次の見出しで止まる');
    // Task Hub の受け口は NFKC に揃える：（v1）→(v1)
    const n = readVault({ v, business: 'biz-a', path: p.normalize('NFKC'), now: NOW });
    assert.equal(n.path, p);
    assert.ok(n.outline.length >= 3);
    const small = readVault({ v, business: 'biz-a', path: p, maxBytes: 40, now: NOW });
    assert.equal(small.truncated, true);
    const next = readVault({ v, business: 'biz-a', path: p, fromLine: small.next_from_line, now: NOW });
    assert.equal(next.start_line, small.next_from_line);
    for (const bad of ['01_Projects/Family-Kit/plan.md', '01_Projects/秘密/secret.md', '01_Projects/.hidden/a.md', '01_Projects/除外する物/a.md', '01_Projects/給与/a.md', '99 System/a.md', '01_Projects/アプリA/data.json']) {
      assert.throws(() => readVault({ v, business: 'biz-a', path: bad, now: NOW }), (e) => ['vault_path_not_allowed', 'vault_path_invalid'].includes(e.code), bad);
    }
    assert.throws(() => readVault({ v, business: 'biz-a', path: '../x.md', now: NOW }), { code: 'vault_path_invalid' });
    assert.throws(() => readVault({ v, business: 'biz-a', path: '01_Projects/無い.md', now: NOW }), { code: 'vault_path_not_found' });
    assert.throws(() => readVault({ v, business: 'biz-a', path: p, heading: '存在しない見出し', now: NOW }), { code: 'vault_heading_not_found' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('vault.recent：読める file を変えた commit だけ・対象外の話題の件名は件数だけ', () => {
  const { dir, v } = makeVault();
  try {
    const r = recentVault({ v, business: 'biz-a', days: 7, now: Date.now() });
    // 1 つ目は家族・秘密・給与の path も変えた＝件名を出さず件数だけ（監査 4）。LRP の file だけの 2 つ目は読める file が無い＝数えもしない
    assert.equal(r.items.length, 0);
    assert.equal(r.withheld, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('鮮度：fetch は fetch_minutes の間隔だけ（失敗も試みとして数える）・追跡の ref だけ・作業の木を触る引数を使わない', () => {
  const calls = [];
  const run = (cmd, args) => {
    const a = args.slice(4);
    calls.push(a.join(' '));
    if (a[0] === 'log') return { status: 0, stdout: 'abc1234\t2026-12-07T00:00:00+09:00\n' };
    if (a[0] === 'rev-list') return { status: 0, stdout: '3\n' };
    return { status: 1, stdout: '' };
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'vault-fresh-'));
  try {
    const mark = path.join(dir, 'attempt');
    const f1 = freshness({ dir, fetchMinutes: 10, attemptFile: mark, run, now: NOW });
    assert.equal(f1.fetch, 'failed');
    assert.equal(f1.working_tree_behind, 3);
    assert.equal(freshness({ dir, fetchMinutes: 10, attemptFile: mark, run, now: NOW + 5 * 60_000 }).fetch, 'skipped');
    assert.equal(freshness({ dir, fetchMinutes: 10, attemptFile: mark, run, now: NOW + 11 * 60_000 }).fetch, 'failed');
    const fetches = calls.filter((c) => c.startsWith('fetch'));
    assert.equal(fetches.length, 2);
    for (const c of fetches) assert.equal(c, 'fetch --quiet --no-tags origin master');
    for (const c of calls) assert.doesNotMatch(c, /^(merge|pull|checkout|reset|switch|stash|commit|push)/);
    assert.equal(freshness({ dir, fetchMinutes: 10, run, now: NOW, allowFetch: false }).fetch, 'skipped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('config.vault：下限に当たる area・知らない business・形の誤りは拒否（Task Hub の config の検査でも）', () => {
  const ok = { dir: '/v', areas: { p: { prefix: '01_Projects/', label: 'p', businesses: ['biz-a'] } } };
  assert.doesNotThrow(() => validateVaultConfig(ok, ['biz-a']));
  for (const prefix of ['01_Projects/Family-App/', '.claude/', 'AI-Workflow-System/00_security/', 'X/Trading-App/', '/abs/', 'a/../b/', 'no-slash']) {
    assert.throws(() => validateVaultConfig({ ...ok, areas: { p: { prefix, label: 'p', businesses: ['biz-a'] } } }, ['biz-a']), undefined, prefix);
  }
  assert.throws(() => validateVaultConfig({ ...ok, areas: { p: { ...ok.areas.p, businesses: ['biz-z'] } } }, ['biz-a']));
  assert.throws(() => validateVaultConfig({ ...ok, dir: 'rel' }, ['biz-a']));
  assert.throws(() => validateVaultConfig({ ...ok, fetch_minutes: 1 }, ['biz-a']));
  const base = { sources: { 'human-cli': { channels: ['local-cli'], businesses: ['biz-a'] } }, businesses: ['biz-a'] };
  assert.doesNotThrow(() => validateConfig({ ...base, vault: ok, host_metrics: { enabled: true } }));
  assert.throws(() => validateConfig({ ...base, vault: { ...ok, areas: {} } }), /vault/);
  assert.throws(() => validateConfig({ ...base, host_metrics: { enabled: 'yes' } }), /host_metrics/);
  assert.equal(pathAllowed('01_Projects/a.md', [['p', ok.areas.p]]), true);
  assert.equal(pathAllowed('01_Projects/パスワード一覧.md', [['p', ok.areas.p]]), false);
  assert.equal(cleanLine('鍵 sk-ant-abcdefghijklmnop12 を使う'), '鍵 [伏せ字:鍵] を使う');
});

test('Task Hub の通し：vault.* は auto で次の回に無人で走る・範囲の外は想定内の失敗（PAUSE にしない）・config が無ければ休眠', async () => {
  const { dir, v } = makeVault();
  const env = makeEnv({ config: { vault: v } });
  try {
    for (const [intent, params, business] of [
      ['vault.search', { query: 'Duet' }, 'biz-a'],
      ['vault.read', { path: '01_Projects/アプリA/2026-12-01_アプリA_正本（v1）.md', heading: '次回' }, 'biz-a'],
      ['vault.recent', {}, 'biz-a'],
      ['vault.read', { path: '01_Projects/Family-Kit/plan.md' }, 'biz-a'],
    ]) {
      const r = await env.policy.classify({ source: 'human-cli', channel: 'local-cli', envelope: { business, intent, params } });
      assert.equal(r.class, 'auto', intent);
    }
    // 実行は handler を直接（runner・受け口の通しは既存の chain の試験が見る。ここは範囲と失敗の種類）
    const task = (intent, params) => ({ task_id: 't-x', source: 'human-cli', business: 'biz-a', intent, params });
    const s = HANDLERS['vault.search'].run({ task: task('vault.search', { query: 'Duet' }), store: env.store, config: env.config, now: env.clock.t });
    assert.equal(s.result.items.length, 2);
    assert.equal(HANDLERS['vault.read'].group, 'vault');
    assert.throws(() => HANDLERS['vault.read'].run({ task: task('vault.read', { path: '01_Projects/Family-Kit/plan.md' }), store: env.store, config: env.config, now: env.clock.t }), (e) => e.code === 'vault_path_not_allowed' && e.expected === true);
    const off = makeEnv();
    assert.throws(() => HANDLERS['vault.search'].run({ task: task('vault.search', { query: 'Duet' }), store: off.store, config: off.config, now: NOW }), (e) => e.code === 'vault_not_configured' && e.expected === true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('状態の写し：出せる intent と Mac での扱い（自動／承認の後）と Vault の鮮度が入る', async () => {
  const { dir, v } = makeVault();
  const env = makeEnv({ config: {
    sources: {
      'duet-commander': { channels: ['vps-intake'], businesses: ['biz-a'], intents: ['status.query', 'task.status', 'hermes.task', 'vault.search'] },
      'human-cli': { channels: ['local-cli'], businesses: ['biz-a'] },
    },
    businesses: ['biz-a', 'biz-b'],
    vault: v,
    snapshot: { enabled: true, sources: { 'duet-commander': ['biz-a'] } },
  } });
  try {
    const snaps = await buildSnapshots({ store: env.store, config: env.config, policy: env.policy, now: env.clock.t });
    const body = JSON.parse(snaps[0].body);
    const caps = Object.fromEntries(body.capabilities.map((c) => [c.intent, c.runs]));
    assert.equal(caps['status.query'], 'automatically');
    assert.equal(caps['vault.search'], 'automatically');
    assert.equal(caps['hermes.task'], 'after_human_approval');
    assert.ok(body.capabilities.find((c) => c.intent === 'vault.search').usage);
    assert.equal(body.vault.ref, 'origin/master');
    assert.equal(body.vault.fetch, 'skipped', 'attemptFile が無い（dry-run 等）時は fetch しない');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Mac mini 本体の計測：読むだけのコマンドの出力を数に・VM は process を見るだけ・4 分以内は使い回す・status.query は有効な時だけ', () => {
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                                    65536.\nPages wired down:                             131072.\nPages occupied by compressor:                  65536.\nAnonymous pages:                              655360.\nPages purgeable:                               65536.\n';
  const out = {
    'hw.memsize': '34359738368\n', 'kern.memorystatus_vm_pressure_level': '1\n', 'vm.swapusage': 'total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n',
    'hw.ncpu': '12\n', 'kern.memorystatus_level': '70\n', 'vm.loadavg': '{ 2.50 2.00 1.50 }\n', 'kern.boottime': `{ sec = ${Math.floor(NOW / 1000) - 7200}, usec = 0 }\n`,
  };
  const seen = [];
  const run = (cmd, args) => {
    seen.push([cmd, ...args].join(' '));
    if (cmd.endsWith('sysctl')) return { status: 0, stdout: out[args[1]] ?? '' };
    if (cmd.endsWith('vm_stat')) return { status: 0, stdout: vm };
    if (cmd.endsWith('ps') && args[0] === '-A') return { status: 0, stdout: '100.0\n20.0\n' };
    if (cmd.endsWith('ps')) return { status: 0, stdout: '8388608\n' };
    if (cmd.endsWith('ioreg')) return { status: 0, stdout: '"Device Utilization %"=12 "In use system memory"=1073741824' };
    if (cmd.endsWith('pgrep')) return { status: 0, stdout: '4242\n' };
    return { status: 1, stdout: '' };
  };
  const statfs = () => ({ blocks: 1000, bsize: 1024 ** 3 / 2, bavail: 600 });
  const m = collectHostMetrics({ run, now: NOW, statfs });
  assert.equal(m.memory.total_gib, 32);
  assert.equal(m.memory.used_gib, 12); // App 10−1＋固定 2＋圧縮 1
  assert.equal(m.memory.pressure, 'normal');
  assert.equal(m.memory.pressure_free_percent, 70);
  assert.deepEqual(m.swap, { total_gib: 2, used_gib: 0.5 });
  assert.deepEqual(m.disk, { total_gib: 500, free_gib: 300, used_gib: 200, used_percent: 40 });
  assert.equal(m.cpu.usage_percent, 10);
  assert.deepEqual(m.cpu.load_avg, [2.5, 2, 1.5]);
  assert.equal(m.uptime_hours, 2);
  assert.equal(m.gpu.utilization_percent, 12);
  assert.equal(m.windows_vm.process, 'running');
  assert.equal(m.windows_vm.rss_gib, 8);
  for (const c of seen) assert.doesNotMatch(c, /prlctl|prlsrvctl|kill|launchctl|shutdown|reboot/);
  assert.deepEqual(parseSwap('total = 0.00M  used = 0.00M  free = 0.00M'), { total_gib: 0, used_gib: 0 });
  assert.equal(parseVmStat(vm)['pages free'], 65536);
  // 使い回し
  const dir = mkdtempSync(path.join(tmpdir(), 'host-metrics-'));
  try {
    let n = 0;
    const collect = ({ now }) => { n += 1; return { kind: 'host_metrics', collected_at: new Date(now).toISOString() }; };
    hostMetrics({ dir, now: NOW, collect });
    hostMetrics({ dir, now: NOW + 60_000, collect });
    assert.equal(n, 1);
    hostMetrics({ dir, now: NOW + 5 * 60_000, collect });
    assert.equal(n, 2);
    assert.equal(hostMetrics({ dir: path.join(dir, 'none', 'x'), now: NOW + 10 * 60_000, collect: () => { throw new Error('x'); } }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // status.query：host_metrics が無効なら host を出さない・有効なら出す（読むだけのコマンド・時刻と古さつき）
  const off = makeEnv({ config: { brief_path: '/nonexistent/brief.json' } });
  const r0 = HANDLERS['status.query'].run({ task: { business: 'biz-a', params: { detail: true } }, store: off.store, config: off.config, now: Date.now() }).result;
  assert.equal(r0.host, undefined);
  const on = makeEnv({ config: { brief_path: '/nonexistent/brief.json', host_metrics: { enabled: true } } });
  const r1 = HANDLERS['status.query'].run({ task: { business: 'biz-a', params: { detail: true } }, store: on.store, config: on.config, now: Date.now() }).result;
  assert.equal(r1.host.kind, 'host_metrics');
  assert.equal(r1.host.age_min, 0);
  const r2 = HANDLERS['status.query'].run({ task: { business: 'biz-a', params: {} }, store: on.store, config: on.config, now: Date.now() }).result;
  assert.equal(r2.host, undefined, 'detail でない時は前と同じ');
});

test('監査（2026-12-07）の回帰：見出しでの話題の迂回・節ごとの省略・鍵の形・ホスト名・家族の件名・大きい見出しの一覧・全角の検索・symlink・伏せ字の出し過ぎ・code の塊・省略の行', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vault-audit-'));
  const git = gitIn(dir);
  try {
    git('init', '-q');
    const put = (p, text) => { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); writeFileSync(path.join(dir, p), text); };
    put('P/a.md', '# 文書\n\n## Trading の設定\nVM: 4 vCPU / login 12345678\n\n## 普通の節\n本文 Duet\n```\n# code の中の行\n```\n## 鍵\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----\n後ろの行 Duet\n');
    put('P/b.md', `# 見出しの多い文書\n${Array.from({ length: 60 }, (_, i) => `## 見出しの長い名前の節 その${i} ${'あ'.repeat(40)}\n本文 ${i}`).join('\n')}\n`);
    put('P/c.md', '# 全角\n（案） ＡＢＣ の資料\n');
    put('P/d.md', '# d\n普通の文\n');
    put('Q/secret.md', '# 秘\n秘密の文 Duet\n');
    git('add', '.');
    git(COMMIT, '-qm', '初めの記録');
    // symlink（読めない）・家族の path も変えた変更（件名を出さない）
    spawnSync('ln', ['-s', '../Q/secret.md', path.join(dir, 'P/link.md')]);
    put('P/Family/e.md', '# e\n');
    put('P/d.md', '# d\n普通の文 2\n');
    git('add', '.');
    git(COMMIT, '-qm', '週末の予定を整理');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    const v = validateVaultConfig({ dir, areas: { p: { prefix: 'P/', label: 'P', businesses: ['biz-a'] } } }, ['biz-a']);
    // 1：見出しの指定で話題を迂回できない・その節は節ごと省略・秘密鍵の塊も省略
    assert.throws(() => readVault({ v, business: 'biz-a', path: 'P/a.md', heading: 'trading', now: NOW }), { code: 'vault_query_denied' });
    const a = readVault({ v, business: 'biz-a', path: 'P/a.md', now: NOW });
    assert.doesNotMatch(a.text, /vCPU|12345678|b3Blbn|PRIVATE KEY/);
    assert.match(a.text, /この節は対象外の話題のため省略/);
    assert.match(a.text, /後ろの行 Duet/);
    // 11：code の塊の中の # は見出しにしない
    assert.ok(!a.outline.some((o) => /code の中/.test(o.text ?? '')));
    // 12：省略になる行は検索の一致に出さない
    const s = searchVault({ v, business: 'biz-a', query: 'Duet', now: NOW });
    for (const i of s.items) for (const m of i.matches) assert.doesNotMatch(m.text, /省略/);
    // 5：見出しの多い文書でも 1 回で結果の上限に収まる・続きが読める
    const b = readVault({ v, business: 'biz-a', path: 'P/b.md', now: NOW });
    assert.ok(Buffer.byteLength(JSON.stringify(b)) < 14_500, String(Buffer.byteLength(JSON.stringify(b))));
    assert.equal(b.truncated, true);
    const b2 = readVault({ v, business: 'biz-a', path: 'P/b.md', fromLine: b.next_from_line, now: NOW });
    assert.equal(b2.outline, undefined, '続きの読みには見出しの一覧を付けない');
    // 6：受け口が NFKC に揃えた語で全角の本文に当たる
    assert.deepEqual(searchVault({ v, business: 'biz-a', query: '(案) ABC', now: NOW }).items.map((i) => i.path), ['P/c.md']);
    // 7：symlink は読めない
    assert.throws(() => readVault({ v, business: 'biz-a', path: 'P/link.md', now: NOW }), (e) => ['vault_path_not_allowed', 'vault_path_not_found'].includes(e.code));
    // 4：除く path も変えた変更の件名は出さない
    const r = recentVault({ v, business: 'biz-a', days: 7, now: Date.now() });
    assert.ok(!r.items.some((i) => i.subject === '週末の予定を整理'));
    assert.equal(r.withheld, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // 2・3・8：伏せ字（出し過ぎない）
  const masked = ['xai-abcdefghijklmnop1234', 'tskey-auth-kABCDEF1234567890', 'AIzaSyA1234567890abcdefghijklmn', 'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2Q', 'https://discord.com/api/webhooks/123/abcDEF', 'fe80::1', '2001:db8::1', '090-1234-5678', 'mymac.tail1234.ts.net', '/Users/someone/x', 'Xk9pQ2mZ7vR4tL8wN3bH6cJ1fG5dS0aE'];
  for (const m of masked) assert.match(cleanLine(`前 ${m} 後`), /伏せ字/, m);
  for (const keep of ['skeleton-structure-v2', 'pkg-config-wrapper', '10:30:45:00', '2026-12-04_E-NEXUS-Growth-CRM-Automation-Layer_MA-31', 'v1.2.3']) assert.equal(cleanLine(keep), keep, keep);
  for (const t of ['家族の予定', 'childcare plan', '育児の記録']) assert.match(cleanLine(t), /省略/, t);
});

/** 2026-12-24 Human 決定の例外（family_files）：作り物の名前だけ。開けた 2 つ・開けていない家族の記録 3 つ・家族の語が 1 行だけある普通の file */
function makeFamilyVault() {
  const dir = mkdtempSync(path.join(tmpdir(), 'vault-family-'));
  const git = gitIn(dir);
  git('init', '-q');
  const put = (p, text) => { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); writeFileSync(path.join(dir, p), text); };
  const spec = '01_Projects/Family-App/家族アプリA_正本（v1）.md';
  const log = '02_Development-Logs/2026-11/2026-11-05_家族アプリA_開発ログ.md';
  put('01_Projects/INDEX.md', '# 一覧\n家族の旅行の記録はここ\nDuet の資料\n');
  put('01_Projects/Family-App/日記.md', '# 家族の日記\n育児の記録 Duet 予定\n');
  put('01_Projects/家族の予定.md', '# 家族の予定\nアプリ Duet 運動会\n');
  put('01_Projects/Family-App/家族アプリA_パスワード.md', '# 家族\nDuet\n');
  git('add', '.');
  git(COMMIT, '-qm', '家族の記録を足す');
  put(spec, '# 家族アプリA 正本\n\n## 家族の共有\n育児の記録を家族で共有する。Duet で確認。\n接続先 10.0.0.12\nパスワードは別に置く\n\n## Trading の節\n建玉 123\n\n## 次回\n画面 3 から\n');
  put(log, '# 家族アプリA 開発ログ\n\n## 作業\n育児の記録の画面を作る。\n');
  put('01_Projects/家族の予定.md', '# 家族の予定\nアプリ Duet 運動会 2\n');
  git('add', '.');
  git(COMMIT, '-qm', '家族アプリAの資料と予定を直す');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  const base = {
    dir, fetch_minutes: 10,
    areas: {
      projects: { prefix: '01_Projects/', label: 'Projects', businesses: ['biz-a', 'biz-b'] },
      'dev-logs': { prefix: '02_Development-Logs/', label: 'Dev logs', businesses: ['biz-a'] },
    },
    deny: ['Family-App', '家族アプリ', '除外する物'],
  };
  const v = validateVaultConfig({ ...base, family_files: { files: [spec, log], businesses: ['biz-a'] } }, ['biz-a', 'biz-b']);
  return { dir, v, base, spec, log };
}

test('例外（family_files）：決めた開発資料は読める・検索と最近の更新でも見つかる。伏せ字とほかの話題の省略は残る', () => {
  const { dir, v, spec, log } = makeFamilyVault();
  try {
    const r = readVault({ v, business: 'biz-a', path: spec, now: NOW });
    assert.equal(r.title, '家族アプリA 正本');
    assert.match(r.text, /育児の記録を家族で共有する/);
    assert.match(r.text, /画面 3 から/);
    assert.doesNotMatch(r.text, /10\.0\.0\.12|パスワードは別に|建玉/, 'IP・パスワードの行・Trading の節は今までどおり出さない');
    assert.equal(readVault({ v, business: 'biz-a', path: spec.normalize('NFKC'), now: NOW }).path, spec, '受け口が NFKC に揃えた path でも読める');
    assert.equal(readVault({ v, business: 'biz-a', path: spec, heading: '家族の共有', now: NOW }).section, '家族の共有');
    assert.throws(() => readVault({ v, business: 'biz-a', path: spec, heading: 'trading', now: NOW }), { code: 'vault_query_denied' });
    assert.match(readVault({ v, business: 'biz-a', path: log, now: NOW }).text, /画面を作る/);
    for (const query of ['家族アプリA', '育児', '家族 記録']) {
      const s = searchVault({ v, business: 'biz-a', query, now: NOW });
      assert.deepEqual(s.items.map((i) => i.path).sort(), [spec, log].sort(), query);
      assert.equal(s.total_files_matched, 2, query);
      for (const i of s.items) { assert.match(i.title, /家族アプリA/); assert.ok(i.matches.length, i.path); }
    }
    // 家族の語の無い検索でも、開けた file と普通の file が見つかる
    assert.deepEqual(searchVault({ v, business: 'biz-a', query: 'Duet', now: NOW }).items.map((i) => i.path).sort(), ['01_Projects/INDEX.md', spec].sort());
    // 最近の更新：開けた file の path だけ・件名は出さない・同じ commit のほかの家族の file も出さない
    const c = recentVault({ v, business: 'biz-a', days: 7, now: Date.now() });
    assert.equal(c.items.length, 1);
    assert.deepEqual(c.items[0].files.sort(), [spec, log].sort());
    assert.match(c.items[0].subject, /省略/);
    assert.equal(c.withheld, 1);
    assert.doesNotMatch(JSON.stringify(c), /予定|日記/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('例外（family_files）：ほかの家族の記録は読めない・検索でも見つからない・ほかの業務と設定を外した時は今までどおり全部拒否', () => {
  const { dir, v, base, spec, log } = makeFamilyVault();
  try {
    const others = ['01_Projects/Family-App/日記.md', '01_Projects/家族の予定.md', '01_Projects/Family-App/家族アプリA_パスワード.md', '01_Projects/Family-App/', '01_Projects/Family-App/無い.md'];
    for (const p of others) assert.throws(() => readVault({ v, business: 'biz-a', path: p, now: NOW }), { code: 'vault_path_not_allowed' }, p);
    // 開けていない file にしか無い語は、家族の語を付けても付けなくても出ない（有無も分からない）
    for (const query of ['家族 運動会', '家族の日記', '家族の旅行', '家族 パスワード', '育児 trading']) assert.throws(() => searchVault({ v, business: 'biz-a', query, now: NOW }), { code: 'vault_query_denied' }, query);
    assert.equal(searchVault({ v, business: 'biz-a', query: '運動会', now: NOW }).total_files_matched, 0);
    assert.doesNotMatch(readVault({ v, business: 'biz-a', path: '01_Projects/INDEX.md', now: NOW }).text, /旅行/, '普通の file の家族の行は省略のまま');
    assert.throws(() => readVault({ v, business: 'biz-a', path: '01_Projects/INDEX.md', heading: '家族', now: NOW }), { code: 'vault_query_denied' });
    // ほかの業務・設定を外した時（元に戻した時）は、開けた 2 つも拒否に戻る
    const off = validateVaultConfig(base, ['biz-a', 'biz-b']);
    for (const [cfg, business] of [[v, 'biz-b'], [off, 'biz-a']]) {
      for (const p of [spec, ...(business === 'biz-a' ? [log] : [])]) assert.throws(() => readVault({ v: cfg, business, path: p, now: NOW }), { code: 'vault_path_not_allowed' });
      assert.throws(() => searchVault({ v: cfg, business, query: '家族アプリA', now: NOW }), { code: 'vault_query_denied' });
      assert.equal(recentVault({ v: cfg, business, days: 7, now: Date.now() }).items.length, 0);
    }
    // 設定の検査：フォルダ・*・上の階層・area の外・ほかの下限・家族の語の無い file・知らない業務・多すぎ は書けない
    const bad = (files, businesses = ['biz-a']) => assert.throws(() => validateVaultConfig({ ...base, family_files: { files, businesses } }, ['biz-a', 'biz-b']), /family_files/, JSON.stringify(files).slice(0, 80));
    for (const p of ['01_Projects/Family-App/', '01_Projects/Family-App', '01_Projects/Family-App/*.md', '01_Projects/../家族.md', '/01_Projects/家族.md', '05_Business/家族.md', '01_Projects/家族のパスワード.md', '01_Projects/Family-Trading/a.md', '01_Projects/.家族/a.md', '01_Projects/普通.md']) bad([p]);
    bad([]);
    bad(Array.from({ length: 11 }, (_, i) => `01_Projects/家族${i}.md`));
    bad([spec], ['biz-z']);
    bad([log], ['biz-b']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
