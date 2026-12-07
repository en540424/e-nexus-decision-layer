/**
 * Dropbox の資料の中身を文字にする（2026-12-07・Human 方針「許可範囲の読み取りは承認不要」・dropbox.read）。読むだけ・AI を使わない・依存なし。
 *   .xlsx／.xlsm：sheet の行（既存の readSheetRows）／.docx：本文の段落（word/document.xml）／.txt・.md・.csv・.tsv：UTF-8（だめなら Shift_JIS）
 *   .pdf：macOS 標準の PDFKit／Vision で page ごとの文字（scripts/lib/doc/pdf.mjs・文字の層が無い page だけ OCR）。行に page 番号を付ける。darwin 以外は pdf_not_supported_on_platform
 *   その他：扱わない（dropbox_read_type_not_supported。PDF の写しは既存の dropbox.pdf.fetch〔Mac の承認〕）
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pdfPages } from '../doc/pdf.mjs';
import { readSheetRows } from '../xlsx/workbook.mjs';
import { entryData, readZip, XlsxError } from '../xlsx/zip.mjs';

export const READ_MAX_BYTES = 10 * 1024 * 1024;
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));

export const kindOf = (name) => {
  const ext = /\.([a-z0-9]{1,5})$/i.exec(String(name))?.[1]?.toLowerCase();
  if (ext === 'xlsx' || ext === 'xlsm') return 'sheet';
  if (ext === 'docx') return 'docx';
  if (ext === 'pdf') return 'pdf';
  if (['txt', 'md', 'csv', 'tsv'].includes(ext)) return 'text';
  return null;
};

/** Word の本文の段落を行に（表のセルは tab で区切る）。図・脚注・ヘッダーは読まない */
export function docxLines(buf) {
  const entries = readZip(buf);
  const doc = entries.find((e) => e.name === 'word/document.xml');
  if (!doc) throw new XlsxError('docx_not_document');
  const xml = entryData(doc).toString('utf8');
  const body = xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br\/>/g, '\n')
    .replace(/<\/w:p>\s*<\/w:tc>/g, '\t') // 表のセルの最後の段落は改行にせず tab（1 行＝表の 1 行）
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:instrText[^>]*>[\s\S]*?<\/w:instrText>/g, '')
    .replace(/<[^>]+>/g, '');
  return decode(body).split('\n').map((l) => l.replace(/\t+$/, ''));
}

/** 文字の file：UTF-8（BOM は外す）。UTF-8 として壊れていれば Shift_JIS（日本の CSV に多い） */
export function textLines(buf) {
  let s;
  try { s = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch {
    try { s = new TextDecoder('shift_jis', { fatal: true }).decode(buf); } catch { throw new XlsxError('text_encoding_unknown'); }
  }
  return s.replace(/^\uFEFF/, '').split(/\r?\n/);
}

/** 行の範囲を bytes の上限まで（from_line は 1 始まり）。{ text, start_line, end_line, total_lines, truncated, next_from_line? } */
export function pageLines(lines, { fromLine = 1, budget = 10_000 } = {}) {
  const start = Math.max(1, Math.min(Number.isInteger(fromLine) ? fromLine : 1, Math.max(1, lines.length)));
  const out = [];
  let b = 0;
  let last = start - 1;
  for (let i = start - 1; i < lines.length; i += 1) {
    const l = lines[i].length > 2000 ? `${lines[i].slice(0, 2000)}…` : lines[i];
    const lb = Buffer.byteLength(JSON.stringify(l), 'utf8') + 1;
    if (b + lb > budget && out.length) break;
    out.push(l);
    b += lb;
    last = i + 1;
  }
  const truncated = last < lines.length;
  return { text: out.join('\n'), start_line: start, end_line: last, total_lines: lines.length, truncated, ...(truncated ? { next_from_line: last + 1 } : {}) };
}

/** PDF の bytes を 0700 の一時 folder に書いて読む（自分で作った file と folder だけを finally で消す）。行は { page, line, text }（line は page の中の行番号） */
export async function pdfLines(buf, { pdf = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'edl-pdf-'), { mode: 0o700 });
  const file = path.join(dir, 'in.pdf');
  try {
    writeFileSync(file, buf, { mode: 0o600, flag: 'wx' });
    const r = await pdfPages(file, pdf);
    const lines = [];
    for (const pg of r.pages) {
      pg.text.split('\n').forEach((t, i) => { if (t.trim() !== '') lines.push({ page: pg.page, line: i + 1, text: t, ...(pg.source === 'ocr' ? { source: 'ocr' } : {}) }); });
    }
    return { lines, info: { page_count: r.page_count, truncated_pages: r.truncated, ocr_pages_done: r.ocr_pages_done, ...(r.ocr_skipped_reason ? { ocr_skipped_reason: r.ocr_skipped_reason } : {}), ocr_pages: r.pages.filter((p) => p.source === 'ocr').map((p) => ({ page: p.page, confidence: p.ocr_confidence })), content_is_data: true } };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 自分の folder だけ */ }
  }
}

