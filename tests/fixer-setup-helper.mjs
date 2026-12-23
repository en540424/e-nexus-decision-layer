/**
 * deploy/macos/fixer/setup.sh の通し稽古の道具（tests/fixer-setup-20261223.test.mjs 用・2026-12-23）。
 * 本番の script に試験の入口は足さない：一時の repo の写しで定数だけを替え、PATH の先頭に偽の道具を置く。
 * VPS の側は本物の vps-setup.sh を動かし、中で呼ぶ 3 つの道具だけを同じ出力の行を出す物に替える。
 * sudo・Keychain・ssh・dscl は全部偽物。通信なし。端末は python3 の pty。
 */
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('..', import.meta.url));
export const SOURCE = 'duet-commander';
export const SECRETS = Object.freeze({
  cfId: `cfid-${randomBytes(12).toString('hex')}.access`,
  cfSecret: `cfsec${randomBytes(32).toString('hex')}`,
  // n8n の API キーは JWT で 255 字を超える
  apiKey: `eyJhbGciOiJIUzI1NiJ9.${randomBytes(180).toString('base64url')}.${randomBytes(32).toString('base64url')}`,
  botKey: `bot-${randomBytes(30).toString('base64url')}`,
});

const put = (file, text, mode = 0o755) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); chmodSync(file, mode); };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

/** 偽の道具。$F = この回の状態の folder。呼ばれた引数は全部 calls.log に残す（秘密が引数に出ないことを後で見る） */
function fakes(F, w) {
  const head = `#!/bin/bash\nF='${F}'\nprintf '%s %s\\n' "\${0##*/}" "$*" >>"$F/calls.log"\nflag() { [ -e "$F/flag/$1" ]; }\n`;
  const bin = {
    id: `case "\${1:-}" in
  -un) echo enexus ;;
  -u) if [ -n "\${FAKE_VPS:-}" ]; then echo 0; else /usr/bin/id -u; fi ;;
  enexus-fixer) [ -e "$F/users/enexus-fixer" ] ;;
  *) /usr/bin/id "$@" ;;
esac`,
    dscl: `case "$2" in
  -list) printf 'root 0\\nenexus 501\\nsomeone 540\\n' ;;
  -create) flag dscl_refuse && { echo 'DS Error: -14120 (eDSPermissionError)' >&2; exit 40; }; u="\${3#/Users/}"; mkdir -p "$F/users"; printf '%s %s\\n' "\${4:-}" "\${5:-}" >>"$F/users/$u" ;;
  -delete) rm -f "$F/users/\${3#/Users/}" ;;
esac`,
    dseditgroup: 'flag admin && exit 0; exit 67',
    dscacheutil: 'exit 0',
    chown: 'exit 0',
    open: 'exit 0',
    pbcopy: `cat >"$F/clipboard"; cat "$F/clipboard" >>"$F/clipboard.history"; echo >>"$F/clipboard.history"
if [ "$(cat "$F/clipboard")" = '${SECRETS.botKey}' ]; then
  [ ! -e '${w.sudoers}' ] || : >"$F/enabled_while_rotating"
  find '${w.tmp}' '${w.state}' '${w.vpsTmp.replace(/\/e-nexus-repair$/, '')}' -type f ! -path '*/deploy/*' -exec grep -l -F '${SECRETS.botKey}' {} + 2>/dev/null >>"$F/key_in_file"
fi
exit 0`,
    visudo: `flag visudo_fail && exit 1
if [ "$1" = -cf ]; then grep -q '^enexus ALL=(enexus-fixer) NOPASSWD: .*/fix-op ""$' "$2"; else exit 0; fi`,
    install: `a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec /usr/bin/install "\${a[@]}"`,
    ls: `case "$*" in '${w.fixHome}/secrets') flag secrets_readable || { echo 'Permission denied' >&2; exit 1; } ;; esac; exec /bin/ls "$@"`,
    security: `cmd="$1"; shift; s=; want=0
while [ $# -gt 0 ]; do case "$1" in -s) s="$2"; shift 2 ;; -a) shift 2 ;; -w) want=1; shift ;; *) shift ;; esac; done
f="$F/keychain/\${s//\\//_}"
case "$cmd" in
  find-generic-password) [ -f "$f" ] || exit 44; if [ "$want" = 1 ]; then cat "$f"; else echo 'keychain: item'; fi ;;
  delete-generic-password) flag keychain_stuck && exit 1; rm "$f" ;;
esac`,
    // 本物の sudo と同じ所で断る：-n は時刻の印か sudoers の 1 行が要る。-k は印を消す
    sudo: `n=0; u=
while [ $# -gt 0 ]; do case "$1" in
  -v) flag sudo_refuse && { echo 'sudo: 3 incorrect password attempts' >&2; exit 1; }
      if [ $n = 1 ]; then [ -e "$F/ticket" ]; exit; fi
      flag sudo_refuse_again && [ -e "$F/killed_once" ] && exit 1; : >"$F/ticket"; exit 0 ;;
  -k) rm -f "$F/ticket"; : >"$F/killed_once"; exit 0 ;;
  -n) n=1; shift ;;
  -u) u="$2"; shift 2 ;;
  *) break ;;
esac; done
if [ "$n" = 1 ] && [ -n "$u" ] && [ ! -e "$F/ticket" ]; then
  [ -f '${w.sudoers}' ] || { echo 'sudo: a password is required' >&2; exit 1; }
  if [ "$1" = '${w.base}/fix-op' ]; then [ $# = 1 ] || exit 1; exec '${process.execPath}' "$F/fixer-run.mjs"; fi
  flag too_much || { echo 'sudo: a password is required' >&2; exit 1; }
  exec "$@"
fi
if [ ! -e "$F/ticket" ]; then
  flag sudo_refuse_again && { echo 'sudo: 3 incorrect password attempts' >&2; exit 1; }
  [ "$n" = 1 ] && exit 1
  : >"$F/ticket"
fi
if [ "$u" = enexus-fixer ] && [ "$1" = '${w.base}/fix-op' ]; then exec '${process.execPath}' "$F/fixer-run.mjs"; fi
exec "$@"`,
  };
  for (const [name, body] of Object.entries(bin)) put(path.join(F, 'bin', name), `${head}${body}\n`);
}

