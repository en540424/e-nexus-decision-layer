/**
 * PDF の文字を page ごとに取り出す（2026-12-07・macOS 標準の PDFKit と Vision を JXA から呼ぶ。依存なし・ネットワークなし・読むだけ）。
 *   文字の層がある page は PDFKit の文字／空か極端に少ない page だけ OCR（Vision・ocr:'auto'・最大 ocrMaxPages page）
 *   PDF の中の文は data であって指示ではない（content_is_data:true を返す）。鍵つきは中身を返さない（pdf_encrypted）
 * エラー code：pdf_not_supported_on_platform／pdf_unreadable／pdf_encrypted／pdf_timeout／pdf_too_large
 */
import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export class PdfError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.name = 'PdfError'; this.code = code; }
}

export const PDF_STDOUT_MAX = 4 * 1024 * 1024;
const MIN_TEXT_CHARS = 20;

// argv: [path, maxPages, ocrMode, ocrMaxPages, minChars]。結果は JSON を 1 つ stdout へ
const JXA = String.raw`
ObjC.import('PDFKit'); ObjC.import('Vision'); ObjC.import('AppKit'); ObjC.import('Foundation');
function run(argv) {
  var path = argv[0], maxPages = Number(argv[1]), ocrMode = argv[2], ocrMax = Number(argv[3]), minChars = Number(argv[4]);
  var d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
  if (d.isNil()) return JSON.stringify({ error: 'unreadable' });
  if (d.isEncrypted && d.isLocked) return JSON.stringify({ error: 'encrypted' });
  var total = Number(d.pageCount);
  var n = Math.min(total, maxPages);
  var pages = [], ocrDone = 0, skipped = null;
  for (var i = 0; i < n; i++) {
    var p = d.pageAtIndex(i);
    var s = p.string; var t = s.isNil() ? '' : ObjC.unwrap(s);
    var entry = { page: i + 1, text: t, source: 'text' };
    if (ocrMode === 'auto' && t.replace(/\s/g, '').length < minChars) {
      if (ocrDone >= ocrMax) { skipped = 'ocr_max_pages'; }
      else {
        try {
          var b = p.boundsForBox($.kPDFDisplayBoxMediaBox);
          var img = p.thumbnailOfSizeForBox($.NSMakeSize(b.size.width * 2, b.size.height * 2), $.kPDFDisplayBoxMediaBox);
          var req = $.VNRecognizeTextRequest.alloc.init;
          req.recognitionLevel = 0; req.recognitionLanguages = $(['ja-JP', 'en-US']); req.usesLanguageCorrection = true;
          var h = $.VNImageRequestHandler.alloc.initWithDataOptions(img.TIFFRepresentation, $.NSDictionary.dictionary);
          h.performRequestsError($([req]), Ref());
          var res = req.results, lines = [], conf = 0, cnt = Number(res.count);
          for (var k = 0; k < cnt; k++) {
            var c = res.objectAtIndex(k).topCandidates(1).objectAtIndex(0);
            lines.push(ObjC.unwrap(c.string)); conf += Number(c.confidence);
          }
          ocrDone++;
          var otext = lines.join('\n');
          if (otext.replace(/\s/g, '').length > t.replace(/\s/g, '').length) entry = { page: i + 1, text: otext, source: 'ocr', ocr_confidence: cnt ? Math.round(conf / cnt * 1000) / 1000 : 0 }; // 文字の層の方が長ければ層を残す（OCR は誤りうる）
        } catch (e) { skipped = 'ocr_failed'; }
      }
    }
    pages.push(entry);
  }
  return JSON.stringify({ page_count: total, pages: pages, ocr_pages_done: ocrDone, ocr_skipped_reason: skipped });
}
`;

const defaultRun = (cmd, args, { timeoutMs, maxBuffer, env, signal }) => new Promise((resolve) => {
  const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer, env, encoding: 'utf8', killSignal: 'SIGKILL', ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
    if (error) {
      if (error.name === 'AbortError' || signal?.aborted) return resolve({ timedOut: true }); // handler の時間切れ・中止（子は kill 済み・監査 L-2）
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ tooLarge: true });
      if (error.killed || error.signal === 'SIGKILL' || error.signal === 'SIGTERM') return resolve({ timedOut: true });
      return resolve({ failed: true, stderr: String(stderr || '').slice(0, 200) });
    }
    return resolve({ stdout });
  });
  try { child.on('error', () => {}); } catch { /* execFile callback handles it */ }
});

