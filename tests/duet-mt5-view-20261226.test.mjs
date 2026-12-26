/**
 * MT5 の自動売買の状態を状態の写しに出す欄（2026-12-26・scripts/lib/task-hub/mt5-view.mjs）。
 * 作り物の監視の file だけを使う。MT5・Windows・本物の監視・VPS・Keychain・外部には接続しない（loopback の受け口だけ）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startIntake } from '../deploy/vps-task-intake/intake.mjs';
import { MAX_BODY_BYTES } from '../scripts/lib/task-hub/wire.mjs';
import { buildMt5View, jst, mt5View, readJsonFile, weekendClosed } from '../scripts/lib/task-hub/mt5-view.mjs';
import { buildSnapshots } from '../scripts/lib/task-hub/snapshot.mjs';
import { pushSnapshots } from '../scripts/lib/task-hub/vps-client.mjs';
import { NOW, makeEnv } from './task-hub-helpers.mjs';

// NOW ＝ 2026-11-09（月）18:00 日本時間＝市場は開いている
const Z = (t) => new Date(t).toISOString().replace('.000Z', 'Z');
const MIN = 60_000;
const DAY = 86_400_000;
const PRIVATE = ['99887766', 'TARO-YAMADA', '1234567.00', '-43.21', 'hunter2-password', '/Users/someone/private', 'broker-login-name', '111.222'];
function status(over = {}, now = NOW) {
  return {
    schema: 'atl-monitor-status-v1', generated_at: Z(now - MIN), runtime_status: 'RUNNING',
    collection: { status: 'OK', last_ok_at: Z(now - MIN) },
    kill_switch: { state: 'ARMED', reason: null, reason_label: null, at: Z(now - 3 * DAY) },
    latest_bars: { H1: { close_time: Z(now - 60 * MIN), status: 'ON_TIME' } },
    account_summary: { available: true, state: 'FRESH', open_positions_broker: 0, balance: PRIVATE[2], equity: PRIVATE[2], login: PRIVATE[0], name: PRIVATE[1] },
    position: { state: 'FLAT', count: 0, positions: [] },
    pnl: { available: true, since: Z(now - 3 * DAY), trade_count: 0, last_trade: null, total_realized: PRIVATE[3] },
    terminal: { processes: 1, connection: { state: 'CONNECTED' }, autotrading: { state: 'UNKNOWN' } },
    trade_journal: { available: true, trades: [{ entry_at: Z(now - 9 * DAY), exit_at: Z(now - 8 * DAY), net: PRIVATE[3], exit_price: PRIVATE[7], balance_after: PRIVATE[2] }] },
    broker: PRIVATE[6], password: PRIVATE[4], state_dir: PRIVATE[5],
    ...over,
  };
}
const alerted = (since) => ({ conditions: { KILL_SWITCH_TRIPPED: { alerted: true, since } } });
const tripped = (reason, at) => ({ kill_switch: { state: 'TRIPPED', reason, at } });
const text = (v) => v.lines.join('\n');
function monitor(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'mt5-view-'));
  const dir = path.join(root, 'monitor');
  mkdirSync(dir);
  for (const [name, v] of Object.entries(files)) writeFileSync(path.join(dir, name), typeof v === 'string' ? v : JSON.stringify(v));
  return { dir, config: { snapshot: { mt5: { monitor_dir: dir, businesses: ['biz-a'] } } }, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('動いている時：操作は要らない・値段・建玉・回数・最後の取引（この運用の前の物と分かる）', () => {
  const v = buildMt5View(status(), null, NOW);
  assert.equal(v.state, 'running');
  assert.deepEqual([v.stale, v.program_running, v.safety.stopped, v.price_data.status, v.open_positions, v.trades.count], [false, true, false, 'arriving', 0, 0]);
  assert.deepEqual(v.action, { needed: false, what: null });
  assert.deepEqual([v.trades.last.result, v.trades.last.scope], ['負け', 'before_this_run']);
  assert.match(text(v), /安全装置では止まっていません/);
  assert.match(text(v), /11月6日からの取引：0回/);
  assert.match(text(v), /えんさんの操作：要りません/);
});

test('安全装置で止まっている時：止まり始めは最初の日時・理由が後で書きかわっていたら、そう言う', () => {
  const first = Z(NOW - 2 * DAY);
  const v = buildMt5View(status(tripped('FEED_STALE', Z(NOW - 60 * MIN))), alerted(first), NOW);
  assert.equal(v.state, 'stopped_by_safety');
  assert.equal(v.safety.since, first);
  assert.match(text(v), /止まったのは11月7日 18:00ごろ/);
  assert.match(text(v), /値段のデータが来なくなったため（11月9日 17:00に付いた理由。最初に止まった時の理由は、この情報には残っていません）/);
  assert.equal(v.action.needed, true);
  assert.match(v.action.what, /再開したい時だけ/);
  // 理由が最初のまま：監視が気づいた時刻より少し前の、本当の時刻を使う
  const same = buildMt5View(status(tripped('BROKER_RECONNECT_EXHAUSTED', Z(NOW - 2 * DAY - 40_000))), alerted(first), NOW);
  assert.equal(same.safety.since, Z(NOW - 2 * DAY - 40_000));
  assert.match(text(same), /理由は、証券会社とのつながりが切れて/);
  assert.doesNotMatch(text(same), /残っていません/);
  // 知らせの記録が無い：もっと前かもしれないと言う。知らない理由の code は文に出さない
  const noAlert = buildMt5View(status(tripped('SOMETHING_NEW', Z(NOW - DAY))), null, NOW);
  assert.match(text(noAlert), /もっと前から止まっていたかもしれません/);
  assert.match(text(noAlert), /くわしい調べが要ります/);
  assert.doesNotMatch(JSON.stringify(noAlert), /SOMETHING_NEW/);
  // 解除の後に残った古い知らせ（alerted: false）は使わない
  assert.equal(buildMt5View(status(), { conditions: { KILL_SWITCH_TRIPPED: { alerted: false, since: first } } }, NOW).safety.stopped, false);
  // 決めた期間・損の上限で止まった時も「止まっている」
  const ended = buildMt5View(status({ research: { stopped: true, stop_codes: ['RESEARCH_PERIOD_ENDED'], stopped_at: first } }), null, NOW);
  assert.equal(ended.state, 'stopped_by_safety');
  assert.match(text(ended), /決めた期間が終わったため/);
});

test('取引がある時：回数・勝ち・負け・未確定。金額は出ない', () => {
  const at = Z(NOW - 5 * 60 * MIN);
  const one = (last_trade, n = 3) => buildMt5View(status({ pnl: { available: true, since: Z(NOW - 3 * DAY), trade_count: n, last_trade } }), null, NOW);
  assert.match(text(one({ exit_at: at, realized: '421.50', status: 'SETTLED' })), /取引：3回（終わった取引）。最後の取引は11月9日 13:00で、勝ち。/);
  assert.equal(one({ exit_at: at, realized: '-1.00' }).trades.last.result, '負け');
  assert.equal(one({ exit_at: at, realized: '0.00' }).trades.last.result, '引き分け');
  assert.equal(one({ exit_at: at, realized: null, status: 'UNPRICED' }).trades.last.result, '未確定');
  assert.doesNotMatch(JSON.stringify(one({ exit_at: at, realized: '421.50' })), /421/);
  assert.match(text(buildMt5View(status({ pnl: { available: false } }), null, NOW)), /取引の回数：分かりません/);
});

test('値段のデータ：届いている・遅れ・届いていない・土日の休み（夏時間と冬時間）', () => {
  const bar = (s, now = NOW) => buildMt5View(status({ latest_bars: { H1: { close_time: Z(now - 60 * MIN), status: s } } }, now), null, now);
  assert.equal(bar('DELAYED').price_data.status, 'late');
  assert.match(text(bar('FEED_STALE')), /届いていません（最後は11月9日 17:00）。祝日などで/);
  assert.equal(bar('NOT_OBSERVED').price_data.status, 'unknown');
  const sat = Date.parse('2026-12-26T05:00:00Z');
  assert.equal(bar('FEED_STALE', sat).price_data.status, 'market_closed');
  assert.equal(bar('ON_TIME', sat).price_data.status, 'market_closed');
  for (const [t, closed] of [['2026-12-25T21:59:00Z', false], ['2026-12-25T22:00:00Z', true], ['2026-12-27T21:59:00Z', true], ['2026-12-27T22:00:00Z', false], ['2026-07-10T20:59:00Z', false], ['2026-07-10T21:00:00Z', true], ['2026-07-12T21:00:00Z', false]]) assert.equal(weekendClosed(Date.parse(t)), closed, t);
  assert.equal(jst(Date.parse('2026-12-31T15:00:00Z'), Date.parse('2026-12-31T14:00:00Z')), '2027年1月1日 0:00');
});

test('急ぐ事：損切りの無い建玉・数のずれ・つながっていない・ボタンがオフ・program の停止', () => {
  const what = (over) => buildMt5View(status(over), null, NOW).action.what ?? '';
  const open = (p, broker = 1) => ({ position: { state: 'OPEN', count: 1, positions: [p] }, account_summary: { available: true, state: 'FRESH', open_positions_broker: broker } });
  assert.match(what(open({ stop_loss: null })), /^建玉に損切りの注文が見つかりません/);
  assert.equal(what(open({ stop_loss: '150.0' })), '');
  assert.match(what(open({ stop_loss: '150.0' }, 0)), /合っていません/);
  assert.match(what({ terminal: { processes: 1, connection: { state: 'DISCONNECTED' } } }), /ログインを確かめて/);
  assert.match(what({ terminal: { processes: 1, autotrading: { state: 'OFF' } } }), /オフです/);
  assert.match(what({ terminal: { processes: 0 } }), /開いていない/);
  assert.match(what({ runtime_status: 'STOPPED' }), /動いていません/);
  assert.equal(buildMt5View(status({ runtime_status: 'STOPPED' }), null, NOW).state, 'program_stopped');
  assert.equal(buildMt5View(status({ runtime_status: 'STALE' }), null, NOW).state, 'no_answer');
  // 記録が読めず数が分からない時は、0 と言わない
  const unsure = buildMt5View(status({ account_summary: { available: false }, position: { state: 'UNKNOWN', count: 0, positions: [] } }), null, NOW);
  assert.equal(unsure.open_positions, null);
  assert.match(text(unsure), /今の建玉：分かりません/);
  // 口座の数が古い時は、program の記録の数を使う
  assert.equal(buildMt5View(status({ account_summary: { available: true, state: 'STALE', open_positions_broker: 5 } }), null, NOW).open_positions, 0);
});

test('古い・先の時刻：古い印と「今の状態は分かりません」', () => {
  for (const d of [-11 * MIN, -3 * DAY, 10 * MIN]) {
    const v = buildMt5View(status({ generated_at: Z(NOW + d) }), null, NOW);
    assert.equal(v.stale, true);
    assert.equal(v.state, 'unknown');
    assert.match(v.lines[0], /【古い情報です】.*今の状態は分かりません/);
    assert.match(text(v), /その時の建玉：0/);
    assert.match(v.action.what, /MT5の監視を見て/);
  }
  assert.equal(buildMt5View(status({ generated_at: Z(NOW - 10 * MIN) }), null, NOW).stale, false);
});

test('監視が MT5 の側を読めなかった回：止まったと言わない・建玉を 0 と言わない・前に止まっていた事は残す', () => {
  const failed = { collection: { status: 'FAILED', last_ok_at: Z(NOW - 2 * MIN) }, runtime_status: 'UNKNOWN', kill_switch: { state: 'UNKNOWN' }, account_summary: { available: false }, position: { state: 'UNKNOWN', count: 0, positions: [] }, pnl: { available: false }, latest_bars: { H1: { close_time: null, status: 'NOT_READ' } } };
  const v = buildMt5View(status(failed), alerted(Z(NOW - DAY)), NOW);
  assert.deepEqual([v.state, v.program_running, v.open_positions, v.trades.count, v.safety.stopped, v.action.needed], ['unknown', null, null, null, true, false]);
  assert.match(text(v), /売買が止まったという意味ではありません/);
  assert.match(text(v), /今の建玉：分かりません/);
  assert.match(text(v), /最後に読めた時の記録/);
  assert.equal(buildMt5View(status(failed), null, NOW).safety.stopped, null);
});

test('口座番号・名前・残高・金額・password・path・broker の名は、どの形でも出ない', () => {
  const views = [status(), status(tripped(PRIVATE[4], Z(NOW - DAY))), status({ generated_at: Z(NOW - DAY) }), status({ kill_switch: { state: PRIVATE[1], reason: PRIVATE[0] }, runtime_status: PRIVATE[1], latest_bars: { H1: { close_time: PRIVATE[5], status: PRIVATE[6] } } })].map((d) => JSON.stringify(buildMt5View(d, null, NOW)));
  for (const v of views) for (const p of PRIVATE) assert.ok(!v.includes(p), p);
});

test('file が無い・壊れている・形が違う・大きすぎる・固まる・設定が違う：throw せず「分からない」と言う', () => {
  const cases = { missing: {}, broken: { 'monitor-status.json': '{"schema": "atl-mon' }, unreadable: { 'monitor-status.json': 'x'.repeat(600 * 1024) } };
  for (const [code, files] of Object.entries(cases)) {
    const m = monitor(files);
    try {
      const v = mt5View(m.config, 'biz-a', NOW);
      assert.equal(v.problem, code);
      assert.equal(v.stale, true);
      assert.match(text(v), /今の状態は分かりません/);
      assert.doesNotMatch(JSON.stringify(v), new RegExp(tmpdir()));
    } finally { m.done(); }
  }
  for (const d of [{}, { schema: 'atl-monitor-status-v2', generated_at: Z(NOW) }, { schema: 'atl-monitor-status-v1' }]) assert.equal(buildMt5View(d, null, NOW).problem, 'broken');
  // 項目が欠けた・型が違う file でも落ちない
  const odd = buildMt5View({ schema: 'atl-monitor-status-v1', generated_at: Z(NOW), collection: { status: 'OK' }, kill_switch: 7, latest_bars: [], pnl: 'x', position: { state: 'OPEN', positions: 'x' }, terminal: null, trade_journal: { trades: [null, 3] } }, { conditions: [] }, NOW);
  assert.equal(odd.state, 'unknown');
  assert.equal(odd.open_positions, null);
  // 許可待ちで固まる：時間で切る
  const hang = readJsonFile('/x', { spawn: (cmd, args, o) => { assert.equal(cmd, '/bin/cat'); assert.ok(o.timeout <= 3000); return { error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), status: null }; } });
  assert.equal(hang.code, 'blocked');
  assert.equal(mt5View({ snapshot: { mt5: { monitor_dir: '/x', businesses: ['biz-a'] } } }, 'biz-a', NOW, { read: () => { throw new Error('boom'); } }).problem, 'view_failed');
  assert.equal(mt5View({ snapshot: { mt5: { monitor_dir: 'relative', businesses: ['biz-a'] } } }, 'biz-a', NOW).problem, 'config_invalid');
  // 設定が無い・その business に出さない・businesses の形が違う：欄を出さない
  for (const c of [{}, { snapshot: {} }, { snapshot: { mt5: { monitor_dir: '/x', businesses: ['biz-b'] } } }, { snapshot: { mt5: { monitor_dir: '/x', businesses: 'biz-a' } } }, { snapshot: { mt5: { monitor_dir: '/x' } } }]) assert.equal(mt5View(c, 'biz-a', NOW), undefined);
});

const INTENTS = ['status.query', 'task.status'];
const CHANNEL = 'vps-intake';
function hub(mt5) {
  const env = makeEnv({ config: { sources: { 'duet-commander': { channels: [CHANNEL], businesses: ['biz-a', 'biz-b'], intents: INTENTS }, 'human-cli': { channels: ['local-cli'], businesses: ['biz-a', 'biz-b'] } } } });
  env.config.snapshot = { enabled: true, sources: { 'duet-commander': ['biz-a', 'biz-b'] }, ...(mt5 ? { mt5 } : {}) };
  return env;
}
const build = async (env) => Object.fromEntries((await buildSnapshots({ store: env.store, config: env.config, policy: env.policy, now: NOW })).map((s) => [s.business, { raw: s, body: JSON.parse(s.body) }]));

test('写し：決めた business にだけ入る・無い／壊れた file でも、ほかの欄は前と同じ・監視の file は変わらない', async () => {
  const m = monitor({ 'monitor-status.json': status(), 'alert-state.json': alerted(Z(NOW - DAY)) });
  const bare = hub(null);
  try {
    const before = await build(bare);
    assert.equal(before['biz-a'].body.mt5, undefined);
    const seen = () => readdirSync(m.dir).map((f) => [f, statSync(path.join(m.dir, f)).mtimeMs, readFileSync(path.join(m.dir, f), 'utf8')]);
    const files = seen();
    for (const [dir, state] of [[m.dir, 'running'], [path.join(m.dir, 'nothing-here'), 'unknown'], ['not-absolute', 'unknown']]) {
      const env = hub({ monitor_dir: dir, businesses: ['biz-a'] });
      try {
        const got = await build(env);
        const { mt5, ...rest } = got['biz-a'].body;
        assert.equal(mt5.state, state);
        assert.deepEqual(rest, before['biz-a'].body);
        assert.deepEqual(got['biz-b'].body, before['biz-b'].body);
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    }
    assert.deepEqual(seen(), files);
  } finally { m.done(); rmSync(bare.root, { recursive: true, force: true }); }
});

test('本文が大きい時：上限の中に収め、MT5 のそのまま伝える文は残す', async () => {
  const m = monitor({ 'monitor-status.json': status() });
  const env = hub({ monitor_dir: m.dir, businesses: ['biz-a'] });
  try {
    const full = (await build(env))['biz-a'].body;
    assert.ok(Buffer.byteLength(JSON.stringify(full.mt5)) < 2500);
    env.config.snapshot.progress = { vault_dir: '/x', projects: [{ id: 'p1', label: 'p', businesses: ['biz-a'], paths: ['x'] }] };
    const progress = () => ({ projects: [{ id: 'p1', recent: Array.from({ length: 5 }, () => ({ subject: 'x'.repeat(4000) })) }] });
    const [s] = (await buildSnapshots({ store: env.store, config: env.config, policy: env.policy, now: NOW, progress })).filter((x) => x.business === 'biz-a');
    assert.ok(Buffer.byteLength(s.body) <= MAX_BODY_BYTES);
    const b = JSON.parse(s.body);
    assert.deepEqual(b.mt5.lines, full.mt5.lines);
    assert.equal(b.mt5.how_to_read, undefined);
    assert.ok(b.runtime);
  } finally { m.done(); rmSync(env.root, { recursive: true, force: true }); }
});

test('往復：Duet の鍵で get_status_snapshot を 1 回呼ぶと mt5 の文が読める（今の VPS の受け口の code のまま）', async () => {
  const KEY = Buffer.from('7c'.repeat(32), 'hex');
  const duet = `etk_${'a'.repeat(64)}`;
  const m = monitor({ 'monitor-status.json': status(tripped('FEED_STALE', Z(NOW - DAY))) });
  const env = hub({ monitor_dir: m.dir, businesses: ['biz-a'] });
  const vps = await startIntake({ channelKey: KEY, channel: CHANNEL, sources: { 'duet-commander': { key_sha256: createHash('sha256').update(duet).digest('hex'), intents: INTENTS, businesses: ['biz-a', 'biz-b'] } }, stateDir: path.join(env.root, 'vps'), port: 0, clock: () => NOW, log: () => {} });
  try {
    const base = `http://127.0.0.1:${vps.port}`;
    const items = await buildSnapshots({ store: env.store, config: env.config, policy: env.policy, now: NOW });
    const r = await pushSnapshots({ baseUrl: base, key: KEY, now: () => NOW, channel: CHANNEL, items });
    assert.equal(r.ok, true, r.code);
    assert.deepEqual(r.rejected, []);
    const ask = async (business) => {
      const res = await fetch(`${base}/mcp`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': duet }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_status_snapshot', arguments: { business } } }) });
      return JSON.parse((await res.json()).result.content[0].text);
    };
    const a = await ask('biz-a');
    assert.equal(a.freshness, 'fresh');
    assert.match(a.snapshot.mt5.lines[0], /安全装置が働いて、新しい取引は止まっています/);
    assert.equal((await ask('biz-b')).snapshot.mt5, undefined);
  } finally { await new Promise((ok) => { vps.server.close(ok); }); m.done(); rmSync(env.root, { recursive: true, force: true }); }
});
