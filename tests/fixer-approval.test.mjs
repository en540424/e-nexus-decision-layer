/** 承認の検査（docs/repair.md §5）。どれか 1 つでも外れたら動かない・承認も使わない */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { approvalCard } from '../scripts/lib/task-hub/approval-card.mjs';
import { BUSINESS, makeEnv, SOURCE, STATUS } from './fixer-helpers.mjs';

const flip = (s, i) => s.slice(0, i) + (s[i] === 'a' ? 'b' : 'a') + s.slice(i + 1);

test('selftest：plan のカードが Hub の関数と一致し、承認で 1 回だけ通る', async (t) => {
  const env = makeEnv(t);
  const p = await env.plan('selftest');
  const run = env.approve(p.params);
  const card = JSON.parse(run.proof.body).card;
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(card).digest('hex'), p.card_sha256);
  assert.ok(card.startsWith('【直し】試験(何も変えない)') || card.startsWith('【直し】試験（何も変えない）'));
  assert.equal(p.params.say[0], '何も変えない。承認の道が通るかだけを確かめる');
  const r = await env.send(run);
  assert.equal(r.code, 'done');
  assert.equal(r.result.state, 'done');
  assert.equal((await env.send(run)).code, 'approval_used');
  // 同じ plan への別の承認も使えない
  assert.equal((await env.send(env.approve(p.params))).code, 'approval_used');
  assert.equal(env.calls().length, 0);
  assert.equal((await env.send({ op: 'last' })).result.state, 'done');
});

test('§5 の拒否はそれぞれの code で、承認の印を作らず何も実行しない', async (t) => {
  const env = makeEnv(t);
  const p = await env.plan('n8n.restart');
  const good = () => env.approve(p.params);
  const edit = (fn) => { const r = good(); fn(r); return r; };
  const other = generateKeyPairSync('ed25519').privateKey;
  const body = (r, fn) => { const b = JSON.parse(r.proof.body); fn(b); r.proof.body = JSON.stringify(b); };
  const cases = [
    ['bad_request', { ...good(), extra: 1 }],
    ['bad_task', edit((r) => { r.task.extra = 1; })],
    ['bad_proof', edit((r) => { r.proof.sig = 'x'; })],
    ['bad_proof', edit((r) => { r.proof = 'x'; })],
    ['not_fix_run', edit((r) => { r.task.intent = 'note.record'; })],
    ['bad_params', edit((r) => { r.task.params = { ...r.task.params, x: 1 }; })],
    ['bad_params', edit((r) => { r.task.params = { ...r.task.params, action: 'n8n.delete' }; })],
    ['bad_params', edit((r) => { r.task.params = { ...r.task.params, say: 'x' }; })],
    ['bad_params', edit((r) => { r.task.params = { ...r.task.params, plan: [r.task.params.plan] }; })],
    ['source_mismatch', edit((r) => { r.task.source = 'other'; })],
    ['source_not_allowed', env.approve(p.params, { task: { source: 'grok' } })],
    ['channel_not_allowed', env.approve(p.params, { channel: 'other-channel' })],
    ['business_not_allowed', env.approve(p.params, { task: { business: 'biz-z' } })],
    ['bad_body', edit((r) => { r.proof.body = '{}'; })],
    ['task_ref_mismatch', env.approve(p.params, { taskRef: `fix-${'0'.repeat(40)}` })],
    ['task_ref_mismatch', edit((r) => { r.task.params = { ...r.task.params, plan: flip(r.task.params.plan, 10) }; })],
    ['bad_signature', env.approve(p.params, { signingKey: other })],
    ['approval_not_signed', env.approve(p.params, { signingKey: null })],
    ['bad_signature', edit((r) => { r.proof.esig = `${flip(r.proof.esig.slice(0, 86), 5)}==`; })],
    ['bad_signature', edit((r) => { r.proof.body = r.proof.body.replace('n8n', 'n9n'); })],
    ['bad_signature', edit((r) => { r.proof.received_at -= 1; })],
    ['bad_signature', edit((r) => { r.proof.nonce = flip(r.proof.nonce, 0); })],
    ['bad_signature', edit((r) => body(r, (b) => { b.decision = 'reject'; }))],
    ['not_approved', env.approve(p.params, { decision: 'reject' })],
    ['approval_expired', env.approve(p.params, { receivedAt: Date.now() - 2 * 3_600_000 - 1000 })],
    ['approval_future', env.approve(p.params, { receivedAt: Date.now() + 6 * 60_000 })],
    // 署名は本物でも、中身や card が 1 字違えば通らない
    ['card_mismatch', (() => { const r = good(); return env.approve(p.params, { card: `${JSON.parse(r.proof.body).card} ` }); })()],
    ['confirm_mismatch', edit((r) => { r.task.params = { ...r.task.params, say: [`${r.task.params.say[0]}.`, ...r.task.params.say.slice(1)] }; })],
    ['confirm_mismatch', edit((r) => { r.task.business = BUSINESS; r.task.params = { ...r.task.params, action: 'n8n.recreate' }; })],
  ];
  for (const [code, req] of cases) {
    const r = await env.send(req);
    assert.deepEqual([r.ok, r.code], [false, code], `${code}: got ${r.code}`);
  }
  assert.equal(env.usedCount(), 0);
  assert.equal(env.calls('run').length, 0);
  // 全部の後でも本物の承認は通る
  assert.equal((await env.send(good())).code, 'done');
});

