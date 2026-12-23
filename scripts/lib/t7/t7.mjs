/**
 * Samsung T7 を Mac mini の作業場所にする共通部品（2026-12-21・Human 決定・policies/storage/t7-layout.json・docs/t7-map.md）。依存ゼロ。
 *
 * - 並び（ブランド → 物の種類）は t7-layout.json から読む。名前は NFC で持つ
 * - T7 は exFAT：macOS は名前を NFD で返し、NFC で開いても同じ物に当たる。比べる時は必ず NFC にそろえ、触る時は readdir の生の名前を使う
 * - path は 1 段ずつ lstat で解く（symlink・フォルダでない物が途中にあれば拒否＝決めた場所の外へ書かない）。`.` で始まる名前（AppleDouble の `._*` 等）は物として扱わない
 * - 置く時は上書きしない：同じ名前（NFC で同じ）が在れば exists。書きは T7 の中の作業場所（program_dir）で作ってから名前を替える（同じ volume の rename）
 * 消す・移す処理はここに無い（受付の削除は Dropbox 側・控えは消さない作り）。
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statfsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const T7_LAYOUT_FILE = path.join(REPO, 'policies', 'storage', 't7-layout.json');
export const GIB = 1024 ** 3;
export const nfc = (s) => String(s).normalize('NFC');

export class T7Error extends Error {
  constructor(code) { super(code); this.code = code; }
}

const SEG_BAD = /[\u0000-\u001f\u007f\u00AD\u2028\u2029\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF"*/:<>?\\|]|\p{Cf}/u;
/** layout の 1 段の名前として正しいか（exFAT で使えない字・見えない字・`.`・`..`・空を拒む） */
export function validSegment(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 120 && s === nfc(s) && !SEG_BAD.test(s) && s !== '.' && s !== '..' && !s.startsWith('.') && s.trim() === s;
}

export function loadT7Layout(file = T7_LAYOUT_FILE) {
  const l = JSON.parse(readFileSync(file, 'utf8'));
  if (l.schema !== 'enexus-t7-layout-v1' || !Array.isArray(l.dirs) || !l.brands || !l.roles) throw new T7Error('t7_layout_invalid');
  const segs = (p) => String(p).split('/');
  for (const d of l.dirs) if (!d || typeof d.path !== 'string' || !segs(d.path).every(validSegment) || typeof d.what !== 'string') throw new T7Error('t7_layout_invalid');
  for (const b of Object.values(l.brands)) if (!validSegment(b.dir)) throw new T7Error('t7_layout_invalid');
  for (const r of Object.values(l.roles)) if (!validSegment(r)) throw new T7Error('t7_layout_invalid');
  if (!validSegment(l.guide_dir) || !validSegment(l.test_dir) || typeof l.program_dir !== 'string' || !/^\.[a-z0-9-]{1,40}$/.test(l.program_dir)) throw new T7Error('t7_layout_invalid');
  const all = new Set(l.dirs.map((d) => nfc(d.path)));
  for (const b of Object.values(l.brands)) if (!all.has(nfc(b.dir))) throw new T7Error('t7_layout_invalid');
  return { ...l, dirs: l.dirs.map((d) => ({ ...d, path: nfc(d.path) })) };
}

/** volume が mount されているか（/Volumes/<名前> 自体がフォルダで、/ と別の device） */
export function t7Mounted(root) {
  try {
    const st = lstatSync(root);
    if (!st.isDirectory()) return false;
    const up = lstatSync(path.dirname(root));
    return st.dev !== up.dev;
  } catch { return false; }
}

