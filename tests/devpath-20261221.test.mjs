// 開発用の道の受け口（scripts/devpath-receive.mjs）を、偽の T7（temp）で確かめる（2026-12-21）。ssh は使わない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { utimesSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle, parseRelPath, cleanSegment, loadLayout, resolveConfig, sweepStale } from '../scripts/devpath-receive.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/devpath-receive.mjs');
const layout = loadLayout();
const sha = (b) => createHash('sha256').update(b).digest('hex');

function fake({ envExtra = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'devpath-'));
  const t7 = path.join(dir, 'T7');
  for (const d of layout.dirs) mkdirSync(path.join(t7, d.path.normalize('NFC')), { recursive: true });
  const env = { EDL_DEVPATH_TEST: '1', EDL_DEVPATH_T7_ROOT: t7, EDL_DEVPATH_STATE_DIR: path.join(dir, 'state'), EDL_DEVPATH_GIT_BASE: path.join(dir, 'git'), EDL_DEVPATH_MIN_FREE_BYTES: '0', ...envExtra };
  const run = (cmd, body = '', pc = 'laptop-a') => handle({ cmd, pc, stdin: [Buffer.from(body)], env, layout }).then((r) => r.result);
  return { dir, t7, env, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const dev = (t7) => path.join(t7, '02_E-NEXUS', '01_開発');

test('put：決まった置き場へ書く・sha256 と大きさを返す・temp は残らない', async () => {
  const f = fake();
  const r = await f.run('put dev-e-nexus app/2026-12/shot.png', 'hello');
  assert.deepEqual([r.ok, r.code, r.size, r.sha256], [true, 'stored', 5, sha('hello')]);
  assert.equal(readFileSync(path.join(dev(f.t7), 'app', '2026-12', 'shot.png'), 'utf8'), 'hello');
  assert.deepEqual(readdirSync(path.join(f.t7, '.enexus-t7', 'devpath-staging')), []);
  const a = readFileSync(path.join(f.dir, 'state', 'audit.jsonl'), 'utf8');
  assert.match(a, /"verb":"put"/); assert.doesNotMatch(a, /hello|shot\.png/);
  f.done();
});

test('area の対応：dev-e-step／dev-ai／laptop-backup は --pc の名前の下', async () => {
  const f = fake();
  assert.equal((await f.run('put dev-e-step a/b.txt', 'x')).ok, true);
  assert.equal((await f.run('put dev-ai a/b.txt', 'x')).ok, true);
  assert.equal((await f.run('put laptop-backup 2026-12-21.tgz', 'x', 'pc-one')).ok, true);
  assert.ok(existsSync(path.join(f.t7, '01_E-STEP', '01_開発', 'a', 'b.txt')));
  assert.ok(existsSync(path.join(f.t7, '03_AI基盤', '01_開発', 'a', 'b.txt')));
  assert.ok(existsSync(path.join(f.t7, '03_AI基盤', '02_ノートPCの控え', 'pc-one', '2026-12-21.tgz')));
  // クライアントが他の PC のフォルダを名乗っても --pc の下に入る（path の頭の pc 名は 1 段の普通のフォルダ）
  const r = await f.run('put laptop-backup pc-two/x.tgz', 'x', 'pc-one');
  assert.equal(r.path, 'pc-one/pc-two/x.tgz');
  assert.equal(existsSync(path.join(f.t7, '03_AI基盤', '02_ノートPCの控え', 'pc-two')), false);
  assert.equal((await f.run('put laptop-backup ../pc-two/x.tgz', 'x', 'pc-one')).code, 'bad_path');
  assert.equal((await f.run('put nowhere a.txt', 'x')).code, 'bad_area');
  assert.equal((await f.run('put dev-ai a.txt', 'x', 'Bad PC')).code, 'bad_pc');
  f.done();
});

test('上書きしない：同じ名前は exists で、元の中身のまま・何も残さない', async () => {
  const f = fake();
  await f.run('put dev-ai a/x.txt', 'first');
  const r = await f.run('put dev-ai a/x.txt', 'second');
  assert.equal(r.code, 'exists');
  assert.equal(readFileSync(path.join(f.t7, '03_AI基盤', '01_開発', 'a', 'x.txt'), 'utf8'), 'first');
  assert.deepEqual(readdirSync(path.join(f.t7, '.enexus-t7', 'devpath-staging')), []);
  // フォルダと同じ名前のファイルも拒否
  assert.equal((await f.run('put dev-ai a', 'z')).code, 'exists');
  f.done();
});

test('path の検査：.. ・空・先頭の点・5 段・禁止文字・制御・ゼロ幅・bidi・長さ', async () => {
  const bad = ['..', 'a/../b', 'a//b', '/abs', '.hidden', 'a/.b', 'a/b/c/d/e', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\\b',
    'a​b', 'a‮b', 'a\u0007b', 'a\nb', 'x '.repeat(1) + ' ', 'trail.', 'a'.repeat(121), '', '.'];
  for (const p of bad) assert.equal(parseRelPath(p), null, JSON.stringify(p));
  assert.deepEqual(parseRelPath('a/b/c/d.png'), ['a', 'b', 'c', 'd.png']);
  assert.equal(cleanSegment('a'.repeat(120)), 'a'.repeat(120));
  assert.equal(cleanSegment('Screenshot 2026-12-21 at 10.00.png'), 'Screenshot 2026-12-21 at 10.00.png');
  const f = fake();
  assert.equal((await f.run('put dev-ai ../../etc/x', 'x')).code, 'bad_path');
  assert.equal((await f.run('put dev-ai a\nput dev-ai b', 'x')).code, 'not_allowed');
  f.done();
});

test('symlink が途中にあれば拒否（領域の外へ書かない）', async () => {
  const f = fake();
  const outside = path.join(f.dir, 'outside'); mkdirSync(outside);
  symlinkSync(outside, path.join(dev(f.t7), 'link'));
  assert.equal((await f.run('put dev-e-nexus link/x.txt', 'x')).code, 'path_blocked');
  assert.deepEqual(readdirSync(outside), []);
  // 置き場そのものが symlink
  rmSync(path.join(f.t7, '03_AI基盤', '01_開発'), { recursive: true });
  symlinkSync(outside, path.join(f.t7, '03_AI基盤', '01_開発'));
  assert.equal((await f.run('put dev-ai x.txt', 'x')).code, 'path_blocked');
  assert.deepEqual(readdirSync(outside), []);
  // 最後の名前が symlink（行き先が無くても exists）
  symlinkSync(path.join(f.dir, 'nonexist'), path.join(dev(f.t7), 'dangling'));
  assert.equal((await f.run('put dev-e-nexus dangling', 'x')).code, 'exists');
  // フォルダでない物が途中にある
  writeFileSync(path.join(dev(f.t7), 'afile'), 'x');
  assert.equal((await f.run('put dev-e-nexus afile/x', 'x')).code, 'path_blocked');
  f.done();
});

test('NFC と NFD：NFD で既にあるフォルダ・ファイルを NFC の名前でも同じ物として扱う', async () => {
  const f = fake();
  const nfd = 'ぱ'.normalize('NFD'); const nfc = 'ぱ'.normalize('NFC');
  assert.notEqual(nfd, nfc);
  mkdirSync(path.join(dev(f.t7), `${nfd}app`));
  writeFileSync(path.join(dev(f.t7), `${nfd}app`, `${nfd}.txt`), 'old');
  const r = await f.run(`put dev-e-nexus ${nfc}app/${nfc}.txt`, 'new');
  assert.equal(r.code, 'exists');
  const r2 = await f.run(`put dev-e-nexus ${nfc}app/${nfc}2.txt`, 'new');
  assert.equal(r2.ok, true);
  assert.deepEqual(readdirSync(dev(f.t7)).filter((n) => n.normalize('NFC') === `${nfc}app`).length, 1);
  assert.equal(cleanSegment(`${nfd}x`), `${nfc}x`);
  f.done();
});

test('大きさの上限と空き：too_large／no_space・途中まで書いた物は消える', async () => {
  const f = fake({ envExtra: { EDL_DEVPATH_MAX_BYTES: '10' } });
  const r = await f.run('put dev-ai big.bin', 'x'.repeat(11));
  assert.equal(r.code, 'too_large');
  assert.equal(existsSync(path.join(f.t7, '03_AI基盤', '01_開発', 'big.bin')), false);
  assert.deepEqual(readdirSync(path.join(f.t7, '.enexus-t7', 'devpath-staging')), []);
  assert.equal((await f.run('put dev-ai ok.bin', 'x'.repeat(10))).ok, true);
  f.done();
  const g = fake({ envExtra: { EDL_DEVPATH_MIN_FREE_BYTES: String(2 ** 60) } });
  assert.equal((await g.run('put dev-ai a.bin', 'x')).code, 'no_space');
  g.done();
});

test('putv：大きさ・sha256 が合う時だけ置く', async () => {
  const f = fake();
  assert.equal((await f.run(`putv dev-ai 3 ${sha('abc')} a.txt`, 'abc')).ok, true);
  assert.equal((await f.run(`putv dev-ai 3 ${sha('abd')} b.txt`, 'abc')).code, 'hash_mismatch');
  assert.equal((await f.run(`putv dev-ai 9 ${sha('abc')} c.txt`, 'abc')).code, 'size_mismatch');
  assert.equal(existsSync(path.join(f.t7, '03_AI基盤', '01_開発', 'b.txt')), false);
  assert.deepEqual(readdirSync(path.join(f.t7, '.enexus-t7', 'devpath-staging')), []);
  f.done();
});

test('T7 が付いていない：t7_missing（ping は t7:false）', async () => {
  const f = fake();
  rmSync(f.t7, { recursive: true });
  assert.equal((await f.run('put dev-ai a.txt', 'x')).code, 't7_missing');
  const p = await f.run('ping');
  assert.deepEqual([p.ok, p.t7], [true, false]);
  f.done();
});

test('ping：付いていれば t7:true と空き', async () => {
  const f = fake();
  const p = await f.run('ping');
  assert.equal(p.t7, true); assert.equal(typeof p.free_gib, 'number');
  f.done();
});

test('知らない動詞・shell の記号は not_allowed（何も実行しない）', async () => {
  const f = fake();
  for (const c of ['', 'sh', 'bash -c id', 'ls', 'scp -t /tmp', 'sftp', 'ping; id', 'ping x', 'put', 'put dev-ai', 'git-pull', 'git-pull ../x', 'git-pull a b', 'rm -rf /', 'put  dev-ai x', 'internal-sftp']) {
    const r = await f.run(c);
    assert.equal(r.ok, false, c); assert.equal(r.code === 'not_allowed' || r.code === 'bad_area' || r.code === 'bad_path', true, `${c} → ${r.code}`);
  }
  f.done();
});

test('git-pull：許可した repo だけ・--ff-only・不許可は動かさない', async () => {
  const f = fake();
  const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.x' } });
  const origin = path.join(f.dir, 'origin'); mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main'); writeFileSync(path.join(origin, 'a'), '1'); git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', '1');
  mkdirSync(path.join(f.dir, 'git'));
  git(f.dir, 'clone', '-q', origin, path.join(f.dir, 'git', 'en-sns-hub'));
  writeFileSync(path.join(origin, 'a'), '2'); git(origin, 'commit', '-q', '-am', '2');
  assert.equal((await f.run('git-pull en-sns-hub')).code, 'pulled');
  assert.equal(readFileSync(path.join(f.dir, 'git', 'en-sns-hub', 'a'), 'utf8'), '2');
  assert.equal((await f.run('git-pull en-sns-hub')).code, 'up_to_date');
  assert.equal((await f.run('git-pull some-other-repo')).code, 'not_allowed');
  assert.equal((await f.run('git-pull en-generate-hub')).code, 'repo_missing');
  // 分岐した repo は ff できず失敗（reset・merge はしない）
  const local = path.join(f.dir, 'git', 'en-sns-hub');
  writeFileSync(path.join(local, 'b'), 'l'); git(local, 'add', '.'); git(local, 'commit', '-q', '-m', 'local');
  writeFileSync(path.join(origin, 'a'), '3'); git(origin, 'commit', '-q', '-am', '3');
  const head = git(local, 'rev-parse', 'HEAD').stdout;
  assert.equal((await f.run('git-pull en-sns-hub')).code, 'git_failed');
  assert.equal(git(local, 'rev-parse', 'HEAD').stdout, head);
  f.done();
});