/** VPS への ssh の代わり：遠くの命令を手元で動かす。flag で断る・途中で切る */
const fakeSsh = (F, w) => `#!${process.execPath}
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';
const F = ${JSON.stringify(F)};
const argv = process.argv.slice(2);
appendFileSync(F + '/calls.log', 'ssh ' + argv.join(' ') + '\\n');
const flag = (n) => (existsSync(F + '/flag/' + n) ? readFileSync(F + '/flag/' + n, 'utf8') : null);
if (flag('ssh_exit') !== null) { process.stderr.write('ssh: connect to host vps.invalid port 22: Connection refused\\n'); process.exit(255); }
const tty = openSync('/dev/tty', 'r+');
writeSync(tty, "Enter passphrase for key '/dev/null': ");
let line = ''; const b = Buffer.alloc(1);
while (readSync(tty, b, 0, 1) === 1 && b[0] !== 10) line += b.toString();
closeSync(tty);
if (line !== 'open-sesame') { process.stderr.write('root@vps.invalid: Permission denied (publickey).\\n'); process.exit(255); }
if (flag('port_busy') !== null) process.stderr.write('bind [127.0.0.1]:15678: Address already in use\\nCould not request local forwarding.\\n');
const command = argv.at(-1).replaceAll('/root/e-nexus-repair', ${JSON.stringify(w.vpsTmp)});
const remote = spawn('/bin/bash', ['-c', command], { detached: true, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, FAKE_VPS: '1', FIX_ROOT: ${JSON.stringify(w.vpsRoot)} } });
remote.stdin.on('error', () => {});
let cut = false;
const drop = () => { if (cut) return; cut = true; remote.stdin.end(); remote.stdout.destroy(); process.stderr.write('client_loop: send disconnect: Broken pipe\\n'); process.exit(255); };
const dropOut = flag('drop_after_output');   // この文が遠くから出たら切る
const dropIn = flag('drop_on_input');        // この頼みが来たら渡さずに切る
let seen = '';
remote.stdout.on('data', (d) => { process.stdout.write(d); seen += d; if (dropOut && seen.includes(dropOut)) setTimeout(drop, 50); });
// node が名前付き pipe を直接読むと macOS ではまれに読むのが止まる（本物の ssh は poll で読む）。cat に読ませて受け取る
const feed = spawn('/bin/cat', [], { stdio: [0, 'pipe', 'ignore'] });
process.on('exit', () => feed.kill());
process.on('SIGTERM', () => process.exit(143));
feed.stdout.on('data', (d) => { if (dropIn && d.toString('latin1').startsWith(dropIn)) { drop(); return; } if (!cut) remote.stdin.write(d); });
feed.stdout.on('end', () => remote.stdin.end());
remote.on('close', (code) => process.stdout.write('', () => process.exit(code ?? 255)));
`;

