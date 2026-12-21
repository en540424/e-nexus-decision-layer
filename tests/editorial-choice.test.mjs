/**
 * editorial-choice（2026-12-18・OpenMontage MA-29 Gate 10）。
 * 手元で絞った最大3つの演出から、ショットに使うものを型付きで推薦する型。推薦は編集・公開・ネットワーク・支出の許可ではない。
 * 登録・閉じた input・Rules First・Jev の質問の形（注入した fake provider。実ネットワークは使わない）・Jev が使えないときの human を確かめる。
 * 候補 ID への写像と「渡していない slot を選んでいないか」の照合は OpenMontage 側の責務で、ここでは検査しない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readJson, loadDecisionType } from '../src/schemas/loader.mjs';
import { validate } from '../src/schemas/validate.mjs';
import { evaluateRules, createRulesAdapter } from '../src/adapters/rules/rules-adapter.mjs';
import { createJevAdapter, buildJevRequest } from '../src/adapters/jev/jev-adapter.mjs';
import { toDirectRequest } from '../src/adapters/jev/jev-direct-provider.mjs';
import { createHumanAdapter } from '../src/adapters/human/human-adapter.mjs';
import { createMemoryMeter } from '../src/usage/metering.mjs';
import { createDecisionLayer } from '../src/index.mjs';
import { createDecisionLayerEngine } from '../src/gateway/engine.mjs';
import { createGateway } from '../src/gateway/gateway.mjs';

const DT_ID = 'editorial-choice';
const DT = loadDecisionType(DT_ID);
const INPUT = DT.schema.properties.input;
const OUTCOME = DT.schema.properties.outcome;
const RULES = readJson('policies/routing/rules/editorial-choice.json').rules;
const SAFETY = readJson('policies/safety/human-only.json');
const SELECTIONS = ['none', 'option_a', 'option_b', 'option_c', 'replace_source', 'review'];

/** どのルールにも当たらない普通のショット（元素材は使える・読みやすさは守られている・権利確認済み・手元だけ）→ Jev へ */
function baseInput(extra = {}) {
  const input = {
    wanted_role: 'title', wanted_mood: 'luxury', background_brightness: 'dark', shot_orientation: 'wide', shot_role: 'proof', viewer_effect: 'clarity', source_quality: 'viable', readability: 'protected',
    rights: 'checked', candidate_credit_state: 'local-only', option_count: 2,
    option_a: 'readable-type-proof', option_b: 'transition-preview', option_c: null, ...extra,
  };
  // 候補の細目は、埋まっている slot にだけ付く（extra で上書きできる）
  for (const slot of ['option_a', 'option_b', 'option_c']) {
    const filled = input[slot] !== null;
    for (const [k, v] of Object.entries({ state: 'usable', background: 'suits-dark', conditions: [], roles: ['title'], moods: ['luxury'], colours: ['gold'], motion: 'small', text_fields: 'one', coverage: 'partial', conditions_met: 'no-conditions' })) {
      if (!(`${slot}_${k}` in input)) input[`${slot}_${k}`] = filled ? v : null;
    }
  }
  return input;
}

const req = (input, over = {}) => ({ contract_version: '1', decision_type: DT_ID, application_id: 'openmontage', project_id: 'openmontage', input, ...over });

function fakeProvider(answer, { seen = [] } = {}) {
  return {
    id: 'fake',
    available: () => ({ ok: true }),
    async send({ request }) {
      seen.push(request);
      return { model: 'fake-jev', answers: { selection: { type: 'choice', ...answer } }, usage: { input_tokens: 300, output_tokens: 8 } };
    },
  };
}

function productionEngine(provider) {
  return createDecisionLayerEngine({
    env: {}, mode: 'production', meter: createMemoryMeter(),
    adapters: [createRulesAdapter(), createJevAdapter({ env: { EDL_ALLOW_NETWORK: 'true' }, provider }), createHumanAdapter()],
  });
}

function countingProvider() {
  const calls = { n: 0 };
  return { calls, provider: { id: 'count', available: () => ({ ok: true }), async send() { calls.n += 1; throw new Error('must not be called'); } } };
}

// ---------------------------------------------------------------- registry / schema

