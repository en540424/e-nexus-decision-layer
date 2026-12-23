/**
 * 受け口の直しのための変更（2026-12-23・docs/repair.md §3）：Ed25519 の承認の署名・【直し】と fix- の組・承認の一時停止・鍵が無い時は前のまま。
 * loopback の実 server。鍵はその場で作る。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITIES_TEXT, USAGE_RULES, loadSigningKey, startIntake } from '../deploy/vps-task-intake/intake.mjs';
import { openRecord, sealStatus, verifyApprovalEsig } from '../scripts/lib/task-hub/wire.mjs';

const KEY = Buffer.from('ab'.repeat(32), 'hex');
const BOT = `etk_${'1'.repeat(64)}`;
const T0 = Date.parse('2026-12-23T00:00:00Z');
const FIX_REF = `fix-${'c'.repeat(40)}`;

async function boot(opts = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'edl-ti-repair-'));
  const clock = { t: T0 };
  const r = await startIntake({ channelKey: KEY, channel: 'vps-intake', sources: { 'duet-commander': { key_sha256: createHash('sha256').update(BOT).digest('hex') } }, stateDir: path.join(root, 'state'), port: 0, clock: () => clock.t, log: () => {}, ...opts });
  const url = `http://127.0.0.1:${r.port}`;
  const call = async (name, args) => {
    const res = await fetch(`${url}/mcp`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json', authorization: `Bearer ${BOT}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  const mac = (method, route, label, tail, body) => {
    const t = (clock.t += 1);
    return fetch(`${url}${route}`, { method, body, signal: AbortSignal.timeout(10_000), headers: { 'x-edl-ts': String(t), 'x-edl-sig': createHmac('sha256', KEY).update(`${label}\n${t}\n${tail}`).digest('hex') } });
  };
  const awaiting = async (ref) => {
    const body = JSON.stringify({ statuses: [sealStatus(KEY, { channel: 'vps-intake', task_ref: ref, source: 'duet-commander', state: 'awaiting_approval', updated_at: (clock.t += 1), body: '{}' })] });
    assert.equal((await mac('POST', '/status', 'edl-status-v1', createHash('sha256').update(body).digest('hex'), body)).status, 200);
  };
  const pull = async () => (await (await mac('GET', '/pull', 'edl-pull-v1', 'GET /pull?offset=0&max=50')).json()).records;
  const close = async () => { await new Promise((res) => { r.server.close(res); }); rmSync(root, { recursive: true, force: true }); };
  return { root, call, awaiting, pull, close, clock };
}
const args = (ref, card) => ({ task_ref: ref, confirm_code: 'a'.repeat(12), card });
const open = (rec) => openRecord(rec, { keyFor: () => KEY, now: T0 + 60_000 });

test('署名の鍵がある：承認の封に esig が付き verifyApprovalEsig が通る（承認・却下）。別の鍵・1 字の違いは通らない', async () => {
  const k = generateKeyPairSync('ed25519');
  const env = await boot({ signingKey: k.privateKey });
  try {
    await env.awaiting(FIX_REF);
    assert.equal((await env.call('approve_task', args(FIX_REF, '【直し】本番を変える\nn8n を起動し直す'))).accepted, true);
    assert.equal((await env.call('reject_task', args(FIX_REF, '【直し】本番を変える\nn8n を起動し直す'))).accepted, true);
    const records = await env.pull();
    assert.equal(records.length, 2);
    for (const rec of records) {
      const o = open(rec);
      assert.equal(o.ok, true);
      assert.equal(verifyApprovalEsig(k.publicKey, o.record), true);
      assert.equal(verifyApprovalEsig(generateKeyPairSync('ed25519').publicKey, o.record), false);
      assert.equal(verifyApprovalEsig(k.publicKey, { ...o.record, body: `${o.record.body} ` }), false);
      assert.equal(verifyApprovalEsig(k.publicKey, { ...o.record, source: 'other-bot' }), false);
    }
    // 通常の依頼の封には付かない
    await env.call('submit_task', { idempotency_key: 'task-plain-0001', business: 'biz-a', intent: 'status.query' });
    assert.equal((await env.pull()).at(-1).esig, undefined);
  } finally { await env.close(); }
});

test('署名の鍵が無い：今までと同じ封（esig の項目が無い）', async () => {
  const env = await boot();
  try {
    await env.awaiting('task-plain-0001');
    assert.equal((await env.call('approve_task', args('task-plain-0001', 'カード'))).accepted, true);
    const [rec] = await env.pull();
    assert.deepEqual(Object.keys(rec).sort(), ['body', 'channel', 'kind', 'nonce', 'received_at', 'sig', 'source', 'v']);
  } finally { await env.close(); }
});

test('組の検査：【直し】と fix-<40 hex> の片方だけは approve も reject も封にしない', async () => {
  const env = await boot();
  try {
    for (const [ref, card] of [[FIX_REF, '別の依頼のふりのカード'], ['task-plain-0001', '【直し】本番を変える'], [`fix-${'c'.repeat(39)}`, '【直し】'], [`fix-${'C'.repeat(40)}`, '【直し】'], [FIX_REF, ' 【直し】'], [FIX_REF, '\n【直し】']]) {
      await env.awaiting(ref);
      for (const name of ['approve_task', 'reject_task']) assert.equal((await env.call(name, args(ref, card))).error, 'fix_card_mismatch', `${name} ${ref} ${JSON.stringify(card)}`);
    }
    assert.equal((await env.pull()).length, 0);
  } finally { await env.close(); }
});

test('一時停止の file がある間は approve_task が approvals_paused（却下は通る）・消せば戻る', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'edl-pause-'));
  const pauseFile = path.join(dir, 'paused');
  const env = await boot({ pauseFile });
  try {
    await env.awaiting('task-plain-0001');
    writeFileSync(pauseFile, '');
    assert.equal((await env.call('approve_task', args('task-plain-0001', 'カード'))).error, 'approvals_paused');
    assert.equal((await env.call('reject_task', args('task-plain-0001', 'カード'))).accepted, true);
    rmSync(pauseFile);
    assert.equal((await env.call('approve_task', args('task-plain-0001', 'カード'))).accepted, true);
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('loadSigningKey：LoadCredential の Ed25519 だけ・off の設定・file が無い・別の種類の鍵は null', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'edl-cred-'));
  try {
    const logs = [];
    const log = (c) => logs.push(c);
    assert.equal(loadSigningKey({}, log), null);
    assert.equal(loadSigningKey({ CREDENTIALS_DIRECTORY: dir }, log), null);
    writeFileSync(path.join(dir, 'approval-key'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.equal(loadSigningKey({ CREDENTIALS_DIRECTORY: dir }, log).asymmetricKeyType, 'ed25519');
    assert.equal(loadSigningKey({ CREDENTIALS_DIRECTORY: dir, TASK_INTAKE_ESIG: 'off' }, log), null);
    assert.deepEqual(logs, []);
    writeFileSync(path.join(dir, 'approval-key'), generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.equal(loadSigningKey({ CREDENTIALS_DIRECTORY: dir }, log), null);
    assert.deepEqual(logs, ['approval_key_invalid']);
    assert.equal(existsSync(dir), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('使い方の文：直し（check・prepare・run）・カードはそのまま読み上げる・running は未完・モデルの終了はそのまま伝える', () => {
  for (const re of [/fix\.check \{"what":"all"\}/, /fix\.prepare/, /Never submit fix\.run yourself/, /verbatim/, /never summarise them away/, /"running" is NOT done/, /fix\.check \{"what":"last"\}/, /models\.attention/]) assert.match(USAGE_RULES, re);
  assert.ok(CAPABILITIES_TEXT.includes(USAGE_RULES));
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('install.sh：鍵は TASK_INTAKE_APPROVAL_KEY=1 の時だけ作り（作り直さない）・公開鍵の行を出し・drop-in は鍵がある時だけ／戻すと drop-in は消える', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'edl-ti-install-'));
  const p = (...a) => path.join(root, ...a);
  try {
    for (const d of ['bin', 'src/deploy/vps-task-intake', 'src/scripts/lib/task-hub', 'etc/e-nexus', 'etc/systemd', 'opt']) mkdirSync(p(d), { recursive: true });
    for (const f of ['deploy/vps-task-intake/intake.mjs', 'deploy/vps-task-intake/e-nexus-task-intake.service', 'scripts/lib/task-hub/wire.mjs']) writeFileSync(p('src', f), readFileSync(path.join(REPO, f)));
    const script = readFileSync(path.join(REPO, 'deploy/vps-task-intake/install.sh'), 'utf8')
      .replaceAll('/etc/e-nexus', p('etc/e-nexus')).replaceAll('/etc/systemd/system', p('etc/systemd')).replaceAll('/opt/e-nexus-task-intake', p('opt/app')).replace('NODE=/usr/bin/node', `NODE=${process.execPath}`);
    writeFileSync(p('src/deploy/vps-task-intake/install.sh'), script);
    const sh = (name, body) => { writeFileSync(p('bin', name), `#!/bin/bash\n${body}\n`); chmodSync(p('bin', name), 0o755); };
    sh('id', 'case "$1" in -u) echo 0 ;; esac');
    sh('chown', ':'); sh('chgrp', ':'); sh('sleep', ':');
    sh('systemctl', '[ "$1" = show ] && echo 100; exit 0');
    sh('ss', 'echo "LISTEN 0 1 127.0.0.1:8796 0.0.0.0:*"');
    sh('curl', 'printf 401');
    const run = (extra = {}) => spawnSync('/bin/bash', [p('src/deploy/vps-task-intake/install.sh')], { encoding: 'utf8', timeout: 30_000, env: { PATH: `${p('bin')}:/usr/bin:/bin:/usr/sbin:/sbin`, TASK_INTAKE_KEY_OUT: p('channel.key'), ...extra } });
    const dropin = p('etc/systemd/e-nexus-task-intake.service.d/20-approval-key.conf');
    const a = run();
    assert.equal(a.status, 0, a.stdout + a.stderr);
    assert.doesNotMatch(a.stdout, /APPROVAL_PUBLIC_KEY/);
    assert.equal(existsSync(dropin), false);
    const b = run({ TASK_INTAKE_APPROVAL_KEY: '1' });
    assert.equal(b.status, 0, b.stdout + b.stderr);
    const pub = /^APPROVAL_PUBLIC_KEY ([A-Za-z0-9+/=]+)$/m.exec(b.stdout)[1];
    const priv = readFileSync(p('etc/e-nexus/task-intake-approval.key'), 'utf8');
    assert.equal(createPublicKey(createPrivateKey(priv)).export({ type: 'spki', format: 'der' }).toString('base64'), pub);
    assert.equal(statSync(p('etc/e-nexus/task-intake-approval.key')).mode & 0o777, 0o600);
    assert.ok(!(b.stdout + b.stderr).includes('PRIVATE'));
    assert.match(readFileSync(dropin, 'utf8'), /^\[Service\]\nLoadCredential=approval-key:.*task-intake-approval\.key\n$/);
    assert.ok(run().stdout.includes(pub), '2 回目も同じ鍵');
    // intake-guard：drop-in が無かった版へ戻すと drop-in は消える
    rmSync(dropin);
    const g = spawnSync('/bin/bash', ['-c', `set -euo pipefail; . "${path.join(REPO, 'deploy/vps-task-intake/intake-guard.sh')}"; ig_backup "${p('maint')}"; echo x > "${dropin}"; ig_rollback || true`], { encoding: 'utf8', env: { PATH: `${p('bin')}:/usr/bin:/bin`, IG_APP: p('opt/app'), IG_SOURCES: p('etc/e-nexus/task-intake-sources.json'), IG_UNIT_FILE: p('etc/systemd/e-nexus-task-intake.service'), IG_ENV: p('etc/e-nexus/task-intake.env'), IG_WAIT_TRIES: '1', IG_STABLE_SEC: '0' } });
    assert.equal(g.status, 0, g.stderr);
    assert.equal(existsSync(dropin), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
