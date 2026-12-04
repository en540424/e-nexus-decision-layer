/**
 * 状態の写し（snapshot）と get_status_snapshot（2026-12-04・docs/claude-duet.md §8）。
 * Mac の写しの作成 → 既存の /status（channel の鍵の署名）→ VPS の結果の板 → Duet／Claude が x-api-key で 1 回の呼び出しで読む。
 * loopback の実 server（port 0）・差し替えた時計・作り物の鍵と id だけ。VPS・Keychain・Hermes・外部には接続しない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TOOLS, startIntake } from '../deploy/vps-task-intake/intake.mjs';
import { buildBrief } from '../scripts/lib/runtime-brief.mjs';
import { ingestInbox } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { buildSnapshots, progressFromVault, snapshotRef, subjectWithheld } from '../scripts/lib/task-hub/snapshot.mjs';
import { ack, pull, pushSnapshots, pushStatuses, writeInbox } from '../scripts/lib/task-hub/vps-client.mjs';
import { runSync } from '../scripts/task-intake-sync.mjs';
import { NOW, makeEnv } from './task-hub-helpers.mjs';

const CHANNEL = 'vps-intake';
const KEY = Buffer.from('7c'.repeat(32), 'hex');
const DUET = `etk_${'a'.repeat(64)}`;
const GROK = `etk_${'b'.repeat(64)}`;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const SCOPE = { 'biz-a': ['status.query', 'task.status', 'hermes.task'], 'biz-b': ['task.status'] };
const INTENTS = ['status.query', 'task.status', 'hermes.task'];

const SNAP = { enabled: true, sources: { 'duet-commander': ['biz-a', 'biz-b'], 'grok-commander': ['biz-a'] } };
async function setup({ snapshot = SNAP } = {}) {
  const env = makeEnv({ config: {
    sources: {
      'duet-commander': { channels: [CHANNEL], businesses: ['biz-a', 'biz-b'], intents: INTENTS, business_intents: SCOPE },
      'grok-commander': { channels: [CHANNEL], businesses: ['biz-a'], intents: INTENTS },
      'human-cli': { channels: ['local-cli'], businesses: ['biz-a', 'biz-b'] },
    },
  } });
  const brief = path.join(env.root, 'brief.json');
  // 監視の要約は 16 分前に作られた物（本番と同じく host-health が :20／:50 に作る）。items が無いと monitor が running にならない
  writeFileSync(brief, JSON.stringify(buildBrief({ last_success_at: new Date(NOW - 16 * 60_000).toISOString() }, { items: [{ id: 'disk_free_gib', kind: 'state', level: 'ok', value: 300 }], now: new Date(NOW - 16 * 60_000) })));
  env.config.brief_path = brief;
  if (snapshot) env.config.snapshot = snapshot;
  const stateDir = path.join(env.root, 'vps');
  const vpsSources = {
    'duet-commander': { key_sha256: sha(DUET), intents: INTENTS, businesses: ['biz-a', 'biz-b'] },
    'grok-commander': { key_sha256: sha(GROK), intents: INTENTS, businesses: ['biz-a'] },
  };
  let vps = await startIntake({ channelKey: KEY, channel: CHANNEL, sources: vpsSources, stateDir, port: 0, clock: () => env.clock.t, log: () => {} });
  const t = { env, vps };
  t.base = () => `http://127.0.0.1:${t.vps.port}`;
  let id = 0;
  t.raw = (headers, method, params) => fetch(`${t.base()}/mcp`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  t.call = async (headers, name, args) => {
    const res = await t.raw(headers, 'tools/call', { name, arguments: args });
    assert.equal(res.status, 200);
    const j = await res.json();
    const text = j.result.content[0].text;
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; } // list_capabilities は文
    return { isError: j.result.isError === true, data };
  };
  const mac = () => ({ baseUrl: t.base(), key: KEY, now: () => env.clock.t });
  const keyFor = (ch) => (ch === CHANNEL ? KEY : null);
  const storeDir = path.join(env.root, 'store');
  /** 既存の 5 分の回（取り込み → 実行 → 結果）＋写し */
  t.cycle = async ({ snapshots = true } = {}) => {
    env.tick(1000);
    const got = await pull({ ...mac(), channel: CHANNEL });
    assert.equal(got.ok, true, got.code);
    const w = writeInbox(got.records, env.inbox);
    const ingested = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
    await ack({ ...mac(), nonces: [...w.written, ...w.existing, ...got.invalid] });
    await runOnce({ store: env.store, policy: env.policy, handlers: env.handlers, now: env.clock.t });
    env.tick(1000);
    await pushStatuses({ ...mac(), channel: CHANNEL, outboxDir: path.join(storeDir, 'outbox'), sentDir: path.join(storeDir, 'outbox-sent') });
    let snaps = [];
    env.tick(5); // 別の process の時刻（/status は同じ時刻の 2 回目を再送として拒む）
    if (snapshots) {
      snaps = await buildSnapshots({ store: env.store, config: env.config, policy: env.policy, now: env.clock.t });
      const r = await pushSnapshots({ ...mac(), channel: CHANNEL, items: snaps });
      assert.equal(r.ok, true, r.code);
      assert.deepEqual(r.rejected, []);
    }
    return { ingested, snaps, pulled: got.records.length };
  };
  t.restartVps = async () => {
    await new Promise((r) => { t.vps.server.close(r); });
    t.vps = await startIntake({ channelKey: KEY, channel: CHANNEL, sources: vpsSources, stateDir, port: 0, clock: () => env.clock.t, log: () => {} });
  };
  t.close = async () => { await new Promise((r) => { t.vps.server.close(r); }); rmSync(env.root, { recursive: true, force: true }); };
  return t;
}
const D = { 'x-api-key': DUET };
const DB = { authorization: `Bearer ${DUET}` };
const G = { authorization: `Bearer ${GROK}` };

