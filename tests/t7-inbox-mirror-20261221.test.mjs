// T7 の作業場所・Dropbox の Mac mini受付・夜中の控え・Duet のメモ・T7 の検索（2026-12-21・Human 決定）。
// 本物の Dropbox・T7・ディスクには触れない：偽の受付（memory）と一時フォルダだけ。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { contentHash } from '../scripts/lib/dropbox/content-hash.mjs';
import { DAY_MAX_BYTES, INBOX_ROOT, assertInboxPath, inboxView, looksBroken, runInboxCycle, takeLock } from '../scripts/lib/inbox/dropbox-inbox.mjs';
import { MARKER, MIRROR_DIR, OLD_DIR, enroll, findTargets, mirrorOnce, nightly } from '../scripts/lib/t7/mirror.mjs';
import { writeT7Memo } from '../scripts/lib/t7/memo.mjs';
import { jstParts, loadT7Layout, resolveDir, safeFileName } from '../scripts/lib/t7/t7.mjs';
import { apply as applyLayout, inspect as inspectLayout } from '../scripts/t7-layout.mjs';
import { searchFiles, readLocalFile, validateFilesConfig } from '../scripts/lib/files/local-files.mjs';
import { validateConfig } from '../scripts/lib/task-hub/policy.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 't7-'));
const yes = () => true;
const layout = loadT7Layout();
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
const NOON = Date.parse('2026-12-21T03:00:00Z'); // 日本時間 12:00
const NIGHT = Date.parse('2026-12-20T17:00:00Z'); // 日本時間 2:00

/** 偽の受付（Dropbox の App folder の中の /Mac mini受付）。files：path → { bytes, rev } */
function fakeDropbox(files = new Map(), { corrupt = new Set(), bumpRevOnDelete = new Set() } = {}) {
  const calls = [];
  const folders = new Set([INBOX_ROOT, `${INBOX_ROOT}/E-STEP`, `${INBOX_ROOT}/E-NEXUS`, `${INBOX_ROOT}/E-STEP/受付できなかった`, `${INBOX_ROOT}/E-NEXUS/受付できなかった`]);
  let revN = 100;
  const lower = (p) => p.normalize('NFC').toLowerCase();
  const put = (p, bytes) => { files.set(p, { bytes: Buffer.from(bytes), rev: `r${revN += 1}` }); };
  for (const [p, v] of [...files]) if (Buffer.isBuffer(v) || typeof v === 'string') put(p, v);
  const under = (p, base) => lower(p).startsWith(`${lower(base)}/`);
  const meta = (p) => { const f = files.get(p); return { tag: 'file', name: path.posix.basename(p), path: p, size: f.bytes.length, rev: f.rev, server_modified: '2026-12-21T00:00:00Z', content_hash: contentHash(f.bytes) }; };
  const dbx = {
    calls, files, folders, put,
    async listAll(p) {
      assertInboxPath(p); calls.push(['list', p]);
      const out = [];
      for (const d of folders) if (under(d, p)) out.push({ tag: 'folder', name: path.posix.basename(d), path: d });
      for (const f of files.keys()) if (under(f, p)) out.push(meta(f));
      return out;
    },
    async *downloadStream(p) {
      assertInboxPath(p); calls.push(['download', p]);
      const b = Buffer.from(files.get(p).bytes);
      if (corrupt.has(p)) b[0] ^= 0xff;
      yield b.subarray(0, Math.ceil(b.length / 2)); yield b.subarray(Math.ceil(b.length / 2));
    },
    async metadata(p) { assertInboxPath(p); if (!files.has(p)) throw Object.assign(new Error('nf'), { code: 'dropbox_path_not_found' }); return meta(p); },
    async move(from, to) {
      assertInboxPath(from); assertInboxPath(to); calls.push(['move', from, to]);
      let dest = to; let n = 1;
      while (files.has(dest)) { n += 1; dest = to.replace(/(\.[^./]+)?$/, ` (${n})$1`); }
      files.set(dest, files.get(from)); files.delete(from);
      return { tag: 'file', name: path.posix.basename(dest), path: dest };
    },
    async deleteRev(p, rev) {
      assertInboxPath(p); calls.push(['delete', p, rev]);
      if (bumpRevOnDelete.has(p)) { bumpRevOnDelete.delete(p); put(p, Buffer.concat([files.get(p).bytes, Buffer.from('new')])); throw Object.assign(new Error('c'), { code: 'dropbox_path_write' }); }
      if (files.get(p)?.rev !== rev) throw Object.assign(new Error('c'), { code: 'dropbox_path_write' });
      files.delete(p);
    },
    async deleteFolderIfEmpty(p) { assertInboxPath(p); calls.push(['rmdir', p]); folders.delete(p); return true; },
    async uploadText(p, text) { assertInboxPath(p); calls.push(['upload', p]); put(p, text); return { name: path.posix.basename(p) }; },
  };
  return dbx;
}

