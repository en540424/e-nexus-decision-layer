#!/usr/bin/env node
/**
 * Samsung T7 の AI 素材バックアップ専用領域（2026-12-04・docs/storage-operations.md §7）。依存ゼロ。
 *
 *   node scripts/t7-backup.mjs inspect [--volume /Volumes/T7] [--json]   読むだけ：形式・容量・既存の物の区分と指紋・.app の中の業務データの警告
 *   node scripts/t7-backup.mjs plan    [--volume …]                      読むだけ：作る物（フォルダと _records/area.json）と確認コード（作らない）
 *   node scripts/t7-backup.mjs apply   [--volume …] --confirm <12hex>    Human の承認の後：AI-Media-Backup の骨組みを mkdir だけで作る
 *   node scripts/t7-backup.mjs verify  [--volume …] --manifest <jsonl> [--sample N]   読むだけ：写しの件数・大きさ・MD5（読み戻し）
 *
 * 守ること：既存の物（旧 PC の退避データ・.app の中を含む）は読む以外しない。消す・移す・名前を変える・上書きする処理はこの道具に無い。
 * 書くのは <volume>/AI-Media-Backup の下の「無いフォルダの作成」と _records/area.json（無い時だけ）だけ。
 * - path は 1 段ずつ lstat で解く（symlink・フォルダでない物が途中にあれば拒否＝領域の外へ書かない）。名前は readdir の生の名前で触り、
 *   比べる時だけ NFC にそろえる（exFAT は NFC と NFD を別の名前として持ちうる）
 * - apply の前後で、領域の外の全部の指紋（相対 path・種類・大きさ・更新時刻の並びの hash と件数）と直下の一覧を比べる。変われば NG
 * - Drive との同期（削除の連動）はしない＝写して照合するだけ。画面に既存の file の名前を出さない（業務・個人の書類を含む）
 * exit：0＝ok／1＝NG・拒否／2＝引数
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;
export const LAYOUT_FILE = join(REPO, 'policies', 'storage', 't7-backup-layout.json');
export const MARKER = '_records/area.json';
const nfc = (s) => s.normalize('NFC');

export function loadLayout(file = LAYOUT_FILE) {
  const l = JSON.parse(readFileSync(file, 'utf8'));
  if (l.schema !== 'enexus-t7-backup-layout-v1' || typeof l.area !== 'string' || !Array.isArray(l.dirs)) throw new Error('layout の形が違う');
  for (const d of [l.area, ...l.dirs]) {
    if (typeof d !== 'string' || !d || isAbsolute(d) || d.includes('\\') || d.split('/').some((s) => s === '' || s === '.' || s === '..')) throw new Error('layout の path が不正');
  }
  if (!l.dirs.includes('_records')) throw new Error('layout に _records が無い');
  return { ...l, area: nfc(l.area), dirs: l.dirs.map(nfc) };
}

/** macOS の diskutil で volume の形式・容量（test では差し替える）。/Volumes/<名前> 以外は扱わない（system の disk を歩かない） */
export function realVolumeInfo(root) {
  if (process.platform !== 'darwin' || !/^\/Volumes\/[^/]+$/.test(root)) return { mounted: false };
  const r = spawnSync('diskutil', ['info', root], { encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) return { mounted: false };
  const get = (k) => (r.stdout.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm')) ?? [])[1]?.trim() ?? null;
  const bytes = (k) => Number((get(k) ?? '').match(/\((\d+) Bytes\)/)?.[1] ?? NaN);
  return {
    mounted: get('Mount Point') === root,
    fs: get('File System Personality'),
    total: bytes('Disk Size'),
    free: bytes('Volume Free Space'),
    uuid: get('Volume UUID'),
    readOnly: get('Volume Read-Only') === 'Yes',
  };
}

/** dir の中の名前（NFC で比べる）を生の名前と lstat に解く。無ければ null・同じ NFC の名前が 2 つあれば ambiguous */
function child(dir, name) {
  const hits = readdirSync(dir).filter((n) => nfc(n) === nfc(name));
  if (hits.length > 1) return { ambiguous: true };
  if (!hits.length) return null;
  const p = join(dir, hits[0]);
  return { raw: hits[0], path: p, st: lstatSync(p) };
}

/** 領域の中の相対 path を 1 段ずつ解く。state：present（全段が本物のフォルダ）／missing（from 段目から無い）／blocked（symlink・フォルダでない・曖昧） */
function resolveDir(base, rel) {
  let cur = base;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    const c = child(cur, part);
    if (c === null) return { state: 'missing', from: i };
    if (c.ambiguous || c.st.isSymbolicLink() || !c.st.isDirectory()) return { state: 'blocked' };
    cur = c.path;
  }
  return { state: 'present', path: cur };
}

/** 読むだけの再帰の指紋。名前は hash の中だけ（外に出さない）。symlink はたどらない */
export function fingerprint(p) {
  const h = createHash('sha256');
  let files = 0; let dirs = 0; let bytes = 0; let unreadable = 0;
  const walk = (q, rel) => {
    let st; try { st = lstatSync(q); } catch { unreadable += 1; h.update(`!${rel}\n`); return; }
    if (st.isSymbolicLink()) { files += 1; h.update(`l ${rel}\n`); return; }
    if (st.isDirectory()) {
      dirs += 1; h.update(`d ${rel}\n`);
      let names; try { names = readdirSync(q).sort(); } catch { unreadable += 1; h.update(`!d ${rel}\n`); return; }
      for (const n of names) walk(join(q, n), `${rel}/${n}`);
      return;
    }
    files += 1; bytes += st.size; h.update(`f ${rel} ${st.size} ${Math.floor(st.mtimeMs)}\n`);
  };
  walk(p, '.');
  return { files, dirs, bytes, unreadable, hash: h.digest('hex') };
}

/** 領域の外（OS の管理 folder を除く）の直下の生の名前の一覧。
 * `._<area>` は macOS が exFAT で領域のフォルダの拡張属性（com.apple.provenance 等）を置く AppleDouble の付属 file＝領域の一部として数えない
 * （2026-12-04 の本番の apply で mkdir の直後に OS が作り、旧データは不変なのに NG になった）。旧データ側の `._*` は今までどおり比べる */
function outsideNames(root, layout) {
  const os = new Set((layout.os_managed_top_level ?? []).map(nfc));
  const sidecar = nfc(`._${layout.area}`);
  // 付属として外すのは「普通の file・64 KiB 以下」の時だけ（AppleDouble は 4 KiB 前後）。フォルダ・symlink・大きい物は旧データとして比べる（監査 2026-12-04 L4）
  const isSidecar = (n) => { if (nfc(n) !== sidecar) return false; try { const st = lstatSync(join(root, n)); return st.isFile() && st.size <= 64 * 1024; } catch { return false; } };
  return readdirSync(root).filter((n) => nfc(n) !== layout.area && !os.has(nfc(n)) && !isSidecar(n)).sort();
}

export function inspect(root, { layout = loadLayout(), volumeInfo = realVolumeInfo } = {}) {
  const vol = volumeInfo(root);
  if (!vol.mounted) return { ok: false, code: 't7_not_mounted', root };
  const existing = [];
  for (const n of outsideNames(root, layout)) {
    let st; try { st = lstatSync(join(root, n)); } catch { return { ok: false, code: 'unreadable_top_level_entry', root }; }
    const e = { name: n, kind: st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : 'file', fp: fingerprint(join(root, n)) };
    if (e.kind === 'dir' && /\.app$/i.test(n)) {
      const inner = (() => { try { return readdirSync(join(root, n)).filter((x) => x !== 'Contents'); } catch { return []; } })();
      if (inner.length) { e.app_bundle_with_user_data = true; e.non_app_children = inner.length; }
    }
    existing.push(e);
  }
  const areaRes = resolveDir(root, layout.area);
  let missing = null; let blocked = areaRes.state === 'blocked' ? [layout.area] : [];
  let markerState = 'absent';
  if (areaRes.state === 'missing') missing = [...layout.dirs];
  if (areaRes.state === 'present') {
    missing = [];
    for (const d of layout.dirs) {
      const r = resolveDir(areaRes.path, d);
      if (r.state === 'missing') missing.push(d);
      if (r.state === 'blocked') blocked.push(`${layout.area}/${d}`);
    }
    const rec = resolveDir(areaRes.path, '_records');
    if (rec.state === 'present') {
      const m = child(rec.path, 'area.json');
      if (m?.ambiguous || (m && (!m.st.isFile() || m.st.isSymbolicLink()))) blocked.push(`${layout.area}/${MARKER}`);
      else if (m) markerState = 'present';
    }
  }
  const planned = (layout.planned_backup_gib ?? 0) * GIB;
  const code = blocked.length ? 'layout_slot_blocked' : vol.readOnly ? 'volume_read_only' : 'ok';
  return {
    ok: code === 'ok', code,
    root, fs: vol.fs, total: vol.total, free: vol.free, uuid: vol.uuid,
    free_enough: Number.isFinite(vol.free) ? vol.free >= planned : null,
    area: layout.area, area_state: areaRes.state === 'blocked' ? 'blocked' : areaRes.state, missing, blocked, marker_state: markerState,
    existing,
    warnings: existing.filter((e) => e.app_bundle_with_user_data).map(() => 'app_bundle_with_user_data'),
  };
}

/** 確認コード：volume・形式・既存の物の指紋・作る物（area.json を含む）が変われば変わる */
export function confirmCode(r, create) {
  return createHash('sha256').update(JSON.stringify([r.root, r.uuid, r.fs, r.total, r.area, r.area_state, create, r.existing.map((e) => e.fp.hash)])).digest('hex').slice(0, 12);
}

export function plan(root, opts = {}) {
  const r = inspect(root, opts);
  if (!r.ok) return r;
  const create = [...(r.area_state === 'missing' ? [r.area] : []), ...r.missing.map((d) => `${r.area}/${d}`), ...(r.marker_state === 'absent' ? [`${r.area}/${MARKER}`] : [])];
  return { ...r, create, confirm: confirmCode(r, create) };
}

export function apply(root, confirm, { now = () => new Date(), beforeCheck = null, ...opts } = {}) {
  const layout = opts.layout ?? loadLayout();
  const p = plan(root, { ...opts, layout });
  if (!p.ok) return p;
  if (confirm !== p.confirm) return { ok: false, code: 'confirm_mismatch', expected_from: 'plan' };
  const beforeNames = outsideNames(root, layout);
  const made = [];
  // 失敗の時も既存の物を比べて返す（途中で止まっても、触っていないことを言える）
  const finish = (res) => {
    beforeCheck?.(); // test 用：作った後・比べる前
    const afterNames = outsideNames(root, layout);
    const unchanged = same(beforeNames, afterNames) && same(p.existing.map((e) => e.fp.hash), afterNames.map((n) => fingerprint(join(root, n)).hash));
    if (res.ok && !unchanged) return { ok: false, code: 'legacy_changed_during_apply', made, legacy_entries: beforeNames.length, legacy_unchanged: false };
    return { ...res, made, legacy_entries: beforeNames.length, legacy_unchanged: unchanged };
  };
  // 残る隙：解いた後に別の process が親を symlink に替えると mkdir は文字の path でたどる（openat の無い Node では閉じきれない）。
  // この Mac で T7 に書く他の process が無い前提で、直前に 1 段ずつ解き直して窓を最小にする
  try {
    for (const rel of p.create) {
      const parts = rel.split('/');
      const last = parts.pop();
      const parentRel = parts.join('/');
      // 親を 1 段ずつ解き直す（plan の後に symlink に替えられても領域の外へ書かない）
      const parent = parentRel === '' ? { state: 'present', path: root } : resolveDir(root, parentRel);
      if (parent.state !== 'present') return finish({ ok: false, code: 'layout_slot_blocked' });
      if (child(parent.path, last) !== null) return finish({ ok: false, code: 'changed_since_plan' });
      if (rel.endsWith(MARKER)) {
        writeFileSync(join(parent.path, last), `${JSON.stringify({ schema: 'enexus-t7-backup-area-v1', created_at: now().toISOString(), area: p.area, source: layout.source, rule: 'copy and verify only; never delete-sync with Google Drive; legacy data on this volume is outside this area and untouched' }, null, 2)}\n`, { flag: 'wx' });
      } else mkdirSync(join(parent.path, last));
      made.push(rel);
    }
  } catch (e) {
    return finish({ ok: false, code: 'write_failed', errno: e.code ?? 'error' });
  }
  return finish({ ok: true, code: 'ok' });
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const md5 = (p) => new Promise((res, rej) => { const h = createHash('md5'); createReadStream(p).on('error', rej).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))); });

