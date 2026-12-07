/**
 * VPS の受け口の更新の退避と自動の戻し（2026-12-07・deploy/vps-task-intake/intake-guard.sh・vps-apply.sh）。
 * 一時フォルダに作り物の /opt・/etc・/var/lib を置き、systemctl・curl・sleep を差し替えた PATH で intake-guard.sh を実際に動かす。
 * 差し替えの curl・systemctl は「入っている intake.mjs の中身」で答えを変える（BROKEN＝待ち受けない・CRASHLOOP＝PID が変わり続ける）。
 * VPS・ssh・root・本物の systemd には触らない。鍵は作り物。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(REPO, 'deploy/vps-task-intake/intake-guard.sh');
const FAKE_CHANNEL_KEY = 'c'.repeat(64);

function world({ prev = true, unitBefore = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'intake-guard-'));
  const p = (...a) => path.join(root, ...a);
  const app = p('opt/e-nexus-task-intake');
  const env = {
    IG_APP: app,
    IG_SOURCES: p('etc/e-nexus/task-intake-sources.json'),
    IG_UNIT_FILE: p('etc/systemd/system/e-nexus-task-intake.service'),
    IG_ENV: p('etc/e-nexus/task-intake.env'),
    IG_WAIT_TRIES: '2',
    IG_STABLE_SEC: '0',
    STUB_STATE: p('stub'),
  };
  for (const d of ['opt/e-nexus-task-intake/deploy/vps-task-intake', 'opt/e-nexus-task-intake/scripts/lib/task-hub', 'etc/e-nexus', 'etc/systemd/system', 'var/lib/e-nexus-task-intake', 'var/lib/e-nexus-maint', 'stub', 'bin']) mkdirSync(p(d), { recursive: true });
  const intake = path.join(app, 'deploy/vps-task-intake/intake.mjs');
  const wire = path.join(app, 'scripts/lib/task-hub/wire.mjs');
  if (prev) {
    writeFileSync(intake, '// intake v1 (old)\n');
    writeFileSync(wire, '// wire v1\n');
    writeFileSync(env.IG_SOURCES, JSON.stringify({ 'duet-commander': { key_sha256: 'a'.repeat(64), intents: ['status.query'] }, 'grok-commander': { key_sha256: 'b'.repeat(64), intents: ['task.status'] } }));
    chmodSync(env.IG_SOURCES, 0o640);
    if (unitBefore) writeFileSync(env.IG_UNIT_FILE, '[Unit]\n# v1\n');
  }
  writeFileSync(env.IG_ENV, `TASK_INTAKE_CHANNEL_KEY=${FAKE_CHANNEL_KEY}\nTASK_INTAKE_PORT=8796\n`, { mode: 0o600 });
  writeFileSync(p('var/lib/e-nexus-task-intake/state.json'), '{"queue":["依頼 A"],"board":{"r1":"結果 1"}}');
  writeFileSync(p('stub/active'), '1');
  writeFileSync(p('stub/pid'), '100');
  // 差し替えの systemctl・curl・sleep（入っている intake.mjs の中身で答えを変える）
  const sh = (name, body) => { writeFileSync(p('bin', name), `#!/bin/bash\n${body}\n`); chmodSync(p('bin', name), 0o755); };
  sh('systemctl', `
S="$STUB_STATE"; echo "systemctl $*" >> "$S/calls"
I="${app}/deploy/vps-task-intake/intake.mjs"
case "$1" in
  is-active) [ "$(cat "$S/active")" = 1 ] && ! grep -s DEAD "$I" >/dev/null ;;
  show) if grep -s CRASHLOOP "$I" >/dev/null; then n=$(( $(cat "$S/pid") + 1 )); echo $n > "$S/pid"; fi; cat "$S/pid" ;;
  stop) echo 0 > "$S/active" ;;
  start|restart) echo 1 > "$S/active"; echo $(( $(cat "$S/pid") + 1 )) > "$S/pid" ;;
  daemon-reload) : ;;
  *) exit 1 ;;
esac`);
  sh('curl', `
I="${app}/deploy/vps-task-intake/intake.mjs"
if grep -s BROKEN "$I" >/dev/null || [ "$(cat "$STUB_STATE/active")" != 1 ]; then printf 000; exit 7; fi
case "$*" in *POST*) printf 401 ;; *) printf 404 ;; esac`);
  sh('sleep', ':');
  const run = (script) => spawnSync('/bin/bash', ['-c', `set -euo pipefail; . "${GUARD}"; ${script}`], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...env, PATH: `${p('bin')}:/usr/bin:/bin:/usr/sbin:/sbin` } });
  const maint = p('var/lib/e-nexus-maint/20261207T000000Z');
  const read = (f) => readFileSync(f, 'utf8');
  return { root, p, env, intake, wire, maint, run, read, calls: () => (existsSync(p('stub/calls')) ? read(p('stub/calls')) : ''), close: () => rmSync(root, { recursive: true, force: true }) };
}

/** 更新の模擬（install.sh と set-scope がする書き換え：本体・wire・許可の設定・unit） */
const update = (w, body) => `printf '${body}\\n' > "${w.intake}"; printf '// wire v2\\n' > "${w.wire}"; printf '{"duet-commander":{"key_sha256":"${'a'.repeat(64)}","intents":["status.query","vault.search"]},"grok-commander":{"key_sha256":"${'b'.repeat(64)}","intents":["task.status"]}}' > "${w.env.IG_SOURCES}"; printf '[Unit]\\n# v2\\n' > "${w.env.IG_UNIT_FILE}"`;

