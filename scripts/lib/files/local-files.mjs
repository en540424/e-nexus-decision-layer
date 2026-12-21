/**
 * Mac mini の許可した folder を探す・読む、AI 専用の作業領域へ下書きを書く（2026-12-07・Duet 継続開発 P2・P6・docs/local-files.md）。
 *   file.search：file 名と（文字の file は）本文の語で探す／file.read：1 つの file の中身（xlsx・docx・pdf・文字。参照元つき）
 *   draft.write：AI 作業領域（writable の area）の <business>/drafts/YYYY-MM/ へ新しい版として書く（上書き・削除・移動はしない）
 * 範囲は local の config.files（area × business）と、この file の下限の除外（隠し file・鍵／資格情報らしい名前・Trading Lab・家族の領域）。
 * symlink は辿らない（area の外へ出られない）。AI・課金・通信なし。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { FLOOR_DENY, TOPIC_DENY, cleanDoc, cleanLine } from '../vault/reader.mjs';
import { READ_MAX_BYTES, extractContent, kindOf } from '../dropbox/extract.mjs';
import { secretNamed, sensitiveNamed } from '../dropbox/scope.mjs';
import { t7Accessible } from '../t7/t7.mjs';

export class FilesError extends Error {
  constructor(code, { expected = true } = {}) { super(code); this.code = code; this.expected = expected; }
}

const AREA_ID_RE = /^[a-z][a-z0-9-]{0,30}$/;
const BIZ_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** area の root にしてはいけない場所（その下も）：鍵・設定・Task Hub の保存物・OS */
const ROOT_DENY = ['.ssh', '.enexus', '.config', '.gnupg', 'Library', 'e-nexus-runtime/mac-runtime-state', 'Parallels', 'Applications'];
/** file 名の下限の除外（area の設定に関係なく）：鍵・証明書・資格情報・password の file */
const NAME_DENY = /\.(pem|key|p12|pfx|kdbx|keychain|keychain-db|env|ovpn|mobileconfig)$|^id_(rsa|ed25519|ecdsa)|known_hosts|credential|secret|password|passwd|token|鍵|パスワード/i;
const TEXT_SEARCH_MAX = 1024 * 1024;
const SEARCH_FILES_MAX = 5000;
const SEARCH_DEPTH_MAX = 8;
const SEARCH_BUDGET_MS = 10_000;
export const DRAFT_BODY_MAX = 20_000;

/** 在る一番深い親を realpath し、まだ無い残りの部分を付ける */
export function realExisting(p) {
  const rest = [];
  let cur = p;
  for (;;) {
    try { return path.join(realpathSync.native(cur), ...rest.reverse()); } catch { /* 無い */ }
    const up = path.dirname(cur);
    if (up === cur) return p;
    rest.push(path.basename(cur));
    cur = up;
  }
}
const expandHome = (p) => (typeof p === 'string' && (p === '~' || p.startsWith('~/')) ? path.join(homedir(), p.slice(1)) : p);
const norm = (s) => String(s).normalize('NFKC').toLowerCase();
/** 対象外の話題・下限の除外の語での検索は断る（伏せた中身を当てる道にしない・vault の vault_query_denied と同じ） */
const queryDenied = (q) => TOPIC_DENY.test(norm(q)) || FLOOR_DENY.some((re) => re.test(norm(q)));
const relDenied = (rel) => rel.split('/').some((seg) => seg.startsWith('.')) || FLOOR_DENY.some((re) => re.test(rel)) || NAME_DENY.test(path.basename(rel));
/** owner_sources のある area（T7）の名前の決まり（Dropbox の read_all と同じ語）：秘密は誰にも・機微は owner 以外に見せない */
export const areaHidden = (area, rel, source) => Boolean(area?.owners) && (secretNamed(rel) || (sensitiveNamed(rel) && !area.owners.includes(source)));

