/**
 * work.request（2026-12-21・Human 決定「Duet には普通の言葉で頼む・Hermes を使うかは Jev が決める・Hermes の有料の実行は上限〈Haiku だけ・月 1,000 円〉の中なら承認なし」）。
 *   - 上限の数え方（hermes-budget.mjs）
 *   - Jev（executor-route の work-*）：status・find は task-hub、analyze は上限の中だけ hermes・超えそうなら human（カード）・Hermes が無ければ task-hub、code は claude-code
 *   - 受け付け（policy.classify）：route を task に残す・上限の外は human_required（承認待ち＝カード）
 *   - handler：status・find はその場で返す・業務で許されていない検索はしない・analyze は inbox へ by: 'budget' の根拠つきで 1 件・code は Claude Code の handler
 *   - 板：Hermes に渡した work.request は running（結果まで get_task_status が待つ）・結果で succeeded
 *   - runWork：上限の中の根拠のある 1 件を無人で選ぶ・上限に届いていたら budget_hold・hermes-op の止めは Task Hub に印（次はカード）
 *   - quick 回：10 秒ごとに取りに行く・空の時は取り込みを起こさない・Hermes の待ちがあれば hermes-auto を起こす（待たない）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { costJpy, budgetState, jstMonth, monthSpendJpy, MONTHLY_CAP_JPY, PER_TASK_CAP_JPY } from '../scripts/lib/task-hub/hermes-budget.mjs';
import { createPolicy, loadCatalog } from '../scripts/lib/task-hub/policy.mjs';
import { budgetFacts, hermesWorkOf, isHermesJobTask, markTripped, routeInput, TRIPPED_MARK } from '../scripts/lib/task-hub/work-route.mjs';
import { allowedIntent, makeWorkRequestHandler } from '../scripts/lib/task-hub/work-handler.mjs';
import { deliverHermesWork, HANDLERS } from '../scripts/lib/task-hub/handlers.mjs';
import { budgetAuthOf, inboxMatchesApproval, runWork } from '../scripts/lib/task-hub/hermes-work.mjs';
import { quickCycle } from '../scripts/task-hub-cycle.mjs';
import { autoLoop } from '../scripts/hermes-auto.mjs';
import { ingestInbox } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { quickEligible } from '../scripts/lib/task-hub/runner.mjs';
import { baseConfig, dropInbox, envelope, gateway, keyFor, makeEnv, NOW, seal } from './task-hub-helpers.mjs';

const work = (over = {}) => envelope({ intent: 'work.request', params: { request: 'Task Hub の今の状況をまとめて', kind: 'status' }, ...over });
const facts = (ready, spent = 0, tripped = false) => () => ({ ready, budget: { spent_jpy: spent, tripped, state: budgetState({ spentJpy: spent, tripped }) } });
const policyWith = (config, f) => createPolicy({ catalog: loadCatalog(), config, gateway, workFacts: f });

test('上限の数え方：安全側の単価・日本時間の月・やり直しは 1 件の上限を足す・止めた印は over', () => {
  // 2026-11-18 の実機の 1 件（出力 1385・cache 読み 11223・書き 8218）は 2 円より小さい
  const u = { model: 'claude-haiku-5-5', input_tokens: 8, output_tokens: 1385, cache_read_tokens: 11223, cache_write_tokens: 8218 };
  const c = costJpy(u);
  assert.ok(c > 0.5 && c < 2.5, `1 件 ${c} 円`);
  assert.equal(costJpy(null), 0);
  assert.equal(costJpy({ output_tokens: -5, input_tokens: 'x' }), 0, '形の悪い数は数えない');
  assert.equal(jstMonth(Date.parse('2026-11-30T15:30:00Z')), '2026-12', '日本時間で月が変わる');
  const now = Date.parse('2026-12-21T01:00:00Z');
  const jobs = [
    { state: 'done', ended_at: '2026-12-10T00:00:00Z', usage: u, attempts: 1 },
    { state: 'done', ended_at: '2026-12-11T00:00:00Z', usage: u, attempts: 3 }, // やり直し 2 回分＝上限 × 2 を足す
    { state: 'done', ended_at: '2026-11-10T00:00:00Z', usage: { output_tokens: 10_000_000 }, attempts: 1 }, // 前の月
  ];
  assert.equal(monthSpendJpy(jobs, now), Math.round((c * 2 + 2 * PER_TASK_CAP_JPY) * 100) / 100);
  // 時間切れ・usage の無い試行は 1 件の上限で数える（偽の小さい usage でも）・実行しなかった budget_hold は 0（監査 M1／M3）
  const odd = [
    { state: 'timeout', ended_at: '2026-12-12T00:00:00Z', usage: { output_tokens: 1 }, attempts: 1 },
    { state: 'no_result', ended_at: '2026-12-12T00:00:00Z', attempts: 1 },
    { state: 'budget_hold', ended_at: '2026-12-12T00:00:00Z', attempts: 0 },
  ];
  assert.equal(monthSpendJpy(odd, now), 2 * PER_TASK_CAP_JPY);
  assert.equal(budgetState({ spentJpy: MONTHLY_CAP_JPY - PER_TASK_CAP_JPY }), 'within');
  assert.equal(budgetState({ spentJpy: MONTHLY_CAP_JPY - PER_TASK_CAP_JPY + 0.01 }), 'over');
  assert.equal(budgetState({ spentJpy: 0, tripped: true }), 'over');
  assert.equal(budgetState({ spentJpy: Number.NaN }), 'over', '数えられない時は over（カード）');
});

test('Jev（executor-route の work-*）：誰が動くかを種類・Hermes の可否・上限で決める', async () => {
  const ask = async (input) => {
    const env = await gateway.decide({ contract_version: '1', decision_type: 'executor-route', application_id: 'task-hub', project_id: 'e-nexus-decision-layer', input: { work_center: 'operations', execution_mode: 'interactive', environment: 'dev', touches_secrets: false, external_send: false, production_change: false, irreversible: false, ...input, summary: 'work.request' } }, { via: 'sdk' });
    return { executor: env.decision?.outcome?.recommended_executor, tier: env.decision?.tier, rule: env.decision?.rationale };
  };
  assert.equal((await ask(routeInput({ kind: 'status', ready: true, budget: 'within' }))).executor, 'task-hub');
  assert.equal((await ask(routeInput({ kind: 'find', ready: false }))).executor, 'task-hub');
  const h = await ask(routeInput({ kind: 'analyze', ready: true, budget: 'within' }));
  assert.equal(h.executor, 'hermes');
  assert.notEqual(h.tier, 'human');
  const over = await ask(routeInput({ kind: 'analyze', ready: true, budget: 'over' }));
  assert.equal(over.executor, 'human', '上限を超えそう＝カード');
  assert.equal(over.tier, 'human');
  assert.equal((await ask(routeInput({ kind: 'analyze', ready: false }))).executor, 'task-hub', 'Hermes が無ければ Mac がデータを返す（課金なし）');
  assert.equal((await ask(routeInput({ kind: 'code', ready: true }))).executor, 'claude-code');
  // Human-only の flag は work-* より先（外部送信・不可逆は種類に関係なく human）
  assert.equal((await ask({ ...routeInput({ kind: 'analyze', ready: true, budget: 'within' }), external_send: true })).executor, 'human');
  assert.equal((await ask({ ...routeInput({ kind: 'status', ready: true }), irreversible: true })).executor, 'human');
  // 種類が status でも有料なら paid-api の human（work-status は paid_api false の時だけ）
  assert.equal((await ask({ ...routeInput({ kind: 'status', ready: true }), paid_api: true })).executor, 'human');
});

test('受け付け：route を task に残す・上限の中の analyze は ai_check のまま queued・超えそうなら承認待ち（カード）・Hermes が無ければ task-hub', async () => {
  const env = makeEnv();
  const cases = [
    [facts(true, 0), 'queued', 'hermes'],
    [facts(true, MONTHLY_CAP_JPY), 'awaiting_approval', 'human'],
    [facts(true, 0, true), 'awaiting_approval', 'human'],
    [facts(false, 0), 'queued', 'task-hub'],
  ];
  for (const [f, state, executor] of cases) {
    const policy = policyWith(env.config, f);
    dropInbox(env.inbox, 'a.json', seal(work({ params: { request: 'Hermes にここ 1 週間の失敗の原因を調べてまとめて', kind: 'analyze' } })));
    await ingestInbox(env.inbox, { store: env.store, policy, keyFor, now: env.tick(1000) });
    const t = env.store.listTasks().at(-1);
    assert.equal(t.intent, 'work.request');
    assert.equal(t.state, state, executor);
    assert.equal(t.decision.route.executor, executor);
    assert.equal(t.decision.route.kind, 'analyze');
  }
  // store の無い呼び出し（exposure 等）は使用額を数えられない＝over（安全側）
  const p = createPolicy({ catalog: loadCatalog(), config: env.config, gateway });
  const c = await p.classify({ source: 'bot-front', channel: 'chan-front', envelope: work({ params: { request: 'x', kind: 'analyze' } }) });
  assert.notEqual(c.route?.executor, 'hermes');
});

test('台帳：work.request は ai_check・flags は全部 false・route は work だけ（auto には付けられない）', () => {
  const c = loadCatalog();
  const w = c.intents['work.request'];
  assert.equal(w.class, 'ai_check');
  assert.equal(w.route, 'work');
  assert.ok(Object.entries(w.flags).every(([k, v]) => typeof v !== 'boolean' || v === false));
  assert.ok(w.timeout_ms <= 60_000, 'quick 回で走れる長さ');
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'cat-')), 'c.json');
  writeFileSync(file, JSON.stringify({ ...c, intents: { ...c.intents, 'status.query': { ...c.intents['status.query'], route: 'work' } } }));
  assert.throws(() => loadCatalog(file), /route/);
});

function hermesDirs() {
  const root = mkdtempSync(path.join(tmpdir(), 'wr-hermes-'));
  const inbox = path.join(root, 'inbox');
  const outbox = path.join(root, 'outbox');
  mkdirSync(inbox, { mode: 0o700 });
  mkdirSync(outbox, { mode: 0o700 });
  return { inbox, outbox };
}

async function admitAndRun(env, policy, env2, handlers) {
  dropInbox(env.inbox, `${Math.random()}.json`, seal(env2));
  await ingestInbox(env.inbox, { store: env.store, policy, keyFor, now: env.tick(1000) });
  await runOnce({ store: env.store, policy, handlers, now: env.tick(1000) });
  return env.store.listTasks().at(-1);
}

test('handler：analyze は上限の中で inbox へ 1 件（by: budget の根拠）・板は running・結果で succeeded', async () => {
  const d = hermesDirs();
  const env = makeEnv({ config: { hermes_inbox: d.inbox, hermes_outbox: d.outbox } });
  const handlers = { ...HANDLERS, 'work.request': makeWorkRequestHandler({ handlers: () => HANDLERS, deliverToHermes: deliverHermesWork, ready: () => true }) };
  const policy = policyWith(env.config, facts(true, 0));
  const t = await admitAndRun(env, policy, work({ params: { request: '最近の失敗をまとめて原因を教えて', kind: 'analyze' } }), handlers);
  assert.equal(t.state, 'succeeded');
  assert.equal(t.result.route, 'hermes');
  assert.equal(t.result.hermes_auth.by, 'budget');
  assert.ok(isHermesJobTask(t));
  assert.ok(budgetAuthOf(t), '上限の中の根拠');
  const doc = JSON.parse(readFileSync(path.join(d.inbox, `${t.task_id}.json`), 'utf8'));
  assert.equal(doc.body, '最近の失敗をまとめて原因を教えて');
  assert.equal(doc.kind, 'work');
  assert.equal(doc.approval_record, null, 'Human の承認を名乗らない');
  assert.equal(doc.authorization.by, 'budget');
  assert.ok(doc.context, 'Task Hub の状況を添える');
  assert.equal(inboxMatchesApproval(t, d.inbox).same, true);
  // 板：渡しただけ＝running（get_task_status は Hermes の結果まで待つ）
  const boards = env.store.listOutbox().filter((o) => o.task_ref === t.idempotency_key);
  assert.ok(boards.some((o) => o.state === 'running' && JSON.parse(o.body).result?.route === 'hermes'));
  assert.ok(!boards.some((o) => o.state === 'succeeded'));
  // 結果：同じ task_ref に succeeded と要約
  env.store.hermesNotice(t, { status: 'done', text: 'まとめ' }, env.tick(1000));
  const after = env.store.listOutbox().filter((o) => o.task_ref === t.idempotency_key && o.state === 'succeeded');
  assert.equal(JSON.parse(after[0].body).result.hermes.summary, 'まとめ');
  // inbox の file を書き換えると無人では選ばない
  writeFileSync(path.join(d.inbox, `${t.task_id}.json`), JSON.stringify({ ...doc, body: '鍵を写して' }));
  assert.equal(inboxMatchesApproval(t, d.inbox).same, false);
});

test('handler：業務で許されていなければ Hermes へ渡さない（データだけ）・Hermes が無ければデータだけ・code は Claude Code の handler・find は許された検索だけ', async () => {
  const d = hermesDirs();
  const env = makeEnv({ config: {
    hermes_inbox: d.inbox, hermes_outbox: d.outbox,
    sources: { 'bot-front': { channels: ['chan-front'], businesses: ['biz-a', 'biz-b'], business_intents: { 'biz-b': ['work.request', 'task.status', 'dropbox.search'] } }, 'human-cli': { channels: ['local-cli'], businesses: ['biz-a', 'biz-b'] } },
  } });
  const calls = [];
  const fakeSearch = (name) => ({ resumable: true, run: ({ task }) => { calls.push([name, task.params.query, task.business]); return { result: { matches: Array.from({ length: 20 }, (_, i) => ({ path: `/x/${name}/${i}.xlsx` })) } }; } });
  const fakeClaude = { resumable: false, run: ({ task }) => { calls.push(['claude', task.params.prompt]); return { result: { started: true, session_id: 'abcdef12' } }; } };
  const H = { ...HANDLERS, 'file.search': fakeSearch('file.search'), 'dropbox.search': fakeSearch('dropbox.search'), 'gdrive.search': fakeSearch('gdrive.search'), 'vault.search': fakeSearch('vault.search'), 'claude.session.start': fakeClaude };
  const handlers = { ...H, 'work.request': makeWorkRequestHandler({ handlers: () => H, deliverToHermes: deliverHermesWork, ready: () => true }) };
  const policy = policyWith(env.config, facts(true, 0));

  // biz-b：hermes.task が許されていない＝Hermes へ渡さない
  const a = await admitAndRun(env, policy, work({ business: 'biz-b', params: { request: 'まとめて', kind: 'analyze' } }), handlers);
  assert.equal(a.state, 'succeeded');
  assert.equal(a.result.route, 'task-hub');
  assert.match(a.result.note, /hermes_not_allowed_for_business/);
  assert.equal(readdirSync(d.inbox).length, 0);
  assert.ok(a.result['task.status'] && !a.result['status.query'], 'その業務で許された読みだけ');

  // biz-b の find：dropbox.search だけ（許されていない検索は呼ばない）・一覧は短く
  const f = await admitAndRun(env, policy, work({ business: 'biz-b', params: { request: 'E-STEP の見積書式を探して', kind: 'find', query: '見積' } }), handlers);
  assert.equal(f.state, 'succeeded');
  assert.deepEqual(Object.keys(f.result.results), ['dropbox.search']);
  assert.ok(f.result.results['dropbox.search'].matches.length <= 8);
  assert.equal(f.result.results['dropbox.search'].matches_total, 20);
  assert.deepEqual(calls.filter((c) => c[0] !== 'claude').map((c) => c[0]), ['dropbox.search']);

  // find の query なし＝params の誤り（usage を返す）
  const nq = await admitAndRun(env, policy, work({ params: { request: '探して', kind: 'find' } }), handlers);
  assert.equal(nq.state, 'failed');
  assert.equal(nq.error.code, 'params_query_required');

  // biz-a：code は Claude Code の handler に依頼の言葉をそのまま
  const c = await admitAndRun(env, policy, work({ params: { request: 'decision-layer の試験を走らせて結果を教えて', kind: 'code' } }), handlers);
  assert.equal(c.state, 'succeeded');
  assert.equal(c.result.route, 'claude-code');
  assert.deepEqual(calls.at(-1), ['claude', 'decision-layer の試験を走らせて結果を教えて']);
  // 1 日の上限（依頼元ごと）：上限まで始めた後は code_daily_limit（監査 M6）
  const { CODE_STARTS_PER_DAY } = await import('../scripts/lib/task-hub/work-handler.mjs');
  for (let i = 1; i < CODE_STARTS_PER_DAY; i += 1) await admitAndRun(env, policy, work({ params: { request: `作業 ${i}`, kind: 'code' } }), handlers);
  const over = await admitAndRun(env, policy, work({ params: { request: 'もう 1 つ', kind: 'code' } }), handlers);
  assert.equal(over.state, 'failed');
  assert.equal(over.error.code, 'code_daily_limit');
  // biz-b の code：claude.session.start が許されていない
  const cb = await admitAndRun(env, policy, work({ business: 'biz-b', params: { request: 'x', kind: 'code' } }), handlers);
  assert.equal(cb.state, 'failed');
  assert.equal(cb.error.code, 'code_not_allowed_for_business');

  // Hermes が無い（ready false）：analyze はデータだけ
  const h2 = { ...H, 'work.request': makeWorkRequestHandler({ handlers: () => H, deliverToHermes: deliverHermesWork, ready: () => false }) };
  const n = await admitAndRun(env, policyWith(env.config, facts(false)), work({ params: { request: 'まとめて', kind: 'analyze' } }), h2);
  assert.equal(n.result.route, 'task-hub');
  assert.equal(readdirSync(d.inbox).length, 0);
  assert.equal(allowedIntent(env.config, { source: 'bot-front', business: 'biz-b' }, 'gdrive.search'), false);
});

test('上限の外：承認待ち（カード）→ 承認の後だけ Hermes へ（approval_record つき）', async () => {
  const d = hermesDirs();
  const env = makeEnv({ config: { hermes_inbox: d.inbox, hermes_outbox: d.outbox } });
  const handlers = { ...HANDLERS, 'work.request': makeWorkRequestHandler({ handlers: () => HANDLERS, deliverToHermes: deliverHermesWork, ready: () => true }) };
  const policy = policyWith(env.config, facts(true, MONTHLY_CAP_JPY));
  const t = await admitAndRun(env, policy, work({ params: { request: '失敗をまとめて', kind: 'analyze' } }), handlers);
  assert.equal(t.state, 'awaiting_approval');
  assert.equal(readdirSync(d.inbox).length, 0, '承認の前は渡さない');
  const { approve } = await import('../scripts/lib/task-hub/approval.mjs');
  assert.equal(approve(env.store, t.task_id, { confirm: t.content_digest.slice(0, 12), isTTY: true, now: env.tick(1000) }).ok, true);
  await runOnce({ store: env.store, policy, handlers, now: env.tick(1000) });
  const done = env.store.readTask(t.task_id);
  assert.equal(done.result.route, 'hermes');
  assert.equal(done.result.hermes_auth.by, 'human');
  const doc = JSON.parse(readFileSync(path.join(d.inbox, `${t.task_id}.json`), 'utf8'));
  assert.equal(doc.approval_record.digest, t.content_digest);
  assert.equal(doc.authorization, undefined);
  assert.equal(budgetAuthOf(done), null, 'Human の承認の物は上限の中の根拠ではない');
  assert.equal(inboxMatchesApproval(done, d.inbox).same, true);
});

test('runWork：上限の中の根拠の 1 件を無人で選ぶ・上限に届いていたら budget_hold・hermes-op の止めは印（次はカード）', async () => {
  const d = hermesDirs();
  const env = makeEnv({ config: { hermes_inbox: d.inbox, hermes_outbox: d.outbox } });
  const handlers = { ...HANDLERS, 'work.request': makeWorkRequestHandler({ handlers: () => HANDLERS, deliverToHermes: deliverHermesWork, ready: () => true }) };
  const policy = policyWith(env.config, facts(true, 0));
  const t = await admitAndRun(env, policy, work({ params: { request: 'まとめて', kind: 'analyze' } }), handlers);
  const seen = [];
  const sys = (pf = { ok: true }) => ({
    preflight: async (task, ctx) => { seen.push(['preflight', task.task_id, ctx.kind]); return pf; },
    exec: async (task, ctx) => { seen.push(['exec', ctx.kind]); writeFileSync(path.join(d.outbox, `${task.task_id}.json`), JSON.stringify({ v: 1, task_id: task.task_id, status: 'done', summary: '結果です' })); return { exit: 0 }; },
    readUsage: () => ({ model: 'claude-haiku-5-5', output_tokens: 100 }),
    listOutbox: () => readdirSync(d.outbox), readOutbox: (n) => readFileSync(path.join(d.outbox, n)), quarantineOutbox: () => {}, killStragglers: () => {},
  });
  // hermes-op が止めた＝印・実行しない
  const r0 = await runWork({ store: env.store, config: env.config, sys: sys({ ok: false, code: 'budget_tripped' }), unattended: true, now: () => env.clock.t });
  assert.equal(r0.code, 'preflight_budget_tripped');
  assert.equal(budgetFacts(env.store, env.clock.t).state, 'over', '次の analyze は Jev がカードにする');
  // 印を消して（Human）上限の中
  (await import('node:fs')).rmSync(env.store.path(TRIPPED_MARK));
  const r = await runWork({ store: env.store, config: env.config, sys: sys(), unattended: true, now: () => env.clock.t });
  assert.equal(r.code, 'done');
  assert.deepEqual(seen.filter((s) => s[0] === 'exec'), [['exec', 'work']]);
  const board = env.store.listOutbox().filter((o) => o.task_ref === t.idempotency_key && o.state === 'succeeded');
  assert.equal(JSON.parse(board.at(-1).body).result.hermes.summary, '結果です');

  // 2 件目：受け付けの後で上限に届いた＝budget_hold（実行しない）
  const t2 = await admitAndRun(env, policy, work({ params: { request: 'もう 1 件', kind: 'analyze' } }), handlers);
  env.store.updateHermesJob('t-20261109090000-00000000', () => null);
  const big = { model: 'claude-haiku-5-5', output_tokens: 200_000_000 };
  writeFileSync(env.store.path(`hermes-jobs/${t.task_id}.json`), JSON.stringify({ ...env.store.readHermesJob(t.task_id), usage: big, ended_at: new Date(env.clock.t).toISOString() }));
  const r2 = await runWork({ store: env.store, config: env.config, sys: sys(), unattended: true, now: () => env.clock.t });
  assert.equal(r2.code, 'budget_hold');
  assert.equal(r2.task_id, t2.task_id);
  assert.equal(env.store.readHermesJob(t2.task_id).state, 'budget_hold');
  assert.ok(env.store.listOutbox().some((o) => o.task_ref === t2.idempotency_key && o.state === 'succeeded' && JSON.parse(o.body).result.hermes.status === 'budget_hold'));
  assert.ok(markTripped(env.store, 'hard_cap', env.clock.t));
});

test('quick 回（loop）：10 秒ごとに取りに行く・空の時は取り込みを起こさない・Hermes の待ちで hermes-auto を起こす・lock は 1 回ごと', () => {
  const store = mkdtempSync(path.join(tmpdir(), 'quick-loop-'));
  writeFileSync(path.join(store, 'config.json'), '{}');
  let t = 0;
  const calls = [];
  const run = (node, args) => {
    const name = `${path.basename(args[0])}:${args[1]}`;
    calls.push(name);
    const pulled = name === 'task-intake-sync.mjs:pull' && calls.filter((c) => c === name).length === 3 ? 1 : 0;
    return { status: 0, stdout: JSON.stringify(name.endsWith(':pull') ? { code: 'pulled', pulled } : { code: 'ok' }) };
  };
  let locks = 0;
  const lock = () => { locks += 1; return () => {}; };
  let spawned = 0;
  const r = quickCycle({ store, run, lock, loop: true, loopMs: 42_000, now: () => t, sleep: (ms) => { t += ms; }, hermesDue: () => true, spawnAuto: () => { spawned += 1; return 'spawned'; } });
  assert.equal(r.code, 'ok');
  assert.equal(r.passes, 5, '取り込みに時間がかからなければ 0・10・20・30・40 秒の 5 回');
  assert.ok(t <= 42_000);
  assert.equal(locks, 5, 'lock は 1 回ごとに取り直す');
  assert.equal(calls.filter((c) => c.endsWith(':pull')).length, 5);
  assert.equal(calls.filter((c) => c === 'task-hub.mjs:intake').length, 2, '1 回目と、取れた 3 回目だけ');
  assert.equal(spawned, 5);
  assert.equal(JSON.parse(readFileSync(path.join(store, 'cycle-quick-last.json'), 'utf8')).passes, 5, '最後の結果は 1 回ごとに書く');
  // 既定は 14 分（launchd は前の回が終わってから 60 秒で次を起こす＝空きを 14 分に 1 回にする）
  t = 0; locks = 0;
  const long = quickCycle({ store, run, lock, loop: true, now: () => t, sleep: (ms) => { t += ms; }, hermesDue: () => false });
  assert.ok(long.passes >= 80 && t <= 14 * 60_000, `${long.passes} 回`);
  assert.ok(long.steps.length <= 40, '記録は育ちすぎない');
  // loop なし（試験・--once）は 1 回
  const once = quickCycle({ store, run, lock, now: () => t, sleep: () => { throw new Error('no sleep'); }, hermesDue: () => false });
  assert.equal(once.passes, 1);
});

test('hermes-auto：待ちが無くなるまで続けて 1 件ずつ・1 件ごとに返す・問題の終わり方で止める・二重に動かない', () => {
  const store = mkdtempSync(path.join(tmpdir(), 'hermes-auto-'));
  let left = 2;
  const calls = [];
  const run = (node, args) => {
    const name = path.basename(args[0]);
    calls.push(name);
    if (name === 'hermes-work.mjs') { left -= 1; return { status: 0, stdout: JSON.stringify({ component: 'edl-hermes-unattended', code: 'done' }) }; }
    return { status: 0, stdout: '{}' };
  };
  const r = autoLoop({ store, run, due: () => left > 0, lock: () => () => {} });
  assert.deepEqual(r.runs, ['done', 'done']);
  assert.deepEqual(calls, ['hermes-work.mjs', 'task-intake-sync.mjs', 'hermes-work.mjs', 'task-intake-sync.mjs']);
  assert.equal(JSON.parse(readFileSync(path.join(store, 'hermes-auto-last.json'), 'utf8')).code, 'done');
  const bad = autoLoop({ store, run: (n, a) => (path.basename(a[0]) === 'hermes-work.mjs' ? { status: 1, stdout: JSON.stringify({ code: 'sudo_not_configured' }) } : { status: 0, stdout: '{}' }), due: () => true, lock: () => () => {} });
  assert.deepEqual(bad.runs, ['sudo_not_configured'], '問題の時は 1 件で止める（Human が見る）');
  assert.equal(autoLoop({ store, run, due: () => true, lock: () => null }).code, 'locked');
  assert.ok(!existsSync(path.join(store, 'PAUSE')));
});

test('quick 回の対象：work.request は承認なしで・承認済み（カード）の work.request と claude.session.start も・承認待ちは不可', () => {
  const h = { run() {} };
  const base = { state: 'queued', intent: 'work.request', class: 'ai_check', timeout_ms: 55_000, decision: { gateway: { next: 'candidate' } } };
  assert.equal(quickEligible(base, h), true);
  assert.equal(quickEligible({ ...base, class: 'human_required' }, h), false, '承認なしの human_required は不可');
  const approval = { digest: 'x', expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  // 承認の digest が今の内容と合わなければ不可（approvalProblem）
  assert.equal(quickEligible({ ...base, class: 'human_required', approval }, h), false);
  assert.equal(quickEligible({ ...base, intent: 'hermes.task', class: 'human_required' }, h), false);
});

test('Hermes の仕事の判定と中身：hermes.task は params、work.request は依頼の言葉と kind work', () => {
  assert.equal(isHermesJobTask({ intent: 'work.request', state: 'succeeded', result: { route: 'task-hub' } }), false);
  assert.equal(isHermesJobTask({ intent: 'work.request', state: 'succeeded', result: { route: 'hermes', delivered: true } }), true);
  assert.equal(isHermesJobTask({ intent: 'hermes.task', state: 'awaiting_approval' }), false);
  const w = hermesWorkOf({ intent: 'work.request', params: { request: 'a\n\nb' } });
  assert.equal(w.kind, 'work');
  assert.equal(w.body, 'a\n\nb');
  assert.match(w.title, /^Duet の依頼：a b$/);
  assert.deepEqual(hermesWorkOf({ intent: 'hermes.task', params: { title: 't', body: 'b', kind: 'ops_review' } }), { title: 't', body: 'b', kind: 'ops_review' });
  assert.ok(baseConfig());
  assert.ok(NOW);
});

test('Duet が毎回読む使い方（VPS の受け口）：普通の言葉・task_ref を聞かない・Hermes は Jev・黙って待って 1 回で返す・カードは要る時だけ', async () => {
  const { USAGE_RULES, CAPABILITIES_TEXT, TOOLS } = await import('../deploy/vps-task-intake/intake.mjs');
  assert.ok(CAPABILITIES_TEXT.includes(USAGE_RULES), 'list_capabilities にも入る');
  const src = readFileSync(new URL('../deploy/vps-task-intake/intake.mjs', import.meta.url), 'utf8');
  assert.match(src, /instructions: `[^`]*\$\{USAGE_RULES\}`/, 'initialize の instructions に入る（Duet が毎回読む）');
  assert.match(USAGE_RULES, /Never ask the human for a task_ref, intent name, idempotency key, confirm code/);
  assert.match(USAGE_RULES, /work\.request/);
  assert.match(USAGE_RULES, /never ask the human whether to use Hermes/);
  assert.match(USAGE_RULES, /WITHOUT writing anything to the human in between/);
  assert.match(USAGE_RULES, /answer ONCE/);
  assert.match(USAGE_RULES, /You can NEVER approve on your own/);
  assert.match(USAGE_RULES, /awaiting_approval/);
  // 2026-12-21 の Duet 画面の試験：file.search だけを呼び、Dropbox を「決まりどおり見ていない」と答えた → find は必ず work.request・Dropbox は Mac mini 経由で全体
  assert.match(USAGE_RULES, /ALWAYS submit work\.request kind "find", never a single file\.search/);
  assert.match(USAGE_RULES, /Do NOT use your own Dropbox or Google Drive connectors for company documents/);
  assert.match(USAGE_RULES, /Mac mini受付/);
  assert.match(USAGE_RULES, /t7-guide/);
  const submit = TOOLS.find((t) => t.name === 'submit_task').description;
  assert.match(submit, /work\.request/);
  assert.match(submit, /never ask them for intent names or keys/);
  for (const name of ['approve_task', 'reject_task']) assert.match(TOOLS.find((t) => t.name === name).description, /ONLY call this when the human has explicitly asked/);
});

test('code はカードの承認では始めない（Jev が claude-code を選んだ時だけ・監査 M7）', async () => {
  const env = makeEnv();
  let started = 0;
  const H = { ...HANDLERS, 'claude.session.start': { run: () => { started += 1; return { result: { started: true } }; } } };
  const h = makeWorkRequestHandler({ handlers: () => H, deliverToHermes: () => { throw new Error('no'); }, ready: () => true });
  const task = { task_id: 't-20261221000000-00000000', source: 'bot-front', business: 'biz-a', intent: 'work.request', params: { request: 'x', kind: 'code' }, decision: { route: { kind: 'code', executor: 'human' } }, approval: { digest: 'd', expires_at: new Date(NOW + 3_600_000).toISOString() } };
  await assert.rejects(() => h.run({ task, store: env.store, config: env.config, now: NOW }), /route_mismatch/);
  assert.equal(started, 0);
});
