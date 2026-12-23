// 家の外の控え・控えのディスクの取り外し・状況のまとめ（2026-12-23・2026-12-22 Human 決定）。本物の Dropbox・T7・ディスクには触れない：手元の偽のサーバーと一時フォルダだけ。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { contentHash } from '../scripts/lib/dropbox/content-hash.mjs';
import { CHUNK, OFFSITE_ROOT, assertOffsitePath, createOffsiteClient } from '../scripts/lib/offsite/client.mjs';
import { loadOffsitePolicy, runOffsite, setupOffsite, writeFailedStatus } from '../scripts/lib/offsite/offsite.mjs';
import { contentProblem, hasSecretText, nameProblem } from '../scripts/lib/offsite/scan.mjs';
import { backupsView } from '../scripts/lib/t7/backup-view.mjs';
import { attachDisk, detachDisk, rememberDisk, rememberedDisk } from '../scripts/lib/t7/hikae-disk.mjs';
import { MARKER, enroll, nightly } from '../scripts/lib/t7/mirror.mjs';
import { loadT7Layout } from '../scripts/lib/t7/t7.mjs';
import { runOffsiteFirst, untilMs } from '../scripts/t7-mirror.mjs';
import { makeEntry, writeZip } from '../scripts/lib/xlsx/zip.mjs';

const tmp = (p = 'offsite-') => mkdtempSync(path.join(tmpdir(), p));
const yes = () => true;
const policy = loadOffsitePolicy();
const NOW = Date.parse('2026-12-22T17:30:00Z'); // 日本時間 2:30
const noPdf = async () => ({ pages: [{ text: '' }], truncated: false });
const problem = (p, r, b, o) => contentProblem(p, r, b, { ...o, pdf: noPdf });
const CT = { '[Content_Types].xml': '<Types/>' }; const office = (o) => zip({ ...CT, ...o });
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const zip = (o) => writeZip(Object.entries(o).map(([n, d]) => makeEntry(n, Buffer.from(d))));

function fakeT7(files) {
  const root = tmp('t7-');
  for (const [rel, body] of Object.entries(files)) { mkdirSync(path.join(root, path.dirname(rel)), { recursive: true }); writeFileSync(path.join(root, rel), body); }
  return root;
}
/** 偽の控え（memory）。消す・動かす呼び出しは無い＝本物の client と同じ */
function fakeDbx({ free = null, failOn = null } = {}) {
  const store = new Map(); let n = 0;
  const k = (p) => p.normalize('NFC').toLowerCase();
  return {
    store, uploads: [],
    async listAll() { return new Map([...store].map(([a, v]) => [a, { path: v.path, size: v.size ?? v.bytes.length, rev: v.rev, content_hash: contentHash(v.bytes) }])); },
    async accountFree() { return free; },
    async upload(p, buf, { rev = null } = {}) {
      assertOffsitePath(p);
      if (failOn?.(p)) throw Object.assign(new Error('x'), { code: failOn(p) });
      const cur = store.get(k(p));
      if (rev ? cur?.rev !== rev : cur) throw Object.assign(new Error('c'), { code: 'dropbox_path_conflict' });
      store.set(k(p), { path: p, bytes: Buffer.from(buf), rev: `r${n += 1}` }); this.uploads.push([p, rev]);
      return { path: p, size: buf.length, rev: `r${n}`, content_hash: contentHash(buf) };
    },
  };
}
const run = (o) => runOffsite({ policy, now: NOW, mounted: yes, problem, sleep: async () => {}, clock: () => NOW, ...o });
const names = (dbx) => [...dbx.store.values()].map((v) => v.path.slice(OFFSITE_ROOT.length + 1)).sort();

