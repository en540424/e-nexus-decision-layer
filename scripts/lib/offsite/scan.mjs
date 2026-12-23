/**
 * 家の外の控えに入れてよい中身か（2026-12-23・docs/offsite-backup.md）。依存ゼロ・通信なし・Mac 本体に file を作らない。
 *
 * 「クラウドに鍵・パスワードを置かない」を守る関所。分からない物は入れない側へ倒す（fail-closed）：
 *   - 拡張子が policy の kinds に無い → kind_not_listed（動画・プログラム・鍵の file はここで落ちる。zip・tar の中の動画・プログラムも）
 *   - 名前（途中のフォルダ・書庫の中の名前も）が秘密・鍵の名前（scope.mjs の secretNamed） → secret_name
 *   - 中身に鍵の形・「パスワード：〇〇」の形・パスワードの列 → secret_content（zip・tar.gz・Office は中を 1 つずつ・PDF は文字の層）
 *   - 中を確かめられない（鍵つき・壊れている・入れ子の書庫・知らない文字コード・拡張子と中身が違う・大きすぎる・マクロ） → cannot_check
 * 文字の file だけ「パスワード」の語で見る。写真・PDF の生の bytes は鍵の形だけ（乱数に「pw:」が偶然出る＝独立検品 H1）。
 * 限界：写真・画像だけの PDF・図面（dwg・jww）の「絵の中の字」は読めない（名前と鍵の形だけで見る）。
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { SECRET_PATTERNS } from '../backup-plan.mjs';
import { pdfPages } from '../doc/pdf.mjs';
import { secretNamed } from '../dropbox/scope.mjs';
import { entryData, readZip } from '../xlsx/zip.mjs';

/** 規則を変えたら上げる（前の判定の覚えを使わずに全部見直す） */
export const SCAN_VERSION = 3;
const MAX_INNER_BYTES = 256 * 1024 * 1024; // 書庫を開いた合計
const MAX_TEXT_BYTES = 32 * 1024 * 1024; // 文字として調べる 1 つ
const WINDOW = 64 * 1024; const OVERLAP = 4 * 1024; // 長い 1 続きの字で正規表現が落ちない（独立検品 H2）