test('1・2・12：Duet（x-api-key）も Claude のチャットの形（Bearer）も、1 回の get_status_snapshot で状態を読める・既存の 3 つの道具はそのまま', async () => {
  const t = await setup();
  try {
    const names = TOOLS.map((x) => x.name);
    for (const n of ['submit_task', 'get_task_status', 'list_capabilities', 'get_status_snapshot']) assert.ok(names.includes(n), n);
    assert.equal((await t.call(D, 'list_capabilities', {})).isError, false);
    await t.cycle();
    for (const H of [D, DB]) {
      const r = await t.call(H, 'get_status_snapshot', { business: 'biz-a' });
      assert.equal(r.isError, false);
      assert.equal(r.data.freshness, 'fresh');
      assert.equal(r.data.snapshot.kind, 'mac_snapshot');
      assert.equal(typeof r.data.snapshot.runtime.overall, 'string');
      assert.ok(r.data.served_at && r.data.snapshot_built_at && r.data.vps_received_at);
    }
    // 既存の submit → 取り込み → get_task_status の往復も前のまま
    assert.equal((await t.call(D, 'submit_task', { idempotency_key: 'duet-snap-0001', business: 'biz-a', intent: 'status.query', params: {} })).data.accepted, true);
    await t.cycle();
    assert.equal((await t.call(D, 'get_task_status', { task_ref: 'duet-snap-0001' })).data.state, 'succeeded');
  } finally { await t.close(); }
});

test('4：古い情報を最新と言わない：監視の brief の生成時刻と年齢・写しの作成時刻・鮮度（fresh→stale→very_stale）・本文の注意書き', async () => {
  const t = await setup();
  try {
    await t.cycle();
    const r = await t.call(D, 'get_status_snapshot', { business: 'biz-a' });
    assert.ok(r.data.snapshot.runtime.generated_age_min >= 16, '監視の brief は 16 分前の物と分かる');
    assert.match(r.data.snapshot.note, /NOT real-time/);
    t.env.tick(30 * 60_000);
    assert.equal((await t.call(D, 'get_status_snapshot', { business: 'biz-a' })).data.freshness, 'stale');
    t.env.tick(60 * 60_000);
    const old = await t.call(D, 'get_status_snapshot', { business: 'biz-a' });
    assert.equal(old.data.freshness, 'very_stale');
    assert.ok(old.data.age_minutes >= 90);
  } finally { await t.close(); }
});

