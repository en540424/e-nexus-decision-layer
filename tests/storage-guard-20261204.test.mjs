/**
 * 全 PC 共通の容量管理と終了時の整理（scripts/storage-guard.mjs・lib/storage/*・2026-12-04）。
 * 実機の disk は触らない：全部 mkdtemp の中の模擬データ。空き容量は差し替えた関数で決める。
 * 発注の検証の観点：通常の完了で片づく／途中で終わっても重要な物が残る／並列 2 session で他者の物を消さない／
 * 同期の未確認なら消さない／別 repo の作業中の物を消さない／PC 交換後も同じ規則／失敗しても次回やり直せる。
 */
import { strict as assert } from 'node:assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test } from 'node:test';
import { initNodeConfig, loadPolicy, markRetired, readNodeConfig, setRole, thresholdsFor, validateNodeConfig } from '../scripts/lib/storage/node-config.mjs';
import { addPreserve, admit, confirmPreserve, endSession, finishSession, listSessions, planCleanup, registerEntry, registerUse, release, startSession } from '../scripts/lib/storage/session-ledger.mjs';
import { hookSessionStart, main as guardMain } from '../scripts/storage-guard.mjs';
import { doctor, handoverPlan, main as nodeMain, retirePlan } from '../scripts/device-node.mjs';

const GIB = 1024 ** 3;
const T0 = new Date('2026-12-04T03:00:00Z');
const later = (min) => new Date(T0.getTime() + min * 60_000);

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sg-')));
  const policy = structuredClone(loadPolicy('storage-policy'));
  // test の置き場（OS の一時 folder）が「触らない場所」に当たらないようにする（Windows の AppData・macOS の Library 等）
  const parts = root.split(/[\\/]+/);
  policy.cleanup.never_touch_segments = policy.cleanup.never_touch_segments.filter((s) => !parts.includes(s));
  policy.cleanup.never_touch_prefixes = policy.cleanup.never_touch_prefixes.filter((p) => !root.startsWith(p));
  const node = {
    device_id: 'dev-000000000001', role: 'dev-primary', state_root: join(root, 'state'), scratch_root: join(root, 'scratch'),
    work_roots: [join(root, 'repos')], protected_roots: [join(root, 'media')], cloud: { google_drive: { mode: 'stream', local_root: join(root, 'gdrive') }, dropbox: { mode: 'online-only' } },
  };
  for (const d of ['repos/repo-a', 'repos/repo-b', 'media', 'gdrive']) mkdirSync(join(root, d), { recursive: true });
  return { root, policy, node, done: () => rmSync(root, { recursive: true, force: true }) };
}
const put = (p, text = 'x') => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); return p; };
const start = (f, sid, repo, now = T0) => startSession({ stateRoot: f.node.state_root, scratchRoot: f.node.scratch_root, sid, repo, now }).session;
const fin = (f, sid, o = {}) => finishSession({ stateRoot: f.node.state_root, sid, policy: f.policy, node: f.node, freeBytes: () => 100 * GIB, now: T0, ...o });

test('通常の完了：自分の scratch と auto の登録だけ片づく・空きの前後を記録・2 回目は前の報告を返す（冪等）', () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-normal', join(f.root, 'repos/repo-a'));
    put(join(s.scratch_dir, 'render', 'frame-001.png'));
    const out = put(join(f.root, 'repos/repo-a/test-out/report.txt'));
    const keepSrc = put(join(f.root, 'repos/repo-a/src/main.mjs'));
    registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: join(f.root, 'repos/repo-a/test-out'), kind: 'test-output', regenerate: 'npm test', policy: f.policy, now: T0 });
    const r = fin(f, s.session, { callerSid: s.session });
    assert.equal(r.free_before_gib, 100);
    assert.equal(r.free_after_gib, 100);
    assert.equal(existsSync(s.scratch_dir), false, 'scratch は片づく');
    assert.equal(existsSync(out), false, '登録した test-output は片づく');
    assert.equal(existsSync(keepSrc), true, '登録していない src は残る');
    const again = fin(f, s.session, { callerSid: s.session });
    assert.equal(again.already_finished, true);
    assert.throws(() => start(f, s.session, null), { code: 'session_finished' });
  } finally { f.done(); }
});

test('auto の kind でも作り直し方（regenerate）が無いと登録しない・never_auto の kind は Human の判断に回る', () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-kinds', join(f.root, 'repos/repo-a'));
    assert.throws(() => registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: join(f.root, 'repos/repo-a/dist'), kind: 'build-output', policy: f.policy }), { code: 'regenerate_required' });
    assert.throws(() => registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: join(f.root, 'repos/repo-a/x'), kind: 'whatever', policy: f.policy }), { code: 'kind_unknown' });
    const nm = put(join(f.root, 'repos/repo-a/node_modules/pkg/index.js'));
    registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: join(f.root, 'repos/repo-a/node_modules'), kind: 'dependency-install', policy: f.policy });
    const r = fin(f, s.session, { callerSid: s.session });
    assert.equal(existsSync(nm), true, 'node_modules は自動で消さない');
    assert.ok(r.needs_human.some((x) => x.kind === 'dependency-install' && x.reason === 'not_auto_kind'));
  } finally { f.done(); }
});