test('試験用の差し替えは EDL_DEVPATH_TEST=1 が無ければ効かない（本番の置き場は変えられない）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'devpath-env-'));
  const evil = { EDL_DEVPATH_T7_ROOT: dir, EDL_DEVPATH_STATE_DIR: path.join(dir, 'st'), EDL_DEVPATH_GIT_BASE: dir, EDL_DEVPATH_MAX_BYTES: '1', EDL_DEVPATH_MIN_FREE_BYTES: '0' };
  const cfg = resolveConfig(evil, layout);
  assert.equal(cfg.root, layout.volume);
  assert.equal(cfg.maxBytes, 20 * 1024 ** 3);
  assert.equal(cfg.minFree, 20 * 1024 ** 3);
  assert.notEqual(cfg.gitBase, dir);
  assert.notEqual(cfg.stateDir, path.join(dir, 'st'));
  assert.equal(resolveConfig({ ...evil, EDL_DEVPATH_TEST: '1' }, layout).root, dir);
  // 実行しても同じ（本物の T7 には触らない：disk に触れない命令だけ。HOME を temp にして監査の行き先も確かめる）
  const r = spawnSync('node', [SCRIPT, '--pc', 'laptop-a'], { input: '', encoding: 'utf8', env: { ...process.env, ...evil, HOME: dir, SSH_ORIGINAL_COMMAND: 'put dev-ai ../x' } });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).code, 'bad_path');
  assert.equal(existsSync(path.join(dir, 'st')), false);
  assert.equal(existsSync(path.join(dir, 'e-nexus-runtime', 'mac-runtime-state', 'devpath')), true);
  rmSync(dir, { recursive: true, force: true });
});

