// Vault の書き込みの担当の台帳（2026-12-23・2026-12-18 Human 決定）と、Vault 直下の決まりのファイルを読む許可。
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { ingestRecord } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { buildSnapshots } from '../scripts/lib/task-hub/snapshot.mjs';
import { WRITER_STALE_MS, overlap, writerEvent, writersView } from '../scripts/lib/task-hub/writer-ledger.mjs';
import { ROOT_FILES, areasFor, cleanLine, pathAllowed, validateVaultConfig } from '../scripts/lib/vault/reader.mjs';
import { NOW, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';

function setup() {
  const env = makeEnv();
  const submit = async (params, over = {}, from = {}) => ingestRecord(seal(envelope({ intent: 'note.record', params, ...over }), { received_at: env.clock.t, ...from }), { store: env.store, policy: env.policy, keyFor, now: env.clock.t });
  const run = () => runOnce({ store: env.store, policy: env.policy, handlers: env.handlers, config: env.config, now: () => env.clock.t, maxTasks: 50 });
  const w = (o) => ({ kind: 'writer', text: '作業', ...o });
  const read = (over = {}) => env.handlers['task.status'].run({ task: { source: 'bot-front', business: 'biz-a', task_id: 'x', params: { view: 'writers' }, ...over }, store: env.store, now: env.clock.t }).result;
  return { env, submit, run, w, read, state: (r) => env.store.readTask(r.task_id ?? r.task?.task_id), done: () => rmSync(env.root, { recursive: true, force: true }) };
}

test('台帳：担当する → ほかの PC から見える（処理待ちでも）→ 進み具合 → 外す。古い担当に印・範囲の重なり', async () => {
  const { env, submit, run, w, read, state, done } = setup();
  try {
    const a = await submit(w({ action: 'start', work: 'ma-29-log', pc: 'laptop', scope: ['02_Development-Logs/2026-12/'], text: '開発ログを書く' }));
    let v = read();
    assert.deepEqual([v.total, v.active[0].pc_label, v.active[0].pending, v.active[0].stale], [1, 'ノートPC', true, false], '走る前から見える');
    await run(); assert.equal(state(a).state, 'succeeded'); assert.equal(read().active[0].pending, undefined);
    env.tick(60_000);
    const b = await submit(w({ action: 'start', work: 'claude-md', pc: 'work-pc', scope: ['CLAUDE.md', '02_development-logs\\2026-12\\x.md'] }));
    await run();
    assert.deepEqual(state(b).result.overlaps_with, ['ノートPC：ma-29-log'], '重なりを結果で返す（大文字小文字・\\ を畳む）');
    env.tick(WRITER_STALE_MS); // ノートPC は古い・会社PC はちょうど 6 時間
    await submit(w({ action: 'progress', work: 'claude-md', pc: 'work-pc', text: '半分まで' })); await run();
    v = read();
    const by = Object.fromEntries(v.active.map((x) => [x.pc, x]));
    assert.deepEqual([by.laptop.stale, by['work-pc'].stale, by['work-pc'].progress, by['work-pc'].scope.length], [true, false, '半分まで', 2]);
    assert.match(by.laptop.label, /古い/);
    await submit(w({ action: 'release', work: 'claude-md', pc: 'work-pc', text: '終わり' })); await run();
    v = read(); assert.deepEqual([v.total, v.recently_released[0].work], [1, 'claude-md']);
    // メモ・朝のまとめに混ざらない
    assert.equal(env.store.readRecords('biz-a', 'notes').size, 0);
    // 他の依頼元・他の business からは見えない
    assert.equal(read({ source: 'bot-research' }).total, 0); assert.equal(read({ business: 'biz-b' }).total, 0);
  } finally { done(); }
});

test('台帳：書き違い（無い担当を外す・範囲なしの開始・担当の項目をメモに）は理由つきで断り、queue は止めない', async () => {
  const { env, submit, run, w, state, read, done } = setup();
  try {
    const bad = [w({ action: 'release', work: 'nai-sagyo', pc: 'laptop' }), w({ action: 'start', work: 'abc', pc: 'laptop' }), w({ work: 'abc', pc: 'laptop' }), { text: 'メモ', pc: 'laptop' }];
    const ts = []; for (const p of bad) ts.push(await submit(p));
    await run();
    assert.deepEqual(ts.map((t) => state(t).error?.code), ['params_writer_not_active', 'params_writer_scope', 'params_writer_fields', 'params_writer_only']);
    assert.equal(env.store.isPaused(), false); assert.equal(read().total, 0, '断った記録は台帳に入らない');
  } finally { done(); }
});

test('台帳：前の書き方（vault-writer-…-start／release の note.record）も同じ台帳に出る', () => {
  const t = (key, at, o = {}) => ({ intent: 'note.record', idempotency_key: key, state: 'succeeded', created_at: new Date(at).toISOString(), params: { text: '範囲：台帳' }, ...o });
  const l = [t('vault-writer-20261219-ledger-start', NOW), t('vault-writer-ma29-storage-20261217-start', NOW), t('vault-writer-ma29-storage-20261217-release', NOW + 1), t('vault-writer-ma29-storage-20261217-release2', NOW + 2), t('memo-000001', NOW), t('vault-writer-x-start', NOW, { state: 'rejected' })];
  const v = writersView(l, NOW + 10);
  assert.deepEqual([v.total, v.active[0].work, v.active[0].pc_label], [1, '20261219-ledger', '不明（前の書き方の記録）']);
  assert.deepEqual(v.recently_released.map((x) => x.work), ['ma29-storage-20261217']);
  assert.equal(writerEvent(t('x', NOW, { intent: 'task.status' })), null);
});

test('台帳：同じ回に届いた「外す → 始め直す」は担当中のまま・後で断られる記録は最初から出さない・断られた事が分かる（検品 M2・M3）', () => {
  const t = (action, at, o = {}, p = {}) => ({ intent: 'note.record', idempotency_key: 'x', state: 'succeeded', created_at: new Date(at).toISOString(), params: { kind: 'writer', text: 'x', action, work: 'rules', pc: 'laptop', scope: ['CLAUDE.md'], ...p }, ...o });
  const n = (l) => writersView(l, NOW + 10).total;
  assert.equal(n([t('start', NOW - 5), t('release', NOW), t('start', NOW)]), 1);
  assert.equal(n([t('start', NOW), t('release', NOW)]), 0); assert.equal(n([t('release', NOW), t('start', NOW)]), 0);
  assert.equal(n([t('start', NOW), t('release', NOW), t('start', NOW)]), 1);
  assert.equal(n([t('start', NOW - 5), t('release', NOW)]), 0);
  assert.equal(n([t('release', NOW, { state: 'queued' }), t('start', NOW, { state: 'queued' })]), 1, '順番が分からない間は担当中に倒す');
  assert.equal(n([t('start', NOW, { state: 'queued' }, { scope: undefined })]), 0);
  assert.deepEqual(writersView([t('start', NOW, { state: 'failed', error: { code: 'params_writer_scope' } })], NOW).not_recorded, [{ pc: 'laptop', work: 'rules', action: 'start', code: 'params_writer_scope' }]);
  for (const s of ['Vault 全体', '**', './CLAUDE.md', '/CLAUDE.md', 'EN-Knowledge-Vault/CLAUDE.md', 'EN-Knowledge-Vault', '**/*.md', 'CLAUDE.md（§3）', './', 'CLAUDE*', 'C:\\Users\\x\\EN-Knowledge-Vault\\CLAUDE.md', '~/Obsidian/EN-Knowledge-Vault/CLAUDE.md', 'CLAUDE.md §3', 'CLAUDE.md#git', 'CLAUDE.md:120-140', 'README.md, CLAUDE.md', 'CLAUDE.md の Git 運用']) assert.ok(overlap([s], ['CLAUDE.md']), s);
  for (const s of ['README.md', '02_Development-Logs/', 'CLAUDE.md.bak', '02_*']) assert.ok(!overlap([s], ['CLAUDE.md']), s);
  const big = Array.from({ length: 12 }, (_, i) => t('start', NOW, {}, { work: `w-${i}`, scope: Array(20).fill('あ'.repeat(160)), text: 'い'.repeat(500) }));
  assert.ok(Buffer.byteLength(JSON.stringify(writersView(big, NOW))) <= 9000);
});

test('台帳：状態の写しにも入る（1 回の呼び出しで読める）', async () => {
  const { env, submit, run, w, done } = setup();
  try {
    await submit(w({ action: 'start', work: 'ledger', pc: 'mac-mini', scope: ['CLAUDE.md'] })); await run();
    const config = { ...env.config, snapshot: { enabled: true, sources: { 'bot-front': ['biz-a'] } } };
    const [s] = await buildSnapshots({ store: env.store, config, policy: env.policy, now: env.clock.t, channel: 'chan-front' });
    assert.equal(JSON.parse(s.body).writers.active[0].pc_label, 'Mac mini');
    for (let i = 0; i < 6; i += 1) await submit(w({ action: 'start', work: `big-${i}`, pc: 'laptop', scope: Array.from({ length: 20 }, (_, j) => `${i}${j}${'あ'.repeat(100)}`), text: 'い'.repeat(300) }));
    const [b] = await buildSnapshots({ store: env.store, config, policy: env.policy, now: env.clock.t, channel: 'chan-front' });
    assert.ok(Buffer.byteLength(b.body) <= 15_872); const j = JSON.parse(b.body); assert.deepEqual([Boolean(j.tasks), j.writers.total, j.writers.active.length], [true, 7, 5], '担当も依頼も残る（検品 M4）');
  } finally { done(); }
});

test('Vault 直下：決まりの 3 つだけ・許した業務だけ。整理の記録や道具の file は config に書いても読めない', () => {
  const v = { dir: '/v', areas: { projects: { prefix: '01_Projects/', label: 'p', businesses: ['a', 'b'] } }, root_files: { files: [...ROOT_FILES], businesses: ['a'] } };
  validateVaultConfig(v, ['a', 'b']);
  for (const f of ROOT_FILES) { assert.ok(pathAllowed(f, areasFor(v, 'a'))); assert.ok(!pathAllowed(f, areasFor(v, 'b'))); assert.ok(!pathAllowed(`${f}/x.md`, areasFor(v, 'a'))); }
  for (const f of ['2026-01-01_整理の記録.md', '.vault-authority.json', 'CLAUDE.md.txt', '00 Inbox/CLAUDE.md', '05_Business/経営方針/x.md']) assert.ok(!pathAllowed(f, areasFor(v, 'a')), f);
  assert.throws(() => validateVaultConfig({ ...v, root_files: { files: ['2026-01-01_整理の記録.md'], businesses: ['a'] } }, ['a']));
  assert.throws(() => validateVaultConfig({ ...v, areas: { root: v.areas.projects } }, ['a', 'b']));
  assert.equal(cleanLine('C:/Users/someone/repo と C:\\Users\\someone\\x'), 'C:/Users/[伏せ字:user]/repo と C:\\Users\\[伏せ字:user]\\x');
});
