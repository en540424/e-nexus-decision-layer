// quick 回（2026-12-07・P1）：承認の要らない短い task だけを 1 分ごとに回す・5 分の回と重ならない
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { QUICK_MAX_TIMEOUT_MS, quickEligible, runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { submitLocal } from '../scripts/lib/task-hub/intake.mjs';
import { CYCLE_LAST_FILE, CYCLE_LOCK_DIR, CYCLE_LOCK_MAX_MS, QUICK_LAST_FILE, cycle, quickCycle, tryCycleLock } from '../scripts/task-hub-cycle.mjs';
import { parse, validate } from '../scripts/task-hub.mjs';
import { NOW, envelope, makeEnv } from './task-hub-helpers.mjs';

const h = { group: 'vault' };
const base = { state: 'queued', class: 'auto', timeout_ms: 30_000, intent: 'vault.search' };

test('quickEligible：承認の要らない短い queued の task だけ', () => {
  assert.equal(quickEligible(base, h), true);
  assert.equal(quickEligible({ ...base, class: 'human_required' }, h), false);
  assert.equal(quickEligible({ ...base, class: 'forbidden' }, h), false);
  assert.equal(quickEligible({ ...base, class: 'ai_check' }, h), false, 'AI の確認で candidate になっていない ai_check は承認が要る');
  assert.equal(quickEligible({ ...base, class: 'ai_check', decision: { gateway: { next: 'candidate' } } }, h), true);
  for (const i of ['file.search', 'file.read', 'dropbox.read', 'status.query']) assert.equal(quickEligible({ ...base, intent: i }, h), true, i);
  for (const i of ['note.record', 'draft.write', 'karte.create', 'karte.append', 'schedule.restore', 'schedule.backup', 'mail.digest.ingest', 'report.morning']) {
    assert.equal(quickEligible({ ...base, class: 'auto', intent: i, decision: { gateway: { next: 'candidate' } } }, h), false, `${i} は quick に含めない（読み取り専用の許可リスト）`);
  }
  assert.equal(quickEligible({ ...base, state: 'retry_wait' }, h), false, '再試行の途中は 5 分の回だけ');
  assert.equal(quickEligible({ ...base, state: 'awaiting_approval' }, h), false);
  assert.equal(quickEligible({ ...base, timeout_ms: QUICK_MAX_TIMEOUT_MS + 1 }, h), false);
  assert.equal(quickEligible({ ...base, timeout_ms: undefined }, h), false);
  assert.equal(quickEligible(base, undefined), false, 'handler の無い task は走らせない');
  assert.equal(quickEligible({ ...base, intent: 'hermes.task' }, h), false);
  assert.equal(quickEligible(base, { group: 'hermes' }), false);
});

test('runOnce の only：条件に合わない task は触らずに queued のまま残す', async () => {
  const env = makeEnv();
  const a = await submitLocal(envelope(), { store: env.store, policy: env.policy, now: NOW });
  const b = await submitLocal(envelope(), { store: env.store, policy: env.policy, now: NOW });
  const ida = a.task_id ?? a.task?.task_id;
  const idb = b.task_id ?? b.task?.task_id;
  assert.ok(ida && idb);
  const r = await runOnce({ store: env.store, policy: env.policy, handlers: env.handlers, now: () => NOW + 1000, only: (t) => t.task_id === ida });
  assert.deepEqual(r.ran.map((x) => x.task_id), [ida]);
  assert.equal(r.deferred, 0, '外した task を先送りとして数えない');
  assert.notEqual(env.store.readTask(ida).state, 'queued', '選んだ task は走った（試験の環境では handler の結果は問わない）');
  assert.equal(env.store.readTask(idb).state, 'queued');
});

test('task-hub.mjs：--quick は run だけ', () => {
  assert.equal(parse(['run', '--quick']).quick, true);
  assert.deepEqual(validate(parse(['run', '--quick', '--max', '3'])), []);
  assert.ok(validate(parse(['intake', '--quick', '--inbox', 'x'])).includes('--quick is only for run'));
});

function tmpStore() {
  const store = mkdtempSync(path.join(tmpdir(), 'th-quick-'));
  writeFileSync(path.join(store, 'config.json'), '{}');
  return store;
}
function fakeRun(calls, out = {}) {
  return (node, args) => {
    const script = path.basename(args[0]);
    calls.push([script, ...args.slice(1)]);
    const name = `${script}:${args[1]}`;
    return { status: out[name]?.status ?? 0, stdout: `${JSON.stringify({ code: out[name]?.code ?? 'ok' })}\n`, stderr: '' };
  };
}

test('tryCycleLock：生きている持ち主の間は取れない・死んだ持ち主と古い lock は取り直す・自分の lock だけを外す（監査 L-1：store の tryLockDir）', () => {
  const store = tmpStore();
  const r1 = tryCycleLock(store, { now: Date.now() });
  assert.equal(typeof r1, 'function');
  assert.equal(tryCycleLock(store, { now: Date.now() }), null, '自分（生きている pid）が持っている間は取れない');
  r1();
  assert.equal(existsSync(path.join(store, CYCLE_LOCK_DIR)), false);
  // 死んだ持ち主
  mkdirSync(path.join(store, CYCLE_LOCK_DIR));
  writeFileSync(path.join(store, CYCLE_LOCK_DIR, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead', started_at: Date.now() }));
  const r2 = tryCycleLock(store, { now: Date.now() });
  assert.equal(typeof r2, 'function');
  r2();
  // 生きていても CYCLE_LOCK_MAX_MS を越えた lock は古い
  mkdirSync(path.join(store, CYCLE_LOCK_DIR));
  writeFileSync(path.join(store, CYCLE_LOCK_DIR, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'old', started_at: Date.now() - CYCLE_LOCK_MAX_MS - 1000 }));
  const r3 = tryCycleLock(store, { now: Date.now() });
  assert.equal(typeof r3, 'function');
  // 古いと決めた直後に別の回が取り直した＝二重にしない（null）
  r3();
  mkdirSync(path.join(store, CYCLE_LOCK_DIR));
  writeFileSync(path.join(store, CYCLE_LOCK_DIR, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead2', started_at: Date.now() }));
  let other;
  const r4 = tryCycleLock(store, { now: Date.now(), hooks: { trashed: () => { other = tryCycleLock(store, { now: Date.now() }); } } });
  assert.equal([r4, other].filter((x) => typeof x === 'function').length <= 1, true, '2 つの回が同時に持たない');
});

test('quickCycle：pull → intake → run --quick → push だけ。結果は cycle-quick-last.json（5 分の回の記録は変えない）', () => {
  const store = tmpStore();
  const calls = [];
  const r = quickCycle({ store, run: fakeRun(calls), node: 'node' });
  assert.equal(r.code, 'ok');
  assert.deepEqual(calls.map((c) => `${c[0]}:${c[1]}`), ['task-intake-sync.mjs:pull', 'task-hub.mjs:intake', 'task-hub.mjs:run', 'task-intake-sync.mjs:push']);
  const run = calls.find((c) => c[1] === 'run');
  assert.ok(run.includes('--quick'));
  assert.equal(run[run.indexOf('--max') + 1], '3');
  assert.ok(existsSync(path.join(store, QUICK_LAST_FILE)));
  assert.equal(existsSync(path.join(store, CYCLE_LAST_FILE)), false);
  assert.equal(existsSync(path.join(store, CYCLE_LOCK_DIR)), false, '終われば lock を外す');
});

test('quickCycle：別の回の最中は busy で何もしない・PAUSE と config 無しでも何もしない・VPS 未設定なら pull だけ', () => {
  const store = tmpStore();
  const calls = [];
  assert.equal(quickCycle({ store, run: fakeRun(calls), lock: () => null }).code, 'busy');
  assert.equal(calls.length, 0);
  writeFileSync(path.join(store, 'PAUSE'), 'human');
  assert.equal(quickCycle({ store, run: fakeRun(calls) }).code, 'paused');
  assert.equal(calls.length, 0);
  const empty = mkdtempSync(path.join(tmpdir(), 'th-quick-'));
  assert.equal(quickCycle({ store: empty, run: fakeRun(calls) }).code, 'not_configured');
  const s2 = tmpStore();
  const r = quickCycle({ store: s2, run: fakeRun(calls, { 'task-intake-sync.mjs:pull': { code: 'not_configured' } }) });
  assert.equal(r.code, 'not_configured');
  assert.equal(r.steps.length, 1);
});

test('quickCycle：段の失敗は problem（exit 1）として cycle-quick-last.json に残す', () => {
  const store = tmpStore();
  const r = quickCycle({ store, run: fakeRun([], { 'task-hub.mjs:run': { status: 1, code: 'x' } }) });
  assert.equal(r.exit, 1);
  const last = JSON.parse(readFileSync(path.join(store, QUICK_LAST_FILE), 'utf8'));
  assert.deepEqual(last.failed, ['run']);
});

test('5 分の回：quick 回の lock が外れるまで待ち、待っても取れなければ problem（cycle_lock）', () => {
  const store = tmpStore();
  const calls = [];
  let tries = 0;
  const clock = { t: 0 };
  const lockLater = () => (++tries < 3 ? null : () => {});
  const r = cycle({ store, run: fakeRun(calls), node: 'node', lock: lockLater, clock: () => clock.t, sleep: (ms) => { clock.t += ms; }, waitMs: 90_000 });
  assert.equal(r.code, 'ok');
  assert.equal(tries, 3);
  assert.ok(calls.some((c) => c[1] === 'pull'));

  const calls2 = [];
  const clock2 = { t: 0 };
  const r2 = cycle({ store, run: fakeRun(calls2), node: 'node', lock: () => null, clock: () => clock2.t, sleep: (ms) => { clock2.t += ms; }, waitMs: 10_000 });
  assert.equal(r2.code, 'problem');
  assert.deepEqual(r2.steps.map((s) => s.step), ['cycle_lock']);
  assert.equal(calls2.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(store, CYCLE_LAST_FILE), 'utf8')).failed, ['cycle_lock']);
});

test('5 分の回：本物の lock で quick 回と重ならない（回の間は lock がある・終われば外れる）', () => {
  const store = tmpStore();
  let seen = false;
  const run = (node, args) => { if (args[1] === 'pull') seen = existsSync(path.join(store, CYCLE_LOCK_DIR)); return { status: 0, stdout: '{"code":"ok"}\n', stderr: '' }; };
  cycle({ store, run, node: 'node' });
  assert.equal(seen, true);
  assert.equal(existsSync(path.join(store, CYCLE_LOCK_DIR)), false);
  mkdirSync(path.join(store, 'x'), { recursive: true });
});
