import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cardPeriod, proposeSwitchCards } from '../scripts/lib/model-watch/cards.mjs';
import { modelWatchDue } from '../scripts/model-watch.mjs';
import { openStore } from '../scripts/lib/task-hub/store.mjs';
import { createPolicy, validateConfig } from '../scripts/lib/task-hub/policy.mjs';
import { approvalNotice } from '../scripts/lib/task-hub/approval-card.mjs';
import { buildSnapshots } from '../scripts/lib/task-hub/snapshot.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-23T09:00:00Z');
const FINDING = { model: 'gpt-4o-mini-transcribe', provider: 'openai', used_by: '電話AI受付の文字起こし', role: '予備', shutdown_date: '2027-02-26', days_left: 65, level: 'planned', replacement_official: [], candidates: [{ id: 'no_fallback', label: '予備を置かない', price_ratio: null, price_note: '追加の料金なし', api_change: '小さい' }] };

function setup({ card = true, findings = [FINDING], at = NOW } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'model-cards-'));
  const dir = path.join(root, 'task-hub');
  mkdirSync(path.join(root, 'model-watch'), { recursive: true });
  openStore(dir);
  const config = {
    businesses: ['e-nexus'],
    sources: { 'duet-commander': { channels: ['vps-intake'], businesses: ['e-nexus'], intents: ['status.query', 'claude.session.start'] } },
    models: { state: root, ...(card ? { card: { source: 'duet-commander', business: 'e-nexus' } } : {}) },
  };
  validateConfig(config);
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const status = (o) => writeFileSync(path.join(root, 'model-watch', 'status.json'), JSON.stringify({ at: new Date(at).toISOString(), last_ok_at: new Date(at).toISOString(), result: 'ok', watching: 6, findings, unwatched: [], problems: [], ...o }));
  status({});
  return { root, dir, config, status, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('終了の 90 日前から、切り替えの準備のカードを 1 件だけ作る（承認待ち・実行されない）', async () => {
  const s = setup();
  try {
    assert.deepEqual(await proposeSwitchCards({ dir: s.dir, now: NOW }), { code: 'made', made: 1 });
    const [t, ...rest] = openStore(s.dir).listTasks();
    assert.equal(rest.length, 0);
    assert.equal(t.state, 'awaiting_approval');
    assert.equal(t.class, 'human_required');
    assert.equal(t.intent, 'claude.session.start');
    const card = approvalNotice(t).card;
    assert.match(card, /gpt-4o-mini-transcribe/);
    assert.match(card, /予備を置かない/);
    assert.match(card, /この承認では何も切り替わりません/);
    assert.deepEqual(await proposeSwitchCards({ dir: s.dir, now: NOW + DAY }), { code: 'nothing', made: 0 }, '承認待ちの間は足さない');
  } finally { s.done(); }
});

test('却下・期限切れは次の区切りで 1 回だけ出し直す。承認した物は出し直さない', async () => {
  const s = setup();
  try {
    await proposeSwitchCards({ dir: s.dir, now: NOW });
    const store = openStore(s.dir);
    store.transition(store.listTasks()[0].task_id, 'rejected', { event: 'rejected' });
    assert.equal((await proposeSwitchCards({ dir: s.dir, now: NOW + DAY })).made, 0, '同じ区切りでは出さない');
    assert.equal((await proposeSwitchCards({ dir: s.dir, now: NOW + 10 * DAY })).made, 1, '残り 60 日から次の区切り');
    const again = store.listTasks().find((t) => t.state === 'awaiting_approval');
    store.transition(again.task_id, 'queued', { event: 'approved' });
    assert.equal((await proposeSwitchCards({ dir: s.dir, now: NOW + 50 * DAY })).made, 0);
  } finally { s.done(); }
});

test('時期の外・設定なし・結果なしでは作らない', async () => {
  assert.equal(cardPeriod(91), null);
  assert.equal(cardPeriod(90), 'm3');
  assert.equal(cardPeriod(31), 'm2');
  assert.equal(cardPeriod(30), 'w5');
  assert.equal(cardPeriod(0), 'w0');
  assert.equal(cardPeriod(-29), null);
  const off = setup({ card: false });
  try { assert.equal((await proposeSwitchCards({ dir: off.dir, now: NOW })).code, 'disabled'); } finally { off.done(); }
  const s = setup();
  try {
    rmSync(path.join(s.root, 'model-watch', 'status.json'));
    assert.equal((await proposeSwitchCards({ dir: s.dir, now: NOW })).code, 'not_run_yet');
  } finally { s.done(); }
});

test('設定の形：state は絶対 path・card は許された依頼元と業務だけ', () => {
  const s = setup();
  try {
    for (const models of [{ state: 'x' }, { state: '/x', extra: 1 }, { state: '/x', card: { source: 'nobody', business: 'e-nexus' } }, { state: '/x', card: { source: 'duet-commander', business: 'personal' } }, []]) {
      assert.throws(() => validateConfig({ ...s.config, models }));
    }
  } finally { s.done(); }
});

test('5 分の回：見に行く時刻の時だけ動かす・設定が無ければ休眠', () => {
  const s = setup();
  try {
    assert.equal(modelWatchDue(s.dir, NOW + 3600_000), null, '20 時間たっていない');
    assert.deepEqual(modelWatchDue(s.dir, NOW + 21 * 3600_000), { state: s.root, card: true });
    writeFileSync(path.join(s.dir, 'config.json'), JSON.stringify({ ...s.config, models: undefined }));
    assert.equal(modelWatchDue(s.dir, NOW + 21 * 3600_000), null);
  } finally { s.done(); }
});

test('Duet の状況の写しに、終了予定がそのまま読める文で出る', async () => {
  const s = setup();
  try {
    const config = { ...s.config, snapshot: { enabled: true, sources: { 'duet-commander': ['e-nexus'] } } };
    const store = openStore(s.dir);
    const snaps = await buildSnapshots({ store, config, policy: createPolicy({ config }), now: NOW });
    const body = JSON.parse(snaps[0].body);
    const models = body.runtime?.models ?? body.models;
    assert.equal(models.watching, 6);
    assert.match(models.attention[0], /gpt-4o-mini-transcribe が 2027-02-26（あと 65 日）に終わります/);
  } finally { s.done(); }
});
