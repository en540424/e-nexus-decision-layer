/**
 * Google Drive の成果物の受け渡し（2026-12-12・Human 方針 2026-12-09「業務情報は広く読み取り、原本を保護し、コピーを加工して成果物を返す」）。
 *
 *   gdrive.work.copy      原本（Google Drive・Dropbox）を成果物の folder の「作業コピー」へ写す（原本は読むだけ）
 *   gdrive.artifact.save  新しい成果物を作る（本文か AI 作業領域の下書きから。PDF・Google ドキュメント・docx・md・txt・csv）
 *   gdrive.artifact.revise 改訂版＝新しい版（_v2・_v3…）を作る。前の版は残す（上書きしない）
 *   gdrive.artifact.link  成果物のリンク・版・出典を返す（読むだけ）
 *
 * 守り（文ではなく、次で強制）：
 *   Google 側：書くのは drive.file の資格情報だけ（app が作った物にしか触れない＝Human が置いた原本は、この資格情報では読めず変えられない）
 *   Mac 側：作るのは成果物の folder（<BUSINESS>_AI成果物/<年-月>・<BUSINESS>_AI成果物/作業コピー。ブランドごとに別の folder・2026-12-12 Human 決定）の中だけ。改訂・リンクは成果物の folder の中の、app が作った物だけ
 *   道：書く client に更新・削除・ゴミ箱・移動・共有・権限の関数が無い。公開リンクも共有も作らない（リンクは所有者本人が開くための webViewLink だけ）
 *   依頼元：owner_sources の依頼元だけ（Grok などは Google に問い合わせる前に断る）。business の gdrive.artifacts が true の時だけ
 *   記録：store の gdrive-artifacts.jsonl に、いつ・誰の依頼（source・task）・何から（出典）・どこへ（id・folder・版）を残す。本文は残さない
 */
import { appendFileSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveReal } from '../dropbox/resolve.mjs';
import { hiddenFor, loadScopes, normPath, readsAll, scopeOf as dropboxScopeOf, ScopeError, visibleFor } from '../dropbox/scope.mjs';
import { resolveInArea, validateFilesConfig } from '../files/local-files.mjs';
import { FOLDER_MIME, GdriveError } from '../gdrive/client.mjs';
import { bounded } from './business-handlers.mjs';
import { driveOf, guarded, resolveDrive, scopeFor } from './gdrive-handlers.mjs';
import { fail } from './handler-error.mjs';

/** 成果物の folder の名前：ブランド（business）ごと（E-STEP と E-NEXUS は別ブランド・2026-12-12 Human 決定）。例：e-step → E-STEP_AI成果物 */
export const ROOT_SUFFIX = '_AI成果物';
const NAME_OK = /^[^/\\\u0000-\u001f\u007f]{1,80}$/;
const DRAFT_TOTAL_MAX = 512 * 1024;
const COPY_MAX_BYTES = 16 * 1024 * 1024;
const NA = () => new ScopeError('gdrive_path_not_allowed');
const NOT_ART = () => new ScopeError('gdrive_artifact_not_found');

/** 成果物の形式：拡張子・media type・Google ドキュメントを経るか（PDF・docx は Google ドキュメントから書き出す＝編集用の Google ドキュメントも残す） */
const FORMATS = Object.freeze({
  pdf: { ext: '.pdf', via: 'application/pdf' },
  docx: { ext: '.docx', via: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  gdoc: { ext: '', gdoc: true },
  md: { ext: '.md', media: 'text/markdown; charset=UTF-8' },
  txt: { ext: '.txt', media: 'text/plain; charset=UTF-8' },
  csv: { ext: '.csv', media: 'text/csv; charset=UTF-8' },
});
/** 作業コピー：Google の文書は Office の形式に書き出して写す */
const NATIVE_EXPORT = Object.freeze({
  'application/vnd.google-apps.document': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: '.docx' },
  'application/vnd.google-apps.spreadsheet': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: '.xlsx' },
  'application/vnd.google-apps.presentation': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: '.pptx' },
});