test('途中で終わった session：recover が要る・heartbeat の後に変わった物と保全の未確認は残る・古い一時出力だけ片づく', () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-crash', join(f.root, 'repos/repo-a'));
    const old = put(join(s.scratch_dir, 'old.tmp'));
    const fresh = put(join(s.scratch_dir, 'fresh', 'being-written.bin'));
    const art = put(join(s.scratch_dir, 'deliverable.mp4'));
    addPreserve({ stateRoot: f.node.state_root, sid: s.session, path: art, destClass: 'ai-video', policy: f.policy, now: T0 });
    const past = (T0.getTime() - 3600_000) / 1000;
    utimesSync(old, past, past);
    utimesSync(art, past, past);
    const future = (T0.getTime() + 2 * 3600_000) / 1000;
    utimesSync(fresh, future, future); // heartbeat の後に誰かが書いた
    // PC が止まった：SessionEnd は来ない → 24 時間後に stale
    const now = later(1500);
    assert.equal(listSessions({ stateRoot: f.node.state_root, policy: f.policy, now }).find((x) => x.session === s.session).status, 'stale');
    assert.throws(() => fin(f, s.session, { now }), { code: 'session_stale_needs_recover' });
    const dry = fin(f, s.session, { now, recover: true, dryRun: true });
    assert.equal(existsSync(old), true, 'dry-run は消さない');
    assert.ok(dry.deleted.some((d) => d.path.endsWith('old.tmp')));
    const r = fin(f, s.session, { now, recover: true });
    assert.equal(r.recovered, true);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(fresh), true, 'heartbeat の後に変わった物は残す');
    assert.equal(existsSync(art), true, '保全の未確認は残す');
    assert.ok(r.kept.some((k) => k.reason === 'preserve_unconfirmed'));
    assert.ok(r.kept.some((k) => k.reason === 'modified_after_heartbeat'));
  } finally { f.done(); }
});

test('SessionEnd：空の session は空の scratch を消して終わり・中身があれば ended のまま', () => {
  const f = fixture();
  try {
    const e = start(f, 'sess-empty', null);
    assert.deepEqual(endSession({ stateRoot: f.node.state_root, sid: e.session, now: T0 }), { ok: true, state: 'finished', empty: true });
    assert.equal(existsSync(e.scratch_dir), false);
    const u = start(f, 'sess-uses', null);
    registerUse({ stateRoot: f.node.state_root, sid: u.session, path: join(f.root, 'repos/repo-a') });
    assert.equal(endSession({ stateRoot: f.node.state_root, sid: u.session, now: T0 }).state, 'ended');
    assert.equal(existsSync(u.scratch_dir), true);
  } finally { f.done(); }
});

test('SessionEnd の後（ended）も recover が要る・予約は外れる', () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-ended', null);
    put(join(s.scratch_dir, 'work.tmp'));
    const a = admit({ stateRoot: f.node.state_root, sid: s.session, gibNeeded: 5, thresholds: thresholdsFor(f.node, f.policy), staleMinutes: 180, now: T0, freeBytes: () => 200 * GIB, volume: () => 1 });
    assert.equal(a.decision, 'ok');
    assert.equal(endSession({ stateRoot: f.node.state_root, sid: s.session, reason: 'logout', now: T0 }).state, 'ended');
    assert.equal(listSessions({ stateRoot: f.node.state_root, policy: f.policy, now: T0 })[0].reserved_gib, 0);
    assert.throws(() => fin(f, s.session), { code: 'session_ended_needs_recover' });
    // 再開すると active に戻る
    assert.equal(start(f, s.session, null).state, 'active');
  } finally { f.done(); }
});

test('並列 2 session：他者の scratch・登録・使用中の物を消さない・他者の active session は終えられない・他者の scratch は登録できない', () => {
  const f = fixture();
  try {
    const A = start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    const B = start(f, 'sess-b', join(f.root, 'repos/repo-b'));
    const shared = put(join(A.scratch_dir, 'shared-input.json'));
    const mine = put(join(A.scratch_dir, 'only-a.tmp'));
    const bFile = put(join(B.scratch_dir, 'b-work.tmp'));
    const bOut = put(join(f.root, 'repos/repo-b/out/x.txt'));
    registerEntry({ stateRoot: f.node.state_root, sid: B.session, path: join(f.root, 'repos/repo-b/out'), kind: 'build-output', regenerate: 'npm run build', policy: f.policy });
    registerUse({ stateRoot: f.node.state_root, sid: B.session, path: shared });
    assert.throws(() => registerEntry({ stateRoot: f.node.state_root, sid: A.session, path: bFile, kind: 'scratch', policy: f.policy }), { code: 'path_owned_by_other_session' });
    assert.throws(() => fin(f, B.session, { callerSid: A.session }), { code: 'session_active_elsewhere' });
    assert.throws(() => fin(f, B.session), { code: 'session_active_elsewhere' });
    const r = fin(f, A.session, { callerSid: A.session });
    assert.equal(existsSync(mine), false);
    assert.equal(existsSync(shared), true, 'B が使っている物は残る');
    assert.equal(existsSync(A.scratch_dir), true, '中に残す物があるので scratch の dir は残る');
    assert.equal(existsSync(bFile), true);
    assert.equal(existsSync(bOut), true);
    assert.ok(r.kept.some((k) => k.reason === 'other_session'));
    // B が終われば、B の物だけが片づく
    fin(f, B.session, { callerSid: B.session });
    assert.equal(existsSync(bFile), false);
    assert.equal(existsSync(bOut), false);
  } finally { f.done(); }
});

