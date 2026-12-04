import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, fingerprint, inspect, loadLayout, main, MARKER, plan, verify } from '../scripts/t7-backup.mjs';

const vol = (over = {}) => () => ({ mounted: true, fs: 'ExFAT', total: 1000 * 1024 ** 3, free: 900 * 1024 ** 3, uuid: 'U-1', readOnly: false, ...over });
const SECRET = '名簿ZZQ.xlsx';

/** T7 の模型：旧 PC の退避データが .app の中にある・OS の管理 folder がある */
function fakeT7() {
  const root = mkdtempSync(join(tmpdir(), 't7-'));
  const app = join(root, 'Vendor Launcher.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'MacOS', 'bin'), 'x');
  mkdirSync(join(app, 'Desktop', 'DeptQQX'), { recursive: true });
  writeFileSync(join(app, 'Desktop', 'DeptQQX', SECRET), 'secret-ish');
  writeFileSync(join(app, 'mail.pst'), 'p'.repeat(1000));
  writeFileSync(join(root, 'Vendor Launcher.exe'), 'e');
  mkdirSync(join(root, '.fseventsd'));
  mkdirSync(join(root, 'System Volume Information'));
  return root;
}

/** 内容まで含めた木の写し（名前・種類・中身の hash・更新時刻） */
const snapshotTree = (root) => {
  const out = [];
  const walk = (p, rel) => { for (const n of readdirSync(p).sort()) { const q = join(p, n); const s = statSync(q); out.push([rel + n, s.isDirectory() ? 'd' : createHash('sha256').update(readFileSync(q)).digest('hex'), Math.floor(s.mtimeMs)]); if (s.isDirectory()) walk(q, `${rel}${n}/`); } };
  walk(root, '');
  return out;
};
const AREA = 'AI-Media-Backup';
const outside = (root) => snapshotTree(root).filter(([n]) => !n.startsWith(AREA));
const go = (root) => apply(root, plan(root, { volumeInfo: vol() }).confirm, { volumeInfo: vol() });

test('layout は Drive で確かめた 12 の区分と 07 の 4 つ・_extra・_records を持ち、親が子より先', () => {
  const l = loadLayout();
  assert.equal(l.area, AREA);
  assert.equal(l.dirs.filter((d) => !d.includes('/') && /^\d\d_/.test(d)).length, 12);
  assert.equal(l.dirs.filter((d) => d.startsWith('07_案件別/')).length, 4);
  for (const [i, d] of l.dirs.entries()) if (d.includes('/')) assert.ok(l.dirs.slice(0, i).includes(d.split('/').slice(0, -1).join('/')), d);
});

test('inspect は読むだけ：既存の物を区分し、.app の中の業務データを警告し、何も変えない', () => {
  const root = fakeT7(); const before = snapshotTree(root);
  const r = inspect(root, { volumeInfo: vol() });
  assert.equal(r.ok, true); assert.equal(r.area_state, 'missing');
  assert.equal(r.existing.length, 2); // OS の管理 folder は数えない
  const app = r.existing.find((e) => e.kind === 'dir');
  assert.equal(app.app_bundle_with_user_data, true); assert.equal(app.non_app_children, 2);
  assert.deepEqual(r.warnings, ['app_bundle_with_user_data']);
  assert.deepEqual(snapshotTree(root), before);
  rmSync(root, { recursive: true });
});

test('未接続なら何もしない', () => {
  assert.equal(inspect('/nonexistent-t7', { volumeInfo: () => ({ mounted: false }) }).code, 't7_not_mounted');
  assert.equal(apply('/nonexistent-t7', 'abc', { volumeInfo: () => ({ mounted: false }) }).ok, false);
});

test('plan は作らない・apply は確認コードが合う時だけ作り、既存の物は中身まで 1 byte も変えない', () => {
  const root = fakeT7(); const before = snapshotTree(root);
  const p = plan(root, { volumeInfo: vol() });
  assert.match(p.confirm, /^[0-9a-f]{12}$/);
  assert.equal(p.create.length, loadLayout().dirs.length + 2); // 領域・フォルダ・area.json
  assert.equal(p.create.at(-1), `${AREA}/${MARKER}`);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(apply(root, '000000000000', { volumeInfo: vol() }).code, 'confirm_mismatch');
  assert.deepEqual(snapshotTree(root), before);
  const r = apply(root, p.confirm, { volumeInfo: vol(), now: () => new Date('2026-12-04T00:00:00Z') });
  assert.equal(r.ok, true); assert.equal(r.legacy_unchanged, true);
  for (const d of loadLayout().dirs) assert.ok(statSync(join(root, AREA, ...d.split('/'))).isDirectory(), d);
  assert.match(JSON.parse(readFileSync(join(root, AREA, '_records', 'area.json'), 'utf8')).rule, /never delete-sync/);
  assert.deepEqual(outside(root), before);
  rmSync(root, { recursive: true });
});

test('2 回目は作る物が無い・途中まである時は無い物だけ（中の file は触らない）・area.json は上書きしない', () => {
  const root = fakeT7();
  go(root);
  const again = plan(root, { volumeInfo: vol() });
  assert.equal(again.area_state, 'present'); assert.deepEqual(again.create, []);
  rmSync(join(root, AREA, '99_保留・未分類'), { recursive: true });
  writeFileSync(join(root, AREA, '08_モデル検証', 'copied.bin'), 'c');
  writeFileSync(join(root, AREA, '_records', 'area.json'), 'KEEP');
  const p3 = plan(root, { volumeInfo: vol() });
  assert.deepEqual(p3.create, [`${AREA}/99_保留・未分類`]);
  assert.equal(apply(root, p3.confirm, { volumeInfo: vol() }).made.length, 1);
  assert.equal(readFileSync(join(root, AREA, '08_モデル検証', 'copied.bin'), 'utf8'), 'c');
  assert.equal(readFileSync(join(root, AREA, '_records', 'area.json'), 'utf8'), 'KEEP');
  rmSync(root, { recursive: true });
});

test('領域の中の symlink（フォルダ・_records・領域そのもの）は拒否し、領域の外へ 1 つも書かない（監査 1）', () => {
  for (const slot of ['07_案件別', '_records']) {
    const root = fakeT7(); const outer = mkdtempSync(join(tmpdir(), 't7-outer-'));
    mkdirSync(join(root, AREA));
    symlinkSync(slot === '07_案件別' ? join(root, 'Vendor Launcher.app') : outer, join(root, AREA, slot));
    const before = outside(root);
    const p = plan(root, { volumeInfo: vol() });
    assert.equal(p.ok, false, slot); assert.equal(p.code, 'layout_slot_blocked');
    assert.equal(apply(root, 'anything0000', { volumeInfo: vol() }).ok, false);
    assert.deepEqual(outside(root), before); assert.deepEqual(readdirSync(outer), []);
    rmSync(root, { recursive: true }); rmSync(outer, { recursive: true });
  }
  const root = fakeT7(); const outer = mkdtempSync(join(tmpdir(), 't7-outer-'));
  symlinkSync(outer, join(root, AREA));
  assert.equal(plan(root, { volumeInfo: vol() }).code, 'layout_slot_blocked');
  assert.deepEqual(readdirSync(outer), []);
  rmSync(root, { recursive: true }); rmSync(outer, { recursive: true });
});

test('区分の場所が file・同じ名前の file・読み取り専用は拒否し、別の volume の確認コードは通らない（監査 7）', () => {
  const root = fakeT7();
  writeFileSync(join(root, AREA), 'not a dir');
  assert.equal(plan(root, { volumeInfo: vol() }).code, 'layout_slot_blocked');
  rmSync(join(root, AREA));
  mkdirSync(join(root, AREA)); writeFileSync(join(root, AREA, '08_モデル検証'), 'file');
  const b = plan(root, { volumeInfo: vol() });
  assert.equal(b.ok, false); assert.deepEqual(b.blocked, [`${AREA}/08_モデル検証`]);
  rmSync(join(root, AREA), { recursive: true });
  assert.equal(plan(root, { volumeInfo: vol({ readOnly: true }) }).code, 'volume_read_only');
  const code = plan(root, { volumeInfo: vol() }).confirm;
  assert.equal(apply(root, code, { volumeInfo: vol({ uuid: 'OTHER' }) }).code, 'confirm_mismatch');
  assert.equal(readdirSync(root).includes(AREA), false);
  rmSync(root, { recursive: true });
});

test('NFD で作られた区分のフォルダを同じ名前として扱い、2 つ目を作らない（監査 4）', () => {
  const root = fakeT7();
  mkdirSync(join(root, AREA));
  mkdirSync(join(root, AREA, '03_商品・サービス'.normalize('NFD')));
  const p = plan(root, { volumeInfo: vol() });
  assert.equal(p.ok, true);
  assert.equal(p.create.some((c) => c.normalize('NFC').endsWith('03_商品・サービス')), false);
  assert.equal(apply(root, p.confirm, { volumeInfo: vol() }).ok, true);
  assert.equal(readdirSync(join(root, AREA)).filter((n) => n.normalize('NFC') === '03_商品・サービス').length, 1);
  rmSync(root, { recursive: true });
});

test('apply の間の既存の物の変化（中身・名前の変更・移動・直下の新しい物）を NG と言う（監査 2・3）', () => {
  const changes = {
    content: (root) => writeFileSync(join(root, 'Vendor Launcher.app', 'mail.pst'), 'q'.repeat(1000)),
    rename: (root) => renameSync(join(root, 'Vendor Launcher.app', 'Desktop', 'DeptQQX', SECRET), join(root, 'Vendor Launcher.app', 'Desktop', 'DeptQQX', 'R.xlsx')),
    move: (root) => renameSync(join(root, 'Vendor Launcher.app', 'mail.pst'), join(root, 'Vendor Launcher.app', 'Desktop', 'mail.pst')),
    stray: (root) => writeFileSync(join(root, 'stray.txt'), 's'),
  };
  for (const [name, fn] of Object.entries(changes)) {
    const root = fakeT7();
    const p = plan(root, { volumeInfo: vol() });
    const r = apply(root, p.confirm, { volumeInfo: vol(), beforeCheck: () => fn(root) });
    assert.equal(r.code, 'legacy_changed_during_apply', name); assert.equal(r.ok, false, name);
    rmSync(root, { recursive: true });
  }
  const root = fakeT7(); const f = fingerprint(root);
  renameSync(join(root, 'Vendor Launcher.exe'), join(root, 'Other.exe'));
  assert.notEqual(fingerprint(root).hash, f.hash);
  rmSync(root, { recursive: true });
});

test('verify：件数・大きさ・MD5 の読み戻し、欠け・違い・外への path・symlink・壊れた行・空の manifest（読むだけ・監査 5・6）', async () => {
  const root = fakeT7();
  go(root);
  const put = (rel, s) => { writeFileSync(join(root, AREA, ...rel.split('/')), s); return { rel, size: Buffer.byteLength(s), md5: createHash('md5').update(s).digest('hex') }; };
  const good = put('08_モデル検証/a.png', 'aaaa');
  const bad = put('00_運用ルール/b.txt', 'bbbb');
  writeFileSync(join(root, AREA, '00_運用ルール', 'b.txt'), 'bbbX');
  symlinkSync(join(root, 'Vendor Launcher.exe'), join(root, AREA, '08_モデル検証', 'link.bin'));
  const rows = [good, bad, { rel: '99_保留・未分類/none.bin', size: 1, md5: 'x' }, { rel: '../Vendor Launcher.exe', size: 1, md5: 'x' }, { ...good, size: 99 }, { rel: '08_モデル検証/link.bin', size: 1, md5: 'x' }];
  const before = snapshotTree(root);
  const r = await verify(root, `${rows.map((x) => JSON.stringify(x)).join('\n')}\n{"rel":"${SECRET}", bad`);
  assert.deepEqual(r.counts, { total: 7, ok: 1, missing: 1, size_mismatch: 1, md5_mismatch: 1, bad_path: 2, bad_line: 1, md5_absent: 0, md5_checked: 2 });
  assert.equal(r.ok, false);
  assert.equal(JSON.stringify(r).includes(SECRET), false);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal((await verify(root, JSON.stringify(good))).ok, true);
  assert.equal((await verify(root, ' \n\n')).code, 'empty_manifest');
  const noHash = await verify(root, JSON.stringify({ rel: good.rel, size: good.size }));
  assert.equal(noHash.ok, false); assert.equal(noHash.counts.md5_absent, 1); // 大きさだけでは合格にしない（再監査 3）
  rmSync(root, { recursive: true });
});

test('CLI：既存の名前を出さない・知らない option は 2・/Volumes の外は 1・apply の結果（監査 6・8）', async () => {
  const root = fakeT7();
  const out = []; const log = console.log; const err = console.error;
  console.log = (...x) => out.push(x.join(' ')); console.error = (...x) => out.push(x.join(' '));
  const codes = [];
  try {
    codes.push(await main(['inspect', '--volume', root], { volumeInfo: vol() }));
    codes.push(await main(['plan', '--volume', root, '--json'], { volumeInfo: vol() }));
    codes.push(await main(['plan', '--volum', 'x']));
    codes.push(await main(['inspect', '--volume', '/']));
    const code = plan(root, { volumeInfo: vol() }).confirm;
    codes.push(await main(['apply', '--volume', root, '--confirm', code], { volumeInfo: vol() }));
    codes.push(await main(['apply', '--volume', root, '--confirm', code], { volumeInfo: vol() }));
  } finally { console.log = log; console.error = err; }
  assert.deepEqual(codes, [0, 0, 2, 1, 0, 1]);
  const text = out.join('\n');
  for (const n of [SECRET, 'DeptQQX', 'mail.pst', 'Vendor Launcher']) assert.equal(text.includes(n), false, n);
  rmSync(root, { recursive: true });
});

test('途中で失敗した apply も既存の物を比べて返す（再監査 1）', () => {
  const root = fakeT7();
  mkdirSync(join(root, AREA));
  chmodSync(join(root, AREA), 0o555); // 書けない＝mkdir が途中で失敗する
  const p = plan(root, { volumeInfo: vol() });
  const r = apply(root, p.confirm, { volumeInfo: vol() });
  chmodSync(join(root, AREA), 0o755);
  assert.equal(r.ok, false); assert.equal(r.code, 'write_failed'); assert.equal(r.legacy_unchanged, true); assert.equal(typeof r.legacy_entries, 'number');
  rmSync(root, { recursive: true });
});

test('macOS が作る領域の AppleDouble（._AI-Media-Backup）は NG にしない・旧データ側の ._ と直下の他の新しい物は今までどおり NG（2026-12-04 本番の誤報）', () => {
  const root = fakeT7();
  const p = plan(root, { volumeInfo: vol() });
  const r = apply(root, p.confirm, { volumeInfo: vol(), beforeCheck: () => writeFileSync(join(root, `._${AREA}`), 'appledouble') });
  assert.equal(r.ok, true); assert.equal(r.legacy_unchanged, true);
  const after = inspect(root, { volumeInfo: vol() });
  assert.equal(after.ok, true); assert.equal(after.existing.length, 2); assert.deepEqual(after.missing, []);
  rmSync(root, { recursive: true });
  for (const stray of ['._Vendor Launcher.exe', '._AI-Media-Backup-x', 'AI-Media-Backup.bak']) {
    const root2 = fakeT7();
    const p2 = plan(root2, { volumeInfo: vol() });
    const r2 = apply(root2, p2.confirm, { volumeInfo: vol(), beforeCheck: () => writeFileSync(join(root2, stray), 's') });
    assert.equal(r2.code, 'legacy_changed_during_apply', stray);
    rmSync(root2, { recursive: true });
  }
  const root3 = fakeT7();
  writeFileSync(join(root3, 'Vendor Launcher.app', '._mail.pst'), 'a');
  const f = fingerprint(join(root3, 'Vendor Launcher.app'));
  writeFileSync(join(root3, 'Vendor Launcher.app', '._mail.pst'), 'ab');
  assert.notEqual(fingerprint(join(root3, 'Vendor Launcher.app')).hash, f.hash);
  rmSync(root3, { recursive: true });
});

test('監査 2026-12-04：._AI-Media-Backup がフォルダ・大きい file の時は付属と見なさず旧データとして比べる', () => {
  for (const make of [(q) => mkdirSync(q), (q) => writeFileSync(q, 'x'.repeat(70 * 1024))]) {
    const root = fakeT7();
    make(join(root, `._${AREA}`));
    const r = inspect(root, { volumeInfo: vol() });
    assert.equal(r.existing.length, 3);
    rmSync(root, { recursive: true });
  }
  const root = fakeT7();
  writeFileSync(join(root, `._${AREA}`), 'a'.repeat(4096));
  assert.equal(inspect(root, { volumeInfo: vol() }).existing.length, 2);
  rmSync(root, { recursive: true });
});