test('家の外の控え：大事な場所の物だけが E-STEP と E-NEXUS に分かれて入る。動画・素材・試験・AI-Media-Backup・symlink は入らない', async () => {
  const root = fakeT7({
    '01_E-STEP/04_書類/【試験】見積.md': '見積', '02_E-NEXUS/05_受付から来た物/2026-12/写真.jpg': JPG, '03_AI基盤/01_開発/記録/ログ.md': 'log',
    '00_はじめに読む/地図.md': '地図', '01_E-STEP/02_動画素材/a.md': 'x', '01_E-STEP/03_画像素材/b.png': 'x', '09_試験/c.md': 'x', 'AI-Media-Backup/d.md': 'x',
    '01_E-STEP/04_書類/現場.mp4': 'mp4', '01_E-STEP/04_書類/._見積.md': 'x', '01_E-STEP/04_書類/.DS_Store': 'x', '01_E-STEP/04_書類/道具.exe': 'x',
  });
  symlinkSync('/etc/hosts', path.join(root, '01_E-STEP/04_書類/リンク.txt'));
  const state = tmp(); const dbx = fakeDbx();
  try {
    const r = await run({ dbx, root, state });
    assert.deepEqual(names(dbx), ['E-NEXUS/00_はじめに読む/地図.md', 'E-NEXUS/03_AI基盤/01_開発/記録/ログ.md', 'E-NEXUS/05_受付から来た物/2026-12/写真.jpg', 'E-STEP/04_書類/【試験】見積.md'].sort());
    assert.deepEqual([r.status, r.uploaded, r.excluded.kind_not_listed], ['done', 4, 2]);
    const r2 = await run({ dbx, root, state });
    assert.deepEqual([r2.uploaded, r2.updated, r2.unchanged], [0, 0, 4], '2 回目は何も上げない');
    // Mac 本体に中身が残らない：状態の folder は記録の JSON だけ
    assert.deepEqual(readdirSync(state).sort(), ['excluded.json', 'index.json', 'status.json']);
    assert.ok(!readFileSync(path.join(state, 'status.json'), 'utf8').includes('見積'), 'status に名前を出さない');
  } finally { rmSync(root, { recursive: true }); rmSync(state, { recursive: true }); }
});

test('家の外の控え：T7 で消しても控えに残る・変わった物は rev つきで新しい版・多くが一度に書き換わったら書き換えだけ止める', async () => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`01_E-STEP/04_書類/f${i}.md`, `v1-${i}`]));
  const root = fakeT7(many); const state = tmp(); const dbx = fakeDbx();
  try {
    await run({ dbx, root, state });
    rmSync(path.join(root, '01_E-STEP/04_書類/f0.md'));
    writeFileSync(path.join(root, '01_E-STEP/04_書類/f1.md'), '新しい中身');
    const r = await run({ dbx, root, state });
    assert.deepEqual([r.updated, r.only_in_backup, dbx.store.size], [1, 1, 60]);
    assert.ok(dbx.uploads.at(-1)[1], 'rev つき（他の人が直した版を黙って上書きしない）');
    for (let i = 1; i < 60; i += 1) writeFileSync(path.join(root, `01_E-STEP/04_書類/f${i}.md`), `暗号化された-${i}`);
    writeFileSync(path.join(root, '01_E-STEP/04_書類/新しい物.md'), 'new');
    const h = await run({ dbx, root, state });
    assert.deepEqual([h.status, h.held_updates, h.updated, h.uploaded], ['held_changes', 59, 0, 1]);
    const ok = await run({ dbx, root, state, acceptChanges: true });
    assert.deepEqual([ok.status, ok.updated], ['done', 59]);
  } finally { rmSync(root, { recursive: true }); rmSync(state, { recursive: true }); }
});

