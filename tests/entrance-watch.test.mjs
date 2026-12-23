/** 外の入口の見張り（2026-12-23）。通信は差し替える。URL は文書用の example だけ */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ENTRANCE_CODES, ENTRANCE_FILE, ENTRANCE_IDS, PROBE, classifyReply, entranceItems, observeEntrances, probeEntrance } from '../scripts/lib/entrance-watch.mjs';
import { ALLOWED_BINS, alertText, runHostHealth, safeValue } from '../scripts/host-health.mjs';
import { classify } from '../scripts/lib/ops-classify.mjs';

const ALIVE = '{"code":404,"message":"This webhook is not registered for GET requests. Did you mean to make a POST request?"}';
const INACTIVE = '{"code":404,"message":"The requested webhook \\"GET phone\\" is not registered.","hint":"The workflow must be active"}';
const reply = (status, body = '') => async () => new Response(body, { status });
const tmp = (t) => { const d = mkdtempSync(path.join(tmpdir(), 'edl-entrance-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const config = (dir, entrances, schema = 'entrances/v1') => writeFileSync(path.join(dir, ENTRANCE_FILE), JSON.stringify({ schema, entrances }));
const URLS = { phone: 'https://a.example/webhook/x', discord: 'https://b.example/webhook/y' };

test('応答の読み分け：n8n の 404 は生きている・502 は止まっている・空の 404（Tunnel の行き先なし）は正常にしない', () => {
  assert.equal(classifyReply(404, ALIVE), 'ok');
  assert.equal(classifyReply(404, INACTIVE), 'inactive');
  for (const s of [500, 502, 503, 522, 530]) assert.equal(classifyReply(s, 'error code: 502'), 'down');
  assert.equal(classifyReply(404, ''), 'unexpected');
  assert.equal(classifyReply(200, 'ok'), 'unexpected'); // GET で動く Webhook を置いた誤りも正常にしない
  assert.equal(classifyReply(403, ''), 'unexpected');
});

test('1 回目の失敗はもう 1 回だけ確かめる。GET だけ・redirect に従わない・https だけ', async () => {
  const calls = [];
  const flaky = async (url, init) => { calls.push(init); return new Response(calls.length === 1 ? '' : ALIVE, { status: calls.length === 1 ? 502 : 404 }); };
  assert.equal(await probeEntrance(URLS.phone, { fetchImpl: flaky, retryMs: 0 }), 'ok');
  assert.equal(calls.length, 2);
  for (const c of calls) { assert.equal(c.method, 'GET'); assert.equal(c.redirect, 'manual'); assert.equal(c.headers, undefined); assert.equal(c.body, undefined); }
  let n = 0;
  assert.equal(await probeEntrance(URLS.phone, { fetchImpl: async () => { n += 1; throw new Error('x'); }, retryMs: 0 }), 'unreachable');
  assert.equal(n, 2);
  for (const bad of ['http://a.example/x', 'https://u:p@a.example/x', 'x', undefined]) assert.equal(await probeEntrance(bad, { fetchImpl: () => assert.fail('通信しない') }), 'config_invalid');
});

test('応答が来ない時は時間切れで unreachable（host-health の全体の締め切りの中）', async () => {
  const hang = (_u, { signal }) => new Promise((_r, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
  const keep = setTimeout(() => {}, 5000); // AbortSignal.timeout の timer は process を起こしておかない
  assert.equal(await probeEntrance(URLS.phone, { fetchImpl: hang, timeoutMs: 20, retryMs: 0 }), 'unreachable');
  clearTimeout(keep);
  assert.ok(PROBE.timeout_ms * 2 + PROBE.retry_ms <= 12_000);
});

test('設定が無ければ何もしない。壊れた設定・知らない名前は黙らない', async (t) => {
  const d = tmp(t);
  const none = { fetchImpl: () => assert.fail('通信しない') };
  assert.deepEqual(await observeEntrances(d, none), []);
  assert.deepEqual(await observeEntrances(null, none), []);
  const invalid = Object.values(ENTRANCE_IDS).map((id) => ({ id, code: 'config_invalid' }));
  writeFileSync(path.join(d, ENTRANCE_FILE), '{');
  assert.deepEqual(await observeEntrances(d, none), invalid);
  config(d, { fax: URLS.phone });
  assert.deepEqual(await observeEntrances(d, none), invalid);
  config(d, URLS, 'v0');
  assert.deepEqual(await observeEntrances(d, none), invalid);
  config(d, URLS);
  assert.deepEqual(await observeEntrances(d, { retryMs: 0, fetchImpl: async (u) => (u.includes('a.example') ? new Response(ALIVE, { status: 404 }) : new Response('', { status: 502 })) }), [{ id: 'phone_entrance', code: 'ok' }, { id: 'discord_entrance', code: 'down' }]);
});

test('Mac の回線が無い時の unreachable は入口の異常と言わない', () => {
  const o = [{ id: 'phone_entrance', code: 'unreachable' }];
  assert.equal(entranceItems(o, { hasRoute: false })[0].level, 'unknown');
  assert.equal(entranceItems(o)[0].level, 'warn');
  assert.equal(entranceItems([{ id: 'phone_entrance', code: 'down' }], { hasRoute: false })[0].level, 'warn');
  assert.deepEqual(entranceItems(null), []);
});

test('全部のコードが値の関所と仕分けを通り、文に URL もコードも出ない', () => {
  for (const id of Object.values(ENTRANCE_IDS)) {
    assert.notEqual(classify(id).cause, '分類の無い項目');
    for (const code of ENTRANCE_CODES) assert.equal(safeValue(id, code), code);
    assert.equal(safeValue(id, URLS.phone), '[redacted]');
  }
  const text = alertText([{ id: 'phone_entrance', level: 'crit', value: 'down', change: 'worse' }]);
  assert.match(text, /【重大】電話 AI 受付の入口：VPS の n8n に届かない/);
  assert.doesNotMatch(text, /https?:|（down）/);
});

test('host-health：1 回目は記録だけ・次の回も同じなら 1 通・続く間は重ねない・戻ったら 1 通', async (t) => {
  const stateDir = tmp(t);
  const run = async (bin, args) => {
    if (!ALLOWED_BINS.includes(bin)) throw new Error('not allowed');
    if (bin === '/sbin/route') return { code: 0, stdout: 'destination: default\n  interface: en0\n', timedOut: false };
    return { code: 1, stdout: '', timedOut: false, args };
  };
  let code = 'ok';
  const T0 = Date.parse('2026-12-24T00:20:00Z');
  const at = async (i) => {
    const sent = [];
    const r = await runHostHealth({ stateDir, dataDirs: [], run, uid: 501, now: () => new Date(T0 + i * 30 * 60_000), webhook: 'credential:E-NEXUS/edl/x', post: async (n) => { sent.push(...n.filter((x) => x.id === 'phone_entrance')); return { sent: true, code: 'SENT' }; }, entrances: async () => [{ id: 'phone_entrance', code }] });
    assert.equal(r.code, 0);
    return sent.map((x) => [x.level, x.value, x.change === 'recovered']);
  };
  assert.deepEqual(await at(0), []);
  code = 'down';
  assert.deepEqual(await at(1), []);
  assert.deepEqual(await at(2), [['crit', 'down', false]]);
  assert.deepEqual(await at(3), []);
  code = 'ok';
  assert.deepEqual(await at(4), []);
  assert.deepEqual(await at(5), [['ok', 'ok', true]]);
  assert.match(readFileSync(path.join(stateDir, '2026-12.jsonl'), 'utf8'), /"phone_entrance","level":"warn","value":"down"/);
});

test('host-health：見張りの失敗で 1 回分の監視を失敗にしない', async (t) => {
  const r = await runHostHealth({ stateDir: tmp(t), dataDirs: [], run: async () => ({ code: 1, stdout: '', timedOut: false }), uid: 501, now: () => new Date('2026-12-24T00:20:00Z'), entrances: async () => { throw new Error('x'); } });
  assert.equal(r.code, 0);
});
