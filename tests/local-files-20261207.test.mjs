// Mac の許可した folder の検索・読み取りと AI 作業領域の下書き（2026-12-07・P2・P6）。作り物の folder だけを使う
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FilesError, readLocalFile, resolveInArea, searchFiles, slugOf, validateFilesConfig, writeDraft } from '../scripts/lib/files/local-files.mjs';
import { FILE_HANDLERS } from '../scripts/lib/task-hub/file-handlers.mjs';
import { validateConfig } from '../scripts/lib/task-hub/policy.mjs';

function setup() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lf-')));
  const docs = path.join(root, 'docs');
  const work = path.join(root, 'ai-work');
  mkdirSync(path.join(docs, 'sub'), { recursive: true });
  mkdirSync(path.join(work, 'e-nexus'), { recursive: true });
  writeFileSync(path.join(docs, '現場メモ_2026.md'), '# 現場メモ\n足場の点検 予定\nAPI key: sk-live-abcdef0123456789abcdef\n連絡先 test@example.com\n');
  writeFileSync(path.join(docs, 'sub', 'report.txt'), 'monthly summary\n点検 結果 良好\n');
  writeFileSync(path.join(docs, '.hidden.md'), '点検 secret');
  writeFileSync(path.join(docs, 'server.pem'), '点検');
  writeFileSync(path.join(docs, 'password-list.txt'), '点検');
  mkdirSync(path.join(docs, 'Trading'), { recursive: true });
  writeFileSync(path.join(docs, 'Trading', 'log.md'), '点検');
  const outside = path.join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'leak.md'), '点検 outside');
  symlinkSync(outside, path.join(docs, 'link'));
  symlinkSync(path.join(outside, 'leak.md'), path.join(docs, 'leak.md'));
  const files = { areas: { docs: { root: docs, businesses: ['e-nexus'] }, 'ai-work': { root: work, businesses: ['e-nexus', 'e-step'], per_business: true, writable: true } }, drafts_area: 'ai-work' };
  const cfg = validateFilesConfig(files, ['e-nexus', 'e-step'], { home: '/nonexistent-home' });
  return { root, docs, work, files, cfg };
}

test('config：危ない root・書ける area の business 分け・未知の key は拒む', () => {
  const home = '/Users/x';
  const ok = (files) => validateFilesConfig(files, ['e-nexus'], { home });
  const bad = (files) => assert.throws(() => ok(files), (e) => e instanceof FilesError && e.code === 'files_config_invalid');
  bad({ areas: { a: { root: '/', businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: home, businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: `${home}/.ssh`, businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: `${home}/Library/Mail`, businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: `${home}/e-nexus-runtime/mac-runtime-state/task-hub`, businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: '/etc', businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: 'relative/path', businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: `${home}/docs`, businesses: ['other-biz'] } } });
  bad({ areas: { a: { root: `${home}/docs`, businesses: ['e-nexus'], writable: true } } }); // per_business 無しの書ける area
  bad({ areas: { a: { root: `${home}/docs`, businesses: ['e-nexus'] } }, drafts_area: 'a' }); // 書けない area を下書きに
  bad({ areas: { a: { root: `${home}/docs`, businesses: ['e-nexus'], extra: 1 } } });
  bad({ areas: {}, other: 1 });
  assert.equal(ok({ areas: { a: { root: `${home}/docs`, businesses: ['e-nexus'] } } }).areas.size, 1);
  // Task Hub の config の検査にも入っている
  assert.throws(() => validateConfig({ businesses: ['e-nexus'], sources: {}, files: { areas: { a: { root: '/', businesses: ['e-nexus'] } } } }), /files/);
});

test('file.search：名前と本文で探す・隠し file・鍵らしい名前・Trading・symlink の先は出さない・他の business の area は見えない', () => {
  const { cfg } = setup();
  const r = searchFiles({ cfg, business: 'e-nexus', query: '点検' });
  const paths = r.items.map((x) => x.path).sort();
  assert.deepEqual(paths, ['sub/report.txt', '現場メモ_2026.md']);
  const memo = r.items.find((x) => x.path === '現場メモ_2026.md');
  assert.equal(memo.match, 'content');
  assert.equal(memo.lines[0].text, '足場の点検 予定');
  assert.equal(searchFiles({ cfg, business: 'e-nexus', query: '現場メモ' }).items[0].match, 'name');
  assert.equal(searchFiles({ cfg, business: 'e-nexus', query: '点検', ext: ['txt'] }).items.length, 1);
  assert.equal(searchFiles({ cfg, business: 'e-nexus', query: '点検', modified_after: undefined, modifiedAfter: '2999-01-01' }).items.length, 0);
  assert.equal(searchFiles({ cfg, business: 'e-step', query: '点検' }).items.length, 0, 'e-step は docs の area を使えない');
  assert.throws(() => searchFiles({ cfg, business: 'e-step', query: '点検', area: 'docs' }), (e) => e.code === 'file_area_not_allowed');
  assert.throws(() => searchFiles({ cfg, business: 'e-nexus', query: 'a b c d' }), (e) => e.code === 'file_query_invalid');
});