test('成功：新しい版が確かめに通れば新しい版のまま・前の版は退避に残る（本体・許可の設定・unit だけ。env の鍵・預かった依頼は写さない）', () => {
  const w = world();
  try {
    const r = w.run(`ig_backup "${w.maint}"; ${update(w, '// intake v2 (new)')}; ig_verify && echo VERIFIED`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /VERIFIED/);
    assert.match(w.read(w.intake), /v2/);
    const saved = path.join(w.maint, 'intake');
    assert.deepEqual(readdirSync(saved).sort(), ['intake.mjs', 'manifest', 'sources.json', 'unit.service', 'wire.mjs']);
    assert.match(w.read(path.join(saved, 'intake.mjs')), /v1/);
    assert.equal(statSync(saved).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(saved, 'sources.json')).mode & 0o777, 0o640, 'cp -p で mode もそのまま');
    for (const f of readdirSync(saved)) assert.ok(!w.read(path.join(saved, f)).includes(FAKE_CHANNEL_KEY), `channel の鍵を写さない：${f}`);
  } finally { w.close(); }
});

for (const [label, body] of [['待ち受けない（BROKEN）', '// intake v2 BROKEN'], ['起動し直し続ける（CRASHLOOP）', '// intake v2 CRASHLOOP'], ['active にならない（DEAD）', '// intake v2 DEAD']]) {
  test(`失敗：新しい版が${label} → 自動で前の版（本体・wire・許可の設定・unit）へ戻し、前の版が動く・預かった依頼・env の鍵・Grok の設定は変わらない`, () => {
    const w = world();
    try {
      const stateBefore = w.read(w.p('var/lib/e-nexus-task-intake/state.json'));
      const envBefore = w.read(w.env.IG_ENV);
      const sourcesBefore = w.read(w.env.IG_SOURCES);
      const r = w.run(`ig_backup "${w.maint}"; ${update(w, body)}; if ig_verify; then echo KEPT; else ig_rollback || echo ROLLED_BACK; fi`);
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /KEPT/);
      assert.match(r.stdout, /ROLLED_BACK/);
      assert.match(r.stderr, /前の版は動いています/);
      assert.match(w.read(w.intake), /v1 \(old\)/);
      assert.match(w.read(w.wire), /v1/);
      assert.equal(w.read(w.env.IG_SOURCES), sourcesBefore, '許可の設定（Duet と Grok の鍵の hash・intents）は前のまま');
      assert.equal(statSync(w.env.IG_SOURCES).mode & 0o777, 0o640);
      assert.match(w.read(w.env.IG_UNIT_FILE), /v1/);
      assert.equal(w.read(w.p('var/lib/e-nexus-task-intake/state.json')), stateBefore, '預かった依頼・結果の板は戻さない（変えない）');
      assert.equal(w.read(w.env.IG_ENV), envBefore, 'channel の鍵の env は変えない');
      const calls = w.calls();
      assert.ok(calls.indexOf('systemctl stop e-nexus-task-intake.service') < calls.indexOf('systemctl daemon-reload'));
      assert.ok(calls.indexOf('systemctl daemon-reload') < calls.lastIndexOf('systemctl start e-nexus-task-intake.service'));
      for (const l of calls.trim().split('\n')) assert.match(l, /^systemctl (is-active --quiet|show -p MainPID --value|stop|start|daemon-reload)( e-nexus-task-intake\.service)?$/, `受け口の unit 以外に触らない：${l}`);
    } finally { w.close(); }
  });
}