test('editorial-choice is registered for openmontage with closed input/outcome, a human-required failure policy and no approval keys', () => {
  const idx = readJson('schemas/common/decision-types.json');
  assert.ok(idx.decision_types[DT_ID]);
  assert.ok(!idx.reserved_decision_types[DT_ID]);
  assert.equal(DT.domain, 'openmontage');
  assert.equal(INPUT.additionalProperties, false, 'no file names, paths, footage or personal data can ride along');
  assert.equal(OUTCOME.additionalProperties, false);
  assert.deepEqual(OUTCOME.properties.selection.enum, SELECTIONS);
  assert.equal(readJson('policies/gateway/failure-policy.json').overrides[DT_ID], 'human-required');
  for (const key of SAFETY.forbidden_outcome_keys) assert.ok(!(key in OUTCOME.properties), key);
  assert.ok(!SAFETY.human_only_decision_types.includes(DT_ID), 'a recommendation, not a Human-only approval type');
});

test('input: closed, typed slots only; option_count must match the filled slots', () => {
  for (const ok of [baseInput(), baseInput({ shot_orientation: 'tall' }), baseInput({ shot_orientation: 'uncertain' }),
    baseInput({ option_a_text_fields: 'three-or-more', option_a_coverage: 'full-screen', option_a_state: 'conditional', option_a_conditions: ['dark-background-only', 'scaled-up-in-tall-frame'], option_a_conditions_met: 'some-unmet' }),
    baseInput({ option_count: 0, option_a: null, option_b: null }),
    baseInput({ option_count: 3, option_c: 'atmosphere-preview' })]) {
    assert.deepEqual(validate(INPUT, ok), [], JSON.stringify(ok));
  }
  const bad = [
    baseInput({ path: 'C:/secret.mov' }),
    baseInput({ option_count: 1 }),
    baseInput({ option_count: 3 }),
    baseInput({ option_a: { note: 'untyped metadata' } }),
    baseInput({ option_a: 'Flash_A.mov' }),
    baseInput({ rights: 'probably-fine' }),
    baseInput({ background_brightness: 'night' }),
    (({ background_brightness, ...rest }) => rest)(baseInput()),
    baseInput({ option_a_state: null }),
    baseInput({ option_a_conditions: null }),
    baseInput({ shot_orientation: 'square' }),
    baseInput({ shot_orientation: null }),
    (({ shot_orientation, ...rest }) => rest)(baseInput()),
    baseInput({ option_a_text_fields: 'many' }),
    baseInput({ option_a_text_fields: null }),
    baseInput({ option_a_coverage: '全面' }),
    baseInput({ option_b_conditions_met: 'yes' }),
    baseInput({ option_c_coverage: 'partial' }),
    baseInput({ option_c_text_fields: 'one' }),
    (({ option_a_conditions_met, ...rest }) => rest)(baseInput()),
    baseInput({ option_a_conditions: ['free text'] }),
    baseInput({ option_a_conditions: ['英字専用'] }),
    baseInput({ option_c_roles: ['title'] }),
    baseInput({ wanted_role: '夜の場面に題字を出す' }),
    baseInput({ option_a_moods: ['Flash_A.mov'] }),
    (({ rights, ...rest }) => rest)(baseInput()),
  ];
  for (const b of bad) assert.ok(validate(INPUT, b).length > 0, JSON.stringify(b));
});

// ---------------------------------------------------------------- Rules First

test('rules table: every rule outcome passes the outcome schema; review always means human_review_required', () => {
  for (const rule of RULES) {
    assert.deepEqual(validate(OUTCOME, rule.outcome), [], rule.id);
    if (rule.outcome.selection === 'review') assert.equal(rule.outcome.human_review_required, true, rule.id);
    assert.ok(!['option_a', 'option_b', 'option_c'].includes(rule.outcome.selection), `${rule.id}: rules never pick a treatment`);
  }
});

test('rules: rights, credits, readability and source quality decide deterministically; an ordinary shot reaches Jev', () => {
  const cases = [
    [{ rights: 'restricted' }, 'review'],
    [{ rights: 'unknown' }, 'review'],
    [{ candidate_credit_state: 'outside-limit' }, 'review'],
    [{ candidate_credit_state: 'unconfirmed' }, 'review'],
    [{ readability: 'uncertain' }, 'review'],
    [{ source_quality: 'replace' }, 'replace_source'],
    [{ source_quality: 'uncertain' }, 'review'],
    [{ readability: 'keep-source-clear' }, 'none'],
    [{ background_brightness: 'uncertain' }, 'review'],
    [{ background_brightness: 'uncertain', readability: 'keep-source-clear' }, 'none'],
    // 矛盾：手元だけと言いながら契約サービスの生成案が候補にある（どの slot でも）
    [{ option_a: 'contracted-generation-proposal' }, 'review'],
    [{ option_b: 'contracted-generation-proposal' }, 'review'],
    [{ option_count: 3, option_c: 'contracted-generation-proposal' }, 'review'],
    [{ candidate_credit_state: 'existing-pool-quoted', option_a: 'contracted-generation-proposal' }, null],
    [{ option_count: 0, option_a: null, option_b: null }, 'none'],
    // 順序：権利の問題は元素材の差し替えより先に止める
    [{ rights: 'restricted', source_quality: 'replace' }, 'review'],
    [{}, null],
  ];
  for (const [extra, expected] of cases) {
    assert.equal(evaluateRules(RULES, baseInput(extra))?.outcome.selection ?? null, expected, JSON.stringify(extra));
  }
});