function fakeT7() {
  const root = tmp();
  applyLayout(root, layout, { mounted: yes });
  return root;
}

test('受付：E-STEP と E-NEXUS の物が T7 の決まった場所に入り、中身が同じで、その版だけ受付から消える', async () => {
  const root = fakeT7(); const state = tmp();
  try {
    const dbx = fakeDropbox(new Map([[`${INBOX_ROOT}/E-STEP/【試験】見積.pdf`, PDF], [`${INBOX_ROOT}/E-NEXUS/フォルダ/【試験】画像.png`, Buffer.from('89504e470d0a1a0a0000', 'hex')]]));
    dbx.folders.add(`${INBOX_ROOT}/E-NEXUS/フォルダ`);
    const s = await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
    assert.equal(s.brands['e-step'].received, 1);
    assert.equal(s.brands['e-nexus'].received, 1);
    const m = jstParts(NOON).month;
    assert.deepEqual(readFileSync(path.join(root, '01_E-STEP', '05_受付から来た物', m, '【試験】見積.pdf')), PDF);
    assert.ok(existsSync(path.join(root, '02_E-NEXUS', '05_受付から来た物', m, 'フォルダ', '【試験】画像.png')));
    assert.equal([...dbx.files.keys()].filter((p) => !p.includes('受付できなかった')).length, 0, '受付は空');
    assert.ok(dbx.calls.some(([k, p, rev]) => k === 'delete' && p.endsWith('見積.pdf') && /^r\d+$/.test(rev)), 'parent_rev つきで消す');
    assert.ok(!dbx.calls.some(([k]) => k === 'rmdir'), '空になったフォルダは 1 回目では消さない（上げている途中かもしれない）');
    await runInboxCycle({ dbx, root, state, now: NOON + 300_000, mounted: yes });
    assert.ok(dbx.calls.some(([k, p]) => k === 'rmdir' && p.endsWith('/フォルダ')), '2 回続けて空なら消す');
    const rec = readFileSync(path.join(state, 'received.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rec.length, 2);
    assert.ok(rec.every((r) => /^[0-9a-f]{64}$/.test(r.sha256)));
    assert.equal(inboxView({ inbox: { state } }, 'e-step', NOON).brands['e-step'].waiting, 0);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('受付：壊れた物・同じ名前・機械のファイルは「受付できなかった」へ理由つきで移り、T7 の物は上書きされない', async () => {
  const root = fakeT7(); const state = tmp();
  try {
    const m = jstParts(NOON).month;
    const dir = resolveDir(root, ['01_E-STEP', '05_受付から来た物', m], { create: true });
    writeFileSync(path.join(dir, '同じ.pdf'), PDF);
    const dbx = fakeDropbox(new Map([
      [`${INBOX_ROOT}/E-STEP/壊れた.pdf`, 'これは PDF ではない'],
      [`${INBOX_ROOT}/E-STEP/同じ.pdf`, Buffer.concat([PDF, Buffer.from('違う')])],
      [`${INBOX_ROOT}/E-STEP/空.txt`, ''],
      [`${INBOX_ROOT}/E-STEP/.DS_Store`, 'x'],
    ]));
    const s = await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
    assert.equal(s.brands['e-step'].received, 0);
    assert.equal(s.brands['e-step'].failed_now, 4);
    const failed = [...dbx.files.keys()].filter((p) => p.includes('/受付できなかった/'));
    for (const n of ['壊れた.pdf', '同じ.pdf', '空.txt', '.DS_Store']) {
      assert.ok(failed.some((p) => p.endsWith(`/${n}`)), n);
      assert.ok(failed.some((p) => p.endsWith(`/${n}.理由.txt`)), `${n} の理由`);
    }
    assert.match(dbx.files.get(`${INBOX_ROOT}/E-STEP/受付できなかった/同じ.pdf.理由.txt`).bytes.toString(), /同じ名前/);
    assert.deepEqual(readFileSync(path.join(dir, '同じ.pdf')), PDF, '上書きしない');
    assert.ok(!existsSync(path.join(dir, '壊れた.pdf')));
    assert.ok(!dbx.calls.some(([k]) => k === 'delete'), '受け付けていない物は消さない');
    assert.equal(s.brands['e-step'].failed_total, 4);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('受付：取った中身が Dropbox と違えば消さずに取り直し、3 回で受付できなかったへ。T7 が無い時は何も消さない', async () => {
  const root = fakeT7(); const state = tmp();
  try {
    const p = `${INBOX_ROOT}/E-NEXUS/a.pdf`;
    const dbx = fakeDropbox(new Map([[p, PDF]]), { corrupt: new Set([p]) });
    for (let i = 0; i < 2; i += 1) {
      await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
      assert.ok(dbx.files.has(p), `${i + 1} 回目は残す`);
    }
    await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
    assert.ok(!dbx.files.has(p));
    assert.ok(dbx.files.has(`${INBOX_ROOT}/E-NEXUS/受付できなかった/a.pdf`));
    assert.equal(readdirSync(path.join(root, layout.program_dir, 'inbox-staging')).length, 0, '一時 file を残さない');

    const q = `${INBOX_ROOT}/E-STEP/b.pdf`;
    const dbx2 = fakeDropbox(new Map([[q, PDF]]));
    const s = await runInboxCycle({ dbx: dbx2, root, state, now: NOON, mounted: () => false });
    assert.ok(dbx2.files.has(q));
    assert.equal(s.brands['e-step'].waiting_t7, 1);
    assert.ok(!dbx2.calls.some(([k]) => k === 'download' || k === 'delete'));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('受付：重い物は昼は待ち、夜中に取る。受付の間に入れ直された新しい版は消さない', async () => {
  const root = fakeT7(); const state = tmp();
  try {
    const big = `${INBOX_ROOT}/E-NEXUS/動画.mp4`;
    const dbx = fakeDropbox(new Map([[big, Buffer.alloc(16)]]));
    // 大きさだけ偽る（memory を使わない）
    const list0 = dbx.listAll.bind(dbx);
    dbx.listAll = async (p) => (await list0(p)).map((e) => (e.path === big ? { ...e, size: DAY_MAX_BYTES + 1 } : e));
    let s = await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
    assert.equal(s.brands['e-nexus'].waiting_night, 1);
    assert.ok(!dbx.calls.some(([k]) => k === 'download'));
    s = await runInboxCycle({ dbx, root, state, now: NIGHT, mounted: yes });
    assert.ok(dbx.calls.some(([k]) => k === 'download'), '夜は取る');

    const p = `${INBOX_ROOT}/E-STEP/c.pdf`;
    const dbx2 = fakeDropbox(new Map([[p, PDF]]), { bumpRevOnDelete: new Set([p]) });
    await runInboxCycle({ dbx: dbx2, root, state, now: NOON, mounted: yes });
    assert.ok(!dbx2.files.has(p));
    const moved = dbx2.files.get(`${INBOX_ROOT}/E-STEP/受付できなかった/c.pdf`);
    assert.ok(moved && moved.bytes.toString().endsWith('new'), '新しい版は消さずに受付できなかったへ');
    assert.ok(existsSync(path.join(root, '01_E-STEP', '05_受付から来た物', jstParts(NOON).month, 'c.pdf')), '確かめた版は T7 に残る');
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('受付：Dropbox に触る path は受付の下だけ。人が作ったばかりの空のフォルダは消さない', async () => {
  for (const bad of ['/e-step/x', '/Mac mini受付/../x', '/Mac mini受付2/x', 'Mac mini受付/x', '/']) assert.throws(() => assertInboxPath(bad), /inbox_path_outside/);
  assert.equal(assertInboxPath('/mac mini受付/E-STEP/a'), '/mac mini受付/E-STEP/a');
  const nfd = `${INBOX_ROOT}/E-STEP/${'ガ'.normalize('NFD')}.pdf`;
  assert.equal(assertInboxPath(nfd), nfd, 'Dropbox へは生の形（NFD のまま）で渡す');
  const root = fakeT7(); const state = tmp();
  try {
    const dbx = fakeDropbox(new Map());
    dbx.folders.add(`${INBOX_ROOT}/E-STEP/これから入れる`);
    await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
    assert.ok(!dbx.calls.some(([k]) => k === 'rmdir'));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('名前：exFAT で使えない字・見えない字・先頭の点を直す。中身の頭と拡張子', () => {
  assert.equal(safeFileName('a:b?c*.pdf'), 'a：b？c＊.pdf');
  assert.equal(safeFileName('.hidden'), '_hidden');
  assert.equal(safeFileName('x\u200B\u202Ey.txt '), 'xy.txt');
  assert.equal(safeFileName('...'), null);
  assert.equal(safeFileName('ガ'.normalize('NFD')), 'ガ');
  assert.equal(looksBroken('a.pdf', Buffer.from('hello world 12345'), 17), 'broken');
  assert.equal(looksBroken('a.pdf', PDF, PDF.length), null);
  assert.equal(looksBroken('a.bin', Buffer.from('x'), 1), null, '知らない拡張子は通す');
  assert.equal(looksBroken('a.txt', Buffer.alloc(0), 0), 'empty');
});

test('T7 の並び：無いフォルダだけ作り、前からある物は変えない。途中の symlink は拒む', () => {
  const root = tmp();
  try {
    mkdirSync(path.join(root, 'AI-Media-Backup'));
    writeFileSync(path.join(root, 'RootCA.crt'), 'x');
    const r = applyLayout(root, layout, { mounted: yes });
    assert.equal(r.made.length, layout.dirs.length);
    assert.equal(applyLayout(root, layout, { mounted: yes }).made.length, 0);
    assert.equal(readFileSync(path.join(root, 'RootCA.crt'), 'utf8'), 'x');
    assert.deepEqual(inspectLayout(root, layout, { mounted: yes }).missing, []);
    const other = tmp();
    rmSync(path.join(root, '09_試験'), { recursive: true });
    symlinkSync(other, path.join(root, '09_試験'));
    assert.throws(() => applyLayout(root, layout, { mounted: yes }), /t7_not_dir/);
    rmSync(other, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('控え：印のあるディスクだけに写す。同じ並び・変わった物は以前の版へ・T7 で消えた物は消さない・ディスクが無ければ何もしない', () => {
  const vols = tmp(); const t7 = fakeT7();
  try {
    assert.equal(nightly({ source: t7, volumes: vols, mounted: yes }).status, 'no_disk');
    const hdd = path.join(vols, '控え');
    mkdirSync(hdd);
    mkdirSync(path.join(vols, '家の2TB'));
    writeFileSync(path.join(vols, '家の2TB', 'だいじ.txt'), 'x');
    assert.equal(nightly({ source: t7, volumes: vols, mounted: yes }).status, 'no_disk', '印の無いディスクには書かない');
    assert.equal(enroll(hdd, { t7, force: true }).enrolled, true);
    assert.throws(() => enroll(t7, { t7, force: true }), /is_t7/);
    const a = path.join(t7, '02_E-NEXUS', '02_動画素材', 'a.mp4');
    writeFileSync(a, 'v1');
    utimesSync(a, new Date('2026-12-01'), new Date('2026-12-01'));
    writeFileSync(path.join(t7, '._a'), 'appledouble');
    let r = nightly({ source: t7, volumes: vols, mounted: yes, now: NIGHT });
    assert.equal(r.status, 'done');
    assert.equal(readFileSync(path.join(hdd, MIRROR_DIR, '02_E-NEXUS', '02_動画素材', 'a.mp4'), 'utf8'), 'v1');
    assert.ok(!existsSync(path.join(hdd, MIRROR_DIR, '._a')));
    assert.ok(!existsSync(path.join(vols, '家の2TB', MIRROR_DIR)));
    r = nightly({ source: t7, volumes: vols, mounted: yes, now: NIGHT });
    assert.equal(r.copied, 0); assert.ok(r.unchanged >= 1);
    writeFileSync(a, 'v2-longer');
    r = nightly({ source: t7, volumes: vols, mounted: yes, now: NIGHT });
    assert.equal(r.updated, 1);
    assert.equal(readFileSync(path.join(hdd, MIRROR_DIR, '02_E-NEXUS', '02_動画素材', 'a.mp4'), 'utf8'), 'v2-longer');
    assert.equal(readFileSync(path.join(hdd, OLD_DIR, jstParts(NIGHT).day, '02_E-NEXUS', '02_動画素材', 'a.mp4'), 'utf8'), 'v1', '前の版が残る');
    rmSync(a);
    r = nightly({ source: t7, volumes: vols, mounted: yes, now: NIGHT });
    assert.equal(r.gone, 1);
    assert.ok(existsSync(path.join(hdd, MIRROR_DIR, '02_E-NEXUS', '02_動画素材', 'a.mp4')), 'T7 で消えても控えは消さない');
    // 時間の上限を過ぎたら新しい file に手をつけない
    writeFileSync(path.join(t7, '09_試験', 'b.txt'), 'b');
    const st = mirrorOnce({ source: t7, target: hdd, now: NIGHT, until: 0, layout });
    assert.equal(st.stopped, 'until');
    // 印のあるディスクが 2 つ＝どちらにも書かない
    mkdirSync(path.join(vols, '控え2'));
    enroll(path.join(vols, '控え2'), { t7, force: true });
    assert.equal(nightly({ source: t7, volumes: vols, mounted: yes }).status, 'several_disks');
    assert.equal(findTargets({ volumes: vols }).found.length, 2);
    assert.ok(existsSync(path.join(hdd, MARKER)));
  } finally { rmSync(vols, { recursive: true, force: true }); rmSync(t7, { recursive: true, force: true }); }
});

test('メモ：T7 の <ブランド>/06_メモ/<月>/ に 1 file。同じ task は 2 つ作らない・T7 が無ければ書かない', () => {
  const t7 = fakeT7();
  try {
    const a = writeT7Memo({ business: 'e-step', taskId: 't-20261221-abcdef12', text: '現場の鍵は事務所', now: NOON, layout, root: t7, mounted: yes });
    assert.equal(a.saved, true);
    assert.match(a.t7_path, /^01_E-STEP\/06_メモ\/2026-12\/2026-12-21_1200_abcdef12\.md$/);
    assert.match(readFileSync(path.join(t7, ...a.t7_path.split('/')), 'utf8'), /現場の鍵は事務所/);
    assert.equal(writeT7Memo({ business: 'e-step', taskId: 't-20261221-abcdef12', text: 'x', now: NOON, layout, root: t7, mounted: yes }).already, true);
    assert.equal(writeT7Memo({ business: 'e-step', taskId: 't-1', text: 'x', now: NOON, layout, root: t7, mounted: () => false }).code, 't7_missing');
    assert.equal(writeT7Memo({ business: 'other', taskId: 't-1', text: 'x', now: NOON, layout, root: t7, mounted: yes }).code, 't7_brand_unknown');
  } finally { rmSync(t7, { recursive: true, force: true }); }
});

test('T7 の検索：NFD の名前も NFC の語で見つかる。秘密の名前は誰にも、機微の名前は owner だけ', async () => {
  const t7 = fakeT7();
  try {
    const d = path.join(t7, '01_E-STEP', '04_書類');
    writeFileSync(path.join(d, '【試験】ガイド.txt'.normalize('NFD')), 'x');
    writeFileSync(path.join(d, '【試験】給与明細.pdf'), 'x');
    writeFileSync(path.join(d, '【試験】password.txt'), 'x');
    const cfg = validateFilesConfig({ areas: { 't7-estep': { root: path.join(t7, '01_E-STEP'), businesses: ['e-step'], owner_sources: ['duet-commander'] } } }, ['e-step', 'e-nexus']);
    const owner = searchFiles({ cfg, business: 'e-step', query: '試験', source: 'duet-commander' });
    const names = owner.items.map((i) => i.name);
    assert.ok(names.includes('【試験】ガイド.txt'), 'NFC で返す');
    assert.ok(names.includes('【試験】給与明細.pdf'));
    assert.ok(!names.some((n) => n.includes('password')));
    const other = searchFiles({ cfg, business: 'e-step', query: '試験', source: 'grok-bot' });
    assert.ok(!other.items.some((i) => i.name.includes('給与')));
    assert.equal(searchFiles({ cfg, business: 'e-step', query: '給与', source: 'grok-bot' }).total, 0, '機微の語で探しても在ることを教えない');
    await assert.rejects(readLocalFile({ cfg, business: 'e-step', area: 't7-estep', rel: '04_書類/【試験】給与明細.pdf', source: 'grok-bot' }), /file_not_allowed/);
    const r = await readLocalFile({ cfg, business: 'e-step', area: 't7-estep', rel: '04_書類/【試験】ガイド.txt', source: 'duet-commander' });
    assert.ok(r);
    assert.throws(() => validateFilesConfig({ areas: { w: { root: path.join(t7, 'x'), businesses: ['e-step'], per_business: true, writable: true, owner_sources: ['a'] } } }, ['e-step']), /files_config_invalid/);
  } finally { rmSync(t7, { recursive: true, force: true }); }
});

test('Task Hub の config：inbox と t7_memo の形', () => {
  const base = { businesses: ['e-nexus'], sources: { 'src-a': { channels: ['vps-intake'], businesses: ['e-nexus'] } } };
  assert.doesNotThrow(() => validateConfig({ ...base, inbox: { state: '/x' }, t7_memo: { enabled: true } }));
  assert.throws(() => validateConfig({ ...base, inbox: { state: 'relative' } }), /inbox/);
  assert.throws(() => validateConfig({ ...base, t7_memo: { enabled: 'yes' } }), /t7_memo/);
});

test('独立検品の回帰：大文字小文字だけ違う名前で上書きしない・空の lock で止まらない・長い名前は受付できなかったへ・控えの file とフォルダの入れ替わり', async () => {
  const root = fakeT7(); const state = tmp();
  try {
    const m = jstParts(NOON).month;
    const dir = resolveDir(root, ['01_E-STEP', '05_受付から来た物', m], { create: true });
    writeFileSync(path.join(dir, 'Report.PDF'), PDF);
    const dbx = fakeDropbox(new Map([[`${INBOX_ROOT}/E-STEP/report.pdf`, Buffer.concat([PDF, Buffer.from('new')])], [`${INBOX_ROOT}/E-STEP/${'x'.repeat(150)}.pdf`, PDF]]));
    const s = await runInboxCycle({ dbx, root, state, now: NOON, mounted: yes });
    assert.deepEqual(readFileSync(path.join(dir, 'Report.PDF')), PDF, '前からの物は変わらない');
    assert.ok(dbx.files.has(`${INBOX_ROOT}/E-STEP/受付できなかった/report.pdf`), '同じ名前として受付できなかったへ');
    assert.equal(s.brands['e-step'].received, 1, '長い名前は 120 字に縮めて受け付ける');
    assert.ok(readdirSync(dir).some((n) => n.length === 120 && n.endsWith('.pdf')));
    // 空の lock・古い lock
    writeFileSync(path.join(state, 'lock'), '');
    const rel = takeLock(path.join(state, 'lock'), { now: NOON });
    assert.ok(rel, '空の lock は古いとして取り直す'); rel();
    writeFileSync(path.join(state, 'lock'), `${process.pid} ${NOON - 7 * 3_600_000}`);
    const rel2 = takeLock(path.join(state, 'lock'), { now: NOON });
    assert.ok(rel2, '6 時間より古い lock は取り直す'); rel2();
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
  // 控え：控えの側に file・T7 ではフォルダ → file を以前の版へ移してから写す（毎晩止まらない）
  const t7 = fakeT7(); const hdd = tmp();
  try {
    enroll(hdd, { t7, force: true });
    mkdirSync(path.join(hdd, MIRROR_DIR, '09_試験'), { recursive: true });
    writeFileSync(path.join(hdd, MIRROR_DIR, '09_試験', 'x'), 'old file');
    mkdirSync(path.join(t7, '09_試験', 'x'));
    writeFileSync(path.join(t7, '09_試験', 'x', 'y.txt'), 'y');
    const r = mirrorOnce({ source: t7, target: hdd, now: NIGHT, layout });
    assert.deepEqual(r.errors, []);
    assert.equal(readFileSync(path.join(hdd, MIRROR_DIR, '09_試験', 'x', 'y.txt'), 'utf8'), 'y');
    assert.equal(readFileSync(path.join(hdd, OLD_DIR, jstParts(NIGHT).day, '09_試験', 'x'), 'utf8'), 'old file');
  } finally { rmSync(t7, { recursive: true, force: true }); rmSync(hdd, { recursive: true, force: true }); }
});
