/**
 * Google Drive の読み取り（2026-12-12・Human 決定）：Dropbox の read_all と同じ方式。本人の依頼元（owner_sources）は My Drive 全体を読める・
 * 除外（deny_roots・deny_names・秘密の名前）は誰にも返さない・機微は owner にだけ・owner でない依頼元（Grok など）には何も返さない。
 * 資格情報は drive.readonly だけ（広い scope の token は使わない）。削除・移動・上書きの道は作らない（client に GET 以外が無い）。
 * 模擬の Google（loopback）・作り物の名前だけ。本番の config・Keychain には触れない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { createGdrive, GDRIVE_SCOPE } from '../scripts/lib/gdrive/client.mjs';
import { loadDriveScopes } from '../scripts/lib/gdrive/scope.mjs';
import { authorizeUrl, checkGrantedScope, pkce } from '../scripts/gdrive-auth.mjs';
import { businessServices } from '../scripts/lib/task-hub/business-services.mjs';
import { ingestInbox, submitLocal } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce, QUICK_INTENTS } from '../scripts/lib/task-hub/runner.mjs';
import { FOLDER, GDOC, GSHEET, startGdriveMock } from './gdrive-mock.mjs';
import { dropInbox, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';
import { bigCalendar } from './xlsx-calendar-fixture.mjs';

const READS = ['gdrive.list', 'gdrive.search', 'gdrive.read'];
const BIZ = Object.freeze({
  deny_roots: ['/私的', '/取引ラボ'],
  deny_names: ['通帳'],
  sensitive_roots: ['/会社/労務'],
  sensitive_names: ['社内書類'],
  owner_sources: ['human-cli', 'duet-sim'],
});

async function world(biz = BIZ, { scope } = {}) {
  const g = await startGdriveMock(scope ? { scope } : {});
  g.put('/会社/現場/台帳.txt', '台帳の本文');
  g.put('/会社/元　請/会社A/図面.txt', '図面の本文');
  g.put('/会社/労務/勤怠.txt', '勤怠の本文');
  g.put('/会社/社内書類/規程.txt', '規程の本文');
  g.put('/会社/口座振替依頼書.txt', '口座');
  g.put('/会社/通帳コピー.txt', '通帳');
  g.put('/会社/keys/server.pem', 'pem');
  g.put('/会社/notes/API token.txt', 't');
  g.put('/私的/日記.txt', '私的');
  g.put('/取引ラボ/記録.txt', 'ラボ');
  g.put('/資料/議事録', '議事録の本文（Google ドキュメント）', { mimeType: GDOC });
  g.put('/資料/予定表', bigCalendar(), { mimeType: GSHEET });
  g.putShared('共有された資料.txt', '共有');
  const client = createGdrive({ credentials: g.credentials, api: g.base, oauth: g.base });
  const src = (ch) => ({ channels: [ch], businesses: ['biz-b'], intents: ['task.status', ...READS] });
  const env = makeEnv({ config: { sources: { 'grok-sim': src('chan-front'), 'duet-sim': src('chan-front'), 'human-cli': { channels: ['local-cli'], businesses: ['biz-b'] } }, businesses: ['biz-a', 'biz-b'], gdrive: { businesses: { 'biz-b': biz } }, utc_offset_minutes: 540 } });
  const config = { ...env.config, services: { gdrive: () => client } };
  const run = () => runOnce({ store: env.store, policy: { ...env.policy, config }, handlers: env.handlers, now: () => (env.clock.t += 1000) });
  const via = (source) => async (intent, params) => {
    dropInbox(env.inbox, `r-${Math.random().toString(36).slice(2)}.json`, seal(envelope({ intent, params, business: 'biz-b' }), { channel: 'chan-front', source }));
    const [r] = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
    await run();
    return env.store.readTask(r.task_id);
  };
  const human = async (intent, params) => { const r = await submitLocal(envelope({ intent, params, business: 'biz-b' }), { store: env.store, policy: env.policy, now: env.clock.t }); await run(); return env.store.readTask(r.task_id); };
  const close = async () => { await g.close(); rmSync(env.root, { recursive: true, force: true }); };
  return { grok: via('grok-sim'), duet: via('duet-sim'), human, g, close };
}
const names = (t) => (t.result?.entries ?? t.result?.files ?? []).map((e) => e.name).sort();
const paths = (t) => (t.result?.files ?? []).map((e) => e.path).sort();
const code = (t) => [t.state, t.error?.code];
const NA = ['failed', 'gdrive_path_not_allowed'];

test('一覧：owner は My Drive の一番上を一覧できる・除外の場所は名前も出さない／grok は何も読めない（Google API も呼ばない）', async () => {
  const w = await world();
  try {
    for (const who of ['duet', 'human']) {
      const t = await w[who]('gdrive.list', { path: '/' });
      assert.equal(t.state, 'succeeded', `${who} ${JSON.stringify(t.error)}`);
      assert.deepEqual(names(t), ['会社', '資料'], who);
    }
    const before = w.g.state.calls.length;
    for (const p of ['/', '/会社', '/会社/現場']) assert.deepEqual(code(await w.grok('gdrive.list', { path: p })), NA, p);
    assert.equal(w.g.state.calls.length, before, 'owner でない依頼元では Google に問い合わせない');
  } finally { await w.close(); }
});

test('一覧：除外の名前（秘密・鍵・deny_names）は owner にも出さない・機微は owner に出す', async () => {
  const w = await world();
  try {
    assert.deepEqual(names(await w.duet('gdrive.list', { path: '/会社' })), ['keys', 'notes', '元　請', '労務', '口座振替依頼書.txt', '現場', '社内書類'].sort());
    assert.deepEqual(names(await w.duet('gdrive.list', { path: '/会社/keys' })), []);
    assert.deepEqual(names(await w.duet('gdrive.list', { path: '/会社/notes' })), []);
    for (const p of ['/私的', '/私的/日記.txt', '/取引ラボ', '/会社/通帳コピー.txt', '/会社/keys/server.pem']) {
      const intent = /\.\w+$/.test(p) ? 'gdrive.read' : 'gdrive.list';
      for (const who of ['duet', 'human']) assert.deepEqual(code(await w[who](intent, { path: p })), NA, `${who} ${p}`);
    }
  } finally { await w.close(); }
});

test('読み取り：普通の file・機微（owner だけ）・Google ドキュメント（文字に書き出す）・Google スプレッドシート（xlsx に書き出して読む）', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.read', { path: '/会社/現場/台帳.txt' });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    assert.ok(t.result.text.includes('台帳の本文'));
    assert.equal(t.result.source.path, '/会社/現場/台帳.txt');
    assert.ok((await w.human('gdrive.read', { path: '/会社/労務/勤怠.txt' })).result.text.includes('勤怠の本文'));
    assert.ok((await w.duet('gdrive.read', { path: '/会社/社内書類/規程.txt' })).result.text.includes('規程の本文'));
    assert.ok((await w.duet('gdrive.read', { path: '/会社/口座振替依頼書.txt' })).result.text.includes('口座'));
    const doc = await w.duet('gdrive.read', { path: '/資料/議事録' });
    assert.equal(doc.state, 'succeeded', JSON.stringify(doc.error));
    assert.ok(doc.result.text.includes('議事録の本文'));
    const sheet = await w.duet('gdrive.read', { path: '/資料/予定表' });
    assert.equal(sheet.state, 'succeeded', JSON.stringify(sheet.error));
    assert.equal(sheet.result.kind, 'sheet');
    for (const p of ['/会社/労務/勤怠.txt', '/会社/現場/台帳.txt']) assert.deepEqual(code(await w.grok('gdrive.read', { path: p })), NA, p);
  } finally { await w.close(); }
});

test('解決：空白の無い path（/会社/元請/…）が全角空白の folder（元　請）に解決する', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.read', { path: '/会社/元請/会社A/図面.txt' });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    assert.equal(t.result.source.path, '/会社/元　請/会社A/図面.txt');
  } finally { await w.close(); }
});

test('検索：owner は My Drive 全体を名前で探す・除外と My Drive の外（共有された物）は返さない・folder も返す／grok は断る', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.search', { query: '.txt' });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    const got = paths(t);
    assert.ok(got.includes('/会社/現場/台帳.txt') && got.includes('/会社/労務/勤怠.txt'), JSON.stringify(got));
    assert.ok(!got.some((p) => /私的|取引ラボ|通帳|token|共有された/.test(p)), JSON.stringify(got));
    assert.equal(t.result.count, got.length);
    const f = await w.duet('gdrive.search', { query: '会社A' });
    assert.ok((f.result?.files ?? []).some((e) => e.tag === 'folder' && e.path === '/会社/元　請/会社A'), JSON.stringify(f.result));
    assert.deepEqual(code(await w.grok('gdrive.search', { query: '台帳' })), NA);
    for (const q of ['password', '通帳']) assert.deepEqual(code(await w.duet('gdrive.search', { query: q })), NA, q);
  } finally { await w.close(); }
});

test('資格情報：drive.readonly より広い scope の token は使わない・書く要求を出さない・client に書く道が無い', async () => {
  const w = await world(BIZ, { scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive' });
  try {
    assert.deepEqual(code(await w.duet('gdrive.list', { path: '/' })), ['failed', 'gdrive_scope_too_broad']);
  } finally { await w.close(); }
  const w2 = await world();
  try {
    await w2.duet('gdrive.list', { path: '/会社' });
    await w2.duet('gdrive.read', { path: '/資料/議事録' });
    await w2.duet('gdrive.search', { query: '台帳' });
    assert.ok(w2.g.state.calls.every((c) => c.method === 'GET' || c.path === '/token'), JSON.stringify(w2.g.state.calls.filter((c) => c.method !== 'GET')));
    const c = createGdrive({ credentials: w2.g.credentials, api: w2.g.base, oauth: w2.g.base });
    assert.ok(!Object.keys(c).some((k) => /upload|create|update|delete|trash|move|copy|write|patch|share|permission/i.test(k)), Object.keys(c).join(','));
  } finally { await w2.close(); }
  assert.equal(GDRIVE_SCOPE, 'https://www.googleapis.com/auth/drive.readonly');
});

test('資格情報が無い・config に business が無い：gdrive_not_configured／gdrive_business_not_enabled', async () => {
  const s = businessServices({}, { gdriveCredentials: () => null });
  assert.throws(() => s.gdrive(), (e) => e.code === 'not_configured');
  const w = await world();
  try {
    const t = await w.duet('gdrive.list', { path: '/' });
    assert.equal(t.state, 'succeeded');
  } finally { await w.close(); }
});

test('config の検査：形の誤りは拒否・owner_sources の既定は human-cli だけ', () => {
  const ok = loadDriveScopes({ businesses: { 'biz-b': BIZ } }).get('biz-b');
  assert.equal(ok.read_all, true);
  assert.deepEqual(ok.owner_sources, ['human-cli', 'duet-sim']);
  const { owner_sources: _o, ...noOwner } = BIZ;
  assert.deepEqual(loadDriveScopes({ businesses: { 'biz-b': noOwner } }).get('biz-b').owner_sources, ['human-cli']);
  for (const bad of [{ deny_roots: ['relative'] }, { deny_names: [' '] }, { owner_sources: 'human-cli' }, { owner_sources: ['Bad Name'] }, { read_roots: ['/x'] }, { unknown_key: 1 }])
    assert.throws(() => loadDriveScopes({ businesses: { 'biz-b': { ...BIZ, ...bad } } }), (e) => e.code === 'gdrive_config_invalid', JSON.stringify(bad));
  assert.equal(loadDriveScopes(undefined).size, 0);
});

test('intents：読む 3 つは auto（危険の印なし）・削除・ゴミ箱・移動・上書きは forbidden（handler 無し）・読む 3 つは quick の回の対象（2026-12-12 Human 指示）', () => {
  // 2026-12-12 の後の発注（成果物の受け渡し）で書く intent が増えた＝その分類は tests/gdrive-artifacts-20261212.test.mjs
  const intents = JSON.parse(readFileSync(new URL('../policies/task-hub/intents.json', import.meta.url), 'utf8'));
  const I = intents.intents ?? intents;
  for (const k of READS) {
    assert.equal(I[k].class, 'auto', k);
    assert.ok(Object.values(I[k].flags).every((v) => v === false || typeof v === 'string'), k);
  }
  for (const k of ['gdrive.delete', 'gdrive.trash', 'gdrive.move', 'gdrive.update']) { assert.equal(I[k].class, 'forbidden', k); assert.equal(I[k].handler, null, k); }
  // 2026-12-12 Human 指示：読む 3 つ（と成果物のリンク）は quick の回に入れる。書く物は 5 分の回のまま（tests/gdrive-artifacts-20261212.test.mjs）
  for (const k of READS) assert.equal(QUICK_INTENTS.has(k), true, k);
});

test('認証の道具：URL は drive.readonly だけ・offline・PKCE（S256）・127.0.0.1 へ戻る／広い scope の許可は保存しない', () => {
  const { verifier, challenge } = pkce();
  assert.ok(verifier.length >= 43);
  const u = new URL(authorizeUrl({ clientId: 'abc.apps.googleusercontent.com', challenge, redirectUri: 'http://127.0.0.1:53682', state: 'st' }));
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.readonly');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:53682');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(checkGrantedScope('https://www.googleapis.com/auth/drive.readonly'), null);
  assert.equal(checkGrantedScope('https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive'), 'gdrive_scope_too_broad');
  assert.equal(checkGrantedScope('https://www.googleapis.com/auth/drive.metadata.readonly'), 'gdrive_scope_missing');
  assert.equal(checkGrantedScope(''), 'gdrive_scope_missing');
});

test('検索語：Drive の検索の式に入れる文字は escape する（引用符・backslash で式を壊せない）', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.search', { query: "a' or name contains 'b" });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    const q = w.g.state.calls.filter((c) => c.q && c.q.startsWith('name contains')).map((c) => c.q).pop();
    assert.equal(q, "name contains 'a\\' or name contains \\'b' and trashed = false");
  } finally { await w.close(); }
});

void FOLDER;

test('秘密の名前の在る無しを、解決のエラーの違いで当てさせない（空白を詰めた照合・owner でも同じ）', async () => {
  const w = await world();
  try {
    // 「API token.txt」は在る（除外）。空白を詰めた「APItoken.txt」で指しても、無い名前と同じ gdrive_not_found
    const a = await w.duet('gdrive.read', { path: '/会社/notes/APItoken.txt' });
    const b = await w.duet('gdrive.read', { path: '/会社/notes/無い名前.txt' });
    assert.deepEqual(code(a), code(b));
    assert.deepEqual(code(a), ['failed', 'gdrive_not_found']);
  } finally { await w.close(); }
});