const WORDS = 'パスワード|パスコード|パスフレーズ|暗証番号|password|passwd|passcode|passphrase';
const SHORT = '(?<![a-z])(?:pw|pin)(?![a-z])';
const AFTER = `(?:番号|コード)?["'」』]{0,2}[ ]?(?:\\([^)\\n]{0,20}\\))?["'」』]{0,2}`;
const LABELS = [
  new RegExp(`(?:${WORDS}|${SHORT})${AFTER}[ \\t]{0,3}[:=][ \\t]{0,3}["'「『]?[^\\s"'、。]{4,}`, 'i'), // 「パスワード：abcd」
  new RegExp(`(?:${WORDS}|${SHORT}|暗証)${AFTER}(?:[ \\t]{0,3}(?:は|が|→|⇒|->|=>)[ \\t]{0,3}|[ \\t\\r\\n]{1,6})["'「『]?(?=[!-~]{0,40}\\d)[!-~]{4,}`, 'i'), // 「パスワードは abc123」「PW abc123」（値に数字がある時だけ）
  /(?<![a-z])pass[ \t]{0,3}[:=][ \t]{0,3}["']?(?=[!-~]{0,40}\d)(?=[!-~]{0,40}[a-z])[!-~]{4,}/i, // 「pass: abc123」（「pass 1408 / fail 0」は試験の結果）
  /[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"'<>]{1,64}:[^\s/@"'<>]{1,128}@/i, // https://名前:鍵@…
  /machine\s{1,8}\S{1,200}\s{1,8}login\s{1,8}\S{1,200}\s{1,8}password\s{1,8}\S/i,
  /(?<![a-z])(?:secret|token|api[_-]?key)["']?[ \t]{0,3}[:=][ \t]{0,3}["']?(?=[^\s"',;]{0,64}\d)(?=[^\s"',;]{0,64}[a-z])[^\s"',;]{6,}/i,
];
const KEYS = [...SECRET_PATTERNS, /"(?:private_key|client_secret|refresh_token|access_token|accessToken|refreshToken)"\s*:\s*"[^"]{8,}/, /\bsl\.[A-Za-z0-9_-]{60,}/, /\bPuTTY-User-Key-File/];
/** 表の見出し（セルがその語だけ） */
const CELL_WORD = new RegExp(`^(?:ログイン|login|初期|仮)?[ ]?(?:${WORDS}|pw)$`, 'i');
const CELL_SHORT = /^(?:pass|pin)$/i;
const CELL_ID = /^(?:(?:ログイン|login|user|ユーザー?|アカウント|account)?[ _-]?(?:id|名|name)|user|ユーザー|login|ログイン|account|アカウント|e?-?mail|メール(?:アドレス)?)$/i;
const MAYBE_CELL = new RegExp(`${WORDS}|${SHORT}|(?<![a-z])pass(?![a-z])`, 'i');

export const extOf = (name) => (/\.tar\.gz$/i.test(name) ? 'tgz' : (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? '').toLowerCase());

function* windows(text) { for (let i = 0; ; i += WINDOW) { yield text.slice(i, i + WINDOW + OVERLAP).normalize('NFKC'); if (i + WINDOW + OVERLAP >= text.length) return; } }
function cellSecret(t) {
  if (!MAYBE_CELL.test(t)) return false;
  for (const line of t.split(/[\r\n]+/)) {
    if (!MAYBE_CELL.test(line)) continue;
    const cells = line.split(/[\t,|;]/).map((c) => c.replace(/\([^()\n]{0,200}\)/g, '').replace(/["'*`:\s]+$|^["'*`\s]+/g, ''));
    if (cells.some((c) => CELL_WORD.test(c)) || (cells.some((c) => CELL_SHORT.test(c)) && cells.some((c) => CELL_ID.test(c)))) return true;
  }
  return false;
}
/** 鍵の形だけ（写真・PDF の bytes にも使える） */
export function hasKeyShape(text) { for (const t of windows(text)) if (KEYS.some((re) => re.test(t))) return true; return false; }
/** 文字として：鍵の形・「パスワード：〇〇」・パスワードの列 */
export function hasSecretText(text) {
  for (const t of windows(text)) if (KEYS.some((re) => re.test(t)) || LABELS.some((re) => re.test(t)) || cellSecret(t)) return true;
  return false;
}

const binaryHasKey = (buf) => { const s = buf.toString('latin1'); return hasKeyShape(s) || (buf.includes(0) && hasKeyShape(s.replaceAll('\0', ''))); };

const dec = (enc, buf) => { try { return new TextDecoder(enc, { fatal: true }).decode(buf); } catch { return null; } };
/** 文字の file を、ありうる読み方ぜんぶで。null＝どの文字コードでも読めない */
function readings(buf) {
  if (buf.length > MAX_TEXT_BYTES) return null;
  if ((buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0 && buf[3] === 0) || buf.includes(Buffer.alloc(3))) return null; // UTF-32・文字でない物
  const even = buf.subarray(0, buf.length - (buf.length % 2));
  const u8 = dec('utf-8', buf);
  const wide = [new TextDecoder('utf-16le').decode(even), new TextDecoder('utf-16be').decode(even)];
  if (u8 !== null) return [u8.replaceAll('\0', ''), ...wide, ...(buf.includes(0x1b) ? [new TextDecoder('iso-2022-jp').decode(buf)] : [])];
  const jp = [dec('shift_jis', buf), dec('euc-jp', buf)].filter((x) => x !== null);
  const bom = buf[0] === 0xff && buf[1] === 0xfe ? 'utf-16le' : buf[0] === 0xfe && buf[1] === 0xff ? 'utf-16be' : null;
  const own = bom && buf.length % 2 === 0 ? dec(bom, buf) : null;
  return own !== null ? [own, ...jp, ...wide] : jp.length ? [...jp, ...wide] : null; // 厳密に読めた時だけ文字とみなす（再検品 N2）
}

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** XML・HTML → 文字（書式で分かれた字はつなぐ・段落とセルの終わりと改行で区切る・ふりがなは除く） */
const noRuby = (s) => { let out = ''; let i = 0; for (;;) { const a = s.indexOf('<rPh', i); const b = a < 0 ? -1 : s.indexOf('</rPh>', a); if (b < 0) return out + s.slice(i); out += s.slice(i, a); i = b + 6; } };
const xmlText = (s) => noRuby(s).replace(/<\/(?:w:p|w:tc|a:p|si|c|row|td|th|tr|p|li|div|dt|dd|text)>|<(?:w:tab|w:br|w:cr|a:br|br)\b[^<>]*>/gi, '\t').replace(/<[^<>]*>/g, '') // [^<>]：閉じない「<」が並んでも遅くならない（再検品 N1）
 
  .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi, (m, h, d, n) => { const c = h ? parseInt(h, 16) : d ? Number(d) : null; return n ? XML_ENT[n.toLowerCase()] : (c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ''); });

function textProblem(buf) {
  if (isArchive(buf)) return 'cannot_check'; // 名前を変えた書庫
  const all = readings(buf);
  if (!all) return 'cannot_check';
  if (/[\u0001-\u0008\u000e-\u001a]/.test(all[0])) return 'cannot_check'; // 文字の file に無いはずの制御文字＝文字と名乗る別の物
  for (const s of all) {
    if (hasSecretText(s)) return 'secret_content';
    if (/<[a-z!?/]/i.test(s) && hasSecretText(xmlText(s))) return 'secret_content';
    if (/\\u[0-9a-f]{4}/i.test(s) && hasSecretText(s.replace(/\\u([0-9a-f]{4})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))))) return 'secret_content';
  }
  return null;
}

/** 名前を変えただけの書庫を頭の数 byte で見分ける */
const head = (b, n) => b.subarray(0, n).toString('latin1');
const isArchive = (b) => /^(?:PK[\x01-\x08]|\x1f\x8b|7z\xbc\xaf\x27\x1c|Rar!|BZh|\xfd7zXZ|MSCF|\x28\xb5\x2f\xfd)/.test(head(b, 8));
const isOle = (b) => head(b, 4) === '\xd0\xcf\x11\xe0';
/** 拡張子どおりの中身か（動画・プログラムの名前を写真に変えた物を落とす） */
const isImage = (b) => /^(?:\xff\xd8\xff|\x89PNG|GIF8|II\*\0|MM\0\*|BM)/.test(head(b, 4)) || (head(b, 4) === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') || /^ftyp(?:hei[cxms]|hev[cx]|mif1|msf1|avif)/.test(b.subarray(4, 12).toString('latin1'));

/** 古い Office（.doc・.xls・.ppt）と Office に埋め込まれた OLE：長さつきの字の並びなので、語が 1 つでも在れば入れない */
function oleProblem(buf) {
  if (!isOle(buf)) return 'cannot_check';
  for (const n of ['EncryptedPackage', 'EncryptedSummary', 'EncryptionInfo']) if (buf.includes(Buffer.from(n, 'utf16le'))) return 'cannot_check';
  for (let o = 512; o + 32 < buf.length; o += 512) {
    if (buf[o] === 0xec && buf[o + 1] === 0xa5 && (buf.readUInt16LE(o + 10) & 0x0100)) return 'cannot_check'; // .doc の鍵つき
    if (buf[o] === 0x09 && buf[o + 1] === 0x08 && buf.readUInt16LE(o + 2) >= 8 && buf.readUInt16LE(o + 2) <= 16) for (let p = o, i = 0; i < 20 && p + 4 <= buf.length; i += 1) { if (buf.readUInt16LE(p) === 0x2f) return 'cannot_check'; p += 4 + buf.readUInt16LE(p + 2); } // .xls の鍵つき（FILEPASS）
  }
  if (binaryHasKey(buf)) return 'secret_content';
  const latin = buf.toString('latin1');
  if (/\x02\0\0PW/i.test(latin)) return 'secret_content'; // .xls の「PW」だけのセル
  if (LABELS.some((re) => (latin.match(/[\t\r\n -~]{12,}/g) ?? []).some((run) => [...windows(run)].some((t) => re.test(t))))) return 'secret_content'; // 続いた英数字だけ（写真の bytes の偶然を拾わない）
  const word = new RegExp(`${WORDS}|暗証`, 'i');
  const reads = [latin, new TextDecoder('shift_jis').decode(buf), new TextDecoder('utf-16le').decode(buf.subarray(0, buf.length - (buf.length % 2))), new TextDecoder('utf-16le').decode(buf.subarray(1, buf.length - ((buf.length + 1) % 2)))];
  return reads.some((s, i) => { for (const t of windows(s)) if (word.test(t) || (i >= 2 && LABELS.some((re) => re.test(t)))) return true; return false; }) ? 'secret_content' : null;
}

function zipEntries(buf) {
  const es = readZip(buf);
  // 一覧に載らない中身を許さない（再検品 N4）：entry が頭から目録まで隙間なく並ぶ（間はデータ記述子の 24 byte まで）・注釈なし・フォルダに中身なし
  const shape = () => {
    if (head(buf.subarray(-22), 4) !== 'PK\x05\x06' || es.some((e) => e.name.endsWith('/') && e.size)) return false;
    let end = 0;
    for (const r of es.map((e) => e.raw).sort((a, b) => a.byteOffset - b.byteOffset)) {
      const start = r.byteOffset - buf.byteOffset;
      const loc = buf.indexOf('PK\x03\x04', end, 'latin1');
      if (loc < end || loc - end > (end ? 24 : 0) || loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28) !== start) return false;
      end = start + r.length;
    }
    const dir = buf.readUInt32LE(buf.length - 6);
    return dir >= end && dir - end <= 24;
  };
  if (!shape() || binaryHasKey(buf)) throw new Error('zip_shape');
  if (es.reduce((n, e) => n + e.size, 0) > MAX_INNER_BYTES) throw new Error('too_large_inside');
  return es.filter((e) => !e.name.endsWith('/'));
}
/** docx・xlsx・pptx の部品を 1 つずつ。知らない部品・マクロ（圧縮されていて読めない）は確かめられない */
function officeProblem(buf, depth = 0) {
  let es;
  try { es = zipEntries(buf); } catch { return 'cannot_check'; }
  if (!es.some((e) => e.name === '[Content_Types].xml')) return 'cannot_check';
  for (const e of es) {
    let data;
    if (secretNamed(e.name)) return 'secret_name';
    try { data = entryData(e); } catch { return 'cannot_check'; }
    const ext = extOf(e.name); let p;
    if (['xml', 'rels', 'vml', 'svg', 'txt', 'psmdcp'].includes(ext)) p = textProblem(data);
    else if (['docx', 'xlsx', 'pptx'].includes(ext)) p = depth ? 'cannot_check' : officeProblem(data, 1);
    else if (['doc', 'xls', 'ppt'].includes(ext) || (ext === 'bin' && isOle(data) && !/vbaProject/i.test(e.name))) p = oleProblem(data);
    else if (isImage(data) || ['emf', 'wmf', 'odttf', 'fntdata', 'ttf', 'otf'].includes(ext) || /printerSettings\d*\.bin$/i.test(e.name)) p = isArchive(data) ? 'cannot_check' : binaryHasKey(data) ? 'secret_content' : null;
    else p = 'cannot_check';
    if (p) return p;
  }
  return null;
}

const HEAVY = new Set(['mp4', 'mov', 'm4v', 'avi', 'mkv', 'wmv', 'webm', 'mts', 'm2ts', 'mpg', 'mpeg', '3gp', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'exe', 'dll', 'msi', 'app', 'pkg', 'dmg', 'iso', 'jar', 'so', 'dylib']);
/** 書庫の中の 1 つ。入れ子の書庫・PDF は確かめられない。知らない種類は、ふつうの文字だけの時だけ文字として見る（設定の控えの .gitignore など） */
function innerProblem(policy, name, data) {
  if (secretNamed(name)) return 'secret_name';
  if (HEAVY.has(extOf(name))) return 'kind_not_listed';
  if (/(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/i.test(name)) return isArchive(data) ? 'cannot_check' : binaryHasKey(data) ? 'secret_content' : null; // OS が作る小さな控え
  const kind = kindOf(policy, name);
  return ['zip', 'tar', 'pdf'].includes(kind) ? 'cannot_check' : kind ? plainProblem(kind, name, data) : textProblem(data);
}
function zipProblem(policy, buf) {
  let es;
  try { es = zipEntries(buf); } catch { return 'cannot_check'; }
  if (!es.length) return 'cannot_check';
  for (const e of es) {
    let data;
    try { data = entryData(e); } catch { return 'cannot_check'; }
    const p = innerProblem(policy, e.name, data);
    if (p) return p;
  }
  return null;
}

const cstr = (b) => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); };
/** tar（ustar・pax・GNU の長い名前）を memory の上で読む。形が少しでも違えば throw */
export function* tarEntries(buf) {
  let o = 0; let longName = null; let any = false; let ended = false;
  while (o + 512 <= buf.length) {
    const h = buf.subarray(o, o + 512);
    if (h.every((x) => x === 0)) { if (buf.subarray(o).some((x) => x !== 0)) throw new Error('tar_tail'); ended = true; break; }
    let sum = 0; for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (parseInt(cstr(h.subarray(148, 156)).trim(), 8) !== sum) throw new Error('tar_checksum');
    const oct = cstr(h.subarray(124, 136)).trim();
    if (!/^[0-7]+$/.test(oct)) throw new Error('tar_size');
    let size = parseInt(oct, 8);
    const type = String.fromCharCode(h[156]);
    const data = buf.subarray(o + 512, o + 512 + size);
    if (data.length !== size) throw new Error('tar_short');
    o += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') { // pax：長さの上書きは読めない物として扱う
      const t = data.toString('utf8');
      if (/(?:^|\n)\d+ (?:size|GNU\.sparse[^=]*)=/.test(t)) throw new Error('tar_pax');
      if (hasSecretText(t)) throw new Error('tar_pax_text');
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(t); if (type === 'x' && m) longName = m[1];
      continue;
    }
    if (type === 'L') { longName = cstr(data); continue; }
    const prefix = h.subarray(257, 262).toString('latin1') === 'ustar' && h[263] === 0x30 ? cstr(h.subarray(345, 500)) : '';
    const name = longName ?? (prefix ? `${prefix}/${cstr(h.subarray(0, 100))}` : cstr(h.subarray(0, 100)));
    longName = null;
    if (type === '5') { if (size) throw new Error('tar_dir'); continue; }
    if (type === '1' || type === '2') { if (size) throw new Error('tar_link'); yield { name, data: h.subarray(157, 257) }; continue; } // link は名前と行き先だけ
    if (type !== '0' && type !== '\0') throw new Error('tar_type');
    any = true;
    yield { name, data };
  }
  if (!any || (!ended && o !== buf.length)) throw new Error('tar_empty');
}
function tarProblem(policy, buf) {
  try {
    const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf, { maxOutputLength: MAX_INNER_BYTES }) : buf;
    for (const e of tarEntries(raw)) { const p = innerProblem(policy, e.name, e.data); if (p) return p; }
    return null;
  } catch { return 'cannot_check'; }
}

