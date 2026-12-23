/**
 * n8n の中継（2026-12-23・docs/repair.md §7）：loopback の実 server と作り物の n8n。抜け道の試み（encoded・//・..・absolute-form・header の細工・pipeline）も送る。
 * install.sh は作り物の systemctl・curl で動かす。本物の n8n・systemd・Cloudflare は確かめていない。鍵は作り物。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiKey, parseConfig, startRelay } from '../deploy/vps-n8n-relay/relay.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'relay-key-for-tests-0123456789';
const API = 'n8n-api-key-for-tests-0123456789';
const HASH = createHash('sha256').update(KEY).digest('hex');
const NAMES = ['phone-a', 'phone-b', 'phone-c'];

async function boot({ apiKey = API, limits, upstreamHook, workflows } = {}) {
  const seen = [];
  const list = workflows ?? [
    { id: 'w1', name: 'phone-a', pinData: { x: '電話の内容' }, staticData: { s: 1 }, shared: [{ email: 'a@b' }], nodes: [], activeVersion: { pinData: { y: 1 }, nodes: [] } },
    { id: 'w2', name: 'phone-b', nodes: [] }, { id: 'w3', name: 'phone-c', nodes: [] }, { id: 'other', name: 'billing', nodes: [] },
  ];
  const n8n = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (upstreamHook?.(req, res)) return;
      const send = (s, v) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      const p = req.url.split('?')[0];
      if (p === '/rest/settings') return send(200, { data: { versionCli: '2.3.0', urlBaseWebhook: 'http://internal/' } });
      if (p === '/api/v1/workflows') return send(200, { data: list, nextCursor: null });
      if (p === '/api/v1/credentials') return send(200, { data: [{ id: 'c1', name: 'n', type: 't', data: { apiKey: 'S' }, shared: [] }] });
      const w = list.find((x) => p.startsWith(`/api/v1/workflows/${x.id}`));
      return w ? send(200, w) : send(404, { message: 'nope' });
    });
  });
  await new Promise((r) => { n8n.listen(0, '127.0.0.1', r); });
  const logs = [];
  const clock = { t: 1_000_000 };
  const config = { upstream: `http://127.0.0.1:${n8n.address().port}`, port: 0, key_sha256: HASH, workflows: NAMES };
  const relay = await startRelay({ config, apiKey, clock: () => clock.t, log: (code, e) => logs.push(e), limits });
  const port = relay.port;
  const call = async (method, target, { body, headers = {}, key = KEY } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${target}`, { method, body, signal: AbortSignal.timeout(10_000), headers: { ...(key ? { 'x-relay-key': key } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers } });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 'ok' */ }
    return { status: r.status, text, json };
  };
  /** 生の要求（Node の client が直してしまう形を送る） */
  const raw = (text) => new Promise((resolve) => {
    let out = '';
    const s = connect(port, '127.0.0.1', () => s.write(text));
    s.on('data', (d) => { out += d; });
    s.on('close', () => resolve(out));
    s.on('error', () => resolve(out));
    s.setTimeout(3000, () => s.destroy());
  });
  const writes = () => seen.filter((x) => x.method !== 'GET');
  const close = async () => { relay.server.closeAllConnections(); n8n.closeAllConnections(); await Promise.all([new Promise((r) => { relay.server.close(r); }), new Promise((r) => { n8n.close(r); })]); };
  return { call, raw, seen, writes, logs, clock, port, close };
}
const PUT = (over = {}) => JSON.stringify({ name: 'phone-a', nodes: [], connections: {}, settings: {}, ...over });