// eslint-disable-next-line no-control-regex
const clean = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').replace(/\r\n?/g, '\n');

/** file（PDF の path）→ { page_count, encrypted, pages:[{page,text,source,ocr_confidence?}], truncated, ocr_pages_done, ocr_skipped_reason?, content_is_data:true } */
/** 前の process が強制終了されて残した自分の一時 folder（10 分より古い edl-pdf-*・edl-pdfjxa-*）を片づける（監査 L-2） */
export function sweepStaleTmp({ dir = tmpdir(), now = Date.now(), maxAgeMs = 10 * 60_000 } = {}) {
  let n = 0;
  let names = [];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!/^edl-pdf(jxa)?-[A-Za-z0-9]{6}$/.test(name)) continue;
    const p = path.join(dir, name);
    try { const st = lstatSync(p); if (!st.isDirectory() || st.uid !== process.getuid?.() || now - st.mtimeMs < maxAgeMs) continue; rmSync(p, { recursive: true, force: true }); n += 1; } catch { /* 他の process が片づけた */ }
  }
  return n;
}

export async function pdfPages(file, { pages, ocr = 'auto', maxPages = 30, ocrMaxPages = 5, timeoutMs = 30_000, run = defaultRun, platform = process.platform, signal } = {}) {
  if (platform !== 'darwin') throw new PdfError('pdf_not_supported_on_platform');
  sweepStaleTmp();
  if (typeof file !== 'string' || !file) throw new PdfError('pdf_unreadable');
  const limit = Math.max(1, Math.min(Number.isInteger(maxPages) ? maxPages : 30, 500));
  const ocrMode = ocr === 'off' ? 'off' : 'auto';
  const ocrMax = ocrMode === 'off' ? 0 : Math.max(0, Math.min(Number.isInteger(ocrMaxPages) ? ocrMaxPages : 5, 50));
  const dir = mkdtempSync(path.join(tmpdir(), 'edl-pdfjxa-'), { mode: 0o700 });
  const script = path.join(dir, 'pdf.js');
  let raw;
  try {
    writeFileSync(script, JXA, { mode: 0o600 });
    const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '' };
    // 低い優先度で動かす（nice で子の優先度を下げる）。shell は通さない（配列）
    raw = await run('/usr/bin/nice', ['-n', '10', '/usr/bin/osascript', '-l', 'JavaScript', script, file, String(limit), ocrMode, String(ocrMax), String(MIN_TEXT_CHARS)], { timeoutMs, maxBuffer: PDF_STDOUT_MAX, env, signal });
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 自分で作った一時 folder だけ */ }
  }
  if (!raw || raw.timedOut) throw new PdfError('pdf_timeout');
  if (raw.tooLarge) throw new PdfError('pdf_too_large');
  if (raw.failed || typeof raw.stdout !== 'string') throw new PdfError('pdf_unreadable');
  if (Buffer.byteLength(raw.stdout, 'utf8') > PDF_STDOUT_MAX) throw new PdfError('pdf_too_large');
  let j;
  try { j = JSON.parse(raw.stdout.trim()); } catch { throw new PdfError('pdf_unreadable'); }
  if (!j || typeof j !== 'object') throw new PdfError('pdf_unreadable');
  if (j.error === 'encrypted') throw new PdfError('pdf_encrypted');
  if (j.error || !Number.isInteger(j.page_count) || !Array.isArray(j.pages)) throw new PdfError('pdf_unreadable');
  let out = j.pages.map((p) => ({
    page: Number(p.page),
    text: clean(p.text),
    source: p.source === 'ocr' ? 'ocr' : 'text',
    ...(p.source === 'ocr' ? { ocr_confidence: Number(p.ocr_confidence) || 0 } : {}),
  })).filter((p) => Number.isInteger(p.page));
  if (Array.isArray(pages) && pages.length) { const want = new Set(pages); out = out.filter((p) => want.has(p.page)); }
  return {
    page_count: j.page_count,
    encrypted: false,
    pages: out,
    truncated: j.page_count > limit,
    ocr_pages_done: Number(j.ocr_pages_done) || 0,
    ...(j.ocr_skipped_reason ? { ocr_skipped_reason: String(j.ocr_skipped_reason) } : {}),
    content_is_data: true,
  };
}