test('承認した中身が plan と違う・plan の file が書き換えられた・古い・無い', async (t) => {
  const env = makeEnv(t);
  const p = await env.plan('n8n.restart');
  const file = path.join(env.homeDir, 'plans', `${p.params.plan}.json`);
  const original = readFileSync(file, 'utf8');
  // 正しく署名されたが、say が保存した plan と違う
  const forged = { ...p.params, say: [...p.params.say.slice(1)] };
  assert.equal((await env.send(env.approve(forged))).code, 'plan_mismatch');
  assert.equal((await env.send(env.approve({ ...p.params, action: 'n8n.recreate' }))).code, 'plan_mismatch');
  writeFileSync(file, original.replace('a'.repeat(40), 'b'.repeat(40)));
  assert.equal((await env.send(env.approve(p.params))).code, 'plan_tampered');
  writeFileSync(file, original);
  const late = { now: () => Date.now() + 25 * 3_600_000 };
  assert.equal((await env.send(env.approve(p.params, { receivedAt: Date.now() + 25 * 3_600_000 }), late)).code, 'plan_expired');
  assert.equal((await env.send(env.approve({ ...p.params, plan: `fx-${'0'.repeat(40)}` }))).code, 'plan_not_found');
  assert.equal(env.usedCount(), 0);
});

test('state_changed と already_ok は承認を使わない', async (t) => {
  const env = makeEnv(t);
  const p = await env.plan('n8n.restart');
  const run = env.approve(p.params);
  env.vps({ fingerprint: 'b'.repeat(40) });
  assert.equal((await env.send(run)).code, 'state_changed');
  env.vps({ fingerprint: 'a'.repeat(40), status: { ...STATUS, verdict: 'healthy' } });
  assert.equal((await env.send(run)).code, 'already_ok');
  assert.equal(env.usedCount(), 0);
  env.vps({ status: STATUS });
  assert.equal((await env.send(run)).code, 'done');
  assert.equal(env.usedCount(), 2);
  assert.deepEqual(env.calls('run').map((c) => c.command), [`run n8n.restart ${'a'.repeat(40)} ${p.params.plan.slice(3)} was=down`]);
});

test('同じ承認を同時に 2 回：実行は 1 回だけ', async (t) => {
  const env = makeEnv(t);
  env.vps({ runDelayMs: 300 });
  const run = env.approve((await env.plan('n8n.recreate')).params);
  const codes = (await Promise.all([env.send(run), env.send(run)])).map((r) => r.code).sort();
  assert.equal(codes.filter((c) => c === 'done').length, 1, codes.join());
  assert.ok(codes.includes('busy') || codes.includes('approval_used'), codes.join());
  assert.equal(env.calls('run').length, 1);
});

test('カードが長さの決まりを越える plan は作らない・source と business は policy の物だけ', async (t) => {
  const env = makeEnv(t);
  const base = { op: 'plan', action: 'selftest', source: SOURCE, business: BUSINESS };
  assert.equal((await env.send({ ...base, source: 'grok' })).code, 'source_not_allowed');
  assert.equal((await env.send({ ...base, business: 'biz-z' })).code, 'business_not_allowed');
  assert.equal((await env.send({ ...base, action: 'vps.shell' })).code, 'bad_request');
  assert.equal((await env.send({ ...base, templates: {} })).code, 'bad_request');
  const p = await env.plan('selftest');
  assert.ok(approvalCard({ source: SOURCE, business: BUSINESS, intent: 'fix.run', params: p.params, class: 'human_required', content_digest: 'c'.repeat(64) }).includes('承認から 2 時間'));
});
