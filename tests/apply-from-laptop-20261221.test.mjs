// apply-from-laptop.sh を VPS に繋がずに確かめる（2026-12-21）：PATH の先頭に偽の ssh を置き、渡る引数と順番だけを見る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'deploy/vps-task-intake/apply-from-laptop.sh');
const INTENTS = 'status.query,task.status,claude.session.start';

function run({ failStep = 0, handoff = '0', extra = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'afl-'));
  const log = path.join(dir, 'ssh.log');
  // 偽の ssh：呼ばれた引数を 1 行ずつ記録。-O exit は記録だけ。n 回目（-O を除く）を失敗させられる
  writeFileSync(path.join(dir, 'ssh'), `#!/bin/bash
for a in "$@"; do [ "$a" = -O ] && { echo "CTL $*" >> "${log}"; exit 0; }; done
n=$(grep -c '^CALL' "${log}" 2>/dev/null || true); n=$((n+1))
echo "CALL $n $*" >> "${log}"
cat >/dev/null
[ "$n" = "${failStep}" ] && exit 7
[ "$n" = 3 ] && echo "${handoff}"
exit 0
`);
  chmodSync(path.join(dir, 'ssh'), 0o755);
  const key = path.join(dir, 'key');
  writeFileSync(key, 'not a key');
  const r = spawnSync('bash', [SCRIPT, '--ssh', 'root@192.0.2.1', '--identity', key, '--source', 'duet-commander',
    '--intents', INTENTS, '--businesses', 'e-nexus,e-step', ...extra],
    { cwd: ROOT, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
  let calls = '';
  try { calls = readFileSync(log, 'utf8'); } catch {}
  rmSync(dir, { recursive: true, force: true });
  return { ...r, calls };
}

const clean = spawnSync('git', ['status', '--porcelain', '--', 'deploy/vps-task-intake', 'deploy/vps-heartbeat', 'scripts/lib/task-hub/wire.mjs'],
  { cwd: ROOT, encoding: 'utf8' }).stdout === '';

test('写す → vps-apply（--intake・intents・businesses）→ handoff の確かめ の 3 回・RESULT OK', { skip: !clean && '写す file に未 commit の変更' }, () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const calls = r.calls.split('\n').filter((l) => l.startsWith('CALL'));
  assert.equal(calls.length, 3);
  assert.match(calls[0], /tar xzf - -C task-intake-src/);
  assert.match(calls[1], / -t root@192\.0\.2\.1 /);
  // macOS の bash 3.2 の printf %q はカンマを \, にする（VPS の bash が外す）。VPS の shell で読んだ後の引数で比べる
  const m = calls[1].match(/then bash task-intake-src\/deploy\/vps-task-intake\/vps-apply\.sh (.*?) ; else/);
  assert.ok(m, calls[1]);
  const args = spawnSync('bash', ['-c', `printf '%s\\n' ${m[1]}`], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.deepEqual(args, ['--intake', '--source', 'duet-commander', '--intents', INTENTS, '--businesses', 'e-nexus,e-step']);
  for (const c of calls) assert.match(c, /-o IdentitiesOnly=yes/);
  assert.match(r.stdout, /RESULT OK/);
});

test('macOS では 1 本の接続（ControlMaster）にまとめ、最後に閉じる', { skip: (process.platform !== 'darwin' || !clean) && 'macOS だけ・未 commit の変更なし' }, () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  for (const c of r.calls.split('\n').filter((l) => l.startsWith('CALL'))) assert.match(c, /ControlMaster=auto/);
  assert.match(r.calls, /^CTL .*-O exit root@192\.0\.2\.1/m);
});

test('VPS での入れ替えが失敗したら NG を出して止まる（3 回目に進まない）', { skip: !clean && '写す file に未 commit の変更' }, () => {
  const r = run({ failStep: 2 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NG VPS の入れ替えが失敗しました/);
  assert.equal(r.calls.split('\n').filter((l) => l.startsWith('CALL')).length, 2);
  assert.doesNotMatch(r.stdout, /RESULT OK/);
});

test('写す所で失敗したら VPS の入れ替えに進まない', { skip: !clean && '写す file に未 commit の変更' }, () => {
  const r = run({ failStep: 1 });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls.split('\n').filter((l) => l.startsWith('CALL')).length, 1);
});

test('鍵の受け渡しの file が VPS に作られていたら NG', { skip: !clean && '写す file に未 commit の変更' }, () => {
  const r = run({ handoff: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NG VPS の ~\/\.e-nexus-handoff に file がある/);
});

test('引数の形が違えば ssh を呼ばない', () => {
  const r = run({ extra: ['--bogus'] });
  assert.equal(r.status, 2);
  assert.equal(r.calls, '');
});