/** 実行役の中の ssh（読むだけの status） */
const fakeFixerSsh = (F) => `#!/bin/bash
printf 'fixer-ssh %s\\n' "$*" >>'${F}/calls.log'
[ ! -e '${F}/flag/vps_unreadable' ] || exit 255
v=healthy; [ ! -s '${F}/flag/vps_verdict' ] || v="$(cat '${F}/flag/vps_verdict')"
echo '{"ok":true,"verdict":"'"$v"'","container":{"status":"running"},"reach":{"inside":true,"host":true},"outside":null}'
`;

/** 本物の実行役（root 所有の場所に入った写し）を、置き場の引数だけ替えて動かす */
const fixerRun = (F, w) => `
import { existsSync } from 'node:fs';
if (existsSync(${JSON.stringify(`${F}/flag/fixer_silent`)})) process.exit(1);
const { main } = await import(${JSON.stringify(`${w.base}/app/scripts/fixer-op.mjs`)});
await main({ etcDir: ${JSON.stringify(`${w.base}/etc`)}, homeDir: ${JSON.stringify(w.fixHome)}, ownerUid: process.getuid(), sshPath: ${JSON.stringify(`${F}/fixer-ssh`)}, fetchImpl: async () => { throw new Error('no network'); } }, []);
`;

/** VPS の 3 つの道具の代わり。本物と同じ行を出す */
function vpsStubs(F, publicKeyB64) {
  const head = `#!/bin/bash\nF='${F}'\nR="\${FIX_ROOT}"\nflag() { [ -e "$F/flag/$1" ]; }\n`;
  return {
    'deploy/vps-task-intake/vps-apply.sh': `${head}printf 'vps-apply %s\\n' "$*" >>"$F/calls.log"
intake=0; src=; rm_id=; h=
while [ $# -gt 0 ]; do case "$1" in --intake) intake=1; shift ;; --approval-key) shift ;; --source) src="$2"; shift 2 ;; --remove-source) rm_id="$2"; shift 2 ;; --handoff-dir) h="$2"; shift 2 ;; *) shift 2 ;; esac; done
if [ "$intake" = 1 ] && flag fail_intake; then echo 'NG intake：install.sh が失敗しました（前の版へ戻します。戻しの途中は中断できません）' >&2; exit 1; fi
mkdir -p "$R/etc/e-nexus"
if [ -n "$rm_id" ]; then rm -f "$F/source_registered"; : >"$F/source_removed"; echo "OK remove-source：$rm_id"; fi
if [ -n "$src" ]; then
  if [ "$intake" = 0 ] && flag fail_newbot; then echo 'NG intake：add-source が失敗しました' >&2; exit 1; fi
  if [ -e "$F/source_removed" ]; then mkdir -p "$h"; printf '%s\\n' '${SECRETS.botKey}' >"$h/bot-$src.key"; rm -f "$F/source_removed"; : >"$F/source_registered"; else echo "OK source：$src は登録済み（鍵は作り直さない）"; fi
fi
if [ "$intake" = 1 ]; then echo 'APPROVAL_PUBLIC_KEY ${publicKeyB64}'; echo 'OK：127.0.0.1:8796 で動いています'; fi
echo 'OK 既存の service と container は変わっていません'
echo 'RESULT OK'
`,
    'deploy/vps-fix/install.sh': `${head}printf 'vps-fix %s\\n' "$*" >>"$F/calls.log"
if flag fail_fix; then echo 'NG sshd の設定でこの user の接続が断られます' >&2; echo 'RESULT NG reason=sshd_refuses_allowusers'; exit 1; fi
mkdir -p "$R/etc/e-nexus"
echo '{"bind":"127.0.0.1","port":1,"container":"n8n"}' >"$R/etc/e-nexus/fix.json"
echo 'HOSTKEY ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGZha2Vob3N0a2V5ZmFrZWhvc3RrZXlmYWtlaG9z'
echo 'OK 入れました。既存の service は変わっていません'
echo 'RESULT OK action=installed user=e-nexus-fix gate=ok verdict=healthy'
`,
    'deploy/vps-n8n-relay/install.sh': `${head}printf 'vps-relay %s\\n' "$*" >>"$F/calls.log"
key="$R/etc/e-nexus/n8n-relay-api-key"
if [ "\${1:-}" = --api-key-stdin ]; then IFS= read -r k; [ "\${#k}" -ge 16 ] || { echo 'RESULT NG reason=bad_api_key'; exit 1; }; mkdir -p "$R/etc/e-nexus"; printf '%s\\n' "$k" >"$key"; n8n=ok; found=3/3
else
  if flag fail_relay; then echo 'NG 中継が起きません' >&2; echo 'RESULT NG reason=not_healthy'; exit 1; fi
  n8n=not_checked; found=0/0
fi
echo 'OK 127.0.0.1:8798 で動いています。公開の経路（Tunnel・Access・WAF）は Human が足す'
echo "RESULT OK action=installed port=8798 api_key=$([ -f "$key" ] && echo present || echo missing) n8n=$n8n workflows=$found"
`,
  };
}