function writerOf(config) {
  const s = config?.services;
  if (typeof s?.gdriveWriter !== 'function') { const e = new Error('not_configured'); e.code = 'gdrive_write_not_configured'; throw e; }
  try { return s.gdriveWriter(); } catch (e) { if (e?.code === 'not_configured') { const x = new Error('gdrive_write_not_configured'); x.code = 'gdrive_write_not_configured'; throw x; } throw e; }
}
/** owner の依頼元で、成果物の保存が有効な business か。scope を返す */
function writableScope(config, task) {
  const scope = scopeFor(config, task);
  if (!readsAll(scope, task.source)) throw NA(); // Grok など：Google に問い合わせる前に断る
  if (scope.artifacts !== true) throw new ScopeError('gdrive_artifacts_not_enabled');
  return scope;
}
const label = (business) => business.toUpperCase();
export const rootNameFor = (business) => `${label(business)}${ROOT_SUFFIX}`;
const monthOf = (now, offsetMin = 540) => new Date(now + offsetMin * 60_000).toISOString().slice(0, 7);
const dayOf = (now, offsetMin = 540) => new Date(now + offsetMin * 60_000).toISOString().slice(0, 10).replace(/-/g, '');
const iso = (ms) => new Date(ms).toISOString();

/** app が作った folder を探し、無ければ作る（印：appProperties enexus_area） */
async function ensureFolder(writer, parentId, name, role, signal) {
  const found = (await writer.findByApp('enexus_area', role, { signal })).filter((x) => x.mimeType === FOLDER_MIME && !x.trashed && (parentId === 'root' || x.parents.includes(parentId)));
  if (found.length) return found[0]; // 作った順（古い物が先）＝同じ印の folder が 2 つできても、いつも同じ方を使う
  return writer.createFolder(name, parentId, { appProperties: { enexus_area: role }, signal });
}
/**
 * 共有の検査（Fable 監査 2026-12-12）：drive.file は、app が作った物への共有・権限の付与を Google 側では止めない。Human が成果物の folder を共有すると、
 * 中に作る物（作業コピー＝原本の写しを含む）が共有を継承する＝作る前に、root から葉までのどれかが共有されていたら断る（止めるのは Mac 側）
 */
const assertNotShared = (folders) => { if (folders.some((f) => f.shared === true)) throw new ScopeError('gdrive_artifact_area_shared'); };
/**
 * 成果物の folder：<BUSINESS>_AI成果物/<年-月> か <BUSINESS>_AI成果物/作業コピー。{ id, path }
 * root の印は business ごと（enexus_area＝root:<business>）＝別のブランドの root を使い回さない
 */
export async function artifactFolder(writer, { business, kind, now, rootName = rootNameFor(business), offsetMin, signal }) {
  if (typeof rootName !== 'string' || !NAME_OK.test(rootName)) throw new ScopeError('gdrive_config_invalid');
  const root = await ensureFolder(writer, 'root', rootName, `root:${business}`, signal);
  const leafName = kind === 'work' ? '作業コピー' : monthOf(now, offsetMin);
  const leaf = await ensureFolder(writer, root.id, leafName, kind === 'work' ? `work:${business}` : `month:${business}:${leafName}`, signal);
  assertNotShared([root, leaf]);
  return { id: leaf.id, path: `${rootName}/${leafName}` };
}
/** その id が成果物の folder（app が作った root の下）の中か。app が作った物でなければ Google が見せない（gdrive_not_found）＝成果物でない */
async function inArea(writer, id, business, signal) {
  let file;
  try { file = await writer.get(id, { signal }); } catch (e) { if (e instanceof GdriveError && /not_found|id_invalid|forbidden/.test(e.code)) throw NOT_ART(); throw e; }
  if (file.trashed) throw NOT_ART();
  let cur = file;
  const names = [];
  let shared = false;
  for (let depth = 0; depth < 8; depth += 1) {
    const pid = cur.parents[0];
    if (!pid) throw NOT_ART();
    let p;
    try { p = await writer.get(pid, { signal }); } catch (e) { if (e instanceof GdriveError && /not_found|forbidden/.test(e.code)) throw NOT_ART(); throw e; }
    names.unshift(p.name);
    if (p.shared === true) shared = true;
    const area = p.appProperties.enexus_area;
    if (typeof area === 'string' && (area === 'root' || area.startsWith('root:'))) {
      // その business の root の下か（他のブランドの成果物は扱わない・古い形の root も扱わない）
      if (area !== `root:${business}` || names.length < 2) throw NOT_ART();
      return { file, folderPath: names.join('/'), areaShared: shared };
    }
    cur = p;
  }
  throw NOT_ART();
}
/**
 * 成果物の指定（2026-12-12・Claude Chat の MCP 経由の確認の後）：artifact_id か path のどちらか 1 つ。
 * Duet は gdrive.search・list が返す path しか知らないことが多い（search は id を返さない）ので path も受ける。守りは id と同じかそれ以上：
 *   1. path は自分のブランドの成果物の folder（/<BRAND>_AI成果物/…）の下だけ。外（原本・他のブランド）は名前を引かずに断る
 *   2. 名前から id へは読みの資格情報と gdrive.read と同じ resolveDrive（除外・機微・owner の判定・同じ名前が 2 つなら断る）
 *   3. 最後に id と同じ inArea（保存の資格情報＝この道具が作った物だけ・root の印が root:<business>）。同じ名前の偽の folder はここで落ちる
 */