test('大きな作業の受け付け：並列の予約の合計を引く・block は予約しない・stale の予約は数えない・release', () => {
  const f = fixture();
  try {
    const t = thresholdsFor(f.node, f.policy); // dev-primary：warn 50・block 35・余裕 5
    const A = start(f, 'sess-big-a', null);
    const B = start(f, 'sess-big-b', null);
    const opt = { stateRoot: f.node.state_root, thresholds: t, staleMinutes: 180, now: T0, freeBytes: () => 80 * GIB, volume: () => 7 };
    assert.equal(admit({ ...opt, sid: A.session, gibNeeded: 20 }).decision, 'ok'); // 80-20-5=55
    const b1 = admit({ ...opt, sid: B.session, gibNeeded: 10 }); // 80-20-10-5=45 → warn
    assert.equal(b1.decision, 'warn');
    assert.equal(b1.reserved_others_gib, 20);
    const b2 = admit({ ...opt, sid: B.session, gibNeeded: 10 }); // 80-20-10-10-5=35 → ちょうど block の値は warn
    assert.equal(b2.decision, 'warn');
    const b3 = admit({ ...opt, sid: B.session, gibNeeded: 1 }); // 34 → block
    assert.equal(b3.decision, 'block');
    assert.equal(b3.reservation, undefined);
    // 別の volume の予約は数えない
    assert.equal(admit({ ...opt, sid: B.session, gibNeeded: 1, volume: () => 8 }).reserved_others_gib, 0);
    // A が stale になれば A の予約は数えない
    assert.equal(admit({ ...opt, now: later(1500), sid: B.session, gibNeeded: 1 }).reserved_others_gib, 0);
    assert.equal(release({ stateRoot: f.node.state_root, sid: B.session, now: later(1501) }).released, 4);
  } finally { f.done(); }
});

test('クラウドの同期が未確認なら消さない：local-copy は保全の確認の後だけ・local_required は確認後も残す', () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-cloud', join(f.root, 'repos/repo-a'));
    const copy = put(join(f.root, 'repos/repo-a/exports/final.mp4'));
    const keepLocal = put(join(s.scratch_dir, 'needed-locally.psd'));
    registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: copy, kind: 'local-copy', policy: f.policy });
    addPreserve({ stateRoot: f.node.state_root, sid: s.session, path: copy, destClass: 'finished-deliverable', policy: f.policy });
    addPreserve({ stateRoot: f.node.state_root, sid: s.session, path: keepLocal, destClass: 'ai-image', localRequired: true, policy: f.policy });
    const p1 = planCleanup({ session: JSON.parse(readFileSync(join(f.node.state_root, 'sessions', `${s.session}.json`), 'utf8')), all: [], policy: f.policy, node: f.node, now: T0 });
    assert.ok(p1.needs_human.some((x) => x.reason === 'local_copy_not_confirmed'));
    assert.throws(() => confirmPreserve({ stateRoot: f.node.state_root, sid: s.session, path: copy, method: 'trust-me', evidence: 'x' }), { code: 'method_unknown' });
    confirmPreserve({ stateRoot: f.node.state_root, sid: s.session, path: copy, method: 'rclone-check', evidence: 'rclone check: 0 differences' });
    confirmPreserve({ stateRoot: f.node.state_root, sid: s.session, path: keepLocal, method: 'cloud-client-synced', evidence: 'Drive shows synced' });
    const r = fin(f, s.session, { callerSid: s.session });
    assert.equal(existsSync(copy), false, '確認済みの local-copy は片づく');
    assert.equal(existsSync(keepLocal), true, 'local_required は残す');
    assert.ok(r.kept.some((k) => k.reason === 'preserve_local_required'));
  } finally { f.done(); }
});

test('別 repo・守る場所・クラウドの folder・policy の禁止は消さない（登録しても）', () => {
  const f = fixture();
  try {
    f.node.protected_roots.push(join(f.root, 'repos/repo-a/assets')); // repo の中の守る場所（例：資産の folder）
    const s = start(f, 'sess-scope', join(f.root, 'repos/repo-a'));
    const assets = put(join(f.root, 'repos/repo-a/assets/logo.png'));
    const other = put(join(f.root, 'elsewhere/tmp/a.txt'));
    const media = put(join(f.root, 'media/asset.png'));
    const gd = put(join(f.root, 'gdrive/cache/blob'));
    const git = put(join(f.root, 'repos/repo-a/.git/objects/ab'));
    for (const [p, kind] of [[join(f.root, 'elsewhere/tmp'), 'log-tmp'], [join(f.root, 'media'), 'download-cache'], [join(f.root, 'gdrive/cache'), 'download-cache'], [join(f.root, 'repos/repo-a/.git'), 'build-output'], [join(f.root, 'repos/repo-a/assets'), 'render-intermediate']]) {
      registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: p, kind, regenerate: 'n/a', policy: f.policy });
    }
    const r = fin(f, s.session, { callerSid: s.session });
    for (const p of [other, media, gd, git, assets]) assert.equal(existsSync(p), true, p);
    assert.ok(r.needs_human.some((x) => x.reason === 'outside_work_roots'));
    assert.ok(r.kept.some((k) => k.reason === 'protected_root'));
    assert.ok(r.kept.some((k) => k.reason === 'policy_segment'));
  } finally { f.done(); }
});