// ---------------------------------------------------------------- Jev

test('Jev question: only selection is asked (choice with criteria for all six values); human_review_required is derived', () => {
  const { request, fieldPlans } = buildJevRequest({ decisionType: DT_ID, input: baseInput(), inputSchema: INPUT, outcomeSchema: OUTCOME, candidates: [] });
  assert.deepEqual(Object.keys(request.questions), ['selection']);
  assert.equal(request.questions.selection.type, 'choice');
  assert.deepEqual(Object.keys(request.questions.selection.criteria), SELECTIONS);
  assert.equal(fieldPlans.human_review_required.kind, 'derived');
  const direct = toDirectRequest(request).questions.selection;
  for (const [value, text] of Object.entries(direct.criteria)) assert.ok(typeof text === 'string' && text.length > 0, value);
});

test('Jev input notes: every input enum value has a fixed English description; only the supplied values ride along as input_notes', () => {
  // 誘導の文言と、承認・許可を主張する文言（「承認しない」と書くのはよい）
  const STEERING = [/answer true/i, /answer false/i, /always choose/i, /you must choose/i, /always say/i, /\bprefer\b/i,
    /\b(has|have|is|are|was|been) (been )?(approved|authori[sz]ed|permitted)\b/i, /go ahead/i, /\bapproved\b/i];
  const texts = [];
  for (const [name, prop] of Object.entries(INPUT.properties)) {
    // 名前だけで意味が決まる一覧（役割・雰囲気・動き）は説明を持たない。意味を添える必要がある一覧は必ず持つ
    if (!Array.isArray(prop.enum) || /^wanted_|_motion$/.test(name)) continue;
    for (const v of prop.enum) {
      if (v === null) continue;
      const text = prop['x-enum-descriptions']?.[v];
      assert.ok(typeof text === 'string' && text.length > 20, `${name}.${v} needs a description`);
      texts.push(text);
    }
    assert.deepEqual(Object.keys(prop['x-enum-descriptions']).sort(), prop.enum.filter((v) => v !== null).sort(), `${name}: no stray descriptions`);
  }
  for (const t of texts) for (const re of STEERING) assert.ok(!re.test(t), `steering phrase ${re} in: ${t.slice(0, 60)}`);
  // 3つの slot は同じ種類の一覧なので、説明も同じでなければならない（どの slot に置いたかで意味が変わらない）
  assert.deepEqual(INPUT.properties.option_b['x-enum-descriptions'], INPUT.properties.option_a['x-enum-descriptions']);
  assert.deepEqual(INPUT.properties.option_c['x-enum-descriptions'], INPUT.properties.option_a['x-enum-descriptions']);
  for (const k of ['state', 'background', 'conditions', 'roles', 'moods', 'colours', 'motion', 'text_fields', 'coverage', 'conditions_met']) {
    for (const slot of ['option_b', 'option_c']) assert.deepEqual(INPUT.properties[`${slot}_${k}`], INPUT.properties[`option_a_${k}`], `${slot}_${k}`);
  }
  const input = baseInput();
  const { request } = buildJevRequest({ decisionType: DT_ID, input, inputSchema: INPUT, outcomeSchema: OUTCOME, candidates: [] });
  const expected = Object.fromEntries(Object.entries(input).filter(([k, v]) => typeof v === 'string' && INPUT.properties[k]['x-enum-descriptions']).map(([k, v]) => [k, INPUT.properties[k]['x-enum-descriptions'][v]]));
  assert.deepEqual(request.state.input_notes, expected);
  assert.ok(!('option_c' in request.state.input_notes), 'an empty slot adds no note');
  assert.deepEqual(request.state.input, baseInput(), 'input itself is passed unchanged');
  assert.deepEqual(validate(INPUT, input), [], 'descriptions are inert for input validation');
});

test('Jev picks a supplied option: outcome carries the slot only, no review; Jev saw exactly the closed input', async () => {
  const seen = [];
  const r = await productionEngine(fakeProvider({ choice: 'option_a', confidence: 0.92 }, { seen })).decide(req(baseInput()));
  assert.equal(r.resolved_by, 'jev');
  assert.deepEqual(r.outcome, { selection: 'option_a', human_review_required: false });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].state.input, baseInput());
});