async function artifactTarget(config, task, writer, signal) {
  const { artifact_id: id, path: requested } = task.params;
  if ((id === undefined) === (requested === undefined)) throw fail('params_artifact_id_or_path', { expected: true });
  if (id !== undefined) return inArea(writer, id, task.business, signal);
  const p = normPath(requested);
  if (!p || !p.startsWith(`/${rootNameFor(task.business)}/`)) throw NOT_ART();
  let cur;
  try { cur = await resolveDrive(driveOf(config), scopeFor(config, task), task.source, p, signal); } catch (e) { if (e?.code === 'gdrive_not_found') throw NOT_ART(); throw e; }
  if (cur.tag !== 'file') throw NOT_ART();
  return inArea(writer, cur.id, task.business, signal);
}
function ledger(store, entry) {
  if (!store?.dir) return;
  appendFileSync(path.join(store.dir, 'gdrive-artifacts.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}
const srcText = (s) => (s && typeof s === 'object' && s.provider && s.path ? `${s.provider}:${String(s.path).slice(0, 300)}` : null);
const describe = ({ title, from, task, version, now }) => [`E-NEXUS AI 成果物（${title}）`, `版：v${version}`, `出典：${from ?? '（なし）'}`, `依頼元：${task.source}`, `task：${task.task_id}`, `作成：${iso(now)}`, '原本ではありません（AI が作った写し・成果物）'].join('\n');

/**
 * 外の画像の参照（Fable 監査 2026-12-12）：Google の取り込みが画像を取りに行けば、本文に埋めた URL で中身を外へ出せる（読んだ文書の中の指示に Duet が誘導された時など）。
 * 外の URL の画像・img・src は断る（文の中のふつうのリンクは残る）
 */
const REMOTE_IMAGE = /!\[[^\]]*\]\(\s*<?\s*(?:[a-z][a-z0-9+.-]*:)?\/\/|<\s*img\b|\bsrc\s*=\s*["']?\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i;
function checked(text) {
  if (REMOTE_IMAGE.test(text)) throw new ScopeError('gdrive_artifact_remote_image');
  return text;
}
/** draft.write の下書きの先頭の管理情報（--- で囲んだ YAML：task_id・requested_by・sources・note など）を取り除く＝成果物に内部の情報を載せない（L1 実装後・高） */
export const stripFrontMatter = (t) => String(t).replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n(?:\r?\n)?/, '');
/** 本文：params.body か AI 作業領域の下書き（drafts：draft.write が書いた物。area の中の相対 path） */
function textOf(config, task, params) {
  if (typeof params.body === 'string' && params.drafts === undefined) return checked(params.body);
  if (!Array.isArray(params.drafts) || !params.drafts.length || params.body !== undefined) throw new ScopeError('gdrive_artifact_content_invalid');
  if (!config.files) throw new ScopeError('gdrive_drafts_not_configured');
  const cfg = validateFilesConfig(config.files, config.businesses);
  const area = cfg.draftsArea; // AI 作業領域だけ（無ければ断る＝原本の folder の area を読まない・L1 実装後）
  if (!area) throw new ScopeError('gdrive_drafts_not_configured');
  let total = 0;
  const parts = [];
  for (const rel of params.drafts) {
    if (!/\.(md|txt|csv)$/i.test(rel)) throw new ScopeError('gdrive_draft_type_invalid'); // HTML は受けない（取り込みで外の物を読む形を作らない）
    let full;
    try { ({ full } = resolveInArea(cfg, task.business, area, rel)); } catch (e) { throw new ScopeError(String(e?.code ?? 'file_not_found').startsWith('file_not_found') ? 'gdrive_draft_not_found' : 'gdrive_draft_not_allowed'); }
    const st = lstatSync(full);
    if (!st.isFile()) throw new ScopeError('gdrive_draft_not_found');
    total += st.size;
    if (total > DRAFT_TOTAL_MAX) throw new ScopeError('gdrive_draft_too_large');
    parts.push(stripFrontMatter(readFileSync(full, 'utf8')));
  }
  return checked(parts.join('\n\n'));
}

/** 1 つの版を作る（PDF・docx は編集用の Google ドキュメントを経る）。同じ task で作った物が在れば作らずに返す（冪等） */
async function createVersion(writer, { task, folder, title, version, format, text, series, from, now, signal }) {
  const f = FORMATS[format];
  if (!f) throw new ScopeError('gdrive_format_invalid');
  const existing = await writer.findByApp('enexus_task', task.task_id, { signal });
  const done = existing.find((x) => x.appProperties.enexus_kind === 'artifact');
  const doneEdit = existing.find((x) => x.appProperties.enexus_kind === 'editable');
  if (done) return { artifact: done, editable: doneEdit ?? null, existed: true };
  const base = `${title}_v${version}`;
  const props = (kind) => ({ enexus_kind: kind, enexus_task: task.task_id, enexus_series: series, enexus_version: String(version), enexus_format: format });
  const description = describe({ title, from, task, version, now });
  const bytes = Buffer.from(text, 'utf8');
  if (f.media) return { artifact: await writer.upload({ name: `${base}${f.ext}`, parentId: folder.id, bytes, mediaType: f.media, appProperties: props('artifact'), description }, { signal }), editable: null };
  if (f.gdoc) return { artifact: await writer.upload({ name: base, parentId: folder.id, bytes, mediaType: 'text/markdown', asGoogleDoc: true, appProperties: props('artifact'), description }, { signal }), editable: null };
  const editable = doneEdit ?? await writer.upload({ name: `${base}（編集用）`, parentId: folder.id, bytes, mediaType: 'text/markdown', asGoogleDoc: true, appProperties: props('editable'), description }, { signal });
  const out = await writer.exportAs(editable.id, f.via, { signal });
  if (format === 'pdf' && out.subarray(0, 5).toString('latin1') !== '%PDF-') throw new GdriveError('gdrive_export_invalid');
  const artifact = await writer.upload({ name: `${base}${f.ext}`, parentId: folder.id, bytes: out, mediaType: f.via, appProperties: props('artifact'), description }, { signal });
  return { artifact, editable };
}
const pub = (x, version, format) => (x ? { id: x.id, name: x.name, link: x.link, shared: x.shared === true, ...(version ? { version } : {}), ...(format ? { format } : {}) } : undefined);

/** 新しい成果物（v1）。冪等の試験からも呼ぶ */
export async function saveArtifact({ writer, task, business, rootName, now, body, offsetMin = 540, store = null, signal }) {
  const p = task.params;
  if (!NAME_OK.test(p.title) || p.title.trim() !== p.title) throw new ScopeError('gdrive_title_invalid');
  const folder = await artifactFolder(writer, { business, kind: 'month', now, rootName, offsetMin, signal });
  const from = srcText(p.source);
  const r = await createVersion(writer, { task, folder, title: p.title, version: 1, format: p.format, text: body, series: task.task_id, from, now, signal });
  if (!r.existed) ledger(store, { at: iso(now), intent: task.intent, task_id: task.task_id, source: task.source, business, artifact_id: r.artifact.id, name: r.artifact.name, version: 1, format: p.format, folder: folder.path, from, shared: r.artifact.shared === true, ...(r.editable ? { editable_id: r.editable.id } : {}) });
  return { artifact: pub(r.artifact, 1, p.format), ...(r.editable ? { editable: pub(r.editable) } : {}), folder: folder.path };
}

const artifactSave = ({ task, config, store, now, signal }) => guarded(async () => {
  writableScope(config, task);
  const writer = writerOf(config);
  const body = textOf(config, task, task.params);
  return { result: await saveArtifact({ writer, task, business: task.business, now: typeof now === 'function' ? now() : now ?? Date.now(), body, offsetMin: config.utc_offset_minutes ?? 540, store, signal }) };
});

const artifactRevise = ({ task, config, store, now, signal }) => guarded(async () => {
  writableScope(config, task);
  const writer = writerOf(config);
  const t = typeof now === 'function' ? now() : now ?? Date.now();
  const { file, folderPath, areaShared } = await artifactTarget(config, task, writer, signal);
  if (areaShared) throw new ScopeError('gdrive_artifact_area_shared');
  const props = file.appProperties;
  if (props.enexus_kind !== 'artifact' || !props.enexus_series) throw NOT_ART();
  const format = task.params.format ?? props.enexus_format;
  const body = textOf(config, task, task.params);
  const all = await writer.findByApp('enexus_series', props.enexus_series, { signal });
  const series = all.filter((x) => x.appProperties.enexus_kind === 'artifact');
  const mine = all.find((x) => x.appProperties.enexus_task === task.task_id); // 同じ task の再実行（編集用だけが残っていても、その版を使う＝冪等）
  const version = mine ? Number(mine.appProperties.enexus_version) : Math.max(...series.map((x) => Number(x.appProperties.enexus_version) || 0), Number(props.enexus_version) || 1) + 1;
  const title = file.name.replace(/（編集用）$/, '').replace(/(\.[A-Za-z0-9]{1,5})$/, '').replace(/_v\d+$/, '');
  if (!NAME_OK.test(title)) throw new ScopeError('gdrive_title_invalid');
  const folder = { id: file.parents[0], path: folderPath };
  const from = `gdrive-artifact:${file.id}（v${props.enexus_version}）`;
  const r = await createVersion(writer, { task, folder, title, version, format, text: body, series: props.enexus_series, from, now: t, signal });
  if (!r.existed) ledger(store, { at: iso(t), intent: task.intent, task_id: task.task_id, source: task.source, business: task.business, artifact_id: r.artifact.id, name: r.artifact.name, version, format, folder: folder.path, from, previous_id: file.id, ...(r.editable ? { editable_id: r.editable.id } : {}) });
  return { result: { artifact: pub(r.artifact, version, format), ...(r.editable ? { editable: pub(r.editable) } : {}), previous: pub(file, Number(props.enexus_version) || null), folder: folder.path } };
});

const artifactLink = ({ task, config, signal }) => guarded(async () => {
  writableScope(config, task);
  const writer = writerOf(config);
  const { file, folderPath } = await artifactTarget(config, task, writer, signal);
  if (!['artifact', 'editable', 'work_copy'].includes(file.appProperties.enexus_kind)) throw NOT_ART();
  const from = /出典：(.*)/.exec(file.description ?? '')?.[1] ?? null;
  return { result: { id: file.id, name: file.name, link: file.link, kind: file.appProperties.enexus_kind, version: Number(file.appProperties.enexus_version) || null, created: file.created ?? null, folder: folderPath, from, shared: file.shared } };
});

/** 原本を読む（Google Drive は読みの資格情報・Dropbox は読みの資格情報。どちらも読むだけ）→ { bytes, name, mediaType, path, modified } */
const MEDIA = Object.freeze({ pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', heic: 'image/heic', zip: 'application/zip' });
/** 名前の拡張子から media type（分からなければ octet-stream。Drive の表示が変わるだけで中身は同じ） */
const mediaTypeOf = (name) => MEDIA[/\.([a-z0-9]{1,5})$/i.exec(String(name))?.[1]?.toLowerCase()] ?? 'application/octet-stream';
/** 機微か（owner には見えるが、owner でない依頼元には隠す物）。除外は owner にも見えないので、ここに来る前に断られている */
const sensitiveFor = (scope, p) => hiddenFor(scope, '\u0000not-an-owner', p);
/**
 * 機微の原本の作業コピー（Fable 監査 2026-12-12）：写しは成果物の folder に入り、機微の印（sensitive_roots の場所）を失う。Dropbox から Google へ移ることにもなる。
 * 既定では断る。Human が gdrive.businesses.<b>.copy_sensitive を true にした時だけ写す
 */
function assertCopyAllowed(gscope, sensitive) {
  if (sensitive && gscope.copy_sensitive !== true) throw new ScopeError('gdrive_copy_sensitive_not_allowed');
}
async function readOriginal(config, task, signal, gscope) {
  const { from = 'gdrive', path: requested } = task.params; // from を省くと Google Drive（2026-12-12）
  if (from === 'gdrive') {
    const scope = scopeFor(config, task);
    if (!readsAll(scope, task.source)) throw NA();
    const reader = driveOf(config);
    const cur = await resolveDrive(reader, scope, task.source, requested, signal);
    if (cur.tag !== 'file') throw new ScopeError('gdrive_read_not_a_file');
    assertCopyAllowed(gscope, sensitiveFor(scope, cur.path));
    const ex = NATIVE_EXPORT[cur.mimeType];
    if (ex) return { bytes: await reader.exportAs(cur.id, ex.mime, { maxBytes: COPY_MAX_BYTES, signal }), name: `${cur.name}${ex.ext}`, mediaType: ex.mime, path: cur.path, modified: cur.modified ?? null };
    if (String(cur.mimeType).startsWith('application/vnd.google-apps.')) throw new ScopeError('gdrive_copy_type_not_supported');
    return { bytes: await reader.download(cur.id, { maxBytes: COPY_MAX_BYTES, signal }), name: cur.name, mediaType: cur.mimeType || 'application/octet-stream', path: cur.path, modified: cur.modified ?? null };
  }
  if (from === 'dropbox') {
    const scope = dropboxScopeOf(loadScopes(config.dropbox), task.business);
    if (!readsAll(scope, task.source)) throw new ScopeError('dropbox_path_not_allowed');
    let client;
    try { client = config.services.dropbox('read'); } catch (e) { if (e?.code === 'not_configured') throw new ScopeError('dropbox_not_configured'); throw e; }
    const p = await resolveReal(client, scope, requested, 'browse', { signal, source: task.source });
    if (!visibleFor(scope, task.source, p)) throw new ScopeError('dropbox_path_not_allowed');
    assertCopyAllowed(gscope, sensitiveFor(scope, p));
    const meta = await client.metadata(p, { signal });
    if (meta.tag !== 'file') throw new ScopeError('dropbox_read_not_a_file');
    if (meta.size > COPY_MAX_BYTES) throw new ScopeError('dropbox_read_too_large');
    const { bytes, meta: got } = await client.download(p, { signal, maxBytes: COPY_MAX_BYTES });
    return { bytes, name: got.name, mediaType: mediaTypeOf(got.name), path: got.path, modified: got.server_modified ?? null };
  }
  throw new ScopeError('gdrive_copy_from_invalid');
}

const workCopy = ({ task, config, store, now, signal }) => guarded(async () => {
  const gscope = writableScope(config, task);
  const writer = writerOf(config);
  const t = typeof now === 'function' ? now() : now ?? Date.now();
  const existing = (await writer.findByApp('enexus_task', task.task_id, { signal })).find((x) => x.appProperties.enexus_kind === 'work_copy');
  const folder = await artifactFolder(writer, { business: task.business, kind: 'work', now: t, offsetMin: config.utc_offset_minutes ?? 540, signal });
  const o = await readOriginal(config, task, signal, gscope); // 原本は読むだけ（読む資格情報）
  const provider = task.params.from ?? 'gdrive';
  const from = `${provider}:${o.path}`;
  const name = `${dayOf(t, config.utc_offset_minutes ?? 540)}_${o.name}`.slice(0, 120);
  const copy = existing ?? await writer.upload({ name, parentId: folder.id, bytes: o.bytes, mediaType: o.mediaType, appProperties: { enexus_kind: 'work_copy', enexus_task: task.task_id }, description: describe({ title: `作業コピー：${o.name}`, from, task, version: 1, now: t }) }, { signal });
  if (!existing) ledger(store, { at: iso(t), intent: task.intent, task_id: task.task_id, source: task.source, business: task.business, artifact_id: copy.id, name: copy.name, folder: folder.path, from, source_modified: o.modified, size: o.bytes.length });
  return { result: { copy: pub(copy), source: { provider, path: o.path, modified: o.modified }, folder: folder.path, next: 'This is a copy in the AI area (the original is unchanged). Read the original with gdrive.read or dropbox.read, then submit gdrive.artifact.save with the edited text (body, or drafts written by draft.write) and format pdf/docx/gdoc/md; reply with the returned link.' } };
});

const writeEntry = (run) => ({ resumable: true, group: 'gdrive', run: bounded(run, { writes: true }) });
export const GDRIVE_ARTIFACT_HANDLERS = Object.freeze({
  'gdrive.work.copy': writeEntry(workCopy),
  'gdrive.artifact.save': writeEntry(artifactSave),
  'gdrive.artifact.revise': writeEntry(artifactRevise),
  'gdrive.artifact.link': { resumable: true, group: 'gdrive', run: bounded(artifactLink) },
});
