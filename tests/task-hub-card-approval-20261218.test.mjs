/**
 * Duet の確認カードでの承認（2026-12-18・docs/duet-approval-card.md）。合成の id・鍵だけ。通信は loopback の実 server（port 0）だけ。VPS・Keychain には触れない。
 * 守る約束：AI だけでは承認できない（承認は承認ドメインの署名の封＝VPS の approve_task だけ）・承認は中身の指紋（確認コード）とカードの文に結ばれ、中身が変われば無効。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startIntake } from '../deploy/vps-task-intake/intake.mjs';
import { APPROVAL_TTL_MS, approve, confirmCodeOf } from '../scripts/lib/task-hub/approval.mjs';
import { approvalCard } from '../scripts/lib/task-hub/approval-card.mjs';
import { ingestInbox, ingestRecord } from '../scripts/lib/task-hub/intake.mjs';
import { createPolicy, loadCatalog, validateConfig } from '../scripts/lib/task-hub/policy.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { keyFromHex, pull, pushStatuses, writeInbox } from '../scripts/lib/task-hub/vps-client.mjs';
import { newNonce, openRecord, sealApproval, sealRecord } from '../scripts/lib/task-hub/wire.mjs';
import { createHash } from 'node:crypto';
import { KEY_A, NOW, envelope, gateway, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';

const CARD_CFG = { card_approval: { enabled: true, sources: ['bot-front'] } };
const ingest = (env, rec) => ingestRecord(rec, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
const go = (env) => runOnce({ store: env.store, policy: env.policy, handlers: env.handlers, now: () => env.clock.t });
const cleanup = (env) => rmSync(env.root, { recursive: true, force: true });
const outbox = (env) => env.store.listOutbox().map((o) => ({ ...o, body: JSON.parse(o.body) }));

/** 承認待ちの task を 1 件作る（unknown intent＝human_required） */
async function waiting(env, over = {}) {
  const e = envelope({ intent: 'crm.sync-all', params: { target: 'everything' }, ...over });
  const r = await ingest(env, seal(e));
  assert.equal(r.state, 'awaiting_approval');
  return { task: env.store.readTask(r.task_id), e };
}
/** VPS が作る形の承認の封（approval ドメインの署名） */
function approvalRec(env, task, over = {}, { nonce, source = 'bot-front', channel = 'chan-front', key = KEY_A } = {}) {
  const body = { v: 1, task_ref: task.idempotency_key, decision: 'approve', confirm_code: confirmCodeOf(task), card: approvalCard(task), ...over };
  return sealApproval(key, { channel, source, received_at: env.clock.t, body: JSON.stringify(body), ...(nonce ? { nonce } : {}) });
}
const lastAudit = (env, n = 1) => env.store._auditLines().slice(-n).map((l) => JSON.parse(l));

test('wire：署名の domain は分かれている（通常の署名で kind:approval は不可・approval の署名で kind なしも不可）', () => {
  const base = { channel: 'chan-front', source: 'bot-front', received_at: NOW, body: '{}' };
  const normal = sealRecord(KEY_A, base);
  const appr = sealApproval(KEY_A, base);
  assert.equal(appr.kind, 'approval');
  assert.equal(openRecord(appr, { keyFor, now: NOW }).record.kind, 'approval');
  assert.equal(openRecord(normal, { keyFor, now: NOW }).record.kind, undefined);
  assert.equal(openRecord({ ...normal, kind: 'approval' }, { keyFor, now: NOW }).code, 'bad_signature');
  const { kind, ...noKind } = appr;
  assert.equal(openRecord(noKind, { keyFor, now: NOW }).code, 'bad_signature');
  assert.equal(openRecord({ ...appr, kind: 'other' }, { keyFor, now: NOW }).code, 'unknown_kind');
  assert.equal(openRecord({ ...appr, extra: 1 }, { keyFor, now: NOW }).code, 'unknown_field');
});

