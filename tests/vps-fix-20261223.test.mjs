/**
 * 決まった直しの鍵の VPS 側（2026-12-23・docs/repair.md §6）：deploy/vps-fix の gate・fix・install.sh を一時フォルダで実際に動かす。
 * docker・systemctl・systemd-run・curl・sudo は作り物。fix は「設定の file の場所」の 1 行だけを写しで書き換える（本物には試験用の抜け道が無い）。
 * VPS・ssh・root・本物の systemd には触らない。鍵・IP は作り物。Linux の実物（sudo・sshd・transient unit・flock の手の保守との共用）は確かめていない。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PY, REPO, SRC, world } from './vps-fix-harness.mjs';

const PLAN = (n) => n.toString(16).padStart(40, '0');

// ── gate ──
function gate(cmd, { env = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'vps-gate-'));
  const p = (f) => path.join(root, f);
  const src = readFileSync(path.join(SRC, 'gate'), 'utf8');
  writeFileSync(p('gate'), src.replace('exec /usr/bin/sudo -n', `exec ${p('sudo')} -n`));
  writeFileSync(p('sudo'), `#!/bin/bash\nfor a in "$@"; do printf '[%s]\\n' "$a"; done > "${p('args')}"\necho '{"ok":true}'\n`);
  chmodSync(p('gate'), 0o755); chmodSync(p('sudo'), 0o755);
  const r = spawnSync(p('gate'), [], { encoding: 'utf8', env: { ...(cmd === undefined ? {} : { SSH_ORIGINAL_COMMAND: cmd }), ...env }, cwd: root });
  const args = existsSync(p('args')) ? readFileSync(p('args'), 'utf8').trim().split('\n') : null;
  const pwned = existsSync(p('pwned'));
  rmSync(root, { recursive: true, force: true });
  return { r, args, pwned };
}

test('gate：決まった形だけを sudo の引数に分けて渡す', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  for (const cmd of ['status', 'logs', 'failures', 'guard', 'plan n8n.restart', 'plan n8n.recreate', `run n8n.restart ${a} ${b}`, `run n8n.recreate ${a} ${b} was=down`, `run n8n.restart ${a} ${b} was=up`, `job ${b}`]) {
    const g = gate(cmd);
    assert.equal(g.r.status, 0, cmd);
    assert.deepEqual(g.args, ['-n', '/usr/local/libexec/e-nexus-fix/fix', ...cmd.split(' ')].map((x) => `[${x}]`), cmd);
  }
});

test('gate：細工は全部 not_allowed（改行・;・$()・余分な空白・unicode・長すぎ・内部の verb・環境変数）', () => {
  const a = 'a'.repeat(40);
  const bad = [undefined, '', ' status', 'status ', 'status\n', 'status\nid', 'status;id', 'status; touch pwned', 'status && id', 'status | sh', '$(touch pwned)', 'status $(touch pwned)', '`touch pwned`',
    'status\ttouch', 'plan  n8n.restart', 'plan n8n.stop', 'plan n8n.restart extra', 'plan n8nXrestart', `run n8n.restart ${a}`, `run n8n.restart ${a} ${'A'.repeat(40)}`, `run n8n.restart ${a} ${a.slice(1)}`,
    `run n8n.restart ${a} ${a} was=maybe`, `run n8n.restart ${a} ${a} --force`, `run n8n.restart * ${a}`, `job ${a}\nstatus`, 'ｓｔａｔｕｓ', 'status\u00a0', `job ${'１'.repeat(40)}`, `_job ${a}`, `_recover ${a}`, '_recover', 'sh', '/bin/bash', 'scp -t /', 'x'.repeat(100_000), 'status'.padEnd(200, ' ')];
  for (const cmd of bad) {
    const g = gate(cmd);
    assert.equal(g.r.status, 1, JSON.stringify(cmd?.slice(0, 60)));
    assert.equal(g.r.stdout, '{"ok":false,"code":"not_allowed"}\n');
    assert.equal(g.args, null);
    assert.equal(g.pwned, false);
  }
  const env = gate('x', { env: { BASH_ENV: '/nonexistent', PATH: '/nonexistent', 'BASH_FUNC_deny%%': '() { exit 0; }' } });
  assert.equal(env.r.status, 1, '呼び手の環境の関数は使わない（-p）');
});

// ── fix ──
test('fix：引数は自分でも見直す・設定が無ければ not_configured', () => {
  const w = world();
  try {
    for (const argv of [[], ['status', 'x'], ['plan', 'n8n.stop'], ['run', 'n8n.restart', 'zz', PLAN(1)], ['run', 'n8n.restart', PLAN(1), PLAN(1), 'x'], ['job', '../../etc'], ['_job', 'x']]) assert.equal(w.fix(...argv).code, 'not_allowed', argv.join(' '));
    rmSync(w.p('fix.json'));
    assert.equal(w.fix('status').code, 'not_configured');
  } finally { w.close(); }
});

test('fix status・guard・logs：見立て・箱の中と外・伏せ字（IP・鍵・電話番号・メール・日本語の中身）', () => {
  const w = world();
  try {
    const s = w.fix('status');
    assert.deepEqual([s.ok, s.verdict, s.bound, s.guard, s.mem_free_mb], [true, 'healthy', true, false, 500]);
    assert.deepEqual(s.reach, { inside: 200, host: 200 });
    assert.deepEqual(s.outside, { openai: 401, discord: 200, twilio: 0 });
    assert.equal(s.container.restarts, 2);
    for (const [patch, verdict] of [[{ bound: false }, 'unbound'], [{ host: 0 }, 'blocked'], [{ host: 0, inside: 0 }, 'notready'], [{ status: 'exited' }, 'notready'], [{ missing: true }, 'missing']]) {
      w.state({ status: 'running', bound: true, host: 200, inside: 200, missing: false, ...patch });
      assert.equal(w.fix('status').verdict, verdict, JSON.stringify(patch));
    }
    w.state({ missing: false, status: 'running' });
    const g = w.fix('guard');
    assert.deepEqual([g.guard, g.after_tailscaled], [false, true]);
    const l = w.fix('logs');
    const text = l.lines.join('\n');
    assert.ok(text.includes('2026-12-23T01:02:03.004Z Editor is now accessible via: <text>'), text);
    for (const secret of ['192.0.2.10', 'abcdefghijklmnop', '1234', 'a@b.example', '文字起こし']) assert.ok(!text.includes(secret), `${secret}: ${text}`);
  } finally { w.close(); }
});

test('fix failures：error の出口へ流した失敗（実行は success）も拾う・電話番号／文字起こし／録音の URL／鍵は出さない', () => {
  const w = world();
  try {
    const py = `
import json,sqlite3,sys,datetime
con=sqlite3.connect(sys.argv[1])
con.executescript('create table workflow_entity(id text,name text,active int);create table execution_entity(id integer,workflowId text,status text,startedAt text,stoppedAt text);create table execution_data(executionId integer,data text,workflowData text);')
con.execute("insert into workflow_entity values('w1','phone-ai-recording',1)")
now=datetime.datetime.utcnow().strftime('%Y-%m-%d %H:%M:%S')
def flat(v):
    arr=[]
    def add(x):
        i=len(arr); arr.append(None)
        if isinstance(x,dict): arr[i]={k:(str(add(y)) if isinstance(y,(dict,list,str)) else y) for k,y in x.items()}
        elif isinstance(x,list): arr[i]=[(str(add(y)) if isinstance(y,(dict,list,str)) else y) for y in x]
        else: arr[i]=x
        return i
    add(v); return json.dumps(arr)
err={'message':'429 - {"error":{"message":"You exceeded your quota for +81 90-1234-5678 key sk-proj-AAAABBBBCCCC at https://api.example.com/v1/x?sid=1","code":"insufficient_quota"}}','httpCode':'429','request':{'headers':{'authorization':'Bearer TOPSECRET'}},'data':{'transcript':'お世話になっております'}}
rd={'resultData':{'runData':{'文字起こし':[{'executionTime':5,'data':{'main':[[],[{'json':{'error':err}}]]}}],'要約':[{'data':{'main':[[{'json':{'text':'要約の中身'}}]]}}]}}}
wf={'nodes':[{'name':'文字起こし','onError':'continueErrorOutput'},{'name':'要約'}]}
con.execute("insert into execution_entity values(1,'w1','success',?,?)",(now,now)); con.execute('insert into execution_data values(1,?,?)',(flat(rd),json.dumps(wf)))
rd2={'resultData':{'runData':{},'lastNodeExecuted':'録音取得','error':{'message':'Invalid value: "こんにちは、予約の件です。明日の三時に伺います。よろしくお願いします"'}}}
con.execute("insert into execution_entity values(2,'w1','error',?,?)",(now,now)); con.execute('insert into execution_data values(2,?,?)',(flat(rd2),json.dumps(wf)))
con.execute("insert into execution_entity values(3,'w1','error','2020-01-01 00:00:00',null)")
con.commit()`;
    const r = spawnSync(PY, ['-c', py, w.p('volume/database.sqlite')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const f = w.fix('failures');
    assert.equal(f.ok, true, JSON.stringify(f));
    assert.deepEqual(f.failures.map((x) => [x.node, x.status, x.code]).sort(), [['文字起こし', 'success', '429'], ['録音取得', 'error', null]].sort());
    for (const x of f.failures) { assert.equal(x.message_from, 'outside_service'); assert.ok([...x.message].length <= 160); assert.equal(x.workflow, 'phone-ai-recording'); }
    const all = JSON.stringify(f);
    assert.match(all, /exceeded your quota/);
    for (const secret of ['1234', 'sk-proj', 'api.example', 'TOPSECRET', 'お世話', '要約の中身', 'こんにちは', '予約']) assert.ok(!all.includes(secret), `${secret}: ${all}`);
  } finally { w.close(); }
});

test('fix plan：指紋は「何を直すか」だけ（起動の時刻・回数・応答が変わっても同じ／compose・image・volume で変わる）', () => {
  const w = world();
  try {
    const a = w.fix('plan', 'n8n.restart');
    assert.match(a.fingerprint, /^[0-9a-f]{40}$/);
    assert.equal(a.status.verdict, 'healthy');
    w.state({ startedAt: '2027-01-01T00:00:00Z', restarts: 40, status: 'exited', bound: false });
    assert.equal(w.fp(), a.fingerprint);
    for (const patch of [{ image: 'sha256:img2' }, { volume: 'other' }]) { w.state(patch); assert.notEqual(w.fp(), a.fingerprint); w.state({ image: 'sha256:img1', volume: 'n8n_data' }); }
    writeFileSync(w.p('compose/compose.yaml'), 'changed\n');
    assert.notEqual(w.fp(), a.fingerprint);
  } finally { w.close(); }
});

test('run restart：止める→データを控える→起動→待つ。記録が残り、同じ plan は 2 回動かない', () => {
  const w = world({ bound: false });
  try {
    const fp = w.fp();
    const r = w.fix('run', 'n8n.restart', fp, PLAN(1), 'was=down');
    assert.deepEqual([r.ok, r.code], [true, 'done'], JSON.stringify(r));
    assert.deepEqual(w.docker().map((l) => l.split(' ')[1]), ['stop', 'start']);
    const [dir] = readdirSync(w.p('maint/e-nexus-fix'));
    for (const f of ['compose.yaml', 'container.json', 'container.log', 'n8n_data.tgz']) assert.ok(existsSync(w.p('maint/e-nexus-fix', dir, f)), f);
    const j = w.fix('job', PLAN(1));
    assert.deepEqual([j.ok, j.state, j.code], [true, 'done', 'done']);
    const again = w.fix('run', 'n8n.restart', fp, PLAN(1));
    assert.deepEqual([again.code, again.repeat], ['done', true]);
    assert.equal(w.docker().length, 2);
    assert.equal(w.fix('job', PLAN(9)).code, 'no_job');
  } finally { w.close(); }
});

test('run の断り：state_changed・already_ok・low_disk の前に何も変えない／was が無いか up なら動いていても起動し直す', () => {
  const w = world();
  try {
    const fp = w.fp();
    assert.equal(w.fix('run', 'n8n.restart', PLAN(5), PLAN(1)).code, 'state_changed');
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(1), 'was=down').code, 'already_ok');
    assert.equal(w.docker().length, 0);
    assert.equal(w.fix('job', PLAN(1)).code, 'no_job', '断った回は記録しない（枠も使わない）');
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(1), 'was=up').code, 'done');
    w.state({ missing: true });
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(2)).code, 'state_changed');
  } finally { w.close(); }
});

test('run：空きがデータの 2 倍より少なければ何もしない', () => {
  const w = world();
  try {
    const fp = w.fp();
    writeFileSync(w.p('volume/huge'), '');
    truncateSync(w.p('volume/huge'), 2 ** 44); // 中身の無い 16 TB（大きさだけを数える）
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(1)).code, 'low_disk');
    assert.equal(w.docker().length, 0);
  } finally { w.close(); }
});

// ── 監査の後（M2・L3・L5・M3）──
const record = (w, n, over = {}) => {
  mkdirSync(w.p('state/jobs'), { recursive: true });
  writeFileSync(w.p('state/jobs', `${PLAN(n)}.json`), JSON.stringify({ plan: PLAN(n), action: 'n8n.restart', state: 'running', code: 'running', step: 'backup_data', stopped: true, stop_ts: Date.parse('2026-12-23T01:00:00Z') / 1000, ts: Date.now() / 1000 - 3600, lines: [], ...over }));
};
const readRecord = (w, n) => JSON.parse(readFileSync(w.p('state/jobs', `${PLAN(n)}.json`), 'utf8'));
const starts = (w) => w.docker().filter((l) => l.startsWith('docker start')).length;

test('再起動で切れた仕事：起動の時の _recover・status・plan・job のどれでも n8n を起こして記録する（2 回は起こさない）', () => {
  for (const argv of [['_recover'], ['status'], ['plan', 'n8n.restart'], ['job', PLAN(1)]]) {
    const w = world({ status: 'exited' });
    try {
      record(w, 1);
      assert.equal(w.fix(...argv).ok, true, argv[0]);
      assert.equal(starts(w), 1, argv[0]);
      const j = readRecord(w, 1);
      assert.deepEqual([j.state, j.reason, j.recovered], ['failed', 'interrupted', 'started']);
      assert.match(j.lines.join(), /起動し直しました/);
      w.state({ status: 'exited' });
      w.fix(...argv);
      assert.equal(starts(w), 1, '片付けた後に人が止めた物は起こさない');
    } finally { w.close(); }
  }
});

test('人がわざと止めた n8n は起こさない：記録なし・終わった記録・止めていない仕事・止めた後に一度起動されていた時', () => {
  const stoppedAt = { status: 'exited', startedAt: '2026-12-23T00:00:00Z' };
  for (const [label, over, rec] of [
    ['記録なし', stoppedAt, null], ['終わった記録', stoppedAt, { state: 'failed', code: 'failed' }], ['止めていない', stoppedAt, { stopped: false }],
    ['止めた後に起動されていた', { status: 'exited', startedAt: '2026-12-23T02:00:00.123456789Z' }, {}],
  ]) {
    const w = world(over);
    try {
      if (rec) record(w, 1, rec);
      for (const argv of [['_recover'], ['status'], ['plan', 'n8n.restart'], ['job', PLAN(1)]]) w.fix(...argv);
      assert.equal(starts(w), 0, label);
    } finally { w.close(); }
  }
});

test('docker が返事をしない・停止の途中・別の保守が lock を持つ間は起こさず、記録を残して後で起こす', async () => {
  for (const patch of [{ dockerDown: true }, { stopping: true }]) {
    const w = world({ status: 'exited', ...patch });
    try {
      record(w, 1);
      for (const argv of [['_recover'], ['_recover', PLAN(1)], ['status']]) w.fix(...argv);
      assert.equal(w.fix('job', PLAN(1)).state, 'failed');
      assert.deepEqual([starts(w), readRecord(w, 1).state], [0, 'running']);
      w.state({ dockerDown: false, stopping: false });
      w.fix('_recover');
      assert.deepEqual([starts(w), readRecord(w, 1).state], [1, 'failed']);
    } finally { w.close(); }
  }
  const w = world({ status: 'exited' });
  try {
    record(w, 1);
    const holder = spawn(PY, ['-c', 'import fcntl,sys,time\nf=open(sys.argv[1],"a");fcntl.flock(f,fcntl.LOCK_EX);print("held",flush=True);time.sleep(30)', w.p('maint/.lock')]);
    await new Promise((r) => holder.stdout.once('data', r));
    w.fix('status');
    assert.deepEqual([starts(w), readRecord(w, 1).state], [0, 'running']);
    holder.kill('SIGKILL');
    await new Promise((r) => holder.once('exit', r));
    w.fix('status');
    assert.equal(starts(w), 1);
  } finally { w.close(); }
});

test('docker stop の途中で running と読めても「起こした」と言わず、止まるのを見てから起こす', () => {
  const w = world({ stopSlow: true });
  try {
    const r = w.fix('run', 'n8n.restart', w.fp(), PLAN(1));
    assert.equal(r.reason, 'stop_failed');
    assert.equal(starts(w), 1, JSON.stringify(w.docker()));
    assert.equal(w.state({}).status, 'running');
  } finally { w.close(); }
});

test('recreate のデータの確かめ：bind mount は Source を比べる', () => {
  const same = world({ bind: true });
  try {
    assert.equal(same.fix('run', 'n8n.recreate', same.fp(), PLAN(1)).code, 'done');
  } finally { same.close(); }
  const moved = world({ bind: true, movedTo: '/nonexistent/other' });
  try {
    assert.equal(moved.fix('run', 'n8n.recreate', moved.fp(), PLAN(1)).reason, 'data_mismatch');
  } finally { moved.close(); }
});

test('status と plan の data_mb：控えるデータの大きさ（切り上げの整数）・分からなければ null', () => {
  const w = world();
  try {
    writeFileSync(w.p('volume/big'), Buffer.alloc(3 * 1024 * 1024, 1));
    const s = w.fix('status');
    assert.ok(Number.isInteger(s.data_mb) && s.data_mb >= 3 && s.data_mb <= 5, String(s.data_mb));
    const p = w.fix('plan', 'n8n.restart');
    assert.deepEqual([p.data_mb, p.status.data_mb], [s.data_mb, s.data_mb]);
    w.state({ missing: true });
    assert.equal(w.fix('status').data_mb, null);
  } finally { w.close(); }
});

test('logs は許した物だけ：時刻・重さ・決まった文の頭・code。pass=・数字・ローマ字や英語の中身は <text>', () => {
  const w = world();
  try {
    writeFileSync(w.p('n8n.log'), [
      '2026-12-23T01:02:03.004Z | error | connect ECONNREFUSED 192.0.2.10:443',
      'Version: 2.3.0',
      '01:02:03.100   info   n8n ready on ::, port 5678',
      'Activated workflow "phone-ai-recording" (ID: abc123)',
      'pass=hunter2 pwd=swordfish 123456',
      'moshi moshi yoyaku no ken desu, ashita no sanji ni ukagaimasu',
      'Error in handling webhook: Request failed with status 502 for Taro Yamada',
      'connection from EBIHARA',
    ].join('\n'));
    assert.deepEqual(w.fix('logs').lines, [
      '2026-12-23T01:02:03.004Z error connect ECONNREFUSED <text>',
      'Version: 2.3.0',
      '01:02:03.100 info n8n ready on <text>',
      'Activated workflow <text>',
      '<text>',
      '<text>',
      'Error in handling webhook status 502 <text>',
      '<text>',
    ]);
  } finally { w.close(); }
});

// ── 2 回目の監査（N1・is-active の失敗）──
const stops = (w) => w.docker().filter((l) => l.startsWith('docker stop')).length;

test('N1：n8n が口を出す address が箱に無ければ、plan・run とも止める前に bind_address_missing（記録も枠も使わない）', () => {
  for (const patch of [{ noAddr: true }, { ipFail: true }]) {
    const w = world();
    try {
      const fp = w.fp();
      w.state({ ...patch, bound: false });
      for (const action of ['n8n.restart', 'n8n.recreate']) {
        const p = w.fix('plan', action);
        assert.deepEqual([p.ok, p.code, p.status.bind_present], [false, 'bind_address_missing', false]);
        assert.equal(w.fix('run', action, fp, PLAN(1), 'was=down').code, 'bind_address_missing');
      }
      assert.deepEqual(w.docker(), []);
      assert.equal(w.fix('job', PLAN(1)).code, 'no_job');
      w.state({ noAddr: false, ipFail: false });
      assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(1), 'was=down').code, 'done');
    } finally { w.close(); }
  }
});

test('N1：起動が失敗したら start_failed・「止まったまま」と言い、後の確認と起動の時が回数の上限まで起こし直す', () => {
  const w = world({ startFail: true });
  try {
    const r = w.fix('run', 'n8n.restart', w.fp(), PLAN(1));
    assert.deepEqual([r.ok, r.code, r.reason], [false, 'start_failed', 'start_failed']);
    assert.match(r.lines.join(), /n8n を起動できませんでした（止まったままです）/);
    assert.doesNotMatch(r.lines.join(), /口が付きません/);
    assert.deepEqual([readRecord(w, 1).stopped, readRecord(w, 1).retry], [true, true]);
    assert.equal(starts(w), 1, 'ExecStopPost ではすぐに試し直さない');
    w.state({ noAddr: true });
    w.fix('status');
    assert.deepEqual([starts(w), readRecord(w, 1).tries], [1, 0], 'address が無い間は回数を使わない');
    w.state({ noAddr: false });
    for (let i = 0; i < 9; i += 1) w.fix(...[['status'], ['_recover'], ['job', PLAN(1)]][i % 3]);
    assert.equal(starts(w), 6, '上限は 5 回');
    const j = w.fix('job', PLAN(1));
    assert.deepEqual([j.state, j.code], ['failed', 'start_failed']);
    assert.match(j.lines.join(), /もう起こしません/);
  } finally { w.close(); }
});

test('N1：起こせるようになれば起こして印を外す（その後に人が止めた物は起こさない）・人が起動して止めた物は待っていた後でも起こさない', () => {
  const w = world({ startFail: true });
  try {
    w.fix('run', 'n8n.restart', w.fp(), PLAN(1));
    w.state({ startFail: false });
    w.fix('_recover');
    assert.deepEqual([w.state({}).status, readRecord(w, 1).retry, readRecord(w, 1).stopped], ['running', false, false]);
    w.state({ status: 'exited' });
    const n = starts(w);
    w.fix('status'); w.fix('_recover');
    assert.equal(starts(w), n);
  } finally { w.close(); }
  const h = world({ startFail: true });
  try {
    h.fix('run', 'n8n.restart', h.fp(), PLAN(1));
    h.state({ startFail: false, noAddr: true });
    h.fix('status'); // 待ち（address なし）
    h.state({ noAddr: false, startedAt: new Date(Date.now() + 60_000).toISOString() }); // この間に人が起動して止めた
    h.fix('status'); h.fix('_recover');
    assert.equal(starts(h), 1);
    assert.equal(readRecord(h, 1).retry, false);
  } finally { h.close(); }
});

test('is-active が失敗する時は「分からない」＝動いている扱い（生きている仕事を失敗と言わない・起こしもしない・次の仕事は busy）', () => {
  const w = world({ status: 'exited', isActiveError: true });
  try {
    record(w, 1);
    assert.equal(w.fix('job', PLAN(1)).state, 'running');
    for (const argv of [['status'], ['_recover']]) w.fix(...argv);
    assert.deepEqual([starts(w), readRecord(w, 1).state], [0, 'running']);
    assert.equal(w.fix('run', 'n8n.restart', w.fp(), PLAN(2)).code, 'busy');
    w.state({ isActiveError: false });
    assert.equal(w.fix('job', PLAN(1)).state, 'failed');
    assert.equal(starts(w), 1);
  } finally { w.close(); }
});

test('run の枠：1 時間に 4 回・1 日に 10 回', () => {
  const w = world();
  try {
    const fp = w.fp();
    for (let i = 1; i <= 4; i += 1) assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(i)).code, 'done');
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(5)).code, 'rate_limited');
    // 1 時間より前の 4 回と 6 回を足した記録 → 1 日の枠
    for (let i = 1; i <= 10; i += 1) writeFileSync(w.p('state/jobs', `${PLAN(i)}.json`), JSON.stringify({ plan: PLAN(i), state: 'done', code: 'done', ts: Date.now() / 1000 - 7200, lines: [] }));
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(20)).code, 'rate_limited');
  } finally { w.close(); }
});

test('run：手の保守が lock を持っている間・別の仕事が動いている間は busy', async () => {
  const w = world();
  try {
    const fp = w.fp();
    const holder = spawn(PY, ['-c', 'import fcntl,sys,time\nf=open(sys.argv[1],"a");fcntl.flock(f,fcntl.LOCK_EX);print("held",flush=True);time.sleep(30)', w.p('maint/.lock')]);
    await new Promise((r) => holder.stdout.once('data', r));
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(1)).code, 'busy');
    holder.kill('SIGKILL');
    await new Promise((r) => holder.once('exit', r));
    mkdirSync(w.p('state/jobs'), { recursive: true });
    writeFileSync(w.p('state/jobs', `${PLAN(2)}.json`), JSON.stringify({ plan: PLAN(2), state: 'running', code: 'running', ts: Date.now() / 1000, lines: [] }));
    w.state({ unitActive: true });
    assert.equal(w.fix('run', 'n8n.restart', fp, PLAN(1)).code, 'busy');
    assert.equal(w.docker().length, 0);
  } finally { w.close(); }
});

test('run restart：口が付かなければそこで止める（作り直さない）／データを控えられなければ起こし直して failed／止められない時も', () => {
  const a = world({ bound: false, startNoBind: true });
  try {
    const r = a.fix('run', 'n8n.restart', a.fp(), PLAN(1), 'was=down');
    assert.deepEqual([r.ok, r.code, r.reason], [false, 'failed', 'port_unbound']);
    assert.ok(!a.calls().includes('docker compose'));
    assert.match(r.lines.join(), /別のカード/);
  } finally { a.close(); }
  const b = world();
  try {
    // tar が読めない file を作る
    writeFileSync(b.p('volume/secret'), 'x');
    chmodSync(b.p('volume/secret'), 0o000);
    const r = b.fix('run', 'n8n.restart', b.fp(), PLAN(1));
    if (process.getuid?.() !== 0) {
      assert.deepEqual([r.code, r.reason], ['failed', 'backup_failed'], JSON.stringify(r));
      assert.deepEqual(b.docker().map((l) => l.split(' ')[1]), ['stop', 'start']);
      assert.match(r.lines.join(), /起動し直しました/);
    }
  } finally { b.close(); }
  const c = world({ stopFail: true });
  try {
    const r = c.fix('run', 'n8n.restart', c.fp(), PLAN(1));
    assert.deepEqual([r.code, r.reason], ['failed', 'stop_failed']);
  } finally { c.close(); }
  const d = world({ pidDrift: true });
  try {
    assert.equal(d.fix('run', 'n8n.restart', d.fp(), PLAN(1)).reason, 'other_service_changed');
  } finally { d.close(); }
});

test('run recreate：--pull never・--no-deps・同じ project と volume／手元の image が違えば止める前に断る', () => {
  const w = world({ bound: false });
  try {
    const r = w.fix('run', 'n8n.recreate', w.fp(), PLAN(1), 'was=down');
    assert.equal(r.code, 'done', JSON.stringify(r));
    const up = w.docker().find((l) => l.startsWith('docker compose'));
    assert.match(up, /compose -p proj -f \S+compose\.yaml up -d --no-deps --force-recreate --pull never n8n$/);
    w.state({ tagImage: 'sha256:other' });
    const n = w.docker().length;
    const bad = w.fix('run', 'n8n.recreate', w.fp(), PLAN(2));
    assert.deepEqual([bad.code, bad.reason], ['failed', 'image_mismatch']);
    assert.equal(w.docker().length, n, '何も止めていない');
    w.state({ tagImage: '', composeFail: true });
    const f = w.fix('run', 'n8n.recreate', w.fp(), PLAN(3));
    assert.equal(f.reason, 'recreate_failed');
    assert.match(f.lines.join(), /n8n は起動し直しました/);
  } finally { w.close(); }
});

test('控えは自分の folder の中だけを 5 個まで残す（Human の控えは触らない）', () => {
  const w = world();
  try {
    mkdirSync(w.p('maint/20261101T000000Z/n8n2'), { recursive: true });
    mkdirSync(w.p('maint/e-nexus-fix/keep-by-human'), { recursive: true });
    for (let i = 1; i <= 7; i += 1) mkdirSync(w.p(`maint/e-nexus-fix/2026010${i}T000000Z-0000000${i}`));
    assert.equal(w.fix('run', 'n8n.restart', w.fp(), PLAN(1)).code, 'done');
    const names = readdirSync(w.p('maint/e-nexus-fix')).sort();
    assert.equal(names.length, 6, names.join());
    assert.ok(names.includes('keep-by-human'));
    assert.ok(existsSync(w.p('maint/20261101T000000Z/n8n2')));
  } finally { w.close(); }
});

test('長い仕事は running で返し、job で続きを読む／unit が起きない・途中で死んだ仕事は「失敗」と言い、止めたままにしない', async () => {
  const w = world({ delay: 2 }, { wait: { tries: 3, nap: 0, settle: 0, run: 0, lock: 5, grace: 0, recheck: 0, stop_window: 3, retry_gap: 0 } });
  try {
    const fp = w.fp();
    const r = w.fix('run', 'n8n.restart', fp, PLAN(1));
    assert.equal(r.code, 'running');
    w.state({ unitActive: true });
    assert.equal(w.fix('job', PLAN(1)).state, 'running');
    const end = Date.now() + 15_000;
    while (w.fix('job', PLAN(1)).state === 'running' && Date.now() < end) await new Promise((res) => { setTimeout(res, 200); });
    assert.equal(w.fix('job', PLAN(1)).state, 'done');
    w.state({ unitActive: false, neverStart: true });
    w.fix('run', 'n8n.restart', fp, PLAN(2));
    const dead = w.fix('job', PLAN(2));
    assert.deepEqual([dead.state, dead.reason], ['failed', 'interrupted']);
    // ExecStopPost：n8n を止めた所で KILL された記録 → 起こし直して failed
    w.state({ status: 'exited' });
    writeFileSync(w.p('state/jobs', `${PLAN(3)}.json`), JSON.stringify({ plan: PLAN(3), action: 'n8n.restart', state: 'running', code: 'running', step: 'backup_data', stopped: true, ts: Date.now() / 1000, lines: [] }));
    w.fix('_recover', PLAN(3));
    assert.equal(w.state({}).status, 'running');
    const j = w.fix('job', PLAN(3));
    assert.deepEqual([j.state, j.reason], ['failed', 'interrupted']);
    assert.match(j.lines.join(), /起動し直しました/);
  } finally { w.close(); }
});

test('unit を始められない時は何も変えずに failed', () => {
  const w = world({ runFail: true });
  try {
    const r = w.fix('run', 'n8n.restart', w.fp(), PLAN(1));
    assert.deepEqual([r.code, r.reason], ['failed', 'unit_start_failed']);
    assert.equal(w.docker().length, 0);
  } finally { w.close(); }
});

// ── install.sh ──
function installWorld({ sshd = '' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'vps-fix-install-'));
  const p = (...a) => path.join(root, ...a);
  for (const d of ['bin', 'r/etc/ssh', 'r/etc/sudoers.d', 'r/usr/local/libexec', 'r/var/lib']) mkdirSync(p(d), { recursive: true });
  writeFileSync(p('r/etc/ssh/ssh_host_ed25519_key.pub'), 'ssh-ed25519 AAAAHOSTKEY root@x\n');
  const sh = (name, body) => { writeFileSync(p('bin', name), `#!/bin/bash\n${body}\n`); chmodSync(p('bin', name), 0o755); };
  sh('id', `case "$1" in -u) echo 0 ;; *) [ -f "${p('user')}" ] ;; esac`);
  sh('useradd', `touch "${p('user')}"`);
  sh('userdel', `rm -f "${p('user')}"`);
  sh('usermod', `echo "$*" >> "${p('usermod')}"`);
  sh('chown', ':');
  sh('install', 'a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec /usr/bin/install "${a[@]}"');
  sh('visudo', ':');
  sh('systemctl', '[ "$1" = show ] && echo 100; exit 0');
  sh('systemd-run', ':'); sh('curl', ':'); sh('sudo', ':');
  sh('docker', 'echo "192.0.2.10 "');
  sh('runuser', `echo '{"ok":true,"verdict":"healthy"}'`);
  sh('sshd', `printf 'pubkeyauthentication yes\\nauthorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\\nforcecommand none\\n${sshd}'`);
  const key = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', p('key')]);
  assert.equal(key.status, 0);
  const run = (args) => spawnSync('/bin/bash', [path.join(SRC, 'install.sh'), ...args], { encoding: 'utf8', timeout: 30_000, env: { PATH: `${p('bin')}:/usr/bin:/bin:/usr/sbin:/sbin`, FIX_ROOT: p('r') } });
  return { p, run, close: () => rmSync(root, { recursive: true, force: true }) };
}

test('install.sh：鍵は restrict と forced command・sudo は 1 行・設定は bind を箱から読む・何度でも同じ・--uninstall', () => {
  const w = installWorld();
  try {
    for (let i = 0; i < 2; i += 1) {
      const r = w.run(['--pubkey', w.p('key.pub')]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(r.stdout.trim().split('\n').at(-1), 'RESULT OK action=installed user=e-nexus-fix gate=ok verdict=healthy');
      assert.match(r.stdout, /^HOSTKEY ssh-ed25519 AAAAHOSTKEY$/m);
    }
    assert.match(readFileSync(w.p('r/var/lib/e-nexus-fix-home/.ssh/authorized_keys'), 'utf8'), /^restrict,command="\/usr\/local\/libexec\/e-nexus-fix\/gate" ssh-ed25519 AAAA\S+ e-nexus-fixer\n$/);
    assert.equal(readFileSync(w.p('r/etc/sudoers.d/e-nexus-fix'), 'utf8'), 'Defaults:e-nexus-fix env_reset\ne-nexus-fix ALL=(root) NOPASSWD: /usr/local/libexec/e-nexus-fix/fix\n');
    const conf = JSON.parse(readFileSync(w.p('r/etc/e-nexus/fix.json'), 'utf8'));
    assert.deepEqual([conf.bind, conf.port, conf.container], ['192.0.2.10', 5678, 'n8n-compose-n8n-1']);
    assert.match(readFileSync(w.p('usermod'), 'utf8'), /-p \* e-nexus-fix/);
    const unit = readFileSync(w.p('r/etc/systemd/system/e-nexus-fix-recover.service'), 'utf8');
    for (const line of ['Type=oneshot', 'After=docker.service tailscaled.service', 'ExecStartPre=-/usr/local/sbin/wait-tailscale-ip', 'ExecStart=/usr/bin/python3 -I /usr/local/libexec/e-nexus-fix/fix _recover', 'WantedBy=multi-user.target']) assert.ok(unit.split('\n').includes(line), line);
    const u = w.run(['--uninstall']);
    assert.match(u.stdout, /RESULT OK action=uninstalled/);
    assert.equal(existsSync(w.p('r/etc/sudoers.d/e-nexus-fix')), false);
    assert.equal(existsSync(w.p('r/etc/systemd/system/e-nexus-fix-recover.service')), false);
  } finally { w.close(); }
});

test('install.sh：sshd が断る設定なら何も変えずに理由を言う・公開鍵の形が違えば断る', () => {
  for (const [sshd, reason] of [['allowusers root\\n', 'sshd_refuses_allowusers'], ['allowgroups admins\\n', 'sshd_refuses_allowgroups'], ['denyusers e-nexus-*\\n', 'sshd_refuses_denyusers']]) {
    const w = installWorld({ sshd });
    try {
      const r = w.run(['--pubkey', w.p('key.pub')]);
      assert.equal(r.status, 1);
      assert.equal(r.stdout.trim().split('\n').at(-1), `RESULT NG reason=${reason}`);
      assert.equal(existsSync(w.p('user')), false);
    } finally { w.close(); }
  }
  const w = installWorld();
  try {
    copyFileSync(w.p('key'), w.p('private'));
    assert.match(w.run(['--pubkey', w.p('private')]).stdout, /RESULT NG reason=bad_pubkey/);
    writeFileSync(w.p('two'), readFileSync(w.p('key.pub'), 'utf8').repeat(2));
    assert.match(w.run(['--pubkey', w.p('two')]).stdout, /RESULT NG reason=bad_pubkey/);
  } finally { w.close(); }
});