test('scratch の中の symlink は link だけを消す（先の実体は残す）', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-link', null);
    const target = put(join(f.root, 'repos/repo-a/important.db'));
    symlinkSync(target, join(s.scratch_dir, 'link-to-db'));
    symlinkSync(join(f.root, 'repos/repo-a'), join(s.scratch_dir, 'link-to-repo'));
    fin(f, s.session, { callerSid: s.session });
    assert.equal(existsSync(target), true);
    assert.equal(existsSync(join(f.root, 'repos/repo-a')), true);
  } finally { f.done(); }
});

test('終了処理が失敗しても次回やり直せる（失敗は finishing のまま・2 回目で終わる）', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-retry', join(f.root, 'repos/repo-a'));
    const locked = join(f.root, 'repos/repo-a/build');
    put(join(locked, 'inner', 'a.o'));
    registerEntry({ stateRoot: f.node.state_root, sid: s.session, path: join(locked, 'inner'), kind: 'build-output', regenerate: 'make', policy: f.policy });
    chmodSync(locked, 0o500); // 親が書けない → inner を消せない
    const r1 = fin(f, s.session, { callerSid: s.session });
    assert.equal(r1.failed.length, 1);
    assert.equal(listSessions({ stateRoot: f.node.state_root, policy: f.policy, now: T0 })[0].status, 'finishing');
    chmodSync(locked, 0o700);
    const r2 = fin(f, s.session, { callerSid: s.session });
    assert.equal(r2.failed.length, 0);
    assert.equal(existsSync(join(locked, 'inner')), false);
    assert.equal(listSessions({ stateRoot: f.node.state_root, policy: f.policy, now: T0 })[0].status, 'finished');
  } finally { try { chmodSync(join(f.root, 'repos/repo-a/build'), 0o700); } catch { /* */ } f.done(); }
});

test('PC 交換・4 台目：端末の設定は乱数の device_id・上書きしない・役割と OS の組み合わせを検査・新しい端末でも同じ規則で動く', () => {
  const f = fixture();
  try {
    const roles = loadPolicy('device-roles');
    let n = 0;
    const rand = () => Buffer.from(`00000000000${(n += 1)}`.slice(-12), 'hex');
    const mk = (name, role, platform, extra = {}) => initNodeConfig({ file: join(f.root, `${name}.json`), role, platform, home: join(f.root, name), rand, now: T0, ...extra });
    const laptop = mk('laptop', 'dev-primary', 'win32');
    const office = mk('office', 'dev-standby', 'win32');
    const mac = mk('mac', 'runtime-node', 'darwin');
    const fourth = mk('fourth', 'dev-additional', 'darwin');
    assert.equal(new Set([laptop, office, mac, fourth].map((c) => c.device_id)).size, 4);
    for (const c of [laptop, office, mac, fourth]) assert.deepEqual(validateNodeConfig(c, roles), []);
    assert.throws(() => mk('laptop', 'dev-primary', 'win32'), { code: 'node_config_exists' });
    assert.throws(() => mk('bad', 'runtime-node', 'win32'), { code: 'role_os_mismatch' });
    // Mac mini の交換：新しい端末は replaces で旧を指す（device_id は新しい）
    const mac2 = mk('mac2', 'runtime-node', 'darwin', { replaces: mac.device_id });
    assert.notEqual(mac2.device_id, mac.device_id);
    assert.equal(mac2.replaces, mac.device_id);
    // 役割の変更は履歴に残る。退役の印は 2 回目も同じ
    const c2 = setRole(join(f.root, 'fourth.json'), 'runtime-node', later(1));
    assert.throws(() => setRole(join(f.root, 'fourth.json'), 'dev-standby', later(1)), { code: 'role_os_mismatch' });
    assert.equal(c2.role_history.length, 2);
    const r1 = markRetired(join(f.root, 'mac.json'), later(2));
    assert.equal(markRetired(join(f.root, 'mac.json'), later(3)).retired_at, r1.retired_at);
    assert.equal(readNodeConfig(join(f.root, 'mac.json')).ok, true);
    // 基準：runtime-node は 80/50、会社 PC は仮の基準
    assert.equal(thresholdsFor(mac2).block_gib, 50);
    assert.equal(thresholdsFor(office).provisional, true);
    // 新しい端末の設定でも、同じ規則で session が動く
    const node2 = { ...f.node, ...mac2, state_root: join(f.root, 'mac2-state'), scratch_root: join(f.root, 'mac2-scratch') };
    const s = startSession({ stateRoot: node2.state_root, scratchRoot: node2.scratch_root, sid: 'sess-newpc', now: T0 }).session;
    put(join(s.scratch_dir, 'x.tmp'));
    const r = finishSession({ stateRoot: node2.state_root, sid: s.session, policy: f.policy, node: node2, freeBytes: () => 300 * GIB, now: T0, callerSid: s.session });
    assert.equal(r.deleted.length, 1);
    // 旧端末の台帳とは別（端末をまたいで混ざらない）
    assert.equal(listSessions({ stateRoot: f.node.state_root, policy: f.policy, now: T0 }).length, 0);
  } finally { f.done(); }
});

function fakeProbe(over = {}) {
  return {
    platform: 'darwin', nodeMajor: 22, home: '/home/op', exists: () => false, isDir: () => true, mode: () => 0o700, freeBytes: () => 300 * GIB, hasGit: () => true,
    launchdLabels: () => [], launchDaemonPlists: () => [], cloudHints: () => ({ google_drive: 0, dropbox: 0 }), reposConf: () => 'a|github|npm\nb|github|npm\n', ...over,
  };
}
const cfgOf = (role, over = {}) => ({ schema: 'enexus-node-v1', device_id: 'dev-00000000000a', role, os: 'darwin', state_root: '/home/op/.enexus/storage-guard', scratch_root: '/home/op/enexus-work/scratch', work_roots: [], protected_roots: [], cloud: { google_drive: { mode: 'api-only' }, dropbox: { mode: 'api-only' } }, ...over });

