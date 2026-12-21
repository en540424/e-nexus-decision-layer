/**
 * Mac mini の許可した folder の handler（2026-12-07・docs/local-files.md）。
 *   file.search・file.read：読むだけ（config.files の area × business・下限の除外・symlink は辿らない）
 *   draft.write：AI 作業領域（files.drafts_area）へ新しい版の下書きを書くだけ（上書き・削除・移動・原本への反映はしない）
 * config.files が無ければ想定内の files_not_configured（休眠）。group 'files'：想定外の失敗が続けばこの機能だけを止める
 */
import { FilesError, readLocalFile, searchFiles, validateFilesConfig, writeDraft } from '../files/local-files.mjs';
import { PdfError } from '../doc/pdf.mjs';
import { XlsxError } from '../xlsx/zip.mjs';
import { fail } from './handler-error.mjs';
import { MAX_BODY_BYTES } from './wire.mjs';

function guard(fn) {
  return async ({ task, store, config, now, signal }) => {
    if (!config.files) throw fail('files_not_configured', { expected: true });
    let cfg;
    try { cfg = validateFilesConfig(config.files, config.businesses); } catch { throw fail('files_config_invalid', { expected: true }); }
    let result;
    try {
      result = await fn({ cfg, task, business: task.business, params: task.params ?? {}, now: typeof now === 'function' ? now() : now ?? Date.now(), signal });
    } catch (e) {
      if (e instanceof FilesError) throw fail(e.code, { expected: e.expected, retryable: !e.expected });
      if (e instanceof PdfError || e instanceof XlsxError) throw fail(e.code ?? e.message, { expected: true });
      throw fail('files_unavailable', { retryable: true });
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_BODY_BYTES - 1024) throw fail('result_too_large', { expected: true });
    return { result };
  };
}

export const FILE_HANDLERS = Object.freeze({
  'file.search': { resumable: true, group: 'files', run: guard(({ cfg, task, business, params, now }) => searchFiles({ cfg, business, query: params.query, area: params.area ?? null, ext: params.ext ?? null, modifiedAfter: params.modified_after ?? null, limit: params.limit ?? 10, now, source: task.source })) },
  'file.read': { resumable: true, group: 'files', run: guard(({ cfg, task, business, params, signal }) => readLocalFile({ cfg, business, area: params.area, rel: params.path, sheet: params.sheet ?? null, query: params.query ?? null, fromLine: params.from_line ?? 1, pdf: { timeoutMs: 40_000, signal }, source: task.source })) }, // PDF は handler の 60 秒より先に切る（監査 L-2）
  // 同じ task の再実行は manifest の版を返す（2 つ作らない）＝resumable
  'draft.write': { resumable: true, group: 'files', run: guard(({ cfg, task, business, params, now }) => writeDraft({ cfg, business, task, params, now })) },
});