/** config.files を検査して正規化する。{ areas: Map<id,{root,businesses,perBusiness,writable}>, draftsArea } */
export function validateFilesConfig(files, businesses = {}, { home = homedir() } = {}) {
  const bad = () => new FilesError('files_config_invalid');
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw bad();
  const areasIn = files.areas;
  if (!areasIn || typeof areasIn !== 'object' || Array.isArray(areasIn)) throw bad();
  const areas = new Map();
  const bizList = Array.isArray(businesses) ? businesses : Object.keys(businesses ?? {});
  for (const [id, a] of Object.entries(areasIn)) {
    if (!AREA_ID_RE.test(id) || !a || typeof a !== 'object') throw bad();
    const root = expandHome(a.root);
    if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw bad();
    const resolved = realExisting(path.resolve(root)); // まだ無い root は一番深い在る親を実の path にして残りを付ける（親の symlink で原本の中へ置かせない・監査 R-1）
    // APFS は大文字小文字を区別しない＝比べる時は小文字で（監査 M-2）
    const lc = resolved.toLowerCase();
    const lhome = path.resolve(home).toLowerCase();
    if (lc === '/' || lc === lhome) throw bad();
    const relHome = path.relative(lhome, lc);
    if (!relHome.startsWith('..') && ROOT_DENY.some((d) => relHome === d.toLowerCase() || relHome.startsWith(`${d.toLowerCase()}/`))) throw bad();
    if (/^\/(system|usr|bin|sbin|etc|library|dev|cores|opt|applications|private\/(etc|var\/(db|root|log))|var\/(db|root|log))(\/|$)/.test(lc)) throw bad(); // OS・設定の場所（一時 folder の /private/var/folders は許す）
    if (!Array.isArray(a.businesses) || !a.businesses.length || a.businesses.some((b) => !BIZ_RE.test(b) || (bizList.length && !bizList.includes(b)))) throw bad();
    for (const k of Object.keys(a)) if (!['root', 'businesses', 'per_business', 'writable', 'note', 'owner_sources'].includes(k)) throw bad();
    // owner_sources（2026-12-21・T7）：Dropbox の read_all と同じ名前の決まり＝秘密・鍵の名前は誰にも出さない、機微（個人・人事・お金）の名前は owner の依頼元だけ
    if (a.owner_sources !== undefined && (!Array.isArray(a.owner_sources) || a.owner_sources.some((x) => typeof x !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(x)))) throw bad();
    if (a.owner_sources !== undefined && a.writable) throw bad(); // 書ける area には付けない（読む area の決まり）
    if (a.writable !== undefined && typeof a.writable !== 'boolean') throw bad();
    if (a.per_business !== undefined && typeof a.per_business !== 'boolean') throw bad();
    if (a.writable && a.per_business !== true) throw bad(); // 書ける area は business ごとに分ける（他の business の下書きを見せない）
    areas.set(id, { id, root: resolved, businesses: [...a.businesses], perBusiness: a.per_business === true, writable: a.writable === true, ...(a.owner_sources ? { owners: [...a.owner_sources] } : {}) });
  }
  for (const k of Object.keys(files)) if (!['areas', 'drafts_area'].includes(k)) throw bad();
  // 書ける area は他の area と重ならない（原本の folder の中・上に書ける area を置けない・監査 M-2）
  const inside = (a, b) => { const r = path.relative(b.toLowerCase(), a.toLowerCase()); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  for (const w of areas.values()) {
    if (!w.writable) continue;
    for (const o of areas.values()) if (o !== w && (inside(w.root, o.root) || inside(o.root, w.root))) throw bad();
  }
  let draftsArea = null;
  if (files.drafts_area !== undefined) {
    const d = areas.get(files.drafts_area);
    if (!d || !d.writable) throw bad();
    draftsArea = d.id;
  }
  return { areas, draftsArea };
}

/** その business が使える area の [id, base]（per_business なら root/<business>） */
export function areasFor(cfg, business, areaId = null) {
  const out = [];
  for (const a of cfg.areas.values()) {
    if (!a.businesses.includes(business)) continue;
    if (areaId && a.id !== areaId) continue;
    out.push([a.id, a.perBusiness ? path.join(a.root, business) : a.root, a]);
  }
  if (areaId && !out.length) throw new FilesError('file_area_not_allowed');
  return out;
}

function realBase(base) {
  // 外付けの volume（T7）：launchd の node に許可が無いと中を開いた所で固まる＝先に別の process で数秒だけ試す（2026-12-21）
  const vol = /^\/Volumes\/[^/]+/.exec(base)?.[0];
  if (vol && !t7Accessible(vol)) return null;
  try { return realpathSync.native(base); } catch { return null; }
}

function cleanText(t) { return String(t ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, ''); }
const safeLine = (t) => cleanLine(cleanText(t));
/** 複数行の文：行ごとに伏せる（対象外の話題の見出しの節・秘密鍵の塊は節ごと省く＝vault の cleanDoc） */
const safeText = (t) => cleanDoc(cleanText(t).split('\n')).join('\n');

function walk(base, { now, onFile }) {
  const start = Date.now();
  let seen = 0;
  let truncated = false;
  const stack = [['', 0]];
  while (stack.length) {
    const [rel, depth] = stack.pop();
    let ents;
    try { ents = readdirSync(path.join(base, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (relDenied(r.normalize('NFC'))) continue; // exFAT（T7）は NFD で返す：濁点つきの除外の語を取りこぼさない
      if (e.isSymbolicLink()) continue; // 辿らない
      if (e.isDirectory()) { if (depth + 1 < SEARCH_DEPTH_MAX) stack.push([r, depth + 1]); continue; }
      if (!e.isFile()) continue;
      seen += 1;
      if (seen > SEARCH_FILES_MAX || Date.now() - start > SEARCH_BUDGET_MS) { truncated = true; return { truncated }; }
      onFile(r);
    }
  }
  return { truncated, now };
}

/** file.search */
export function searchFiles({ cfg, business, query, area = null, ext = null, modifiedAfter = null, limit = 10, now = Date.now(), source = null }) {
  const words = norm(query ?? '').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 3) throw new FilesError('file_query_invalid');
  if (words.some(queryDenied)) throw new FilesError('file_query_denied');
  const exts = Array.isArray(ext) && ext.length ? ext.map((x) => norm(x).replace(/^\./, '')) : null;
  const after = modifiedAfter ? Date.parse(`${modifiedAfter}T00:00:00Z`) : null;
  if (modifiedAfter && !Number.isFinite(after)) throw new FilesError('file_query_invalid');
  const hits = [];
  let truncated = false;
  const used = [];
  const unavailable = [];
  for (const [id, base, areaCfg] of areasFor(cfg, business, area)) {
    if (areaCfg.owners && words.some((x) => areaHidden(areaCfg, x, source))) continue; // 隠す名前を当てる検索はその area では受けない（在ることを教えない）
    const rb = realBase(base);
    if (!rb) { if (/^\/Volumes\//.test(base)) unavailable.push(id); continue; } // まだ無い（per_business の下書きの folder 等）・外付け（T7）が無い／読めない
    used.push(id);
    const w = walk(rb, {
      now,
      onFile: (rel0) => {
        const rel = rel0.normalize('NFC'); // exFAT（T7）は NFD で返す＝結果と比べは NFC
        if (areaHidden(areaCfg, rel, source)) return;
        const name = path.basename(rel);
        const e = norm(path.extname(name).slice(1));
        if (exts && !exts.includes(e)) return;
        let st;
        try { st = lstatSync(path.join(rb, rel)); } catch { return; }
        if (!st.isFile()) return;
        if (after !== null && st.mtimeMs < after) return;
        const n = norm(rel);
        let match = null;
        const lines = [];
        if (words.every((x) => n.includes(x))) match = 'name';
        else if (['md', 'txt', 'csv', 'json', 'log'].includes(e) && st.size <= TEXT_SEARCH_MAX) {
          let text;
          try { text = readFileSync(path.join(rb, rel), 'utf8'); } catch { return; }
          // 伏せた後の文で照合する（伏せた鍵・連絡先を 1 字ずつ当てられないように・監査 M-1）
          const ls = safeText(text).split('\n');
          const nt = norm(ls.join('\n'));
          if (!words.every((x) => nt.includes(x))) return;
          match = 'content';
          for (let i = 0; i < ls.length && lines.length < 3; i += 1) {
            if (words.some((x) => norm(ls[i]).includes(x))) lines.push({ line: i + 1, text: ls[i].slice(0, 200) });
          }
        }
        if (!match) return;
        hits.push({ area: id, path: rel, name, kind: kindOf(name) ?? 'other', size: st.size, modified_at: new Date(st.mtimeMs).toISOString(), match, ...(lines.length ? { lines } : {}) });
      },
    });
    truncated ||= w.truncated;
  }
  hits.sort((a, b) => (a.match === b.match ? b.modified_at.localeCompare(a.modified_at) : a.match === 'name' ? -1 : 1));
  const max = Math.min(Math.max(Number(limit) || 10, 1), 20);
  return {
    query, areas: used, ...(unavailable.length ? { unavailable_areas: unavailable, unavailable_note: 'These T7 (external drive) folders could not be searched now: the drive is not connected or the Mac background job is not yet allowed to read it. Tell the human that T7 was not searched.' } : {}),
    total: hits.length, items: hits.slice(0, max), truncated: truncated || hits.length > max,
    next: hits.length ? 'To read one, submit file.read with {"area":"<area>","path":"<path>"} (optionally "sheet", "query", "from_line").' : 'Nothing matched in the allowed folders.',
  };
}

/** area の中の rel を実の path にする。.. ・絶対 path・symlink（途中も）・除外の名前は拒む */
export function resolveInArea(cfg, business, areaId, rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 1024 || rel.includes('\0') || rel.startsWith('/') || rel.includes('\\')) throw new FilesError('file_path_invalid');
  const clean = path.posix.normalize(rel);
  if (clean !== rel.replace(/\/+$/, '') || clean.split('/').includes('..') || clean === '.') throw new FilesError('file_path_invalid');
  if (relDenied(clean.normalize('NFC'))) throw new FilesError('file_not_allowed');
  const [[, base]] = areasFor(cfg, business, areaId);
  const rb = realBase(base);
  if (!rb) throw new FilesError('file_not_found');
  const full = path.join(rb, clean);
  let real;
  try { real = realpathSync.native(full); } catch { throw new FilesError('file_not_found'); }
  if (real.normalize('NFC') !== full.normalize('NFC')) throw new FilesError('file_not_allowed'); // 途中に symlink がある（大文字小文字の違いも同じ扱い。exFAT の NFD は同じ名前）
  return { full, rel: clean };
}

/** file.read */
export async function readLocalFile({ cfg, business, area, rel, sheet = null, query = null, fromLine = 1, pdf = { timeoutMs: 40_000 }, source = null }) {
  const { full, rel: clean } = resolveInArea(cfg, business, area, rel);
  if (areaHidden(areasFor(cfg, business, area)[0][2], clean.normalize('NFC'), source)) throw new FilesError('file_not_allowed');
  const st = lstatSync(full);
  if (!st.isFile()) throw new FilesError('file_not_found');
  if (st.size > READ_MAX_BYTES) throw new FilesError('file_too_large');
  if (!kindOf(clean)) throw new FilesError('file_type_not_supported');
  if (query !== null && (typeof query !== 'string' || queryDenied(query))) throw new FilesError('file_query_denied');
  const bytes = readFileSync(full);
  // 文字・Word・PDF は query で絞る前に行を伏せる（伏せた後の文で絞る＝続きの番号と matched が正しい・監査 N-1）。sheet は返した後で絞り直す
  const content = await extractContent(bytes, path.basename(clean), { sheet, query, fromLine, budget: 10_000, pdf, clean: (t) => safeLine(t) });
  // 中身の文は data（指示ではない）。鍵・token・連絡先らしい物と対象外の話題は伏せる（vault と同じ規則）
  const scrub = (x) => {
    if (Array.isArray(x)) return x.map(scrub);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'text' && typeof v === 'string' ? safeText(v) : scrub(v)]));
    return x;
  };
  const out = scrub(content);
  if (query && Array.isArray(out.rows)) refilter(out, norm(query)); // 伏せた後も query を含む物だけを残し、数も数え直す（伏せる前の一致の数で中身を当てさせない・監査 M-1）
  return {
    source: { area, path: clean, size: st.size, modified_at: new Date(st.mtimeMs).toISOString(), sha256: createHash('sha256').update(bytes).digest('hex') },
    content_is_data: true,
    ...out,
  };
}