test('doctor：役割に無い常駐（二重に動く恐れ）・退役後に残った仕事・scratch がクラウドの folder と重なる・基準の下回り', () => {
  const runtimeOn = fakeProbe({ launchdLabels: () => ['com.e-nexus.task-hub', 'com.e-nexus.host-health'] });
  const dev = doctor(cfgOf('dev-additional'), runtimeOn, { base: '/x' });
  assert.ok(dev.some((x) => x.id === 'duty_task-hub-cycle' && x.level === 'WARN'));
  const rt = doctor(cfgOf('runtime-node'), runtimeOn, { base: '/x' });
  assert.ok(rt.some((x) => x.id === 'duty_task-hub-cycle' && x.level === 'PASS'));
  assert.ok(rt.some((x) => x.id === 'duty_hermes-resident' && x.level === 'INFO'));
  const retired = doctor(cfgOf('runtime-node', { retired_at: '2026-12-04T00:00:00Z' }), runtimeOn, { base: '/x' });
  assert.ok(retired.some((x) => x.id === 'duty_task-hub-cycle' && x.level === 'WARN'));
  const clash = doctor(cfgOf('dev-additional', { cloud: { google_drive: { mode: 'stream', local_root: '/home/op/enexus-work' }, dropbox: { mode: 'none' } } }), fakeProbe(), { base: '/x' });
  assert.ok(clash.some((x) => x.id === 'scratch_separate' && x.level === 'FAIL'));
  const low = doctor(cfgOf('runtime-node'), fakeProbe({ freeBytes: () => 40 * GIB }), { base: '/x' });
  assert.ok(low.some((x) => x.id === 'free_space' && x.level === 'WARN'));
  const unknown = doctor(cfgOf('dev-additional', { cloud: { google_drive: { mode: 'unknown' }, dropbox: { mode: 'unknown' } } }), fakeProbe(), { base: '/x' });
  assert.ok(unknown.some((x) => x.id === 'cloud_google_drive' && x.level === 'WARN'));
  const win = doctor(cfgOf('runtime-node'), fakeProbe({ platform: 'win32', launchdLabels: () => null }), { base: '/x' });
  assert.ok(win.some((x) => x.id === 'role_os' && x.level === 'FAIL'));
});

test('handover-plan：旧の停止が新の開始より先・1 台だけの仕事を全部並べる・開発 PC は並べて使ってよい', () => {
  const t = handoverPlan('runtime-node', { from: 'dev-aaaaaaaaaaaa', to: 'dev-bbbbbbbbbbbb' });
  const stop = t.indexOf('旧端末で、1 台だけが持つ仕事を全部止める');
  const startNew = t.indexOf('新端末で、仕事を 1 つずつ始めて');
  assert.ok(stop > 0 && startNew > stop);
  for (const d of loadPolicy('device-roles').roles['runtime-node'].exclusive_duties) assert.ok(t.includes(`- ${d}：`), d);
  assert.ok(t.includes('--replaces dev-aaaaaaaaaaaa'));
  assert.ok(handoverPlan('dev-standby').includes('並べて使ってよい'));
  assert.throws(() => handoverPlan('nope'));
  assert.ok(retirePlan(cfgOf('runtime-node')).includes('mark-retired --confirm dev-00000000000a'));
});

test('SessionStart の hook：数行の文脈・同じ sid は再開・設定が無い端末では何も出さず exit 0', async () => {
  const f = fixture();
  try {
    const node = { ...f.node, role: 'runtime-node' };
    const t1 = hookSessionStart({ session_id: 'claude-sess-1', cwd: f.root, source: 'startup' }, { node, policy: f.policy, now: T0, freeBytes: () => 45 * GIB, top: () => null });
    assert.match(t1, /session claude-sess-1・端末の役割 runtime-node・空き 45 GiB（50 GiB 未満＝大きな作業を始めない）/);
    startSession({ stateRoot: node.state_root, scratchRoot: node.scratch_root, sid: 'claude-sess-0', now: T0 });
    const t2 = hookSessionStart({ session_id: 'claude-sess-1', cwd: f.root }, { node, policy: f.policy, now: later(1), freeBytes: () => 120 * GIB, top: () => null });
    assert.match(t2, /（再開）/);
    assert.match(t2, /並列の作業中 session：1 件/);
    assert.equal(hookSessionStart({}, { node, policy: f.policy }), '');
    const code = await guardMain(['hook', 'session-start'], { nodeFile: join(f.root, 'missing.json') });
    assert.equal(code, 0);
  } finally { f.done(); }
});

