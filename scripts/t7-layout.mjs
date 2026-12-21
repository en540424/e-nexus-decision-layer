#!/usr/bin/env node
/**
 * T7 の並び（ブランド → 物の種類）を作り、地図を書く（2026-12-21・Human 決定・policies/storage/t7-layout.json・docs/t7-map.md）。依存ゼロ。
 *
 *   node scripts/t7-layout.mjs inspect [--volume /Volumes/T7] [--json]   読むだけ：mount・空き・直下の物の区分（名前は layout の物だけ出す）・足りないフォルダ
 *   node scripts/t7-layout.mjs apply   [--volume …]                      無いフォルダを mkdir だけで作る（上書き・移動・削除なし）。前後で「layout の外の直下の物」が変わらないことを確かめる
 *   node scripts/t7-layout.mjs map     [--volume …] [--docs-only]       地図（00_はじめに読む/地図.md）と使い方の file を T7 へ、docs/t7-map.md を repo へ書く
 *
 * 守ること：layout に無い直下の物（AI-Media-Backup・旧 PC の退避データ・Samsung の file・OS の物）は読む以外しない。名前も画面に出さない（数だけ）。
 * T7 へ書く file は「この道具が書いた印」（1 行目の <!-- enexus-t7-guide -->）がある物だけを書き直す。印の無い同じ名前の file は上書きしない。
 * exit：0＝ok／1＝NG／2＝引数
 */
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GIB, T7Error, findChild, freeBytes, loadT7Layout, nfc, resolveDir, t7Mounted } from './lib/t7/t7.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const GUIDE_MARK = '<!-- enexus-t7-guide -->';
/** T7 の 00_はじめに読む へ写す使い方（repo の docs が正本） */
export const GUIDE_FILES = Object.freeze([
  ['受付のつかい方.md', 'docs/t7-inbox-guide.md'],
  ['控えのつかい方.md', 'docs/t7-mirror-guide.md'],
]);

/** 直下の物の区分（名前は返さない＝旧 PC の退避データの名前を出さない） */
export function inspect(root, layout = loadT7Layout(), { mounted = t7Mounted } = {}) {
  if (!mounted(root)) return { mounted: false };
  const tops = readdirSync(root);
  const mine = new Set([...layout.dirs.filter((d) => !d.path.includes('/')).map((d) => d.path), layout.program_dir]);
  const untouched = new Set([...layout.untouched_top_level, ...layout.os_managed_top_level].map(nfc));
  let ours = 0; let kept = 0; let appledouble = 0; let other = 0;
  for (const n of tops) {
    if (n.startsWith('._')) { appledouble += 1; continue; }
    if (mine.has(nfc(n))) ours += 1; else if (untouched.has(nfc(n))) kept += 1; else other += 1;
  }
  const missing = [];
  for (const d of layout.dirs) {
    try { resolveDir(root, d.path.split('/')); } catch (e) { if (e instanceof T7Error && (e.code === 't7_dir_missing' || e.code === 't7_parent_missing')) missing.push(d.path); else throw e; }
  }
  const free = freeBytes(root);
  return { mounted: true, free_gib: free == null ? null : Math.round((free / GIB) * 10) / 10, top: { layout: ours, kept_as_is: kept, other, appledouble }, missing };
}

/** 直下の「layout の物と AppleDouble 以外」の名前と種類の並び（前後の比較だけに使う・出さない） */
function outsideFingerprint(root, layout) {
  const mine = new Set([...layout.dirs.filter((d) => !d.path.includes('/')).map((d) => d.path), layout.program_dir]);
  const os = new Set(layout.os_managed_top_level.map(nfc)); // OS がいつでも作る・変える物は比べない
  return readdirSync(root).filter((n) => !n.startsWith('._') && !mine.has(nfc(n)) && !os.has(nfc(n)))
    .map((n) => { let k = '?'; try { const st = lstatSync(path.join(root, n)); k = st.isDirectory() ? 'd' : st.isFile() ? `f${st.size}` : 'o'; } catch { /* 消えた */ } return `${nfc(n)}\t${k}`; })
    .sort().join('\n');
}

export function apply(root, layout = loadT7Layout(), { mounted = t7Mounted } = {}) {
  if (!mounted(root)) throw new T7Error('t7_missing');
  const before = outsideFingerprint(root, layout);
  const made = [];
  for (const d of layout.dirs) {
    const segs = d.path.split('/');
    let existed = true;
    try { resolveDir(root, segs); } catch (e) { if (e instanceof T7Error && (e.code === 't7_dir_missing' || e.code === 't7_parent_missing')) existed = false; else throw e; }
    if (!existed) { resolveDir(root, segs, { create: true }); made.push(d.path); }
  }
  const after = outsideFingerprint(root, layout);
  if (before !== after) throw new T7Error('outside_changed');
  return { made };
}