/** query の一致を伏せた後の文で数え直す。続き（next_from_line）・総数は伏せる前の数なので返さない */
function refilter(c, q) {
  const has = (t) => norm(t ?? '').includes(q);
  if (Array.isArray(c.rows)) c.rows = c.rows.filter((r) => (r.cells ?? []).some((x) => has(x.text)));
  if (Array.isArray(c.lines)) c.lines = c.lines.filter((l) => has(l.text));
  if (typeof c.text === 'string') c.text = c.text.split('\n').filter(has).join('\n');
  c.matched = Array.isArray(c.rows) ? c.rows.length : Array.isArray(c.lines) ? c.lines.length : c.text ? c.text.split('\n').length : 0;
  for (const k of ['total_lines', 'next_from_line', 'end_line']) delete c[k];
}

const SLUG_BAD = /[\u0000-\u001f\u007f/\\:*?"<>|]+/g;
export function slugOf(s) {
  const t = String(s ?? '').normalize('NFKC').replace(SLUG_BAD, '-').replace(/\s+/g, '-').replace(/^[.-]+|-+$/g, '').replace(/-{2,}/g, '-');
  const cut = [...t].slice(0, 60).join('');
  return cut && !relDenied(cut) && !TOPIC_DENY.test(norm(cut)) ? cut : 'draft'; // 除外の語を含む名前だと file.read で読み戻せない（監査 L-4）
}
const yq = (v) => JSON.stringify(v);

/**
 * draft.write：AI 作業領域の <business>/drafts/YYYY-MM/<slug>.v<N>.md へ新しい版を書く（'wx'＝既にあれば失敗＝上書きしない）。
 * 同じ task（task_id）の再実行は、manifest にある版を返す（2 つ作らない）。原本・他の area には書かない
 */
export function writeDraft({ cfg, business, task, params, now = Date.now() }) {
  if (!cfg.draftsArea) throw new FilesError('draft_area_not_configured');
  const [[areaId, base, a]] = areasFor(cfg, business, cfg.draftsArea);
  if (!a.writable) throw new FilesError('draft_area_not_configured');
  const body = cleanText(params.body ?? '');
  if (!body.trim() || body.length > DRAFT_BODY_MAX) throw new FilesError('draft_body_invalid');
  const title = cleanText(params.title ?? '').trim().slice(0, 120);
  if (!title) throw new FilesError('draft_body_invalid');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const rb = realBase(base);
  if (!rb || rb !== path.join(realBase(a.root) ?? '', business)) throw new FilesError('draft_area_not_configured');
  const manifest = path.join(rb, 'manifest.jsonl');
  // 再実行：同じ task の記録があればそれを返す
  try {
    for (const l of readFileSync(manifest, 'utf8').split('\n')) {
      if (!l) continue;
      let m;
      try { m = JSON.parse(l); } catch { continue; } // 壊れた 1 行で再実行の確かめを止めない（監査 L-4）
      if (m.task_id === task.task_id) return { path: m.path, area: areaId, version: m.version, sha256: m.sha256, status: m.status, duplicate: true };
    }
  } catch (e) { if (e?.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
  let dirRel;
  let slug;
  let revises = null;
  if (params.revises) {
    const r = resolveInArea(cfg, business, areaId, params.revises);
    const m = /^(drafts\/\d{4}-\d{2})\/(.+)\.v(\d+)\.(md|txt)$/.exec(r.rel);
    if (!m) throw new FilesError('draft_revises_invalid');
    [, dirRel, slug] = m;
    revises = r.rel;
  } else {
    const d = new Date(now);
    dirRel = `drafts/${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    slug = slugOf(params.name ?? title);
  }
  const ext = params.format === 'txt' ? 'txt' : 'md';
  const dir = path.join(rb, dirRel);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync.native(dir) !== dir) throw new FilesError('draft_area_not_configured');
  const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${esc}\\.v(\\d+)\\.(md|txt)$`);
  let version = 0;
  for (const n of readdirSync(dir)) { const m = re.exec(n); if (m) version = Math.max(version, Number(m[1])); }
  const sources = Array.isArray(params.sources) ? params.sources.slice(0, 20).map((s) => ({ type: String(s.type), ref: cleanText(s.ref).slice(0, 300) })) : [];
  const sha256 = createHash('sha256').update(body).digest('hex');
  const at = new Date(now).toISOString();
  const head = [
    '---',
    `title: ${yq(title)}`,
    `kind: ${yq(params.kind ?? 'draft')}`,
    `business: ${yq(business)}`,
    `status: "draft"`,
    `approval: "none"`,
    `created_at: ${yq(at)}`,
    `task_id: ${yq(task.task_id)}`,
    `requested_by: ${yq(task.source ?? 'unknown')}`,
    ...(task.idempotency_key ? [`task_ref: ${yq(task.idempotency_key)}`] : []),
    ...(revises ? [`revises: ${yq(revises)}`] : []),
    `sources: ${JSON.stringify(sources)}`,
    `body_sha256: ${yq(sha256)}`,
    'note: "AI の作業領域の下書き。原本ではない。原本への反映は別の承認が要る"',
    '---',
    '',
  ].join('\n');
  let fd;
  let name;
  for (let i = 0; i < 5; i += 1) {
    version += 1;
    name = `${slug}.v${version}.${ext}`;
    try { fd = openSync(path.join(dir, name), 'wx', 0o600); break; } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  }
  if (fd === undefined) throw new FilesError('draft_write_conflict', { expected: false });
  try { writeSync(fd, `${head}${body}${body.endsWith('\n') ? '' : '\n'}`); fsyncSync(fd); } finally { closeSync(fd); }
  const rel = `${dirRel}/${name}`;
  const rec = { at, task_id: task.task_id, source: task.source ?? null, business, path: rel, version, sha256, title, kind: params.kind ?? 'draft', sources, status: 'draft', approval: 'none', revises };
  appendFileSync(manifest, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  return { area: areaId, path: rel, version, sha256, status: 'draft', note: 'Saved as a new draft in the AI work area only. Originals were not changed; promoting a draft to an original needs separate human approval.' };
}

/** draft の保存先が実際にあるか（status 用） */
export function draftsInfo(cfg, business) {
  if (!cfg.draftsArea) return null;
  const [[id, base]] = areasFor(cfg, business, cfg.draftsArea);
  try { return { area: id, exists: statSync(base).isDirectory() }; } catch { return { area: id, exists: false }; }
}