test('AI だけでは承認できない：通常の封（本文が承認を名乗る・intent が task.approve）は task を動かさない', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  // 1) 通常の署名の封に承認の本文を入れる（kind なし）
  const body = { v: 1, task_ref: task.idempotency_key, decision: 'approve', confirm_code: confirmCodeOf(task), card: approvalCard(task) };
  const r1 = await ingest(env, seal(JSON.stringify(body)));
  assert.equal(r1.ok, false);
  assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
  // 2) 通常の署名に kind:approval だけ足す
  const forged = { ...seal(JSON.stringify(body)), kind: 'approval' };
  assert.equal((await ingest(env, forged)).code, 'bad_signature');
  // 3) intent が task.approve／task.reject の依頼は forbidden で blocked（承認にならない）
  for (const intent of ['task.approve', 'task.reject', 'task.approve.card']) {
    const r = await ingest(env, seal(envelope({ intent, params: { task_ref: task.idempotency_key, confirm_code: confirmCodeOf(task) } })));
    assert.equal(r.state, 'blocked', intent);
  }
  assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
  assert.equal(env.store.readTask(task.task_id).approval, null);
  cleanup(env);
});

test('カード：承認待ちの状態に approval {confirm_code, card, how}・決まった形・4500 字以内・見えない文字は escape', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env, { params: { a: `x${String.fromCodePoint(0x202e)}y`, big: 'あ'.repeat(1000) } });
  const [o] = outbox(env);
  assert.equal(o.body.state, 'awaiting_approval');
  assert.equal(o.body.approval.confirm_code, confirmCodeOf(task));
  const card = o.body.approval.card;
  assert.equal(card, approvalCard(task));
  assert.ok([...card].length <= 4500);
  for (const label of ['何を：', 'どこで：', '何が変わるか：', '業務：biz-a', '中身（全文）：', `確認コード：${confirmCodeOf(task)}`, '期限：承認から 24 時間']) assert.ok(card.includes(label), label);
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u202e]/.test(card), '見えない文字は escape 済み（envelope が先に除く物も在る）');
  assert.ok(card.includes(task.content_digest) && card.includes('あ'.repeat(1000)), '全文と digest の全部');
  assert.match(o.body.approval.how, /explicitly/);
  // 台帳の card を使う（hermes.task）
  const cat = loadCatalog();
  assert.ok(approvalCard({ ...task, intent: 'hermes.task' }, cat).includes(cat.intents['hermes.task'].card.what));
  cleanup(env);
});

test('Mac：正しいカード承認 → queued・approval に via duet_card・24 時間・audit に残る・依頼元へ queued を返す', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  env.tick(1000);
  const r = await ingest(env, approvalRec(env, task));
  assert.deepEqual([r.ok, r.decision, r.task_id], [true, 'approve', task.task_id]);
  const t = env.store.readTask(task.task_id);
  assert.equal(t.state, 'queued');
  assert.deepEqual([t.approval.by, t.approval.via, t.approval.digest], ['human', 'duet_card', t.content_digest]);
  assert.equal(Date.parse(t.approval.expires_at) - Date.parse(t.approval.at), APPROVAL_TTL_MS);
  const a = lastAudit(env, 3).map((x) => x.event);
  assert.ok(a.includes('card_approval'));
  assert.ok(!JSON.stringify(lastAudit(env, 5)).includes('everything'), 'params は audit に書かない');
  assert.equal(outbox(env).find((o) => o.state === 'queued').body.approval.decision, 'approved');
  assert.equal(env.store.verifyAudit().ok, true);
  cleanup(env);
});

test('Mac：却下（reject）も同じ道で rejected・via duet_card', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  const r = await ingest(env, approvalRec(env, task, { decision: 'reject' }));
  assert.equal(r.ok, true);
  const t = env.store.readTask(task.task_id);
  assert.deepEqual([t.state, t.rejection.via], ['rejected', 'duet_card']);
  cleanup(env);
});

