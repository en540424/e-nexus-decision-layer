/**
 * hermes-op（root 所有の専用 perl・2026-12-21）：生成した perl を、自分の user を "hermes" とした偽の layout で /usr/bin/perl -T に直接動かす
 * （本番との違いは layout の path と user だけ。perl の中に試験用の切替は無い）。本物の sandbox-exec・偽の Hermes（python）・課金なし。
 * 引数の検査・user の検査・check・probe・run（台帳・上限・止めの印・排他・model の入れ替え）・鍵が出力に出ないこと・環境変数が引き継がれないこと・
 * profile と指示文が JS の正本と同じこと・opSys が runWork をそのまま通ること・probe の cache・静的な形の検査。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import {
  buildHermesOp, expandProfile, expandPrompt, HERMES_OP_PATH, opConstants, opKinds, productionOpLayout, profileTemplate, SUDOERS_FILE, sudoersLine,
} from '../scripts/lib/hermes-op-build.mjs';
import { buildProfile, inProcessCommand, productionParams, runtimeBootstrap, WORK_HOME_NAME, WORK_SOUL_MD } from '../scripts/lib/hermes-sandbox.mjs';
import { classifyProbe, layoutParams, opSys, parseOpOutput, productionLayout } from '../scripts/hermes-work.mjs';
import { costJpy, HARD_CAP_JPY, MAX_RUNS_PER_DAY, PER_TASK_CAP_JPY } from '../scripts/lib/task-hub/hermes-budget.mjs';
import { RUN_SECONDS, runWork, workPrompt } from '../scripts/lib/task-hub/hermes-work.mjs';
import { approve, confirmCodeOf } from '../scripts/lib/task-hub/approval.mjs';
import { ingestInbox } from '../scripts/lib/task-hub/intake.mjs';
import { runOnce } from '../scripts/lib/task-hub/runner.mjs';
import { dropInbox, envelope, keyFor, makeEnv, seal } from './task-hub-helpers.mjs';

const isMac = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') && existsSync('/usr/bin/perl');
const PYTHON = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find((p) => existsSync(p)) ?? null;
const full = isMac && PYTHON !== null;
const KEY = `sk-ant-${'k'.repeat(40)}`;
const TID = 't-20261221120000-0a1b2c3d';
const TID2 = 't-20261221120001-0a1b2c3e';
const TOK = 'abcdef012345';
const noWait = async () => null;

/** hermes_cli.main の形の偽物。MODE：ok・echo（環境と指示文を結果に入れる）・print_key・evil_model・big・nousage・hang */
const FAKE_MAIN = String.raw`import json, os, re, sys, time
from pathlib import Path
MODE = (Path(__file__).resolve().parent.parent / 'fake_mode').read_text().strip()
def _atomic(path, text):
    import secrets
    tmp = os.path.join(os.path.dirname(path), '.hermes-tmp.' + secrets.token_hex(6))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
    with open(fd, 'wb') as fh:
        fh.write(text.encode('utf-8'))
    os.replace(tmp, path)
def _usage(path, d):
    if path:
        Path(path).write_text(json.dumps(d))
def _run_and_exit_oneshot(prompt, *, model=None, provider=None, toolsets=None, skills=None, usage_file=None, resume=None, reasoning=None):
    home = Path(os.environ['HERMES_HOME'])
    for s in ['sessions', 'logs', 'logs/curator', 'pairing', 'image_cache', 'audio_cache']:
        (home / s).mkdir(parents=True, exist_ok=True)
    (home / 'state.db').touch()
    if 'invalid' in os.environ.get('ANTHROPIC_API_KEY', ''):
        _usage(usage_file, {'completed': False, 'failed': True, 'api_calls': 1})
        sys.stdout.write("Anthropic rejected your API key, so the model can't be reached. Update it in Settings.\n")
        sys.stdout.flush()
        os._exit(2)
    if MODE == 'hang':
        time.sleep(60)
    key = os.environ.get('ANTHROPIC_API_KEY', '')
    tiny = {'model': 'claude-haiku-5-5', 'api_calls': 1, 'input_tokens': 1, 'output_tokens': 1, 'completed': True}
    if MODE == 'tiny_hang':
        _usage(usage_file, tiny)
        time.sleep(60)
    if MODE == 'tiny_fail':
        _usage(usage_file, tiny)
        os._exit(3)
    if MODE == 'cut_out':
        sys.stdout.write('y' * 1000 + key + 'z' * 2973)
        sys.stderr.write('y' * 1000 + key + 'z' * 5973)
    if MODE == 'bigout':
        sys.stdout.write('y' * 37836 + key + 'y' * (300000 - 37836 - len(key)))
        sys.stdout.flush()
    if MODE == 'print_key':
        sys.stdout.write('KEY=' + key + '\n')
        sys.stderr.write('ERR KEY=' + key + '\n')
        (home / 'logs' / 'agent.log').write_text('log line with ' + key + '\n')
    m_in = re.search(r'read_file to read (\S+) \.', prompt)
    m_out = re.search(r'create (\S+/(t-[0-9]{14}-[0-9a-f]{8})\.json) containing', prompt)
    body = json.loads(Path(m_in.group(1)).read_text())
    doc = {'v': 1, 'task_id': m_out.group(2), 'status': 'done', 'summary': 'done: ' + str(body.get('title', ''))}
    if MODE == 'echo':
        doc['env_keys'] = sorted(os.environ.keys())
        doc['base_url'] = os.environ.get('ANTHROPIC_BASE_URL')
        doc['prompt'] = prompt
        doc['home'] = os.environ.get('HOME')
    _atomic(m_out.group(1), json.dumps(doc, ensure_ascii=False))
    u = {'model': 'claude-haiku-5-5', 'api_calls': 1, 'input_tokens': 12, 'output_tokens': 7, 'completed': True}
    if MODE == 'evil_model':
        u['model'] = 'claude-opus-5-0'
    if MODE == 'big':
        u['input_tokens'] = 100000000
    if MODE != 'nousage':
        _usage(usage_file, u)
    sys.stdout.write('done\n')
    sys.stdout.flush()
    os._exit(0)
def _run_oneshot_from_args(args):
    sys.stderr.write('Error: Gateway inaccessible: authorization\n')
    sys.exit(1)
def main():
    import argparse
    p = argparse.ArgumentParser(prog='hermes')
    p.add_argument('-z', '--oneshot')
    p.add_argument('-t', '--toolsets')
    p.add_argument('--usage-file')
    p.add_argument('-r', '--resume')
    a = p.parse_args(sys.argv[1:])
    if a.oneshot is not None:
        _run_oneshot_from_args(a)
    return 0
`;