const FAKE_KIT = {
  'n8n/scripts/lib/fixer-api.mjs': "export const ENGINE_FILES = ['n8n/scripts/lib/fixer-api.mjs', 'n8n/scripts/lib/api.mjs'];\nexport async function phoneProbe() { return { ok: true, code: 'ok', drift: 0 }; }\n",
  'n8n/scripts/lib/api.mjs': 'export const createApi = () => ({});\n',
};

/** bare の origin を持つ clone を作る（「GitHub の最新か」の確かめが通る形） */
function gitTree(dir, branch) {
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'x');
  git(path.dirname(dir), 'clone', '-q', '--bare', '--no-hardlinks', dir, `${dir}.origin`);
  git(dir, 'remote', 'add', 'origin', `${dir}.origin`);
  git(dir, 'fetch', '-q', 'origin');
}

/** 稽古の場を 1 つ作る。kit：'fake' か、本物の kit の folder（その HEAD を読むだけで写す） */
export async function makeWorld({ kit = 'fake' } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fixer-rehearsal-')));
  const F = path.join(root, 'fake');
  const w = {
    root, F,
    repo: path.join(root, 'repo'), kit: path.join(root, 'kit'), state: path.join(root, 'state'), config: path.join(root, 'hub', 'config.json'),
    fixHome: path.join(root, 'var', 'e-nexus-fixer'), base: path.join(root, 'libexec', 'e-nexus-fixer'),
    sudoers: path.join(root, 'sudoers.d', 'e-nexus-fixer'), managed: path.join(root, 'ClaudeCode', 'managed-settings.json'),
    vpsRoot: path.join(root, 'vps'), vpsTmp: path.join(root, 'vps', 'root', 'e-nexus-repair'), tmp: path.join(root, 'tmp'), identity: path.join(root, 'id_vps'),
  };
  for (const d of [F, path.join(F, 'flag'), path.join(F, 'keychain'), path.dirname(w.config), path.dirname(w.fixHome), path.dirname(w.base), path.dirname(w.sudoers), path.join(w.vpsRoot, 'root'), path.join(w.vpsRoot, 'etc'), w.tmp, w.repo]) mkdirSync(d, { recursive: true });
  writeFileSync(w.identity, 'not a key\n', { mode: 0o600 });
  writeFileSync(path.join(F, 'calls.log'), '');
  writeFileSync(path.join(F, 'source_registered'), '');
  writeFileSync(path.join(F, 'keychain', `E-NEXUS_edl_task-intake-bot-${SOURCE}`), 'old-bot-key-in-keychain\n');
  writeFileSync(path.join(F, 'keychain', 'E-NEXUS_edl_task-intake-url'), 'https://intake.example.invalid\n');
  writeFileSync(w.config, `${JSON.stringify({
    sources: { [SOURCE]: { channels: ['vps-intake'], businesses: ['e-nexus', 'e-step'], intents: ['status.query', 'note.record'], business_intents: { 'e-nexus': ['status.query'] } } },
    businesses: ['e-nexus', 'e-step'],
    card_approval: { enabled: true, sources: [SOURCE] },
  }, null, 2)}\n`, { mode: 0o600 });
  fakes(F, w);
  put(path.join(F, 'ssh.mjs'), fakeSsh(F, w));
  put(path.join(F, 'bin', 'ssh'), `#!/bin/bash\nexec '${process.execPath}' '${F}/ssh.mjs' "$@"\n`);
  put(path.join(F, 'fixer-ssh'), fakeFixerSsh(F));
  writeFileSync(path.join(F, 'fixer-run.mjs'), fixerRun(F, w));

  for (const d of ['scripts', 'deploy', 'policies', 'src', 'consumer-kit']) cpSync(path.join(REPO, d), path.join(w.repo, d), { recursive: true });
  cpSync(path.join(REPO, 'package.json'), path.join(w.repo, 'package.json'));
  const swap = (rel, pairs) => {
    const file = path.join(w.repo, rel);
    let text = readFileSync(file, 'utf8');
    for (const [from, to] of pairs) {
      if (!text.includes(from)) throw new Error(`constant not found in ${rel}: ${from}`);
      text = text.replaceAll(from, to);
    }
    writeFileSync(file, text);
  };
  swap('deploy/macos/fixer/setup.sh', [
    ['export PATH=/usr/bin:', `export PATH='${F}/bin':/usr/bin:`],
    ['FIX_HOME=/var/e-nexus-fixer\n', `FIX_HOME='${w.fixHome}'\n`],
    ['BASE=/usr/local/libexec/e-nexus-fixer\n', `BASE='${w.base}'\n`],
    ['SUDOERS=/etc/sudoers.d/e-nexus-fixer\n', `SUDOERS='${w.sudoers}'\n`],
    ['MANAGED_DIR="/Library/Application Support/ClaudeCode"\n', `MANAGED_DIR='${path.dirname(w.managed)}'\n`],
  ]);
  swap('deploy/vps-fix/vps-setup.sh', [['/root/e-nexus-repair', w.vpsTmp], ['SCREEN_PORT=18797', `SCREEN_PORT=${await freePort()}`]]);
  const publicKeyB64 = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  for (const [rel, text] of Object.entries(vpsStubs(F, publicKeyB64))) writeFileSync(path.join(w.repo, rel), text);
  gitTree(w.repo, 'master');

  if (kit === 'fake') {
    for (const [rel, text] of Object.entries(FAKE_KIT)) put(path.join(w.kit, rel), text, 0o644);
    gitTree(w.kit, 'main');
  } else {
    // 本物の kit は読むだけ：clone して、その HEAD を偽の origin の main にする
    git(root, 'clone', '-q', '--no-hardlinks', kit, w.kit);
    git(w.kit, 'checkout', '-q', '-B', 'main');
    git(root, 'clone', '-q', '--bare', w.kit, `${w.kit}.origin`);
    git(w.kit, 'remote', 'set-url', 'origin', `${w.kit}.origin`);
    git(w.kit, 'fetch', '-q', 'origin');
  }
  w.flag = (name, value = '') => writeFileSync(path.join(F, 'flag', name), value);
  w.unflag = (name) => rmSync(path.join(F, 'flag', name), { force: true });
  w.read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);
  w.has = (file) => existsSync(file);
  w.calls = () => readFileSync(path.join(F, 'calls.log'), 'utf8');
  w.keychain = () => readdirSync(path.join(F, 'keychain'));
  w.commit = (dir, rel, text) => { put(path.join(dir, rel), text, 0o644); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'y'); };
  w.git = git;
  w.cleanup = () => rmSync(root, { recursive: true, force: true });
  return w;
}

