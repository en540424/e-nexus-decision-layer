/**
 * 決まった直しの Task Hub の側（2026-12-23・docs/repair.md §3・§9・§12）。実行役は偽物・鍵は試験の中で作る一時の物。通信なし・sudo なし。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approve, confirmCodeOf } from '../scripts/lib/task-hub/approval.mjs';
import { approvalCard, approvalNotice } from '../scripts/lib/task-hub/approval-card.mjs';
import { contentDigest } from '../scripts/lib/task-hub/envelope.mjs';
import { createFixClient, FIX_OP, parseReply } from '../scripts/lib/task-hub/fix-client.mjs';
import { createFixHandlers, readPhoneTemplates } from '../scripts/lib/task-hub/fix-handlers.mjs';
import { HANDLERS } from '../scripts/lib/task-hub/handlers.mjs';
import { ingestRecord, submitLocal } from '../scripts/lib/task-hub/intake.mjs';
import { createPolicy, loadCatalog, validateConfig } from '../scripts/lib/task-hub/policy.mjs';
import { quickEligible, runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { capabilitiesFor } from '../scripts/lib/task-hub/snapshot.mjs';
import { FIX_CARD_HEAD, FIX_REF_RE, openRecord, sealApproval, sealRecord, signApproval, verifyApprovalEsig } from '../scripts/lib/task-hub/wire.mjs';
import { main } from '../scripts/task-hub.mjs';
import { KEY_A, NOW, envelope, gateway, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const CFG = { card_approval: { enabled: true, sources: ['bot-front'] } };
const HOUR = 3_600_000;
const PLAN = `fx-${'ab'.repeat(20)}`;
const REF = `fix-${'ab'.repeat(20)}`;
const SAY = ['n8n を起動し直します。', '1 分ほど電話 AI が応答しません。'];
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const cardOf = (source, business, params) => approvalCard({ source, business, intent: 'fix.run', params, class: 'human_required', content_digest: contentDigest({ source, business, intent: 'fix.run', params }) });

/** 偽の実行役：plan のカードの指紋は本物と同じ関数で作り、run は受け取った物を覚える */
function fakeFixer({ say = SAY, plan = PLAN, replies = {} } = {}) {
  const calls = [];
  return {
    calls,
    async call(req) {
      calls.push(req);
      const key = req.op === 'check' ? `check:${req.what}` : req.op;
      if (replies[key]) return typeof replies[key] === 'function' ? replies[key](req) : replies[key];
      if (req.op === 'plan') {
        const params = { action: req.action, plan, say };
        return { ok: true, code: 'ok', params, card_sha256: sha(cardOf(req.source, req.business, params)) };
      }
      if (req.op === 'run') return { ok: true, code: 'done', result: { lines: ['起動し直しました'] } };
      if (req.op === 'last') return { ok: true, code: 'ok', result: { plan: PLAN, action: 'n8n.restart', state: 'done', lines: [] } };
      return { ok: true, code: 'ok', result: { verdict: 'healthy' } };
    },
  };
}

