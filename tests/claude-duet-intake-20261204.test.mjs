/**
 * Claude Duet の受付（2026-12-04・docs/claude-duet.md）。Duet は Claude の custom connector（remote MCP）を使うので、
 * 受け口は Authorization: Bearer か、Authorization が無い時の x-api-key で同じ bot 鍵を受ける。
 * loopback の実 server（port 0）と差し替えた時計だけ。VPS・Keychain・外部には接続しない。鍵・id は試験用の作り物。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LIMITS, authenticateRequest, normalizeSources, startIntake } from '../deploy/vps-task-intake/intake.mjs';
import { openRecord } from '../scripts/lib/task-hub/wire.mjs';

const T0 = Date.parse('2026-12-04T00:00:00.000Z');
const KEY = Buffer.from('ab'.repeat(32), 'hex');
const DUET = `etk_${'3'.repeat(64)}`;
const OLD = `etk_${'4'.repeat(64)}`;
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function boot(sources) {
  const root = mkdtempSync(path.join(tmpdir(), 'edl-duet-'));
  const clock = { t: T0 };
  const logs = [];
  const r = await startIntake({ channelKey: KEY, channel: 'vps-intake', sources, stateDir: path.join(root, 'state'), port: 0, clock: () => clock.t, log: (code, extra) => logs.push({ code, ...extra }) });
  return { ...r, url: `http://127.0.0.1:${r.port}`, root, clock, logs, close: () => new Promise((res) => { r.server.close(res); }) };
}
const done = async (env) => { await env.close(); rmSync(env.root, { recursive: true, force: true }); };
let id = 0;
const call = (env, headers, method, params) => fetch(`${env.url}/mcp`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(params === undefined && method.startsWith('notifications/') ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', id: ++id, method, params }) });

test('authenticateRequest：Bearer・x-api-key は同じ鍵で同じ source／Authorization があれば x-api-key へ落ちない／形の悪い値は null', () => {
  const { sources } = normalizeSources({ 'duet-commander': { key_sha256: sha(DUET) } });
  assert.equal(authenticateRequest({ authorization: `Bearer ${DUET}` }, sources), 'duet-commander');
  assert.equal(authenticateRequest({ 'x-api-key': DUET }, sources), 'duet-commander');
  assert.equal(authenticateRequest({ authorization: 'Basic abc', 'x-api-key': DUET }, sources), null, 'Authorization が違えば x-api-key を見ない');
  assert.equal(authenticateRequest({ authorization: DUET }, sources), null, 'Bearer の無い Authorization は通さない');
  assert.equal(authenticateRequest({ 'x-api-key': `${DUET} extra` }, sources), null);
  assert.equal(authenticateRequest({ 'x-api-key': '' }, sources), null);
  assert.equal(authenticateRequest({}, sources), null);
  assert.equal(authenticateRequest({ 'x-api-key': OLD }, sources), null);
});

test('Duet の connector と同じ順（initialize → initialized → tools/list → list_capabilities → submit → status）が x-api-key で通る・依頼は duet-commander の封で Mac へ渡る', async () => {
  const env = await boot({ 'duet-commander': { key_sha256: sha(DUET), intents: ['task.status', 'status.query'], businesses: ['e-nexus'] } });
  try {
    const H = { 'x-api-key': DUET };
    const init = await call(env, H, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude', version: 'x' } });
    assert.equal(init.status, 200);
    assert.equal((await init.json()).result.protocolVersion, '2025-11-25');
    assert.equal((await call(env, H, 'notifications/initialized')).status, 202);
    const list = await (await call(env, H, 'tools/list', {})).json();
    assert.deepEqual(list.result.tools.map((t) => t.name), ['submit_task', 'get_task_status', 'get_status_snapshot', 'list_capabilities', 'approve_task', 'reject_task']); // 2026-12-18：確認カードの承認の道を足した
    const caps = await (await call(env, H, 'tools/call', { name: 'list_capabilities', arguments: {} })).json();
    assert.match(caps.result.content[0].text, /Intents your key may submit: task\.status, status\.query/);
    const sub = await (await call(env, H, 'tools/call', { name: 'submit_task', arguments: { idempotency_key: 'duet-0001-status', business: 'e-nexus', intent: 'status.query', params: {}, summary: 'today status' } })).json();
    assert.notEqual(sub.result.isError, true, JSON.stringify(sub));
    // 範囲の外（intent・business）は VPS で拒否
    const bad = await (await call(env, H, 'tools/call', { name: 'submit_task', arguments: { idempotency_key: 'duet-0002-mail', business: 'e-nexus', intent: 'mail.send', params: {} } })).json();
    assert.equal(bad.result.isError, true);
    const badB = await (await call(env, H, 'tools/call', { name: 'submit_task', arguments: { idempotency_key: 'duet-0003-estep', business: 'e-step', intent: 'task.status', params: {} } })).json();
    assert.equal(badB.result.isError, true);
    const st = await (await call(env, H, 'tools/call', { name: 'get_task_status', arguments: { task_ref: 'duet-0001-status' } })).json();
    assert.equal(JSON.parse(st.result.content[0].text).state, 'received');
    // Mac の pull（channel の鍵の署名）で、source が duet-commander の封として取れる
    const ts = (env.clock.t += 1);
    const tail = `GET /pull?offset=0&max=${LIMITS.pull_max}`;
    const sig = createHmac('sha256', KEY).update(`edl-pull-v1\n${ts}\n${tail}`).digest('hex');
    const pulled = await (await fetch(`${env.url}/pull`, { signal: AbortSignal.timeout(10_000), headers: { 'x-edl-ts': String(ts), 'x-edl-sig': sig } })).json();
    assert.equal(pulled.records.length, 1);
    const opened = openRecord(pulled.records[0], { keyFor: (ch) => (ch === 'vps-intake' ? KEY : null), now: env.clock.t });
    assert.equal(opened.ok, true);
    assert.equal(opened.record.source, 'duet-commander');
    // 鍵・本文は log に残らない
    assert.ok(!JSON.stringify(env.logs).includes(DUET));
  } finally { await done(env); }
});

test('旧 Grok の source を外した後：その鍵は Bearer でも x-api-key でも 401・新しい duet の鍵は通る', async () => {
  const env = await boot({ 'duet-commander': { key_sha256: sha(DUET) } });
  try {
    for (const H of [{ authorization: `Bearer ${OLD}` }, { 'x-api-key': OLD }, {}]) {
      const r = await call(env, H, 'initialize', { protocolVersion: '2025-06-18' });
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
    }
    assert.equal((await call(env, { authorization: `Bearer ${DUET}` }, 'ping', {})).status, 200);
  } finally { await done(env); }
});
