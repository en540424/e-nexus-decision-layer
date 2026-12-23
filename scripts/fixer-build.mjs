#!/usr/bin/env node
/**
 * 実行役に入れる中身を組み立てる（docs/repair.md §4）。repo と同じ配置の app/ に、入口の program から import で届く file と、
 * 縮めた台帳（fix.run だけ）・human-only.json・電話 AI kit の ENGINE_FILES を写し、MANIFEST.sha256 を作る。
 * 同じ入力からは同じ byte になる。app/ の外へ解決する import と eval があれば作らない。
 *
 *   node scripts/fixer-build.mjs --kit <電話 AI kit の folder|none> --out <まだ無い folder>
 *
 * 出来る物（<out> の中身がそのまま /usr/local/libexec/e-nexus-fixer/ に入る。etc/ は別）：fix-op・app/・MANIFEST.sha256
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ENTRY = 'scripts/fixer-op.mjs';
const DATA_FILES = ['policies/safety/human-only.json'];
const CATALOG = 'policies/task-hub/intents.json';
/** 実行時に組み立てた path を import してよいのは、kit を読むこの 1 file だけ（読む名前は KIT_LOADS） */
const DYNAMIC_OK = 'scripts/lib/fixer/phone.mjs';
const KIT_LOADS = ['n8n/scripts/lib/fixer-api.mjs', 'n8n/scripts/lib/api.mjs'];
const STATIC_IMPORT = [/(?:^|\n)\s*(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g, /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g];
const DYNAMIC_IMPORT = /\bimport\s*\(/;
const EVAL = /\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\bcreateRequire\b/;

const bad = (message) => { throw new Error(`fixer-build: ${message}`); };
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** root の中の普通の file だけ（link は写さない） */
function readInside(root, rel) {
  const file = path.join(root, rel);
  if (path.isAbsolute(rel) || rel.split('/').includes('..')) bad(`path outside the tree: ${rel}`);
  if (!existsSync(file) || !lstatSync(file).isFile() || realpathSync(file) !== path.join(realpathSync(root), rel)) bad(`not a regular file: ${rel}`);
  return readFileSync(file);
}

/** 1 file の import 先（app の中の相対 path）。node: の組み込み以外の名前と、外へ出る path は断る */
export function importsOf(rel, text) {
  if (EVAL.test(text)) bad(`eval or Function constructor in ${rel}`);
  if (rel !== DYNAMIC_OK && DYNAMIC_IMPORT.test(text)) bad(`dynamic import in ${rel}`);
  const out = [];
  for (const re of STATIC_IMPORT) {
    for (const [, spec] of text.matchAll(re)) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) bad(`import that is not relative or node: in ${rel}: ${spec}`);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (target === '..' || target.startsWith('../')) bad(`import resolves outside app/ in ${rel}: ${spec}`);
      out.push(target);
    }
  }
  return out;
}

function closure(root, entries, files) {
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.pop();
    if (files.has(rel)) continue;
    const buf = readInside(root, rel);
    files.set(rel, buf);
    queue.push(...importsOf(rel, buf.toString('utf8')));
  }
  return files;
}

async function kitFiles(kit) {
  const api = await import(pathToFileURL(path.join(kit, KIT_LOADS[0])).href);
  const list = api.ENGINE_FILES;
  if (!Array.isArray(list) || !list.length || !list.every((f) => typeof f === 'string' && /^[A-Za-z0-9._/-]+\.mjs$/.test(f))) bad('kit does not export a usable ENGINE_FILES');
  const out = new Map();
  for (const rel of list) out.set(rel, readInside(kit, rel));
  for (const need of KIT_LOADS) if (!out.has(need)) bad(`ENGINE_FILES lacks ${need}`);
  for (const [rel, buf] of out) for (const dep of importsOf(rel, buf.toString('utf8'))) if (!out.has(dep)) bad(`kit import not in ENGINE_FILES: ${rel} -> ${dep}`);
  return out;
}

/** { 'app/…' と 'fix-op' → 中身 } と MANIFEST の文 */
export async function collect({ repo, kit = null }) {
  const app = closure(repo, [ENTRY], new Map());
  for (const rel of DATA_FILES) app.set(rel, readInside(repo, rel));
  const catalog = JSON.parse(readInside(repo, CATALOG).toString('utf8'));
  const entry = catalog.intents?.['fix.run'];
  if (!entry) bad('the catalog has no fix.run entry');
  app.set(CATALOG, Buffer.from(`${JSON.stringify({ $comment: 'fixer-build が作った写し（fix.run だけ）', intents: { 'fix.run': entry } }, null, 2)}\n`));
  if (kit) for (const [rel, buf] of await kitFiles(path.resolve(kit))) app.set(`kit/${rel}`, buf);
  const files = new Map([...app].map(([rel, buf]) => [`app/${rel}`, buf]));
  files.set('fix-op', readInside(repo, 'deploy/macos/fixer/fix-op'));
  const names = [...files.keys()].sort();
  const manifest = names.map((n) => `${sha(files.get(n))}  ${n}\n`).join('');
  return { files, names, manifest, version: sha(manifest) };
}

export async function build({ repo, kit = null, out }) {
  if (existsSync(out)) bad('--out must not exist yet');
  const c = await collect({ repo, kit }); // 全部そろってから書き始める
  const write = (rel, buf, mode) => {
    const file = path.join(out, rel);
    let dir = out;
    for (const part of path.dirname(rel).split('/').filter((p) => p !== '.')) {
      dir = path.join(dir, part);
      if (!existsSync(dir)) { mkdirSync(dir); chmodSync(dir, 0o755); }
    }
    writeFileSync(file, buf, { flag: 'wx' });
    chmodSync(file, mode);
  };
  mkdirSync(out);
  chmodSync(out, 0o755);
  for (const name of c.names) write(name, c.files.get(name), name === 'fix-op' ? 0o755 : 0o644);
  write('MANIFEST.sha256', c.manifest, 0o644);
  return c;
}

async function main(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--kit', '--out'].includes(argv[i]) || argv[i + 1] === undefined) bad('usage: --kit <dir|none> --out <new dir>');
    opts[argv[i].slice(2)] = argv[i + 1];
  }
  if (!opts.kit || !opts.out) bad('usage: --kit <dir|none> --out <new dir>');
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const c = await build({ repo, kit: opts.kit === 'none' ? null : opts.kit, out: path.resolve(opts.out) });
  process.stdout.write(`files ${c.names.length}\nversion ${c.version}\n`);
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) main(process.argv.slice(2)).catch((e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