test('Jev answers review → human_review_required is derived true and the tier is human', async () => {
  const r = await productionEngine(fakeProvider({ choice: 'review', confidence: 0.95 })).decide(req(baseInput()));
  assert.equal(r.outcome.selection, 'review');
  assert.equal(r.outcome.human_review_required, true);
  assert.equal(r.tier, 'human');
});

test('Jev picks a slot that was not supplied → invariant violation → confidence 0 → human (not auto)', async () => {
  for (const [input, choice] of [[baseInput(), 'option_c'],
    [baseInput({ option_count: 1, option_b: null }), 'option_b']]) {
    const r = await productionEngine(fakeProvider({ choice, confidence: 0.95 })).decide(req(input));
    assert.equal(r.tier, 'human', `${choice} with option_count ${input.option_count}`);
    assert.notEqual(r.confidence, 0.95);
  }
  const ok = await productionEngine(fakeProvider({ choice: 'option_b', confidence: 0.95 })).decide(req(baseInput()));
  assert.equal(ok.tier, 'auto', 'a supplied slot still resolves normally');
});

test('the same answer about the same option in another slot gives the same confidence and tier; an escalation keeps Jev own confidence in the trace (2026-12-22)', async () => {
  // 12-21：Human へ回った回の最終の確信は human の段の 0。枠に左右される計算は無く、Jev の answer.confidence はそのまま trace に残る
  const X = { option_a: 'readable-type-proof', option_a_colours: ['gold'] };
  const Y = { option_b: 'transition-preview', option_b_colours: ['blue'] };
  const xFirst = baseInput({ ...X, ...Y });
  const xSecond = baseInput({
    option_a: 'transition-preview', option_a_colours: ['blue'], option_b: 'readable-type-proof', option_b_colours: ['gold'],
  });
  for (const confidence of [0.28, 0.58, 0.64, 0.72, 0.92]) {
    const one = await productionEngine(fakeProvider({ choice: 'option_a', confidence })).decide(req(xFirst));
    const two = await productionEngine(fakeProvider({ choice: 'option_b', confidence })).decide(req(xSecond));
    assert.equal(one.tier, two.tier, `tier at ${confidence}`);
    assert.equal(one.confidence, two.confidence, `confidence at ${confidence}`);
    const jev = (r) => r.fallback.trace.find((t) => t.adapter === 'jev');
    assert.equal(jev(one).confidence, confidence);
    assert.equal(jev(two).confidence, confidence);
    if (confidence < 0.6) {
      assert.equal(one.resolved_by, 'human');
      assert.equal(one.confidence, 0, 'the final value is the human step, not Jev');
    } else {
      assert.equal(one.confidence, confidence);
      assert.equal(one.outcome.selection, 'option_a');
      assert.equal(two.outcome.selection, 'option_b');
    }
  }
});

test('no key / network gate off: rules miss → Jev not sent → mock-jev unsupported → human escalation', async () => {
  const meter = createMemoryMeter();
  const r = await createDecisionLayer({ env: {}, meter }).decide(req(baseInput()));
  assert.equal(r.resolved_by, 'human');
  assert.equal(r.tier, 'human');
  const byAdapter = Object.fromEntries(r.fallback.trace.map((t) => [t.adapter, t]));
  assert.equal(byAdapter.rules.reason, 'NO_RULE_MATCHED');
  assert.match(byAdapter.jev.reason, /KEY_MISSING|NETWORK_DISABLED/);
  assert.equal(byAdapter.jev.networked, false);
  assert.ok(!('mock-jev' in byAdapter), 'no heuristic picks an editorial treatment');
});

// ---------------------------------------------------------------- Gateway

test('via Gateway: rule hits never call Jev; unknown fields are rejected before any adapter', async () => {
  const { calls, provider } = countingProvider();
  const gw = createGateway({ engine: productionEngine(provider), env: {} });
  const held = await gw.decide(req(baseInput({ rights: 'unknown' })), { via: 'sdk' });
  assert.equal(held.ok, true, JSON.stringify(held.error));
  assert.equal(held.decision.resolved_by, 'rules');
  assert.equal(held.decision.outcome.selection, 'review');
  assert.equal(held.decision.tier, 'human');
  const keep = await gw.decide(req(baseInput({ readability: 'keep-source-clear' })), { via: 'cli' });
  assert.equal(keep.decision.outcome.selection, 'none');
  const leak = await gw.decide(req(baseInput({ source_path: 'C:/Users/someone/purchased/Flash_A.mov' })), { via: 'sdk' });
  assert.equal(leak.ok, false);
  assert.equal(calls.n, 0);
});
