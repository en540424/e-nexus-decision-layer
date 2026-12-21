/**
 * Hermes の無人の実行（2026-12-18・docs/hermes-work.md §13）：run --unattended・task-hub-cycle の hermes-auto 段。sudo・hermes・sandbox は模擬（sys）。通信・Keychain・課金なし。
 * 承認の記録は TTY の approve と同じ形（Duet のカードは via だけが違う＝実行側は via を見ない）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { approve } from '../scripts/lib/task-hub/approval.mjs';
import { ingestInbox } from '../scripts/lib/task-hub/intake.mjs';
import { validateConfig } from '../scripts/lib/task-hub/policy.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { CYCLE_LOCK_MAX_MS, HERMES_AUTO_TIMEOUT_MS, cycle, hermesAutoDue, quickCycle } from '../scripts/task-hub-cycle.mjs';
import { main, opInstalled, parse, productionLayout } from '../scripts/hermes-work.mjs';
import { HERMES_OP_PATH } from '../scripts/lib/hermes-op-build.mjs';
import { baseConfig, dropInbox, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';

const DAY = 86_400_000;
const cleanup = (env) => rmSync(env.root, { recursive: true, force: true });

/** bot から来た hermes.task を、clock の時刻で承認して inbox へ渡す。clock は呼ぶ側が決める（古い承認＝古い clock） */
async function deliverAt(env, atMs, title) {
  env.clock.t = atMs;
  const inbox = path.join(env.root, 'h-inbox');
  const outbox = path.join(env.root, 'h-outbox');
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  mkdirSync(outbox, { recursive: true, mode: 0o700 });
  dropInbox(env.inbox, `r-${Math.random().toString(36).slice(2)}.json`, seal(envelope({ intent: 'hermes.task', params: { title, body: `${title} を要約する` } }), { received_at: atMs }));
  const [r] = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
  const id = r.task_id;
  const t = env.store.readTask(id);
  approve(env.store, id, { confirm: t.content_digest.slice(0, 12), isTTY: true, now: env.clock.t });
  const config = { ...env.config, hermes_inbox: inbox, hermes_outbox: outbox };
  const ran = await runOnce({ store: env.store, policy: { ...env.policy, config }, handlers: env.handlers, now: env.tick(1000) });
  assert.equal(ran.ran[0].state, 'succeeded');
  return { id, inbox, outbox, config };
}
const writeConfig = (env, config, extra) => writeFileSync(path.join(env.store.dir, 'config.json'), JSON.stringify({ ...config, ...extra }), { mode: 0o600 });

function fakeSys(outbox) {
  const calls = { exec: 0, preflight: 0 };
  return {
    calls,
    preflight: async () => { calls.preflight += 1; return { ok: true }; },
    exec: async (task, ctx) => { calls.exec += 1; writeFileSync(ctx.outboxFile, JSON.stringify({ v: 1, task_id: task.task_id, status: 'done', summary: '要約しました' })); return { exit: 0, signal: null, timedOut: false }; },
    readUsage: () => ({ model: 'm', api_calls: 1, input_tokens: 1, output_tokens: 1 }),
    listOutbox: () => readdirSync(outbox),
    readOutbox: (n) => { try { return readFileSync(path.join(outbox, n)); } catch { return null; } },
    quarantineOutbox: (n) => { unlinkSync(path.join(outbox, n)); },
    killStragglers: () => {},
  };
}
/** main を無人で呼ぶ。最後の 1 行の JSON（code）と exit を返す */
async function unattended(env, outbox, { sudo = true } = {}) {
  const sys = fakeSys(outbox);
  const lines = [];
  const state = { sudo: 0, prompted: 0 };
  const exit = await main(['run', '--unattended', '--store', env.store.dir], {
    out: (s) => lines.push(s), err: (s) => lines.push(s), isTTY: false,
    makeSys: () => sys, sudoCheck: () => { state.sudo += 1; return sudo; }, sudoValidate: () => { state.prompted += 1; return true; }, ask: async () => { state.prompted += 1; return ''; },
  });
  const last = JSON.parse(lines[lines.length - 1]);
  return { exit, code: last.code, task_id: last.task_id, sys, state, lines };
}