test('file.read：中身と参照元・鍵と連絡先は伏せる・.. と symlink と除外の名前は拒む', async () => {
  const { cfg } = setup();
  const r = await readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel: '現場メモ_2026.md' });
  assert.equal(r.source.path, '現場メモ_2026.md');
  assert.match(r.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(r.content_is_data, true);
  const text = JSON.stringify(r);
  assert.ok(text.includes('足場の点検 予定'));
  assert.ok(!text.includes('sk-live-abcdef0123456789abcdef'), 'key は伏せる');
  assert.ok(!text.includes('test@example.com'), 'mail は伏せる');
  for (const [rel, code] of [['../outside/leak.md', 'file_path_invalid'], ['/etc/hosts', 'file_path_invalid'], ['link/leak.md', 'file_not_allowed'], ['leak.md', 'file_not_allowed'], ['.hidden.md', 'file_not_allowed'], ['server.pem', 'file_not_allowed'], ['password-list.txt', 'file_not_allowed'], ['Trading/log.md', 'file_not_allowed'], ['sub/../現場メモ_2026.md', 'file_path_invalid'], ['nothing.md', 'file_not_found']]) {
    await assert.rejects(() => readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel }), (e) => e.code === code, rel);
  }
  await assert.rejects(() => readLocalFile({ cfg, business: 'e-step', area: 'docs', rel: '現場メモ_2026.md' }), (e) => e.code === 'file_area_not_allowed');
});