/** 中身を返す形に（async）。sheet は行の一覧（query・sheet の指定可）、pdf は { page, line, text } の行、ほかは行の範囲 */
export async function extractContent(buf, name, { sheet = null, query = null, fromLine = 1, budget = 10_000, pdf = {}, clean = null } = {}) {
  const cl = typeof clean === 'function' ? clean : (t) => t; // 呼び出し側の伏せる関数（file.read・2026-12-07）。query で絞る前に行へ当てる
  const kind = kindOf(name);
  if (!kind) throw new XlsxError('dropbox_read_type_not_supported');
  if (kind === 'sheet') {
    const r = readSheetRows(buf, { sheet, query, maxRows: 80, maxCell: 80 });
    const rows = [];
    let b = 0;
    for (const row of r.rows) {
      const line = { r: row.r, cells: row.cells.filter((c) => c.text !== '').map((c) => (c.date_guess ? { ref: c.ref, text: c.text, date_guess: c.date_guess } : { ref: c.ref, text: c.text })) };
      b += Buffer.byteLength(JSON.stringify(line), 'utf8');
      if (b > budget) break;
      rows.push(line);
    }
    return { kind, sheet: r.sheet, sheets: r.sheets.slice(0, 30), rows, matched: r.matched, truncated: r.truncated || rows.length < r.rows.length };
  }
  if (kind === 'pdf') {
    const { lines: raw, info } = await pdfLines(buf, { pdf });
    const lines = raw.map((l) => ({ ...l, text: cl(l.text) }));
    const q = query ? String(query).normalize('NFKC').toLowerCase() : null;
    const use = q ? lines.filter((l) => l.text.normalize('NFKC').toLowerCase().includes(q)) : lines;
    const start = Math.max(1, Math.min(Number.isInteger(fromLine) ? fromLine : 1, Math.max(1, use.length)));
    const out = [];
    let b = 0;
    let last = start - 1;
    for (let i = start - 1; i < use.length; i += 1) {
      const l = { ...use[i], text: use[i].text.length > 500 ? `${use[i].text.slice(0, 500)}…` : use[i].text };
      const lb = Buffer.byteLength(JSON.stringify(l), 'utf8') + 1;
      if (b + lb > budget && out.length) break;
      out.push(l); b += lb; last = i + 1;
    }
    const truncated = last < use.length;
    return { kind, ...info, ...(q ? { matched: use.length } : {}), lines: out, start_line: start, end_line: last, total_lines: use.length, truncated, ...(truncated ? { next_from_line: last + 1 } : {}) };
  }
  const lines = (kind === 'docx' ? docxLines(buf) : textLines(buf)).map((l) => cl(l));
  let use = lines;
  if (query) { const q = String(query).normalize('NFKC').toLowerCase(); use = lines.filter((l) => l.normalize('NFKC').toLowerCase().includes(q)); }
  return { kind, ...(query ? { matched: use.length } : {}), ...pageLines(use, { fromLine, budget }) };
}
