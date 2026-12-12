/**
 * Google Drive の読み取りの handler（2026-12-12・Human 決定）。gdrive.list・gdrive.search・gdrive.read。AI を使わない普通の処理。Google の Drive API とだけ通信する。
 *
 * 守り（文ではなく、次で強制）：
 *   資格情報：drive.readonly だけ（client が広い scope の token を拒む）。書く資格情報は無い。client に書く関数は無い（GET だけ）
 *   範囲：config の gdrive.businesses.<b>（Dropbox の read_all と同じ判定の関数）。owner の依頼元は My Drive 全体・除外は誰にも返さない・
 *         機微は owner にだけ。owner でない依頼元（Grok など）には何も返さない＝Google に問い合わせる前に断る
 *   path：My Drive の root からの名前の並び。名前に「/」を含む項目は指せない（扱わない）。My Drive の外（共有アイテム・共有ドライブ）は返さない
 *   解決：各段で、隠す子（除外・機微）を先に除いてから名前を突き合わせる（在るか無いかを、エラーの違いで教えない）
 */
import { extractContent, kindOf, READ_MAX_BYTES } from '../dropbox/extract.mjs';
import { foldPath, hiddenFor, normPath, queryHiddenFor, readsAll, ScopeError, squash, visibleFor } from '../dropbox/scope.mjs';
import { FOLDER_MIME, GdriveError } from '../gdrive/client.mjs';
import { driveScopeOf, loadDriveScopes } from '../gdrive/scope.mjs';
import { PdfError } from '../doc/pdf.mjs';
import { XlsxError } from '../xlsx/workbook.mjs';
import { bounded, fitList } from './business-handlers.mjs';
import { fail } from './handler-error.mjs';

const SEARCH_MAX = 30;
const NA = () => new ScopeError('gdrive_path_not_allowed');
/** 想定外（runner の回路遮断に数える）：資格情報・権限・Google の障害だけ。範囲の外・見つからない・形の誤りは依頼の側の問題 */
const UNEXPECTED = new Set(['gdrive_auth', 'gdrive_forbidden', 'gdrive_unavailable', 'gdrive_scope_too_broad', 'gdrive_scope_missing']);
export async function guarded(fn) {
  try { return await fn(); } catch (e) {
    let code = String(e?.code ?? '');
    if (e instanceof XlsxError || e instanceof PdfError) code = code.replace(/^dropbox_/, 'gdrive_');
    if (e instanceof ScopeError || e instanceof GdriveError || e instanceof XlsxError || e instanceof PdfError || /^gdrive_|^dropbox_|^not_configured$/.test(code)) {
      const c = code === 'not_configured' ? 'gdrive_not_configured' : code.slice(0, 40);
      throw fail(c, { retryable: e.retryable === true, expected: !UNEXPECTED.has(c) });
    }
    throw e;
  }
}
export function driveOf(config) {
  const s = config?.services;
  if (typeof s?.gdrive !== 'function') throw fail('gdrive_not_configured', { expected: true });
  return s.gdrive();
}
export const scopeFor = (config, task) => driveScopeOf(loadDriveScopes(config.gdrive), task.business);
const childPath = (base, name) => `${base === '/' ? '' : base}/${name}`;
/** 指せる名前か（「/」を含む名前・空・見えない文字などは normPath が拒む） */
const addressable = (base, name) => typeof name === 'string' && !name.includes('/') && Boolean(normPath(childPath(base, name)));

/**
 * 依頼の path を Drive の項目に直す：{ id, path, tag, mimeType, … }。
 * owner でない依頼元・隠す場所は、Google に問い合わせる前に gdrive_path_not_allowed。各段で隠す子を先に除いてから突き合わせる（畳んだ形が先・無ければ空白を詰めた形。ただ 1 つの時だけ）
 */
export async function resolveDrive(client, scope, source, requested, signal) {
  if (requested === '/') {
    if (!readsAll(scope, source)) throw NA();
    return { id: 'root', path: '/', tag: 'folder', mimeType: FOLDER_MIME };
  }
  const p = normPath(requested);
  if (!p) throw new ScopeError('gdrive_path_invalid');
  if (!visibleFor(scope, source, p)) throw NA();
  let cur = { id: 'root', path: '/', tag: 'folder' };
  for (const seg of p.slice(1).split('/')) {
    if (cur.tag !== 'folder') throw new ScopeError('gdrive_not_found');
    const { items } = await client.children(cur.id, { signal });
    const kids = items.filter((x) => addressable(cur.path, x.name) && !hiddenFor(scope, source, childPath(cur.path, x.name)));
    let same = kids.filter((x) => foldPath(x.name) === foldPath(seg));
    if (!same.length) same = kids.filter((x) => squash(x.name) === squash(seg));
    if (same.length > 1) throw new ScopeError('gdrive_path_ambiguous'); // Drive は同じ名前を許す＝黙って片方を選ばない
    if (!same.length) throw new ScopeError('gdrive_not_found');
    const next = same[0];
    const np = childPath(cur.path, next.name);
    if (!visibleFor(scope, source, np)) throw NA();
    cur = { ...next, path: np };
  }
  return cur;
}

