/**
 * shell の変数の直後に日本語（全角の括弧など）を書かない（2026-12-21）。
 * macOS の bash 3.2 は UTF-8 の locale で、`$SUDOERS（` の全角の文字まで変数名に読み、set -u で「unbound variable」で止まる
 * （install-hermes-op.sh が確認の画面の途中で止まった・何も入っていない）。`${SUDOERS}（` と括弧で区切る。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const DIRS = ['deploy/macos', 'deploy/vps-task-intake', 'deploy/vps-heartbeat', 'deploy/vps-staging', 'scripts/lib'];
const BAD = /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/;

test('shell の script：変数の直後に ASCII でない文字を置かない（${VAR} で区切る）', () => {
  const bad = [];
  let files = 0;
  for (const d of DIRS) {
    let names = [];
    try { names = readdirSync(path.join(ROOT, d)); } catch { continue; }
    for (const n of names.filter((x) => x.endsWith('.sh'))) {
      files += 1;
      readFileSync(path.join(ROOT, d, n), 'utf8').split('\n').forEach((line, i) => {
        if (!/^\s*#/.test(line) && BAD.test(line)) bad.push(`${d}/${n}:${i + 1}`);
      });
    }
  }
  assert.ok(files >= 5, `見た file ${files}`);
  assert.deepEqual(bad, []);
});

test('実物の bash で再現：$VAR（ は set -u で止まり、${VAR}（ は通る', { skip: process.platform !== 'darwin' }, async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (body) => spawnSync('/bin/bash', ['-c', `set -u; V=x; ${body}`], { encoding: 'utf8', env: { ...process.env, LANG: 'ja_JP.UTF-8', LC_ALL: 'ja_JP.UTF-8' } });
  assert.notEqual(run('echo "$V（a）"').status, 0, 'macOS の bash 3.2 は全角まで変数名に読む');
  assert.equal(run('echo "${V}（a）"').stdout.trim(), 'x（a）');
});