test('関所：鍵・パスワードの入った物は名前でも中身でも入らない（Office・zip・tar.gz の中も）。確かめられない物も入らない', async () => {
  const K = `ghp_${'a1B2'.repeat(10)}`;
  const check = async (name, body) => nameProblem(policy, name, body.length) ?? problem(policy, name, Buffer.from(body), {});
  for (const [name, body, want] of [
    ['a/.env.txt', 'x', 'secret_name'], ['ログイン情報/a.md', 'x', 'secret_name'], ['id_rsa.txt', 'x', 'secret_name'], ['a.pem', 'x', 'secret_name'],
    ['a.mp4', 'x', 'kind_not_listed'], ['a', 'x', 'kind_not_listed'],
    ['a.md', `token ${K}`, 'secret_content'], ['a.md', 'パスワード：abcd1234', 'secret_content'], ['a.md', 'ＰＷ＝abcd1234', 'secret_content'],
    ['a.csv', '名前,ID,パスワード\n山田,y,z1', 'secret_content'], ['a.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Password: hunter22', 'utf16le')]), 'secret_content'],
    ['a.json', '{"refresh_token":"abcdefghijkl"}', 'secret_content'],
    ['a.docx', office({ 'word/document.xml': '<w:p><w:r><w:t>パス</w:t></w:r><w:r><w:t>ワード：</w:t></w:r><w:r><w:t>abcd1234</w:t></w:r></w:p>' }), 'secret_content'],
    ['a.xlsx', office({ 'xl/sharedStrings.xml': '<sst><si><t>ID</t></si><si><t>パスワード</t></si></sst>' }), 'secret_content'],
    ['a.docx', 'zip ではない', 'cannot_check'], ['a.zip', zip({ 'x/.env': 'A=1' }), 'secret_name'], ['a.zip', zip({ 'x/a.txt': K }), 'secret_content'],
    ['a.zip', zip({ 'x/inner.zip': zip({ 'a.txt': K }) }), 'cannot_check'], ['a.zip', zip({ 'x/a.dat': zip({ 'a.txt': K }) }), 'cannot_check'],
    ['a.txt', zip({ 'a.txt': 'x' }), 'cannot_check'],
    // 独立検品 M5・M6 の抜け道
    ...['パスワード（初期）：Hunter2xyz', 'パスワードは Hunter2xyz です', 'パスワード　Hunter2xyz', '暗証番号 1234', 'PIN: 1234', 'https://admin:pw12@host/', 'postgres://u:pw@h', 'machine h login u password x', 'secret=ab12cd34', 'ID,PW\na,b', 'user\tpass\na\tb', '{"a":"\\u30d1\\u30b9\\u30ef\\u30fc\\u30c9: abcd1"}'].map((t) => ['a.md', t, 'secret_content']),
    ['a.html', '<tr><td>パスワード</td><td>abcd1</td></tr>', 'secret_content'],
    ['a.xlsx', office({ 'xl/sharedStrings.xml': '<sst><si><t>暗証番号</t><rPh sb="0" eb="4"><t>アンショウバンゴウ</t></rPh></si><si><t>パスワード（半角）</t></si></sst>' }), 'secret_content'],
    ['a.docx', office({ 'word/document.xml': '<w:p><w:t>パスワード</w:t><w:tab/><w:t>Hunter2xyz</w:t></w:p>' }), 'secret_content'],
    ['a.docx', office({ 'word/embeddings/b.xlsx': office({ 'xl/sharedStrings.xml': '<si><t>パスワード</t></si>' }) }), 'secret_content'],
    ['a.docx', office({ 'word/media/id_rsa': 'x' }), 'secret_name'], ['a.docx', office({ 'word/media/image1.png': 'png ではない' }), 'cannot_check'], ['a.xlsm', office({ 'xl/vbaProject.bin': 'x' }), 'cannot_check'],
    ['a.csv', Buffer.from('a5d1a5b9a5efa1bca5c9a1a7616263643132', 'hex'), 'secret_content'], // EUC-JP「パスワード：abcd12」
    ['a.txt', Buffer.from('\x1b$B%Q%9%o!<%I!\'\x1b(Babcd12', 'latin1'), 'secret_content'], // ISO-2022-JP
    ['a.txt', Buffer.from([0xff, 0xfe, 0, 0, 65, 0, 0, 0]), 'cannot_check'], ['a.rtf', 'x', 'kind_not_listed'],
    ['a.zip', zip({ '現場.mp4': 'x' }), 'kind_not_listed'], ['a.zip', zip({ 'x.exe': 'x' }), 'kind_not_listed'], ['a.zip', zip({ 'x.dat': Buffer.from('BZh91AY') }), 'cannot_check'], ['a.zip', zip({ '.gitignore': 'node_modules' }), null], ['a.tar', zip({ 'a.txt': 'x' }), 'cannot_check'],
    ['a.jpg', Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom')]), 'cannot_check'], ['a.doc', 'x', 'cannot_check'],
    ['a.xls', Buffer.concat([Buffer.from('d0cf11e0', 'hex'), Buffer.alloc(508), Buffer.from('09081000000605000000000000000000000000002f000200', 'hex'), Buffer.alloc(64)]), 'cannot_check'], // 鍵つき
    ['a.xls', Buffer.concat([Buffer.from('d0cf11e0', 'hex'), Buffer.alloc(509), Buffer.from('パスワード', 'utf16le'), Buffer.alloc(64)]), 'secret_content'],
    ['a.md', 'ok\n```\npass: 1408\nfail: 0\n```\n| 結果 | pass |\n| https://example.com:8080/a@b |', null],
    ['a.md', '見積の確認。パスワードは別に伝えます', null], ['a.md', 'テスト pass 1408 / fail 0', null], ['a.docx', office({ 'word/document.xml': '<w:p><w:t>見積書</w:t></w:p>' }), null], ['a.zip', zip({ 'x/a.txt': 'ok' }), null],
  ]) assert.equal(await check(name, body), want, `${name} ${String(body).slice(0, 30)}`);
  for (const x of [Buffer.from('パスワード：ａｂｃｄ１', 'utf16le').swap16(), Buffer.from('パスワード：ａｂｃｄ１', 'utf16le')]) assert.ok(await check('a.txt', x), 'NUL の無い UTF-16 も入らない');
  assert.equal(nameProblem(policy, 'a.pdf', policy.max_file_mib * 1024 * 1024 + 1), 'too_large');
  assert.equal(await contentProblem(policy, 'a.pdf', Buffer.from('%PDF-'), { pdf: async () => { throw new Error('encrypted'); } }), 'cannot_check');
  assert.equal(await contentProblem(policy, 'a.pdf', Buffer.from('%PDF-'), { pdf: async () => ({ pages: [{ text: 'パスワード: abcd1234' }] }) }), 'secret_content');
  assert.ok(!hasSecretText('会議のメモ'));
});