test('5・6：権限の外は返さない：他の依頼元の task は見えない・許されない business・その依頼元に auto でない intent の結果は入らない・違う鍵は 401', async () => {
  const t = await setup();
  try {
    await t.call(D, 'submit_task', { idempotency_key: 'duet-own-0001', business: 'biz-a', intent: 'status.query', params: {} });
    await t.call(G, 'submit_task', { idempotency_key: 'grok-own-0001', business: 'biz-a', intent: 'status.query', params: {} });
    await t.cycle();
    await t.cycle();
    const d = await t.call(D, 'get_status_snapshot', { business: 'biz-a' });
    const g = await t.call(G, 'get_status_snapshot', { business: 'biz-a' });
    const dj = JSON.stringify(d.data.snapshot.tasks);
    const gj = JSON.stringify(g.data.snapshot.tasks);
    assert.ok(dj.includes('duet-own-0001') && !dj.includes('grok-own-0001'));
    assert.ok(gj.includes('grok-own-0001') && !gj.includes('duet-own-0001'));
    // Grok の鍵は biz-b を許されていない
    assert.equal((await t.call(G, 'get_status_snapshot', { business: 'biz-b' })).data.error, 'business_not_allowed');
    assert.equal((await t.call(D, 'get_status_snapshot', { business: 'biz-c' })).data.error, 'business_not_allowed');
    assert.equal((await t.call(D, 'get_status_snapshot', { business: 'Biz A' })).data.error, 'invalid_business');
    // Duet の biz-b は task.status だけ（status.query は business_intents の外＝監視の水準は入らない）
    const b = await t.call(D, 'get_status_snapshot', { business: 'biz-b' });
    assert.equal(b.data.snapshot.runtime, undefined);
    assert.ok(b.data.snapshot.tasks);
    // human-cli（vps-intake を使わない）の写しは作らない
    const snaps = await buildSnapshots({ store: t.env.store, config: t.env.config, policy: t.env.policy, now: t.env.clock.t });
    assert.deepEqual([...new Set(snaps.map((s) => s.source))].sort(), ['duet-commander', 'grok-commander']);
    assert.ok(snaps.every((s) => s.task_ref === snapshotRef(s.business)));
    for (const H of [{ 'x-api-key': `etk_${'0'.repeat(64)}` }, { authorization: 'Bearer nope' }, {}]) assert.equal((await t.raw(H, 'tools/call', { name: 'get_status_snapshot', arguments: { business: 'biz-a' } })).status, 401);
  } finally { await t.close(); }
});

test('7：何度読んでも task を作らない・写しの予約の key は submit できない（重複・紛れ込みを防ぐ）', async () => {
  const t = await setup();
  try {
    await t.cycle();
    for (let i = 0; i < 5; i += 1) await t.call(D, 'get_status_snapshot', { business: 'biz-a' });
    assert.equal((await t.call(D, 'submit_task', { idempotency_key: 'snapshot.biz-a', business: 'biz-a', intent: 'status.query', params: {} })).data.error, 'reserved_idempotency_key');
    const { pulled } = await t.cycle();
    assert.equal(pulled, 0, 'VPS の queue は空のまま');
    assert.equal(t.env.store.listTasks().length, 0);
  } finally { await t.close(); }
});

test('8・9：Mac が止まると missing／very_stale で安全に失敗（hint で依頼の経路を案内）・VPS が再起動しても写しと預かった依頼は残る', async () => {
  const t = await setup();
  try {
    const none = await t.call(D, 'get_status_snapshot', { business: 'biz-a' });
    assert.equal(none.data.freshness, 'missing');
    assert.match(none.data.hint, /submit_task/);
    await t.cycle();
    await t.call(D, 'submit_task', { idempotency_key: 'duet-keep-0001', business: 'biz-a', intent: 'status.query', params: {} });
    await t.restartVps();
    assert.equal((await t.call(D, 'get_status_snapshot', { business: 'biz-a' })).data.freshness, 'fresh');
    const { pulled } = await t.cycle();
    assert.equal(pulled, 1, '再起動の前に預かった依頼が取り込まれる');
    assert.equal((await t.call(D, 'get_task_status', { task_ref: 'duet-keep-0001' })).data.state, 'succeeded');
  } finally { await t.close(); }
});

test('10：Hermes の依頼は写しに「承認待ち」と出るだけ・写しを作っても読んでも承認・実行されない', async () => {
  const t = await setup();
  try {
    await t.call(D, 'submit_task', { idempotency_key: 'duet-hermes-0001', business: 'biz-a', intent: 'hermes.task', params: { title: 't', body: 'b' } });
    await t.cycle();
    await t.cycle();
    const r = await t.call(D, 'get_status_snapshot', { business: 'biz-a' });
    assert.ok(JSON.stringify(r.data.snapshot.tasks.awaiting_approval).includes('duet-hermes-0001'));
    assert.equal(t.env.store.listTasks().find((x) => x.idempotency_key === 'duet-hermes-0001').state, 'awaiting_approval');
  } finally { await t.close(); }
});

