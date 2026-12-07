/**
 * dropbox.read（2026-12-07・Human 方針「許可範囲の読み取りは承認不要」）：許可フォルダの Excel・Word・文字の file の中身を auto で読む。
 * 外の依頼（human-cli 以外）は external の範囲だけ・見積（L2）のフォルダ・読ませない名前は読めない・PDF は 2026-12-07 から別の試験〔pdf-extract-20261207〕・削除の intent は forbidden。
 * 模擬の Dropbox（loopback）と作り物の名前だけ。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDropbox } from '../scripts/lib/dropbox/client.mjs';
import { docxLines, extractContent, kindOf, pageLines, textLines } from '../scripts/lib/dropbox/extract.mjs';
import { ingestInbox, submitLocal } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { makeEntry, writeZip } from '../scripts/lib/xlsx/zip.mjs';
import { startDropboxMock } from './dropbox-mock.mjs';
import { dropInbox, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';
import { fixtureWorkbook } from './xlsx-fixture.mjs';

const ROOT = '/業務/資料';
const docx = (paras) => writeZip([makeEntry('[Content_Types].xml', Buffer.from('<Types/>')), makeEntry('word/document.xml', Buffer.from(`<w:document><w:body>${paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')}<w:tbl><w:tr><w:tc><w:p><w:r><w:t>足場</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1,700円</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`))]);

async function world() {
  const read = await startDropboxMock({ role: 'read' });
  const dir = mkdtempSync(path.join(tmpdir(), 'dbx-read-'));
  read.put(`${ROOT}/単価表.xlsx`, fixtureWorkbook());
  read.put(`${ROOT}/仕様書.docx`, docx(['第1章 概要', '外壁の足場 &amp; 養生']));
  read.put(`${ROOT}/メモ.txt`, Buffer.from(Array.from({ length: 400 }, (_, i) => `行 ${i + 1} 足場の記録`).join('\n')));
  read.put(`${ROOT}/sjis.csv`, Buffer.from([0x82, 0xa0, 0x2c, 0x31, 0x0a])); // 「あ,1」の Shift_JIS
  read.put(`${ROOT}/図面.pdf`, Buffer.from('%PDF-1.4 fake'));
  read.put(`${ROOT}/図面.dwg`, Buffer.from('x'));
  read.put(`${ROOT}/契約/基本契約書.txt`, Buffer.from('契約の本文'));
  read.put(`${ROOT}/作業員名簿.txt`, Buffer.from('名前の一覧'));
  read.put('/業務/見積/見積書.xlsx', fixtureWorkbook({ macro: false }));
  const reader = read.client(createDropbox);
  const services = { backupDir: dir, historyDir: dir, dropbox: () => reader };
  const env = makeEnv({ config: {
    sources: { 'duet-sim': { channels: ['chan-front'], businesses: ['biz-b'], intents: ['dropbox.read', 'dropbox.delete', 'file.remove'] }, 'human-cli': { channels: ['local-cli'], businesses: ['biz-b'] } },
    businesses: ['biz-a', 'biz-b'],
    dropbox: { businesses: { 'biz-b': { read_only: true, read_roots: ['/業務/資料'], estimate_roots: ['/業務/見積'], output_root: '/biz-b', external: { deny_roots: [`${ROOT}/契約`] } } } },
  } });
  const config = { ...env.config, services };
  const run = () => runOnce({ store: env.store, policy: { ...env.policy, config }, handlers: env.handlers, now: () => (env.clock.t += 1000) });
  const duet = async (intent, params) => {
    dropInbox(env.inbox, `r-${Math.random().toString(36).slice(2)}.json`, seal(envelope({ intent, params, business: 'biz-b' }), { channel: 'chan-front', source: 'duet-sim' }));
    const [r] = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
    await run();
    return env.store.readTask(r.task_id);
  };
  const human = async (intent, params) => { const r = await submitLocal(envelope({ intent, params, business: 'biz-b' }), { store: env.store, policy: env.policy, now: env.clock.t }); await run(); return env.store.readTask(r.task_id); };
  const close = async () => { await read.close(); rmSync(dir, { recursive: true, force: true }); rmSync(env.root, { recursive: true, force: true }); };
  return { duet, human, close, boards: () => env.store.listOutbox().map((o) => o.body).join('\n') };
}

test('dropbox.read：Excel・Word・文字（Shift_JIS も）を承認なしで読む・参照元（path・rev・更新日時・content_hash）つき・続きは next_from_line', async () => {
  const w = await world();
  try {
    const x = await w.duet('dropbox.read', { path: `${ROOT}/単価表.xlsx` });
    assert.equal(x.state, 'succeeded');
    assert.equal(x.class, 'auto');
    assert.equal(x.result.kind, 'sheet');
    assert.ok(x.result.rows.length > 0);
    assert.equal(x.result.source.path, `${ROOT}/単価表.xlsx`);
    assert.ok(x.result.source.rev && x.result.source.content_hash && x.result.source.server_modified);
    const d = await w.duet('dropbox.read', { path: `${ROOT}/仕様書.docx` });
    assert.match(d.result.text, /第1章 概要\n外壁の足場 & 養生/);
    assert.match(d.result.text, /足場\t1,700円/);
    const t = await w.duet('dropbox.read', { path: `${ROOT}/メモ.txt` });
    assert.equal(t.result.truncated, true);
    const t2 = await w.duet('dropbox.read', { path: `${ROOT}/メモ.txt`, from_line: t.result.next_from_line });
    assert.equal(t2.result.start_line, t.result.next_from_line);
    const q = await w.duet('dropbox.read', { path: `${ROOT}/メモ.txt`, query: '行 12 ' });
    assert.equal(q.result.matched, 1);
    assert.match((await w.duet('dropbox.read', { path: `${ROOT}/sjis.csv` })).result.text, /^あ,1/);
  } finally { await w.close(); }
});

test('dropbox.read の範囲：外に見せない場所・見積（L2）・読ませない名前・PDF 以外の種類は読めない（在るか無いかも同じ答え）。削除の intent は forbidden', async () => {
  const w = await world();
  try {
    const code = (t) => [t.state, t.error?.code];
    assert.deepEqual(code(await w.duet('dropbox.read', { path: `${ROOT}/契約/基本契約書.txt` })), ['failed', 'dropbox_path_not_allowed']);
    assert.deepEqual(code(await w.duet('dropbox.read', { path: `${ROOT}/契約/無い.txt` })), ['failed', 'dropbox_path_not_allowed']);
    assert.equal((await w.human('dropbox.read', { path: `${ROOT}/契約/基本契約書.txt` })).state, 'succeeded', 'Mac の端末（human-cli）は読める');
    assert.deepEqual(code(await w.duet('dropbox.read', { path: '/業務/見積/見積書.xlsx' })), ['failed', 'dropbox_path_not_allowed']);
    assert.deepEqual(code(await w.duet('dropbox.read', { path: `${ROOT}/作業員名簿.txt` })), ['failed', 'dropbox_path_not_allowed']);
    assert.deepEqual(code(await w.duet('dropbox.read', { path: `${ROOT}/図面.dwg` })), ['failed', 'dropbox_read_type_not_supported']);
    assert.ok(!w.boards().includes('契約の本文'));
    // 削除は承認でも動かない（forbidden）
    for (const intent of ['dropbox.delete', 'file.remove']) assert.equal((await w.duet(intent, { path: `${ROOT}/メモ.txt` })).class, 'forbidden', intent);
  } finally { await w.close(); }
});

test('extract：種類の判定・Word の実体の無い zip・壊れた文字・行の切り方', async () => {
  assert.equal(kindOf('a.XLSX'), 'sheet');
  assert.equal(kindOf('a.docx'), 'docx');
  assert.equal(kindOf('a.pdf'), 'pdf');
  assert.equal(kindOf('a.dwg'), null);
  assert.equal(kindOf('a'), null);
  assert.throws(() => docxLines(writeZip([makeEntry('x.xml', Buffer.from('<x/>'))])), { code: 'docx_not_document' });
  await assert.rejects(extractContent(Buffer.from('x'), 'a.dwg'), { code: 'dropbox_read_type_not_supported' });
  assert.deepEqual(textLines(Buffer.from('﻿a\r\nb')), ['a', 'b']);
  const p = pageLines(Array.from({ length: 10 }, () => 'あ'.repeat(100)), { budget: 700 });
  assert.equal(p.truncated, true);
  assert.equal(p.next_from_line, p.end_line + 1);
});