test('関所：乱数の写真・PDF を鍵と間違えない（検品 H1）・長い 1 続きの字でも落ちない（H2）', async () => {
  const rnd = (seed, n) => { let x = seed; const b = Buffer.alloc(n); for (let i = 0; i < n; i += 4) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; b.writeUInt32LE((x ^ (x >>> 15)) >>> 0, i); } return b; };
  for (let i = 1; i <= 8; i += 1) assert.equal(await problem(policy, 'a.jpg', Buffer.concat([JPG, rnd(i, 4 * 1024 * 1024)]), {}), null);
  assert.equal(await problem(policy, 'a.jpg', Buffer.concat([JPG, rnd(1, 1024), Buffer.from(` ghp_${'a1B2'.repeat(10)} `)]), {}), 'secret_content');
  assert.equal(await problem(policy, 'a.json', Buffer.from(`{"d":"O${'a1'.repeat(6 * 1024 * 1024)}"}`), {}), null);
  // 再検品 N1：閉じない「<」「<rPh」「(」が並んでも遅くならない
  const t0 = performance.now();
  for (const [n, line] of [['a.log', '10:00 warn x <limit\n'], ['a.xml', '<rPh a'], ['a.csv', `pass,${'('.repeat(2000)}\n`]]) assert.equal(await problem(policy, n, Buffer.from(line.repeat(Math.ceil(2 * 1024 * 1024 / line.length))), {}), null, n);
  assert.ok(performance.now() - t0 < 15_000);
  // 再検品 N2：文字と名乗る小さな binary
  for (let i = 1; i <= 40; i += 1) { assert.equal(await problem(policy, 'a.txt', rnd(i, 1024), {}), 'cannot_check'); assert.equal(await problem(policy, 'a.zip', zip({ 'store.dat': rnd(i, 1024) }), {}), 'cannot_check'); }
  // 再検品 N3：古い Office の語
  const ole = (b) => Buffer.concat([Buffer.from('d0cf11e0', 'hex'), Buffer.alloc(508), b, rnd(3, 2 * 1024 * 1024)]);
  for (const x of ['ﾊﾟｽﾜｰﾄﾞ: Hunter2xyz', 'ID yamada PW: Hunter2xyz', '金庫の暗証は 1234', 'pass: Hunter2xyz']) assert.equal(await problem(policy, 'a.doc', ole(Buffer.from(x, 'utf16le')), {}), 'secret_content', x);
  assert.equal(await problem(policy, 'a.doc', ole(Buffer.from('ID yamada PW: Hunter2xyz')), {}), 'secret_content');
  assert.equal(await problem(policy, 'a.doc', ole(Buffer.from('見積書 足場 一式', 'utf16le')), {}), null);
  // 再検品 N4：zip の一覧に載らない中身
  const z = zip({ 'a.txt': 'ok' });
  for (const b of [Buffer.concat([Buffer.from('memo'), z]), Buffer.concat([z.subarray(0, -2), Buffer.from([4, 0]), Buffer.from('memo')]), zip({ 'a.txt': 'ok', 'b/': 'x' })]) assert.equal(await problem(policy, 'a.zip', b, {}), 'cannot_check');
  assert.equal(await problem(policy, 'a.md', Buffer.from(`${'x'.repeat(64 * 1024 - 3)} パスワード：abcd1234`), {}), 'secret_content', '窓の境目');
});