export function mapMarkdown(layout, { volume = layout.volume } = {}) {
  const lines = [
    GUIDE_MARK,
    '# T7 の地図（どこに何を置くか）',
    '',
    `自動で作った一覧です（元：decision-layer の policies/storage/t7-layout.json・${layout.updated}）。T7 は Mac mini に挿しっぱなしの作業場所（${volume}）。`,
    '控えは夜中に外付けハードディスクへ写ります（ハードディスクをつないだ後）。',
    '',
    '| フォルダ | 置く物 |',
    '|---|---|',
    ...layout.dirs.map((d) => `| ${d.path.split('/').length > 1 ? '　└ ' : ''}${d.path} | ${d.what} |`),
    '',
    '## 前からある物（動かさない・消さない）',
    '',
    '- AI-Media-Backup：AI 素材の控え（Google ドライブの AI-Media-Assets と同じ並び・2026-12-04 から）',
    '- Magician Launcher.app など Samsung の file：中に古い PC から退避したデータがある。Finder でダブルクリックしない',
    '',
    '## 名前の決まり',
    '',
    '- 最初にブランド（E-STEP／E-NEXUS／両方で使う AI 基盤）、その下を物の種類',
    '- 並びが大事な所は頭に番号（例：01_開発）。月ごとのフォルダは YYYY-MM（例：2026-12）',
    '- 同じ名前の物は上書きしない（受付では「受付できなかった」に回る）',
    `- プログラムだけが使う場所は ${layout.program_dir}（隠しフォルダ・開かなくてよい）`,
    '',
    '## 探し方',
    '',
    '- Duet に「T7 の〇〇を探して」「Mac mini の〇〇を探して」と頼む（Mac mini が T7 と Dropbox を一緒に探す）',
    '- Finder なら Mac mini の「T7」を開く',
    '',
  ];
  return lines.join('\n');
}

function writeGuide(file, body) {
  if (existsSync(file)) {
    const head = readFileSync(file, 'utf8').split('\n', 1)[0];
    if (head !== GUIDE_MARK) throw new T7Error('guide_not_ours');
    if (readFileSync(file, 'utf8') === body) return false;
  }
  writeFileSync(file, body);
  return true;
}

export function writeMap(root, layout = loadT7Layout(), { docsOnly = false, repo = REPO, mounted = t7Mounted } = {}) {
  const map = mapMarkdown(layout);
  const wrote = [];
  writeFileSync(path.join(repo, 'docs', 't7-map.md'), map.replace(`${GUIDE_MARK}\n`, ''));
  wrote.push('docs/t7-map.md');
  if (docsOnly) return { wrote };
  if (!mounted(root)) throw new T7Error('t7_missing');
  const guide = resolveDir(root, [layout.guide_dir]);
  if (writeGuide(path.join(guide, '地図.md'), map)) wrote.push(`${layout.guide_dir}/地図.md`);
  for (const [name, src] of GUIDE_FILES) {
    const p = path.join(repo, src);
    if (!existsSync(p)) continue;
    const c = findChild(guide, name);
    if (c.ambiguous) throw new T7Error('t7_name_ambiguous');
    if (writeGuide(c.full ?? path.join(guide, name), `${GUIDE_MARK}\n${readFileSync(p, 'utf8')}`)) wrote.push(`${layout.guide_dir}/${name}`);
  }
  return { wrote };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const layout = loadT7Layout();
  const root = opt('--volume') ?? layout.volume;
  try {
    if (cmd === 'inspect') { console.log(JSON.stringify(inspect(root, layout), null, rest.includes('--json') ? 0 : 2)); return 0; }
    if (cmd === 'apply') { const r = apply(root, layout); console.log(JSON.stringify({ ok: true, made: r.made.length, dirs: r.made })); return 0; }
    if (cmd === 'map') { console.log(JSON.stringify({ ok: true, ...writeMap(root, layout, { docsOnly: rest.includes('--docs-only') }) })); return 0; }
  } catch (e) {
    console.log(JSON.stringify({ ok: false, code: e instanceof T7Error ? e.code : 'failed' }));
    return 1;
  }
  console.error('usage: t7-layout.mjs inspect|apply|map [--volume /Volumes/T7] [--docs-only]');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