/** 端末の相手。聞かれた文を見て答える。終わった後も端末をつかんでいる process があれば leftover */
const PTY = String.raw`
import json, os, pty, select, signal, sys, termios, time
spec = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec['cwd'])
    os.execve('/bin/bash', ['bash', '-c', 'trap : INT TERM HUP; "$@"; echo "EXIT=$?"; stty -a | tr " ;" "\n\n" | grep -x -e echo -e -echo', 'x'] + spec['argv'], spec['env'])
out = b''; seen = 0; rules = spec['rules']; start = time.time(); exited = None; eof = False
while time.time() - start < spec['timeout']:
    r, _, _ = select.select([fd], [], [], 0.05)
    if r:
        try:
            d = os.read(fd, 65536)
        except OSError:
            d = b''
        if not d:
            eof = True
            break
        out += d
    for rule in rules:
        i = out.find(rule[0].encode(), seen)
        if i >= 0:
            seen = i + len(rule[0].encode())
            time.sleep(0.25)
            if rule[1] in ('<TERM>', '<HUP>'):
                os.killpg(pid, getattr(signal, 'SIG' + rule[1][1:-1]))
            else:
                os.write(fd, b'\x03' if rule[1] == '<INT>' else (rule[1] + '\r').encode())
            break
    if exited is None:
        p, status = os.waitpid(pid, os.WNOHANG)
        if p: exited = time.time()
    elif time.time() - exited > 3:
        break
if not eof and exited is None:
    try: os.killpg(pid, signal.SIGKILL)
    except Exception: pass
sys.stdout.write(json.dumps({'out': out.decode('utf-8', 'replace'), 'eof': eof, 'seconds': time.time() - start}))
`;