test('家の外の控え：判定が落ちる file・Dropbox が受けない名前は、その 1 つだけを除いて続ける。始める前の失敗も status に残る', async () => {
  const root = fakeT7(Object.fromEntries([...Array.from({ length: 7 }, (_, i) => [`01_E-STEP/04_書類/bad${i}.md`, `b${i}`]), ['01_E-STEP/04_書類/落ちる.md', 'z'], ['01_E-STEP/04_書類/ふつう.md', 'ok']])); const state = tmp();
  try {
    const dbx = fakeDbx({ failOn: (p) => (/bad/.test(p) ? 'dropbox_path_malformed_path' : null) });
    const r = await run({ dbx, root, state, problem: async (p, rel) => { if (rel.includes('落ちる')) throw new RangeError('x'); return null; } });
    assert.deepEqual([r.status, r.uploaded, r.excluded], ['done', 1, { name_refused: 7, cannot_check: 1 }]);
    writeFailedStatus(state, 'dropbox_write_not_configured', NOW);
    assert.equal(JSON.parse(readFileSync(path.join(state, 'status.json'), 'utf8')).status, 'failed');
  } finally { rmSync(root, { recursive: true }); rmSync(state, { recursive: true }); }
});

test('関所：tar.gz（ノートPCの控えの形）は中の名前と中身を見る・Mac 本体に展開しない', { skip: process.platform === 'win32' }, async () => {
  const d = tmp();
  try {
    const make = (files) => { const s = tmp(); for (const [n, b] of Object.entries(files)) { mkdirSync(path.dirname(path.join(s, n)), { recursive: true }); writeFileSync(path.join(s, n), b); } const f = path.join(d, 'x.tgz'); const r = spawnSync('tar', ['-czf', f, '-C', s, '.']); assert.equal(r.status, 0); rmSync(s, { recursive: true }); return readFileSync(f); };
    const p = (b) => problem(policy, 'ai-backup-2026-12-23.tgz', b, {});
    assert.equal(await p(make({ 'claude/rules/a.md': '決まり', 'claude/settings.json': '{}' })), null);
    assert.equal(await p(make({ 'claude/.credentials.json': '{}' })), 'secret_name');
    assert.equal(await p(make({ 'claude/a.md': `sk-${'a1'.repeat(20)}` })), 'secret_content');
    assert.equal(await p(make({ 'claude/b.zip': 'x' })), 'cannot_check');
    assert.equal(await p(Buffer.from('壊れた')), 'cannot_check');
  } finally { rmSync(d, { recursive: true }); }
});

