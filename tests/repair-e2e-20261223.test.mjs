/**
 * 直しの 3 層を通す試験（2026-12-23・docs/repair.md §3〜§6）。偽物は端だけ：
 *   本物 … 受け口（startIntake・承認の封と Ed25519）→ 運び（task-intake-sync）→ Task Hub（取り込み・runner・fix の handler）
 *          → 実行役（fixer-op を別 process で）→ deploy/vps-fix の gate と fix
 *   偽物 … ssh（実行役の本物の引数を受けて gate を動かす）・sudo・docker・systemd・curl・ip。通信は loopback だけ。
 * Linux の実物（sshd・sudoers・transient unit）と claude.ai の確認カードは、ここでは確かめていない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startIntake } from '../deploy/vps-task-intake/intake.mjs';
import { createFixClient, defaultSpawner } from '../scripts/lib/task-hub/fix-client.mjs';
import { createFixHandlers } from '../scripts/lib/task-hub/fix-handlers.mjs';
import { HANDLERS } from '../scripts/lib/task-hub/handlers.mjs';
import { ingestInbox } from '../scripts/lib/task-hub/intake.mjs';
import { createPolicy, loadCatalog, validateConfig } from '../scripts/lib/task-hub/policy.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { openStore } from '../scripts/lib/task-hub/store.mjs';
import { KEYCHAIN_URL, runSync } from '../scripts/task-intake-sync.mjs';
import { HARNESS, makeEnv, until } from './fixer-helpers.mjs';
import { gateway } from './task-hub-helpers.mjs';
import { PY, SRC, world } from './vps-fix-harness.mjs';

const SOURCE = 'duet-commander';
const CHANNEL = 'vps-intake';
const BOT = `etk_${'2'.repeat(64)}`;
const WAIT = { tries: 3, nap: 0, settle: 0, run: 15, lock: 5, grace: 0, recheck: 0, stop_window: 3, retry_gap: 0 };

/** 実行役の ssh の引数をそのまま受け、最後の命令を SSH_ORIGINAL_COMMAND にして gate を動かす */
function fakeSsh(vps) {
  const gate = readFileSync(path.join(SRC, 'gate'), 'utf8');
  assert.equal(gate.split('exec /usr/bin/sudo -n').length, 2);
  const put = (name, text) => { writeFileSync(vps.p(name), text); chmodSync(vps.p(name), 0o755); };
  put('gate', gate.replace('exec /usr/bin/sudo -n', `exec ${vps.p('sudo')} -n`));
  put('sudo', `#!/bin/bash\n[ "$1" = -n ] && [ "$2" = /usr/local/libexec/e-nexus-fix/fix ] || exit 99\nshift 2\nexec ${PY} -I '${vps.p('fix')}' "$@"\n`);
  writeFileSync(vps.p('ssh.log'), '');
  put('ssh.mjs', `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const command = args.at(-1);
if (args.at(-2) !== 'vps.example.invalid' || args.at(-3) !== '--' || args[args.indexOf('-l') + 1] !== 'e-nexus-fix') process.exit(255);
appendFileSync(${JSON.stringify(vps.p('ssh.log'))}, command + '\\n');
const r = spawnSync(${JSON.stringify(vps.p('gate'))}, [], { env: { SSH_ORIGINAL_COMMAND: command }, stdio: ['ignore', 'inherit', 'inherit'] });
process.exit(r.status ?? 255);
`);
  return vps.p('ssh.mjs');
}