test('コマンドとして実行：SSH_ORIGINAL_COMMAND を読み JSON 1 行・exit コード', () => {
  const f = fake();
  const run = (cmd, input = '') => spawnSync('node', [SCRIPT, '--pc', 'laptop-a'], { input, encoding: 'utf8', env: { ...process.env, ...f.env, SSH_ORIGINAL_COMMAND: cmd } });
  const ok = run('put dev-e-nexus app/2026-12/a.txt', 'hi');
  assert.equal(ok.status, 0); assert.equal(ok.stdout.trim().split('\n').length, 1); assert.equal(JSON.parse(ok.stdout).code, 'stored');
  const ng = run('sh');
  assert.equal(ng.status, 1); assert.deepEqual(JSON.parse(ng.stdout), { ok: false, code: 'not_allowed' });
  assert.equal(spawnSync('node', [SCRIPT], { encoding: 'utf8', env: { ...process.env, ...f.env, SSH_ORIGINAL_COMMAND: 'ping' } }).status, 1); // --pc が無い
  assert.match(readFileSync(path.join(f.dir, 'state', 'audit.jsonl'), 'utf8'), /not_allowed/);
  assert.equal(lstatSync(path.join(f.dir, 'state')).isDirectory(), true);
  f.done();
});

// --- 見張り役と Mac 側の設定の script（HOME を temp にして、launchctl・ネットワークは使わない）