test('家の外の控え：上限を超える物は上げない・近づいたら near_limit・時刻が来たら止まる・T7 が無い・Dropbox が落ちた時も状況を書く', async () => {
  const root = fakeT7({ '01_E-STEP/04_書類/a.md': 'aaaa', '01_E-STEP/04_書類/b.md': 'bbbb' }); const state = tmp();
  try {
    const small = { ...policy, limit_gib: 6 / 1024 ** 3 };
    let dbx = fakeDbx(); let r = await run({ dbx, root, state, policy: small });
    assert.deepEqual([r.status, r.uploaded], ['stopped_over_limit', 1]);
    r = await run({ dbx: fakeDbx(), root, state: tmp(), policy: { ...policy, limit_gib: 10 / 1024 ** 3 } });
    assert.deepEqual([r.status, r.near_limit, r.percent], ['done', true, 80]);
    r = await run({ dbx: fakeDbx({ free: 1024 }), root, state }); assert.equal(r.status, 'stopped_account_low');
    r = await run({ dbx: fakeDbx(), root, state, until: NOW - 1 }); assert.deepEqual([r.status, r.uploaded], ['stopped_until', 0]);
    r = await run({ dbx: fakeDbx({ failOn: () => 'dropbox_auth' }), root, state }); assert.equal(r.status, 'stopped_upload_failing');
    dbx = fakeDbx(); r = await run({ dbx, root, state, mounted: () => false }); assert.deepEqual([r.status, dbx.uploads.length], ['no_t7', 0]);
    dbx.listAll = async () => { throw Object.assign(new Error('x'), { code: 'dropbox_auth' }); };
    r = await run({ dbx, root, state }); assert.deepEqual([r.status, r.errors], ['failed', ['dropbox_auth']]);
    assert.equal(JSON.parse(readFileSync(path.join(state, 'status.json'), 'utf8')).status, 'failed');
  } finally { rmSync(root, { recursive: true }); rmSync(state, { recursive: true }); }
});