/** 領域の中の file を 1 段ずつ解く（symlink・曖昧な名前は拒否） */
function resolveFile(areaPath, rel) {
  const parts = rel.split('/');
  const last = parts.pop();
  const dir = parts.length ? resolveDir(areaPath, parts.join('/')) : { state: 'present', path: areaPath };
  if (dir.state === 'missing') return { state: 'missing' };
  if (dir.state !== 'present') return { state: 'bad' };
  const c = child(dir.path, last);
  if (c === null) return { state: 'missing' };
  if (c.ambiguous || c.st.isSymbolicLink() || !c.st.isFile()) return { state: 'bad' };
  return { state: 'present', path: c.path, size: c.st.size };
}

/** manifest：1 行 1 file の JSON {rel, size, md5}（rel は AI-Media-Backup からの相対・/ 区切り）。読むだけ。名前は出さない（行番号だけ） */
export async function verify(root, manifestText, { layout = loadLayout(), sample = null, rand = Math.random } = {}) {
  const lines = manifestText.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => l.trim());
  const counts = { total: lines.length, ok: 0, missing: 0, size_mismatch: 0, md5_mismatch: 0, bad_path: 0, bad_line: 0, md5_absent: 0, md5_checked: 0 };
  if (!lines.length) return { ok: false, code: 'empty_manifest', counts, problems: [] };
  const area = resolveDir(root, layout.area);
  if (area.state !== 'present') return { ok: false, code: area.state === 'missing' ? 'area_missing' : 'layout_slot_blocked', counts, problems: [] };
  let idx = lines.map((_, i) => i);
  if (Number.isInteger(sample) && sample > 0 && sample < lines.length) {
    for (let i = idx.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    idx = idx.slice(0, sample);
  }
  const pick = new Set(idx);
  const problems = [];
  for (const [i, [lineNo, text]] of lines.entries()) {
    let r; try { r = JSON.parse(text); } catch { counts.bad_line += 1; problems.push({ line: lineNo, code: 'bad_line' }); continue; }
    const rel = nfc(String(r?.rel ?? ''));
    if (!rel || isAbsolute(rel) || rel.includes('\\') || rel.split('/').some((s) => s === '..' || s === '.' || s === '')) { counts.bad_path += 1; problems.push({ line: lineNo, code: 'bad_path' }); continue; }
    let f; try { f = resolveFile(area.path, rel); } catch { f = { state: 'bad' }; }
    if (f.state === 'missing') { counts.missing += 1; problems.push({ line: lineNo, code: 'missing' }); continue; }
    if (f.state !== 'present') { counts.bad_path += 1; problems.push({ line: lineNo, code: 'bad_path' }); continue; }
    if (f.size !== Number(r.size)) { counts.size_mismatch += 1; problems.push({ line: lineNo, code: 'size_mismatch' }); continue; }
    if (!r.md5) { counts.md5_absent += 1; problems.push({ line: lineNo, code: 'md5_absent' }); continue; } // 大きさだけでは合格にしない
    if (pick.has(i)) {
      counts.md5_checked += 1;
      let got; try { got = await md5(f.path); } catch { got = null; }
      if (got !== String(r.md5).toLowerCase()) { counts.md5_mismatch += 1; problems.push({ line: lineNo, code: 'md5_mismatch' }); continue; }
    }
    counts.ok += 1;
  }
  const ok = counts.ok === counts.total;
  return { ok, code: ok ? 'ok' : 'mismatch', counts, problems: problems.slice(0, 50) };
}

