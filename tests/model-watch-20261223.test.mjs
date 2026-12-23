// モデルの終了の見張り（2026-12-23）。network には出ない：公式ページの形をまねた小さな本文と偽の fetch。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fetchText, loadSources, parseAnthropicDeprecations, parseAnthropicPricing, parseElevenLabsDeprecations, parseOpenAiDeprecations, parseOpenAiPricing, SOURCES } from '../scripts/lib/model-watch/sources.mjs';
import { daysLeft, evaluate, levelOf, matchRows, priceCompare } from '../scripts/lib/model-watch/evaluate.mjs';
import { modelsView } from '../scripts/lib/model-watch/view.mjs';
import { switchProposal } from '../scripts/lib/model-watch/switch-proposal.mjs';
import { isDue, main } from '../scripts/model-watch.mjs';

const NOW = Date.parse('2026-12-23T03:00:00Z');
const filler = Array.from({ length: 12 }, (_, i) => `| **Oct 23, 2026** | \`old-model-${i}\` | \`new-model\` | Apr 22, 2026 |`).join('\n');
const OPENAI = `# Deprecations
## Upcoming deprecations

| Shutdown date    | Affected model | Status | Recommended replacement | Notice date |
| --- | --- | --- | --- | --- |
| **Jan 20, 2027** | \`gpt-4o-mini-transcribe-2025-03-20\` | Deprecated | \`gpt-4o-mini-transcribe-2025-12-15\` | Jul 20, 2026 |
| **Feb 26, 2027** | <a id="x"></a>\`gpt-4o-transcribe\` | Deprecated | \`gpt-transcribe\` | Aug 26, 2026 |
| **Feb 26, 2027** | \`gpt-4o-mini-transcribe\`, \`gpt-4o-mini-transcribe-2025-12-15\` | Deprecated | \`gpt-live-transcribe\` or \`gpt-transcribe\` | Aug 26, 2026 |

## Feature and endpoint deprecations

| Shutdown date | Affected feature or endpoint | Status | Recommended replacement |
| --- | --- | --- | --- |
| **Feb 26, 2027** | \`/v1/audio/translations\` | Deprecated | x |

## Past deprecations

| Shutdown date | Affected model or feature | Recommended replacement | Notice date |
| --- | --- | --- | --- |
| **Jun 13, 2024** Earliest estimate | \`gpt-4-0314\` | \`gpt-4o\` | Jun 13, 2023 |
| **Dec 15, 2026** | Self-serve fine-tuning dashboard | | May 7, 2026 |
| **Dec 11, 2026** | \`gpt-5-mini\`, \`gpt-5-mini-2025-08-07\` | \`gpt-6.1-terra\` | Jun 11, 2026 |
${filler}
`;
const ANTHROPIC = `## Model status
| API model name | Current state | Deprecated | Tentative retirement date |
| :---- | :---- | :---- | :---- |
| claude-mythos-preview | Deprecated | June 9, 2026 | To be announced |
| claude-opus-4-5-20251101 | Deprecated | November 23, 2026 | January 22, 2027 |
| claude-opus-4-1-20250805 | Retired | June 5, 2026 | August 5, 2026 |
| claude-haiku-5-5 | Active | N/A | Not sooner than October 7, 2027 |
| claude-haiku-4-5-20251001 | Active | N/A | Not sooner than October 15, 2026 |

## Deprecation history
| Retirement date | Deprecated model | Recommended replacement |
| ----- | ----- | ----- |
| January 22, 2027 | \`claude-opus-4-5-20251101\` | \`claude-opus-5-6\` or \`claude-opus-5-5\` |
`;
const OPENAI_PRICE = `### Standard pricing data
| Model | Short context input | Short context output |
| --- | --- | --- |
| gpt-6.1-terra | $1.00 | $5.00 |
| gpt-6-luna | $0.10 | $0.50 |
| gpt-5.5 (<272K context length) | $5.00 | $30.00 |

### Batch pricing data
| Model | Short context input | Short context output |
| --- | --- | --- |
| gpt-6.1-terra | $0.50 | $2.50 |

### Grouped Pricing Table data
| Model | Use case | Audio input | Text input | Text output | Estimated cost |
| --- | --- | --- | --- | --- | --- |
| gpt-live-transcribe | Live transcription | - | - | - | $0.017 / minute |
| gpt-transcribe | Transcription | - | - | - | $0.0045 / minute |
| gpt-4o-mini-transcribe | Transcription | $3.00 | $1.25 | $5.00 | $0.003 / minute |
`;
const ANTHROPIC_PRICE = `## Model pricing
| Model | Base input tokens | 5m cache writes | Output tokens |
| :-- | :-- | :-- | :-- |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $2.50 / MTok |
| Claude Opus 5.6 | $4 / MTok | $5 / MTok | $20 / MTok |
| Claude Opus 4.1 ([retired](https://example.test)) | $15 / MTok | $18.75 / MTok | $75 / MTok |
`;
const ELEVEN = `| \`eleven_v4\` | model |
### Deprecated models

> The \`music_v1\` model is deprecated and will be removed on **January 31, 2027**. The
> \`eleven_text_to_sound_v2\` model is deprecated and will be removed on **March 1, 2027**. Please migrate.

| Model ID | Description | Replacement model suggestion |
| --- | --- | --- |
| \`music_v1\` | x | \`music_v2_5\` |
| \`eleven_turbo_v2\` | x | \`eleven_flash_v2\` |

## Eleven v4
`;
const PAGES = { openai_deprecations: OPENAI, openai_pricing: OPENAI_PRICE, anthropic_deprecations: ANTHROPIC, anthropic_pricing: ANTHROPIC_PRICE, elevenlabs_deprecations: ELEVEN };
const res = (status, body = '', headers = {}) => new Response(status >= 300 && status < 400 ? null : body, { status, headers });
const fakeFetch = (pages) => async (url) => {
  const key = Object.keys(SOURCES).find((k) => SOURCES[k].url === url);
  return key && pages[key] !== undefined ? res(200, pages[key]) : res(404);
};
const tmp = () => mkdtempSync(path.join(tmpdir(), 'model-watch-'));
const inUse = JSON.parse(readFileSync(new URL('../policies/models/in-use.json', import.meta.url))).models;
const successors = JSON.parse(readFileSync(new URL('../policies/models/successors.json', import.meta.url))).models;