/** VPS（作り物の docker）・実行役・受け口・Task Hub を 1 組立てる */
async function stack(t, { state = { bound: false }, conf = {}, fixer: fixerCfg = {} } = {}) {
  const vps = world(state, conf);
  t.after(vps.close);
  const fixer = makeEnv(t, { phone: false });
  fixer.json('policy.json', { v: 1, sources: [SOURCE], channels: [CHANNEL], businesses: ['biz-a'] });
  const cfg = { ...JSON.parse(readFileSync(fixer.cfgPath, 'utf8')), sshPath: fakeSsh(vps), waitMs: 30_000, pollMs: 100, pollMaxMs: 8_000, ...fixerCfg };
  writeFileSync(fixer.cfgPath, JSON.stringify(cfg));

  const dir = mkdtempSync(path.join(tmpdir(), 'repair-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const intake = await startIntake({ channelKey: key, channel: CHANNEL, sources: { [SOURCE]: { key_sha256: createHash('sha256').update(BOT).digest('hex') } }, stateDir: path.join(dir, 'intake'), port: 0, log: () => {}, signingKey: fixer.keys.privateKey });
  t.after(() => new Promise((res) => { intake.server.closeAllConnections?.(); intake.server.close(res); }));
  const url = `http://127.0.0.1:${intake.port}`;

  const config = validateConfig({ sources: { [SOURCE]: { channels: [CHANNEL], businesses: ['biz-a'] } }, businesses: ['biz-a'], card_approval: { enabled: true, sources: [SOURCE] } });
  const store = openStore(path.join(dir, 'store'));
  const policy = createPolicy({ catalog: loadCatalog(), config, gateway });
  // sudo -u の代わり：同じ JSON を実行役の本物の入口へ
  const spawner = (o) => defaultSpawner({ ...o, cmd: process.execPath, args: [HARNESS, fixer.cfgPath] });
  const handlers = { ...HANDLERS, ...createFixHandlers({ client: createFixClient({ spawner, exists: () => true }), makePolicy: (c) => createPolicy({ config: c, gateway }) }) };
  const inbox = path.join(dir, 'inbox');
  mkdirSync(inbox);
  const keychain = (name) => (name === KEYCHAIN_URL ? url : key.toString('hex'));
  const sync = async (argv) => { const r = await runSync({ argv: [...argv, '--channel', CHANNEL], keychain }); assert.equal(r.exit, 0, JSON.stringify(r)); return r; };

  /** Mac の 1 回分：取りに行く → 取り込む → 走らせる → 結果を返す */
  const cycle = async () => {
    await sync(['pull', '--inbox', inbox]);
    const taken = await ingestInbox(inbox, { keyFor: () => key, store, policy });
    const ran = await runOnce({ store, policy, handlers, config });
    await sync(['push', '--outbox', store.path('outbox'), '--sent', store.path('outbox-sent')]);
    return { taken, ran };
  };
  const call = async (name, args) => {
    const res = await fetch(`${url}/mcp`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json', authorization: `Bearer ${BOT}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  /** 依頼元が見える物：受け口の状態と、板の中身（result・approval・code・hint） */
  const get = async (ref) => { const r = await call('get_task_status', { task_ref: ref }); return { ...r.result, state: r.state }; };
  let seq = 0;
  const submit = async (intent, params) => {
    const ref = `e2e-${intent.replace('.', '-')}-${String(++seq).padStart(4, '0')}`;
    const r = await call('submit_task', { idempotency_key: ref, business: 'biz-a', intent, params });
    assert.equal(r.accepted, true, JSON.stringify(r));
    await cycle();
    return get(ref);
  };
  const prepare = async (action = 'n8n.restart') => {
    const made = await submit('fix.prepare', { action });
    assert.equal(made.state, 'succeeded', JSON.stringify(made));
    assert.equal(made.result.created, true, JSON.stringify(made.result));
    const ref = made.result.task_ref;
    const waiting = await get(ref);
    assert.equal(waiting.state, 'awaiting_approval', JSON.stringify(waiting));
    return { ref, approval: waiting.approval };
  };
  const press = async (card, tool = 'approve_task') => {
    const r = await call(tool, { task_ref: card.ref, confirm_code: card.approval.confirm_code, card: card.approval.card });
    assert.equal(r.accepted, true, JSON.stringify(r));
    await cycle();
    return get(card.ref);
  };
  const task = (ref) => store.findByKey(SOURCE, ref);
  const ssh = () => readFileSync(vps.p('ssh.log'), 'utf8').split('\n').filter(Boolean);
  const changing = () => ssh().filter((c) => c.startsWith('run '));
  return { vps, fixer, store, inbox, cycle, call, submit, prepare, press, task, ssh, changing };
}
const text = (v) => JSON.stringify(v);

test('2026-12-23 の事故：動いているのに口が開かない → 調べる → カード → 承認 → 直る → last が同じ ID を言う', async (t) => {
  const s = await stack(t);
  const check = await s.submit('fix.check', { what: 'vps' });
  assert.equal(check.state, 'succeeded', text(check));
  assert.match(check.result.say.join('\n'), /つなぎ口が開いていません/);
  assert.deepEqual(s.vps.docker(), []);

  const card = await s.prepare();
  const rows = card.approval.card.split('\n');
  assert.equal(rows[0], '【直し】本番を変える');
  assert.ok(rows[1].includes('n8n を、起動し直す'), rows[1]);
  assert.match(card.approval.card, /外からつながる口が開いていない/);

  const done = await s.press(card);
  assert.equal(done.state, 'succeeded', text(done));
  assert.equal(done.result.done, true, text(done.result));
  assert.equal(s.vps.fix('status').verdict, 'healthy');
  assert.deepEqual(s.vps.docker().map((l) => l.split(' ')[1]), ['stop', 'start']);
  const id = card.ref.slice(4, 12);
  assert.ok(done.result.say[0].includes(id), text(done.result.say));
  const last = await s.submit('fix.check', { what: 'last' });
  assert.ok(last.result.say[0].includes(`ID ${id}`) && last.result.say[0].endsWith('終わりました'), text(last.result.say));
});

test('承認が無ければ、何回まわしても VPS の側では何も動かない', async (t) => {
  const s = await stack(t);
  const card = await s.prepare();
  const before = s.ssh().length;
  for (let i = 0; i < 4; i += 1) await s.cycle();
  assert.equal(s.ssh().length, before);
  assert.deepEqual(s.changing(), []);
  assert.deepEqual(s.vps.docker(), []);
  assert.equal(s.task(card.ref).state, 'awaiting_approval');
  assert.equal(s.fixer.usedCount(), 0);
});

test('selftest：承認の道が最後まで通り、VPS には一切触らない', async (t) => {
  const s = await stack(t);
  const done = await s.press(await s.prepare('selftest'));
  assert.equal(done.state, 'succeeded', text(done));
  assert.match(done.result.say[0], /試験は通りました/);
  assert.ok(s.fixer.usedCount() > 0);
  assert.deepEqual(s.ssh(), []);
});

test('同じ承認の出し直し：受け口・Task Hub・実行役のどこでも 2 回目は動かない', async (t) => {
  const s = await stack(t);
  const card = await s.prepare();
  assert.equal((await s.press(card)).state, 'succeeded');
  const count = s.vps.docker().length;

  const again = await s.call('approve_task', { task_ref: card.ref, confirm_code: card.approval.confirm_code, card: card.approval.card });
  assert.equal(again.error, 'not_awaiting_approval');

  const done = path.join(s.inbox, 'done');
  const sealed = readdirSync(done).find((f) => JSON.parse(readFileSync(path.join(done, f), 'utf8')).kind === 'approval');
  copyFileSync(path.join(done, sealed), path.join(s.inbox, sealed));
  const { taken } = await s.cycle();
  assert.deepEqual(taken.map((x) => x.code), ['replay']);

  const task = s.task(card.ref);
  s.vps.state({ bound: false });
  const direct = await s.fixer.send({ op: 'run', task: { source: task.source, business: task.business, intent: task.intent, params: task.params }, proof: task.approval.proof }, { sshPath: s.vps.p('ssh.mjs') });
  assert.equal(direct.ok, false, text(direct));
  assert.equal(direct.code, 'approval_used', text(direct));
  assert.equal(s.vps.docker().length, count);
  assert.equal(s.changing().length, 1);
});

test('カードを作った後に自然に直った：already_ok・起こし直さない・承認は使わない', async (t) => {
  const s = await stack(t);
  const card = await s.prepare();
  s.vps.state({ bound: true });
  const done = await s.press(card);
  assert.equal(done.state, 'failed', text(done));
  assert.equal(done.code, 'already_ok', text(done));
  assert.match(done.hint, /実行されませんでした/);
  assert.match(done.hint, /正常に動いているので、何もしません/);
  assert.deepEqual(s.vps.docker(), []);
  assert.deepEqual(s.changing(), []);
  assert.equal(s.fixer.usedCount(), 0);
});

test('tailnet の住所がサーバーに無い：plan の時はカードを作らず、押すまでの間に消えた時は何も変えない', async (t) => {
  const s = await stack(t, { state: { bound: false, noAddr: true } });
  const refused = await s.submit('fix.prepare', { action: 'n8n.restart' });
  assert.equal(refused.state, 'succeeded', text(refused));
  assert.deepEqual([refused.result.created, refused.result.code], [false, 'bind_address_missing']);
  assert.match(refused.result.say.join(''), /[ぁ-ん]/);
  assert.deepEqual(s.vps.docker(), []);

  s.vps.state({ noAddr: false });
  const card = await s.prepare();
  s.vps.state({ noAddr: true });
  const done = await s.press(card);
  assert.equal(done.state, 'failed', text(done));
  assert.equal(done.code, 'bind_address_missing', text(done));
  assert.ok(done.hint.includes(refused.result.say[0].slice(0, 20)), `理由の文が依頼元に届く: ${done.hint}`);
  assert.deepEqual(s.vps.docker(), []);
  assert.equal(s.fixer.usedCount(), 0);
});

test('start_failed：n8n が止まったままであることが依頼元に届く', async (t) => {
  const s = await stack(t);
  const card = await s.prepare();
  s.vps.state({ startFail: true });
  const done = await s.press(card);
  assert.equal(done.state, 'failed', text(done));
  assert.equal(done.code, 'start_failed', text(done));
  assert.match(done.hint, /は失敗しました/);
  assert.doesNotMatch(done.hint, /実行されませんでした/);
  assert.match(done.hint, /止まったまま/);
  const last = await s.submit('fix.check', { what: 'last' });
  assert.match(last.result.say.join('\n'), /失敗しました[\s\S]*止まったまま/);
});

test('待ち時間より長い仕事：running と答え（完了と言わない）、後の last が終わりを言う', async (t) => {
  const s = await stack(t, { state: { bound: false, delay: 6 }, conf: { wait: { ...WAIT, run: 1 } }, fixer: { pollMaxMs: 500 } });
  const card = await s.prepare();
  // 本物の transient unit は systemd-run が返った時から active（作り物にもそう答えさせる）
  s.vps.state({ unitActive: true });
  const running = await s.press(card);
  assert.equal(running.state, 'succeeded', text(running));
  assert.deepEqual([running.result.done, running.result.state], [false, 'running'], text(running.result));
  assert.match(running.result.next, /NOT finished/);
  await until(() => s.vps.fix('status').verdict === 'healthy', 30_000);
  const id = card.ref.slice(4, 12);
  const last = await until(async () => {
    const r = await s.submit('fix.check', { what: 'last' });
    return r.result.say[0].endsWith('終わりました') ? r : null;
  }, 30_000);
  assert.ok(last.result.say[0].includes(`ID ${id}`), text(last.result.say));
  assert.equal(s.changing().length, 1);
});

test('却下：Task Hub は rejected・実行役も VPS も動かない', async (t) => {
  const s = await stack(t);
  const card = await s.prepare();
  const before = s.ssh().length;
  const r = await s.press(card, 'reject_task');
  assert.equal(r.state, 'rejected', text(r));
  await s.cycle();
  assert.equal(s.ssh().length, before);
  assert.equal(s.fixer.usedCount(), 0);
  assert.deepEqual(s.vps.docker(), []);
  assert.equal(existsSync(s.vps.p('state/last')), false);
});