function setup({ fixer = fakeFixer(), config = {} } = {}) {
  const env = makeEnv({ config: { ...CFG, ...config } });
  env.fixer = fixer;
  env.handlers = { ...HANDLERS, ...createFixHandlers({ client: fixer, makePolicy: (c) => createPolicy({ config: c, gateway }) }) };
  return env;
}
const cleanup = (env) => rmSync(env.root, { recursive: true, force: true });
const ingest = (env, rec) => ingestRecord(rec, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
const go = (env, over = {}) => runOnce({ store: env.store, policy: env.policy, handlers: env.handlers, config: env.config, now: () => env.clock.t, ...over });
const submit = (env, intent, params, over = {}) => ingest(env, seal(envelope({ intent, params, ...over }), { received_at: env.clock.t }));
const byKey = (env, key) => env.store.findByKey('bot-front', key);
const board = (env, key) => env.store.listOutbox().filter((o) => o.task_ref === key).sort((a, b) => a.updated_at - b.updated_at).map((o) => ({ ...o, body: JSON.parse(o.body) })).at(-1);

async function prepared(env, action = 'n8n.restart') {
  const r = await submit(env, 'fix.prepare', { action });
  assert.equal(r.state, 'queued', JSON.stringify(r));
  await go(env);
  return { prepare: env.store.readTask(r.task_id), run: byKey(env, REF) };
}
function approvalRec(env, task, { decision = 'approve', key = privateKey, card = approvalCard(task), received_at = env.clock.t } = {}) {
  const body = JSON.stringify({ v: 1, task_ref: task.idempotency_key, decision, confirm_code: confirmCodeOf(task), card });
  return sealApproval(KEY_A, { channel: 'chan-front', source: 'bot-front', received_at, body }, { signingKey: key });
}

test('台帳：fix.* の class・期限・hub_only・再試行なし。新しい key は範囲の外を拒む', () => {
  const c = loadCatalog();
  assert.equal(c.intents['fix.check'].class, 'auto');
  assert.equal(c.intents['fix.prepare'].class, 'auto');
  const run = c.intents['fix.run'];
  assert.deepEqual([run.class, run.hub_only, run.max_attempts, run.approval_ttl_minutes, run.awaiting_ttl_minutes, run.card_approval], ['human_required', true, 1, 120, 1440, true]);
  for (const k of ['fix.check', 'fix.prepare', 'fix.run']) assert.ok(c.intents[k].timeout_ms <= 60_000, k);
  const dir = mkdtempSync(path.join(tmpdir(), 'fix-cat-'));
  for (const bad of [{ approval_ttl_minutes: 4 }, { approval_ttl_minutes: 1441 }, { awaiting_ttl_minutes: 10_081 }, { hub_only: 'yes' }]) {
    const copy = structuredClone(c);
    Object.assign(copy.intents['fix.run'], bad);
    const f = path.join(dir, 'c.json');
    writeFileSync(f, JSON.stringify(copy));
    assert.throws(() => loadCatalog(f), /intents catalog invalid/, JSON.stringify(bad));
  }
  rmSync(dir, { recursive: true, force: true });
  assert.throws(() => validateConfig({ sources: {}, businesses: [], fix: { kit_dir: 'relative' } }), /fix/);
});

test('通し：fix.prepare → 承認待ちの fix.run とカード → 署名つきの承認 → 実行役に proof がそのまま渡る → 結果', async () => {
  const env = setup();
  const { prepare, run } = await prepared(env);
  assert.equal(prepare.state, 'succeeded', JSON.stringify(prepare.error));
  assert.equal(prepare.result.task_ref, REF);
  assert.match(prepare.result.next, /get_task_status/);
  assert.match(REF, FIX_REF_RE);
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(run.max_attempts, 1);
  const shown = board(env, REF).body.approval;
  assert.equal(shown.card, approvalCard(run));
  assert.match(shown.how, /verbatim/);
  const rows = shown.card.split('\n');
  assert.deepEqual(rows.slice(0, 3), [`${FIX_CARD_HEAD}本番を変える`, `・${SAY[0]}`, `・${SAY[1]}`]);
  assert.ok(rows[3].startsWith('何を：'));
  assert.equal(rows.at(-1), '期限：承認から 2 時間');
  assert.ok(!shown.card.includes('"say"') && shown.card.includes(`"plan": "${PLAN}"`), 'say は上に出すので JSON には繰り返さない');

  const rec = approvalRec(env, run);
  const r = await ingest(env, rec);
  assert.equal(r.ok, true, JSON.stringify(r));
  const approved = byKey(env, REF);
  assert.deepEqual(approved.approval.proof, { channel: 'chan-front', source: 'bot-front', received_at: rec.received_at, nonce: rec.nonce, body: rec.body, esig: rec.esig });
  assert.equal(Date.parse(approved.approval.expires_at), rec.received_at + 2 * HOUR);
  assert.equal(quickEligible(approved, env.handlers['fix.run']), Date.parse(approved.approval.expires_at) > Date.now());
  await go(env);
  const done = byKey(env, REF);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(done.result.done, true);
  const call = env.fixer.calls.find((c) => c.op === 'run');
  assert.deepEqual(call.task, { source: 'bot-front', business: 'biz-a', intent: 'fix.run', params: run.params });
  assert.deepEqual(call.proof, approved.approval.proof);
  assert.ok(verifyApprovalEsig(publicKey, call.proof));

  // 二重の承認は何も動かさない
  env.tick(1000);
  const again = await ingest(env, approvalRec(env, run));
  assert.equal(again.ok, true);
  await go(env);
  assert.equal(env.fixer.calls.filter((c) => c.op === 'run').length, 1);
  cleanup(env);
});

test('署名が無い承認・端末の承認では実行しない。却下はできる', async () => {
  const env = setup();
  const { run } = await prepared(env);
  const r = await ingest(env, approvalRec(env, run, { key: null }));
  assert.deepEqual([r.ok, r.code], [false, 'approval_not_signed']);
  assert.equal(byKey(env, REF).state, 'awaiting_approval');
  assert.equal(board(env, REF).body.approval_error, 'approval_not_signed');
  const t = approve(env.store, run.task_id, { confirm: confirmCodeOf(run), isTTY: true, now: env.clock.t });
  assert.deepEqual(t, { ok: false, code: 'fix_run_card_only' });
  const out = [];
  const code = await main(['approve', run.task_id, '--confirm', confirmCodeOf(run), '--store', env.store.path('.')], { out: (s) => out.push(s), err: (s) => out.push(s), isTTY: true, now: env.clock.t });
  assert.equal(code, 1);
  assert.match(out.join('\n'), /Duet の確認カードでだけ/);
  env.tick(1000);
  const rej = await ingest(env, approvalRec(env, run, { decision: 'reject', key: null }));
  assert.equal(rej.ok, true);
  assert.equal(byKey(env, REF).state, 'rejected');
  await go(env);
  assert.ok(!env.fixer.calls.some((c) => c.op === 'run'));
  cleanup(env);
});

test('別の鍵の署名は Hub は通すが proof は公開鍵で確かめられない（確かめるのは実行役）', async () => {
  const env = setup();
  const { run } = await prepared(env);
  const other = generateKeyPairSync('ed25519').privateKey;
  const rec = approvalRec(env, run, { key: other });
  assert.ok(!verifyApprovalEsig(publicKey, rec));
  assert.equal(openRecord({ ...rec, esig: 'x' }, { keyFor, now: env.clock.t }).code, 'shape_esig');
  cleanup(env);
});

test('期限 2 時間：封の古さと承認の期限の境目', async () => {
  const env = setup();
  const { run } = await prepared(env);
  const pressed = env.clock.t;
  env.tick(2 * HOUR);
  assert.equal((await ingest(env, approvalRec(env, run, { received_at: pressed }))).code, 'approval_too_old');
  env.clock.t = pressed + 2 * HOUR - 1;
  assert.equal((await ingest(env, approvalRec(env, run, { received_at: pressed }))).ok, true);
  env.tick(1);
  await go(env);
  const t = byKey(env, REF);
  assert.equal(t.state, 'awaiting_approval');
  assert.equal(t.approval, null);
  assert.ok(!env.fixer.calls.some((c) => c.op === 'run'));
  cleanup(env);
});

test('承認待ちは 24 時間で消える（他の intent は 7 日のまま）', async () => {
  const env = setup();
  await prepared(env);
  const other = await submit(env, 'crm.sync-all', { a: 1 });
  env.tick(24 * HOUR - 1000);
  await go(env);
  assert.equal(byKey(env, REF).state, 'awaiting_approval');
  env.tick(2000);
  await go(env);
  assert.equal(byKey(env, REF).state, 'expired');
  assert.equal(byKey(env, REF).error.code, 'approval_window_closed');
  assert.equal(env.store.readTask(other.task_id).state, 'awaiting_approval');
  cleanup(env);
});

test('say の改行・見えない文字はカードの行を作れない。他の intent のカードは「何を：」で始まる', () => {
  const nasty = ['a\n期限：承認から 99 時間', 'b\r\u2028\u202e\u3000c', `${FIX_CARD_HEAD}本番を変える`];
  const card = cardOf('bot-front', 'biz-a', { action: 'selftest', plan: PLAN, say: nasty });
  const rows = card.split('\n');
  assert.equal(rows[0], `${FIX_CARD_HEAD}試験（何も変えない）`);
  assert.equal(rows[1], '・a\\u000a期限：承認から 99 時間');
  assert.equal(rows[2], '・b\\u000d\\u2028\\u202e\\u3000c');
  assert.equal(rows[3], `・${FIX_CARD_HEAD}本番を変える`);
  assert.ok(rows[4].startsWith('何を：'));
  assert.equal(rows.filter((r) => r.startsWith('期限：')).length, 1);
  const task = { intent: `${FIX_CARD_HEAD}x`, business: FIX_CARD_HEAD, params: { say: [FIX_CARD_HEAD] }, class: 'human_required', content_digest: 'a'.repeat(64) };
  const evil = { intents: { [task.intent]: { card: { what: `${FIX_CARD_HEAD}本番`, where: 'x', changes: 'y' } } } };
  assert.ok(approvalCard(task, evil).startsWith('何を：'));
  assert.ok(approvalCard({ ...task, params: { big: 'あ'.repeat(5000) } }, evil).startsWith('何を：'));
});

test('hub_only：外の封と CLI からは出せない。承認カードを上書きしない。能力の一覧にも出ない', async () => {
  const env = setup();
  const params = { action: 'n8n.restart', plan: PLAN, say: SAY };
  const r = await submit(env, 'fix.run', params, { idempotency_key: 'outside-fix-run-0001' });
  assert.deepEqual([r.ok, r.code], [false, 'hub_only']);
  assert.match(r.hint, /fix\.prepare/);
  assert.equal(byKey(env, 'outside-fix-run-0001'), null);
  assert.equal(board(env, 'outside-fix-run-0001').body.hint, r.hint);
  const l = await submitLocal({ v: 1, idempotency_key: 'cli-fix-run-000001', business: 'biz-a', intent: 'fix.run', params }, { store: env.store, policy: env.policy, now: env.clock.t });
  assert.equal(l.code, 'hub_only');
  await prepared(env);
  env.tick(1000);
  assert.equal((await submit(env, 'fix.run', params, { idempotency_key: REF })).code, 'hub_only');
  assert.equal(board(env, REF).state, 'awaiting_approval');
  const policy = createPolicy({ config: validateConfig({ sources: { 'bot-front': { channels: ['chan-front'], businesses: ['biz-a'], intents: ['fix.check', 'fix.prepare', 'fix.run'] } }, businesses: ['biz-a'] }), gateway });
  assert.deepEqual(capabilitiesFor(policy, 'bot-front', 'biz-a').map((c) => c.intent), ['fix.check', 'fix.prepare']);
  cleanup(env);
});

test('fix.prepare：カードが違う・文が整えで変わる・断り・カード承認が無い → 承認待ちを作らない', async () => {
  const bad = async (fixer, config, check) => {
    const env = setup({ fixer, config });
    const { prepare, run } = await prepared(env);
    assert.equal(run, null);
    check(prepare);
    cleanup(env);
  };
  await bad(fakeFixer({ replies: { plan: (q) => ({ ok: true, code: 'ok', params: { action: q.action, plan: PLAN, say: SAY }, card_sha256: 'f'.repeat(64) }) } }), {}, (t) => assert.equal(t.error.code, 'fixer_outdated'));
  await bad(fakeFixer({ say: ['全角１２３'] }), {}, (t) => assert.equal(t.error.code, 'say_not_stable'));
  for (const code of ['no_changes', 'plan_needs_human', 'human_required', 'plan_too_large']) {
    await bad(fakeFixer({ replies: { plan: { ok: false, code, say: ['理由の文'] } } }), {}, (t) => { assert.equal(t.state, 'succeeded'); assert.deepEqual([t.result.created, t.result.code, t.result.say], [false, code, ['理由の文']]); });
  }
  await bad(fakeFixer(), { card_approval: { enabled: false, sources: ['bot-front'] } }, (t) => assert.equal(t.error.code, 'card_approval_disabled'));
});

test('fix.run の返事：実行中は done と言わない・断りと失敗は expected で 1 回だけ・返事なしは不明', async () => {
  for (const [reply, state, code] of [
    [{ ok: true, code: 'running' }, 'succeeded', null],
    [{ ok: false, code: 'state_changed' }, 'failed', 'state_changed'],
    [{ ok: false, code: 'failed' }, 'failed', 'fix_failed'],
    [{ ok: false, code: 'fixer_timeout' }, 'failed', 'fix_result_unknown'],
  ]) {
    const env = setup({ fixer: fakeFixer({ replies: { run: reply, last: { ok: true, code: 'none', result: null } } }) });
    const { run } = await prepared(env);
    await ingest(env, approvalRec(env, run));
    await go(env);
    const t = byKey(env, REF);
    assert.deepEqual([t.state, t.error?.code ?? null, t.attempts], [state, code, 1], reply.code);
    if (reply.code === 'running') { assert.equal(t.result.done, false); assert.match(t.result.next, /NOT finished/); }
    assert.equal(env.store.breakerCount(), 0);
    cleanup(env);
  }
});

const ID8 = PLAN.slice(3, 11);
test('時間切れの fix.run：last を 1 回だけ聞き、同じ plan の時だけ結果にする。失敗にも ID と実行役の行が届く', async () => {
  const rec = (over) => ({ ok: true, code: 'ok', result: { plan: PLAN, action: 'n8n.restart', state: 'done', started_at: '2026-12-23T05:05:00.000Z', lines: ['行A'], ...over } });
  for (const [last, state, code] of [
    [rec({}), 'succeeded', null],
    [rec({ state: 'running' }), 'succeeded', null],
    [rec({ state: 'failed' }), 'failed', 'fix_failed'],
    [rec({ plan: `fx-${'cd'.repeat(20)}` }), 'failed', 'fix_result_unknown'],
    [{ ok: true, code: 'none', result: null }, 'failed', 'fix_result_unknown'],
    [{ ok: false, code: 'fixer_timeout' }, 'failed', 'fix_result_unknown'],
  ]) {
    const env = setup({ fixer: fakeFixer({ replies: { run: { ok: false, code: 'fixer_timeout' }, last } }) });
    const { run } = await prepared(env);
    await ingest(env, approvalRec(env, run));
    env.tick(1000);
    await go(env);
    const t = byKey(env, REF);
    assert.deepEqual([t.state, t.error?.code ?? null], [state, code], JSON.stringify(last));
    assert.equal(env.fixer.calls.filter((c) => c.op === 'last').length, 1);
    if (state === 'succeeded') {
      assert.equal(t.result.plan_id, ID8);
      assert.equal(t.result.done, last.result.state === 'done');
      assert.ok(t.result.say[0].includes(ID8) && t.result.say.includes('行A'));
      if (!t.result.done) assert.match(t.result.next, new RegExp(`${ID8}.*did NOT run`));
    } else {
      const hint = board(env, REF).body.hint;
      assert.ok(hint.includes(ID8) && hint.includes('この承認の直しは動いていません'), hint);
      assert.equal(hint.includes('行A'), code === 'fix_failed');
    }
    cleanup(env);
  }
});

test('実行役の断り・失敗の行は hint で届く（300 字まで）。fix.check last は開始の時刻（日本時間）と ID を必ず言う', async () => {
  const env = setup({ fixer: fakeFixer({ replies: {
    run: { ok: false, code: 'failed', result: { plan: PLAN, state: 'failed', lines: ['起動の命令が失敗しました', 'あ'.repeat(200), 'い'.repeat(200)] } },
    last: { ok: true, code: 'ok', result: { plan: PLAN, action: 'n8n.restart', state: 'done', started_at: '2026-12-19T16:07:00.000Z', lines: [] } },
  } }) });
  const { run } = await prepared(env);
  await ingest(env, approvalRec(env, run));
  env.tick(1000);
  await go(env);
  const hint = board(env, REF).body.hint;
  assert.ok(hint.includes(ID8) && hint.includes('起動の命令が失敗しました') && hint.length <= 300, hint);
  const r = await submit(env, 'fix.check', { what: 'last' });
  await go(env);
  assert.equal(env.store.readTask(r.task_id).result.say[0], `最後の直し（n8n.restart・ID ${ID8}・12月20日 1時07分 開始）：終わりました`);
  cleanup(env);
});

test('missing はカードを勧めない。plan_needs_human は実行役の文をそのまま返し、Windows の手順が要ると伝える', async () => {
  const say = ['プログラムの変更が 2 か所あります。カードでは出せません。', 'Windows の手順で行ってください。'];
  const env = setup({ fixer: fakeFixer({ replies: { plan: { ok: false, code: 'plan_needs_human', say }, 'check:vps': { ok: true, code: 'ok', result: { verdict: 'missing' } } } }) });
  const c = await submit(env, 'fix.check', { what: 'vps' });
  await go(env);
  const check = env.store.readTask(c.task_id).result;
  assert.match(check.next, /no repair card.*Claude Code/s);
  assert.ok(!check.next.includes('n8n.recreate'));
  const { prepare, run } = await prepared(env);
  assert.equal(run, null);
  assert.deepEqual(prepare.result.say, say);
  assert.match(prepare.result.next, /Windows procedure/);
  cleanup(env);
});

test('途中で止まった fix.run は stopped（もう一度動かさない）', async () => {
  const env = setup();
  const { run } = await prepared(env);
  await ingest(env, approvalRec(env, run));
  env.store.transition(run.task_id, 'running', { patch: { attempts: 1, lease_until: new Date(env.clock.t + 1000).toISOString() }, at: env.clock.t });
  env.tick(5000);
  await go(env);
  assert.equal(byKey(env, REF).state, 'stopped');
  assert.ok(!env.fixer.calls.some((c) => c.op === 'run'));
  cleanup(env);
});

test('fix.check：部分は独立・平易な文・n8n が落ちていれば直しを勧める。実行役が無ければ fixer_not_installed', async () => {
  const fixer = fakeFixer({ replies: { 'check:vps': { ok: true, code: 'ok', result: { verdict: 'notready', outside: { openai: false, discord: true } } }, 'check:phone': { ok: false, code: 'fixer_timeout' } } });
  const env = setup({ fixer });
  const r = await submit(env, 'fix.check', {});
  assert.equal(r.state, 'queued');
  await go(env);
  const t = env.store.readTask(r.task_id);
  assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
  const say = t.result.say.join('\n');
  assert.match(say, /まだ応答しません/);
  assert.match(say, /openai/);
  assert.match(say, /最後の直し/);
  assert.match(say, /電話 AI：確かめられませんでした/);
  assert.match(say, /ひな形の場所が設定されていません/);
  assert.match(t.result.next, /n8n\.restart/);
  cleanup(env);

  const none = setup({ fixer: createFixClient({ exists: () => false }) });
  for (const [intent, params] of [['fix.check', {}], ['fix.prepare', { action: 'selftest' }]]) {
    const s = await submit(none, intent, params);
    await go(none);
    assert.equal(none.store.readTask(s.task_id).error.code, 'fixer_not_installed', intent);
    assert.match(board(none, none.store.readTask(s.task_id).idempotency_key).body.next.text, /実行役/);
  }
  cleanup(none);
});

test('fix.check：実行役の返事の形（failures・probe・drift）を読める。全部の差分（privateDetail）は依頼元へ出さない', async () => {
  const kit = mkdtempSync(path.join(tmpdir(), 'fix-kit-'));
  mkdirSync(path.join(kit, 'n8n', 'generated'), { recursive: true });
  mkdirSync(path.join(kit, 'n8n', 'config'), { recursive: true });
  writeFileSync(path.join(kit, 'n8n/generated/manifest.json'), JSON.stringify({ workflows: [{ name: 'wf-a', file: 'a.json' }] }));
  writeFileSync(path.join(kit, 'n8n/generated/a.json'), '{}');
  writeFileSync(path.join(kit, 'n8n/config/overrides.json'), '{"values":{}}');
  const fixer = fakeFixer({ replies: {
    'check:failures': { ok: true, code: 'ok', result: { hours: 24, failures: [{ workflow: 'wf-a', node: 'STT', status: 'error', code: '429', at: '2026-12-23 01:00:00' }], unread: 0 } },
    'check:phone': { ok: true, code: 'ok', result: { ok: true, problems: [] } },
    'check:drift': { ok: true, code: 'ok', result: { ok: true, drift: true, count: 1, say: [], privateDetail: 'SECRET-DIFF' } },
  } });
  const env = setup({ fixer, config: { fix: { kit_dir: kit } } });
  for (const [what, re] of [['failures', /wf-a／STT：429/], ['phone', /流れは動いています[\s\S]*違いがあります（流れ 1 本）/]]) {
    const r = await submit(env, 'fix.check', { what });
    await go(env);
    const t = env.store.readTask(r.task_id);
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    assert.match(t.result.say.join('\n'), re);
    assert.ok(!JSON.stringify(t.result).includes('SECRET-DIFF'));
  }
  assert.ok(fixer.calls.find((c) => c.what === 'drift').templates.templates['wf-a']);
  await prepared(env, 'phone.rollback');
  assert.equal(fixer.calls.find((c) => c.op === 'plan').templates, undefined);
  rmSync(kit, { recursive: true, force: true });
  cleanup(env);
});

test('fix-client：呼び方は固定・返事は確かめる・投げない', async () => {
  let seen;
  const client = (out) => createFixClient({ exists: (f) => f === FIX_OP, spawner: async (o) => { seen = o; return out; } });
  const ok = await client({ status: 0, stdout: JSON.stringify({ ok: true, code: 'ok', result: { t: `a\u001b[31m\u202e${'x'.repeat(900)}` } }) }).call({ op: 'last' });
  assert.deepEqual([seen.cmd, seen.args, Object.keys(seen.env).sort(), seen.input], ['/usr/bin/sudo', ['-n', '-u', 'enexus-fixer', FIX_OP], ['LANG', 'PATH'], '{"op":"last"}']);
  assert.ok(ok.ok && ok.result.t.length <= 500 && !/[\u001b\u202e]/.test(ok.result.t));
  assert.equal((await client({ status: 0, stdout: 'not json' }).call({})).code, 'fixer_reply_invalid');
  assert.equal((await client({ status: 1, stdout: '', stderr: 'sudo: a password is required' }).call({})).code, 'fixer_not_installed');
  assert.equal((await client({ status: 1, stdout: '' }).call({})).code, 'failed');
  assert.equal((await client({ timedOut: true }).call({})).code, 'fixer_timeout');
  assert.equal((await createFixClient({ exists: () => true, spawner: async () => { throw new Error('boom'); } }).call({})).code, 'failed');
  assert.equal(parseReply(JSON.stringify({ ok: true, code: 'ok', params: { action: 'selftest', plan: PLAN, say: ['a\nb'] } })), null);
  assert.equal(parseReply(JSON.stringify({ ok: true, code: 'BAD CODE' })), null);
});

test('電話 AI のひな形：kit の中だけ・symlink は読まない', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fix-kit-'));
  mkdirSync(path.join(dir, 'n8n', 'generated'), { recursive: true });
  mkdirSync(path.join(dir, 'n8n', 'config'), { recursive: true });
  const put = (rel, v) => writeFileSync(path.join(dir, rel), JSON.stringify(v));
  put('n8n/generated/manifest.json', { manifestVersion: 1, workflows: [{ name: 'wf-a', file: 'a.json' }] });
  put('n8n/generated/a.json', { name: 'wf-a', nodes: [] });
  put('n8n/config/overrides.json', { values: {} });
  const config = { fix: { kit_dir: dir } };
  assert.deepEqual(Object.keys(readPhoneTemplates(config).templates), ['wf-a']);
  put('n8n/generated/manifest.json', { manifestVersion: 1, workflows: [{ name: 'wf-a', file: '../config/overrides.json' }] });
  assert.throws(() => readPhoneTemplates(config), { code: 'kit_manifest_invalid' });
  put('n8n/generated/manifest.json', { manifestVersion: 1, workflows: [{ name: 'wf-a', file: 'link.json' }] });
  symlinkSync(path.join(dir, 'n8n', 'generated', 'a.json'), path.join(dir, 'n8n', 'generated', 'link.json'));
  assert.throws(() => readPhoneTemplates(config), { code: 'kit_unreadable' });
  rmSync(dir, { recursive: true, force: true });
});