test('引数：--unattended は run だけ・--retry／--paid-ok／--check-only と一緒に使えない・承認はしない', () => {
  assert.throws(() => parse(['run', '--unattended', '--retry', '--task', 't-20261218000000-0000abcd']), /--unattended は --retry/);
  assert.throws(() => parse(['run', '--unattended', '--retry']));
  assert.throws(() => parse(['run', '--unattended', '--paid-ok']), /--paid-ok/);
  assert.throws(() => parse(['run', '--unattended', '--check-only']), /--check-only|--paid-ok/);
  assert.throws(() => parse(['status', '--unattended']), /run だけ/);
  const a = parse(['run', '--unattended']);
  assert.deepEqual([a.unattended, a.approve, a.paidOk, a.retry], [true, false, false, false]);
  assert.equal(parse(['run']).unattended, false, '既存の引数は変わらない');
});

test('local config の hermes_unattended の検査：{ enabled: boolean } だけ・無い＝無効', () => {
  const ok = (extra) => validateConfig({ ...baseConfig(), ...extra });
  assert.doesNotThrow(() => ok({}));
  assert.doesNotThrow(() => ok({ hermes_unattended: { enabled: true } }));
  assert.doesNotThrow(() => ok({ hermes_unattended: { enabled: false } }));
  for (const bad of [true, 'yes', null, [], {}, { enabled: 'true' }, { enabled: 1 }, { enabled: true, extra: 1 }, { on: true }]) assert.throws(() => ok({ hermes_unattended: bad }), /hermes_unattended/, JSON.stringify(bad));
});

test('無効（config に無い・enabled: false）：何もしない・sudo も聞かない・課金なし（unattended_disabled）', async () => {
  const env = makeEnv();
  const { id, outbox, config } = await deliverAt(env, Date.now(), '週報');
  for (const extra of [{}, { hermes_unattended: { enabled: false } }]) {
    writeConfig(env, config, extra);
    const r = await unattended(env, outbox);
    assert.deepEqual([r.code, r.exit, r.sys.calls.exec, r.sys.calls.preflight, r.state.sudo], ['unattended_disabled', 0, 0, 0, 0]);
  }
  assert.equal(env.store.readHermesJob(id), null, '記録は waiting のまま');
  cleanup(env);
});

test('sudo -n が通らない：sudo_not_configured・課金も preflight もしない・記録は waiting のまま・password は聞かない', async () => {
  const env = makeEnv();
  const { id, outbox, config } = await deliverAt(env, Date.now(), '週報');
  writeConfig(env, config, { hermes_unattended: { enabled: true } });
  const r = await unattended(env, outbox, { sudo: false });
  assert.deepEqual([r.code, r.exit, r.sys.calls.exec, r.sys.calls.preflight, r.state.sudo, r.state.prompted], ['sudo_not_configured', 1, 0, 0, 1, 0]);
  assert.equal(env.store.readHermesJob(id), null);
  cleanup(env);
});

test('承認が 24 時間より古い：聞かずに飛ばす（approval_stale）・sudo は呼ばない・後ろの有効な 1 件は塞がない', async () => {
  const env = makeEnv();
  const old = await deliverAt(env, Date.now() - 25 * 3600_000, '古い');
  writeConfig(env, old.config, { hermes_unattended: { enabled: true } });
  const only = await unattended(env, old.outbox);
  assert.deepEqual([only.code, only.exit, only.sys.calls.exec, only.state.prompted], ['approval_stale', 0, 0, 0]);
  assert.equal(env.store.readHermesJob(old.id), null);
  // 有効な承認が後ろに 1 件：古い物は選ばず、新しい 1 件だけが走る
  const fresh = await deliverAt(env, Date.now(), '新しい');
  const r = await unattended(env, fresh.outbox);
  assert.deepEqual([r.code, r.task_id, r.sys.calls.exec], ['done', fresh.id, 1]);
  assert.equal(env.store.readHermesJob(old.id), null, '古い承認の物は実行されていない');
  assert.equal(env.store.readTask(old.id).state, 'succeeded');
  cleanup(env);
});