const FLAGS = new Set(['volume', 'confirm', 'manifest', 'sample']);
function parse(argv) {
  const a = { _: [], json: false, volume: '/Volumes/T7' };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--json') { a.json = true; continue; }
    if (!k.startsWith('--')) { a._.push(k); continue; }
    if (!FLAGS.has(k.slice(2))) throw Object.assign(new Error(`知らない option ${k}`), { exit: 2 });
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw Object.assign(new Error(`${k} needs a value`), { exit: 2 });
    a[k.slice(2)] = v; i += 1;
  }
  return a;
}

const gib = (b) => (Number.isFinite(b) ? `${(b / GIB).toFixed(1)} GiB` : '?');

function show(r) {
  if (!r.existing) { console.log(`NG ${r.code}`); return; }
  console.log(`volume ${r.root}：${r.fs ?? '?'}・全体 ${gib(r.total)}・空き ${gib(r.free)}（予定 ${loadLayout().planned_backup_gib} GiB に${r.free_enough === false ? '足りない' : '足りる'}）`);
  console.log(`既存の物（読むだけ・この道具は触らない）${r.existing.length} 件：`);
  for (const [i, e] of r.existing.entries()) console.log(`  #${i + 1} ${e.kind}${e.app_bundle_with_user_data ? '（.app の中に業務データ・アプリとして開かない）' : ''}  file ${e.fp.files}・${gib(e.fp.bytes)}${e.fp.unreadable ? `・読めない ${e.fp.unreadable}` : ''}`);
  console.log(`バックアップ領域 ${r.area}：${r.area_state}${r.missing ? `・足りないフォルダ ${r.missing.length}` : ''}${r.blocked.length ? `・使えない場所 ${r.blocked.length}（symlink かフォルダでない物）` : ''}`);
  if (!r.ok) console.log(`NG ${r.code}`);
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let a; try { a = parse(argv); } catch (e) { console.error(e.message); return e.exit ?? 2; }
  const cmd = a._[0];
  try {
    if (cmd === 'inspect' || cmd === 'plan') {
      const r = cmd === 'plan' ? plan(a.volume, deps) : inspect(a.volume, deps);
      if (a.json) console.log(JSON.stringify({ ...r, existing: r.existing?.map(({ name, ...x }) => x) }, null, 2));
      else {
        show(r);
        if (cmd === 'plan' && r.ok) console.log(r.create.length ? `作る物 ${r.create.length}（フォルダは mkdir だけ・${MARKER} は無い時だけ）。承認の後：node scripts/t7-backup.mjs apply --volume ${a.volume} --confirm ${r.confirm}` : '作る物は無い（骨組みは揃っている）');
      }
      return r.ok ? 0 : 1;
    }
    if (cmd === 'apply') {
      if (!a.confirm) { console.error('--confirm <plan の確認コード> が要る'); return 2; }
      const r = apply(a.volume, a.confirm, deps);
      console.log(a.json ? JSON.stringify(r, null, 2) : `${r.ok ? 'OK' : 'NG'} ${r.code}${r.errno ? `（${r.errno}）` : ''}・作った ${r.made?.length ?? 0}${r.made?.length ? `：${r.made.join('、')}` : ''}・既存の物 ${r.legacy_entries ?? '?'} 件は${r.legacy_unchanged ? '変わっていない' : '確かめられなかった'}`);
      return r.ok ? 0 : 1;
    }
    if (cmd === 'verify') {
      if (!a.manifest) { console.error('--manifest <jsonl> が要る'); return 2; }
      const r = await verify(a.volume, readFileSync(a.manifest, 'utf8'), { ...deps, sample: a.sample ? Number(a.sample) : null });
      console.log(JSON.stringify(r, null, a.json ? 2 : 0));
      return r.ok ? 0 : 1;
    }
  } catch (e) {
    console.error(`NG ${e.code ?? 'error'}（詳細は出さない：path に名前が入るため）`); return 1;
  }
  console.error('command は inspect|plan|apply|verify'); return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main();