test('CLI：classify は固定ルールに無い種類を決めない（exit 1）・設定が無いと exit 3・device-node の init と doctor', async () => {
  const f = fixture();
  const log = console.log;
  const err = console.error;
  const lines = [];
  console.log = (x) => lines.push(String(x));
  console.error = (x) => lines.push(String(x));
  try {
    assert.equal(await guardMain(['classify', '--kind', 'ai-video']), 0);
    assert.equal(await guardMain(['classify', '--kind', 'mixed-stuff']), 1);
    assert.equal(await guardMain(['classify', '--kind', '$comment']), 1);
    assert.equal(await guardMain(['status'], { nodeFile: join(f.root, 'none.json') }), 3);
    assert.equal(await guardMain(['admit', '--session']), 2);
    const file = join(f.root, 'node.json');
    const probe = fakeProbe({ platform: process.platform === 'win32' ? 'win32' : 'darwin', home: f.root });
    // Windows の一時 folder は AppData の下＝policy の「触らない場所」で doctor が scratch_policy の FAIL を出す（実の policy を読む CLI は fixture の policy の緩めが効かない）。作らない別の場所を書くだけ（fakeProbe は isDir=true・status は statfs を読むだけ）
    const scratchRoot = process.platform === 'win32' ? join(parse(f.root).root, `enexus-sg-cli-test-${process.pid}`, 'scratch') : join(f.root, 'work', 'scratch');
    assert.equal(await nodeMain(['init', '--role', 'dev-additional', '--scratch-root', scratchRoot, '--state-root', join(f.root, 'st'), '--gdrive', 'api-only', '--dropbox', 'api-only'], { file, probe }), 0);
    assert.equal(await nodeMain(['init', '--role', 'dev-additional'], { file, probe }), 1);
    assert.equal(await nodeMain(['doctor'], { file, probe }), 0);
    assert.equal(await nodeMain(['mark-retired', '--confirm', 'dev-wrong'], { file, probe }), 2);
    assert.equal(await guardMain(['status'], { nodeFile: file }), 0);
    assert.doesNotMatch(lines.at(-1), /空き \? GiB/, '最初の start の前（scratch・state が無い）でも空きを測る');
  } finally { console.log = log; console.error = err; f.done(); }
});

test('policy：保存先の固定ルールは正本どおり（AI 素材＝Drive 主・Dropbox 副／業務資料＝Dropbox／T7 はどこにも使わない）', () => {
  const p = loadPolicy('storage-policy');
  for (const k of ['ai-image', 'ai-video', 'ai-audio', 'ai-3d', 'purchased-asset', 'finished-deliverable', 'closed-project-archive']) {
    assert.equal(p.destinations[k].primary, 'google-drive', k);
    assert.equal(p.destinations[k].secondary, 'dropbox', k);
  }
  assert.equal(p.destinations['business-document'].primary, 'dropbox');
  assert.equal(p.destinations.code.primary, 'github');
  assert.equal(p.destinations['spec-decision-devlog'].primary, 'vault');
  assert.ok(!JSON.stringify(p.destinations).match(/"(primary|secondary)":\s*"t7"/i));
  assert.equal(p.thresholds['dev-primary'].warn_gib, 50);
  assert.equal(p.thresholds['dev-primary'].block_gib, 35);
  for (const k of ['dependency-install', 'git-worktree', 'virtualenv', 'app-data', 'original', 'adopted-asset']) assert.ok(!p.cleanup.auto_kinds.includes(k));
  for (const n of ['pagefile.sys', 'swapfile.sys', 'hiberfil.sys', 'sleepimage']) assert.ok(p.cleanup.never_touch_names.includes(n));
});

// ---- 独立監査（2026-12-04）で再現された削除の範囲の外れ（A〜J）の回帰の試験 ----
const reg = (f, sid, p, kind) => registerEntry({ stateRoot: f.node.state_root, sid, path: p, kind, regenerate: 'x', policy: f.policy, now: T0 });

test('監査 A・I：自分の never_auto の登録は、自分の scratch や自分の auto の登録の中でも消さない', () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    const fin1 = put(join(s.scratch_dir, 'final.png'));
    reg(f, s.session, fin1, 'adopted-asset');
    const orig = put(join(f.root, 'repos/repo-a/out/original.psd'));
    const tmp = put(join(f.root, 'repos/repo-a/out/frame.tmp'));
    reg(f, s.session, orig, 'original');
    reg(f, s.session, join(f.root, 'repos/repo-a/out'), 'render-intermediate');
    fin(f, s.session, { callerSid: s.session });
    assert.equal(existsSync(fin1), true);
    assert.equal(existsSync(orig), true);
    assert.equal(existsSync(tmp), false, '隣の一時出力は消える');
  } finally { f.done(); }
});

test('監査 B：`..` で始まる名前（..cache）を外と取り違えない', () => {
  const f = fixture();
  try {
    start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    start(f, 'sess-b', join(f.root, 'repos/repo-a'));
    const used = put(join(f.root, 'repos/repo-a/build/..cache/model.bin'));
    registerUse({ stateRoot: f.node.state_root, sid: 'sess-b', path: join(f.root, 'repos/repo-a/build/..cache') });
    reg(f, 'sess-a', join(f.root, 'repos/repo-a/build'), 'build-output');
    fin(f, 'sess-a', { callerSid: 'sess-a' });
    assert.equal(existsSync(used), true);
  } finally { f.done(); }
});

test('監査 C・G：途中の folder が後から symlink になった登録・symlink の scratch は消さない／始めない', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  try {
    start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    reg(f, 'sess-a', join(f.root, 'repos/repo-a/out/tmp'), 'build-output');
    const victim = put(join(f.root, 'outside/tmp/precious.txt'));
    symlinkSync(join(f.root, 'outside'), join(f.root, 'repos/repo-a/out'));
    const r = fin(f, 'sess-a', { callerSid: 'sess-a' });
    assert.equal(existsSync(victim), true);
    assert.ok(r.kept.some((k) => k.reason === 'path_changed_since_registration'));
    mkdirSync(f.node.scratch_root, { recursive: true });
    const v2 = put(join(f.root, 'outside/keep/data.txt'));
    symlinkSync(join(f.root, 'outside/keep'), join(f.node.scratch_root, 'sess-g'));
    assert.throws(() => start(f, 'sess-g', null), { code: 'scratch_not_plain_dir' });
    assert.equal(existsSync(v2), true);
  } finally { f.done(); }
});

