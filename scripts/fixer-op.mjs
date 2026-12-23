#!/usr/bin/env node
/**
 * 実行役の program（docs/repair.md §4・§12）。macOS の別 user enexus-fixer として、/bin/sh の fix-op だけから呼ばれる。
 * stdin の JSON 1 つを読み、stdout に JSON 1 つを返す。呼び出し元は信じない：env や stdin で置き場は替わらない（試験は main の引数で替える）。
 * 返事に stack・path・秘密の値は出さない。
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fixerVersion, loadPhoneConfig, loadVps, prepareHome, resolveDeps, secretValues } from './lib/fixer/env.mjs';
import { phoneAvailable } from './lib/fixer/phone.mjs';
import { opCheck, opPlan } from './lib/fixer/plan.mjs';
import { opLast, opRun, runChild } from './lib/fixer/run.mjs';
import { logEvent } from './lib/fixer/store.mjs';
import { CODE_RE, fail, FixerError, isPlain } from './lib/fixer/util.mjs';

export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
export const MAX_SMALL_BYTES = 64 * 1024;

export function readRequest(stream, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const done = (err) => {
      clearTimeout(timer);
      stream.removeAllListeners('data');
      stream.removeAllListeners('end');
      if (err) { stream.destroy(); reject(err); return; }
      resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => done(new FixerError('stdin_timeout')), timeoutMs);
    stream.on('data', (d) => { size += d.length; if (size > MAX_STDIN_BYTES) done(new FixerError('request_too_large')); else chunks.push(d); });
    stream.on('end', () => done());
    stream.on('error', () => done(new FixerError('bad_request')));
  });
}

function assertPlainKeys(v, depth = 0) {
  if (depth > 48) fail('bad_request');
  if (v === null || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') fail('bad_request');
    assertPlainKeys(x, depth + 1);
  }
}

export function parseRequest(buf) {
  let req;
  try { req = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)); } catch { fail('bad_request'); }
  if (!isPlain(req)) fail('bad_request');
  assertPlainKeys(req);
  // 大きい依頼が要るのは、ひな形を持つ plan／check だけ
  if (buf.length > MAX_SMALL_BYTES && !((req.op === 'plan' || req.op === 'check') && req.templates !== undefined)) fail('request_too_large');
  return req;
}

function opVersion(deps, req) {
  if (Object.keys(req).length !== 1) fail('bad_request');
  const can = (f) => { try { f(); return true; } catch { return false; } };
  return { ok: true, code: 'ok', version: fixerVersion(deps), vps: can(() => loadVps(deps)), phone: phoneAvailable(deps) && can(() => loadPhoneConfig(deps)) };
}

const OPS = { version: opVersion, check: opCheck, plan: opPlan, run: opRun, last: opLast };

const scrub = (v, secrets) => {
  if (typeof v === 'string') return secrets.reduce((s, x) => s.split(x).join('«秘密»'), v);
  if (Array.isArray(v)) return v.map((x) => scrub(x, secrets));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k, secrets), scrub(x, secrets)]));
  return v;
};

/** 依頼 1 つを処理して、返す object を作る。投げない */
export async function handle(deps, stream) {
  let op = 'none';
  let out;
  try {
    const req = parseRequest(await readRequest(stream, deps.stdinTimeoutMs));
    if (typeof req.op !== 'string' || !Object.hasOwn(OPS, req.op)) fail('unknown_op');
    op = req.op;
    prepareHome(deps);
    out = await OPS[op](deps, req);
  } catch (e) {
    const code = e instanceof FixerError && CODE_RE.test(e.code) ? e.code : 'failed';
    out = { ok: false, code, ...(e instanceof FixerError && e.extra.say ? { say: e.extra.say } : {}) };
  }
  logEvent(deps, { op, code: out.code });
  return scrub(out, secretValues(deps));
}

export async function main(over = {}, argv = process.argv.slice(2)) {
  process.umask(0o077);
  const deps = resolveDeps(over);
  // --child は実行役自身が起こす時だけ（sudo の 1 行は引数を許さない）
  if (argv[0] === '--child') { await runChild(deps, argv[1]); return; }
  process.stdout.on('error', () => {}); // 呼び出し元が先に消えても落ちない
  const out = argv.length ? { ok: false, code: 'bad_request' } : await handle(deps, process.stdin);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) main().catch(() => { process.stdout.write(`${JSON.stringify({ ok: false, code: 'failed' })}\n`); process.exitCode = 1; });