export function freeBytes(root) {
  try { const s = statfsSync(root); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

/** 比べる形：NFC で大文字小文字を畳む（exFAT・APFS の既定は大文字小文字を区別しない＝Report.PDF と report.pdf は同じ物・2026-12-21 独立検品 M1） */
export const fold = (s) => nfc(s).toLowerCase();
/** dir の中で同じ名前（fold が同じ・`.` で始まる物は数えない）。2 つ以上は ambiguous */
export function findChild(dir, name) {
  let ents;
  try { ents = readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return { missing: true }; throw e; }
  const hits = ents.filter((n) => !n.startsWith('.') && fold(n) === fold(name));
  if (hits.length > 1) return { ambiguous: true };
  if (!hits.length) return { absent: true };
  return { name: hits[0], full: path.join(dir, hits[0]) };
}

/**
 * root から segments を 1 段ずつ解く。create：無いフォルダを作る（mkdir だけ）。返り値は実の path（生の名前）。
 * 途中が symlink・フォルダでない・同じ名前が 2 つ → T7Error
 */
export function resolveDir(root, segments, { create = false } = {}) {
  let cur = root;
  for (const seg of segments) {
    if (!validSegment(seg)) throw new T7Error('t7_name_invalid');
    const c = findChild(cur, seg);
    if (c.missing) throw new T7Error('t7_parent_missing');
    if (c.ambiguous) throw new T7Error('t7_name_ambiguous');
    if (c.absent) {
      if (!create) throw new T7Error('t7_dir_missing');
      const p = path.join(cur, nfc(seg));
      try { mkdirSync(p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new T7Error('t7_not_dir');
      cur = p;
      continue;
    }
    const st = lstatSync(c.full);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new T7Error('t7_not_dir');
    cur = c.full;
  }
  return cur;
}

/** 受け取った名前を exFAT で置ける名前にする（使えない字は全角の代わりの字・見えない字は消す・先頭の `.` は「_」）。空になれば null */
export function safeFileName(name) {
  const map = { '"': '”', '*': '＊', ':': '：', '<': '＜', '>': '＞', '?': '？', '\\': '＼', '|': '｜', '/': '／' };
  let s = nfc(name).replace(/[\u0000-\u001f\u007f\u00AD\u2028\u2029\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|\p{Cf}/gu, '').replace(/["*:<>?\\|/]/g, (c) => map[c]).trim();
  if (s.startsWith('.')) s = `_${s.slice(1)}`;
  // 長さは validSegment と同じ 120 字まで（拡張子を残して前を切る・独立検品 S4）
  if (s.length > 120) { const ext = path.extname(s).slice(0, 16); s = s.slice(0, 120 - ext.length).trimEnd() + ext; }
  s = s.replace(/[. ]+$/, '').trim(); // Windows で開けない末尾
  if (!s || s === '_' || !validSegment(s)) return null;
  return s;
}

/** program_dir の下の作業フォルダ（無ければ作る）。T7 の直下の隠しフォルダ */
export function workDir(root, layout, sub) {
  if (!/^[a-z0-9-]{1,40}$/.test(sub)) throw new T7Error('t7_name_invalid');
  const base = path.join(root, layout.program_dir);
  for (const p of [base, path.join(base, sub)]) {
    try { mkdirSync(p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new T7Error('t7_not_dir');
  }
  return path.join(base, sub);
}

export const tempName = () => `${Date.now()}-${randomUUID()}.part`;

/**
 * 作業フォルダの一時 file を dir の中へ name で置く。同じ名前（NFC）が在れば T7Error('exists')（一時 file は残す＝呼び出し側が片づける）。
 * 呼び出し側は同じ T7 に書く処理を lock で 1 つにする（在るかの確かめと rename の間を他が割り込まない）
 */
export function placeExclusive(tmpFile, dir, name) {
  if (!validSegment(name)) throw new T7Error('t7_name_invalid');
  const c = findChild(dir, name);
  if (c.ambiguous || c.name) throw new T7Error('exists');
  if (c.missing) throw new T7Error('t7_parent_missing');
  // 名前を先に O_EXCL で取ってから、その自分の空の file の上へ rename する（確かめと rename の間に他が置いても上書きしない・
  // 大文字小文字だけ違う名前も file system が EEXIST にする・独立検品 M1）
  const dest = path.join(dir, nfc(name));
  let fd;
  try { fd = openSync(dest, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') throw new T7Error('exists'); throw e; }
  closeSync(fd);
  try { renameSync(tmpFile, dest); } catch (e) { removeQuiet(dest); throw e; }
  return dest;
}

export function fsyncFile(p) {
  const fd = openSync(p, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** file の sha256 と Dropbox の content_hash（4 MiB の塊）と大きさを 1 回の読みで（大きな file も memory に載せない） */
export async function hashFile(p) {
  const { createReadStream } = await import('node:fs');
  const BLOCK = 4 * 1024 * 1024;
  const sha = createHash('sha256');
  const outer = createHash('sha256');
  let blk = createHash('sha256');
  let inBlk = 0;
  let size = 0;
  for await (const chunk of createReadStream(p, { highWaterMark: 1024 * 1024 })) {
    sha.update(chunk);
    size += chunk.length;
    let off = 0;
    while (off < chunk.length) {
      const take = Math.min(BLOCK - inBlk, chunk.length - off);
      blk.update(chunk.subarray(off, off + take));
      inBlk += take; off += take;
      if (inBlk === BLOCK) { outer.update(blk.digest()); blk = createHash('sha256'); inBlk = 0; }
    }
  }
  if (inBlk > 0) outer.update(blk.digest());
  return { sha256: sha.digest('hex'), content_hash: outer.digest('hex'), size };
}

export function removeQuiet(p) { try { unlinkSync(p); } catch { /* 無い */ } }

/** 日本時間の YYYY-MM（来た月）と YYYY-MM-DD */
export function jstParts(now = Date.now()) {
  const d = new Date(now + 9 * 3_600_000).toISOString();
  return { month: d.slice(0, 7), day: d.slice(0, 10), hm: d.slice(11, 16).replace(':', ''), hour: Number(d.slice(11, 13)) };
}

/**
 * T7 の中を今この process が読めるか（2026-12-21 実機で分かったこと）：launchd から動く node に macOS の「リムーバブルボリューム」の許可が無いと、
 * T7 の中を初めて開いた所で許可のダイアログ待ちになり、readdir が戻らない（Task Hub の 1 回分が 120 秒で切られるまで固まった）。
 * そこで先に別の小さな process（/bin/ls）で数秒だけ試す：戻らない・読めない＝false（固まらずに「T7 が使えない」として扱う）。結果は process の中で 10 分覚える
 */
const accessCache = new Map();
export function t7Accessible(root, { timeoutMs = 5000, now = Date.now(), spawn = null } = {}) {
  const hit = accessCache.get(root);
  if (hit && now - hit.at < 600_000) return hit.ok;
  let ok = false;
  try {
    const r = (spawn ?? spawnSync)('/bin/ls', ['-1', root], { timeout: timeoutMs, stdio: 'ignore' });
    ok = !r.error && r.status === 0;
  } catch { ok = false; }
  accessCache.set(root, { at: now, ok });
  return ok;
}

/** 今日（日本時間）の HH:MM を ms に。今の時刻より前なら翌日の物（夜中に始めて朝に止まる）。形が違えば Infinity（t7-mirror.mjs から移した・2026-12-23） */
export function untilMs(hhmm, now = Date.now()) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return Infinity;
  const jst = new Date(now + 9 * 3_600_000);
  let t = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(), Number(m[1]), Number(m[2])) - 9 * 3_600_000;
  if (t <= now) t += 24 * 3_600_000;
  return t;
}