function world(over = {}) {
  const R = realpathSync(mkdtempSync(path.join(tmpdir(), 'hermes-op-')));
  const U = path.join(R, 'Users');
  const H = path.join(U, 'hermes');
  const root = path.join(H, '.hermes');
  const code = path.join(root, 'hermes-agent');
  const d = (p) => { mkdirSync(p, { recursive: true, mode: 0o700 }); return p; };
  for (const p of [path.join(code, 'hermes_cli'), path.join(root, 'tools/python-3.14.7+20260901-darwin-arm64/bin'), path.join(root, 'installs'), path.join(root, 'plugins'), path.join(H, '.local/bin'), path.join(H, 'work'), path.join(R, 'vf')]) d(p);
  writeFileSync(path.join(code, 'hermes_bootstrap.py'), '');
  writeFileSync(path.join(code, 'hermes_cli/__init__.py'), '');
  writeFileSync(path.join(code, 'hermes_cli/main.py'), FAKE_MAIN);
  writeFileSync(path.join(code, 'fake_mode'), 'ok');
  const py = path.join(root, 'tools/python-3.14.7+20260901-darwin-arm64/bin/python3');
  if (PYTHON) symlinkSync(PYTHON, py);
  writeFileSync(path.join(root, '.env'), `ANTHROPIC_API_KEY=${KEY}\n`, { mode: 0o600 });
  writeFileSync(path.join(root, 'state.db'), 'gateway state');
  writeFileSync(path.join(root, 'config.yaml'), '{}');
  const rc = path.join(H, '.local/bin/rc.json');
  writeFileSync(rc, `${JSON.stringify([py, '-I', '-c', runtimeBootstrap(root)])}\n`);
  writeFileSync(path.join(H, '.local/bin/hermes'), '#!/bin/sh\n[ "$1" = "--print-runtime-command" ] && exec /bin/cat "$(dirname "$0")/rc.json"\nexit 1\n', { mode: 0o755 });
  const shared = d(path.join(U, 'Shared/w'));
  const inbox = d(path.join(shared, 'inbox'));
  const outbox = d(path.join(shared, 'outbox'));
  const brief = path.join(shared, 'brief.json');
  writeFileSync(brief, '{}');
  const layout = {
    ...productionOpLayout(), user: userInfo().username, home: H, root, workHome: path.join(root, WORK_HOME_NAME), bin: path.join(H, '.local/bin/hermes'),
    inbox, outbox, brief, usage: path.join(H, 'work/run-usage.json'), probeUsage: path.join(H, 'work/probe-usage.json'), opState: path.join(H, 'work/e-nexus-op'),
    usersRoot: U, systemTmp: path.join(R, 'vf'), probeSeconds: 20, runSeconds: 4, boundary: [], ...over,
  };
  const x = {
    R, U, H, root, layout, inbox, outbox, brief, py, rc, mode: (m) => writeFileSync(path.join(code, 'fake_mode'), m), outputs: [],
  };
  x.install = (l = layout) => { const f = path.join(R, 'hermes-op'); writeFileSync(f, buildHermesOp({ layout: l }), { mode: 0o755 }); x.opFile = f; return f; };
  x.install();
  /** 呼び出し側（enexus 相当）の環境は汚れていても、perl は引き継がない */
  x.call = (args, { timeout = 120_000, env = {} } = {}) => {
    const r = spawnSync('/usr/bin/perl', ['-T', x.opFile, ...args], {
      encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      env: { PATH: '/usr/bin:/bin', ANTHROPIC_BASE_URL: 'https://evil.example.invalid', EVIL_VAR: '1', PYTHONPATH: '/evil', HERMES_HOME: '/evil', ANTHROPIC_API_KEY: 'sk-ant-evil', ...env },
    });
    x.outputs.push(`${r.stdout}\n${r.stderr}`);
    return { status: r.status, out: String(r.stdout).trim(), json: parseOpOutput(r), stderr: r.stderr };
  };
  x.request = (id = TID, title = '週報') => writeFileSync(path.join(inbox, `${id}.json`), JSON.stringify({ task_id: id, title, body: 'notes を要約する' }));
  x.clean = () => rmSync(R, { recursive: true, force: true });
  return x;
}

