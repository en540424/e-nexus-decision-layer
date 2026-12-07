/**
 * vps-apply.sh の受け口の更新を通しで動かす（2026-12-07・独立監査の「通しの試験が無い」への答え）。
 * 一時フォルダに作り物の /opt・/etc・/var/lib と作り物の install.sh を置き、id・getent・stat・flock・systemctl・curl・sleep を差し替えた PATH で
 * 本物の vps-apply.sh と intake-guard.sh を動かす。作り物の install.sh は FAKE_* で失敗・中断・再起動しない等を起こす。
 * VPS・ssh・root・本物の systemd には触らない。鍵・id は作り物。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const H = (c) => c.repeat(64);
const CHANNEL_KEY = 'd'.repeat(64);

function world({ bundled = '// intake v2\n', installed = '// intake v1 (old)\n', unitLink = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'vps-apply-e2e-'));
  const p = (...a) => path.join(root, ...a);
  for (const d of ['src/deploy/vps-task-intake', 'src/deploy/vps-heartbeat', 'src/scripts/lib/task-hub', 'opt/app/deploy/vps-task-intake', 'opt/app/scripts/lib/task-hub', 'etc/e-nexus', 'etc/systemd', 'var/state', 'maint', 'home', 'stub', 'bin']) mkdirSync(p(d), { recursive: true });
  for (const f of ['vps-apply.sh', 'intake-guard.sh']) copyFileSync(path.join(REPO, 'deploy/vps-task-intake', f), p('src/deploy/vps-task-intake', f));
  writeFileSync(p('src/deploy/vps-task-intake/intake.mjs'), bundled);
  // 作り物の install.sh（本物と同じ引数・同じ file を書き換え、最後に再起動する。FAKE_* で失敗させる）
  writeFileSync(p('src/deploy/vps-task-intake/install.sh'), `#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
N="$IG_NODE"
edit() { "$N" -e "$1" "$IG_SOURCES" "\${@:2}"; }
restart() { [ "\${FAKE_NO_RESTART:-}" = 1 ] || systemctl restart e-nexus-task-intake.service; }
case "\${1:-}" in
  '') cp "$HERE/intake.mjs" "$IG_APP/deploy/vps-task-intake/intake.mjs"; printf '// wire v2\\n' > "$IG_APP/scripts/lib/task-hub/wire.mjs"; printf '[Unit]\\n# v2\\n' > "$IG_UNIT_FILE"
      [ "\${FAKE_LOCK_DIR:-}" != 1 ] || { chmod 444 "$IG_APP/scripts/lib/task-hub/wire.mjs"; chmod 555 "$IG_APP/scripts/lib/task-hub"; }
      restart; [ "\${FAKE_SIG:-}" = "" ] || kill -"$FAKE_SIG" $PPID; [ "\${FAKE_INSTALL_FAIL:-}" != 1 ] || exit 1 ;;
  set-scope) edit 'const fs=require("fs");const[f,id,i]=process.argv.slice(1);const j=JSON.parse(fs.readFileSync(f,"utf8"));j[id].intents=i.split(",");fs.writeFileSync(f,JSON.stringify(j))' "$2" "$3"; echo "scope_updated=$2"; restart; [ "\${FAKE_SCOPE_FAIL:-}" != 1 ] || exit 1 ;;
  add-source) printf 'etk_%s\\n' "${H('e')}" > "$TASK_INTAKE_KEY_OUT"; edit 'const fs=require("fs");const[f,id,i]=process.argv.slice(1);const j=JSON.parse(fs.readFileSync(f,"utf8"));j[id]={key_sha256:"${H('f')}",intents:i.split(",")};fs.writeFileSync(f,JSON.stringify(j))' "$2" "$3"; restart; [ "\${FAKE_ADD_FAIL:-}" != 1 ] || exit 1 ;;
  remove-source) edit 'const fs=require("fs");const[f,id]=process.argv.slice(1);const j=JSON.parse(fs.readFileSync(f,"utf8"));delete j[id];fs.writeFileSync(f,JSON.stringify(j))' "$2"; echo "removed=$2"; restart; [ "\${FAKE_REMOVE_FAIL:-}" != 1 ] || exit 1 ;;
esac
`);
  writeFileSync(p('opt/app/deploy/vps-task-intake/intake.mjs'), installed);
  writeFileSync(p('opt/app/scripts/lib/task-hub/wire.mjs'), '// wire v1\n');
  const sources = { 'duet-commander': { key_sha256: H('a'), intents: ['status.query'], businesses: ['biz-a'] }, 'grok-commander': { key_sha256: H('b'), intents: ['task.status'] } };
  writeFileSync(p('etc/e-nexus/sources.json'), JSON.stringify(sources));
  chmodSync(p('etc/e-nexus/sources.json'), 0o640);
  if (unitLink) { writeFileSync(p('etc/unit.real'), '[Unit]\n# v1\n'); symlinkSync(p('etc/unit.real'), p('etc/systemd/unit.service')); } else writeFileSync(p('etc/systemd/unit.service'), '[Unit]\n# v1\n');
  writeFileSync(p('etc/e-nexus/env'), `TASK_INTAKE_CHANNEL_KEY=${CHANNEL_KEY}\nTASK_INTAKE_PORT=8796\n`, { mode: 0o600 });
  writeFileSync(p('var/state/state.json'), '{"queue":["依頼 A"],"board":{"r1":"結果 1"}}');
  writeFileSync(p('stub/active'), '1');
  writeFileSync(p('stub/pid'), '100');
  const sh = (name, body) => { writeFileSync(p('bin', name), `#!/bin/bash\n${body}\n`); chmodSync(p('bin', name), 0o755); };
  const I = p('opt/app/deploy/vps-task-intake/intake.mjs');
  sh('id', `if [ "\${1:-}" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi`);
  sh('getent', `echo "$2:x:1:1::${p('home')}:/bin/bash"`);
  sh('stat', `if [ "$1" = -c ]; then /usr/bin/stat -f %Su "$3"; else exec /usr/bin/stat "$@"; fi`);
  sh('flock', 'exit 0');
  sh('sleep', ':');
  sh('systemctl', `
S="${p('stub')}"; echo "systemctl $*" >> "$S/calls"
case "$*" in *e-nexus-task-intake*) ;; *) [ "$1" = show ] && echo 0; exit 0 ;; esac
case "$1" in
  is-active) [ "$(cat "$S/active")" = 1 ] && ! grep -s DEAD "${I}" >/dev/null ;;
  show) cat "$S/pid" ;;
  stop) [ "\${STUB_INT_ON_STOP:-}" != 1 ] || kill -INT $PPID; echo 0 > "$S/active" ;;
  start|restart) echo 1 > "$S/active"; echo $(( $(cat "$S/pid") + 1 )) > "$S/pid" ;;
  daemon-reload) : ;;
esac`);
  // 戻した許可の設定から外す bot を外す node だけが失敗する node（再監査 N2 の再現）
  sh('node-drop-fails', `case "$2" in *"null,2"*) exit 1 ;; esac; exec "${process.execPath}" "$@"`);
  sh('curl', `if grep -s BROKEN "${I}" >/dev/null || [ "$(cat "${p('stub/active')}")" != 1 ]; then printf 000; exit 7; fi
case "$*" in *POST*) printf 401 ;; *) printf 404 ;; esac`);
  const env = {
    IG_APP: p('opt/app'), IG_SOURCES: p('etc/e-nexus/sources.json'), IG_UNIT_FILE: p('etc/systemd/unit.service'), IG_ENV: p('etc/e-nexus/env'),
    IG_MAINT_ROOT: p('maint'), IG_NODE: process.execPath, IG_WAIT_TRIES: '2', IG_STABLE_SEC: '0',
    PATH: `${p('bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  const run = (args, extra = {}) => spawnSync('/bin/bash', [p('src/deploy/vps-task-intake/vps-apply.sh'), '--handoff-owner', userInfo().username, '--handoff-dir', p('home/handoff'), ...args], { encoding: 'utf8', timeout: 30_000, env: { HOME: process.env.HOME, ...env, ...extra } });
  const read = (f) => readFileSync(f, 'utf8');
  const src = () => JSON.parse(read(env.IG_SOURCES));
  return { p, env, run, read, src, intake: I, close: () => { spawnSync('chmod', ['-R', 'u+w', root]); rmSync(root, { recursive: true, force: true }); } };
}
const DUET = ['--intake', '--source', 'duet-commander', '--intents', 'status.query,vault.search', '--businesses', 'biz-a'];
const unchanged = (w) => {
  assert.equal(w.read(w.p('var/state/state.json')), '{"queue":["依頼 A"],"board":{"r1":"結果 1"}}', '預かった依頼・結果は変えない');
  assert.match(w.read(w.env.IG_ENV), new RegExp(CHANNEL_KEY), 'channel の鍵の env は変えない');
};

test('通し・成功：新しい版と Duet の範囲が入り RESULT OK・Grok の鍵と範囲・預かった依頼・env は変わらない・前の版は退避に残り鍵は写さない', () => {
  const w = world();
  try {
    const r = w.run(DUET);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /RESULT OK/);
    assert.match(w.read(w.intake), /v2/);
    assert.deepEqual(w.src()['duet-commander'], { key_sha256: H('a'), intents: ['status.query', 'vault.search'], businesses: ['biz-a'] });
    assert.deepEqual(w.src()['grok-commander'], { key_sha256: H('b'), intents: ['task.status'] });
    unchanged(w);
    const [stamp] = readdirSync(w.p('maint')).filter((x) => !x.startsWith('.'));
    const saved = w.p('maint', stamp, 'intake');
    assert.match(w.read(path.join(saved, 'intake.mjs')), /v1/);
    for (const f of readdirSync(saved)) assert.ok(!w.read(path.join(saved, f)).includes(CHANNEL_KEY));
  } finally { w.close(); }
});

test('通し・新しい版が動かない：exit 1・RESULT なし・本体・wire・Duet の範囲・unit は前の版へ・Grok は変わらない・前の版は動いている', () => {
  const w = world({ bundled: '// intake v2 BROKEN\n' });
  try {
    const before = w.read(w.env.IG_SOURCES);
    const r = w.run(DUET);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout, /RESULT OK/);
    assert.match(r.stdout + r.stderr, /前の版は動いています/);
    assert.match(w.read(w.intake), /v1 \(old\)/);
    assert.match(w.read(w.p('opt/app/scripts/lib/task-hub/wire.mjs')), /v1/);
    assert.match(w.read(w.env.IG_UNIT_FILE), /v1/);
    assert.equal(w.read(w.env.IG_SOURCES), before);
    unchanged(w);
  } finally { w.close(); }
});

test('通し・外し（remove-source）が失敗：戻しても外した bot は外したまま（漏れた鍵を生き返らせない）・Duet は残る', () => {
  const w = world();
  try {
    const r = w.run(['--remove-source', 'grok-commander'], { FAKE_REMOVE_FAIL: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /外す bot grok-commander は外したまま/);
    assert.equal(w.src()['grok-commander'], undefined);
    assert.deepEqual(w.src()['duet-commander'].key_sha256, H('a'));
    unchanged(w);
  } finally { w.close(); }
});

test('通し・足し（add-source）が失敗：許可の設定は前へ戻り、作った鍵の受け渡しの file は消す', () => {
  const w = world();
  try {
    const r = w.run(['--source', 'new-bot', '--intents', 'status.query'], { FAKE_ADD_FAIL: '1' });
    assert.equal(r.status, 1);
    assert.equal(w.src()['new-bot'], undefined);
    assert.equal(existsSync(w.p('home/handoff/bot-new-bot.key')), false);
  } finally { w.close(); }
});

test('通し・戻しの途中で file を戻せない：「一部を戻せませんでした」と言い、成功とは言わない', () => {
  const w = world();
  try {
    const r = w.run(['--intake'], { FAKE_LOCK_DIR: '1', FAKE_INSTALL_FAIL: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /wire\.mjs を戻せませんでした/);
    assert.match(r.stdout + r.stderr, /一部の file を戻せませんでした/);
    assert.doesNotMatch(r.stdout + r.stderr, /前の版は動いています/);
  } finally { w.close(); }
});

test('通し・中断（Ctrl-C）：前の版へ戻して exit 1／接続が切れた（HUP）：止まらずに続け、出力は保守のフォルダの apply.log へ', () => {
  const a = world();
  try {
    const r = a.run(DUET, { FAKE_SIG: 'INT' });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /中断されました/);
    assert.match(a.read(a.intake), /v1 \(old\)/);
  } finally { a.close(); }
  const b = world();
  try {
    const r = b.run(DUET, { FAKE_SIG: 'HUP' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const [stamp] = readdirSync(b.p('maint')).filter((x) => !x.startsWith('.'));
    assert.match(b.read(b.p('maint', stamp, 'apply.log')), /RESULT OK/);
    assert.match(b.read(b.intake), /v2/);
  } finally { b.close(); }
});

test('通し・再起動しなかった（前と同じ PID）は新しい版が動いていないとみなして戻す／symlink は始める前に止める／何も変えない回は戻さない', () => {
  const a = world();
  try {
    const r = a.run(['--intake'], { FAKE_NO_RESTART: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /前と同じ PID/);
    assert.match(a.read(a.intake), /v1 \(old\)/);
  } finally { a.close(); }
  const b = world({ unitLink: true });
  try {
    const r = b.run(DUET);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /symlink（何も変えていません/);
    assert.match(b.read(b.intake), /v1 \(old\)/);
    assert.equal(b.src()['duet-commander'].intents.length, 1);
  } finally { b.close(); }
  const c = world({ installed: '// intake v1 BROKEN already\n' });
  try {
    const r = c.run(['--remove-source', 'nobody']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /登録されていない（何もしていない）/);
    assert.doesNotMatch(r.stdout + r.stderr, /前の版へ戻します/);
  } finally { c.close(); }
});

test('再監査の回帰：戻しの途中の 2 度目の Ctrl-C では止まらない（前の版へ戻しきる）／外す bot を戻した許可の設定から外せない時は受け口を止めたまま（鍵を生き返らせない）', () => {
  const a = world();
  try {
    const r = a.run(['--intake'], { FAKE_INSTALL_FAIL: '1', STUB_INT_ON_STOP: '1' });
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /戻しの途中は中断できません/);
    assert.match(out, /前の版は動いています/);
    assert.match(a.read(a.intake), /v1 \(old\)/);
    assert.match(a.read(a.p('opt/app/scripts/lib/task-hub/wire.mjs')), /v1/);
    assert.match(a.read(a.env.IG_UNIT_FILE), /v1/);
    const [stamp] = readdirSync(a.p('maint')).filter((x) => !x.startsWith('.'));
    assert.match(a.read(a.p('maint', stamp, 'apply.log')), /前の版は動いています/, '戻しの出力は保守のフォルダの log にも残る');
  } finally { a.close(); }
  const h = world();
  try {
    // 切断（HUP）の後に失敗：log へは 1 回だけ（2 重に書かない・再監査 R1）
    const r = h.run(['--intake'], { FAKE_SIG: 'HUP', FAKE_INSTALL_FAIL: '1' });
    assert.equal(r.status, 1);
    const [stamp] = readdirSync(h.p('maint')).filter((x) => !x.startsWith('.'));
    const log = h.read(h.p('maint', stamp, 'apply.log'));
    assert.equal(log.split('前の版は動いています').length - 1, 1, log);
    assert.match(h.read(h.intake), /v1 \(old\)/);
  } finally { h.close(); }
  const b = world();
  try {
    const r = b.run(['--remove-source', 'grok-commander'], { FAKE_REMOVE_FAIL: '1', IG_NODE: b.p('bin', 'node-drop-fails') });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /受け口は止めたままです/);
    assert.equal(b.read(b.p('stub/active')).trim(), '0', '受け口は止まったまま');
    assert.doesNotMatch(r.stdout + r.stderr, /前の版は動いています/);
  } finally { b.close(); }
});