test('今までの intent のカードは 1 字も変わらない（HEAD の approval-card.mjs と比べる）', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = mkdtempSync(path.join(tmpdir(), 'fix-golden-'));
  const lib = path.join(dir, 'scripts', 'lib', 'task-hub');
  mkdirSync(lib, { recursive: true });
  mkdirSync(path.join(dir, 'policies', 'safety'), { recursive: true });
  writeFileSync(path.join(lib, 'approval-card.mjs'), execFileSync('git', ['-C', root, 'show', 'HEAD:scripts/lib/task-hub/approval-card.mjs']));
  for (const f of ['approval.mjs', 'envelope.mjs', 'wire.mjs']) copyFileSync(path.join(root, 'scripts', 'lib', 'task-hub', f), path.join(lib, f));
  copyFileSync(path.join(root, 'policies', 'safety', 'human-only.json'), path.join(dir, 'policies', 'safety', 'human-only.json'));
  const before = await import(pathToFileURL(path.join(lib, 'approval-card.mjs')).href);
  const catalog = loadCatalog();
  const intents = [...Object.keys(catalog.intents).filter((i) => !i.startsWith('fix.')), 'crm.sync-all'];
  for (const intent of intents) {
    for (const params of [{}, { text: 'x\n\u202ey', n: [1, 2] }, { big: 'あ'.repeat(5000) }]) {
      const task = { source: 'bot-front', business: 'biz-a', intent, params, class: 'human_required', state: 'awaiting_approval', content_digest: 'c'.repeat(64) };
      assert.equal(approvalCard(task, catalog), before.approvalCard(task, catalog), intent);
      assert.deepEqual(approvalNotice(task, catalog), before.approvalNotice(task, catalog), intent);
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test('wire：esig は承認の封だけ・どの項目を変えても合わない', () => {
  const base = { channel: 'chan-front', source: 'bot-front', received_at: NOW, body: '{"a":1}' };
  const rec = sealApproval(KEY_A, base, { signingKey: privateKey });
  assert.equal(openRecord(rec, { keyFor, now: NOW }).record.esig, rec.esig);
  assert.ok(verifyApprovalEsig(publicKey, rec));
  for (const over of [{ channel: 'chan-research' }, { source: 'bot-research' }, { received_at: NOW + 1 }, { nonce: '0'.repeat(32) }, { body: '{"a":2}' }]) assert.ok(!verifyApprovalEsig(publicKey, { ...rec, ...over }), JSON.stringify(over));
  assert.equal(sealApproval(KEY_A, base).esig, undefined);
  assert.equal(openRecord({ ...sealRecord(KEY_A, base), esig: rec.esig }, { keyFor, now: NOW }).code, 'unknown_field');
  assert.throws(() => signApproval(publicKey, rec));
});
