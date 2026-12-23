/** ops・子 process・ssh・電話 AI の道（docs/repair.md §4・§12） */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PLAN_KEEP } from '../scripts/lib/fixer/store.mjs';
import { composeSay } from '../scripts/lib/fixer/say.mjs';
import { acquireLock, lockOwner, releaseLock } from '../scripts/lib/fixer/lock.mjs';
import { runChild } from '../scripts/lib/fixer/run.mjs';
import { HARNESS, makeEnv, PLANTED, STATUS, until } from './fixer-helpers.mjs';

const runFile = (env, plan) => path.join(env.homeDir, 'runs', `${plan.slice(3)}.json`);
const record = (env, plan) => { try { return JSON.parse(readFileSync(runFile(env, plan), 'utf8')); } catch { return null; } };

/** 本物と同じく別 process の親を起こして、stdin で渡す */
function parent(env, req) {
  const child = spawn(process.execPath, [HARNESS, env.cfgPath], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stdin.end(JSON.stringify(req));
  return { child, done: new Promise((resolve) => child.on('close', () => resolve(out))) };
}

test('version と check：VPS の status は形を確かめて返す', async (t) => {
  const env = makeEnv(t);
  assert.deepEqual(await env.send({ op: 'version' }), { ok: true, code: 'ok', version: 'unknown', vps: true, phone: true });
  const r = await env.send({ op: 'check', what: 'vps' });
  assert.equal(r.result.verdict, 'notready');
  for (const what of ['logs', 'guard']) assert.equal((await env.send({ op: 'check', what })).ok, true);
  const f = await env.send({ op: 'check', what: 'failures' });
  assert.deepEqual(f.result.lines, ['2026-12-23T01:00:00Z / w / older', '2026-12-23T02:00:00Z / w / newer / 500 / m']);
  assert.ok((await env.plan('n8n.restart')).params.say.includes('応答: 箱の中からはなし、サーバーからはなし'));
  env.vps({ status: { ...STATUS, verdict: 'great' } });
  assert.equal((await env.send({ op: 'check', what: 'vps' })).code, 'ssh_bad_output');
  env.vps({ status: { ...STATUS, container: { status: { nested: true } } } });
  assert.equal((await env.send({ op: 'check', what: 'vps' })).code, 'ssh_bad_output');
});

test('ssh は決まった option と決まった命令だけ', async (t) => {
  const env = makeEnv(t);
  await env.send({ op: 'check', what: 'vps' });
  const [{ args }] = env.calls();
  const line = args.join(' ');
  for (const part of ['-F /dev/null', `-i ${path.join(env.secrets, 'id_ed25519')}`, 'IdentitiesOnly=yes', 'IdentityAgent=none', 'BatchMode=yes', 'StrictHostKeyChecking=yes',
    `UserKnownHostsFile=${path.join(env.etcDir, 'known_hosts')}`, `GlobalKnownHostsFile=${path.join(env.etcDir, 'known_hosts')}`, 'ConnectTimeout=10', 'ClearAllForwardings=yes', 'ControlMaster=no', '-T -p 22 -l e-nexus-fix -- vps.example.invalid status']) assert.ok(line.includes(part), part);
});

test('ssh の返事が巨大・JSON でない・2 行・空なら断る', async (t) => {
  const env = makeEnv(t);
  for (const [raw, code] of [['HUGE', 'ssh_output_too_large'], ['not json\n', 'ssh_bad_output'], ['{"ok":true}\n{"ok":true}\n', 'ssh_bad_output'], ['', 'ssh_bad_output'], ['[1]\n', 'ssh_bad_output']]) {
    env.vps({ raw: { status: raw, plan: raw } });
    assert.equal((await env.send({ op: 'check', what: 'vps' })).code, code);
    assert.equal((await env.send({ op: 'plan', action: 'n8n.restart', source: 'duet', business: 'biz-a' })).code, code);
  }
});

test('VPS が running を返したら job を聞く。上限を越えたら running のまま last が見に行く', async (t) => {
  const env = makeEnv(t);
  env.vps({ run: { ok: true, code: 'running' }, job: { ok: true, state: 'running' } });
  const p = await env.plan('n8n.restart');
  const r = await env.send(env.approve(p.params), { pollMaxMs: 100 });
  // 親はまず running を返す（子の上限は cfg の 1.5 秒）
  assert.equal(r.code, 'running');
  await until(() => record(env, p.params.plan)?.detached === 'vps');
  assert.equal((await env.send({ op: 'last' })).result.state, 'running');
  env.vps({ job: { ok: true, state: 'done', code: 'done', lines: ['応答が戻った'] } });
  const last = await env.send({ op: 'last' });
  assert.equal(last.result.state, 'done');
  assert.ok(last.result.lines.includes('応答が戻った'));
});

test('VPS の失敗の code はそのまま・承認は戻らない', async (t) => {
  const env = makeEnv(t);
  env.vps({ run: { ok: false, code: 'low_disk' } });
  const run = env.approve((await env.plan('n8n.restart')).params);
  const r = await env.send(run);
  assert.deepEqual([r.ok, r.code, r.result.state], [false, 'low_disk', 'failed']);
  assert.equal((await env.send(run)).code, 'approval_used');
});

test('親が殺されても子は最後まで進む', async (t) => {
  const env = makeEnv(t);
  env.vps({ runDelayMs: 700 });
  const p = await env.plan('n8n.restart');
  const { child, done } = parent(env, env.approve(p.params));
  await until(() => record(env, p.params.plan)?.pid);
  child.kill('SIGKILL');
  await done;
  const last = await until(async () => { const l = await env.send({ op: 'last' }); return l.result.state !== 'running' && l; });
  assert.equal(last.result.state, 'done');
});

test('子が死んだら interrupted（終わったことにしない）。VPS の記録は添えるだけ・次の plan は作れる', async (t) => {
  const env = makeEnv(t);
  env.vps({ runDelayMs: 1500 });
  const p = await env.plan('n8n.restart');
  const { child, done } = parent(env, env.approve(p.params));
  const rec = await until(() => { const r = record(env, p.params.plan); return r?.pid && r; });
  assert.equal((await env.send({ op: 'plan', action: 'selftest', source: 'duet', business: 'biz-a' })).code, 'busy');
  process.kill(rec.pid, 'SIGKILL');
  const out = JSON.parse(await done);
  child.unref();
  assert.deepEqual([out.ok, out.code, out.result.state], [false, 'interrupted', 'failed']);
  const last = await env.send({ op: 'last' });
  assert.deepEqual([last.result.state, last.result.code], ['failed', 'interrupted']);
  assert.ok(last.result.lines.some((l) => l.startsWith('VPS の側の記録')));
  assert.equal((await env.plan('selftest')).ok, true);
});

test('別 process の 2 つが同じ承認を同時に出しても 1 回', async (t) => {
  const env = makeEnv(t);
  env.vps({ runDelayMs: 300 });
  const run = env.approve((await env.plan('n8n.restart')).params);
  const out = (await Promise.all([parent(env, run).done, parent(env, run).done])).map((s) => JSON.parse(s).code);
  assert.equal(out.filter((c) => c === 'done').length, 1, out.join());
  assert.equal(env.calls('run').length, 1);
});

test('plan は 30 個まで', async (t) => {
  const env = makeEnv(t);
  for (let i = 0; i < PLAN_KEEP + 3; i += 1) await env.plan('selftest');
  assert.equal(readdirSync(path.join(env.homeDir, 'plans')).length, PLAN_KEEP);
});

test('say は NFKC で変わらず、決まりに合わなければ作らない', () => {
  const out = composeSay(['（全角）：！', 'あ'.repeat(450)]);
  assert.equal(out[0], '(全角):!');
  assert.ok(out.every((l) => l === l.normalize('NFKC') && l.length <= 200));
  for (const bad of ['a\u200bb', 'a\nb', 'a\u2028b', `id ${'0f'.repeat(16)}`]) assert.throws(() => composeSay([bad]), { code: 'say_invalid' });
  assert.throws(() => composeSay(Array(31).fill('x')), { code: 'plan_too_large' });
  assert.throws(() => composeSay(Array(14).fill('あ'.repeat(200))), { code: 'plan_too_large' });
});

const templates = (text) => ({ manifest: { text }, templates: {}, overrides: { values: {} } });

test('電話 AI：plan・run・戻す。privateDetail は外へ出ない', async (t) => {
  const env = makeEnv(t);
  const probe = await env.send({ op: 'check', what: 'phone' });
  const drift = await env.send({ op: 'check', what: 'drift', templates: templates('new') });
  assert.equal(probe.ok && drift.ok, true);
  const seen = JSON.parse(readFileSync(`${env.relayFile}.seen`, 'utf8'));
  assert.equal(seen.redirect, 'manual');
  assert.equal(seen.headers['x-relay-key'], PLANTED.relay);
  assert.equal((await env.send({ op: 'plan', action: 'phone.rollback', source: 'duet', business: 'biz-a' })).code, 'no_snapshot');

  const p = await env.plan('phone.deploy', { templates: templates('new') });
  assert.ok(p.params.say.includes('録音の処理:文を直す'));
  assert.ok(!JSON.stringify([probe, drift, p]).includes('PRIVATE-NAME'));
  assert.equal((await env.send(env.approve(p.params))).code, 'done');
  assert.equal(env.relay().text, 'new');

  const back = await env.plan('phone.rollback');
  // 2 行目は控えを取った時刻（日本時間）
  const [name] = readdirSync(path.join(env.homeDir, 'snapshots')).filter((n) => n.startsWith('snap-'));
  const d = new Date(Number(name.slice(5, 18)) + 9 * 3_600_000);
  assert.equal(back.params.say[1], `戻す先: ${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${d.getUTCHours()}時${String(d.getUTCMinutes()).padStart(2, '0')}分(日本時間)に取った控え`);
  assert.equal((await env.send(env.approve(back.params))).code, 'done');
  assert.equal(env.relay().text, 'old');
});

test('電話 AI：n8n が変われば state_changed・直っていれば already_ok（承認を使わない）', async (t) => {
  const env = makeEnv(t);
  const p = await env.plan('phone.deploy', { templates: templates('new') });
  const run = env.approve(p.params);
  env.setRelay({ text: 'old', version: 9 });
  assert.equal((await env.send(run)).code, 'state_changed');
  env.setRelay({ text: 'new', version: 1 });
  assert.equal((await env.send(run)).code, 'already_ok');
  assert.equal(env.usedCount(), 0);
  env.setRelay({ text: 'old', version: 1, failWrite: true });
  const r = await env.send(run);
  assert.deepEqual([r.ok, r.code], [false, 'failed_restored']);
});

test('電話 AI：kit が断る・設定が無い', async (t) => {
  const env = makeEnv(t);
  const r = await env.send({ op: 'plan', action: 'phone.deploy', source: 'duet', business: 'biz-a', templates: { manifest: { refuse: true }, templates: {} } });
  assert.deepEqual([r.ok, r.code, r.say], [false, 'plan_needs_human', ['危ない変更がある']]);
  const none = makeEnv(t, { phone: false });
  assert.equal((await none.send({ op: 'check', what: 'phone' })).code, 'phone_not_configured');
  assert.equal((await none.send({ op: 'version' })).phone, false);
  assert.equal((await env.send({ op: 'check', what: 'phone' }, { kitDir: path.join(env.root, 'nothing') })).code, 'phone_not_configured');
  env.json('phone.json', { v: 1, url: 'http://relay.example.invalid', workflow_names: ['phone-ai-reception'] });
  assert.equal((await env.send({ op: 'check', what: 'phone' })).code, 'config_invalid');
});

test('秘密の値は返事・plan・log・控えのどこにも出ない', async (t) => {
  const env = makeEnv(t);
  const echo = Object.values(PLANTED).join(' ');
  env.vps({ lines: [echo], run: { ok: true, code: 'done', lines: [echo] }, status: STATUS });
  writeFileSync(env.relayFile, JSON.stringify({ text: 'old', version: echo }));
  const replies = [
    await env.send({ op: 'check', what: 'logs' }), await env.send({ op: 'check', what: 'phone' }),
    await env.send(env.approve((await env.plan('n8n.restart')).params)), await env.send({ op: 'last' }),
    await env.send('{"op":"' + PLANTED.relay),
  ];
  const all = JSON.stringify(replies) + readdirSync(path.join(env.homeDir, 'log')).map((n) => readFileSync(path.join(env.homeDir, 'log', n), 'utf8')).join('')
    + readdirSync(path.join(env.homeDir, 'plans')).map((n) => readFileSync(path.join(env.homeDir, 'plans', n), 'utf8')).join('');
  assert.equal(replies[0].result.lines.length, 1);
  for (const v of Object.values(PLANTED)) assert.ok(!all.includes(v), 'planted value leaked');
});

test('控えるデータの大きさ：分かる時だけカードに出す・形が違えば断る。分数は約束しない', async (t) => {
  const env = makeEnv(t);
  const without = (await env.plan('n8n.restart')).params.say;
  assert.ok(without.includes('作業の間は n8n につながらない(控えを取る時間を含めて数分。その間の電話の受付も止まる)'));
  assert.ok(!without.some((l) => l.includes('大きさ') || l.includes('約1分')));
  env.vps({ status: { ...STATUS, data_mb: 1234 } });
  assert.ok((await env.plan('n8n.restart')).params.say.includes('控えるデータの大きさ: 約 1234 MB'));
  assert.equal((await env.send({ op: 'check', what: 'vps' })).result.data_mb, 1234);
  env.vps({ status: { ...STATUS, data_mb: '12' } });
  assert.equal((await env.send({ op: 'check', what: 'vps' })).code, 'ssh_bad_output');
});

test('承認を使う前の確かめが期限を過ぎたら check_timeout（承認は残る・後で通る）', async (t) => {
  const env = makeEnv(t);
  const run = env.approve((await env.plan('n8n.restart')).params);
  env.vps({ planDelayMs: 10_000 });
  const started = Date.now();
  assert.equal((await env.send(run, { checkMs: 300 })).code, 'check_timeout');
  assert.ok(Date.now() - started < 5000);
  assert.equal(env.usedCount(), 0);
  assert.equal(env.calls('run').length, 0);
  env.vps({ planDelayMs: 0 });
  assert.equal((await env.send(run)).code, 'done');
});

test('電話 AI の確かめも同じ期限（中継が返事をしない）', async (t) => {
  const env = makeEnv(t);
  const run = env.approve((await env.plan('phone.deploy', { templates: templates('new') })).params);
  assert.equal((await env.send(run, { checkMs: 100, fetchImpl: () => new Promise(() => {}) })).code, 'check_timeout');
  assert.equal(env.usedCount(), 0);
});

/** 子が起き上がる前の状態を作る：承認は使ったが、子はまだ何もしていない */
async function consumed(env) {
  const p = await env.plan('n8n.restart');
  const childCommand = [process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--'];
  const r = await env.send(env.approve(p.params), { childCommand, waitMs: 0 });
  assert.equal(r.code, 'running');
  return p.params.plan;
}

test('lock の引き継ぎ：親はすぐ子の pid を書く。別の実行の lock になっていたら子は何もしない', async (t) => {
  const env = makeEnv(t);
  const plan = await consumed(env);
  const sleeper = lockOwner(env.deps());
  t.after(() => { try { process.kill(sleeper, 'SIGKILL'); } catch { /* 終わっている */ } });
  assert.ok(sleeper && sleeper !== process.pid);
  // 親が子の pid を書く前に死に、別の実行（ここでは pid 1 ではなく生きている親 process）が lock を取り直した形
  releaseLock(env.deps(), sleeper);
  assert.equal(acquireLock(env.deps(), process.ppid), true);
  await runChild(env.deps(), plan);
  assert.deepEqual([record(env, plan).state, record(env, plan).code], ['failed', 'interrupted']);
  assert.equal(env.calls('run').length, 0);
  assert.equal(lockOwner(env.deps()), process.ppid);
});

test('lock の引き継ぎ：持ち主が親のままなら子が受け取って実行する', async (t) => {
  const env = makeEnv(t);
  const plan = await consumed(env);
  const sleeper = lockOwner(env.deps());
  process.kill(sleeper, 'SIGKILL');
  releaseLock(env.deps(), sleeper);
  assert.equal(acquireLock(env.deps(), process.pid), true); // この試験の process が親（job の parent）
  await runChild(env.deps(), plan);
  assert.equal(record(env, plan).state, 'done');
  assert.equal(env.calls('run').length, 1);
  assert.equal(lockOwner(env.deps()), null);
});

test('bind_address_missing：plan は理由の文を返して作らない・run の直前でも承認を使わずに断る', async (t) => {
  const env = makeEnv(t);
  const run = env.approve((await env.plan('n8n.restart')).params);
  env.vps({ planReply: { ok: false, code: 'bind_address_missing' } });
  const say = ['サーバーのネットワーク(Tailscale)の番号がまだ付いていないので、起動し直しても直らない。Claude Code と一緒に見る'];
  for (const r of [await env.send({ op: 'plan', action: 'n8n.restart', source: 'duet', business: 'biz-a' }), await env.send(run)]) {
    assert.deepEqual([r.ok, r.code, r.say], [false, 'bind_address_missing', say]);
  }
  assert.equal(env.usedCount(), 0);
  assert.equal(env.calls('run').length, 0);
});

test('start_failed：n8n が止まったままで電話の受付も止まっていると、はっきり言う（run の返事でも job からでも）', async (t) => {
  const stopped = (r) => {
    assert.deepEqual([r.result.state, r.result.code], ['failed', 'start_failed']);
    assert.match(r.result.lines.at(-1), /今は止まっている。電話の受付も止まっている/);
  };
  for (const patch of [
    { run: { ok: false, code: 'start_failed', lines: ['起動の命令が失敗しました'] } },
    { run: { ok: true, code: 'running' }, job: { ok: true, state: 'failed', code: 'failed', reason: 'start_failed', lines: [] } },
  ]) {
    const env = makeEnv(t);
    env.vps(patch);
    const r = await env.send(env.approve((await env.plan('n8n.restart')).params));
    assert.equal(r.code, 'start_failed');
    stopped(r);
    stopped(await env.send({ op: 'last' }));
  }
});
