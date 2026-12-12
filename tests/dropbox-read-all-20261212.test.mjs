/**
 * Dropbox の read_all（2026-12-12・Human 決定 2026-12-09／2026-12-12）：本人の依頼元（owner_sources）は Dropbox 全体を読める・除外（forbidden）だけ止める・
 * 機微（sensitive）は owner にだけ返す。owner でない依頼元（Grok など）は今までどおり read_roots の中だけ（external.read_all を明示しない限り）。
 * 模擬の Dropbox・作り物の名前だけ。本番の config は変えていない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDropbox } from '../scripts/lib/dropbox/client.mjs';
import { isOwner, loadScopes, readsAll, ScopeError, secretNamed, sensitiveNamed } from '../scripts/lib/dropbox/scope.mjs';
import { ingestInbox, submitLocal } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { startDropboxMock } from './dropbox-mock.mjs';
import { dropInbox, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';
import { bigCalendar } from './xlsx-calendar-fixture.mjs';

const SCHED = '/Biz/予定/年間予定表.xlsx';
const SCHED_SENS = '/Biz/労務/勤務予定.xlsx';
const READS = ['dropbox.list', 'dropbox.search', 'dropbox.read', 'schedule.read'];
const BIZ = Object.freeze({
  read_only: true,
  read_all: true,
  read_roots: ['/Biz/現場', '/Biz/元　請', '/Biz/予定', '/Biz/労務'],
  schedule_files: [SCHED, SCHED_SENS],
  deny_roots: ['/Excluded', '/Biz/会　社'],
  deny_names: ['角印'],
  sensitive_roots: ['/Biz/労務'],
  sensitive_names: ['社内書類'],
  owner_sources: ['human-cli', 'duet-sim'],
  output_root: '/biz-b',
  external: { deny_names: ['安全書類'] },
});

async function world(biz = BIZ) {
  const read = await startDropboxMock({ role: 'read' });
  const dir = mkdtempSync(path.join(tmpdir(), 'dbx-all-'));
  const txt = (s) => Buffer.from(s);
  read.put(SCHED, bigCalendar());
  read.put(SCHED_SENS, bigCalendar());
  read.put('/Biz/現場/台帳.txt', txt('台帳の本文'));
  read.put('/Biz/現場/安全書類_A.txt', txt('安全書類の本文'));
  read.put('/Biz/現場/社内書類_控え.txt', txt('控え'));
  read.put('/Biz/元　請/会社A/図面.txt', txt('図面の本文'));
  read.put('/Biz/労務/勤怠.txt', txt('勤怠の本文'));
  read.put('/Copy/Biz/社内書類/規程.txt', txt('規程の本文'));
  read.put('/Copy/Biz/労務/勤怠.txt', txt('写しの勤怠'));
  read.put('/Excluded/メモ.txt', txt('除外の本文'));
  read.put('/Biz/会　社/一覧.txt', txt('会社の本文'));
  read.put('/Biz/角印.png', txt('png'));
  read.put('/Biz/keys/server.pem', txt('pem'));
  read.put('/Biz/notes/API token.txt', txt('t'));
  read.put('/Biz/notes/privateer.txt', txt('ok'));
  read.put('/Other/写真.txt', txt('写真のメモ'));
  read.put('/Other/36協定届.txt', txt('協定'));
  read.put('/Other/請負協定.txt', txt('請負'));
  read.put('/Biz/現場/口座振替依頼書.txt', txt('口座'));
  read.put('/Biz/現場/通帳コピー.txt', txt('通帳'));
  read.put('/Scan/2026-01-01.pdf', Buffer.from('%PDF-1.4 fake'));
  const reader = read.client(createDropbox);
  const services = { backupDir: dir, historyDir: dir, dropbox: () => reader };
  const src = (ch) => ({ channels: [ch], businesses: ['biz-b'], intents: ['task.status', ...READS] });
  const env = makeEnv({ config: { sources: { 'grok-sim': src('chan-front'), 'duet-sim': src('chan-front'), 'human-cli': { channels: ['local-cli'], businesses: ['biz-b'] } }, businesses: ['biz-a', 'biz-b'], dropbox: { businesses: { 'biz-b': biz } }, utc_offset_minutes: 540 } });
  const config = { ...env.config, services };
  const run = () => runOnce({ store: env.store, policy: { ...env.policy, config }, handlers: env.handlers, now: () => (env.clock.t += 1000) });
  const via = (source) => async (intent, params) => {
    dropInbox(env.inbox, `r-${Math.random().toString(36).slice(2)}.json`, seal(envelope({ intent, params, business: 'biz-b' }), { channel: 'chan-front', source }));
    const [r] = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
    await run();
    return env.store.readTask(r.task_id);
  };
  const human = async (intent, params) => { const r = await submitLocal(envelope({ intent, params, business: 'biz-b' }), { store: env.store, policy: env.policy, now: env.clock.t }); await run(); return env.store.readTask(r.task_id); };
  const close = async () => { await read.close(); rmSync(dir, { recursive: true, force: true }); rmSync(env.root, { recursive: true, force: true }); };
  return { grok: via('grok-sim'), duet: via('duet-sim'), human, state: read.state, close };
}
const names = (t) => (t.result?.entries ?? t.result?.files ?? []).map((e) => e.name).sort();
const paths = (t) => (t.result?.files ?? []).map((e) => e.path).sort();
const code = (t) => [t.state, t.error?.code];
const NA = ['failed', 'dropbox_path_not_allowed'];

test('一覧：owner（duet・human-cli）は Dropbox の一番上を一覧できる・除外の場所は名前も出さない／grok は一番上を一覧できない', async () => {
  const w = await world();
  try {
    for (const who of ['duet', 'human']) {
      const t = await w[who]('dropbox.list', { path: '/' });
      assert.equal(t.state, 'succeeded', who);
      assert.deepEqual(names(t), ['Biz', 'Copy', 'Other', 'Scan'], who);
    }
    assert.deepEqual(code(await w.grok('dropbox.list', { path: '/' })), NA);
  } finally { await w.close(); }
});

test('一覧：owner は read_roots の外も一覧できる・grok は read_roots の中だけ（read_all は owner だけに効く）', async () => {
  const w = await world();
  try {
    assert.deepEqual(names(await w.duet('dropbox.list', { path: '/Other' })), ['36協定届.txt', '写真.txt', '請負協定.txt']);
    assert.deepEqual(code(await w.grok('dropbox.list', { path: '/Other' })), NA);
    assert.deepEqual(names(await w.grok('dropbox.list', { path: '/Biz/現場' })), ['台帳.txt'], 'external の名前の語（安全書類）・機微の名前（sensitive_names の社内書類）は grok に出さない');
    assert.deepEqual(names(await w.duet('dropbox.list', { path: '/Biz/現場' })), ['台帳.txt', '安全書類_A.txt', '社内書類_控え.txt', '口座振替依頼書.txt', '通帳コピー.txt'].sort(), 'owner には external の絞り込みを使わない・機微（社内書類・口座・通帳〈この config では deny_names に無い〉）も返す');
    const biz = names(await w.duet('dropbox.list', { path: '/Biz' }));
    assert.ok(!biz.includes('角印.png') && !biz.includes('会　社') && biz.includes('現場'), `config の deny_names（角印）と deny_roots（会　社）は owner の一覧にも出さない：${biz}`);
  } finally { await w.close(); }
});

test('除外（forbidden）：owner にも返さない・全角空白を詰めた依頼でも断る・名前の規則（角印・鍵・token）も断る', async () => {
  const w = await world();
  try {
    for (const p of ['/Excluded', '/Excluded/メモ.txt', '/Biz/会社', '/Biz/会社/一覧.txt', '/Biz/会 社/一覧.txt']) {
      const intent = p.endsWith('.txt') ? 'dropbox.read' : 'dropbox.list';
      for (const who of ['duet', 'human', 'grok']) assert.deepEqual(code(await w[who](intent, { path: p })), NA, `${who} ${p}`);
    }
    for (const p of ['/Biz/角印.png', '/Biz/keys/server.pem', '/Biz/notes/API token.txt']) assert.deepEqual(code(await w.duet('dropbox.list', { path: p.split('/').slice(0, -1).join('/') || '/' })).slice(0, 1), ['succeeded']);
    const notes = await w.duet('dropbox.list', { path: '/Biz/notes' });
    assert.deepEqual(names(notes), ['privateer.txt'], '単語の token は断る・privateer は通す');
    assert.deepEqual(names(await w.duet('dropbox.list', { path: '/Biz/keys' })), []);
    assert.deepEqual(code(await w.duet('dropbox.read', { path: '/Biz/notes/API token.txt' })), NA);
  } finally { await w.close(); }
});

test('機微（sensitive）：owner には返す・grok には同じ code で断る・写しの場所（sensitive_names）でも効く', async () => {
  const w = await world();
  try {
    assert.equal((await w.duet('dropbox.read', { path: '/Biz/労務/勤怠.txt' })).result?.text?.includes('勤怠の本文'), true);
    assert.equal((await w.human('dropbox.read', { path: '/Copy/Biz/社内書類/規程.txt' })).state, 'succeeded');
    assert.deepEqual(code(await w.grok('dropbox.read', { path: '/Biz/労務/勤怠.txt' })), NA);
    assert.deepEqual(code(await w.grok('dropbox.list', { path: '/Biz/労務' })), NA);
    // 36協定は機微（owner だけ）・請負協定は機微にしない
    assert.equal((await w.duet('dropbox.read', { path: '/Other/36協定届.txt' })).state, 'succeeded');
  } finally { await w.close(); }
});

test('機微：grok の依頼では、機微の場所の中に Dropbox の list・metadata を一度も呼ばない（在るか無いかを教えない）', async () => {
  const w = await world();
  try {
    const before = w.state.bodies.length;
    for (const p of ['/Biz/労務', '/Biz/労務/無い.txt', '/Biz/労務/勤怠.txt']) {
      const intent = p.endsWith('.txt') ? 'dropbox.read' : 'dropbox.list';
      assert.deepEqual(code(await w.grok(intent, { path: p })), NA, p);
    }
    const touched = w.state.bodies.slice(before).filter((b) => typeof b.path === 'string' && b.path.toLowerCase().startsWith('/biz/労務'));
    assert.deepEqual(touched, []);
  } finally { await w.close(); }
});

test('検索：owner は path なしで Dropbox 全体を探す・folder の一致も返す・除外と機微は grok の結果と件数に出ない', async () => {
  const w = await world();
  w.state.loose = true;
  try {
    const d = await w.duet('dropbox.search', { query: '勤怠' });
    assert.equal(d.state, 'succeeded');
    assert.deepEqual(paths(d), ['/Biz/労務/勤怠.txt', '/Copy/Biz/労務/勤怠.txt']);
    const g = await w.grok('dropbox.search', { query: 'txt' });
    assert.equal(g.state, 'succeeded');
    assert.ok(paths(g).every((p) => p.startsWith('/Biz/現場') || p.startsWith('/Biz/元')), JSON.stringify(paths(g)));
    assert.ok(!paths(g).some((p) => /労務|安全書類|Excluded|会　社/.test(p)));
    assert.equal(g.result.count, paths(g).length, '件数は見える結果だけで数える');
    assert.equal(g.result.truncated, undefined, '隠した一致で truncated を立てない');
    for (const q of ['メモ', '一覧', '角印', 'token']) {
      const r = await w.duet('dropbox.search', { query: q });
      assert.ok(!paths(r).some((p) => /Excluded|会　社|角印|token/i.test(p)), `owner の全体の検索でも除外は返さない：${q} ${JSON.stringify(r.result ?? r.error)}`);
    }
    const f = await w.duet('dropbox.search', { query: '会社A' });
    assert.ok((f.result?.files ?? []).some((e) => e.tag === 'folder' && e.path === '/Biz/元　請/会社A'), JSON.stringify(f.result));
  } finally { await w.close(); }
});

test('検索：空白の無い語（元請）で、全角空白の名前（元　請）の下が見つかる', async () => {
  const w = await world();
  w.state.loose = true;
  try {
    const d = await w.duet('dropbox.search', { query: '元請' });
    assert.ok(paths(d).some((p) => p.startsWith('/Biz/元　請')), JSON.stringify(d.result));
  } finally { await w.close(); }
});

test('検索語：forbidden の語は誰からも断る・機微の語は owner だけ', async () => {
  const w = await world();
  try {
    for (const who of ['duet', 'grok']) assert.deepEqual(code(await w[who]('dropbox.search', { query: 'password' })), NA, who);
    assert.equal((await w.duet('dropbox.search', { query: '勤怠' })).state, 'succeeded');
    assert.deepEqual(code(await w.grok('dropbox.search', { query: '労務' })), NA);
  } finally { await w.close(); }
});

test('解決：空白の無い path が全角空白の folder に解決する（owner の read_all・grok の read_roots の両方）', async () => {
  const w = await world();
  try {
    for (const who of ['duet', 'grok']) {
      const t = await w[who]('dropbox.read', { path: '/Biz/元請/会社A/図面.txt' });
      assert.equal(t.state, 'succeeded', `${who} ${JSON.stringify(t.error)}`);
      assert.equal(t.result.source.path, '/Biz/元　請/会社A/図面.txt');
    }
  } finally { await w.close(); }
});

test('解決：同じに詰まる名前が 2 つ在れば選ばない（ambiguous）', async () => {
  const read = await startDropboxMock({ role: 'read' });
  try {
    read.put('/Two/元　請/a.txt', Buffer.from('a'));
    read.put('/Two/元 請/b.txt', Buffer.from('b'));
    const { resolveReal } = await import('../scripts/lib/dropbox/resolve.mjs');
    const scope = loadScopes({ businesses: { 'biz-b': BIZ } }).get('biz-b');
    await assert.rejects(resolveReal(read.client(createDropbox), scope, '/Two/元請/a.txt', 'browse', { source: 'duet-sim' }), (e) => e instanceof ScopeError && e.code === 'dropbox_path_ambiguous');
  } finally { await read.close(); }
});

test('工程表：機微の場所の工程表は grok に断る・owner には返す', async () => {
  const w = await world();
  try {
    assert.deepEqual(code(await w.grok('schedule.read', { file: 2 })), NA);
    assert.equal((await w.duet('schedule.read', { file: 2 })).state, 'succeeded');
    assert.equal((await w.grok('schedule.read', { file: 1 })).state, 'succeeded');
  } finally { await w.close(); }
});

test('名前の規則：forbidden（秘密・鍵）と sensitive（人事・労務）の当たる例・当たらない例', () => {
  for (const p of ['/a/key.pem.bak', '/a/vault.kdbx.old', '/a/cert.p12.zip', '/a/.netrc', '/a/ID・PW一覧.xlsx', '/a/authtoken.txt', '/a/API token.txt', '/a/access_token.json', '/a/Private Key.txt', '/a/my-private-notes.md', '/a/.env', '/a/.envrc', '/a/.env.local', '/a/app.env.production', '/a/prod.env', '/a/server.pem', '/a/AuthKey_X.p8', '/a/パスワード一覧.xlsx', '/a/トークン.txt', '/a/Secret/x.txt', '/a/CREDENTIALS.md', '/a/暗証番号.txt'])
    assert.equal(secretNamed(p), true, p);
  for (const p of ['/a/privateer.txt', '/a/tokenize.js', '/a/environment.md', '/a/発表.key', '/a/見積書.pdf', '/a/請負協定.pdf', '/a/個人事業主.pdf', '/a/keynote.pdf'])
    assert.equal(secretNamed(p), false, p);
  for (const p of ['/a/発表.key', '/a/36協定届.pdf', '/a/③36協定届.pdf', '/a/労使協定.pdf', '/a/賃金台帳.xlsx', '/a/技能実習生.出勤簿.xlsx', '/a/年次有給表.xlsx', '/a/雇用契約書.pdf', '/a/住民票.pdf', '/a/労務/x.txt', '/a/1-1_技能者情報_.xlsx'])
    assert.equal(sensitiveNamed(p), true, p);
  for (const p of ['/a/請負協定.pdf', '/a/見積書.pdf', '/a/現場台帳.xlsx'])
    assert.equal(sensitiveNamed(p), false, p);
});

test('config：本番と同じ形（read_roots 10・deny_roots 8・external・read_all・sensitive・owner_sources）を読める／形の誤りは拒否', () => {
  const big = {
    read_only: true, read_all: true,
    read_roots: Array.from({ length: 10 }, (_, i) => `/B/r${i}`),
    schedule_files: ['/C/予定.xlsx'],
    deny_roots: Array.from({ length: 8 }, (_, i) => `/B/d${i}`),
    deny_names: ['角印', 'マイナンバー'],
    sensitive_roots: ['/B/労務', '/B/雇用'],
    sensitive_names: ['社内書類', '1期生'],
    owner_sources: ['human-cli', 'duet-commander'],
    output_root: '/biz',
    external: { deny_roots: ['/B/r9'], deny_names: ['安全書類'] },
    pdf_roots: ['/B/r1'],
  };
  const s = loadScopes({ businesses: { biz: big } }).get('biz');
  assert.equal(s.read_all, true);
  assert.deepEqual(s.owner_sources, ['human-cli', 'duet-commander']);
  const bad = [
    { read_all: 'yes' }, { owner_sources: 'human-cli' }, { owner_sources: ['Human CLI'] }, { owner_sources: ['a', 'a'] },
    { sensitive_names: [' '] }, { sensitive_roots: ['relative'] }, { external: { read_all: 'no' } }, { external: { read_all: true } },
  ];
  for (const b of bad) assert.throws(() => loadScopes({ businesses: { biz: { ...big, ...b } } }), (e) => e instanceof ScopeError && e.code === 'dropbox_config_invalid', JSON.stringify(b));
  // owner_sources を省略すると human-cli だけ（今までと同じ）
  const { owner_sources: _o, ...noOwner } = big;
  assert.deepEqual(loadScopes({ businesses: { biz: noOwner } }).get('biz').owner_sources, ['human-cli']);
});

test('read_all でも書く道は増えない：Dropbox の削除・移動・上書きの intent が無い・dropbox.list の path だけが「/」を受ける', () => {
  const intents = JSON.parse(readFileSync(new URL('../policies/task-hub/intents.json', import.meta.url), 'utf8'));
  const I = intents.intents ?? intents;
  for (const k of Object.keys(I)) if (/^dropbox\./.test(k)) assert.ok(!/delete|move|trash|remove|rename|share|overwrite/.test(k), k);
  assert.equal(I['dropbox.list'].params_schema.properties.path.minLength, 1);
  assert.equal(I['dropbox.read'].params_schema.properties.path.minLength, 2);
  assert.equal(I['dropbox.search'].params_schema.properties.path.minLength, 2);
});

test('read_all の無い config は今までと同じ：owner_sources を書いても read_roots の外は読めない・一番上の一覧は断る', async () => {
  const { read_all: _r, sensitive_roots: _s, sensitive_names: _n, ...legacy } = BIZ; // owner_sources は残す＝read_all が無ければ効かないこと
  const w = await world({ ...legacy, deny_roots: ['/Excluded', '/Biz/会　社', '/Biz/労務'], schedule_files: [SCHED] });
  try {
    assert.deepEqual(code(await w.human('dropbox.list', { path: '/' })), NA);
    assert.deepEqual(code(await w.human('dropbox.list', { path: '/Other' })), NA);
    // read_all の無い business には機微の名前（sensitive_names）が無い＝社内書類_控え も今までどおり見える
    assert.deepEqual(names(await w.human('dropbox.list', { path: '/Biz/現場' })), ['台帳.txt', '安全書類_A.txt', '社内書類_控え.txt'].sort());
    assert.deepEqual(names(await w.duet('dropbox.list', { path: '/Biz/現場' })), ['台帳.txt', '社内書類_控え.txt'].sort(), 'read_all が無ければ duet は owner_sources に書いても今までどおり外の扱い（external の安全書類を出さない）');
  } finally { await w.close(); }
});

test('秘密の名前の在る無しを、解決のエラーの違いで当てさせない（空白を詰めた照合）', async () => {
  const read = await startDropboxMock({ role: 'read' });
  try {
    read.put('/Biz/現場/my token.txt', Buffer.from('t'));
    read.put('/Biz/現場/台帳.txt', Buffer.from('a'));
    const { resolveReal } = await import('../scripts/lib/dropbox/resolve.mjs');
    const scope = loadScopes({ businesses: { 'biz-b': BIZ } }).get('biz-b');
    const client = read.client(createDropbox);
    for (const source of ['grok-sim', 'duet-sim']) {
      const codeOf = async (p) => { try { await resolveReal(client, scope, p, 'browse', { source }); return 'ok'; } catch (e) { return e.code; } };
      // 在る秘密の名前（空白を詰めると一致する）と、無い名前は同じ code
      assert.equal(await codeOf('/Biz/現場/mytoken.txt'), await codeOf('/Biz/現場/notthere.txt'), source);
      assert.equal(await codeOf('/Biz/現場/mytoken.txt'), 'dropbox_path_not_found', source);
    }
  } finally { await read.close(); }
});

test('read_all の無い business では owner_sources が効かない（今までどおり human-cli だけが内）', () => {
  const { read_all: _r, sensitive_roots: _s, sensitive_names: _n, ...legacy } = BIZ;
  const scope = loadScopes({ businesses: { 'biz-b': legacy } }).get('biz-b');
  assert.equal(isOwner(scope, 'duet-sim'), false);
  assert.equal(isOwner(scope, 'human-cli'), true);
  assert.equal(readsAll(scope, 'human-cli'), false);
});

test('Human 回答（2026-12-12）：スキャンのフォルダは機微（owner だけ）で、Mac の端末の PDF 検索はそのまま使える／口座は機微・通帳は除外', async () => {
  const scanBiz = { ...BIZ, read_roots: [...BIZ.read_roots, '/Scan'], pdf_roots: ['/Scan'], sensitive_roots: [...BIZ.sensitive_roots, '/Scan'], deny_names: ['角印', '通帳', 'キャッシュカード'] };
  const w = await world(scanBiz);
  try {
    // 口座：コードの機微の語＝owner には返す・grok には断る。通帳：config の deny_names＝owner にも返さない
    for (const who of ['duet', 'human']) assert.equal((await w[who]('dropbox.read', { path: '/Biz/現場/口座振替依頼書.txt' })).state, 'succeeded', who);
    assert.deepEqual(code(await w.grok('dropbox.read', { path: '/Biz/現場/口座振替依頼書.txt' })), NA);
    for (const who of ['duet', 'human', 'grok']) assert.deepEqual(code(await w[who]('dropbox.read', { path: '/Biz/現場/通帳コピー.txt' })), NA, who);
    assert.deepEqual(names(await w.duet('dropbox.list', { path: '/Biz/現場' })).filter((n) => /口座|通帳/.test(n)), ['口座振替依頼書.txt']);
    // スキャン：owner（duet）は一覧できる・grok は断る・Mac の端末の PDF 検索は今までどおり
    assert.deepEqual(names(await w.duet('dropbox.list', { path: '/Scan' })), ['2026-01-01.pdf']);
    assert.deepEqual(code(await w.grok('dropbox.list', { path: '/Scan' })), NA);
    const pdf = await w.human('dropbox.pdf.search', { path: '/Scan', query: '2026' });
    assert.equal(pdf.state, 'succeeded', JSON.stringify(pdf.error));
    assert.deepEqual((pdf.result?.candidates ?? []).map((c) => c.path), ['/Scan/2026-01-01.pdf']);
  } finally { await w.close(); }
});
