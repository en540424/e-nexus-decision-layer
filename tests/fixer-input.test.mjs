/** 呼び出し元の stdin と、置き場の file を信じない */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, renameSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handle } from '../scripts/fixer-op.mjs';
import { makeEnv } from './fixer-helpers.mjs';

const plan = { op: 'plan', action: 'n8n.restart', source: 'duet', business: 'biz-a' };

test('変な stdin は JSON 1 つで断る', async (t) => {
  const env = makeEnv(t);
  const deep = `{"op":"last","x":${'['.repeat(100)}${']'.repeat(100)}}`;
  for (const [input, code] of [
    ['', 'bad_request'], ['null', 'bad_request'], ['[]', 'bad_request'], ['"x"', 'bad_request'], ['{', 'bad_request'], [deep, 'bad_request'],
    ['{"op":"last","__proto__":{"a":1}}', 'bad_request'], ['{"op":"last","a":{"constructor":1}}', 'bad_request'],
    ['{"op":"shell"}', 'unknown_op'], ['{"op":"__x"}', 'unknown_op'], ['{"op":["last"]}', 'unknown_op'], ['{"op":"toString"}', 'unknown_op'],
    ['{"op":"last","x":1}', 'bad_request'], ['{"op":"version","x":1}', 'bad_request'], ['{"op":"check","what":"all"}', 'bad_request'], ['{"op":"check","what":1}', 'bad_request'],
    ['{"op":"run","task":1,"proof":2}', 'bad_task'], ['{"op":"plan","action":5}', 'bad_request'],
    [JSON.stringify({ op: 'last', pad: 'x'.repeat(70_000) }), 'request_too_large'],
    [JSON.stringify({ op: 'plan', pad: 'x'.repeat(3 * 1024 * 1024) }), 'request_too_large'],
  ]) assert.equal((await env.send(input)).code, code, input.slice(0, 60));
  assert.equal((await handle(env.deps(), Readable.from([Buffer.from([0xff, 0xfe, 0x7b])]))).code, 'bad_request');
  // 大きい依頼は plan／check のひな形だけ
  const big = { ...plan, action: 'phone.deploy', templates: { manifest: { text: 'n', pad: 'x'.repeat(70_000) }, templates: {} } };
  assert.equal((await env.send(big)).code, 'planned');
});

test('遅い stdin は時間切れ', async (t) => {
  const env = makeEnv(t);
  const slow = new Readable({ read() {} });
  slow.push('{"op":');
  assert.equal((await handle(env.deps({ stdinTimeoutMs: 50 }), slow)).code, 'stdin_timeout');
});

test('etc は持ち主と権限が違えば使わない（link も）', async (t) => {
  const env = makeEnv(t);
  assert.equal((await env.send(plan, { ownerUid: process.getuid() + 1 })).code, 'config_unsafe');
  for (const name of ['policy.json', 'approval-public.pem']) {
    const file = path.join(env.etcDir, name);
    chmodSync(file, 0o666);
    const p = await env.send({ ...plan, action: 'selftest' });
    const r = name === 'policy.json' ? p : await env.send(env.approve(p.params));
    assert.equal(r.code, 'config_unsafe', name);
    chmodSync(file, 0o644);
  }
  chmodSync(env.etcDir, 0o777);
  assert.equal((await env.send(plan)).code, 'config_unsafe');
  chmodSync(env.etcDir, 0o755);
  for (const name of ['policy.json', 'vps.json', 'known_hosts']) {
    const file = path.join(env.etcDir, name);
    renameSync(file, `${file}.real`);
    symlinkSync(`${file}.real`, file);
    assert.equal((await env.send(plan)).code, 'config_unsafe', name);
    renameSync(`${file}.real`, file);
  }
  assert.equal(env.calls().length, 0);
});

test('secrets と home は自分だけの物', async (t) => {
  const env = makeEnv(t);
  chmodSync(path.join(env.secrets, 'id_ed25519'), 0o640);
  assert.equal((await env.send(plan)).code, 'secret_unsafe');
  chmodSync(path.join(env.secrets, 'id_ed25519'), 0o600);
  chmodSync(env.homeDir, 0o750);
  assert.equal((await env.send(plan)).code, 'home_unsafe');
});

test('本番の入口は引数も env の置き場指定も受けない', (t) => {
  const program = fileURLToPath(new URL('../scripts/fixer-op.mjs', import.meta.url));
  const sh = fileURLToPath(new URL('../deploy/macos/fixer/fix-op', import.meta.url));
  const args = spawnSync('/bin/sh', [sh, '--child'], { encoding: 'utf8', input: '' });
  assert.equal(args.stdout, '{"ok":false,"code":"bad_request"}\n');
  const env = makeEnv(t);
  const r = spawnSync(process.execPath, [program], { encoding: 'utf8', input: '{"op":"last"}', env: { HOME: env.homeDir, FIXER_HOME: env.homeDir, homeDir: env.homeDir } });
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.ok(['home_missing', 'home_unsafe'].includes(out.code), out.code);
  assert.equal(r.stderr, '');
});