const CONNECT = path.join(ROOT, 'deploy/macos/connect-devpath.sh');
const SUPERVISE = path.join(ROOT, 'deploy/macos/devpath-supervise.sh');
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL5HBY9eRul7wgRLB6aXQD6yTk205yFc/iiAAKG7kili';

test('devpath-supervise.sh：子が落ちたら起こし直す・TERM で止まる', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'devpath-sup-'));
  const log = path.join(dir, 'runs');
  const p = spawn('bash', [SUPERVISE, 't', 'sh', '-c', `echo x >> ${log}; exit 3`], { env: { ...process.env, DEVPATH_BACKOFF_BASE: '1', DEVPATH_BACKOFF_MAX: '1' }, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 3500));
  p.kill('SIGTERM');
  const code = await new Promise((r) => p.on('exit', r));
  assert.equal(code, 0);
  assert.ok(readFileSync(log, 'utf8').trim().split('\n').length >= 2);
  rmSync(dir, { recursive: true, force: true });
});

test('connect-devpath.sh：--apply は専用 sshd の設定・plist を書き、--enroll は ed25519 の 1 行だけを command 付きで足す', { skip: process.platform !== 'darwin' }, () => {
  const home = mkdtempSync(path.join(tmpdir(), 'devpath-home-'));
  const run = (...a) => spawnSync('bash', [CONNECT, ...a], { encoding: 'utf8', env: { ...process.env, HOME: home, DEVPATH_LAUNCHCTL: '/usr/bin/true' }, cwd: ROOT });
  assert.equal(run().status, 1); // --vps-host が無い
  const plan = run('--vps-host', '192.0.2.10');
  assert.equal(plan.status, 0);
  assert.equal(existsSync(path.join(home, '.enexus')), false); // 見せるだけ
  assert.equal(run('--apply', '--vps-host', '192.0.2.10', '--yes').status, 0);
  const d = path.join(home, '.enexus', 'devpath');
  const cfg = readFileSync(path.join(d, 'sshd_config'), 'utf8');
  for (const l of ['ListenAddress 127.0.0.1', 'Port 22022', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitTTY no', 'AllowTcpForwarding no',
    'X11Forwarding no', 'AllowAgentForwarding no', 'PermitTunnel no', 'AllowStreamLocalForwarding no', 'PermitUserEnvironment no', 'UsePAM no']) assert.match(cfg, new RegExp(`^${l}$`, 'm'));
  assert.doesNotMatch(cfg, /ForceCommand/);
  assert.equal(lstatSync(d).mode & 0o777, 0o700);
  const tun = readFileSync(path.join(home, 'Library/LaunchAgents/com.e-nexus.devpath-tunnel.plist'), 'utf8');
  for (const s of ['<string>127.0.0.1:22022:127.0.0.1:22022</string>', 'ExitOnForwardFailure=yes', 'StrictHostKeyChecking=yes', '<key>KeepAlive</key>', 'devpath@192.0.2.10']) assert.ok(tun.includes(s), s);
  assert.ok(readFileSync(path.join(home, 'Library/LaunchAgents/com.e-nexus.devpath-sshd.plist'), 'utf8').includes('<string>/usr/sbin/sshd</string>'));
  // enroll：正しい鍵は通り、options の混入・別の種類の鍵・悪い名前は拒否
  assert.equal(run('--yes', '--enroll', 'lap-1', KEY).status, 0);
  const auth = readFileSync(path.join(d, 'authorized_keys'), 'utf8');
  assert.match(auth, /^restrict,command="[^"]+devpath-receive\.mjs --pc lap-1" ssh-ed25519 AAAA\S+\n$/);
  for (const [n, k] of [['lap-2', `command="x" ${KEY}`], ['lap-2', `${KEY} x",command="y`], ['lap-2', 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC'], ['Bad_Name', KEY.replace('IL5H', 'ILxH')], ['lap-1', KEY.replace('IL5H', 'ILxH')]]) {
    assert.notEqual(run('--yes', '--enroll', n, k).status, 0, `${n} ${k}`);
  }
  assert.equal(readFileSync(path.join(d, 'authorized_keys'), 'utf8'), auth);
  assert.equal(run('--yes', '--enroll', 'lap-3', KEY).status === 0, false); // 同じ鍵の二重登録
  assert.equal(run('--yes', '--unenroll', 'lap-1').status, 0);
  assert.equal(readFileSync(path.join(d, 'authorized_keys'), 'utf8'), '');
  assert.equal(run('--yes', '--remove').status, 0);
  assert.equal(existsSync(d), false);
  rmSync(home, { recursive: true, force: true });
});

test('T7 が読めない（macOS の許可が無い）：put も ping も固まらず t7_unreadable', async () => {
  const f = fake({ envExtra: { EDL_DEVPATH_FAKE_UNREADABLE: '1' } });
  assert.equal((await f.run('put dev-ai a.txt', 'x')).code, 't7_unreadable');
  const p = await f.run('ping');
  assert.deepEqual([p.ok, p.code, p.t7], [false, 't7_unreadable', true]);
  assert.equal(existsSync(path.join(f.t7, '.enexus-t7', 'devpath-staging')), false);
  f.done();
});

test('24 時間より古い .part だけ掃除する（新しい .part・ほかの名前は残す）', async () => {
  const f = fake();
  const st = path.join(f.t7, '.enexus-t7', 'devpath-staging'); mkdirSync(st, { recursive: true });
  for (const n of ['old.part', 'new.part', 'keep.txt']) writeFileSync(path.join(st, n), 'x');
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  utimesSync(path.join(st, 'old.part'), old, old); utimesSync(path.join(st, 'keep.txt'), old, old);
  assert.equal((await f.run('put dev-ai a.txt', 'x')).ok, true);
  assert.deepEqual(readdirSync(st).sort(), ['keep.txt', 'new.part']);
  sweepStale(path.join(f.dir, 'nonexistent')); // 無い所でも落ちない
  f.done();
});

test('ssh が切れた（SIGHUP）時は書きかけの temp を消す', async () => {
  const f = fake();
  const c = spawn('node', [SCRIPT, '--pc', 'laptop-a'], { env: { ...process.env, ...f.env, SSH_ORIGINAL_COMMAND: 'put dev-ai big.bin' }, stdio: ['pipe', 'ignore', 'ignore'] });
  c.stdin.write('partial');
  const st = path.join(f.t7, '.enexus-t7', 'devpath-staging');
  for (let i = 0; i < 50 && !(existsSync(st) && readdirSync(st).length); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(readdirSync(st).length, 1);
  c.kill('SIGHUP');
  await new Promise((r) => c.on('exit', r));
  assert.deepEqual(readdirSync(st), []);
  assert.equal(existsSync(path.join(f.t7, '03_AI基盤', '01_開発', 'big.bin')), false);
  f.done();
});

test('connect-devpath.sh --unenroll：node・repo の場所が変わっていても外せる', { skip: process.platform !== 'darwin' }, () => {
  const home = mkdtempSync(path.join(tmpdir(), 'devpath-home-'));
  const run = (...a) => spawnSync('bash', [CONNECT, ...a], { encoding: 'utf8', env: { ...process.env, HOME: home, DEVPATH_LAUNCHCTL: '/usr/bin/true' }, cwd: ROOT });
  assert.equal(run('--apply', '--vps-host', '192.0.2.10', '--yes').status, 0);
  assert.equal(run('--yes', '--enroll', 'lap-1', KEY).status, 0);
  const f = path.join(home, '.enexus', 'devpath', 'authorized_keys');
  writeFileSync(f, readFileSync(f, 'utf8').replace(/command="[^"]* --pc/, 'command="/old/node /old/repo/scripts/devpath-receive.mjs --pc'));
  assert.equal(run('--yes', '--unenroll', 'lap-1').status, 0);
  assert.equal(readFileSync(f, 'utf8'), '');
  rmSync(home, { recursive: true, force: true });
});
