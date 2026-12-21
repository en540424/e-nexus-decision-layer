/**
 * Duet のメモ（note.record の memo）を T7 の <ブランド>/06_メモ/<YYYY-MM>/ にも 1 file ずつ書く（2026-12-21・Human 決定「メモや短い文章は Duet で Mac mini に置く」）。
 * 正の記録は今までどおり Task Hub の notes（Mac の local）。T7 は写し：T7 が無い・書けない時は書かずに理由のコードを返す（メモの記録は失敗にしない）。
 * 名前：<YYYY-MM-DD_HHMM>_<task の末尾 8 字>.md（同じ task の再実行は同じ名前＝2 つ作らない・上書きしない）
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { T7Error, t7Accessible, findChild, fsyncFile, jstParts, loadT7Layout, nfc, placeExclusive, removeQuiet, resolveDir, t7Mounted, tempName, workDir } from './t7.mjs';

export function writeT7Memo({ business, taskId, text, caseRef = null, now = Date.now(), layout = loadT7Layout(), root = layout.volume, mounted = (r) => t7Mounted(r) && t7Accessible(r) }) {
  const brand = layout.brands[business];
  if (!brand) return { saved: false, code: 't7_brand_unknown' };
  if (!mounted(root)) return { saved: false, code: 't7_missing' };
  try {
    const t = jstParts(now);
    const dir = resolveDir(root, [brand.dir, layout.roles.memo, t.month], { create: true });
    const tail = String(taskId).replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'memo';
    const name = `${t.day}_${t.hm}_${tail}.md`;
    const rel = [brand.dir, layout.roles.memo, t.month, name].join('/');
    if (findChild(dir, name).name) return { saved: true, already: true, t7_path: rel };
    const body = `# メモ（${t.day} ${t.hm.slice(0, 2)}:${t.hm.slice(2)}・Duet から）\n\n${nfc(text)}\n${caseRef ? `\n案件：${caseRef}\n` : ''}`;
    const tmp = path.join(workDir(root, layout, 'memo-staging'), tempName());
    writeFileSync(tmp, body, { flag: 'wx' });
    try { placeExclusive(tmp, dir, name); } catch (e) { removeQuiet(tmp); if (e instanceof T7Error && e.code === 'exists') return { saved: true, already: true, t7_path: rel }; throw e; }
    fsyncFile(path.join(dir, name));
    return { saved: true, t7_path: rel };
  } catch (e) {
    return { saved: false, code: e instanceof T7Error ? e.code : 't7_write_failed' };
  }
}