test('有効な承認（Duet のカードも TTY と同じ形）：1 回の呼び出しで 1 件だけ走り done を記録・次の呼び出しは nothing・承認はしない', async () => {
  const env = makeEnv();
  const a = await deliverAt(env, Date.now(), 'a');
  const b = await deliverAt(env, Date.now(), 'b');
  writeConfig(env, a.config, { hermes_unattended: { enabled: true } });
  const r1 = await unattended(env, a.outbox);
  assert.deepEqual([r1.code, r1.exit, r1.sys.calls.exec, r1.sys.calls.preflight], ['done', 0, 1, 1]);
  const [first, second] = [a.id, b.id].sort(); // 同じ秒の id は名前順（selectNext は名前順）
  assert.equal(r1.task_id, first, '名前順に 1 件');
  assert.equal(env.store.readHermesJob(first).state, 'done');
  assert.equal(env.store.readHermesJob(second), null, '2 件目は同じ呼び出しでは走らない');
  assert.equal(r1.state.prompted, 0, 'password も確認コードも聞かない');
  const r2 = await unattended(env, a.outbox);
  assert.deepEqual([r2.code, r2.task_id, r2.sys.calls.exec], ['done', second, 1]);
  const r3 = await unattended(env, a.outbox);
  assert.deepEqual([r3.code, r3.exit, r3.sys.calls.exec], ['nothing', 0, 0]);
  // 承認待ちの hermes.task は承認しない
  dropInbox(env.inbox, 'pending.json', seal(envelope({ intent: 'hermes.task', params: { title: 'c', body: 'c' } }), { received_at: env.clock.t }));
  await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
  const r4 = await unattended(env, a.outbox);
  assert.equal(r4.code, 'nothing');
  assert.equal(env.store.listTasks({ state: 'awaiting_approval' }).length, 1, '承認は増えない');
  cleanup(env);
});

test('5 分の回：hermes-auto は有効で実行待ちが在る時だけ・quick 回には無い・PAUSE の間は無い', () => {
  const store = mkdtempSync(path.join(tmpdir(), 'th-hauto-'));
  writeFileSync(path.join(store, 'config.json'), '{}');
  const seen = [];
  const run = (node, args, opts) => { seen.push({ script: path.basename(args[0]), args: args.slice(1), timeout: opts?.timeout }); return { status: 0, stdout: '{"code":"done"}\n', stderr: '' }; };
  const names = (r) => r.steps.map((s) => s.step);
  assert.ok(!names(cycle({ store, run, node: 'node', hermesDue: () => false })).includes('hermes-auto'), '無効・待ちなし');
  seen.length = 0;
  // 2026-12-21：回の中で待たずに background の hermes-auto（scripts/hermes-auto.mjs）を起こす。hermes-work.mjs は回の中では呼ばない
  const spawned = [];
  const spawnAuto = (s) => { spawned.push(s); return 'spawned'; };
  const r = cycle({ store, run, node: 'node', hermesDue: () => true, spawnAuto });
  assert.deepEqual(names(r).slice(0, 5), ['pull', 'intake', 'run', 'collect_hermes', 'hermes-auto'], 'run・collect の後・push の前');
  assert.deepEqual(spawned, [store]);
  assert.ok(!seen.some((x) => x.script === 'hermes-work.mjs'), '回は Hermes を待たない');
  assert.equal(r.steps.find((s) => s.step === 'hermes-auto').code, 'spawned');
  // 前の hermes-auto が問題で終わっていたら段の問題として残す（host-health が続けば知らせる）
  writeFileSync(path.join(store, 'hermes-auto-last.json'), JSON.stringify({ at: new Date().toISOString(), code: 'sudo_not_configured' }));
  const bad = cycle({ store, run, node: 'node', hermesDue: () => false, spawnAuto });
  assert.equal(bad.steps.find((s) => s.step === 'hermes-auto-last').code, 'sudo_not_configured');
  assert.equal(bad.exit, 1);
  rmSync(path.join(store, 'hermes-auto-last.json'));
  writeFileSync(path.join(store, 'PAUSE'), 'human');
  assert.ok(!names(cycle({ store, run, node: 'node', hermesDue: () => true, spawnAuto })).includes('hermes-auto'), 'PAUSE の間は走らせない');
  rmSync(path.join(store, 'PAUSE'));
  seen.length = 0;
  quickCycle({ store, run, node: 'node', hermesDue: () => true, spawnAuto });
  assert.ok(!seen.some((x) => x.script === 'hermes-work.mjs'), 'quick 回も回の中では走らせない（background の hermes-auto を起こすだけ）');
  rmSync(store, { recursive: true, force: true });
});