test('Mac：断る理由（確認コード違い・カードの文の違い・本文の形・他の依頼元・replay・disabled・禁止・承認待ちでない）。task は承認待ちのまま approval_error を返す', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  const still = () => assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
  env.tick(1000);
  assert.equal((await ingest(env, approvalRec(env, task, { confirm_code: '000000000000' }))).code, 'confirm_mismatch'); still();
  env.tick(1000);
  assert.equal((await ingest(env, approvalRec(env, task, { card: `${approvalCard(task)} ` }))).code, 'card_mismatch'); still();
  const errBody = outbox(env).find((o) => o.state === 'awaiting_approval').body;
  assert.equal(errBody.approval_error, 'card_mismatch');
  assert.ok(errBody.approval.card, 'カードも一緒に返す');
  assert.equal((await ingest(env, approvalRec(env, task, { extra: 1 }))).code, 'approval_body_invalid');
  assert.equal((await ingest(env, approvalRec(env, task, { decision: 'maybe' }))).code, 'approval_body_invalid');
  assert.equal((await ingest(env, approvalRec(env, task, { confirm_code: 'ABC' }))).code, 'approval_body_invalid');
  // 他の依頼元（bot-research）の封では見えない
  assert.equal((await ingest(env, approvalRec(env, task, {}, { source: 'bot-research', channel: 'chan-research', key: Buffer.alloc(32, 0xb2) }))).code, 'not_found');
  // replay
  const rec = approvalRec(env, task, { confirm_code: '111111111111' });
  assert.equal((await ingest(env, rec)).code, 'confirm_mismatch');
  assert.equal((await ingest(env, rec)).code, 'replay');
  still();
  // 承認済みの後（承認待ちでない）
  const ok = await ingest(env, approvalRec(env, task));
  assert.equal(ok.ok, true);
  assert.equal((await ingest(env, approvalRec(env, task))).already_approved, true, '二重の承認は成功の no-op');
  cleanup(env);
});

test('Mac：config の関所（無い・disabled・sources に無い）と台帳の card_approval:false・禁止 task', async () => {
  for (const [cfg, code] of [[{}, 'card_approval_disabled'], [{ card_approval: { enabled: false, sources: ['bot-front'] } }, 'card_approval_disabled'], [{ card_approval: { enabled: true, sources: ['bot-research'] } }, 'card_approval_source_not_allowed']]) {
    const env = makeEnv({ config: cfg });
    const { task } = await waiting(env);
    assert.equal((await ingest(env, approvalRec(env, task))).code, code);
    assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
    cleanup(env);
  }
  // 台帳が card_approval:false
  const env = makeEnv({ config: CARD_CFG });
  const cat = loadCatalog();
  cat.intents['crm.sync-all'] = { class: 'human_required', handler: null, flags: cat.intents['hermes.task'].flags, card_approval: false };
  const policy = createPolicy({ catalog: cat, config: env.config, gateway });
  const r0 = await ingestRecord(seal(envelope({ intent: 'crm.sync-all', params: { target: 'x' } })), { keyFor, now: env.clock.t, store: env.store, policy });
  const t = env.store.readTask(r0.task_id);
  assert.equal(t.state, 'awaiting_approval');
  const rec = approvalRec(env, t);
  assert.equal((await ingestRecord(rec, { keyFor, now: env.clock.t, store: env.store, policy })).code, 'not_card_approvable');
  // 禁止 task（blocked）
  const fb = await ingest(env, seal(envelope({ intent: 'deploy.prod', params: {} })));
  assert.equal(fb.state, 'blocked');
  const ft = env.store.readTask(fb.task_id);
  assert.equal((await ingest(env, approvalRec(env, ft))).code, 'not_approvable');
  cleanup(env);
});