const gdriveList = ({ task, config, signal }) => guarded(async () => {
  const scope = scopeFor(config, task);
  if (!readsAll(scope, task.source)) throw NA(); // owner でない依頼元には何も返さない（Google に問い合わせない）
  const client = driveOf(config);
  const cur = await resolveDrive(client, scope, task.source, task.params.path ?? '/', signal); // path を省くと一番上（2026-12-12：依頼元が {} で呼べる）
  if (cur.tag !== 'folder') throw new ScopeError('gdrive_not_a_folder');
  const { items, truncated } = await client.children(cur.id, { signal });
  const shown = items.filter((x) => addressable(cur.path, x.name) && visibleFor(scope, task.source, childPath(cur.path, x.name)));
  const { kept, cut } = fitList(shown.slice(0, 200).map((x) => ({ tag: x.tag, name: x.name, ...(x.tag === 'file' && x.size !== undefined ? { size: x.size } : {}), ...(x.modified ? { modified: x.modified } : {}) })));
  return { result: { path: cur.path, count: shown.length, truncated: truncated || cut > 0 || shown.length > kept.length, entries: kept } };
});

/** 検索の結果の項目の path（My Drive の root から）。root に着かない（共有アイテム・共有ドライブ）・名前に「/」を含む・深すぎる時は null */
async function pathOf(client, hit, rootId, cache, signal) {
  const names = [hit.name];
  let pid = hit.parents[0];
  for (let depth = 0; depth < 40; depth += 1) {
    if (!pid) return null;
    if (pid === rootId) break;
    let m = cache.get(pid);
    if (!m) { try { m = await client.get(pid, { signal }); } catch (e) { if (e instanceof GdriveError && (e.code === 'gdrive_not_found' || e.code === 'gdrive_forbidden')) return null; throw e; } cache.set(pid, m); }
    names.unshift(m.name);
    pid = m.parents[0];
    if (depth === 39) return null;
  }
  if (names.some((n) => typeof n !== 'string' || n.includes('/'))) return null;
  return normPath(`/${names.join('/')}`);
}

const gdriveSearch = ({ task, config, signal }) => guarded(async () => {
  const scope = scopeFor(config, task);
  if (!readsAll(scope, task.source)) throw NA();
  if (queryHiddenFor(scope, task.source, task.params.query)) throw NA();
  const client = driveOf(config);
  const root = await client.get('root', { signal });
  const r = await client.search(task.params.query, { max: 100, signal });
  const cache = new Map();
  const hits = [];
  for (const h of r.items) {
    const p = await pathOf(client, h, root.id, cache, signal);
    if (p && visibleFor(scope, task.source, p)) hits.push({ tag: h.tag, name: h.name, path: p, ...(h.tag === 'file' && h.size !== undefined ? { size: h.size } : {}), ...(h.modified ? { modified: h.modified } : {}) });
    if (hits.length > SEARCH_MAX) break;
  }
  const { kept, cut } = fitList(hits.slice(0, SEARCH_MAX));
  const more = hits.length > SEARCH_MAX || cut > 0 || r.truncated;
  return { result: { count: Math.min(hits.length, SEARCH_MAX), files: kept, ...(more ? { truncated: true } : {}) } };
});

/** Google の文書の書き出し方（読むだけ）。表は xlsx にして表として読む。それ以外の Google の形式は扱わない */
const EXPORTS = Object.freeze({
  'application/vnd.google-apps.document': { mime: 'text/plain', ext: '.txt' },
  'application/vnd.google-apps.presentation': { mime: 'text/plain', ext: '.txt' },
  'application/vnd.google-apps.spreadsheet': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: '.xlsx' },
});

const gdriveRead = ({ task, config, signal }) => guarded(async () => {
  const scope = scopeFor(config, task);
  if (!readsAll(scope, task.source)) throw NA();
  const { path: requested, sheet = null, query = null, from_line: fromLine = 1 } = task.params;
  if (query && queryHiddenFor(scope, task.source, query)) throw NA();
  const client = driveOf(config);
  const cur = await resolveDrive(client, scope, task.source, requested, signal);
  if (cur.tag !== 'file') throw new ScopeError('gdrive_read_not_a_file');
  let bytes;
  let asName;
  const ex = EXPORTS[cur.mimeType];
  if (ex) {
    bytes = await client.exportAs(cur.id, ex.mime, { maxBytes: READ_MAX_BYTES, signal });
    asName = `${cur.name}${ex.ext}`;
  } else {
    if (String(cur.mimeType).startsWith('application/vnd.google-apps.') || !kindOf(cur.name)) throw new ScopeError('gdrive_read_type_not_supported');
    if (cur.size !== undefined && cur.size > READ_MAX_BYTES) throw new ScopeError('gdrive_read_too_large');
    bytes = await client.download(cur.id, { maxBytes: READ_MAX_BYTES, signal });
    asName = cur.name;
  }
  const content = await extractContent(bytes, asName, { sheet, query, fromLine, budget: 10_000, pdf: { timeoutMs: 30_000, signal } });
  return { result: { source: { path: cur.path, mime_type: cur.mimeType, ...(cur.modified ? { modified: cur.modified } : {}), size: bytes.length }, ...content } };
});

const readEntry = (run) => ({ resumable: true, group: 'gdrive', run: bounded(run) }); // group：Drive の障害で Task Hub 全体を PAUSE にしない
export const GDRIVE_HANDLERS = Object.freeze({
  'gdrive.list': readEntry(gdriveList),
  'gdrive.search': readEntry(gdriveSearch),
  'gdrive.read': readEntry(gdriveRead),
});