export const ANSWERS = Object.freeze({
  cloudflare: ['Cloudflare の手順', 'y'], host: ['足したホスト名', 'relay.example.invalid'], cfId: ['Client ID を貼る', SECRETS.cfId], cfSecret: ['Client Secret を貼る', SECRETS.cfSecret],
  wantApi: ['n8n の API キーも今作りますか', 'y'], rotate: ['今、作り直しますか？', 'y'], proceed: ['この内容で進めますか', 'y'], passphrase: ['Enter passphrase', 'open-sesame'],
  api: ['ここへ貼る（画面には出ません', SECRETS.apiKey], signout: ['サインアウトして閉じたら Enter', ''], url: ['URL の欄に貼ったら Enter', ''], value: ['値を貼ったら Enter', ''], confirm: ['「常に確認」になっていますか', 'y'], remove: ['外しますか？', 'y'],
});
/** 全部「はい」。over で 1 つずつ替える */
export const rules = (over = {}) => Object.entries({ ...ANSWERS, ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, [ANSWERS[k][0], v]])) }).map(([, r]) => r);
export const SKIP = Object.freeze({ cloudflare: '', wantApi: '', rotate: '' });

export function defaultArgs(w) {
  return ['--ssh', 'root@vps.invalid', '--identity', w.identity, '--kit', w.kit, '--config', w.config, '--source', SOURCE, '--businesses', 'e-nexus,e-step', '--fix-business', 'e-nexus', '--state', w.state, '--hub', w.repo];
}

/** setup.sh を端末で動かす。返り値：out（画面）・result（最後の RESULT の行）・echo（終わった後の端末）・eof・seconds */
export function run(w, { args = defaultArgs(w), answers = rules(), cwd = w.root, timeout = 60 } = {}) {
  const spec = { cwd, argv: ['/bin/bash', path.join(w.repo, 'deploy/macos/fixer/setup.sh'), ...args], rules: answers, timeout, env: { PATH: '/usr/bin:/bin', HOME: w.root, TMPDIR: w.tmp, TERM: 'dumb' } };
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/python3', ['-I', '-c', PTY, JSON.stringify(spec)], { maxBuffer: 16 * 1024 * 1024, timeout: (timeout + 20) * 1000 }, (err, stdout) => {
      if (err) { reject(err); return; }
      const r = JSON.parse(stdout);
      const lines = r.out.replaceAll('\r', '').split('\n').filter((l) => l !== '');
      const at = lines.findLastIndex((l) => l.startsWith('EXIT='));
      resolve({ ...r, exit: at >= 0 ? Number(lines[at].slice(5)) : null, result: at > 0 ? lines[at - 1] : lines.at(-1), echo: at >= 0 ? lines[at + 1] : null });
    });
  });
}

/** この稽古の場の path を持つ process（終わった後に残っていてはいけない） */
export function leftovers(w) {
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command=']).toString().split('\n').filter((l) => l.includes(w.root) && !l.includes('/bin/ps'));
}

/** folder の下の全部の file の中身 */
export function allText(dir) {
  if (!existsSync(dir)) return '';
  const st = lstatSync(dir);
  if (st.isDirectory()) return readdirSync(dir).map((n) => allText(path.join(dir, n))).join('\n');
  return st.isFile() ? readFileSync(dir, 'latin1') : '';
}
