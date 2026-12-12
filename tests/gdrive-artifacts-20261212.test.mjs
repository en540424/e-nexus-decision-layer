/**
 * Google Drive の成果物の受け渡し（2026-12-12・Human 方針 2026-12-09「広く読み、原本を守り、コピーを加工して成果物を返す」）。
 *   gdrive.work.copy（原本の作業コピー）・gdrive.artifact.save（新しい成果物）・gdrive.artifact.revise（改訂版＝新しい版）・gdrive.artifact.link（リンク）
 * 書くのは drive.file の資格情報だけ（Google 側でも app が作った物にしか触れない）＋Mac 側で「成果物の folder の中」だけに限る。
 * 更新・削除・共有・権限の変更の道は無い。模擬の Google と Dropbox（loopback）・作り物の名前だけ。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDropbox } from '../scripts/lib/dropbox/client.mjs';
import { createGdrive } from '../scripts/lib/gdrive/client.mjs';
import { createGdriveWriter, GDRIVE_WRITE_SCOPE } from '../scripts/lib/gdrive/writer.mjs';
import { authorizeUrl, checkGrantedScopeFor, pkce } from '../scripts/gdrive-auth.mjs';
import { ingestInbox, submitLocal } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce, QUICK_INTENTS } from '../scripts/lib/task-hub/runner.mjs';
import { startDropboxMock } from './dropbox-mock.mjs';
import { FOLDER, GDOC, startGdriveMock } from './gdrive-mock.mjs';
import { dropInbox, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';

const WRITES = ['gdrive.work.copy', 'gdrive.artifact.save', 'gdrive.artifact.revise', 'gdrive.artifact.link'];
const ALL = ['task.status', 'gdrive.list', 'gdrive.search', 'gdrive.read', ...WRITES, 'gdrive.delete', 'gdrive.share'];
const GBIZ = Object.freeze({ deny_roots: ['/私的'], deny_names: ['通帳'], sensitive_roots: ['/会社/労務'], owner_sources: ['human-cli', 'duet-sim'], artifacts: true });
const DBIZ = Object.freeze({ read_only: true, read_all: true, read_roots: ['/Biz/現場'], deny_roots: ['/Excluded'], owner_sources: ['human-cli', 'duet-sim'], output_root: '/biz-b' });

async function world({ gbiz = GBIZ, writeScope } = {}) {
  const g = await startGdriveMock(writeScope ? { writeScope } : {});
  const ids = {
    estimate: g.put('/会社/現場/見積書.docx', 'docx-bytes-original'),
    memo: g.put('/会社/現場/打合せメモ.txt', '打合せの本文'),
    labor: g.put('/会社/労務/勤怠.txt', '勤怠'),
    privateFile: g.put('/私的/日記.txt', '私的'),
    passbook: g.put('/会社/通帳コピー.txt', '通帳'),
  };
  const dbx = await startDropboxMock({ role: 'read' });
  dbx.put('/Biz/現場/台帳.txt', Buffer.from('ドロップボックスの台帳'));
  dbx.put('/Excluded/秘密.txt', Buffer.from('x'));
  const dir = mkdtempSync(path.join(tmpdir(), 'gd-art-'));
  const work = path.join(dir, 'ai-work');
  mkdirSync(path.join(work, 'biz-b', 'drafts', '2026-12'), { recursive: true });
  // draft.write と同じ形（先頭に --- で囲んだ管理情報）
  writeFileSync(path.join(work, 'biz-b', 'drafts', '2026-12', '報告_前半.v1.md'), '---\ntitle: "報告"\ntask_id: "t-20261212000000-aaaaaaaa"\nrequested_by: "duet-sim"\nsources: [{"type":"gdrive","ref":"/会社/内部のpath"}]\nnote: "AI の作業領域の下書き"\n---\n\n# 報告\n\n前半の本文\n');
  writeFileSync(path.join(work, 'biz-b', 'drafts', '2026-12', '報告_後半.v1.md'), '後半の本文\n');
  const reader = createGdrive({ credentials: g.credentials, api: g.base, oauth: g.base });
  const writer = createGdriveWriter({ credentials: g.writeCredentials, api: g.base, oauth: g.base });
  const dreader = dbx.client(createDropbox);
  const src = (ch) => ({ channels: [ch], businesses: ['biz-b'], intents: ALL });
  const env = makeEnv({ config: {
    sources: { 'grok-sim': src('chan-front'), 'duet-sim': src('chan-front'), 'human-cli': { channels: ['local-cli'], businesses: ['biz-b'] } },
    businesses: ['biz-a', 'biz-b'],
    gdrive: { businesses: { 'biz-b': gbiz } },
    dropbox: { businesses: { 'biz-b': DBIZ } },
    files: { areas: { 'ai-work': { root: work, businesses: ['biz-b'], per_business: true, writable: true } }, drafts_area: 'ai-work' },
    utc_offset_minutes: 540,
  } });
  const config = { ...env.config, services: { gdrive: () => reader, gdriveWriter: () => writer, dropbox: () => dreader, backupDir: dir, historyDir: dir } };
  // 受け取りと実行で同じ時計（env.clock）を使う。成果物の folder の年-月は、その時計の JST の年-月
  const run = () => runOnce({ store: env.store, policy: { ...env.policy, config }, handlers: env.handlers, now: () => (env.clock.t += 1000) });
  const via = (source) => async (intent, params) => {
    dropInbox(env.inbox, `r-${Math.random().toString(36).slice(2)}.json`, seal(envelope({ intent, params, business: 'biz-b' }), { channel: 'chan-front', source }));
    const [r] = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
    await run();
    return env.store.readTask(r.task_id);
  };
  const human = async (intent, params) => { const r = await submitLocal(envelope({ intent, params, business: 'biz-b' }), { store: env.store, policy: env.policy, now: env.clock.t }); await run(); return env.store.readTask(r.task_id); };
  const close = async () => { await g.close(); await dbx.close(); rmSync(dir, { recursive: true, force: true }); rmSync(env.root, { recursive: true, force: true }); };
  const originals = () => Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, g.items.get(id).bytes.toString('utf8')]));
  return { g, ids, env, run, grok: via('grok-sim'), duet: via('duet-sim'), human, close, originals, ledger: () => { try { return readFileSync(path.join(env.store.dir, 'gdrive-artifacts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } } };
}
const code = (t) => [t.state, t.error?.code];
const NA = ['failed', 'gdrive_path_not_allowed'];
const nonReadCalls = (g) => g.state.calls.filter((c) => c.method !== 'GET' && c.path !== '/token');
const folderPath = (g, id) => { const out = []; let x = g.items.get(id); while (x && x.id !== 'ROOT') { out.unshift(x.name); x = g.items.get(x.parents[0]); } return `/${out.join('/')}`; };

test('成果物の保存：本文（Markdown）を PDF にして、成果物の folder（<BUSINESS>_AI成果物/<年-月>・ブランドごと）へ新しく作る・編集用の Google ドキュメントも残す・リンクを返す', async () => {
  const w = await world();
  try {
    const before = w.originals();
    const t = await w.duet('gdrive.artifact.save', { title: '見積の修正版', format: 'pdf', body: '# 見積の修正版\n\n金額を直した。', source: { provider: 'gdrive', path: '/会社/現場/見積書.docx' } });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    const a = t.result.artifact;
    assert.equal(a.version, 1);
    assert.match(a.name, /^見積の修正版_v1\.pdf$/);
    assert.match(a.link, /^https:\/\/drive\.google\.com\//);
    const pdf = w.g.items.get(a.id);
    assert.equal(pdf.mimeType, 'application/pdf');
    assert.ok(pdf.bytes.toString('utf8').startsWith('%PDF-'));
    assert.equal(folderPath(w.g, pdf.parents[0]), `/BIZ-B_AI成果物/${new Date(w.env.clock.t + 540 * 60_000).toISOString().slice(0, 7)}`);
    assert.equal(w.g.items.get(t.result.editable.id).mimeType, GDOC);
    assert.deepEqual(w.originals(), before, '原本は変わらない');
    assert.deepEqual(nonReadCalls(w.g).map((c) => `${c.method} ${c.path}`).filter((x) => !/^POST \/(upload\/)?drive\/v3\/files$/.test(x)), [], '作る以外の書く要求（更新・削除・共有）を出さない');
    // 監査の記録：依頼元・task・出典・保存先（本文は記録しない）
    const led = w.ledger();
    assert.equal(led.length, 1);
    assert.equal(led[0].source, 'duet-sim');
    assert.equal(led[0].task_id, t.task_id);
    assert.equal(led[0].artifact_id, a.id);
    assert.equal(led[0].from, 'gdrive:/会社/現場/見積書.docx');
    assert.ok(!JSON.stringify(led).includes('金額を直した'));
  } finally { await w.close(); }
});

test('改訂版：前の版を残して新しい版（v2）を作る・前の版の中身は変わらない・成果物の folder の外の id は断る', async () => {
  const w = await world();
  try {
    const t1 = await w.duet('gdrive.artifact.save', { title: '報告', format: 'md', body: '版 1' });
    assert.equal(t1.state, 'succeeded', JSON.stringify(t1.error));
    const v1 = t1.result.artifact;
    const t2 = await w.duet('gdrive.artifact.revise', { artifact_id: v1.id, format: 'md', body: '版 2' });
    assert.equal(t2.state, 'succeeded', JSON.stringify(t2.error));
    assert.equal(t2.result.artifact.version, 2);
    assert.match(t2.result.artifact.name, /^報告_v2\.md$/);
    assert.equal(w.g.items.get(v1.id).bytes.toString('utf8'), '版 1');
    assert.equal(w.g.items.get(t2.result.artifact.id).bytes.toString('utf8'), '版 2');
    const t3 = await w.duet('gdrive.artifact.revise', { artifact_id: t2.result.artifact.id, format: 'md', body: '版 3' });
    assert.equal(t3.result.artifact.version, 3);
    // 原本（Human が置いた物）の id・app が作った成果物の folder の外の物は断る（Google 側でも見えない）
    for (const id of [w.ids.estimate, 'ROOT']) assert.deepEqual(code(await w.duet('gdrive.artifact.revise', { artifact_id: id, format: 'md', body: 'x' })), ['failed', 'gdrive_artifact_not_found'], id);
  } finally { await w.close(); }
});

test('作業コピー：Google Drive と Dropbox の原本を、成果物の folder の「作業コピー」へ写す・原本は変わらない・除外の原本は断る', async () => {
  const w = await world();
  try {
    const before = w.originals();
    const t = await w.duet('gdrive.work.copy', { from: 'gdrive', path: '/会社/現場/見積書.docx' });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    const c = w.g.items.get(t.result.copy.id);
    assert.equal(c.bytes.toString('utf8'), 'docx-bytes-original');
    assert.equal(folderPath(w.g, c.parents[0]), '/BIZ-B_AI成果物/作業コピー');
    assert.equal(t.result.source.path, '/会社/現場/見積書.docx');
    const d = await w.human('gdrive.work.copy', { from: 'dropbox', path: '/Biz/現場/台帳.txt' });
    assert.equal(d.state, 'succeeded', JSON.stringify(d.error));
    assert.equal(w.g.items.get(d.result.copy.id).bytes.toString('utf8'), 'ドロップボックスの台帳');
    assert.deepEqual(code(await w.duet('gdrive.work.copy', { from: 'gdrive', path: '/会社/労務/勤怠.txt' })), ['failed', 'gdrive_copy_sensitive_not_allowed'], '機微の原本は既定では写さない（copy_sensitive が無い）');
    for (const [from, p] of [['gdrive', '/私的/日記.txt'], ['gdrive', '/会社/通帳コピー.txt'], ['dropbox', '/Excluded/秘密.txt']]) {
      const r = await w.duet('gdrive.work.copy', { from, path: p });
      assert.equal(r.state, 'failed', `${from} ${p}`);
      assert.match(r.error.code, /path_not_allowed$/, `${from} ${p}`);
    }
    assert.deepEqual(w.originals(), before);
  } finally { await w.close(); }
});

test('下書き（AI 作業領域）から保存：draft.write で分けて書いた下書きをつないで 1 つの成果物にする', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.artifact.save', { title: '報告', format: 'gdoc', drafts: ['drafts/2026-12/報告_前半.v1.md', 'drafts/2026-12/報告_後半.v1.md'] });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    const doc = w.g.items.get(t.result.artifact.id);
    assert.equal(doc.mimeType, GDOC);
    assert.ok(doc.converted.text.includes('前半の本文') && doc.converted.text.includes('後半の本文'));
    for (const bad of [['../../etc/passwd'], ['/abs.md'], ['drafts/2026-12/無い.md']]) assert.equal((await w.duet('gdrive.artifact.save', { title: 'x', format: 'md', drafts: bad })).state, 'failed', JSON.stringify(bad));
  } finally { await w.close(); }
});

test('リンク：成果物の id ならリンク・版・出典を返す／原本の id は断る', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.artifact.save', { title: 'メモ', format: 'txt', body: '本文', source: { provider: 'dropbox', path: '/Biz/現場/台帳.txt' } });
    const l = await w.duet('gdrive.artifact.link', { artifact_id: t.result.artifact.id });
    assert.equal(l.state, 'succeeded', JSON.stringify(l.error));
    assert.equal(l.result.link, t.result.artifact.link);
    assert.equal(l.result.version, 1);
    assert.equal(l.result.shared, false);
    assert.deepEqual(code(await w.duet('gdrive.artifact.link', { artifact_id: w.ids.memo })), ['failed', 'gdrive_artifact_not_found']);
  } finally { await w.close(); }
});

test('同じ task をもう一度動かしても二重に作らない（task_id で冪等）', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.artifact.save', { title: '一回だけ', format: 'pdf', body: '本文' });
    const n = [...w.g.items.values()].filter((x) => x.app).length;
    const { saveArtifact } = await import('../scripts/lib/task-hub/gdrive-artifact-handlers.mjs');
    const writer = createGdriveWriter({ credentials: w.g.writeCredentials, api: w.g.base, oauth: w.g.base });
    const again = await saveArtifact({ writer, task: { ...t, params: t.params }, business: 'biz-b', now: w.env.clock.t, body: '本文' });
    assert.equal(again.artifact.id, t.result.artifact.id);
    assert.equal([...w.g.items.values()].filter((x) => x.app).length, n);
  } finally { await w.close(); }
});

test('断る：Grok（owner でない）・成果物の保存が有効でない business・広すぎる scope の書く資格情報・削除と共有の intent', async () => {
  const w = await world();
  try {
    for (const [i, p] of [['gdrive.artifact.save', { title: 'x', format: 'md', body: 'x' }], ['gdrive.work.copy', { from: 'gdrive', path: '/会社/現場/打合せメモ.txt' }]]) assert.deepEqual(code(await w.grok(i, p)), NA, i);
    const del = await w.duet('gdrive.delete', { id: w.ids.memo });
    assert.equal(del.state, 'blocked');
    const share = await w.duet('gdrive.share', { id: w.ids.memo });
    assert.equal(share.state, 'awaiting_approval');
    assert.equal(nonReadCalls(w.g).length, 0);
  } finally { await w.close(); }
  const { artifacts: _a, ...off } = GBIZ;
  const w2 = await world({ gbiz: off });
  try { assert.deepEqual(code(await w2.duet('gdrive.artifact.save', { title: 'x', format: 'md', body: 'x' })), ['failed', 'gdrive_artifacts_not_enabled']); } finally { await w2.close(); }
  const w3 = await world({ writeScope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive' });
  try { assert.deepEqual(code(await w3.duet('gdrive.artifact.save', { title: 'x', format: 'md', body: 'x' })), ['failed', 'gdrive_scope_too_broad']); } finally { await w3.close(); }
});

test('書く client：作る関数だけ（更新・削除・共有・権限の関数が無い）・scope は drive.file だけ', () => {
  const c = createGdriveWriter({ credentials: { clientId: 'a.apps.googleusercontent.com', refreshToken: '1//x-test-token' }, api: 'http://127.0.0.1:9', oauth: 'http://127.0.0.1:9' });
  assert.deepEqual(Object.keys(c).sort(), ['createFolder', 'exportAs', 'findByApp', 'get', 'upload'].sort());
  assert.equal(GDRIVE_WRITE_SCOPE, 'https://www.googleapis.com/auth/drive.file');
});

test('intents：成果物は ai_check（危険の印なし＝Gateway の自動の候補）・リンクは auto・削除系は forbidden・共有は human_required・書く 3 つは quick の回に入れない（リンクは quick）', () => {
  const I = (() => { const j = JSON.parse(readFileSync(new URL('../policies/task-hub/intents.json', import.meta.url), 'utf8')); return j.intents ?? j; })();
  for (const k of ['gdrive.work.copy', 'gdrive.artifact.save', 'gdrive.artifact.revise']) { assert.equal(I[k].class, 'ai_check', k); assert.ok(Object.values(I[k].flags).every((v) => v === false || typeof v === 'string'), k); }
  assert.equal(I['gdrive.artifact.link'].class, 'auto');
  for (const k of ['gdrive.delete', 'gdrive.trash', 'gdrive.move', 'gdrive.update']) assert.equal(I[k].class, 'forbidden', k);
  for (const k of ['gdrive.share', 'gdrive.permission.set', 'gdrive.publish']) assert.equal(I[k].class, 'human_required', k);
  // 2026-12-12 Human 指示：書く 3 つは 5 分の回のまま（draft.write と同じ）・リンクは読むだけなので quick
  for (const k of ['gdrive.work.copy', 'gdrive.artifact.save', 'gdrive.artifact.revise', 'draft.write']) assert.equal(QUICK_INTENTS.has(k), false, k);
  assert.equal(QUICK_INTENTS.has('gdrive.artifact.link'), true);
});

test('認証の道具：書く役は drive.file だけを求め、それ以外の許可は保存しない', () => {
  const { challenge } = pkce();
  const u = new URL(authorizeUrl({ clientId: 'abc.apps.googleusercontent.com', challenge, redirectUri: 'http://127.0.0.1:5', state: 's', role: 'write' }));
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(checkGrantedScopeFor('write', 'https://www.googleapis.com/auth/drive.file'), null);
  assert.equal(checkGrantedScopeFor('write', 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive'), 'gdrive_scope_too_broad');
  assert.equal(checkGrantedScopeFor('write', 'https://www.googleapis.com/auth/drive.readonly'), 'gdrive_scope_missing');
  assert.equal(checkGrantedScopeFor('read', 'https://www.googleapis.com/auth/drive.readonly'), null);
});

void FOLDER;

test('Mac 側の守り：この道具が作った物でも、成果物の folder の外・他の business の folder の物は、改訂もリンクもしない', async () => {
  const w = await world();
  try {
    const writer = createGdriveWriter({ credentials: w.g.writeCredentials, api: w.g.base, oauth: w.g.base });
    // My Drive の直下に、この道具の印を付けた file を作る（成果物の folder の外）
    const loose = await writer.upload({ name: '外_v1.md', parentId: 'root', bytes: Buffer.from('x'), mediaType: 'text/markdown', appProperties: { enexus_kind: 'artifact', enexus_series: 't-x', enexus_version: '1', enexus_format: 'md' } });
    // 他の business（BIZ-A）の成果物の folder を、同じ形で作る
    const { artifactFolder } = await import('../scripts/lib/task-hub/gdrive-artifact-handlers.mjs');
    const other = await artifactFolder(writer, { business: 'biz-a', kind: 'month', now: w.env.clock.t, offsetMin: 540 });
    // ブランドごとに別の root（2026-12-12 Human 決定）：BIZ-A は BIZ-A_AI成果物・BIZ-B の root を使い回さない
    assert.equal(other.path, `BIZ-A_AI成果物/${new Date(w.env.clock.t + 540 * 60_000).toISOString().slice(0, 7)}`);
    const roots = [...w.g.items.values()].filter((x) => x.app && String(x.appProperties?.enexus_area ?? '').startsWith('root'));
    assert.deepEqual(roots.map((x) => [x.name, x.appProperties.enexus_area]).sort(), [['BIZ-A_AI成果物', 'root:biz-a']]);
    const mine = await w.duet('gdrive.artifact.save', { title: '自分', format: 'md', body: 'm' });
    assert.equal(mine.state, 'succeeded', JSON.stringify(mine.error));
    assert.match(mine.result.folder ?? mine.result.artifact?.folder ?? JSON.stringify(mine.result), /BIZ-B_AI成果物/);
    // 古い形の root（印が root だけ）の下の物も扱わない
    const old = await writer.createFolder('E-NEXUS_AI成果物', 'root', { appProperties: { enexus_area: 'root' } });
    const oldFile = await writer.upload({ name: '古_v1.md', parentId: old.id, bytes: Buffer.from('o'), mediaType: 'text/markdown', appProperties: { enexus_kind: 'artifact', enexus_series: 't-o', enexus_version: '1', enexus_format: 'md' } });
    assert.deepEqual(code(await w.duet('gdrive.artifact.link', { artifact_id: oldFile.id })), ['failed', 'gdrive_artifact_not_found']);
    const foreign = await writer.upload({ name: '他_v1.md', parentId: other.id, bytes: Buffer.from('y'), mediaType: 'text/markdown', appProperties: { enexus_kind: 'artifact', enexus_series: 't-y', enexus_version: '1', enexus_format: 'md' } });
    for (const id of [loose.id, foreign.id]) {
      assert.deepEqual(code(await w.duet('gdrive.artifact.revise', { artifact_id: id, body: 'z' })), ['failed', 'gdrive_artifact_not_found'], id);
      assert.deepEqual(code(await w.duet('gdrive.artifact.link', { artifact_id: id })), ['failed', 'gdrive_artifact_not_found'], id);
    }
  } finally { await w.close(); }
});

test('Fable 監査の守り：共有された成果物の folder には作らない・外の画像の参照は断る・機微の作業コピーは copy_sensitive の時だけ', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.artifact.save', { title: '一つ目', format: 'md', body: 'x' });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    assert.equal(t.result.artifact.shared, false);
    // Human が成果物の root を共有した → 以後の保存・改訂は断る（中に作る物が共有を継承するため）
    const root = [...w.g.items.values()].find((x) => x.app && x.appProperties?.enexus_area === 'root:biz-b');
    w.g.share(root.id);
    assert.deepEqual(code(await w.duet('gdrive.artifact.save', { title: '二つ目', format: 'md', body: 'y' })), ['failed', 'gdrive_artifact_area_shared']);
    assert.deepEqual(code(await w.duet('gdrive.artifact.revise', { artifact_id: t.result.artifact.id, body: 'z' })), ['failed', 'gdrive_artifact_area_shared']);
    assert.deepEqual(code(await w.duet('gdrive.work.copy', { from: 'gdrive', path: '/会社/現場/打合せメモ.txt' })), ['failed', 'gdrive_artifact_area_shared']);
  } finally { await w.close(); }
  const w2 = await world();
  try {
    for (const body of ['![x](https://example.invalid/p.png?d=1)', '![x]( //example.invalid/p.png)', '<img src="https://example.invalid/a.png">', '<IMG SRC=x>']) assert.deepEqual(code(await w2.duet('gdrive.artifact.save', { title: 'x', format: 'pdf', body })), ['failed', 'gdrive_artifact_remote_image'], body);
    assert.equal((await w2.duet('gdrive.artifact.save', { title: 'リンクは可', format: 'md', body: '[資料](https://example.invalid/doc) を参照' })).state, 'succeeded');
    assert.equal(nonReadCalls(w2.g).filter((c) => c.path.startsWith('/upload')).length, 1, '断った依頼では何も作らない');
  } finally { await w2.close(); }
  const w3 = await world({ gbiz: { ...GBIZ, copy_sensitive: true } });
  try { assert.equal((await w3.duet('gdrive.work.copy', { from: 'gdrive', path: '/会社/労務/勤怠.txt' })).state, 'succeeded', 'copy_sensitive が true なら機微も写す'); } finally { await w3.close(); }
});

test('L1 実装後の確認：下書きの先頭の管理情報は成果物に入れない・下書きの場所の設定が無ければ断る・容量切れは gdrive_storage_full・再実行で記録を二重にしない', async () => {
  const w = await world();
  try {
    const t = await w.duet('gdrive.artifact.save', { title: '報告', format: 'gdoc', drafts: ['drafts/2026-12/報告_前半.v1.md', 'drafts/2026-12/報告_後半.v1.md'] });
    assert.equal(t.state, 'succeeded', JSON.stringify(t.error));
    const text = w.g.items.get(t.result.artifact.id).converted.text;
    assert.ok(text.startsWith('# 報告'), text.slice(0, 40));
    assert.ok(!/task_id|requested_by|内部のpath|^---/m.test(text), text);
    // 容量切れ
    w.g.state.failNextPost = { status: 403, body: { error: { code: 403, message: 'The user\'s Drive storage quota has been exceeded.', errors: [{ reason: 'storageQuotaExceeded' }] } } };
    const full = await w.duet('gdrive.artifact.save', { title: '満杯', format: 'md', body: 'x' });
    assert.deepEqual(code(full), ['failed', 'gdrive_storage_full']);
    // 再実行（同じ task）で記録を二重にしない
    const n = w.ledger().length;
    const { saveArtifact } = await import('../scripts/lib/task-hub/gdrive-artifact-handlers.mjs');
    const writer = createGdriveWriter({ credentials: w.g.writeCredentials, api: w.g.base, oauth: w.g.base });
    await saveArtifact({ writer, task: t, business: 'biz-b', now: w.env.clock.t, body: 'x', store: w.env.store });
    assert.equal(w.ledger().length, n);
  } finally { await w.close(); }
});

test('下書きの場所（files.drafts_area）が無ければ、drafts を使う保存は断る（他の area を読まない）', async () => {
  const { stripFrontMatter } = await import('../scripts/lib/task-hub/gdrive-artifact-handlers.mjs');
  assert.equal(stripFrontMatter('---\na: 1\n---\n\n本文'), '本文');
  assert.equal(stripFrontMatter('本文\n---\nx\n---\n'), '本文\n---\nx\n---\n', '先頭でなければ取らない');
  const w = await world();
  try {
    const cfg = w.env.config.files;
    delete cfg.drafts_area;
    const r = await w.duet('gdrive.artifact.save', { title: 'x', format: 'md', drafts: ['drafts/2026-12/報告_後半.v1.md'] });
    assert.equal(r.state, 'failed');
    assert.match(r.error.code, /^gdrive_drafts_not_configured$|^files_/);
  } finally { await w.close(); }
});

test('gdrive-auth の --client-json：Desktop app の JSON だけを受ける（web・形の違う値・壊れた JSON は null）', async () => {
  const { loadClientJson } = await import('../scripts/gdrive-auth.mjs');
  const id = '123456789012-abcdefghijklmnop0123456789abcdef.apps.googleusercontent.com';
  const sec = 'GOCSPX-fake_value_for_test_only';
  const as = (o) => ({ readFile: () => JSON.stringify(o) });
  assert.deepEqual(loadClientJson('x', as({ installed: { client_id: id, client_secret: sec } })), { clientId: id, clientSecret: sec });
  assert.equal(loadClientJson('x', as({ web: { client_id: id, client_secret: sec } })), null);
  assert.equal(loadClientJson('x', as({ installed: { client_id: 'not-an-id', client_secret: sec } })), null);
  assert.equal(loadClientJson('x', as({ installed: { client_id: id, client_secret: 'bad value with space' } })), null);
  assert.equal(loadClientJson('x', { readFile: () => '{broken' }), null);
  assert.equal(loadClientJson('x', { readFile: () => { throw new Error('ENOENT'); } }), null);
});

// ---- 2026-12-12 Claude Chat の MCP 経由の確認の後：呼び方（usage・hint）と path での指定 ----
const G7 = ['gdrive.list', 'gdrive.search', 'gdrive.read', 'gdrive.work.copy', 'gdrive.artifact.save', 'gdrive.artifact.revise', 'gdrive.artifact.link'];
const month = (w) => new Date(w.env.clock.t + 540 * 60_000).toISOString().slice(0, 7);

test('usage：Drive の 7 つに呼び方の 1 行（params の例つき）があり、snapshot の capabilities に出る', async () => {
  const { capabilitiesFor } = await import('../scripts/lib/task-hub/snapshot.mjs');
  const { isHint } = await import('../scripts/lib/task-hub/envelope.mjs');
  const w = await world();
  try {
    for (const i of G7) {
      const u = w.env.policy.entry(i)?.usage;
      assert.ok(isHint(u), `${i} に usage が無い・形が違う`);
      assert.match(u, /\{"[a-z_]+":/, `${i} の usage に params の例が無い`);
    }
    const caps = capabilitiesFor(w.env.policy, 'duet-sim', 'biz-b');
    for (const i of G7) assert.equal(caps.find((c) => c.intent === i)?.usage, w.env.policy.entry(i).usage, i);
  } finally { await w.close(); }
});

test('hint：params の形の誤りには result.hint（error.hint）で正しい形を返す（受け取りで断る時も、実行で断る時も）', async () => {
  const w = await world();
  try {
    const r = await w.duet('gdrive.read', {});
    assert.deepEqual(code(r), ['rejected', 'params_invalid']);
    assert.equal(r.error.hint, w.env.policy.entry('gdrive.read').usage);
    for (const [intent, params] of [['gdrive.artifact.link', {}], ['gdrive.artifact.link', { artifact_id: 'x1234567890', path: '/BIZ-B_AI成果物/a.pdf' }], ['gdrive.artifact.revise', { body: 'z' }]]) {
      const t = await w.duet(intent, params);
      assert.deepEqual(code(t), ['failed', 'params_artifact_id_or_path'], `${intent} ${JSON.stringify(params)}`);
      assert.equal(t.error.hint, w.env.policy.entry(intent).usage);
    }
    assert.equal(nonReadCalls(w.g).length, 0);
  } finally { await w.close(); }
});

test('gdrive.list：path を省くと一番上（{"path":"/"} と同じ・除外は出ない）。work.copy の from は省くと gdrive', async () => {
  const w = await world();
  try {
    const a = await w.duet('gdrive.list', {});
    const b = await w.duet('gdrive.list', { path: '/' });
    assert.equal(a.state, 'succeeded', JSON.stringify(a.error));
    assert.deepEqual(a.result.entries.map((x) => x.name), b.result.entries.map((x) => x.name));
    assert.ok(!a.result.entries.some((x) => x.name === '私的'));
    assert.equal(a.result.path, '/');
    const c = await w.duet('gdrive.work.copy', { path: '/会社/現場/打合せメモ.txt' });
    assert.equal(c.state, 'succeeded', JSON.stringify(c.error));
    assert.equal(c.result.source.provider, 'gdrive');
  } finally { await w.close(); }
});

test('path での指定：gdrive.search・list が返す path で成果物のリンク・改訂ができる（id と同じ物）', async () => {
  const w = await world();
  try {
    const s = await w.duet('gdrive.artifact.save', { title: '報告書', format: 'md', body: '一版' });
    assert.equal(s.state, 'succeeded', JSON.stringify(s.error));
    const p = `/BIZ-B_AI成果物/${month(w)}/${s.result.artifact.name}`;
    const l = await w.duet('gdrive.artifact.link', { path: p });
    assert.equal(l.state, 'succeeded', JSON.stringify(l.error));
    assert.equal(l.result.id, s.result.artifact.id);
    const r = await w.duet('gdrive.artifact.revise', { path: p, body: '二版' });
    assert.equal(r.state, 'succeeded', JSON.stringify(r.error));
    assert.equal(r.result.artifact.version, 2);
    assert.equal(r.result.previous.id, s.result.artifact.id);
  } finally { await w.close(); }
});

test('path での指定の守り：原本・除外・他のブランド・同じ名前の偽の folder・機微の作業コピー・owner でない依頼元は断る（原本は変わらない）', async () => {
  const w = await world();
  try {
    const before = w.originals();
    // 偽物：Human が作った同じ名前の folder（この道具の印が無い）。成果物の root がまだ無い時
    w.g.put('/BIZ-B_AI成果物/偽物.pdf', 'fake');
    assert.deepEqual(code(await w.duet('gdrive.artifact.link', { path: '/BIZ-B_AI成果物/偽物.pdf' })), ['failed', 'gdrive_artifact_not_found']);
    // 原本（成果物の folder の外）・除外
    for (const p of ['/会社/現場/見積書.docx', '/私的/日記.txt']) {
      assert.deepEqual(code(await w.duet('gdrive.artifact.link', { path: p })), ['failed', 'gdrive_artifact_not_found'], p);
      assert.deepEqual(code(await w.duet('gdrive.artifact.revise', { path: p, body: 'x' })), ['failed', 'gdrive_artifact_not_found'], p);
    }
    // 除外の名前（通帳）を含む成果物は、path では引けない（除外は誰にも返さない）
    const d = await w.duet('gdrive.artifact.save', { title: '通帳の写し', format: 'md', body: 'x' });
    assert.equal(d.state, 'succeeded', JSON.stringify(d.error));
    const dp = `/BIZ-B_AI成果物/${month(w)}/${d.result.artifact.name}`;
    const dl = code(await w.duet('gdrive.artifact.link', { path: dp }));
    assert.equal(dl[0], 'failed');
    assert.ok(['gdrive_artifact_not_found', 'gdrive_path_not_allowed'].includes(dl[1]), dl[1]);
    // 他のブランドの成果物
    const writer = createGdriveWriter({ credentials: w.g.writeCredentials, api: w.g.base, oauth: w.g.base });
    const { artifactFolder } = await import('../scripts/lib/task-hub/gdrive-artifact-handlers.mjs');
    const other = await artifactFolder(writer, { business: 'biz-a', kind: 'month', now: w.env.clock.t, offsetMin: 540 });
    await writer.upload({ name: '他_v1.md', parentId: other.id, bytes: Buffer.from('y'), mediaType: 'text/markdown', appProperties: { enexus_kind: 'artifact', enexus_series: 't-y', enexus_version: '1', enexus_format: 'md' } });
    assert.deepEqual(code(await w.duet('gdrive.artifact.link', { path: `/BIZ-A_AI成果物/${month(w)}/他_v1.md` })), ['failed', 'gdrive_artifact_not_found']);
    // 機微の原本の作業コピー（copy_sensitive が false）
    assert.deepEqual(code(await w.duet('gdrive.work.copy', { path: '/会社/労務/勤怠.txt' })), ['failed', 'gdrive_copy_sensitive_not_allowed']);
    // owner でない依頼元（Grok など）は Google に問い合わせる前に断る
    const calls = w.g.state.calls.length;
    assert.deepEqual(code(await w.grok('gdrive.artifact.link', { path: `/BIZ-B_AI成果物/${month(w)}/x.md` })), NA);
    assert.equal(w.g.state.calls.length, calls);
    assert.deepEqual(w.originals(), before);
  } finally { await w.close(); }
});

// ---- 2026-12-12 Human 指示：Drive の読み取り 4 つを quick の回へ・dropbox.list と search にも usage ----
test('quick の回：Drive の list・search・read・link は quick で走り、save・revise・work.copy は 5 分の回まで queued のまま', async () => {
  const { quickEligible } = await import('../scripts/lib/task-hub/runner.mjs');
  const w = await world();
  try {
    const put = async (intent, params) => {
      dropInbox(w.env.inbox, `q-${Math.random().toString(36).slice(2)}.json`, seal(envelope({ intent, params, business: 'biz-b' }), { channel: 'chan-front', source: 'duet-sim' }));
      const [r] = await ingestInbox(w.env.inbox, { keyFor, now: w.env.clock.t, store: w.env.store, policy: w.env.policy });
      return r.task_id;
    };
    const reads = [await put('gdrive.list', {}), await put('gdrive.search', { query: '見積' }), await put('gdrive.read', { path: '/会社/現場/打合せメモ.txt' })];
    const writes = [await put('gdrive.artifact.save', { title: 'q', format: 'md', body: 'q' }), await put('gdrive.work.copy', { path: '/会社/現場/打合せメモ.txt' })];
    const config = { ...w.env.config, services: { gdrive: () => createGdrive({ credentials: w.g.credentials, api: w.g.base, oauth: w.g.base }), gdriveWriter: () => createGdriveWriter({ credentials: w.g.writeCredentials, api: w.g.base, oauth: w.g.base }) } };
    // 走らせる前に、5 分の回が取った（running の）task は quick が選ばない
    assert.equal(quickEligible({ ...w.env.store.readTask(reads[0]), state: 'running' }, { group: 'gdrive' }), false);
    const q = await runOnce({ store: w.env.store, policy: { ...w.env.policy, config }, handlers: w.env.handlers, now: () => (w.env.clock.t += 1000), only: quickEligible });
    assert.deepEqual(q.ran.map((x) => x.task_id).sort(), [...reads].sort());
    for (const id of reads) assert.equal(w.env.store.readTask(id).state, 'succeeded', id);
    for (const id of writes) assert.equal(w.env.store.readTask(id).state, 'queued', id);
    assert.equal(nonReadCalls(w.g).length, 0, 'quick の回は Google に書かない');
    // 成果物のリンクも quick
    await w.run();
    for (const id of writes) assert.equal(w.env.store.readTask(id).state, 'succeeded', id);
    const saved = w.env.store.readTask(writes[0]).result.artifact;
    const l = await put('gdrive.artifact.link', { artifact_id: saved.id });
    const q2 = await runOnce({ store: w.env.store, policy: { ...w.env.policy, config }, handlers: w.env.handlers, now: () => (w.env.clock.t += 1000), only: quickEligible });
    assert.deepEqual(q2.ran.map((x) => x.task_id), [l]);
    assert.equal(w.env.store.readTask(l).state, 'succeeded');
  } finally { await w.close(); }
});

test('usage：dropbox.list と dropbox.search にも呼び方の 1 行（params の例つき）。形の誤りでは hint で返る', async () => {
  const { isHint } = await import('../scripts/lib/task-hub/envelope.mjs');
  const w = await world();
  try {
    for (const i of ['dropbox.list', 'dropbox.search']) {
      const u = w.env.policy.entry(i)?.usage;
      assert.ok(isHint(u), `${i} に usage が無い`);
      assert.match(u, /\{"[a-z_]+":/, i);
      const r = await w.human(i, { bad: 1 });
      assert.deepEqual(code(r), ['rejected', 'params_invalid'], i);
      assert.equal(r.error.hint, u, i);
    }
  } finally { await w.close(); }
});