test('読む：一覧の道だけ通し、pinData・staticData・持ち主を落とし、excludePinnedData を足す。header は組み立て直す', async () => {
  const env = await boot();
  try {
    const r = await env.call('GET', '/api/v1/workflows?limit=100', { headers: { 'x-n8n-api-key': 'client-supplied', 'x-http-method-override': 'DELETE', cookie: 'a=1', 'cf-access-client-secret': 's' } });
    assert.equal(r.status, 200);
    assert.ok(!/pinData|staticData|shared|電話/.test(r.text), r.text);
    const up = env.seen.at(-1);
    assert.equal(up.url, '/api/v1/workflows?limit=100&excludePinnedData=true');
    assert.equal(up.headers['x-n8n-api-key'], API);
    assert.deepEqual(Object.keys(up.headers).sort(), ['accept', 'connection', 'host', 'x-n8n-api-key']);
    assert.equal((await env.call('GET', '/api/v1/workflows/w1')).status, 200);
    assert.equal(env.seen.at(-1).url, '/api/v1/workflows/w1?excludePinnedData=true');
    assert.ok(!/pinData|shared/.test((await env.call('GET', '/api/v1/workflows/w1')).text));
    assert.equal((await env.call('GET', '/api/v1/workflows?cursor=abc%3D%3D&limit=5')).status, 200);
    assert.equal(env.seen.at(-1).url, '/api/v1/workflows?cursor=abc%3D%3D&limit=5&excludePinnedData=true');
    assert.deepEqual((await env.call('GET', '/api/v1/credentials?limit=1')).json, { data: [{ id: 'c1', name: 'n', type: 't' }] });
    assert.deepEqual((await env.call('GET', '/rest/settings')).json, { data: { versionCli: '2.3.0' } });
    assert.equal(env.seen.at(-1).headers['x-n8n-api-key'], undefined);
    const logged = JSON.stringify(env.logs);
    assert.ok(!logged.includes('w1') && !logged.includes(KEY) && !logged.includes('limit'), logged);
    assert.ok(env.logs.some((l) => l.path === '/api/v1/workflows/{id}' && l.status === 200));
  } finally { await env.close(); }
});

test('鍵：無い・違う・長すぎは 401 で n8n へ何も送らない／healthz は loopback の Host だけで情報なし', async () => {
  const env = await boot();
  try {
    for (const key of [null, `${KEY}x`, KEY.slice(1), 'z'.repeat(600)]) assert.equal((await env.call('GET', '/api/v1/workflows', { key })).status, 401);
    const h = await env.call('GET', '/healthz', { key: null });
    assert.deepEqual([h.status, h.text], [200, 'ok']);
    assert.match(await env.raw(`GET /healthz HTTP/1.1\r\nHost: localhost:${env.port}\r\n\r\n`), /^HTTP\/1\.1 200/);
    for (const host of ['relay.example.com', '127.0.0.1', `127.0.0.1.example.com:${env.port}`]) assert.match(await env.raw(`GET /healthz HTTP/1.1\r\nHost: ${host}\r\n\r\n`), /^HTTP\/1\.1 401/, host);
    assert.equal(env.seen.length, 0);
  } finally { await env.close(); }
});