test('hermesAutoDue：config が有効で、渡し終えた実行待ちの hermes.task が在る時だけ true（読むだけ）', async () => {
  const env = makeEnv();
  assert.equal(hermesAutoDue(env.store.dir), false, 'config が無い');
  const { config } = await deliverAt(env, Date.now(), '週報');
  writeConfig(env, config, {});
  assert.equal(hermesAutoDue(env.store.dir), false, '無効');
  writeConfig(env, config, { hermes_unattended: { enabled: false } });
  assert.equal(hermesAutoDue(env.store.dir), false);
  writeConfig(env, config, { hermes_unattended: { enabled: true } });
  assert.equal(hermesAutoDue(env.store.dir), true);
  const env2 = makeEnv();
  writeConfig(env2, env2.config, { hermes_unattended: { enabled: true } });
  assert.equal(hermesAutoDue(env2.store.dir), false, '実行待ちが無い');
  cleanup(env);
  cleanup(env2);
});

test('無人の経路は sudo -v も -u hermes の無い sudo も呼ばない（入口は hermes-op の ping・preflight の hostCheck に sudo は無い）', () => {
  const sudoCalls = [];
  const check = (cmd, args) => { if (cmd === '/usr/bin/sudo') sudoCalls.push(args); };
  // 入口の確かめ：file が root 所有・親も root 所有で g/o が書けない・ping が ok。どれかが違えば false
  const st = (uid, mode, dir = false) => ({ uid, mode, isFile: () => !dir, isDirectory: () => dir });
  const good = (p) => (p === HERMES_OP_PATH ? st(0, 0o100755) : st(0, 0o40755, true));
  const pings = [];
  const run = (args) => { pings.push(args); return { code: 'ok' }; };
  assert.equal(opInstalled({ run, stat: good }), true);
  assert.deepEqual(pings, [['ping']]);
  assert.equal(opInstalled({ run: () => ({ code: 'op_unavailable' }), stat: good }), false, 'ping が通らない');
  assert.equal(opInstalled({ run, stat: (p) => (p === HERMES_OP_PATH ? st(501, 0o100755) : good(p)) }), false, '持ち主が root でない');
  assert.equal(opInstalled({ run, stat: (p) => (p === HERMES_OP_PATH ? st(0, 0o100775) : good(p)) }), false, 'group が書ける');
  assert.equal(opInstalled({ run, stat: (p) => (p === '/usr/local' ? st(501, 0o40755, true) : good(p)) }), false, '親の dir が root 所有でない');
  assert.equal(opInstalled({ run, stat: (p) => (p.endsWith('e-nexus-hermes') ? st(0, 0o40777, true) : good(p)) }), false, '親の dir に other が書ける');
  assert.equal(opInstalled({ run, stat: () => { throw new Error('ENOENT'); } }), false, '入っていない');
  // preflight の hostCheck（無人の layout）と asUser
  const L = productionLayout({ unattended: true });
  const sh = (cmd, args) => { check(cmd, args); return { status: 0, stdout: cmd === '/usr/sbin/sysctl' ? '1\n' : '0\n', stderr: '' }; };
  assert.equal(L.hostCheck(sh, (r) => r.status === 0), null);
  assert.equal(sudoCalls.length, 0, '無人の hostCheck は sudo を呼ばない');
  L.asUser(sh)(['/bin/cat', '/x']);
  for (const a of sudoCalls) {
    assert.ok(!a.includes('-v') && !a.includes('-k') && !a.includes('-S') && !a.includes('-A'), `-v 等は使わない: ${a.join(' ')}`);
    const i = a.indexOf('-u');
    assert.ok(i >= 0 && a[i + 1] === 'hermes', `-u hermes が必要: ${a.join(' ')}`);
    assert.equal(a[0], '-n', 'password を聞かない');
  }
  // 対話の layout の確かめは今までどおり（sudo -n -v）
  const inter = [];
  productionLayout().hostCheck((cmd, args) => { if (cmd === '/usr/bin/sudo') inter.push(args); return { status: 0, stdout: '1\n' }; }, (r) => r.status === 0);
  assert.deepEqual(inter, [['-n', '-v']]);
});