test('失敗：前の版も動かない時は「戻したが動いていない」と言う（黙って OK にしない）', () => {
  const w = world();
  try {
    writeFileSync(w.intake, '// intake v1 BROKEN too\n');
    const r = w.run(`ig_backup "${w.maint}"; ${update(w, '// intake v2 BROKEN')}; ig_verify || ig_rollback || echo FAILED`);
    assert.match(r.stdout, /FAILED/);
    assert.match(r.stderr, /前の版へ戻しましたが動いていません/);
    assert.match(w.read(w.intake), /v1 BROKEN too/);
  } finally { w.close(); }
});

test('更新で新しくできた file（前は無かった unit）は戻す時に消す・初めての install は退避しない（戻す先が無いと言い、何も消さない）', () => {
  const w = world({ unitBefore: false });
  try {
    const r = w.run(`ig_backup "${w.maint}"; ${update(w, '// intake v2 BROKEN')}; ig_verify || ig_rollback || echo DONE`);
    assert.match(r.stdout, /DONE/);
    assert.equal(existsSync(w.env.IG_UNIT_FILE), false);
    assert.match(w.read(path.join(w.maint, 'intake', 'manifest')), /absent\tunit\.service/);
  } finally { w.close(); }
  const f = world({ prev: false });
  try {
    const r = f.run(`ig_backup "${f.maint}"; printf '// v2 BROKEN\\n' > "${f.intake}"; ig_verify || ig_rollback || echo NOPREV`);
    assert.match(r.stdout, /初めての install/);
    assert.match(r.stdout, /NOPREV/);
    assert.match(r.stderr, /戻す先が無い/);
    assert.equal(existsSync(path.join(f.maint, 'intake')), false);
    assert.match(f.read(f.intake), /v2/, '初めての install では何も消さない');
  } finally { f.close(); }
});

test('vps-apply.sh の配線：受け口を触る回は変える前に退避・install／set-scope／add-source／remove-source と最後の確かめの失敗は全部 intake_fail（戻す）・最後の確かめは既存の service の比べより先', () => {
  const apply = readFileSync(path.join(REPO, 'deploy/vps-task-intake/vps-apply.sh'), 'utf8');
  assert.match(apply, /\. "\$HERE\/intake-guard\.sh"/);
  const backupAt = apply.indexOf('ig_backup "$MAINT"');
  assert.ok(backupAt > 0);
  const installs = [...apply.matchAll(/^.*install\.sh".*$/gm)].map((m) => ({ line: m[0], at: m.index }));
  assert.equal(installs.length, 4, installs.map((x) => x.line).join('\n'));
  for (const i of installs) {
    assert.ok(i.at > backupAt, `退避の後：${i.line}`);
    assert.match(i.line, /\|\| intake_fail "/, `失敗で戻す：${i.line}`);
  }
  const verifyAt = apply.indexOf('ig_verify || intake_fail');
  assert.ok(verifyAt > installs.at(-1).at && verifyAt < apply.indexOf('AFTER="$(pids)"'));
  assert.match(apply, /intake_fail\(\) \{[\s\S]*?ig_rollback \|\| true[\s\S]*?rm -f "\$new_bot"[\s\S]*?exit 1\n\}/, '戻した後は必ず exit 1・この回で作った bot の鍵の受け渡しの file は消す');
  // 退避と戻しは受け口の unit だけを止める・起こす（heartbeat・既存の service に触らない）
  const guard = readFileSync(GUARD, 'utf8');
  const targets = [...guard.matchAll(/systemctl\s+(restart|stop|start|reload|disable|enable)\s+(\S+)/g)].map((m) => m[2]);
  assert.ok(targets.length > 0 && targets.every((u) => u === '"$IG_UNIT"'), targets.join(','));
  const code = guard.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /cp[^\n]*IG_ENV|var\/lib\/e-nexus-task-intake/, 'env（channel の鍵）と預かった依頼は写さない・戻さない');
  assert.doesNotMatch(code.replace(/^IG_ENV=.*$/m, ''), /task-intake\.env/, 'env は port を読むだけ（既定の path の 1 行のほかに出てこない）');
  assert.equal(spawnSync('/bin/bash', ['-n', GUARD], { timeout: 10_000 }).status, 0);
});