test('3・11：写しが無効（既定）なら何も作らず Keychain も読まない・既存の回と Grok の往復はそのまま', async () => {
  const t = await setup({ snapshot: null });
  try {
    assert.deepEqual(await buildSnapshots({ store: t.env.store, config: t.env.config, policy: t.env.policy, now: t.env.clock.t }), []);
    await t.call(G, 'submit_task', { idempotency_key: 'grok-still-0001', business: 'biz-a', intent: 'status.query', params: {} });
    await t.cycle({ snapshots: false });
    assert.equal((await t.call(G, 'get_task_status', { task_ref: 'grok-still-0001' })).data.state, 'succeeded');
    assert.equal((await t.call(G, 'get_status_snapshot', { business: 'biz-a' })).data.freshness, 'missing');
    // sync の snapshot は無効なら disabled・鍵を読まない
    const touched = [];
    const r = await runSync({ argv: ['snapshot', '--store', t.env.root], keychain: (s) => { touched.push(s); return null; }, buildSnapshotsImpl: async () => null });
    assert.deepEqual([r.code, r.exit, touched.length], ['disabled', 0, 0]);
    const r2 = await runSync({ argv: ['snapshot'], keychain: () => null });
    assert.equal(r2.code, 'usage');
  } finally { await t.close(); }
});

test('写しの本文は上限に収まり、鍵・channel の鍵を含まない', async () => {
  const t = await setup();
  try {
    for (let i = 0; i < 30; i += 1) await t.call(D, 'submit_task', { idempotency_key: `duet-many-${String(i).padStart(4, '0')}`, business: 'biz-a', intent: 'status.query', params: {}, summary: 'x'.repeat(150) });
    const { snaps } = await t.cycle();
    for (const s of snaps) {
      assert.ok(Buffer.byteLength(s.body, 'utf8') <= 16 * 1024);
      for (const secret of [DUET, GROK, KEY.toString('hex')]) assert.ok(!s.body.includes(secret));
    }
  } finally { await t.close(); }
});

