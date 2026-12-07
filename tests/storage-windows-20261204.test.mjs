// Windows の 2 台へ入れる前の模擬（2026-12-04・Windows 監査の指摘）。前半は Mac の上の模擬、末尾の 2 件は会社 PC（Windows 11）の実機で見つけた・確かめた物
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renameOver } from '../scripts/lib/storage/session-ledger.mjs';

const LEDGER = resolve(fileURLToPath(import.meta.url), '..', '..', 'scripts', 'lib', 'storage', 'session-ledger.mjs');
const GUARD = resolve(fileURLToPath(import.meta.url), '..', '..', 'scripts', 'storage-guard.mjs');

test('renameOver：win32 の一時的な EPERM／EACCES／EBUSY は数回やり直して通る・他の OS と他の code はすぐ投げる・回数の上限で投げる', () => {
  const failing = (codes) => { const calls = []; return { calls, rename: () => { calls.push(1); const c = codes.shift(); if (c) throw Object.assign(new Error(c), { code: c }); } }; };
  let f = failing(['EPERM', 'EBUSY', 'EACCES']);
  renameOver('a', 'b', { platform: 'win32', rename: f.rename });
  assert.equal(f.calls.length, 4);
  f = failing(['EPERM']);
  assert.throws(() => renameOver('a', 'b', { platform: 'darwin', rename: f.rename }), { code: 'EPERM' });
  assert.equal(f.calls.length, 1);
  f = failing(['ENOENT']);
  assert.throws(() => renameOver('a', 'b', { platform: 'win32', rename: f.rename }), { code: 'ENOENT' });
  f = failing(['EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM']);
  assert.throws(() => renameOver('a', 'b', { platform: 'win32', rename: f.rename, tries: 5 }), { code: 'EPERM' });
  assert.equal(f.calls.length, 5);
});

test('古い lock を壊せない（rename が失敗し続ける）時は待ちの期限で ledger_busy・回り続けない（Windows の anti-virus・同期の client の模擬）', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'sg-lock-'));
  const state = join(root, 'state');
  mkdirSync(join(state, 'sessions'), { recursive: true });
  const lock = join(state, 'ledger.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner'), JSON.stringify({ pid: 2 ** 22 + 12345, token: 'x', at: 0 }));
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  chmodSync(state, 0o555); // 親が書けない＝lock の rename が EACCES（Windows の EPERM の代わり）
  try {
    const code = `import('${LEDGER}').then((m) => { try { m.heartbeat({ stateRoot: ${JSON.stringify(state)}, sid: 'abcd-session' }); console.log('no-throw'); } catch (e) { console.log(e.code); } })`;
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, EDL_SG_LOCK_WAIT_MS: '500' } });
    assert.equal(r.signal, null, '時間切れ＝lock の待ちが回り続けた');
    assert.equal(r.stdout.trim(), 'ledger_busy', r.stderr);
    assert.ok(Date.now() - t0 < 10_000);
  } finally { chmodSync(state, 0o755); rmSync(root, { recursive: true, force: true }); }
});

// ---- Windows の実機（2026-12-04 会社 PC）で見つけた・確かめた物 ----------------------------------------------------------

test('Windows の実機：古い lock の中の file を開いたまま（rename が EPERM）でも待ちの期限で ledger_busy・回り続けない', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'sg-wlock-'));
  const state = join(root, 'state');
  mkdirSync(join(state, 'sessions'), { recursive: true });
  const lock = join(state, 'ledger.lock');
  mkdirSync(lock);
  const owner = join(lock, 'owner');
  writeFileSync(owner, JSON.stringify({ pid: 2 ** 22 + 12345, token: 'x', at: 0 }));
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  const fd = openSync(owner, 'r'); // 開いている間、Windows は lock の folder の rename を EPERM で拒む（anti-virus・同期の client の実の形）
  try {
    const code = `import(${JSON.stringify(pathToFileURL(LEDGER).href)}).then((m) => { try { m.heartbeat({ stateRoot: ${JSON.stringify(state)}, sid: 'abcd-session' }); console.log('no-throw'); } catch (e) { console.log(e.code); } })`;
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, EDL_SG_LOCK_WAIT_MS: '500' } });
    assert.equal(r.signal, null, '時間切れ＝lock の待ちが回り続けた');
    assert.equal(r.stdout.trim(), 'ledger_busy', r.stderr);
    assert.ok(Date.now() - t0 < 10_000);
  } finally { closeSync(fd); rmSync(root, { recursive: true, force: true }); }
});

test('hook：stdin の先頭の BOM（Windows の PowerShell のパイプ）を外して読む＝session を始めて 1 行を出す', () => {
  const root = mkdtempSync(join(tmpdir(), 'sg-bom-'));
  try {
    const nodeFile = join(root, 'node.json');
    writeFileSync(nodeFile, JSON.stringify({ schema: 'enexus-node-v1', device_id: 'dev-00000000b0b0', role: 'dev-additional', os: process.platform, state_root: join(root, 'state'), scratch_root: join(root, 'scratch'), work_roots: [], protected_roots: [], cloud: { google_drive: { mode: 'none' }, dropbox: { mode: 'none' } } }));
    const input = `﻿${JSON.stringify({ session_id: 'bomtest-1', cwd: root, source: 'startup' })}\r\n`;
    const r = spawnSync(process.execPath, [GUARD, 'hook', 'session-start'], { encoding: 'utf8', input, timeout: 15_000, env: { ...process.env, ENEXUS_NODE_CONFIG: nodeFile } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[storage-guard\] session bomtest-1/);
    const env = { ...process.env, ENEXUS_NODE_CONFIG: nodeFile };
    assert.equal(spawnSync(process.execPath, [GUARD, 'hook', 'session-end'], { encoding: 'utf8', input, timeout: 15_000, env }).status, 0);
    const fin = spawnSync(process.execPath, [GUARD, 'finish', '--session', 'bomtest-1', '--as', 'bomtest-1'], { encoding: 'utf8', timeout: 15_000, env });
    assert.equal(fin.status, 0, fin.stderr);
    assert.match(fin.stdout, /空の session/);
    assert.doesNotMatch(fin.stdout, /undefined/, '空で終わった session の前回の報告に undefined を出さない');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