test('Mac：カードの後で params を disk で書き換える → 承認は digest_tampered。承認の後の書き換えは runner が承認待ちへ戻す', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  const file = path.join(env.store.dir, 'tasks', `${task.task_id}.json`);
  const edit = () => { const t = JSON.parse(readFileSync(file, 'utf8')); t.params.target = 'something-else'; writeFileSync(file, JSON.stringify(t)); };
  const rec = approvalRec(env, task);
  edit();
  assert.equal((await ingest(env, rec)).code, 'digest_tampered');
  assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
  cleanup(env);

  const env2 = makeEnv({ config: CARD_CFG });
  const w = await waiting(env2);
  assert.equal((await ingest(env2, approvalRec(env2, w.task))).ok, true);
  const f2 = path.join(env2.store.dir, 'tasks', `${w.task.task_id}.json`);
  const t2 = JSON.parse(readFileSync(f2, 'utf8')); t2.params.target = 'changed'; writeFileSync(f2, JSON.stringify(t2));
  env2.tick(1000);
  await go(env2);
  const after = env2.store.readTask(w.task.task_id);
  assert.equal(after.state, 'awaiting_approval');
  assert.equal(after.approval, null);
  cleanup(env2);
});

test('Mac：承認の 24 時間を過ぎたら実行せず承認待ちへ戻る', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  assert.equal((await ingest(env, approvalRec(env, task))).ok, true);
  env.tick(APPROVAL_TTL_MS + 60_000);
  await go(env);
  assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
  cleanup(env);
});

test('config の形：card_approval は {enabled, sources[既存の source・human-cli でない]} だけ', () => {
  const ok = { sources: { 'bot-front': { channels: ['chan-front'], businesses: ['biz-a'] } }, businesses: ['biz-a'] };
  assert.doesNotThrow(() => validateConfig({ ...ok, card_approval: { enabled: true, sources: ['bot-front'] } }));
  for (const bad of [{ enabled: 'yes', sources: [] }, { enabled: true, sources: ['nobody'] }, { enabled: true }, { enabled: true, sources: [], x: 1 }, []]) assert.throws(() => validateConfig({ ...ok, card_approval: bad }), /card_approval/);
});

// ─── VPS ───
const KEY = Buffer.alloc(32, 0x5c);
const BEARER = `etk_${'7'.repeat(64)}`;
const sha = (s) => createHash('sha256').update(s).digest('hex');
async function bootVps(clock = () => Date.now()) {
  const root = mkdtempSync(path.join(tmpdir(), 'edl-card-'));
  const r = await startIntake({ channelKey: KEY, channel: 'vps-intake', sources: { 'bot-front': { key_sha256: sha(BEARER) } }, stateDir: path.join(root, 'state'), port: 0, clock, log: () => {} });
  const url = `http://127.0.0.1:${r.port}`;
  const call = async (name, args) => {
    const res = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${BEARER}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const j = await res.json();
    return { isError: j.result.isError === true, data: JSON.parse(j.result.content[0].text) };
  };
  return { ...r, url, root, call, close: () => new Promise((x) => { r.server.close(x); rmSync(root, { recursive: true, force: true }); }) };
}