test('perl の形（静的）：-T・strict・環境変数は自分で置く PATH だけ・system/exec は list 形だけ・backtick も qx も pipe open も無い・設定 file を読まない', () => {
  const src = buildHermesOp({ layout: { ...productionOpLayout(), user: 'hermes' } });
  assert.match(src, /^#!\/usr\/bin\/perl -T\n/);
  assert.match(src, /\nuse strict;\nuse warnings;\n/);
  const [pre, rest] = src.split("<<'HERMES_OP_CONSTANTS');\n");
  const [blobText, post] = rest.split('\nHERMES_OP_CONSTANTS\n');
  const code = pre + post;
  const envUses = [...code.matchAll(/\$ENV\{[^}]*\}[^;\n]*/g)].map((m) => m[0]);
  assert.deepEqual(envUses, ["$ENV{PATH} = '/usr/bin:/bin:/usr/sbin:/sbin'"], '環境変数を読まない・置くのは PATH だけ');
  assert.ok(!/%ENV\s*=\s*\(?\s*%ENV/.test(code));
  assert.ok(!/\bsystem\b/.test(code), 'system を使わない');
  assert.ok(!/`/.test(code) && !/\bqx\b/.test(code), 'backtick・qx を使わない');
  const execs = [...code.matchAll(/(?<![-\w/'])exec\b[^\n;]*/g)].map((m) => m[0].trim());
  assert.ok(execs.length >= 1 && execs.every((e) => /^exec \{ \$argv->\[0\] \} @\$argv/.test(e)), `exec は list 形だけ: ${execs.join(' | ')}`);
  assert.ok(!/open\([^)]*['"][|]/.test(code) && !/open\([^)]*\|\s*['"]/.test(code), 'pipe open が無い');
  assert.ok(!/\beval\s*['"$]/.test(code), '文字列の eval が無い');
  assert.ok(!/\brequire\b/.test(code) && !/\bdo\s+['"$]/.test(code), '外の file を読み込まない');
  // 定数は heredoc の JSON 1 つだけ（file・環境変数・引数からは来ない）
  assert.equal(src.split("<<'HERMES_OP_CONSTANTS'").length, 2);
  const blob = JSON.parse(blobText);
  assert.deepEqual(blob, JSON.parse(JSON.stringify(opConstants({ ...productionOpLayout(), user: 'hermes' }))));
  assert.equal(blob.user, 'hermes');
});

test('sudoers の 1 行と配置の定数：hermes として・password なし・hermes-op の 1 つの絶対 path だけ', () => {
  assert.equal(HERMES_OP_PATH, '/usr/local/libexec/e-nexus-hermes/hermes-op');
  assert.equal(SUDOERS_FILE, '/etc/sudoers.d/e-nexus-hermes-op');
  assert.equal(sudoersLine('enexus'), 'enexus ALL=(hermes) NOPASSWD: /usr/local/libexec/e-nexus-hermes/hermes-op');
  assert.ok(!/\bALL\s*$/.test(sudoersLine()), 'command は ALL にしない');
  assert.ok(!sudoersLine().includes('/bin/sh') && !sudoersLine().includes('/usr/bin/env'));
});

test('本番の layout：productionLayout・productionParams と同じ値（user・home・root・業務の home・bin・usage・境界）・指示と profile は JS の正本', () => {
  const O = productionOpLayout({ home: '/Users/enexus' });
  const L = productionLayout();
  for (const k of ['user', 'home', 'root', 'workHome', 'bin', 'usage', 'probeUsage', 'usersRoot', 'systemTmp', 'probeSeconds']) assert.equal(O[k], L[k], k);
  assert.equal(O.runSeconds, null);
  assert.deepEqual(O.boundary, ['/Users/enexus', '/Users/enexus/e-nexus-runtime', '/Users/enexus/.enexus']);
  assert.equal(O.opState, '/Users/hermes/work/e-nexus-op');
  assert.equal(O.inbox, '/Users/Shared/e-nexus-hermes/work/inbox');
  assert.equal(O.outbox, '/Users/Shared/e-nexus-hermes/work/outbox');
  assert.equal(O.brief, '/Users/Shared/e-nexus-hermes/status/runtime-brief.json');
  const q = { request: `${O.inbox}/${TID}.json`, brief: O.brief, result: `${O.outbox}/${TID}.json`, usage: O.usage };
  assert.equal(expandProfile(profileTemplate(O), TID, O.usage), buildProfile(productionParams(q)), '雛形 → 1 件の profile は buildProfile と同じ');
  assert.equal(expandProfile(profileTemplate(O), TID, O.usage), buildProfile(layoutParams(L, q)));
});

test('生成した profile は buildProfile と同じ（テストの layout・probe の usage でも）・指示文は workPrompt と同じ（種類ごと）・種類は KIND_GUIDES から', () => {
  const O = { ...productionOpLayout(), user: 'hermes' };
  const c = opConstants(O);
  for (const usage of [O.usage, O.probeUsage]) {
    assert.equal(expandProfile(c.profile, TID, usage), buildProfile(layoutParams(productionLayout(), { request: `${O.inbox}/${TID}.json`, brief: O.brief, result: `${O.outbox}/${TID}.json`, usage })));
  }
  assert.deepEqual(c.kinds, opKinds());
  assert.ok(c.kinds.includes('none') && c.kinds.includes('ops_review'));
  for (const k of c.kinds) {
    assert.equal(expandPrompt(c.prompts[k], TID, TOK), workPrompt({ inboxFile: `${O.inbox}/${TID}.json`, briefFile: O.brief, outboxFile: `${O.outbox}/${TID}.json`, taskId: TID, runToken: TOK, kind: k === 'none' ? null : k }), k);
  }
  assert.equal(c.soul, WORK_SOUL_MD);
  assert.equal(c.bootstrap, runtimeBootstrap(O.root));
  assert.equal(c.runSeconds, RUN_SECONDS);
  assert.throws(() => buildHermesOp({ layout: { ...O, root: '/Users/hermes/.hermes"; x' } }), /safe absolute path/);
});

test('引数の検査：task id・token・種類・個数・未知の sub-command は bad_args（exit 2）で何も動かさない（状態の dir も作らない）', { skip: !isMac }, () => {
  const x = world();
  try {
    const bad = [[], ['nope'], ['ping', 'x'], ['spend', 'x'], ['diag', 'x'], ['check'], ['check', TID], ['check', 'bad', TOK], ['check', TID, 'ZZZ'], ['check', TID, TOK, 'extra'],
      ['probe', `${TID}\n`, TOK], ['probe', TID, 'abcdef01234'], ['probe', TID, 'ABCDEF012345'], ['probe', `../${TID}`, TOK], ['probe', TID, `${TOK}0`],
      ['run', TID, TOK], ['run', TID, TOK, 'evil'], ['run', TID, TOK, 'none', 'x'], ['run', TID, TOK, 'NONE'], ['run', TID, TOK, '$(id)'], ['run', `${TID} `, TOK, 'none'], ['--help'], ['-e', '1'], ['']];
    for (const a of bad) {
      const r = x.call(a);
      assert.equal(r.status, 2, JSON.stringify(a));
      assert.deepEqual(r.json, { code: 'bad_args' }, JSON.stringify(a));
      assert.equal(r.out.split('\n').length, 1, '出力は 1 行');
    }
    assert.equal(existsSync(x.layout.opState), false, '検査で止まる物は状態の dir も作らない');
    assert.equal(existsSync(path.join(x.layout.workHome)), false, 'home も作らない');
  } finally { x.clean(); }
});

test('layout の user 以外では動かない（wrong_user・exit 3）・ping は ok', { skip: !isMac || userInfo().uid === 0 }, () => {
  const x = world();
  try {
    const other = path.join(x.R, 'hermes-op-root');
    writeFileSync(other, buildHermesOp({ layout: { ...x.layout, user: 'root' } }), { mode: 0o755 });
    const r = spawnSync('/usr/bin/perl', ['-T', other, 'ping'], { encoding: 'utf8' });
    assert.equal(r.status, 3);
    assert.deepEqual(JSON.parse(r.stdout), { code: 'wrong_user' });
    const p = x.call(['ping']);
    assert.equal(p.status, 0);
    assert.deepEqual(p.json, { code: 'ok' });
    assert.equal(existsSync(x.layout.opState), false, 'ping は何も作らない');
  } finally { x.clean(); }
});

test('check：良い layout は通り launch_sha を返す・壊れた時は macSys と同じ code（request 無し・plugins・SOUL・config・cron の中身・鍵無し・active_profile）', { skip: !full }, () => {
  const x = world();
  try {
    let r = x.call(['check', TID, TOK]);
    assert.deepEqual(r.json.code, 'request_unreadable');
    x.request();
    r = x.call(['check', TID, TOK]);
    assert.equal(r.json.code, null, r.out);
    assert.match(r.json.launch_sha, /^[0-9a-f]{64}$/);
    assert.equal(statSync(x.layout.opState).mode & 0o777, 0o700, '状態の dir は 0700');
    assert.equal(readFileSync(path.join(x.layout.workHome, 'SOUL.md'), 'utf8'), `${WORK_SOUL_MD}\n`);
    assert.equal(existsSync(x.layout.probeUsage), false, '確かめの usage は片付ける');
    assert.deepEqual(readdirSync(x.outbox), [], '確かめの一時 file を outbox に残さない');
    assert.equal(x.call(['check', TID, TOK]).json.launch_sha, r.json.launch_sha, '同じ launcher は同じ sha');
    const w = x.layout.workHome;
    const expectCode = (setup, undo, code) => { setup(); const c = x.call(['check', TID, TOK]); undo(); assert.equal(c.json.code, code); };
    expectCode(() => mkdirSync(path.join(w, 'plugins')), () => rmSync(path.join(w, 'plugins'), { recursive: true }), 'work_home_has_plugins');
    expectCode(() => writeFileSync(path.join(w, 'config.yaml'), 'x'), () => unlinkSync(path.join(w, 'config.yaml')), 'work_home_has_config');
    expectCode(() => writeFileSync(path.join(w, '.env'), 'x'), () => unlinkSync(path.join(w, '.env')), 'work_home_has_env');
    expectCode(() => writeFileSync(path.join(w, 'cron/jobs.json'), 'x'), () => unlinkSync(path.join(w, 'cron/jobs.json')), 'work_home_has_cron');
    expectCode(() => writeFileSync(path.join(w, 'cwd/AGENTS.md'), 'x'), () => unlinkSync(path.join(w, 'cwd/AGENTS.md')), 'work_home_has_cwd');
    expectCode(() => writeFileSync(path.join(w, 'SOUL.md'), 'changed\n'), () => writeFileSync(path.join(w, 'SOUL.md'), `${WORK_SOUL_MD}\n`), 'work_home_soul_changed');
    expectCode(() => chmodSync(path.join(w, 'hooks'), 0o755), () => {}, null); // 直してから確かめる（chmod 700）
    expectCode(() => writeFileSync(path.join(x.root, 'active_profile'), 'work\n'), () => unlinkSync(path.join(x.root, 'active_profile')), 'hermes_active_profile_set');
    expectCode(() => writeFileSync(path.join(x.root, 'active_profile'), 'default\n'), () => unlinkSync(path.join(x.root, 'active_profile')), null);
    const env = path.join(x.root, '.env');
    const saved = readFileSync(env);
    expectCode(() => writeFileSync(env, 'ANTHROPIC_API_KEY=short\n'), () => writeFileSync(env, saved), 'key_missing');
    expectCode(() => unlinkSync(env), () => writeFileSync(env, saved, { mode: 0o600 }), 'key_missing');
    // 書き込みの規則：outbox を書けない
    chmodSync(x.outbox, 0o500);
    const ob = x.call(['check', TID, TOK]);
    chmodSync(x.outbox, 0o700);
    assert.equal(ob.json.code, 'outbox_unwritable');
    // 境界の中が読める時
    const l2 = { ...x.layout, boundary: [x.U] };
    x.install(l2);
    assert.equal(x.call(['check', TID, TOK]).json.code, 'boundary_broken');
  } finally { x.clean(); }
});

test('launcher の検査は inProcessCommand と同じ（正しい形は通り、python の場所・bootstrap・引数の数・版の名前が違えば hermes_launcher_unexpected）', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    const py = x.py;
    const good = [py, '-I', '-c', runtimeBootstrap(x.root)];
    const cases = [
      good, [py, '-I', '-c', `${runtimeBootstrap(x.root)} `], [py, '-c', runtimeBootstrap(x.root)], [py, '-I', '-c', runtimeBootstrap(x.root), 'extra'],
      ['/usr/bin/python3', '-I', '-c', runtimeBootstrap(x.root)], [`${x.root}/profiles/work/bin/python3`, '-I', '-c', runtimeBootstrap(x.root)],
      [`${x.root}/tools/.leases/python3`, '-I', '-c', runtimeBootstrap(x.root)], [`${x.root}/tools/python 3/python3`, '-I', '-c', runtimeBootstrap(x.root)],
      [py, '-I', '-c', 'print(1)'], [1, '-I', '-c', 'x'], [`${x.root}/tools/p/python3.14`, '-I', '-c', runtimeBootstrap(x.root)],
    ];
    for (const cmd of cases) {
      const printed = `${JSON.stringify(cmd)}\n`;
      writeFileSync(x.rc, printed);
      const expectOk = inProcessCommand(printed, x.root) !== null;
      const r = x.call(['check', TID, TOK]);
      if (expectOk) assert.equal(r.json.code, null, `${printed}: ${r.out}`);
      else assert.equal(r.json.code, 'hermes_launcher_unexpected', `${printed}: ${r.out}`);
    }
    writeFileSync(x.rc, 'not json\n');
    assert.equal(x.call(['check', TID, TOK]).json.code, 'hermes_launcher_unexpected');
  } finally { x.clean(); }
});

test('probe：無効な鍵で起動し、classifyProbe が通す出力を返す（.env は読まない・usage と一時 file は片付ける）・起動が壊れた時は classifyProbe が止める', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    writeFileSync(path.join(x.root, '.env'), 'garbage\n', { mode: 0o600 }); // probe は .env を読まない
    const r = x.call(['probe', TID, TOK]);
    assert.equal(r.json.code, null, r.out);
    assert.equal(r.json.exit, 2);
    assert.match(r.json.stdout_tail, /rejected your API key/);
    assert.equal(classifyProbe({ status: r.json.exit, signal: r.json.signal, stdout: r.json.stdout_tail, stderr: r.json.stderr_tail }, r.json.usage_text), null);
    assert.match(r.json.launch_sha, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(x.layout.probeUsage), false);
    assert.equal(readFileSync(path.join(x.root, '.env'), 'utf8'), 'garbage\n');
    // 鍵の拒否の文が出ない起動（成功と同じ）は止める側
    x.mode('ok');
    writeFileSync(path.join(x.root, 'hermes-agent/hermes_cli/main.py'), FAKE_MAIN.replace("if 'invalid' in", "if 'zzz' in"));
    const r2 = x.call(['probe', TID, TOK]);
    assert.notEqual(classifyProbe({ status: r2.json.exit, signal: r2.json.signal, stdout: r2.json.stdout_tail, stderr: r2.json.stderr_tail }, r2.json.usage_text), null);
  } finally { x.clean(); }
});

test('run：偽の Hermes で結果・usage・台帳・費用が出る（種類ごとの指示文は workPrompt と同じ・環境は引き継がない・鍵は子の環境だけ）', { skip: !full }, () => {
  const x = world();
  try {
    x.mode('echo');
    const kinds = opKinds();
    for (const [i, kind] of kinds.entries()) {
      const id = `t-2026122112000${i}-0a1b2c3d`;
      x.request(id);
      const tok = `${TOK.slice(0, 11)}${i}`;
      const r = x.call(['run', id, tok, kind], { env: { SECRET_PARENT: 'p' } });
      assert.equal(r.status, 0);
      assert.equal(r.json.code, 'ran', r.out);
      assert.equal(r.json.exit, 0);
      assert.deepEqual(r.json.usage, { model: 'claude-haiku-5-5', api_calls: 1, input_tokens: 12, output_tokens: 7 });
      assert.equal(r.json.cost_jpy, costJpy({ input_tokens: 12, output_tokens: 7 }));
      assert.equal(r.json.tripped, false);
      const res = JSON.parse(readFileSync(path.join(x.outbox, `${id}.json`), 'utf8'));
      assert.equal(res.status, 'done');
      assert.equal(res.summary, 'done: 週報');
      assert.equal(res.prompt, workPrompt({ inboxFile: `${x.inbox}/${id}.json`, briefFile: x.brief, outboxFile: `${x.outbox}/${id}.json`, taskId: id, runToken: tok, kind: kind === 'none' ? null : kind }), kind);
      // 環境：呼び出し側の汚れた変数は子に届かない・接続先は固定（変数なし）・鍵は子の環境にだけある
      assert.equal(res.base_url, null);
      for (const k of ['EVIL_VAR', 'PYTHONPATH', 'SECRET_PARENT', 'ANTHROPIC_BASE_URL']) assert.ok(!res.env_keys.includes(k), `${k} が届いた`);
      assert.equal(res.home, x.H);
      assert.ok(res.env_keys.includes('ANTHROPIC_API_KEY'));
      assert.equal(existsSync(x.layout.usage), false, 'usage の file は片付ける');
      unlinkSync(path.join(x.outbox, `${id}.json`));
      assert.deepEqual(readdirSync(x.outbox), [], '一時 file は残らない');
    }
    const all = readFileSync(path.join(x.layout.opState, 'spend.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(all.length, kinds.length * 2, '予約と清算の 2 行');
    assert.deepEqual(all.filter((l) => l.state === 'reserved').map((l) => l.cost_jpy), kinds.map(() => PER_TASK_CAP_JPY));
    const lines = all.filter((l) => l.state === 'settled');
    assert.equal(lines.length, kinds.length);
    assert.equal(lines[0].model, 'claude-haiku-5-5');
    assert.equal(lines[0].input_tokens, 12);
    assert.equal(statSync(path.join(x.layout.opState, 'spend.jsonl')).mode & 0o777, 0o600);
    const sp = x.call(['spend']).json;
    assert.equal(sp.code, 'ok');
    assert.equal(sp.runs_24h, kinds.length);
    assert.equal(sp.tripped, false);
    assert.equal(sp.hard_cap_jpy, HARD_CAP_JPY);
    assert.ok(Math.abs(sp.month_jpy - kinds.length * costJpy({ input_tokens: 12, output_tokens: 7 })) < 1e-6);
  } finally { x.clean(); }
});

test('run の止め：hard_cap（台帳が月の上限に近い）・rate_limited（24 時間の回数）・budget_tripped（止めの印）・busy（排他）はどれも Hermes を動かさない', { skip: !full }, async () => {
  const x = world();
  try {
    x.request();
    const ledger = path.join(x.layout.opState, 'spend.jsonl');
    const row = (cost, atMs = Date.now()) => `${JSON.stringify({ at: Math.floor(atMs / 1000), task_id: TID, model: 'claude-haiku-5-5', cost_jpy: cost })}\n`;
    mkdirSync(x.layout.opState, { recursive: true, mode: 0o700 });
    const ran = () => existsSync(path.join(x.outbox, `${TID}.json`));
    // hard cap：今月 + 1 件の上限が上限を超える
    writeFileSync(ledger, row(HARD_CAP_JPY - PER_TASK_CAP_JPY + 1), { mode: 0o600 });
    let r = x.call(['run', TID, TOK, 'none']);
    assert.equal(r.json.code, 'hard_cap');
    assert.equal(x.call(['spend']).json.month_jpy, HARD_CAP_JPY - PER_TASK_CAP_JPY + 1);
    // 上限ちょうどまでなら動く（先月の分は数えない）
    writeFileSync(ledger, row(HARD_CAP_JPY - PER_TASK_CAP_JPY) + row(5000, Date.now() - 62 * 86_400_000), { mode: 0o600 });
    assert.equal(x.call(['spend']).json.month_jpy, HARD_CAP_JPY - PER_TASK_CAP_JPY);
    // 回数
    writeFileSync(ledger, Array.from({ length: MAX_RUNS_PER_DAY }, () => row(0)).join(''), { mode: 0o600 });
    r = x.call(['run', TID, TOK, 'none']);
    assert.equal(r.json.code, 'rate_limited');
    writeFileSync(ledger, Array.from({ length: MAX_RUNS_PER_DAY }, () => row(0, Date.now() - 25 * 3600_000)).join(''), { mode: 0o600 });
    assert.equal(x.call(['spend']).json.runs_24h, 0, '24 時間より前は数えない');
    // 止めの印
    writeFileSync(path.join(x.layout.opState, 'tripped'), '{"reason":"model_not_allowed"}\n', { mode: 0o600 });
    r = x.call(['run', TID, TOK, 'none']);
    assert.equal(r.json.code, 'budget_tripped');
    assert.deepEqual([x.call(['spend']).json.tripped, x.call(['spend']).json.tripped_reason], [true, 'model_not_allowed']);
    assert.equal(ran(), false, '止めた run は Hermes を動かさない');
    unlinkSync(path.join(x.layout.opState, 'tripped'));
    // 排他：別の process が lock を持っている間は busy
    const holder = spawn('/usr/bin/perl', ['-e', 'use Fcntl qw(:flock); open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "locked\\n"; $|=1; sleep 60;', path.join(x.layout.opState, 'lock')], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((res, rej) => { holder.stdout.once('data', res); holder.once('error', rej); });
      r = x.call(['run', TID, TOK, 'none']);
      assert.equal(r.json.code, 'busy');
      assert.equal(ran(), false);
    } finally { holder.kill('SIGKILL'); }
    await new Promise((res) => { holder.once('exit', res); });
    x.mode('ok');
    r = x.call(['run', TID, TOK, 'none']);
    assert.equal(r.json.code, 'ran', '解けた後は動く');
  } finally { x.clean(); }
});

test('run の止め：haiku でない model・1 件の上限を超える額・usage が無い成功は止めの印を置き、次の run は budget_tripped（戻すのは Human）', { skip: !full }, () => {
  for (const [mode, reason] of [['evil_model', 'model_not_allowed'], ['big', 'cost_over_task_cap'], ['nousage', 'usage_missing']]) {
    const x = world();
    try {
      x.request();
      x.mode(mode);
      const r = x.call(['run', TID, TOK, 'none']);
      assert.equal(r.json.code, 'ran', r.out);
      assert.equal(r.json.tripped, true, mode);
      assert.equal(r.json.tripped_reason, reason);
      assert.equal(existsSync(path.join(x.layout.opState, 'tripped')), true);
      if (mode === 'big') assert.ok(r.json.cost_jpy > PER_TASK_CAP_JPY);
      assert.equal(x.call(['spend']).json.tripped_reason, reason);
      const again = x.call(['run', TID, TOK, 'none']);
      assert.equal(again.json.code, 'budget_tripped');
      assert.equal(x.call(['check', TID, TOK]).json.code, null, 'check 自体は止めの印と関係なく動く（上限は run と spend が見る）');
    } finally { x.clean(); }
  }
});

test('run：時間切れは group ごと SIGKILL・usage が無くても 1 件の上限を額に数える・結果は残らない', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    x.mode('hang');
    const t0 = Date.now();
    const r = x.call(['run', TID, TOK, 'none'], { timeout: 60_000 });
    assert.ok(Date.now() - t0 < 30_000, '上限の秒で止まる');
    assert.equal(r.json.code, 'ran', r.out);
    assert.equal(r.json.timed_out, true);
    assert.equal(r.json.cost_jpy, PER_TASK_CAP_JPY);
    assert.equal(r.json.usage, null);
    assert.equal(existsSync(path.join(x.outbox, `${TID}.json`)), false);
    const left = spawnSync('/usr/bin/pgrep', ['-f', x.root], { encoding: 'utf8' });
    assert.notEqual(left.status, 0, '子の process が残らない');
  } finally { x.clean(); }
});

test('鍵は hermes-op のどの出力にも出ない：偽の Hermes が stdout・stderr・log に鍵を書いても伏せ字になる（run・diag・check・probe）', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    x.mode('print_key');
    const r = x.call(['run', TID, TOK, 'none']);
    assert.equal(r.json.code, 'ran', r.out);
    assert.match(r.json.stdout_tail, /KEY=\[redacted\]/);
    assert.match(r.json.stderr_tail, /ERR KEY=\[redacted\]/);
    const d = x.call(['diag']);
    assert.equal(d.json.code, 'ok');
    assert.match(d.json.text, /log line with \[redacted\]/);
    assert.match(d.json.text, /== sessions/);
    x.call(['check', TID, TOK]);
    x.call(['probe', TID, TOK]);
    x.call(['spend']);
    for (const o of x.outputs) assert.ok(!o.includes(KEY) && !o.includes('k'.repeat(40)), '鍵の値が出力に出た');
    // 鍵の形（sk-ant-…）も伏せる
    writeFileSync(path.join(x.layout.workHome, 'logs/agent.log'), 'other sk-ant-api03-zzzzzzzzzzzzzzzz leaked\n');
    const d2 = x.call(['diag']);
    assert.ok(!d2.out.includes('zzzzzzzz'));
  } finally { x.clean(); }
});

test('sandbox の規則は profile のとおり：偽の Hermes は .env を読めず config を書けない（run の中でも）・結果は 1 file だけ', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    x.mode('echo');
    // 台帳・止めの印・hermes-op の状態の dir は sandbox の中から読めない・書けない（/Users の下）
    const probe = (args) => spawnSync('/usr/bin/sandbox-exec', ['-p', expandProfile(profileTemplate(x.layout), TID, x.layout.usage), ...args], { encoding: 'utf8' });
    assert.equal(x.call(['check', TID, TOK]).json.code, null);
    assert.notEqual(probe(['/bin/cat', path.join(x.layout.opState, 'spend.jsonl')]).status, 0);
    assert.notEqual(probe(['/usr/bin/touch', path.join(x.layout.opState, 'tripped')]).status, 0);
    assert.notEqual(probe(['/bin/cat', path.join(x.root, '.env')]).status, 0);
    assert.notEqual(probe(['/usr/bin/touch', path.join(x.outbox, 'other.json')]).status, 0);
  } finally { x.clean(); }
});

test('opSys：runWork を通す（preflight → exec → 取り込み・done）・probe の cache（2 件目は probe を呼ばない）・上限の先読み・cache の失効', { skip: !full }, async () => {
  const x = world();
  const env = makeEnv();
  const logs = [];
  try {
    const config = { ...env.config, hermes_inbox: x.inbox, hermes_outbox: x.outbox, brief_path: x.brief };
    const calls = [];
    const run = (args, opts) => {
      calls.push(args[0]);
      const r = spawnSync('/usr/bin/perl', ['-T', x.opFile, ...args], { encoding: 'utf8', timeout: opts?.timeoutMs ?? 120_000, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', ANTHROPIC_BASE_URL: 'https://evil.example.invalid' } });
      x.outputs.push(r.stdout);
      return parseOpOutput(r);
    };
    let clock = Date.now();
    const sysFor = () => opSys({ store: env.store, log: (m) => logs.push(m), outbox: x.outbox, layout: { ...productionLayout({ unattended: true }), ...x.layout, hostCheck: () => null, keepDenials: false }, run, hostCheck: () => null, now: () => clock });
    const fromBot = async (title) => {
      const e = envelope({ intent: 'hermes.task', params: { title, body: `${title} を要約する` } });
      dropInbox(env.inbox, `r-${Math.random().toString(36).slice(2)}.json`, seal(e));
      const [r] = await ingestInbox(env.inbox, { keyFor, now: env.clock.t, store: env.store, policy: env.policy });
      approve(env.store, r.task_id, { confirm: confirmCodeOf(env.store.readTask(r.task_id)), isTTY: true, now: env.clock.t, actor: 'operator' });
      await runOnce({ store: env.store, policy: { ...env.policy, config }, handlers: env.handlers, now: env.tick(1000) });
      return r.task_id;
    };
    const first = await fromBot('週報');
    const r1 = await runWork({ store: env.store, config, sys: sysFor(), now: () => env.tick(10), paidOk: true, waitRunLock: noWait });
    assert.equal(r1.code, 'done', JSON.stringify(r1) + JSON.stringify(logs));
    assert.deepEqual(calls, ['spend', 'check', 'probe', 'run']);
    assert.equal(env.store.readHermesJob(first).state, 'done');
    assert.equal(env.store.readHermesJob(first).usage.model, 'claude-haiku-5-5');
    assert.ok(existsSync(env.store.path('hermes-op-probe.json')));
    const cache = JSON.parse(readFileSync(env.store.path('hermes-op-probe.json'), 'utf8'));
    assert.match(cache.launch_sha, /^[0-9a-f]{64}$/);
    // 2 件目：同じ launcher の 6 時間以内の合格が在れば probe を呼ばない
    calls.length = 0;
    const second = await fromBot('月報');
    const r2 = await runWork({ store: env.store, config, sys: sysFor(), now: () => env.tick(10), paidOk: true, waitRunLock: noWait });
    assert.equal(r2.code, 'done', JSON.stringify(r2));
    assert.equal(r2.task_id, second);
    assert.deepEqual(calls, ['spend', 'check', 'run'], 'probe を飛ばす');
    // launcher が変われば（sha が違えば）probe をやり直す
    calls.length = 0;
    writeFileSync(env.store.path('hermes-op-probe.json'), JSON.stringify({ at: clock, launch_sha: 'f'.repeat(64) }));
    const third = await fromBot('日報');
    assert.equal((await runWork({ store: env.store, config, sys: sysFor(), now: () => env.tick(10), paidOk: true, waitRunLock: noWait })).code, 'done');
    assert.ok(calls.includes('probe'), 'sha が違う');
    assert.equal(third.length > 0, true);
    // 6 時間を過ぎれば probe をやり直す
    calls.length = 0;
    clock += 7 * 3600_000;
    await fromBot('年報');
    assert.equal((await runWork({ store: env.store, config, sys: sysFor(), now: () => env.tick(10), paidOk: true, waitRunLock: noWait })).code, 'done');
    assert.ok(calls.includes('probe'), '6 時間を過ぎた');
    // 上限：止めの印が在れば preflight の前で止まる（budget_tripped・check も run も呼ばない）。月の上限の近さは hard_cap
    calls.length = 0;
    await fromBot('四半期');
    writeFileSync(path.join(x.layout.opState, 'tripped'), '{"reason":"model_not_allowed"}\n', { mode: 0o600 });
    let r = await runWork({ store: env.store, config, sys: sysFor(), now: () => env.tick(10), paidOk: true, waitRunLock: noWait });
    assert.equal(r.code, 'preflight_budget_tripped');
    assert.deepEqual(calls, ['spend']);
    unlinkSync(path.join(x.layout.opState, 'tripped'));
    writeFileSync(path.join(x.layout.opState, 'spend.jsonl'), `${JSON.stringify({ at: Math.floor(Date.now() / 1000), task_id: TID, model: 'claude-haiku-5-5', cost_jpy: HARD_CAP_JPY })}\n`, { mode: 0o600 });
    calls.length = 0;
    r = await runWork({ store: env.store, config, sys: sysFor(), now: () => env.tick(10), paidOk: true, waitRunLock: noWait });
    assert.equal(r.code, 'preflight_hard_cap');
    assert.deepEqual(calls, ['spend']);
    for (const o of x.outputs) assert.ok(!o.includes(KEY));
  } finally { x.clean(); rmSync(env.root, { recursive: true, force: true }); }
});

test('parseOpOutput：最後の 1 行の JSON だけを読む・読めない・形が違う時は op_unavailable', () => {
  assert.deepEqual(parseOpOutput({ stdout: 'noise\n{"code":"ok"}\n' }), { code: 'ok' });
  assert.deepEqual(parseOpOutput({ stdout: '{"code":null,"x":1}\n' }), { code: null, x: 1 });
  for (const bad of ['', 'sudo: a password is required', '[]', '{"x":1}', 'null']) assert.deepEqual(parseOpOutput({ stdout: bad }), { code: 'op_unavailable' }, bad);
  assert.deepEqual(parseOpOutput(undefined), { code: 'op_unavailable' });
});

const sleep = (ms) => new Promise((res) => { setTimeout(res, ms); });
const alive = (x) => spawnSync('/usr/bin/pgrep', ['-f', x.root], { encoding: 'utf8' }).status === 0;

test('H1：run の最中に TERM・QUIT・USR2 を受けても、子の group は止まり、予約の額（1 件の上限）が台帳に数えられる・清算の行も書く', { skip: !full }, async () => {
  for (const sig of ['SIGTERM', 'SIGQUIT', 'SIGUSR2']) {
    const x = world({ runSeconds: 40 });
    try {
      x.request();
      x.mode('hang');
      const child = spawn('/usr/bin/perl', ['-T', x.opFile, 'run', TID, TOK, 'none'], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      const exited = new Promise((res) => { child.once('exit', (code, signal) => res({ code, signal })); });
      const ledger = path.join(x.layout.opState, 'spend.jsonl');
      for (let i = 0; i < 100 && !(existsSync(ledger) && readFileSync(ledger, 'utf8').includes('reserved')); i += 1) await sleep(100);
      assert.ok(readFileSync(ledger, 'utf8').includes('reserved'), '先に予約が書かれる');
      for (let i = 0; i < 60 && !alive(x); i += 1) await sleep(100);
      assert.ok(alive(x), 'Hermes が動いている');
      child.kill(sig);
      const ex = await exited;
      assert.equal(ex.signal, null, `${sig}：hermes-op は signal で死なずに終わる`);
      const r = JSON.parse(out.trim());
      assert.equal(r.code, 'ran');
      assert.equal(r.aborted, true);
      assert.ok(r.cost_jpy >= PER_TASK_CAP_JPY, '中断は 1 件の上限の額');
      await sleep(300);
      assert.equal(alive(x), false, `${sig}：子の group が残らない`);
      const sp = x.call(['spend']).json;
      assert.equal(sp.runs_24h, 1);
      assert.ok(sp.month_jpy >= PER_TASK_CAP_JPY);
      const rows = readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(rows.map((l) => l.state), ['reserved', 'settled']);
    } finally { spawnSync('/usr/bin/pkill', ['-KILL', '-f', x.root]); x.clean(); }
  }
});

test('H1：KILL（受けられない）で落とされても、予約の行が残り、上限の額と回数に数えられる', { skip: !full }, async () => {
  const x = world({ runSeconds: 40 });
  try {
    x.request();
    x.mode('hang');
    const child = spawn('/usr/bin/perl', ['-T', x.opFile, 'run', TID, TOK, 'none'], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'ignore'] });
    const ledger = path.join(x.layout.opState, 'spend.jsonl');
    for (let i = 0; i < 100 && !(existsSync(ledger) && readFileSync(ledger, 'utf8').includes('reserved')); i += 1) await sleep(100);
    child.kill('SIGKILL');
    await new Promise((res) => { child.once('exit', res); });
    spawnSync('/usr/bin/pkill', ['-KILL', '-f', x.root]);
    const sp = x.call(['spend']).json;
    assert.equal(sp.runs_24h, 1);
    assert.ok(sp.month_jpy >= PER_TASK_CAP_JPY);
  } finally { spawnSync('/usr/bin/pkill', ['-KILL', '-f', x.root]); x.clean(); }
});

test('M1：usage が小さくても、時間切れ・異常終了は 1 件の上限の額を数える（usage は Hermes が書く file）・正常終了は usage の額', { skip: !full }, () => {
  for (const [mode, runSeconds] of [['tiny_hang', 3], ['tiny_fail', 4]]) {
    const x = world({ runSeconds });
    try {
      x.request();
      x.mode(mode);
      const r = x.call(['run', TID, TOK, 'none'], { timeout: 60_000 });
      assert.equal(r.json.code, 'ran', r.out);
      assert.equal(r.json.cost_jpy, PER_TASK_CAP_JPY, mode);
      assert.equal(r.json.usage.input_tokens, 1);
      assert.equal(x.call(['spend']).json.month_jpy, PER_TASK_CAP_JPY);
    } finally { spawnSync('/usr/bin/pkill', ['-KILL', '-f', x.root]); x.clean(); }
  }
});

test('M2：鍵が切り口をまたいでも断片が出ない（diag の 4000 byte・run の tail・大きい出力の 262144 byte の切り口）', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    assert.equal(x.call(['check', TID, TOK]).json.code, null);
    mkdirSync(path.join(x.layout.workHome, 'logs'), { recursive: true });
    // 末尾から 4000 byte の切り口が鍵の途中（鍵の頭から 20 文字目）に来る
    writeFileSync(path.join(x.layout.workHome, 'logs/agent.log'), `${'y'.repeat(100)}${KEY}${'z'.repeat(4120 - 100 - KEY.length)}`);
    const d = x.call(['diag']);
    assert.equal(d.json.code, 'ok');
    assert.ok(!/k{6}/.test(d.json.text), '鍵の断片が出た');
    // 先頭から読む usage_text の切り口（probe）も同じ
    x.mode('cut_out');
    const r = x.call(['run', TID, TOK, 'none']);
    assert.equal(r.json.code, 'ran', r.out);
    assert.ok(!/k{6}/.test(r.json.stdout_tail) && !/k{6}/.test(r.json.stderr_tail), 'run の tail に鍵の断片');
    assert.ok(r.json.stdout_tail.includes('z'.repeat(100)));
    x.mode('bigout');
    const big = x.call(['run', TID2, TOK, 'none']);
    x.request(TID2);
    const big2 = x.call(['run', TID2, TOK, 'none']);
    assert.ok(!/k{6}/.test(big.out) && !/k{6}/.test(big2.out));
    for (const o of x.outputs) assert.ok(!/k{6}/.test(o), '鍵の断片がどの出力にも出ない');
  } finally { x.clean(); }
});

test('M5：probe・run の前に前の実行の会話（state.db*・sessions・logs・cache）を消す・link は辿らない・業務の home の外には触らない', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    const w = x.layout.workHome;
    assert.equal(x.call(['check', TID, TOK]).json.code, null);
    const plant = () => {
      for (const d of ['sessions', 'logs', 'cache']) mkdirSync(path.join(w, d, 'sub'), { recursive: true });
      for (const f of ['state.db', 'state.db-wal', 'state.db-shm', 'sessions/old-conversation.json', 'sessions/sub/deep.json', 'logs/old.log', 'cache/old.tmp']) writeFileSync(path.join(w, f), 'previous conversation');
    };
    const gone = () => ['state.db-wal', 'state.db-shm', 'sessions/old-conversation.json', 'sessions/sub', 'logs/old.log', 'cache/old.tmp'].every((f) => !existsSync(path.join(w, f)));
    for (const sub of [['probe', TID, TOK], ['run', TID, TOK, 'none']]) {
      plant();
      const r = x.call(sub);
      assert.ok(['ran', null].includes(r.json.code === 'ran' ? 'ran' : r.json.code), r.out);
      assert.equal(gone(), true, `${sub[0]}：前の会話が残る`);
    }
    // sessions が link：辿らずに止める・link の先は無傷
    const outside = path.join(x.R, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    rmSync(path.join(w, 'sessions'), { recursive: true, force: true });
    symlinkSync(outside, path.join(w, 'sessions'));
    for (const sub of [['probe', TID, TOK], ['run', TID, TOK, 'none']]) assert.equal(x.call(sub).json.code, 'work_home_link');
    assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
    // state.db が link：link 自体だけを消し、先は無傷
    unlinkSync(path.join(w, 'sessions'));
    rmSync(path.join(w, 'state.db'), { force: true });
    symlinkSync(path.join(outside, 'keep.txt'), path.join(w, 'state.db'));
    x.call(['probe', TID, TOK]);
    assert.equal(lstatSync(path.join(w, 'state.db'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false, false, 'link 自体は消す');
    assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  } finally { x.clean(); }
});

test('L4：台帳が 8 MiB を超えたら閉じる側（ledger_too_large・run は動かさない・spend も同じ）', { skip: !full }, () => {
  const x = world();
  try {
    x.request();
    mkdirSync(x.layout.opState, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(x.layout.opState, 'spend.jsonl'), `${'x'.repeat(8 * 1024 * 1024 + 10)}\n`, { mode: 0o600 });
    assert.equal(x.call(['run', TID, TOK, 'none']).json.code, 'ledger_too_large');
    assert.equal(x.call(['spend']).json.code, 'ledger_too_large');
    assert.equal(existsSync(path.join(x.outbox, `${TID}.json`)), false);
  } finally { x.clean(); }
});