test('記録済みの進捗（Vault の origin/master の件名・日時だけ）：件名の頭・path で絞る・120 字で切る・失敗は available:false・設定した business にだけ入る', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'snap-vault-'));
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', timeout: 15_000 });
  try {
    git('init', '-q');
    writeFileSync(path.join(dir, 'a.md'), '1');
    git('add', '.');
    git('commit', '-qm', '旅レートカメラ：索引へ v8 の取り込み');
    writeFileSync(path.join(dir, 'b.md'), '2');
    git('add', '.');
    git('commit', '-qm', `祭礼運営：第25回 ${'長'.repeat(200)}`);
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    const p = progressFromVault({ vaultDir: dir, projects: [{ id: 'tabirate', label: '旅レートカメラ', subject_prefixes: ['旅レートカメラ'] }, { id: 'sairei', label: '祭礼運営', paths: ['b.md'] }, { id: 'x', label: 'x', paths: ['none.md'] }], now: NOW });
    assert.match(p.source, /recorded progress only/);
    assert.equal(p.projects[0].recent.length, 1);
    assert.match(p.projects[0].recent[0].subject, /^旅レートカメラ/);
    assert.equal([...p.projects[1].recent[0].subject].length, 120);
    assert.deepEqual(p.projects[2].recent, []);
    const bad = progressFromVault({ vaultDir: path.join(dir, 'nope'), projects: [{ id: 'y', label: 'y' }], now: NOW });
    assert.equal(bad.projects[0].available, false);
    // 設定した business にだけ入る
    const t = await setup({ snapshot: { ...SNAP, progress: { vault_dir: dir, projects: [{ id: 'tabirate', label: '旅レートカメラ', businesses: ['biz-a'], subject_prefixes: ['旅レートカメラ'] }] } } });
    try {
      const snaps = await buildSnapshots({ store: t.env.store, config: t.env.config, policy: t.env.policy, now: t.env.clock.t });
      const a = JSON.parse(snaps.find((s) => s.source === 'duet-commander' && s.business === 'biz-a').body);
      const b = JSON.parse(snaps.find((s) => s.source === 'duet-commander' && s.business === 'biz-b').body);
      assert.equal(a.progress.projects[0].label, '旅レートカメラ');
      assert.equal(b.progress, undefined);
    } finally { await t.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('進捗の取り込み（fetch）は設定した時だけ・30 分以上の間隔だけ・追跡の ref だけ（作業の木を触らない引数）', () => {
  const calls = [];
  const run = (cmd, args) => { calls.push(args.slice(4).join(' ')); return { status: 0, stdout: '' }; };
  const dir = mkdtempSync(path.join(tmpdir(), 'snap-fetch-'));
  try {
    progressFromVault({ vaultDir: dir, projects: [], run, now: NOW });
    assert.equal(calls.filter((c) => c.startsWith('fetch')).length, 0, '既定は fetch しない');
    progressFromVault({ vaultDir: dir, projects: [], run, now: NOW, fetchMinutes: 5 });
    assert.equal(calls.filter((c) => c.startsWith('fetch')).length, 0, '30 分より短い間隔は受けない');
    progressFromVault({ vaultDir: dir, projects: [], run, now: NOW, fetchMinutes: 60 });
    assert.deepEqual(calls.filter((c) => c.startsWith('fetch')), ['fetch --quiet --no-tags origin master']);
    assert.ok(!calls.some((c) => /\b(pull|merge|checkout|reset)\b/.test(c)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- 独立監査（2026-12-04 夜）の回帰 ----
import { buildRetractions, validateSnapshotConfig } from '../scripts/lib/task-hub/snapshot.mjs';
import { parseEnvelope } from '../scripts/lib/task-hub/envelope.mjs';

test('監査 1：VPS の鍵の business の外は、get_task_status の snapshot.* 参照でも読めない（鮮度つきで返す）・Mac は明示した組だけ作る', async () => {
  // Mac の config では grok に biz-b もある（VPS は biz-a だけ）＝ずれ。sources の明示に biz-b を書かなければ作らない
  const t = await setup({ snapshot: { enabled: true, sources: { 'duet-commander': ['biz-a', 'biz-b'], 'grok-commander': ['biz-a'] } } });
  try {
    t.env.config.sources['grok-commander'].businesses = ['biz-a', 'biz-b'];
    const snaps = await buildSnapshots({ store: t.env.store, config: t.env.config, policy: t.env.policy, now: t.env.clock.t });
    assert.ok(!snaps.some((s) => s.source === 'grok-commander' && s.business === 'biz-b'));
    // 仮に biz-b の写しが板にあっても（ずれた設定で作られた）、VPS は鍵の business で止める
    await t.cycle();
    const forged = snaps.find((s) => s.source === 'duet-commander' && s.business === 'biz-b');
    const r0 = await pushSnapshots({ baseUrl: t.base(), key: KEY, now: () => t.env.tick(7), channel: CHANNEL, items: [{ ...forged, source: 'grok-commander' }] });
    assert.equal(r0.sent, 1);
    for (const ref of ['snapshot.biz-b', 'Snapshot.biz-b', 'SNAPSHOT.biz-b']) {
      const r = await t.call(G, 'get_task_status', { task_ref: ref });
      assert.ok(['business_not_allowed', 'invalid_business'].includes(r.data.error), `${ref}: ${JSON.stringify(r.data).slice(0, 80)}`);
    }
    const ok = await t.call(D, 'get_task_status', { task_ref: 'snapshot.biz-a' });
    assert.equal(ok.data.freshness, 'fresh', 'get_task_status の写しも鮮度つき');
    assert.equal((await t.call(D, 'submit_task', { idempotency_key: 'SNAPSHOT.biz-a', business: 'biz-a', intent: 'status.query', params: {} })).data.error, 'reserved_idempotency_key');
  } finally { await t.close(); }
});

test('監査 1：config.snapshot の形の検査（sources は明示・依頼元の businesses の中だけ・progress の project ごとの business と上限）', () => {
  const config = { businesses: ['biz-a', 'biz-b'], sources: { s1: { channels: ['vps-intake'], businesses: ['biz-a'] } } };
  const bad = (sc) => assert.throws(() => validateSnapshotConfig(sc, config), { code: 'snapshot_config_invalid' });
  bad({ enabled: true });
  bad({ enabled: true, sources: ['s1'] });
  bad({ enabled: true, sources: { s1: ['biz-b'] } });
  bad({ enabled: true, sources: { nope: ['biz-a'] } });
  bad({ enabled: true, sources: { s1: ['biz-a'] }, progress: { vault_dir: 'rel', projects: [] } });
  bad({ enabled: true, sources: { s1: ['biz-a'] }, progress: { vault_dir: '/v', projects: [{ id: 'p1', label: 'x', businesses: 'biz-a', paths: ['a'] }] } });
  bad({ enabled: true, sources: { s1: ['biz-a'] }, progress: { vault_dir: '/v', fetch_minutes: 5, projects: [] } });
  bad({ enabled: true, sources: { s1: ['biz-a'] }, progress: { vault_dir: '/v', projects: Array.from({ length: 11 }, (_, i) => ({ id: `p${i}0`, label: 'x', businesses: ['biz-a'], paths: ['a'] })) } });
  bad({ enabled: true, sources: { s1: ['biz-a'] }, progress: { vault_dir: '/v', projects: [{ id: 'p1', label: 'x', businesses: ['biz-a'] }] } });
  validateSnapshotConfig({ enabled: true, sources: { s1: ['biz-a'] }, progress: { vault_dir: '/v', fetch_minutes: 60, projects: [{ id: 'p1', label: 'x', businesses: ['biz-b'], subject_prefixes: ['docs(p1'] }] } }, config);
});

test('監査 3：Mac の取り込みも予約の key（大文字小文字を問わない）を拒む', () => {
  for (const k of ['snapshot.biz-a', 'Snapshot.biz-a']) {
    const r = parseEnvelope(JSON.stringify({ v: 1, idempotency_key: k, business: 'biz-a', intent: 'status.query', params: {} }));
    assert.deepEqual(r, { ok: false, code: 'reserved_key' });
  }
  assert.equal(parseEnvelope(JSON.stringify({ v: 1, idempotency_key: 'snapshots-are-fine-0001', business: 'biz-a', intent: 'status.query', params: {} })).ok, true);
});

test('監査 4：取り消しで VPS の写しは missing になる・本文は大きな progress でも必ず上限の中', async () => {
  const t = await setup();
  try {
    await t.cycle();
    assert.equal((await t.call(D, 'get_status_snapshot', { business: 'biz-a' })).data.freshness, 'fresh');
    t.env.tick(10);
    const r = await pushSnapshots({ baseUrl: t.base(), key: KEY, now: () => t.env.tick(1), channel: CHANNEL, items: buildRetractions({ config: t.env.config, now: t.env.clock.t }) });
    assert.equal(r.ok, true);
    assert.equal((await t.call(D, 'get_status_snapshot', { business: 'biz-a' })).data.freshness, 'missing');
    // 大きな progress（偽の progress 関数）でも上限に収める
    const big = () => ({ source: 'x', projects: [{ id: 'p1', label: 'x', available: true, recent: Array.from({ length: 5 }, () => ({ at: 'x', subject: '長'.repeat(120), ref: 'abc' })) }], pad: 'x'.repeat(40_000) });
    t.env.config.snapshot = { ...SNAP, progress: { vault_dir: '/v', projects: [{ id: 'p1', label: 'x', businesses: ['biz-a'], paths: ['a'] }] } };
    const snaps = await buildSnapshots({ store: t.env.store, config: t.env.config, policy: t.env.policy, now: t.env.clock.t, progress: big });
    for (const s of snaps) assert.ok(Buffer.byteLength(s.body, 'utf8') <= 16 * 1024 - 512);
  } finally { await t.close(); }
});

test('監査 2：件名の頭に括弧があっても文字として絞る（ERE）・fetch の試みの印で 5 分ごとにやり直さない', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'snap-ere-'));
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', timeout: 15_000 });
  try {
    git('init', '-q');
    for (const [f, m] of [['a', 'docs(tabirate): 本物'], ['b', 'docstabirate: 偽物'], ['c', 'feat(duet)+x: 本物2']]) { writeFileSync(path.join(dir, f), f); git('add', '.'); git('commit', '-qm', m); }
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    const p = progressFromVault({ vaultDir: dir, projects: [{ id: 'a1', label: 'a', subject_prefixes: ['docs(tabirate', 'feat(duet)+x'] }], now: NOW });
    assert.deepEqual(p.projects[0].recent.map((x) => x.subject).sort(), ['docs(tabirate): 本物', 'feat(duet)+x: 本物2']);
    const calls = [];
    const run = (cmd, args) => { calls.push(args.slice(4)[0]); return { status: 1, stdout: '' }; };
    const mark = path.join(dir, 'attempt');
    progressFromVault({ vaultDir: path.join(dir, 'none'), projects: [], run, now: NOW, fetchMinutes: 60, attemptFile: mark });
    progressFromVault({ vaultDir: path.join(dir, 'none'), projects: [], run, now: NOW + 5 * 60_000, fetchMinutes: 60, attemptFile: mark });
    assert.equal(calls.filter((c) => c === 'fetch').length, 1, '失敗した fetch を 5 分後にやり直さない');
    progressFromVault({ vaultDir: path.join(dir, 'none'), projects: [], run, now: NOW + 61 * 60_000, fetchMinutes: 60, attemptFile: mark });
    assert.equal(calls.filter((c) => c === 'fetch').length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', timeout: 15_000 });
const rec = (git, dir, name, msg) => { writeFileSync(path.join(dir, name), msg); git('add', '.'); git(['com', 'mit'].join(''), '-qm', msg); };

test('進捗の件名の二重の守り（2026-12-04）：Trading Lab・LRP・口座・IP・MAC・mail・鍵の形・Secret の語・local のホスト名の件名は出さず withheld に件数だけ・普通の件名は通す', () => {
  const deny = ['Trading Lab の監視を直す', 'LRP-01 の再アーム', 'ai-trading-lab-runtime の更新', '口座の残高の表', '接続先 10.0.0.12 を変更', 'MAC 00:1a:2b:3c:4d:5e', 'user@example.com に送る', 'ghp_abcdefghijklmnop1234 を入れた', `hash ${'a'.repeat(40)}`, 'password を Keychain へ', 'API key の置き場所', 'host-a.local の確認', `祭礼運営：${'長'.repeat(130)} trading`];
  for (const s of deny) assert.equal(subjectWithheld(s), true, s);
  const pass = ['祭礼運営：第25回の受付画面', '旅レートカメラ：索引へ v8 の取り込み', 'E-NEXUS：Human 発注で decision-gate を追加', 'fix(duet): 写しの鮮度 e094be47', 'docs: 2026-12-04 の記録 v1.2.3'];
  for (const s of pass) assert.equal(subjectWithheld(s), false, s);
  const dir = mkdtempSync(path.join(tmpdir(), 'snap-deny-'));
  const git = gitIn(dir);
  try {
    git('init', '-q');
    rec(git, dir, 'f0.md', '祭礼運営：受付');
    rec(git, dir, 'f1.md', '祭礼運営：Trading Lab と同じ VM');
    rec(git, dir, 'f2.md', `祭礼運営：${'長'.repeat(130)} 10.1.2.3`);
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    const p = progressFromVault({ vaultDir: dir, projects: [{ id: 'sairei', label: '祭礼運営', subject_prefixes: ['祭礼運営'] }, { id: 'clean', label: 'c', paths: ['f0.md'] }], now: NOW });
    assert.deepEqual(p.projects[0].recent.map((x) => x.subject), ['祭礼運営：受付']);
    assert.equal(p.projects[0].withheld, 2);
    assert.equal(JSON.stringify(p).includes('Trading'), false);
    assert.equal(JSON.stringify(p).includes('10.1.2.3'), false);
    assert.equal('withheld' in p.projects[1], false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot の --dry-run yes は作るだけで Keychain・VPS に触らない・--progress-file は dry-run の時だけ・絶対 path だけ（2026-12-04）', async () => {
  const touched = [];
  const kc = (s) => { touched.push(s); return null; };
  const built = [];
  const impl = async (...a) => { built.push(a); return [{ source: 's', business: 'b', body: '{}' }]; };
  const r = await runSync({ argv: ['snapshot', '--store', '/x', '--dry-run', 'yes'], keychain: kc, buildSnapshotsImpl: impl });
  assert.deepEqual([r.code, r.exit, touched.length, r.snapshots.length], ['dry_run', 0, 0, 1]);
  assert.deepEqual(built[0][4], { progressFile: null });
  const r2 = await runSync({ argv: ['snapshot', '--store', '/x', '--dry-run', 'yes', '--progress-file', '/abs/p.json'], keychain: kc, buildSnapshotsImpl: impl });
  assert.equal(r2.code, 'dry_run'); assert.deepEqual(built[1][4], { progressFile: '/abs/p.json' });
  for (const argv of [
    ['snapshot', '--store', '/x', '--dry-run', 'no'],
    ['snapshot', '--store', '/x', '--progress-file', '/abs/p.json'],
    ['snapshot', '--store', '/x', '--dry-run', 'yes', '--progress-file', 'rel.json'],
    ['snapshot', '--store', '/x', '--dry-run', 'yes', '--retract', 'yes'],
    ['pull', '--inbox', '/i', '--dry-run', 'yes'],
  ]) assert.equal((await runSync({ argv, keychain: kc, buildSnapshotsImpl: impl })).code, 'usage', argv.join(' '));
  assert.equal(touched.length, 0);
  assert.equal(built.length, 2);
  // 本物の組み立て：store の config を変えず、案の progress で作る・fetch しない
  const t = await setup();
  const dir = mkdtempSync(path.join(tmpdir(), 'snap-dry-'));
  const git = gitIn(dir);
  try {
    git('init', '-q'); rec(git, dir, 'a.md', '祭礼運営：受付'); git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    const storeDir = path.join(t.env.root, 'store');
    const cfgPath = path.join(storeDir, 'config.json');
    const { snapshot: _s, ...noSnap } = t.env.config; // 本番の config は写しが無効（progress なし）の形
    writeFileSync(cfgPath, JSON.stringify({ ...noSnap, snapshot: { ...SNAP, enabled: false } }));
    const before = readFileSync(cfgPath, 'utf8');
    const pf = path.join(dir, 'progress.json');
    writeFileSync(pf, JSON.stringify({ vault_dir: dir, fetch_minutes: 60, projects: [{ id: 'sairei', label: '祭礼運営', businesses: ['biz-a'], subject_prefixes: ['祭礼運営'] }] }));
    const r3 = await runSync({ argv: ['snapshot', '--store', storeDir, '--dry-run', 'yes', '--progress-file', pf], keychain: kc });
    assert.equal(r3.code, 'dry_run', JSON.stringify(r3));
    const a = JSON.parse(r3.snapshots.find((s) => s.business === 'biz-a' && s.source === 'duet-commander').body);
    assert.equal(a.progress.projects[0].recent[0].subject, '祭礼運営：受付');
    assert.equal(readFileSync(cfgPath, 'utf8'), before);
    assert.equal(existsSync(path.join(dir, '.git', 'FETCH_HEAD')), false);
    assert.equal(existsSync(path.join(storeDir, 'snapshot-vault-fetch.attempt')), false);
    assert.equal(touched.length, 0);
  } finally { await t.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('監査 2026-12-04：件名の守りの漏れ（全角・幅の無い文字・カナ・IPv6・tailnet のホスト名・Anthropic の鍵の形）を塞いだ・時刻と版は通す', () => {
  const deny = ['ｔｒａｄｉｎｇ の更新', 'ＬＲＰ 更新', 'ＭＴ５ の設定', 'tr' + String.fromCharCode(0x200b) + 'ading', 'トレーディングの記録', 'FX 自動売買', 'metatrader の更新', 'mt-5 の再起動', 'fe80::1 へ', '2001:db8::1 の確認', 'mac-mini.lan の確認', 'node-a.tail1234.ts.net へ', 'sk-ant-api03-abcdEFGH1234-xyz を入れた'];
  for (const s of deny) assert.equal(subjectWithheld(s), true, s);
  for (const s of ['会議 12:34 に開始', '第 3 回 10:00〜12:00', 'v1.2.3 を出す', '祭礼運営：画面 X::Y の表示']) assert.equal(subjectWithheld(s), false, s);
});

test('監査 2026-12-04：dry-run は本番の config に fetch_minutes が在っても Vault を fetch しない', async () => {
  const t = await setup();
  const dir = mkdtempSync(path.join(tmpdir(), 'snap-nofetch-'));
  const git = gitIn(dir);
  try {
    git('init', '-q'); rec(git, dir, 'a.md', '祭礼運営：受付'); git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('remote', 'add', 'origin', path.join(dir, 'no-such-remote'));
    const storeDir = path.join(t.env.root, 'store');
    const { snapshot: _s, ...noSnap } = t.env.config;
    writeFileSync(path.join(storeDir, 'config.json'), JSON.stringify({ ...noSnap, snapshot: { ...SNAP, progress: { vault_dir: dir, fetch_minutes: 30, projects: [{ id: 'sairei', label: '祭礼運営', businesses: ['biz-a'], subject_prefixes: ['祭礼運営'] }] } } }));
    const r = await runSync({ argv: ['snapshot', '--store', storeDir, '--dry-run', 'yes'], keychain: () => { throw new Error('keychain'); } });
    assert.equal(r.code, 'dry_run', JSON.stringify(r));
    assert.equal(existsSync(path.join(dir, '.git', 'FETCH_HEAD')), false);
    assert.equal(existsSync(path.join(storeDir, 'snapshot-vault-fetch.attempt')), false);
  } finally { await t.close(); rmSync(dir, { recursive: true, force: true }); }
});