test('一覧の外・抜け道は全部断る（n8n へ何も送らない）', async () => {
  const env = await boot();
  try {
    const req = (line, extra = '') => env.raw(`${line} HTTP/1.1\r\nHost: x\r\nx-relay-key: ${KEY}\r\n${extra}\r\n`);
    for (const line of ['DELETE /api/v1/workflows/w1', 'GET /api/v1/executions', 'GET /api/v1/executions?includeData=true', 'POST /api/v1/workflows', 'GET /api/v1/data-tables/t/rows', 'POST /api/v1/credentials',
      'PATCH /api/v1/workflows/w1', 'HEAD /api/v1/workflows', 'OPTIONS /api/v1/workflows', 'GET /rest/workflows', 'GET /webhook/x', 'GET /', 'GET /api/v1/workflows/', 'GET /API/v1/workflows',
      'GET /api/v1/workflows/w1%2F..%2F..%2Fexecutions', 'GET /api/v1/workflows/%2e%2e', 'GET //api/v1/workflows', 'GET /api/v1//workflows', 'GET /api/v1/../v1/workflows', 'GET /api/v1/workflows/w1;x=1',
      'GET /api/v1/workflows\\w1', 'GET /api/v1/workflows?active=true', 'GET /api/v1/workflows?limit=1&limit=2', 'GET /api/v1/workflows?limit=100000', 'GET /api/v1/workflows?excludePinnedData=false',
      'GET /api/v1/workflows?cursor=a%26active%3Dtrue', 'GET /api/v1/workflows?', 'GET /api/v1/workflows?limit=1;excludePinnedData=false', 'GET http://127.0.0.1/api/v1/workflows', 'GET *', 'POST /api/v1/workflows/w1/activate?x=1', 'GET /api/v1/workflows/w1#a']) {
      const out = await req(line);
      assert.match(out, /^HTTP\/1\.1 (403|400)/, `${line} -> ${out.slice(0, 40)}`);
    }
    for (const extra of [`x-relay-key: ${KEY}\r\n`, 'Host: y\r\n', 'Transfer-Encoding: chunked\r\n', 'Content-Length: 0\r\nContent-Length: 0\r\n', 'Content-Length: 5\r\n']) {
      const out = await req('GET /api/v1/workflows', extra);
      assert.doesNotMatch(out, /^HTTP\/1\.1 200/, extra);
    }
    const chunked = await env.raw(`PUT /api/v1/workflows/w1 HTTP/1.1\r\nHost: x\r\nx-relay-key: ${KEY}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`);
    assert.match(chunked, /^HTTP\/1\.1 400/);
    assert.equal(env.seen.length, 0);
    const piped = await env.raw(`GET /api/v1/credentials HTTP/1.1\r\nHost: x\r\nx-relay-key: ${KEY}\r\n\r\nDELETE /api/v1/workflows/w1 HTTP/1.1\r\nHost: x\r\nx-relay-key: ${KEY}\r\n\r\n`);
    assert.equal(piped.match(/HTTP\/1\.1 200/g).length, 1, piped);
    assert.equal(env.seen.length, 1);
  } finally { await env.close(); }
});

test('書く：設定の 3 つの workflow の id だけ・本文は 4 項目だけ・名前は変えられない', async () => {
  const env = await boot();
  try {
    assert.equal((await env.call('PUT', '/api/v1/workflows/w1', { body: PUT() })).status, 200);
    assert.deepEqual(JSON.parse(env.writes()[0].body), JSON.parse(PUT()));
    assert.equal((await env.call('POST', '/api/v1/workflows/w2/activate', { body: '{}' })).status, 200);
    assert.equal((await env.call('POST', '/api/v1/workflows/w3/deactivate')).status, 200);
    const n = env.writes().length;
    for (const [method, target, body, status] of [
      ['PUT', '/api/v1/workflows/other', PUT({ name: 'billing' }), 403], ['PUT', '/api/v1/workflows/other', PUT(), 403], ['POST', '/api/v1/workflows/other/activate', '{}', 403], ['POST', '/api/v1/workflows/nope/deactivate', undefined, 403],
      ['PUT', '/api/v1/workflows/w1', PUT({ name: 'phone-b' }), 403], ['PUT', '/api/v1/workflows/w1', PUT({ pinData: {} }), 400], ['PUT', '/api/v1/workflows/w1', PUT({ active: true }), 400], ['PUT', '/api/v1/workflows/w1', PUT({ staticData: {} }), 400],
      ['PUT', '/api/v1/workflows/w1', '[]', 400], ['PUT', '/api/v1/workflows/w1', 'x', 400], ['POST', '/api/v1/workflows/w1/activate', '{"versionId":"v1"}', 400]]) {
      assert.equal((await env.call(method, target, { body })).status, status, `${method} ${target} ${body}`);
    }
    assert.equal(env.writes().length, n);
    assert.equal((await env.call('PUT', '/api/v1/workflows/w1', { body: PUT(), headers: { 'content-type': 'text/plain' } })).status, 400);
    const big = await env.raw(`PUT /api/v1/workflows/w1 HTTP/1.1\r\nHost: x\r\nx-relay-key: ${KEY}\r\nContent-Type: application/json\r\nContent-Length: 5000000\r\n\r\n`);
    assert.match(big, /^HTTP\/1\.1 413/);
  } finally { await env.close(); }
});