test('監査 D：失敗の後のやり直しは最初の回の条件（recover）のまま＝heartbeat の後に変わった物を消さない', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const f = fixture();
  try {
    const s = start(f, 'sess-d', join(f.root, 'repos/repo-a'));
    const old = put(join(f.root, 'repos/repo-a/locked/sub/x'));
    reg(f, s.session, join(f.root, 'repos/repo-a/locked/sub'), 'build-output');
    const fresh = put(join(f.root, 'repos/repo-a/fresh/new.txt'));
    reg(f, s.session, join(f.root, 'repos/repo-a/fresh'), 'build-output');
    const t = (T0.getTime() - 3600_000) / 1000;
    for (const p of [old, join(f.root, 'repos/repo-a/locked/sub')]) utimesSync(p, t, t);
    const tf = (T0.getTime() + 3600_000) / 1000;
    for (const p of [fresh, join(f.root, 'repos/repo-a/fresh')]) utimesSync(p, tf, tf);
    chmodSync(join(f.root, 'repos/repo-a/locked'), 0o555);
    const now = later(1500);
    const r1 = fin(f, s.session, { recover: true, now });
    assert.equal(r1.failed.length, 1);
    chmodSync(join(f.root, 'repos/repo-a/locked'), 0o755);
    assert.throws(() => start(f, s.session, null), { code: 'session_finishing' });
    const r2 = fin(f, s.session, { now }); // --recover も --as も無いやり直し
    assert.equal(r2.recovered, true);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(join(f.root, 'repos/repo-a/locked/sub')), false);
  } finally { try { chmodSync(join(f.root, 'repos/repo-a/locked'), 0o755); } catch { /* */ } f.done(); }
});

test('監査 E：repo そのもの・作業の範囲の根・scratch_root を含む登録はできない・計画でも消さない', () => {
  const f = fixture();
  try {
    const repo = join(f.root, 'repos/repo-a');
    start(f, 'sess-e', repo);
    const git = put(join(repo, '.git/HEAD'));
    assert.throws(() => reg(f, 'sess-e', repo, 'build-output'), { code: 'path_contains_root' });
    assert.throws(() => reg(f, 'sess-e', f.root, 'build-output'), { code: 'path_contains_root' });
    // 別の session から work_root（repos）を丸ごと登録しようとしても、他の session の repo を含むので登録できない
    start(f, 'sess-e2', null);
    assert.throws(() => reg(f, 'sess-e2', join(f.root, 'repos'), 'build-output'), { code: 'path_contains_root' });
    // 登録の後に repo の session が始まっても、計画で止まる（根を含む）
    const f2 = join(f.root, 'repos/repo-z');
    mkdirSync(f2, { recursive: true });
    reg(f, 'sess-e2', join(f.root, 'repos/repo-z'), 'build-output');
    start(f, 'sess-z', f2);
    const r = fin(f, 'sess-e2', { callerSid: 'sess-e2' });
    assert.equal(existsSync(git), true);
    assert.equal(existsSync(f2), true);
    assert.ok(r.kept.some((k) => k.reason === 'contains_root'));
  } finally { f.done(); }
});

test('監査 F：macOS・Windows では大文字小文字だけ違う path を同じ物として守る', { skip: !['darwin', 'win32'].includes(process.platform) }, () => {
  const f = fixture();
  try {
    start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    start(f, 'sess-b', join(f.root, 'repos/repo-a'));
    registerUse({ stateRoot: f.node.state_root, sid: 'sess-b', path: join(f.root, 'repos/repo-a/Cache') });
    reg(f, 'sess-a', join(f.root, 'repos/repo-a/cache'), 'download-cache');
    const used = put(join(f.root, 'repos/repo-a/Cache/m.bin'));
    fin(f, 'sess-a', { callerSid: 'sess-a' });
    assert.equal(existsSync(used), true);
  } finally { f.done(); }
});

test('監査 H：登録した folder の中の node_modules・.git・設定 file は消さず、ほかだけ消す', () => {
  const f = fixture();
  try {
    start(f, 'sess-h', join(f.root, 'repos/repo-a'));
    const nm = put(join(f.root, 'repos/repo-a/pkg/node_modules/x/index.js'));
    const nested = put(join(f.root, 'repos/repo-a/pkg/vendor/lib/.git/HEAD'));
    const vendorSrc = put(join(f.root, 'repos/repo-a/pkg/vendor/lib/src.c'));
    const cfg = put(join(f.root, 'repos/repo-a/pkg/sub/node.json'));
    const junk = put(join(f.root, 'repos/repo-a/pkg/out.o'));
    assert.throws(() => reg(f, 'sess-h', join(f.root, 'repos/repo-a/pkg/vendor/lib'), 'build-output'), { code: 'path_contains_root' });
    reg(f, 'sess-h', join(f.root, 'repos/repo-a/pkg'), 'build-output');
    const r = fin(f, 'sess-h', { callerSid: 'sess-h' });
    for (const p of [nm, nested, cfg, vendorSrc]) assert.equal(existsSync(p), true, p);
    assert.equal(existsSync(junk), false);
    assert.ok(r.kept.some((k) => k.reason === 'contains_protected'));
  } finally { f.done(); }
});