test('VPS：approve_task は承認待ちでなければ not_awaiting_approval・入力の検査・task.approve の submit は intent_not_allowed・approval: の key は予約', async () => {
  const vps = await bootVps();
  try {
    const args = { task_ref: 'task-0001-abcd', confirm_code: 'a'.repeat(12), card: '何を：x' };
    assert.deepEqual((await vps.call('approve_task', args)).data, { error: 'not_awaiting_approval' });
    assert.deepEqual((await vps.call('reject_task', args)).data, { error: 'not_awaiting_approval' });
    assert.equal((await vps.call('approve_task', { ...args, confirm_code: 'ZZ' })).data.error, 'invalid_confirm_code');
    assert.equal((await vps.call('approve_task', { ...args, card: 'a\u0007b' })).data.error, 'invalid_card');
    assert.equal((await vps.call('approve_task', { ...args, card: 'あ'.repeat(4501) })).data.error, 'invalid_card');
    assert.equal((await vps.call('approve_task', { ...args, task_ref: 'x' })).data.error, 'invalid_task_ref');
    assert.equal(vps.stats().queue, 0);
    for (const intent of ['task.approve', 'task.reject', 'task.approve.x']) assert.equal((await vps.call('submit_task', { idempotency_key: 'task-0002-abcd', business: 'biz-a', intent, params: {} })).data.error, 'intent_not_allowed');
    assert.equal((await vps.call('submit_task', { idempotency_key: 'approval:abcdef12', business: 'biz-a', intent: 'report.summarize' })).data.error, 'reserved_idempotency_key');
    const list = await fetch(`${vps.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${BEARER}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }).then((r) => r.json());
    const t = list.result.tools.find((x) => x.name === 'approve_task');
    assert.equal(t.annotations.destructiveHint, true);
    assert.equal(t.annotations.readOnlyHint, false);
    assert.match(t.description, /ONLY call this when the human has explicitly asked/);
  } finally { await vps.close(); }
});

test('E2E（実 VPS 受け口）：submit → pull → 承認待ち＋カード → approve_task → 承認の封（approval ドメイン）→ Mac で承認 → queued が板に出る。カードを替えれば approval_error', async () => {
  const vps = await bootVps();
  const env = makeEnv({ config: { sources: { 'bot-front': { channels: ['vps-intake'], businesses: ['biz-a'] }, 'human-cli': { channels: ['local-cli'], businesses: ['biz-a'] } }, ...CARD_CFG } });
  env.clock.t = Date.now();
  const kf = (ch) => (ch === 'vps-intake' ? KEY : null);
  const sent = path.join(env.root, 'sent');
  const outDir = path.join(env.store.dir, 'outbox');
  const pushAll = () => pushStatuses({ baseUrl: vps.url, key: KEY, outboxDir: outDir, sentDir: sent, channel: 'vps-intake' });
  const pullAll = async () => {
    await new Promise((r) => { setTimeout(r, 5); }); // /pull の ts は前より大きく
    const p = await pull({ baseUrl: vps.url, key: KEY, channel: 'vps-intake' });
    assert.equal(p.ok, true);
    writeInbox(p.records, env.inbox);
    const res = await ingestInbox(env.inbox, { keyFor: kf, now: env.clock.t, store: env.store, policy: env.policy });
    const { ack } = await import('../scripts/lib/task-hub/vps-client.mjs');
    await ack({ baseUrl: vps.url, key: KEY, nonces: p.records.map((x) => x.nonce) });
    return { p, res };
  };
  try {
    const ref = 'duet-task-0001-abcd';
    assert.equal((await vps.call('submit_task', { idempotency_key: ref, business: 'biz-a', intent: 'crm.sync-all', params: { target: 'everything' } })).data.accepted, true);
    const first = await pullAll();
    assert.equal(first.res[0].state, 'awaiting_approval');
    env.tick(2000);
    assert.equal((await pushAll()).sent, 1);
    const st = (await vps.call('get_task_status', { task_ref: ref })).data;
    assert.equal(st.state, 'awaiting_approval');
    const { confirm_code, card } = st.result.approval;
    // 承認の封が VPS の queue に入り、approval ドメインの署名・kind 付き
    assert.equal((await vps.call('approve_task', { task_ref: ref, confirm_code, card: `${card}!` })).data.accepted, true);
    await new Promise((r) => { setTimeout(r, 5); });
    const p1 = await pull({ baseUrl: vps.url, key: KEY, channel: 'vps-intake' });
    assert.equal(p1.records.length, 1);
    assert.equal(p1.records[0].kind, 'approval');
    assert.equal(openRecord(p1.records[0], { keyFor: kf, now: Date.now() }).record.kind, 'approval');
    // カードの文が違う → Mac が断る・task は承認待ちのまま・approval_error が板へ
    env.tick(2000);
    const second = await pullAll();
    assert.equal(second.res[0].code, 'card_mismatch');
    env.tick(2000);
    await pushAll();
    const st2 = (await vps.call('get_task_status', { task_ref: ref })).data;
    assert.deepEqual([st2.state, st2.result.approval_error], ['awaiting_approval', 'card_mismatch']);
    // 正しいカード
    assert.equal((await vps.call('approve_task', { task_ref: ref, confirm_code, card })).data.decision, 'approve');
    env.tick(2000);
    const third = await pullAll();
    assert.equal(third.res[0].ok, true);
    env.tick(2000);
    await pushAll();
    const st3 = (await vps.call('get_task_status', { task_ref: ref })).data;
    assert.equal(st3.state, 'queued');
    const task = env.store.findByKey('bot-front', ref);
    assert.deepEqual([task.state, task.approval.via], ['queued', 'duet_card']);
    // 中身が変わった後の古いカードは通らない
    const ref2 = 'duet-task-0002-abcd';
    await vps.call('submit_task', { idempotency_key: ref2, business: 'biz-a', intent: 'crm.sync-all', params: { target: 'second' } });
    await pullAll(); env.tick(2000); await pushAll();
    const c2 = (await vps.call('get_task_status', { task_ref: ref2 })).data.result.approval;
    const t2 = env.store.findByKey('bot-front', ref2);
    const f = path.join(env.store.dir, 'tasks', `${t2.task_id}.json`);
    const j = JSON.parse(readFileSync(f, 'utf8')); j.params.target = 'edited'; writeFileSync(f, JSON.stringify(j));
    await vps.call('approve_task', { task_ref: ref2, confirm_code: c2.confirm_code, card: c2.card });
    env.tick(2000);
    assert.equal((await pullAll()).res[0].code, 'digest_tampered');
    assert.equal(env.store.findByKey('bot-front', ref2).state, 'awaiting_approval');
  } finally { await vps.close(); cleanup(env); }
});

test('H2：600 字より後ろだけが違う 2 つの task はカードも違う（digest 全部入り）・長すぎる中身は切らずにカードで承認不可', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const head = 'x'.repeat(700);
  const a = (await waiting(env, { params: { target: `${head}A` } })).task;
  const b = (await waiting(env, { params: { target: `${head}B` } })).task;
  assert.notEqual(approvalCard(a), approvalCard(b));
  assert.ok(approvalCard(a).includes(`${head}A`) && approvalCard(a).includes(a.content_digest));
  // 長すぎる（4500 字を越える）：切らない・カードは「端末で」と書くだけ・承認は not_card_approvable_too_long
  const long = (await waiting(env, { params: { target: 'x'.repeat(1900), more: 'y'.repeat(1900), z: 'w'.repeat(1900) } })).task;
  const card = approvalCard(long);
  assert.ok(card.includes('カードでは承認できない') && !card.includes('x'.repeat(50)));
  const o = outbox(env).find((x) => x.body.task_id === long.task_id);
  assert.equal(o.body.approval.card_approvable, false);
  assert.equal((await ingest(env, approvalRec(env, long))).code, 'not_card_approvable_too_long');
  assert.equal(env.store.readTask(long.task_id).state, 'awaiting_approval');
  // 通常の長さ（prompt 2000 字・hermes の body 2000 字）はカードに収まる
  const fit = (await waiting(env, { params: { prompt: 'あ'.repeat(2000) } })).task;
  assert.ok(approvalCard(fit).includes('あ'.repeat(2000)) && [...approvalCard(fit)].length <= 4500);
  cleanup(env);
});

test('M1：24 時間より古い承認の封は approval_too_old・期限は押した時刻（received_at）+ 24 時間', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  const pressed = env.clock.t;
  env.tick(25 * 3_600_000);
  const old = sealApproval(KEY_A, { channel: 'chan-front', source: 'bot-front', received_at: pressed, body: JSON.stringify({ v: 1, task_ref: task.idempotency_key, decision: 'approve', confirm_code: confirmCodeOf(task), card: approvalCard(task) }) });
  assert.equal((await ingest(env, old)).code, 'approval_too_old');
  assert.equal(env.store.readTask(task.task_id).state, 'awaiting_approval');
  // 5 時間前に押した封：Mac の取り込みが遅れても、期限は押した時刻から
  const late = sealApproval(KEY_A, { channel: 'chan-front', source: 'bot-front', received_at: env.clock.t - 5 * 3_600_000, body: JSON.stringify({ v: 1, task_ref: task.idempotency_key, decision: 'approve', confirm_code: confirmCodeOf(task), card: approvalCard(task) }) });
  assert.equal((await ingest(env, late)).ok, true);
  assert.equal(Date.parse(env.store.readTask(task.task_id).approval.expires_at), late.received_at + 24 * 3_600_000);
  cleanup(env);
});

test('M2：承認 → 却下の順（file 名の順は逆）でも却下が効く：まだ queued なら rejected（duet_card）。走り出した後は取り消せない', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  const drop = (rec, name) => writeFileSync(path.join(env.inbox, name), JSON.stringify(rec));
  const ap = approvalRec(env, task, {}, { nonce: 'f'.repeat(32) });
  env.tick(5000);
  const rj = approvalRec(env, task, { decision: 'reject' }, { nonce: '0'.repeat(32) });
  drop(rj, `${rj.nonce}.json`); drop(ap, `${ap.nonce}.json`); // 名前順では却下が先
  const res = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
  assert.deepEqual(res.map((x) => x.ok), [true, true]);
  const t = env.store.readTask(task.task_id);
  assert.deepEqual([t.state, t.rejection.via], ['rejected', 'duet_card']);
  assert.ok(outbox(env).some((o) => o.body.state === 'rejected'));
  // 実行の後は取り消せない
  const w = await waiting(env, { params: { target: 'second' } });
  assert.equal((await ingest(env, approvalRec(env, w.task))).ok, true);
  await go(env);
  env.tick(1000);
  const after = env.store.readTask(w.task.task_id);
  assert.notEqual(after.state, 'queued');
  assert.equal((await ingest(env, approvalRec(env, after, { decision: 'reject' }))).ok, false);
  assert.equal(env.store.readTask(w.task.task_id).state, after.state);
  cleanup(env);
});

test('N1〜N3：承認 → 却下の板の最終は rejected（updated_at が増える）・二重の承認は成功の no-op・古い封にも approval_error', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  const ap = approvalRec(env, task);
  const rj = approvalRec(env, task, { decision: 'reject' });
  assert.equal((await ingest(env, ap)).ok, true);
  const dup = await ingest(env, approvalRec(env, task));
  assert.deepEqual([dup.ok, dup.already_approved], [true, true]);
  assert.equal(outbox(env).some((o) => o.body.approval_error), false, '二重の承認は誤った approval_error を出さない');
  assert.equal(outbox(env).find((o) => o.state === 'queued').body.approval.via, 'duet_card');
  assert.equal((await ingest(env, rj)).ok, true); // 同じ now の却下
  // 板（VPS）の規則：同じ task_ref では updated_at が大きい方が残る。同じ値なら先着
  const notices = outbox(env).filter((o) => ['queued', 'rejected'].includes(o.state));
  const q = notices.find((o) => o.state === 'queued');
  const r = notices.find((o) => o.state === 'rejected');
  assert.ok(r.updated_at > q.updated_at, '却下の知らせの updated_at は承認の知らせより大きい');
  // N3：古い封でも task が見つかれば approval_error を返す
  const w = await waiting(env, { params: { target: 'old' } });
  env.tick(1000);
  const old = sealApproval(KEY_A, { channel: 'chan-front', source: 'bot-front', received_at: env.clock.t - 25 * 3_600_000, body: JSON.stringify({ v: 1, task_ref: w.task.idempotency_key, decision: 'approve', confirm_code: confirmCodeOf(w.task), card: approvalCard(w.task) }) });
  assert.equal((await ingest(env, old)).code, 'approval_too_old');
  assert.equal(outbox(env).find((o) => o.body.task_id === w.task.task_id && o.state === 'awaiting_approval').body.approval_error, 'approval_too_old');
  cleanup(env);
});

test('TTY の承認は今のまま（approve は isTTY 必須・via は local/ssh）', async () => {
  const env = makeEnv({ config: CARD_CFG });
  const { task } = await waiting(env);
  assert.equal(approve(env.store, task.task_id, { confirm: confirmCodeOf(task), isTTY: false }).code, 'tty_required');
  const r = approve(env.store, task.task_id, { confirm: confirmCodeOf(task), actor: 'tester', isTTY: true, now: env.clock.t });
  assert.equal(r.ok, true);
  assert.equal(r.task.approval.via, undefined);
  cleanup(env);
});