test('書く：同じ名前が 2 つある workflow は書かせない・id の覚えは 60 秒まで', async () => {
  const list = [{ id: 'w1', name: 'phone-a', nodes: [] }, { id: 'w9', name: 'phone-a', nodes: [] }, { id: 'w2', name: 'phone-b', nodes: [] }];
  const env = await boot({ workflows: list });
  try {
    assert.equal((await env.call('POST', '/api/v1/workflows/w1/activate', { body: '{}' })).status, 403);
    assert.equal((await env.call('POST', '/api/v1/workflows/w2/activate', { body: '{}' })).status, 200);
    list[2].name = 'renamed';
    env.clock.t += 61_000;
    assert.equal((await env.call('POST', '/api/v1/workflows/w2/activate', { body: '{}' })).status, 403);
  } finally { await env.close(); }
});

test('枠・上限・上流の失敗：書き込みは 1 時間 60 回／返事が大きい・転送・認証の失敗・時間切れは 502', async () => {
  const env = await boot({ limits: { writes_per_hour: 2, reads_per_hour: 3 } });
  try {
    for (const s of [200, 200, 429]) assert.equal((await env.call('POST', '/api/v1/workflows/w1/deactivate')).status, s);
    for (const s of [200, 200, 200, 429]) assert.equal((await env.call('GET', '/api/v1/credentials')).status, s);
    env.clock.t += 3_600_001;
    assert.equal((await env.call('GET', '/api/v1/credentials')).status, 200);
  } finally { await env.close(); }
  for (const [hook, code, limits] of [
    [(q, s) => { s.writeHead(302, { location: 'http://127.0.0.1:1/' }); s.end(); return true; }, 'upstream_redirect'],
    [(q, s) => { s.writeHead(401); s.end(); return true; }, 'upstream_auth'],
    [(q, s) => { s.end('x'.repeat(5000)); return true; }, 'response_too_large', { response_bytes: 1000 }],
    [() => true, 'upstream_unreachable', { upstream_ms: 200 }],
  ]) {
    const e = await boot({ upstreamHook: hook, limits });
    try {
      const r = await e.call('GET', '/api/v1/workflows');
      assert.deepEqual([r.status, r.json.error], [502, code]);
      assert.equal(e.seen.length, 1, '転送は追わない');
    } finally { await e.close(); }
  }
});

test('API キーがまだ無い：起きて、鍵の合う要求に 503 not_configured／LoadCredential が無ければ null／設定の形', async () => {
  const env = await boot({ apiKey: null });
  try {
    const r = await env.call('GET', '/api/v1/workflows');
    assert.deepEqual([r.status, r.json], [503, { error: 'not_configured' }]);
    assert.equal((await env.call('GET', '/api/v1/workflows', { key: null })).status, 401);
    assert.equal((await env.call('GET', '/healthz', { key: null })).status, 200);
    assert.equal(env.seen.length, 0);
  } finally { await env.close(); }
  assert.equal(loadApiKey({}), null);
  assert.equal(loadApiKey({ CREDENTIALS_DIRECTORY: '/nonexistent' }), null);
  const good = { upstream: 'http://192.0.2.10:5678', key_sha256: HASH, workflows: NAMES };
  assert.equal(parseConfig(good).port, 8798);
  for (const bad of [{ upstream: 'http://h/path' }, { upstream: 'ftp://h' }, { upstream: 'http://u:p@h' }, { key_sha256: 'x' }, { workflows: [] }, { workflows: [...NAMES, 'd'] }, { workflows: ['a\n'] }]) assert.throws(() => parseConfig({ ...good, ...bad }), JSON.stringify(bad));
});