test('OpenAI・Anthropic・ElevenLabs の終了予定と料金を読む', () => {
  const o = parseOpenAiDeprecations(OPENAI);
  assert.equal(o.problem, null);
  assert.deepEqual(o.models.find((m) => m.id === 'gpt-4o-mini-transcribe'), { id: 'gpt-4o-mini-transcribe', shutdown_date: '2027-02-26', replacements: ['gpt-live-transcribe', 'gpt-transcribe'] });
  assert.ok(!o.models.some((m) => m.id.startsWith('/v1')));
  const a = parseAnthropicDeprecations(ANTHROPIC);
  assert.equal(a.problem, null);
  assert.deepEqual(a.models.map((m) => m.id).sort(), ['claude-opus-4-1-20250805', 'claude-opus-4-5-20251101']);
  const e = parseElevenLabsDeprecations(ELEVEN);
  assert.equal(e.problem, null);
  assert.equal(e.models.find((m) => m.id === 'music_v1').shutdown_date, '2027-01-31');
  assert.equal(e.models.find((m) => m.id === 'eleven_turbo_v2').shutdown_date, null);
  assert.deepEqual(parseOpenAiPricing(OPENAI_PRICE).prices['gpt-6.1-terra'], { unit: 'mtok', input: 1, output: 5 });
  assert.deepEqual(parseOpenAiPricing(OPENAI_PRICE).prices['gpt-transcribe'], { unit: 'minute', minute: 0.0045 });
  assert.deepEqual(parseAnthropicPricing(ANTHROPIC_PRICE).prices['claude-haiku-5-5'], { unit: 'mtok', input: 0.1, output: 0.5 });
});

test('形が変わったページは problem になる（黙って「問題なし」にしない）', () => {
  for (const md of ['', '<html>blocked</html>', OPENAI.replace('Affected model ', 'Model name     '), OPENAI.replace('## Upcoming deprecations', '## Coming soon')]) {
    assert.ok(parseOpenAiDeprecations(md).problem, md.slice(0, 40));
  }
  assert.equal(parseOpenAiDeprecations(OPENAI.replace('**Jan 20, 2027**', 'early 2027')).problem, 'unreadable_rows');
  assert.equal(parseAnthropicDeprecations(ANTHROPIC.replace('Current state', 'State')).problem, 'shape_changed');
  assert.equal(parseAnthropicDeprecations(ANTHROPIC.replace('| Active |', '| Sunsetting |')).problem, 'shape_changed');
  assert.equal(parseElevenLabsDeprecations('| `eleven_v4` |').problem, 'shape_changed');
  assert.equal(parseElevenLabsDeprecations(ELEVEN.replace('**January 31, 2027**', '**soon**')).problem, 'unreadable_rows');
  assert.equal(parseOpenAiPricing('nothing').problem, 'shape_changed');
  assert.equal(parseAnthropicPricing('nothing').problem, 'shape_changed');
});