test('inbox の file が承認した内容と違う：inbox_mismatch・課金も preflight もしない（無人の実行）', async () => {
  const env = makeEnv();
  const { id, inbox, outbox, config } = await deliverAt(env, Date.now(), '週報');
  writeConfig(env, config, { hermes_unattended: { enabled: true } });
  const file = path.join(inbox, `${id}.json`);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  for (const bad of [{ body: '別の指示に差し替え' }, { title: 'x' }, { kind: 'ops_review' }, { approval_record: { ...doc.approval_record, digest: 'f'.repeat(64) } }]) {
    writeFileSync(file, JSON.stringify({ ...doc, ...bad }));
    const r = await unattended(env, outbox);
    assert.deepEqual([r.code, r.exit, r.sys.calls.preflight, r.sys.calls.exec], ['inbox_mismatch', 1, 0, 0], JSON.stringify(Object.keys(bad)));
  }
  unlinkSync(file);
  assert.equal((await unattended(env, outbox)).sys.calls.exec, 0, 'inbox の file が無ければ走らない');
  const audits = () => readFileSync(env.store.path('audit.jsonl'), 'utf8').split('\n').filter((l) => l.includes('hermes_inbox_mismatch') && l.includes(id)).length;
  assert.equal(audits(), 1, '違いは 1 回だけ audit に残す（毎回の回で増やさない）');
  writeFileSync(file, JSON.stringify(doc));
  assert.equal((await unattended(env, outbox)).code, 'done', '元の内容なら走る');
  cleanup(env);
});

test('inbox が違う job は選ばずに飛ばす：後ろの有効な 1 件は走る・何も走らなければ inbox_mismatch', async () => {
  const env = makeEnv();
  const bad = await deliverAt(env, Date.now(), 'bad');
  const good = await deliverAt(env, Date.now(), 'good');
  writeConfig(env, bad.config, { hermes_unattended: { enabled: true } });
  const file = path.join(bad.inbox, `${bad.id}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), body: '差し替え' }));
  const r = await unattended(env, bad.outbox);
  assert.deepEqual([r.code, r.task_id, r.sys.calls.exec], ['done', good.id, 1], '違う方の後ろの有効な 1 件が走る');
  assert.equal(env.store.readHermesJob(bad.id), null);
  const r2 = await unattended(env, bad.outbox);
  assert.deepEqual([r2.code, r2.exit, r2.sys.calls.exec], ['inbox_mismatch', 1, 0], '残りが違う物だけなら inbox_mismatch');
  await unattended(env, bad.outbox);
  const n = readFileSync(env.store.path('audit.jsonl'), 'utf8').split('\n').filter((l) => l.includes('hermes_inbox_mismatch') && l.includes(bad.id)).length;
  assert.equal(n, 1);
  cleanup(env);
});