test('install.sh：鍵が無い時は drop-in なしで入り、--api-key-stdin で drop-in と一緒に置く（画面に出さない）・設定は引き継ぐ・起きなければ前の版へ', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'vps-relay-install-'));
  const p = (...a) => path.join(root, ...a);
  try {
    for (const d of ['bin', 'r/etc/e-nexus', 'r/etc/systemd/system', 'r/opt']) mkdirSync(p(d), { recursive: true });
    const sh = (name, body) => { writeFileSync(p('bin', name), `#!/bin/bash\n${body}\n`); chmodSync(p('bin', name), 0o755); };
    sh('id', `case "$1" in -u) echo 0 ;; *) [ -f "${p('user')}" ] ;; esac`);
    sh('useradd', `touch "${p('user')}"`); sh('userdel', `rm -f "${p('user')}"`);
    sh('chgrp', ':'); sh('ss', ':'); sh('sleep', ':');
    sh('systemctl', '[ "$1" = show ] && echo 100; exit 0');
    sh('curl', `[ ! -f "${p('break')}" ] || grep -q OLD "${p('r/opt/e-nexus-n8n-relay/relay.mjs')}" || exit 7; case "$*" in *healthz*) printf ok ;; *) printf 401 ;; esac`);
    writeFileSync(p('r/etc/e-nexus/fix.json'), JSON.stringify({ bind: '127.0.0.1', port: 9 }));
    const run = (args, input = '') => spawnSync('/bin/bash', [path.join(REPO, 'deploy/vps-n8n-relay/install.sh'), ...args], { encoding: 'utf8', input, timeout: 30_000, env: { PATH: `${p('bin')}:/usr/bin:/bin:/usr/sbin:/sbin`, FIX_ROOT: p('r'), RELAY_NODE: process.execPath } });
    const last = (r) => r.stdout.trim().split('\n').at(-1);
    assert.equal(last(run([])), 'RESULT NG reason=bad_config', '初めては鍵の hash と名前が要る');
    const dropin = p('r/etc/systemd/system/e-nexus-n8n-relay.service.d/20-api-key.conf');
    const a = run(['--key-sha256', HASH, '--workflow', 'phone-a', '--workflow', 'phone-b', '--workflow', 'phone c']);
    assert.equal(a.status, 0, a.stdout + a.stderr);
    assert.equal(last(a), 'RESULT OK action=installed port=8798 api_key=missing n8n=not_checked workflows=0/0');
    assert.equal(existsSync(dropin), false);
    const conf = JSON.parse(readFileSync(p('r/etc/e-nexus/n8n-relay.json'), 'utf8'));
    assert.deepEqual([conf.upstream, conf.workflows], ['http://127.0.0.1:9', ['phone-a', 'phone-b', 'phone c']]);
    const b = run(['--api-key-stdin'], `${API}\n`);
    assert.equal(last(b), 'RESULT OK action=installed port=8798 api_key=present n8n=unreachable workflows=0/3', b.stdout + b.stderr);
    assert.ok(!(b.stdout + b.stderr).includes(API));
    assert.match(readFileSync(dropin, 'utf8'), /LoadCredential=n8n-api-key:\/etc\/e-nexus\/n8n-relay-api-key/);
    assert.deepEqual(JSON.parse(readFileSync(p('r/etc/e-nexus/n8n-relay.json'), 'utf8')), conf);
    // 新しい版が起きない（作り物の curl は、前の版が入っている時だけ返事をする）→ 前の版へ戻して NG
    writeFileSync(p('r/opt/e-nexus-n8n-relay/relay.mjs'), '// OLD\n');
    writeFileSync(p('break'), '');
    const c = run([]);
    assert.equal(c.status, 1);
    assert.equal(last(c), 'RESULT NG reason=not_healthy', c.stdout + c.stderr);
    assert.equal(readFileSync(p('r/opt/e-nexus-n8n-relay/relay.mjs'), 'utf8'), '// OLD\n');
    rmSync(p('break'));
    assert.match(last(run(['--uninstall'])), /RESULT OK action=uninstalled/);
    assert.equal(existsSync(p('r/etc/e-nexus/n8n-relay-api-key')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