/** 拡張子 → kinds の区分（無ければ null） */
export function kindOf(policy, name) {
  const ext = extOf(name);
  return Object.entries(policy.kinds).find(([, l]) => l.includes(ext))?.[0] ?? null;
}

/** 名前だけで決まる分（中を読む前）。null＝中を見る */
export function nameProblem(policy, rel, size) {
  if (secretNamed(rel)) return 'secret_name';
  if (!kindOf(policy, rel)) return 'kind_not_listed';
  if (size > policy.max_file_mib * 1024 * 1024) return 'too_large';
  return null;
}

/** 書庫・PDF のほか */
function plainProblem(kind, rel, buf) {
  if (!buf.length) return null;
  if (kind === 'office') return officeProblem(buf);
  if (kind === 'old_office') return oleProblem(buf);
  if (kind === 'text') return textProblem(buf);
  if (kind === 'drawing' && ['dxf', 'sfc', 'p21'].includes(extOf(rel)) && !buf.includes(0)) return textProblem(buf);
  if (isArchive(buf) || isOle(buf) || (kind === 'image' && !isImage(buf))) return 'cannot_check';
  return binaryHasKey(buf) ? 'secret_content' : null;
}

/** 中身。buf：上げるその bytes・file：同じ物の path（PDF だけ macOS の PDFKit が読む） */
export async function contentProblem(policy, rel, buf, { file, pdf = pdfPages } = {}) {
  const kind = kindOf(policy, rel);
  if (!kind) return 'kind_not_listed';
  if (kind === 'zip') return zipProblem(policy, buf);
  if (kind === 'tar') return tarProblem(policy, buf);
  if (kind !== 'pdf') return plainProblem(kind, rel, buf);
  if (!buf.subarray(0, 1024).includes('%PDF-')) return 'cannot_check';
  if (binaryHasKey(buf)) return 'secret_content';
  let r;
  try { r = await pdf(file, { ocr: 'off', maxPages: 500, timeoutMs: 60_000 }); if (file && !readFileSync(file).equals(buf)) return 'cannot_check'; } catch { return 'cannot_check'; } // 調べた物と上げる物が同じ（独立検品 L5）
  if (r.truncated) return 'cannot_check';
  return hasSecretText(r.pages.map((p) => p.text).join('\n')) ? 'secret_content' : null;
}