test('名前は完全一致。似た名前・古い版を混ぜない', () => {
  const rows = parseOpenAiDeprecations(OPENAI).models;
  assert.deepEqual(matchRows('gpt-4o-mini-transcribe', 'openai', rows).map((r) => r.shutdown_date), ['2027-02-26']);
  assert.deepEqual(matchRows('gpt-transcribe', 'openai', rows), []);
  assert.deepEqual(matchRows('gpt-4o', 'openai', rows), []);
  assert.deepEqual(matchRows('gpt-x', 'openai', [{ id: 'gpt-x-2025-01-01' }]), []);
  assert.equal(matchRows('gpt-x-2025-01-01', 'openai', [{ id: 'gpt-x' }]).length, 1);
  assert.equal(matchRows('claude-opus-4-5', 'anthropic', [{ id: 'claude-opus-4-5-20251101' }]).length, 1);
  assert.equal(matchRows('claude-opus-4', 'anthropic', [{ id: 'claude-opus-4-1-20250805' }]).length, 0);
});

test('残りの日数と段階の境目・料金の倍率', () => {
  assert.equal(daysLeft('2027-02-26', NOW), 65);
  assert.equal(daysLeft('2026-12-24', Date.parse('2026-12-23T14:59:00Z')), 1);
  assert.equal(daysLeft('2026-12-24', Date.parse('2026-12-23T15:00:00Z')), 0); // 日本の 0 時
  assert.deepEqual([-12, 0, 1, 30, 31].map(levelOf), ['ended', 'ended', 'soon', 'soon', 'planned']);
  assert.equal(priceCompare({ unit: 'minute', minute: 0.017 }, { unit: 'minute', minute: 0.003 }).price_ratio, 5.67);
  assert.equal(priceCompare({ unit: 'mtok', input: 2, output: 15 }, { unit: 'mtok', input: 1, output: 5 }).price_ratio, null);
  assert.equal(priceCompare(null, { unit: 'minute', minute: 1 }).price_ratio, null);
  assert.equal(priceCompare({ unit: 'mtok', input: 1, output: 1 }, { unit: 'minute', minute: 1 }).price_ratio, null);
});

test('予備の文字起こしが終わる：候補と料金。終わった物は ended。一覧の無い provider は unwatched', async () => {
  const loaded = await loadSources(['openai', 'anthropic', 'typesafe', 'elevenlabs'], { fetchImpl: fakeFetch(PAGES) });
  const r = evaluate([...inUse, { id: 'gpt-5-mini', provider: 'openai', used_by: '昔の要約', role: '主' }], loaded, successors, NOW);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.findings.map((f) => [f.model, f.level]), [['gpt-5-mini', 'ended'], ['gpt-4o-mini-transcribe', 'planned']]);
  const f = r.findings[1];
  assert.equal(f.days_left, 65);
  assert.equal(f.candidates[0].id, 'no_fallback');
  assert.equal(f.candidates.find((c) => c.id === 'gpt-live-transcribe').price_ratio, 5.67);
  assert.equal(f.candidates.find((c) => c.id === 'gpt-audio-1.5').price_ratio, null);
  assert.ok(!f.candidates.some((c) => c.id === 'gpt-transcribe'), '主で使っている物は予備の候補にしない');
  assert.deepEqual(r.unwatched.map((u) => u.model), ['jev-latest']);
  const gone = evaluate([{ id: 'claude-nothing-1', provider: 'anthropic', used_by: 'x', role: '主' }], loaded, {}, NOW);
  assert.equal(gone.problems[0].code, 'model_not_listed');
});

test('許可外の host への転送は断る。大きすぎる本文も断る', async () => {
  const seen = [];
  const evil = async (url) => { seen.push(url); return res(301, '', { location: 'https://evil.example/x' }); };
  await assert.rejects(fetchText(SOURCES.openai_deprecations.url, { fetchImpl: evil }), { code: 'host_refused' });
  assert.equal(seen.length, 1);
  await assert.rejects(fetchText('http://developers.openai.com/x', { fetchImpl: evil }), { code: 'host_refused' });
  await assert.rejects(fetchText(SOURCES.openai_deprecations.url, { fetchImpl: async () => res(200, 'x'.repeat(100)), maxBytes: 10 }), { code: 'too_large' });
});