test('監査 J：終わった session が残した物（original 等）は、後の別の session の片づけからも守る', () => {
  const f = fixture();
  try {
    start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    const orig = put(join(f.root, 'repos/repo-a/assets/orig.psd'));
    reg(f, 'sess-a', orig, 'original');
    fin(f, 'sess-a', { callerSid: 'sess-a' });
    start(f, 'sess-b', join(f.root, 'repos/repo-a'));
    reg(f, 'sess-b', join(f.root, 'repos/repo-a/assets'), 'render-intermediate');
    fin(f, 'sess-b', { callerSid: 'sess-b' });
    assert.equal(existsSync(orig), true);
  } finally { f.done(); }
});

test('監査 10：計画の後に他の session が付けた使用中の印は、消す直前の確かめで守る・作業中の session は 24 時間まで stale にならない・最近の物は recover でも残す', () => {
  const f = fixture();
  try {
    const a = start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    start(f, 'sess-b', join(f.root, 'repos/repo-a'));
    const p = put(join(a.scratch_dir, 'shared.bin'));
    const sess = JSON.parse(readFileSync(join(f.node.state_root, 'sessions', 'sess-a.json'), 'utf8'));
    const plan = planCleanup({ session: sess, all: [sess], policy: f.policy, node: f.node, now: T0 });
    assert.equal(plan.delete.length, 1, '計画の時は印が無い');
    registerUse({ stateRoot: f.node.state_root, sid: 'sess-b', path: p }); // 計画と消す間に付いた印
    const r = fin(f, 'sess-a', { callerSid: 'sess-a' });
    assert.equal(existsSync(p), true);
    assert.ok(r.kept.length >= 1);
    assert.equal(listSessions({ stateRoot: f.node.state_root, policy: f.policy, now: later(600) }).find((x) => x.session === 'sess-b').status, 'active');
  } finally { f.done(); }
});

test('監査 12：git の repo でない場所で始めた session は repo を持たない（home・/ を作業の範囲にしない）・sid は小文字だけ', () => {
  const f = fixture();
  try {
    const node = { ...f.node, role: 'dev-primary' };
    hookSessionStart({ session_id: 'claude-nogit-1', cwd: f.root }, { node, policy: f.policy, now: T0, freeBytes: () => 100 * GIB, top: () => null });
    const s = JSON.parse(readFileSync(join(f.node.state_root, 'sessions', 'claude-nogit-1.json'), 'utf8'));
    assert.equal(s.repo, null);
    assert.equal(startSession({ stateRoot: f.node.state_root, scratchRoot: f.node.scratch_root, sid: 'sess-home', repo: '/', now: T0 }).session.repo, null);
    for (const bad of ['Sess-Upper', 'sess.', 'ab', '../x', 'a/b']) assert.throws(() => start(f, bad, null), { code: 'sid_invalid' });
  } finally { f.done(); }
});

test('再監査 1：別の session の repo・直下に .git のある作業の木は、登録も削除もしない（.git だけ残して中身を消さない）', () => {
  const f = fixture();
  try {
    start(f, 'sess-a', join(f.root, 'repos/repo-a'));
    start(f, 'sess-b', join(f.root, 'repos/repo-b'));
    const src = put(join(f.root, 'repos/repo-b/src/main.mjs'));
    put(join(f.root, 'repos/repo-b/.git/HEAD'));
    assert.throws(() => reg(f, 'sess-a', join(f.root, 'repos/repo-b'), 'build-output'), { code: 'path_contains_root' });
    // session の無い repo（.git がある）も同じ
    const c = put(join(f.root, 'repos/repo-c/src/x.mjs'));
    put(join(f.root, 'repos/repo-c/.git/HEAD'));
    assert.throws(() => reg(f, 'sess-a', join(f.root, 'repos/repo-c'), 'build-output'), { code: 'path_contains_root' });
    // 親を登録しても、中の作業の木は丸ごと残る
    const junk = put(join(f.root, 'repos/repo-a/out/junk.o'));
    const wt = put(join(f.root, 'repos/repo-a/out/nested-wt/src/a.mjs'));
    put(join(f.root, 'repos/repo-a/out/nested-wt/.git'), 'gitdir: ../../.git/worktrees/x');
    reg(f, 'sess-a', join(f.root, 'repos/repo-a/out'), 'build-output');
    const r = fin(f, 'sess-a', { callerSid: 'sess-a' });
    for (const p of [src, c, wt]) assert.equal(existsSync(p), true, p);
    assert.equal(existsSync(junk), false);
    assert.ok(r.kept.some((k) => k.reason === 'git_working_tree'));
  } finally { f.done(); }
});

test('再監査 3：大きな node_modules があっても、scratch のほかの物は片づく（守る物の中は数えない）', () => {
  const f = fixture();
  try {
    f.policy.cleanup.size_walk_max_entries = 20;
    const s = start(f, 'sess-nm', null);
    for (let i = 0; i < 40; i += 1) put(join(s.scratch_dir, 'proj/node_modules', `m${i}`, 'index.js'));
    const big = put(join(s.scratch_dir, 'render/huge.bin'));
    const r = fin(f, s.session, { callerSid: s.session });
    assert.equal(existsSync(big), false);
    assert.equal(existsSync(join(s.scratch_dir, 'proj/node_modules/m0/index.js')), true);
    assert.ok(!r.kept.some((k) => k.reason === 'too_large_to_check'));
  } finally { f.done(); }
});
