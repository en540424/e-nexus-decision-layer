/**
 * PDF の文字の取り出し（2026-12-07・scripts/lib/doc/pdf.mjs・extract.mjs の kind:'pdf'）。
 * 実の osascript（PDFKit／Vision）の試験は darwin だけ。偽の run で error の分岐（時間切れ・巨大出力・壊れた JSON）を試す。
 * 試験の PDF は自分で作る（cupsfilter で文字の層／JXA で画像だけの PDF・鍵つき PDF）。作り物の文だけ。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractContent, kindOf } from '../scripts/lib/dropbox/extract.mjs';
import { PDF_STDOUT_MAX, pdfPages } from '../scripts/lib/doc/pdf.mjs';

const real = process.platform === 'darwin';
const skipReal = real ? false : 'darwin 以外では PDFKit が無い';
const dir = mkdtempSync(path.join(tmpdir(), 'pdf-test-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const MK = `
ObjC.import('AppKit'); ObjC.import('PDFKit');
function run(argv) {
  var out = argv[0], mode = argv[1];
  if (mode === 'image') {
    var img = $.NSImage.alloc.initWithSize($.NSMakeSize(600, 200));
    img.lockFocus; $.NSColor.whiteColor.set; $.NSBezierPath.fillRect($.NSMakeRect(0, 0, 600, 200));
    var attrs = $.NSDictionary.dictionaryWithObjectsForKeys($([$.NSFont.systemFontOfSize(48), $.NSColor.blackColor]), $([$.NSFontAttributeName, $.NSForegroundColorAttributeName]));
    $('Invoice Total 98765').drawAtPointWithAttributes($.NSMakePoint(20, 80), attrs);
    img.unlockFocus;
    var doc = $.PDFDocument.alloc.init; doc.insertPageAtIndex($.PDFPage.alloc.initWithImage(img), 0);
    return doc.writeToFile(out) ? 'ok' : 'fail';
  }
  var src = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[2]));
  var o = $.NSDictionary.dictionaryWithObjectsForKeys($(['own', 'usr']), $([$.PDFDocumentOwnerPasswordOption, $.PDFDocumentUserPasswordOption]));
  return src.writeToFileWithOptions(out, o) ? 'ok' : 'fail';
}`;
const osa = (...args) => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', path.join(dir, 'mk.js'), ...args], { timeout: 120_000, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME } }).trim();

const fixtures = {};
if (real) {
  writeFileSync(path.join(dir, 'mk.js'), MK);
  const lines = ['見積書 外壁塗装工事 テスト用の作り物', '合計金額 123,456円（税込み）', '足場の組立てと解体を含みます'];
  writeFileSync(path.join(dir, 'a.txt'), `${lines.join('\n')}\n`);
  fixtures.text = path.join(dir, 'a.pdf');
  writeFileSync(fixtures.text, execFileSync('/usr/sbin/cupsfilter', ['-i', 'text/plain', '-m', 'application/pdf', path.join(dir, 'a.txt')], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: 8 << 20 }));
  fixtures.image = path.join(dir, 'img.pdf');
  try { assert.equal(osa(fixtures.image, 'image'), 'ok'); } catch { fixtures.image = null; }
  fixtures.enc = path.join(dir, 'enc.pdf');
  try { assert.equal(osa(fixtures.enc, 'enc', fixtures.text), 'ok'); } catch { fixtures.enc = null; }
}

test('実の PDFKit：日本語の文字の層を page 付きで読む（OCR は使わない・data の印）', { skip: skipReal, timeout: 150_000 }, async () => {
  const r = await pdfPages(fixtures.text, { timeoutMs: 100_000 });
  assert.equal(r.page_count, 1);
  assert.equal(r.encrypted, false);
  assert.equal(r.content_is_data, true);
  assert.equal(r.ocr_pages_done, 0);
  assert.equal(r.pages[0].page, 1);
  assert.equal(r.pages[0].source, 'text');
  assert.match(r.pages[0].text, /合計金額 ?123,456円/);
  assert.match(r.pages[0].text, /見積書/);
  await assert.rejects(pdfPages(fixtures.text, { platform: 'linux' }), { code: 'pdf_not_supported_on_platform' });
});

test('extractContent：PDF は kind:pdf・page と行番号つき・query と from_line と上限', { skip: skipReal, timeout: 150_000 }, async () => {
  assert.equal(kindOf('図面.PDF'), 'pdf');
  const buf = readFileSync(fixtures.text);
  const r = await extractContent(buf, '見積.pdf', { pdf: { timeoutMs: 100_000 } });
  assert.equal(r.kind, 'pdf');
  assert.equal(r.content_is_data, true);
  assert.ok(r.lines.length >= 3);
  assert.deepEqual(Object.keys(r.lines[0]).slice(0, 3), ['page', 'line', 'text']);
  assert.equal(r.truncated, false);
  const q = await extractContent(buf, '見積.pdf', { query: '合計金額', pdf: { timeoutMs: 100_000 } });
  assert.equal(q.matched, 1);
  assert.equal(q.lines[0].page, 1);
  assert.match(q.lines[0].text, /123,456円/);
  const small = await extractContent(buf, '見積.pdf', { budget: 100, pdf: { timeoutMs: 100_000 } });
  assert.equal(small.truncated, true);
  const next = await extractContent(buf, '見積.pdf', { fromLine: small.next_from_line, pdf: { timeoutMs: 100_000 } });
  assert.equal(next.start_line, small.next_from_line);
});

test('実の Vision：文字の層が無い PDF は OCR（source:ocr・信頼度）／ocr:off なら読まない', { skip: skipReal, timeout: 300_000 }, async (t) => {
  if (!fixtures.image) return t.skip('画像だけの PDF を JXA で作れなかった');
  const r = await pdfPages(fixtures.image, { timeoutMs: 200_000 });
  assert.equal(r.ocr_pages_done, 1);
  assert.equal(r.pages[0].source, 'ocr');
  assert.ok(r.pages[0].ocr_confidence > 0);
  assert.match(r.pages[0].text, /Invoice/);
  assert.match(r.pages[0].text, /98765/);
  const off = await pdfPages(fixtures.image, { ocr: 'off', timeoutMs: 100_000 });
  assert.equal(off.ocr_pages_done, 0);
  assert.equal(off.pages[0].source, 'text');
  assert.equal(off.pages[0].text.trim(), '');
});

test('実の PDFKit：鍵つき PDF は pdf_encrypted（中身を返さない）。extractContent も同じ', { skip: skipReal, timeout: 150_000 }, async (t) => {
  if (!fixtures.enc) return t.skip('鍵つき PDF を JXA で作れなかった');
  await assert.rejects(pdfPages(fixtures.enc, { timeoutMs: 100_000 }), { code: 'pdf_encrypted' });
  await assert.rejects(extractContent(readFileSync(fixtures.enc), 'x.pdf', { pdf: { timeoutMs: 100_000 } }), { code: 'pdf_encrypted' });
});

test('実の PDFKit：PDF でない file は pdf_unreadable', { skip: skipReal, timeout: 150_000 }, async () => {
  const f = path.join(dir, 'bad.pdf');
  writeFileSync(f, 'not a pdf at all');
  await assert.rejects(pdfPages(f, { timeoutMs: 100_000 }), { code: 'pdf_unreadable' });
  await assert.rejects(pdfPages(path.join(dir, 'missing.pdf'), { timeoutMs: 100_000 }), { code: 'pdf_unreadable' });
});

test('偽の run：時間切れ・巨大出力・壊れた JSON・失敗・形の誤り・制御文字の除去・子の呼び方', async () => {
  const f = '/tmp/none.pdf';
  const base = { platform: 'darwin' };
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ timedOut: true }) }), { code: 'pdf_timeout' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ tooLarge: true }) }), { code: 'pdf_too_large' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ stdout: 'x'.repeat(PDF_STDOUT_MAX + 1) }) }), { code: 'pdf_too_large' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ stdout: '{broken' }) }), { code: 'pdf_unreadable' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ stdout: '{"pages":1}' }) }), { code: 'pdf_unreadable' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ failed: true }) }), { code: 'pdf_unreadable' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ stdout: '{"error":"encrypted"}' }) }), { code: 'pdf_encrypted' });
  await assert.rejects(pdfPages(f, { ...base, run: async () => ({ stdout: '{"error":"unreadable"}' }) }), { code: 'pdf_unreadable' });
  let call;
  const ok = await pdfPages(f, { ...base, pages: [2], maxPages: 2, run: async (cmd, args, opts) => { call = { cmd, args, opts }; return { stdout: JSON.stringify({ page_count: 9, ocr_pages_done: 1, ocr_skipped_reason: 'ocr_max_pages', pages: [{ page: 1, text: 'a' }, { page: 2, text: 'b\u0000\u0007c\u202E', source: 'ocr', ocr_confidence: 0.5 }] }) }; } });
  assert.equal(call.cmd, '/usr/bin/nice');
  assert.ok(call.args.includes('/usr/bin/osascript'));
  assert.equal(call.args.includes(f), true);
  assert.equal(call.opts.env.PATH, '/usr/bin:/bin');
  assert.deepEqual(ok.pages, [{ page: 2, text: 'bc', source: 'ocr', ocr_confidence: 0.5 }]);
  assert.equal(ok.truncated, true);
  assert.equal(ok.ocr_skipped_reason, 'ocr_max_pages');
  assert.equal(ok.content_is_data, true);
  await assert.rejects(extractContent(Buffer.from('%PDF-1.4'), 'a.pdf', { pdf: { platform: 'darwin', run: async () => ({ timedOut: true }) } }), { code: 'pdf_timeout' });
  const k = await extractContent(Buffer.from('%PDF-1.4'), 'a.pdf', { query: 'あ', pdf: { platform: 'darwin', run: async () => ({ stdout: JSON.stringify({ page_count: 2, pages: [{ page: 1, text: 'x\nあいう' }, { page: 2, text: 'あ2\n\nz' }] }) }) } });
  assert.equal(k.kind, 'pdf');
  assert.deepEqual(k.lines.map((l) => [l.page, l.line]), [[1, 2], [2, 1]]);
});