test('draft.write：新しい版として書く・上書きしない・同じ task は 1 つ・出典と manifest・他の business の下書きは見えない', () => {
  const { cfg, work } = setup();
  const now = Date.parse('2026-12-07T05:00:00Z');
  const t1 = { task_id: 't-20261207050000-aaaaaaaa', source: 'duet-commander', idempotency_key: 'draft-0001-abcd' };
  const a = writeDraft({ cfg, business: 'e-nexus', task: t1, params: { title: '週報 下書き', body: '# 週報\n本文', kind: 'report', sources: [{ type: 'vault', ref: '02_Development-Logs/x.md' }] }, now });
  assert.equal(a.path, 'drafts/2026-12/週報-下書き.v1.md');
  assert.equal(a.status, 'draft');
  const file = path.join(work, 'e-nexus', a.path);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^---\ntitle: "週報 下書き"/);
  assert.match(text, /status: "draft"/);
  assert.match(text, /requested_by: "duet-commander"/);
  assert.match(text, /sources: \[\{"type":"vault","ref":"02_Development-Logs\/x.md"\}\]/);
  // 同じ task の再実行は同じ版
  const again = writeDraft({ cfg, business: 'e-nexus', task: t1, params: { title: '週報 下書き', body: '別の本文' }, now });
  assert.equal(again.duplicate, true);
  assert.equal(again.path, a.path);
  assert.ok(readFileSync(file, 'utf8').includes('本文') && !readFileSync(file, 'utf8').includes('別の本文'), '上書きしない');
  // 別の task・同じ題 → v2。revises でも v3
  const b = writeDraft({ cfg, business: 'e-nexus', task: { task_id: 't-2', source: 'duet-commander' }, params: { title: '週報 下書き', body: 'v2' }, now });
  assert.equal(b.path, 'drafts/2026-12/週報-下書き.v2.md');
  const c = writeDraft({ cfg, business: 'e-nexus', task: { task_id: 't-3', source: 'duet-commander' }, params: { title: '直し', body: 'v3', revises: a.path }, now });
  assert.equal(c.path, 'drafts/2026-12/週報-下書き.v3.md');
  assert.match(readFileSync(path.join(work, 'e-nexus', c.path), 'utf8'), /revises: "drafts\/2026-12\/週報-下書き.v1.md"/);
  assert.equal(readdirSync(path.join(work, 'e-nexus', 'drafts', '2026-12')).length, 3);
  const manifest = readFileSync(path.join(work, 'e-nexus', 'manifest.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(manifest.map((m) => m.version), [1, 2, 3]);
  // 下書きは file.read（ai-work）で読める・e-step からは見えない
  assert.equal(searchFiles({ cfg, business: 'e-nexus', query: '週報', area: 'ai-work' }).items.length >= 3, true);
  assert.equal(searchFiles({ cfg, business: 'e-step', query: '週報', area: 'ai-work' }).items.length, 0);
  // revises は area の中の下書きだけ
  assert.throws(() => writeDraft({ cfg, business: 'e-nexus', task: { task_id: 't-4' }, params: { title: 'x', body: 'y', revises: '../e-step/drafts/2026-12/a.v1.md' } }), (e) => e.code === 'file_path_invalid');
  assert.throws(() => writeDraft({ cfg, business: 'e-nexus', task: { task_id: 't-5' }, params: { title: 'x', body: 'y', revises: 'manifest.jsonl' } }), (e) => e.code === 'draft_revises_invalid');
  assert.throws(() => writeDraft({ cfg, business: 'e-nexus', task: { task_id: 't-6' }, params: { title: 'x', body: ' ' } }), (e) => e.code === 'draft_body_invalid');
});

test('slugOf：path の区切り・制御文字・先頭の点を消す', () => {
  assert.equal(slugOf('../../etc/passwd'), 'draft', '除外の語（passwd）を含む名前は使わない');
  assert.equal(slugOf('../../etc/hosts'), 'etc-hosts');
  assert.equal(slugOf('a\u0000b:c'), 'a-b-c');
  assert.equal(slugOf(''), 'draft');
  assert.equal([...slugOf('あ'.repeat(100))].length, 60);
});

test('handler：config が無ければ files_not_configured・範囲外は想定内の失敗・結果は result', async () => {
  const { files } = setup();
  const task = { task_id: 't-h1', business: 'e-nexus', source: 'duet-commander', params: { query: '点検' } };
  await assert.rejects(() => FILE_HANDLERS['file.search'].run({ task, config: {}, now: Date.now() }), (e) => e.code === 'files_not_configured');
  const r = await FILE_HANDLERS['file.search'].run({ task, config: { files, businesses: ['e-nexus', 'e-step'] }, now: Date.now() });
  assert.ok(r.result.items.length >= 1);
  await assert.rejects(() => FILE_HANDLERS['file.read'].run({ task: { ...task, params: { area: 'docs', path: '../x' } }, config: { files, businesses: ['e-nexus', 'e-step'] }, now: Date.now() }), (e) => e.code === 'file_path_invalid' && e.expected === true);
  assert.equal(existsSync(path.join(files.areas['ai-work'].root, 'e-nexus', 'manifest.jsonl')), false);
  const w = await FILE_HANDLERS['draft.write'].run({ task: { ...task, task_id: 't-h2', params: { title: 't', body: 'b' } }, config: { files, businesses: ['e-nexus', 'e-step'] }, now: Date.now() });
  assert.equal(w.result.status, 'draft');
  assert.ok(FILE_HANDLERS['file.search'].group === 'files');
});

test('resolveInArea：大文字小文字の違いで別の file へ着かない（実の名前と違う path は拒む）', () => {
  const { cfg } = setup();
  assert.throws(() => resolveInArea(cfg, 'e-nexus', 'docs', 'SUB/report.txt'), (e) => ['file_not_allowed', 'file_not_found'].includes(e.code));
  assert.equal(resolveInArea(cfg, 'e-nexus', 'docs', 'sub/report.txt').rel, 'sub/report.txt');
});

test('監査 M-1：伏せた中身を検索・query で当てられない（照合は伏せた後の文・除外の語は断る）', async () => {
  const { cfg, docs } = setup();
  writeFileSync(path.join(docs, 'keys-note.md'), 'メモ\nsk-live-abcdef0123456789abcdef\n点検\n');
  // 伏せた鍵の頭で探しても当たらない
  assert.equal(searchFiles({ cfg, business: 'e-nexus', query: 'sk-live-abc' }).items.length, 0);
  assert.equal(searchFiles({ cfg, business: 'e-nexus', query: 'test@example' }).items.length, 0);
  // 除外の話題の語は断る
  assert.throws(() => searchFiles({ cfg, business: 'e-nexus', query: 'password' }), (e) => e.code === 'file_query_denied');
  assert.throws(() => searchFiles({ cfg, business: 'e-nexus', query: '口座番号' }), (e) => e.code === 'file_query_denied');
  // file.read の query：伏せる前に当たった行も、伏せた後に含まなければ返さず数えない
  const r = await readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel: 'keys-note.md', query: 'sk-live-abc' });
  assert.equal(r.matched, 0);
  assert.equal(r.text, '');
  assert.equal(r.total_lines, 0, '数えるのは伏せた後の一致だけ');
  const ok = await readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel: 'keys-note.md', query: '点検' });
  assert.equal(ok.matched, 1);
  await assert.rejects(() => readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel: 'keys-note.md', query: 'secret' }), (e) => e.code === 'file_query_denied');
});