test('控えの client：path は Mac mini控え の下だけ・消す動かす道が無い・速さの上限・分けて上げる・hash の照合・決まった endpoint だけ', async () => {
  for (const p of ['/Mac mini受付/a', '/Mac mini控えx/a', '/Mac mini控え/../a', '/', '', '/Mac mini控え//a']) assert.throws(() => assertOffsitePath(p), /offsite_path_outside/, p);
  const seen = []; const sessions = new Map(); let lie = false;
  const srv = http.createServer((q, s) => {
    const parts = []; q.on('data', (d) => parts.push(d)); q.on('end', () => {
      const body = Buffer.concat(parts); const arg = q.headers['dropbox-api-arg'] ? JSON.parse(q.headers['dropbox-api-arg']) : null; seen.push(q.url);
      const send = (j, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(j)); };
      if (q.url === '/oauth2/token') return send({ access_token: 't', expires_in: 3600 });
      if (q.url === '/2/files/list_folder') return send({ error_summary: 'path/not_found/..' }, 409);
      if (q.url === '/2/files/upload') { assert.equal(arg.content_hash, contentHash(body)); assert.equal(arg.autorename, false); return send({ path_display: arg.path, size: body.length, rev: 'r1', content_hash: lie ? 'x' : contentHash(body), mode: arg.mode }); }
      if (q.url === '/2/files/upload_session/start') { sessions.set('s1', []); return send({ session_id: 's1' }); }
      if (q.url === '/2/files/upload_session/append_v2') { const l = sessions.get('s1'); assert.equal(arg.cursor.offset, l.reduce((n, b) => n + b.length, 0)); assert.equal(arg.content_hash, contentHash(body)); l.push(body); return send(null); }
      if (q.url === '/2/files/upload_session/finish') { const b = Buffer.concat(sessions.get('s1')); assert.equal(arg.commit.path, `${OFFSITE_ROOT}/E-STEP/大.pdf`); return send({ path_display: arg.commit.path, size: b.length, rev: 'r2', content_hash: contentHash(b) }); }
      return send({}, 400);
    });
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const mk = (rate) => createOffsiteClient({ credentials: { appKey: 'k', refreshToken: 'r' }, maxBytesPerSec: rate, api: base, content: base });
    const c = mk(1e9);
    assert.deepEqual(Object.keys(c).sort(), ['accountFree', 'listAll', 'upload'], '消す・動かす・共有する道が無い');
    assert.equal((await c.listAll()).size, 0);
    const big = Buffer.alloc(CHUNK * 2 + 5, 7);
    assert.equal((await c.upload(`${OFFSITE_ROOT}/E-STEP/大.pdf`, big)).size, big.length);
    await assert.rejects(c.upload('/Mac mini受付/x', Buffer.from('x')), /offsite_path_outside/);
    const slow = mk(256 * 1024); const t = performance.now();
    for (let i = 0; i < 9; i += 1) await slow.upload(`${OFFSITE_ROOT}/E-STEP/a${i}.md`, Buffer.alloc(16 * 1024)); // 小さな file が続いても効く
    assert.ok(performance.now() - t >= 480, '最後の 1 片の前までの 128 KiB に 0.5 秒かかる');
    lie = true; await assert.rejects(c.upload(`${OFFSITE_ROOT}/E-STEP/a.md`, Buffer.from('x')), /dropbox_hash_mismatch/); lie = false;
    assert.deepEqual(await setupOffsite(c), { made: true });
    assert.ok(seen.every((u) => /^\/(oauth2\/token|2\/files\/(list_folder|upload|upload_session\/(start|append_v2|finish)))$/.test(u)), seen.join());
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('控えの範囲の policy：重なる場所・知らないブランド・隠しフォルダは読み込めない', () => {
  const d = tmp(); const f = path.join(d, 'p.json');
  const bad = (o) => { writeFileSync(f, JSON.stringify({ ...policy, ...o })); assert.throws(() => loadOffsitePolicy(f), /offsite policy/); };
  try {
    bad({ root: '/' }); bad({ limit_gib: 0 }); bad({ sources: [{ from: '01_E-STEP', to: 'E-STEP/x', what: '' }, { from: '01_E-STEP/04_書類', to: 'E-STEP/y', what: '' }] });
    bad({ sources: [{ from: '.enexus-t7', to: 'E-STEP/x', what: '' }] }); bad({ sources: [{ from: 'a', to: 'ほか/x', what: '' }] });
    const tops = new Set(loadT7Layout().dirs.map((x) => x.path)); for (const s of policy.sources) assert.ok(tops.has(s.from), `T7 の地図に在る：${s.from}`);
    assert.ok(!Object.values(policy.kinds).flat().some((k) => ['mp4', 'mov', 'avi', 'mkv', 'key', 'pem', 'env', 'exe'].includes(k)));
  } finally { rmSync(d, { recursive: true }); }
});

test('控えのディスク：覚えている UUID だけつなぎ直す・控えの後に外す・使用中は無理に外さない・force を使わない', () => {
  const state = tmp(); const U = '01234567-89AB-CDEF-0123-456789ABCDEF'; const calls = [];
  const fake = (o = {}) => (cmd, args) => { calls.push([path.basename(cmd), ...args]); if (cmd.endsWith('plutil')) return { status: 0, stdout: `${U}\n` }; if (args[0] === 'info') return { status: o.info ?? 0, stdout: '<plist/>' }; return { status: o.mount ?? 0 }; };
  try {
    assert.equal(attachDisk(state, { run: fake() }), 'unknown');
    rememberDisk(state, 'x; rm'); assert.equal(rememberedDisk(state), null);
    rememberDisk(state, U);
    assert.equal(attachDisk(state, { run: fake() }), 'attached');
    assert.deepEqual(calls.at(-1), ['diskutil', 'mount', U]);
    assert.equal(attachDisk(state, { run: fake({ info: 1 }) }), 'not_connected');
    assert.equal(attachDisk(state, { run: fake({ mount: 1 }) }), 'attach_failed');
    for (const v of ['/Volumes/T7', '/', '/Volumes/a/b', '/Volumes/無い']) assert.equal(detachDisk(v, { marker: MARKER, run: () => assert.fail('呼ばない') }), 'refused');
    assert.ok(!readFileSync(new URL('../scripts/lib/t7/hikae-disk.mjs', import.meta.url), 'utf8').includes("'force'"));
  } finally { rmSync(state, { recursive: true }); }
});

test('夜の控え：外してあれば つなぐ → 写す → 外す。途中で失敗しても外す。外せなければ in_use を残す・ディスクが無ければ何もしない', () => {
  const vols = tmp(); const src = tmp(); const state = tmp(); const hd = path.join(vols, '控え'); const log = [];
  try {
    mkdirSync(path.join(src, '01_E-STEP'), { recursive: true }); writeFileSync(path.join(src, '01_E-STEP', 'a.txt'), 'a');
    const disk = (detach = 'detached', attach = 'attached') => ({ attach: () => { log.push('attach'); if (attach === 'attached') { mkdirSync(hd, { recursive: true }); if (!existsSync(path.join(hd, MARKER))) enroll(hd, { force: true }); } return attach; }, detach: (v) => { log.push('detach'); assert.equal(v, hd); return detach; }, uuid: () => null });
    const go = (d, o = {}) => nightly({ source: src, volumes: vols, mounted: yes, state, disk: d, mirror: () => { log.push('mirror'); return { copied: 1, errors: [] }; }, ...o });
    let r = go(disk());
    assert.deepEqual([log.join(), r.status, r.disk_attach, r.disk_detach], ['attach,mirror,detach', 'done', 'attached', 'detached']);
    log.length = 0; r = go(disk('in_use'), { mirror: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } });
    assert.deepEqual([log.join(), r.status, r.code, r.disk_detach], ['detach', 'failed', 'EIO', 'in_use'], '見えている時はつなぎ直さない・失敗しても外す');
    rmSync(hd, { recursive: true }); log.length = 0;
    r = go(disk('detached', 'not_connected')); assert.deepEqual([log.join(), r.status], ['attach', 'no_disk']);
    r = go(disk('detached', 'attach_failed')); assert.equal(r.status, 'attach_failed');
    log.length = 0; r = go({ ...disk(), uuid: () => { throw new Error('EACCES'); }, detach: () => { log.push('detach'); throw new Error('x'); } });
    assert.deepEqual([r.status, r.copied, r.disk_detach, log.at(-1)], ['done', 1, 'failed', 'detach'], '覚えられなくても・外す所で失敗しても結果が残る（検品 L2）');
  } finally { for (const d of [vols, src, state]) rmSync(d, { recursive: true, force: true }); }
});

test('家の外の控えは別の process で先に・最大 1 時間・固まっても戻る', () => {
  let args; const now = NOW;
  assert.equal(runOffsiteFirst({ now, until: untilMs('05:30', now), run: (c, a, o) => { args = a; assert.ok(o.timeout > 0); return { stdout: '{"component":"offsite","status":"done"}\n' }; } }), 'done');
  assert.deepEqual(args.slice(1), ['nightly', '--until', '03:30']);
  assert.equal(runOffsiteFirst({ now, run: () => ({ stdout: '', error: { code: 'ETIMEDOUT' } }) }), 'timeout');
  assert.equal(runOffsiteFirst({ now, run: () => ({ stdout: 'x' }) }), 'failed');
});

test('状況のまとめ：config が無ければ出さない・困った事だけ attention に日本語で・名前は出さない', () => {
  const st = tmp();
  const put = (d, o) => { mkdirSync(path.join(st, d), { recursive: true }); writeFileSync(path.join(st, d, 'status.json'), JSON.stringify({ at: new Date(NOW).toISOString(), ...o })); };
  try {
    assert.equal(backupsView({}, NOW), undefined);
    const cfg = { backups: { state: st } };
    assert.deepEqual(backupsView(cfg, NOW).attention, []);
    put('offsite', { status: 'done', percent: 10, limit_gib: 200 }); put('t7-mirror', { status: 'no_disk', offsite: 'done' });
    assert.deepEqual(backupsView(cfg, NOW).attention, [], 'ハードディスクが無いのは困った事ではない');
    put('offsite', { status: 'done', near_limit: true, percent: 85, limit_gib: 200 }); put('t7-mirror', { status: 'done', disk_detach: 'in_use' });
    const a = backupsView(cfg, NOW).attention; assert.equal(a.length, 2); assert.match(a[0], /85%/); assert.match(a[1], /取り外せませんでした/);
    put('offsite', { status: 'done', near_limit: true }); assert.ok(!JSON.stringify(backupsView(cfg, NOW)).includes('NaN'));
    rmSync(path.join(st, 'offsite'), { recursive: true }); put('t7-mirror', { status: 'no_disk', offsite: 'failed' });
    assert.match(backupsView(cfg, NOW).attention[0], /昨夜は動けませんでした/, '検品 M1');
    put('offsite', { status: 'done', near_limit: true, percent: 85, limit_gib: 200 }); put('t7-mirror', { status: 'done', disk_detach: 'in_use' });
    assert.equal(backupsView(cfg, NOW + 40 * 3_600_000).attention.length, 4, '1 日半動いていない');
  } finally { rmSync(st, { recursive: true }); }
});