test('due：成功から 20 時間、失敗は 2 時間で再試行', () => {
  const at = (h) => new Date(NOW - h * 3600_000).toISOString();
  assert.equal(isDue(null, NOW), true);
  assert.equal(isDue({ result: 'ok', at: at(19), last_ok_at: at(19) }, NOW), false);
  assert.equal(isDue({ result: 'ok', at: at(20), last_ok_at: at(20) }, NOW), true);
  assert.equal(isDue({ result: 'partial', at: at(1), last_ok_at: at(30) }, NOW), false);
  assert.equal(isDue({ result: 'failed', at: at(2) }, NOW), true);
});

test('CLI：0600 で書く・network の失敗で落ちず前の終了予定を残す・3 回目で知らせる', async () => {
  const state = tmp();
  const ok = await main(['run', '--state', state], { fetchImpl: fakeFetch(PAGES), now: NOW });
  assert.equal(ok.code, 'ok');
  const file = path.join(state, 'model-watch', 'status.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await main(['run', '--state', state, '--if-due'], { now: NOW + 3600_000 })).code, 'not_due');
  const down = async () => { throw new TypeError('network'); };
  const config = { models: { state } };
  for (let i = 1; i <= 3; i += 1) {
    const out = await main(['run', '--state', state], { fetchImpl: down, now: NOW + i * 3 * 3600_000 });
    assert.equal(out.code, 'failed');
    const v = modelsView(config, NOW + i * 3 * 3600_000);
    assert.equal(v.findings[0].model, 'gpt-4o-mini-transcribe');
    assert.equal(v.attention.some((x) => x.includes('読めていません')), i > 2);
  }
  assert.equal((await main(['run', '--state', state, '--dry-run'], { fetchImpl: down, now: NOW })).code, 'dry_run');
  assert.equal((await main(['show', '--state', state])).code, 'shown');
  assert.equal((await main(['switch'])).code, 'bad_args');
});

test('view：設定が無ければ出さない・読める日本語・3 日動かなければ知らせる・3KB 未満', async () => {
  assert.equal(modelsView({}, NOW), undefined);
  const state = tmp();
  const config = { models: { state } };
  assert.equal(modelsView(config, NOW).status, 'not_run_yet');
  await main(['run', '--state', state], { fetchImpl: fakeFetch(PAGES), now: NOW });
  const v = modelsView(config, NOW);
  assert.match(v.attention[0], /電話AI受付の文字起こし（予備）で使っている gpt-4o-mini-transcribe が 2027-02-26（あと 65 日）に終わります。候補：予備を置かない/);
  assert.match(v.attention[0], /別の案の gpt-live-transcribe は今の約 5\.7 倍の料金（作り直しも要る）/);
  assert.equal(v.watching, inUse.length - 1);
  assert.equal(v.attention.length, 1);
  assert.ok(modelsView(config, NOW + 4 * 86400_000).attention.some((x) => x.includes('3 日以上動いていません')));
  mkdirSync(path.join(state, 'model-watch'), { recursive: true });
  const f = { model: 'm'.repeat(60), used_by: 'あ'.repeat(40), role: '主', shutdown_date: '2027-01-01', candidates: [{ label: 'い'.repeat(60), price_note: 'う'.repeat(60) }] };
  writeFileSync(path.join(state, 'model-watch', 'status.json'), JSON.stringify({ at: new Date(NOW).toISOString(), watching: 30, findings: Array(30).fill(f) }));
  const big = modelsView(config, NOW);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 3000);
  assert.match(big.attention.at(-1), /ほかに \d+ 件/);
});

test('切り替えの準備の依頼：同じ物は同じ key・1800 字以内・承認では切り替わらないと書く', async () => {
  const loaded = await loadSources(['openai'], { fetchImpl: fakeFetch(PAGES) });
  const [finding] = evaluate(inUse, loaded, successors, NOW).findings;
  const p = switchProposal(finding);
  assert.equal(p.key, 'model-switch:gpt-4o-mini-transcribe:2027-02-26');
  assert.ok(p.prompt.length <= 1800);
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(p.prompt));
  for (const s of ['gpt-4o-mini-transcribe', '電話AI受付の文字起こし', '2027-02-26', '予備を置かない', '追加の料金なし', 'この承認では何も切り替わりません', '別の承認']) assert.ok(p.prompt.includes(s), s);
  assert.ok(switchProposal({ ...finding, candidates: Array(5).fill({ label: 'x'.repeat(500), price_note: 'y'.repeat(500), api_change: 'z'.repeat(900) }) }).prompt.length <= 1800);
});