test('監査 M-2：大文字小文字を変えた危ない root・書ける area と他の area の重なりを拒む', () => {
  const home = '/Users/x';
  const bad = (files) => assert.throws(() => validateFilesConfig(files, ['e-nexus'], { home }), (e) => e.code === 'files_config_invalid');
  bad({ areas: { a: { root: `${home}/library/Keychains`, businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: '/library/Keychains', businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: `${home}/E-NEXUS-RUNTIME/mac-runtime-state/task-hub`, businesses: ['e-nexus'] } } });
  bad({ areas: { a: { root: `${home}/.SSH`, businesses: ['e-nexus'] } } });
  bad({ areas: { d: { root: `${home}/docs`, businesses: ['e-nexus'] }, w: { root: `${home}/docs/ai`, businesses: ['e-nexus'], per_business: true, writable: true } } });
  bad({ areas: { d: { root: `${home}/docs/sub`, businesses: ['e-nexus'] }, w: { root: `${home}/docs`, businesses: ['e-nexus'], per_business: true, writable: true } } });
  bad({ areas: { d: { root: `${home}/Docs`, businesses: ['e-nexus'] }, w: { root: `${home}/docs`, businesses: ['e-nexus'], per_business: true, writable: true } } });
  assert.equal(validateFilesConfig({ areas: { d: { root: `${home}/docs`, businesses: ['e-nexus'] }, w: { root: `${home}/ai-work`, businesses: ['e-nexus'], per_business: true, writable: true } } }, ['e-nexus'], { home }).areas.size, 2);
});

test('監査 L-4：manifest の壊れた行があっても同じ task は同じ版', () => {
  const { cfg, work } = setup();
  const t = { task_id: 't-l4', source: 'duet-commander' };
  const a = writeDraft({ cfg, business: 'e-nexus', task: t, params: { title: 'a', body: 'b' } });
  writeFileSync(path.join(work, 'e-nexus', 'manifest.jsonl'), `{broken\n${readFileSync(path.join(work, 'e-nexus', 'manifest.jsonl'), 'utf8')}`);
  const b = writeDraft({ cfg, business: 'e-nexus', task: t, params: { title: 'a', body: 'b' } });
  assert.equal(b.path, a.path);
  assert.equal(b.duplicate, true);
});

test('監査 R-1・N-1：まだ無い root の親の symlink で原本の中へ書ける area を置けない・query 付きでも続きを読める', async () => {
  const { root, docs, cfg } = setup();
  symlinkSync(docs, path.join(root, 'alias'));
  assert.throws(() => validateFilesConfig({ areas: { d: { root: docs, businesses: ['e-nexus'] }, w: { root: path.join(root, 'alias', 'ai-new'), businesses: ['e-nexus'], per_business: true, writable: true } } }, ['e-nexus'], { home: '/nonexistent-home' }), (e) => e.code === 'files_config_invalid');
  writeFileSync(path.join(docs, 'many.txt'), Array.from({ length: 600 }, (_, i) => `点検 行 ${i + 1} ${'x'.repeat(40)}`).join('\n'));
  const r1 = await readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel: 'many.txt', query: '点検' });
  assert.equal(r1.matched, 600);
  assert.equal(r1.truncated, true);
  assert.ok(Number.isInteger(r1.next_from_line));
  const r2 = await readLocalFile({ cfg, business: 'e-nexus', area: 'docs', rel: 'many.txt', query: '点検', fromLine: r1.next_from_line });
  assert.ok(r2.text.startsWith(`点検 行 ${r1.next_from_line} `));
});
