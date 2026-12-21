/**
 * hermes-op の生成（2026-12-21・Human 決定：Hermes の有料の実行を無人で動かす。案 B）。
 *
 * 目的：hermes の Anthropic の鍵（~hermes/.hermes/.env・hermes だけが読める）を、enexus の user で動くどの process（AI の session を含む）にも読ませないまま、
 * 無人で Hermes を動かす。却下した旧案（deploy/macos/sudoers-e-nexus-hermes.PROPOSAL）は /bin/sh と /usr/bin/env を hermes として動かせた＝何でもできた
 * （`cat .env` を含む）。代わりに root 所有の 1 つの perl の program（HERMES_OP_PATH）だけを `sudo -u hermes` で許す。
 *
 *   - 許す sudo は `enexus ALL=(hermes) NOPASSWD: <HERMES_OP_PATH>` の 1 行だけ（root にはならない・hermes として動く）
 *   - hermes-op は固定の sub-command（ping・check・probe・run・spend・diag）と厳密に検査した引数（task id・12 桁の token・種類）だけを受ける
 *   - 定数（path・sandbox の profile・指示文・価格・上限・秒）は生成の時に全部焼き込む（JSON 1 つ・runtime の設定 file も環境変数の上書きも試験用の切替も無い）
 *   - enexus は path・環境変数・sandbox の profile・command line・model の接続先を選べない。file の中身も読めない（出すのは検査した出力の末尾・usage の数だけ）
 *
 * sandbox の profile・runtime の起動の検査・LOADER の鍵の行の形・業務の home の決まり・指示文・価格と上限は、既存の JS（buildProfile・runtimeBootstrap・
 * inProcessCommand・LOADER・WORK_LOCKED_DIRS・WORK_SOUL_MD・workPrompt・hermes-budget）から生成する＝ずれない（tests/hermes-op-20261221.test.mjs が固定）。
 */
import { homedir } from 'node:os';
import {
  buildProfile, INPROC_ENTRY, inProcessCommand, LOADER, RUNTIME_ENTRY, runtimeBootstrap, WORK_HOME_NAME, WORK_LOCKED_DIRS, WORK_SOUL_MD,
} from './hermes-sandbox.mjs';
import { KIND_GUIDES, RUN_SECONDS, workPrompt } from './task-hub/hermes-work.mjs';
import { ALLOWED_MODEL_SOURCE, HARD_CAP_JPY, JST_OFFSET_MIN, MAX_RUNS_PER_DAY, PER_TASK_CAP_JPY, PRICES_USD_PER_MTOK, USD_JPY } from './task-hub/hermes-budget.mjs';
import { TASK_ID_RE } from './task-hub/store.mjs';

export const HERMES_OP_PATH = '/usr/local/libexec/e-nexus-hermes/hermes-op';
export const SUDOERS_FILE = '/etc/sudoers.d/e-nexus-hermes-op';
/** 出力の末尾から伏せる形（scripts/hermes-work.mjs の redact もこれを使う） */
export const SECRET_SHAPE_SOURCE = 'sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|[0-9a-f]{64,}';

/** 許す sudo の 1 行（hermes として・password なし・この 1 つの絶対 path だけ） */
export const sudoersLine = (user = 'enexus') => `${user} ALL=(hermes) NOPASSWD: ${HERMES_OP_PATH}`;

/** 依頼の種類（none と KIND_GUIDES の名前。指示文もここから作る） */
export const opKinds = () => ['none', ...Object.keys(KIND_GUIDES)];

/** 本番の値（scripts/hermes-work.mjs の productionLayout・productionParams と同じ。tests が比べる） */
export function productionOpLayout({ hermesUser = 'hermes', home = homedir() } = {}) {
  const hh = `/Users/${hermesUser}`;
  return {
    user: hermesUser, home: hh, root: `${hh}/.hermes`, workHome: `${hh}/.hermes/${WORK_HOME_NAME}`, bin: `${hh}/.local/bin/hermes`,
    inbox: '/Users/Shared/e-nexus-hermes/work/inbox', outbox: '/Users/Shared/e-nexus-hermes/work/outbox', brief: '/Users/Shared/e-nexus-hermes/status/runtime-brief.json',
    usage: `${hh}/work/work-run-usage.json`, probeUsage: `${hh}/work/work-probe-usage.json`,
    usersRoot: '/Users', systemTmp: '/private/var/folders', probeSeconds: 120, runSeconds: null,
    boundary: [home, `${home}/e-nexus-runtime`, `${home}/.enexus`],
    opState: `${hh}/work/e-nexus-op`,
  };
}

const SAFE = /^\/[A-Za-z0-9._/-]{1,400}$/;
const safePath = (name, v) => {
  if (typeof v !== 'string' || !SAFE.test(v) || v.split('/').includes('..') || v.endsWith('/')) throw new Error(`hermes-op layout ${name} is not a safe absolute path`);
  return v;
};

/** sandbox の profile の雛形（__TASKID__・__USAGEFILE__ を perl が検査した値に替える）。buildProfile と同じ関数 */
export function profileTemplate(L) {
  return buildProfile({
    USERS_ROOT: safePath('usersRoot', L.usersRoot), HERMES_ROOT: safePath('root', L.root), WORK_HOME: safePath('workHome', L.workHome), LOCAL_BIN: `${safePath('home', L.home)}/.local/bin`,
    USAGE_FILE: '__USAGEFILE__', REQUEST: `${safePath('inbox', L.inbox)}/__TASKID__.json`, BRIEF: safePath('brief', L.brief), RESULT: `${safePath('outbox', L.outbox)}/__TASKID__.json`,
    SYSTEM_TMP: safePath('systemTmp', L.systemTmp),
  });
}
/** 雛形から 1 件の profile（perl の置き換えと同じ） */
export const expandProfile = (tmpl, taskId, usage) => tmpl.replaceAll('__TASKID__', taskId).replaceAll('__USAGEFILE__', usage);

/** 種類ごとの指示文の雛形（__TASKID__・__RUNTOKEN__ を perl が替える） */
export function promptTemplates(L) {
  const out = {};
  for (const kind of opKinds()) {
    out[kind] = workPrompt({
      inboxFile: `${L.inbox}/__TASKID__.json`, briefFile: L.brief, outboxFile: `${L.outbox}/__TASKID__.json`, taskId: '__TASKID__', runToken: '__RUNTOKEN__', kind: kind === 'none' ? null : kind,
    });
  }
  return out;
}
export const expandPrompt = (tmpl, taskId, token) => tmpl.replaceAll('__TASKID__', taskId).replaceAll('__RUNTOKEN__', token);

/** LOADER の鍵の行の regex の source（同じ形を perl で使う） */
function keyLineSource() {
  const m = LOADER.match(/\$l =~ \/(.+)\/\) \{ \$k = \$1; \}/);
  if (!m) throw new Error('LOADER key line regex not found (hermes-sandbox.mjs changed)');
  return m[1];
}

/** 焼き込む定数（JSON になる）。tests はこれと perl の中の同じ blob を比べる */
export function opConstants(layout) {
  const L = layout;
  for (const [k, v] of Object.entries({ root: L.root, workHome: L.workHome, home: L.home, usersRoot: L.usersRoot, inbox: L.inbox, outbox: L.outbox, brief: L.brief, usage: L.usage, probeUsage: L.probeUsage, bin: L.bin, systemTmp: L.systemTmp, opState: L.opState })) safePath(k, v);
  if (typeof L.user !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(L.user)) throw new Error('hermes-op layout user is invalid');
  for (const p of L.boundary ?? []) safePath('boundary', p);
  // 業務の home の root の下の 1 段・usage は dir の下の 1 file
  const taskRe = TASK_ID_RE.source;
  if (!taskRe.startsWith('^') || !taskRe.endsWith('$')) throw new Error('TASK_ID_RE has an unexpected shape');
  // runtime command の形（in-process の起動）は、ダミーの python の path で inProcessCommand を呼んで最後の引数を取る（形は python の path に依らない）
  const dummyPy = `${L.root}/tools/python-3.14.7/bin/python3`;
  const sample = inProcessCommand(`${JSON.stringify([dummyPy, '-I', '-c', runtimeBootstrap(L.root)])}\n`, L.root);
  if (!sample) throw new Error('inProcessCommand rejected the sample runtime command');
  return {
    v: 1, user: L.user, home: L.home, root: L.root, workHome: L.workHome, bin: L.bin, inbox: L.inbox, outbox: L.outbox, brief: L.brief,
    usage: L.usage, probeUsage: L.probeUsage, opState: L.opState, boundary: L.boundary ?? [],
    probeSeconds: L.probeSeconds, runSeconds: L.runSeconds ?? RUN_SECONDS,
    taskIdRe: `^(${taskRe.slice(1, -1)})\\z`, kinds: opKinds(), prompts: promptTemplates(L), profile: profileTemplate(L),
    lockedDirs: [...WORK_LOCKED_DIRS], soul: WORK_SOUL_MD, keyLineRe: keyLineSource(), secretShape: SECRET_SHAPE_SOURCE,
    probeKey: `sk-ant-api03-invalid-e-nexus-probe-${'0'.repeat(40)}`,
    bootstrap: runtimeBootstrap(L.root), runtimeEntry: RUNTIME_ENTRY, inprocEntry: INPROC_ENTRY, inprocArg: sample[3],
    pyPathRe: '^\\/[A-Za-z0-9._+/-]{1,400}\\z', pySegRe: '^[A-Za-z0-9_][A-Za-z0-9._+-]*\\z', pyLastRe: '^python3(?:\\.\\d+)?\\z',
    prices: { ...PRICES_USD_PER_MTOK }, usdJpy: USD_JPY, perTaskCapJpy: PER_TASK_CAP_JPY, hardCapJpy: HARD_CAP_JPY, maxRunsPerDay: MAX_RUNS_PER_DAY,
    allowedModelRe: ALLOWED_MODEL_SOURCE, jstOffsetMin: JST_OFFSET_MIN,
  };
}

/** perl の heredoc に入れる JSON（1 行・非 ASCII は \u で逃がす） */
const blob = (c) => JSON.stringify(c).replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** perl の中身（定数の blob の場所は BLOB_MARK）。ここに環境変数の読み・文字列 1 つの system/exec・runtime の設定の読みを書かない（tests が固定） */
const PERL = String.raw`#!/usr/bin/perl -T
# hermes-op：E-NEXUS の Hermes の無人の実行のための、root 所有の専用の program（scripts/lib/hermes-op-build.mjs が生成。手で直さない）
# hermes ユーザーとして動く（sudo -u hermes）。固定の sub-command と厳密に検査した引数だけを受け、path・環境変数・profile・command line は呼び出し側に選ばせない。
use strict;
use warnings;
use JSON::PP ();
use POSIX ();
use Fcntl qw(:flock O_WRONLY O_CREAT O_EXCL O_APPEND O_TRUNC);
use IO::Select;
use Digest::SHA qw(sha256_hex);
use Encode ();
use Config;
use File::Basename ();

open(STDERR, '>', '/dev/null');
%ENV = ();
$ENV{PATH} = '/usr/bin:/bin:/usr/sbin:/sbin';
umask 077;
$| = 1;

my $C = JSON::PP->new->utf8->decode(<<'HERMES_OP_CONSTANTS');
%%BLOB%%
HERMES_OP_CONSTANTS

# 焼き込みの定数は外から来る値ではない（taint を外す）。外から来る値（引数・子の出力・file の中身）は正規表現で検査した上で、取り出した部分だけを使う
sub untaint { my ($v) = @_; return $v unless defined $v; if (ref $v eq 'HASH') { $v->{$_} = untaint($v->{$_}) for keys %$v; return $v; } if (ref $v eq 'ARRAY') { $_ = untaint($_) for @$v; return $v; } return $v if ref $v; my $was_num = ($v =~ /\A-?\d+(?:\.\d+)?\z/); $v =~ /\A(.*)\z/s; return $was_num ? $1 + 0 : $1; }
$C = untaint($C);

my $JS = JSON::PP->new->ascii->canonical;
sub out { my ($h, $code) = @_; print $JS->encode($h), "\n"; exit($code // 0); }

# 動かす人は layout の user だけ
my @pw = getpwnam($C->{user});
(@pw && $< == $pw[2] && $> == $pw[2]) or out({ code => 'wrong_user' }, 3);

# ---- 引数の検査（task id・12 桁の token・種類。それ以外は bad_args・何も動かさない） ----
my $ID_RE = qr/$C->{taskIdRe}/;
my $TOKEN_RE = qr/^([0-9a-f]{12})\z/;
my %KIND = map { $_ => 1 } @{ $C->{kinds} };
my ($sub, @args) = @ARGV;
defined $sub or out({ code => 'bad_args' }, 2);
my ($tid, $tok, $kind);
if ($sub eq 'ping' || $sub eq 'spend' || $sub eq 'diag') {
  @args == 0 or out({ code => 'bad_args' }, 2);
} elsif ($sub eq 'check' || $sub eq 'probe' || $sub eq 'run') {
  @args == ($sub eq 'run' ? 3 : 2) or out({ code => 'bad_args' }, 2);
  ($args[0] =~ $ID_RE) or out({ code => 'bad_args' }, 2); $tid = $1;
  ($args[1] =~ $TOKEN_RE) or out({ code => 'bad_args' }, 2); $tok = $1;
  if ($sub eq 'run') {
    ($args[2] =~ /^([a-z_]{1,20})\z/ && $KIND{$1}) or out({ code => 'bad_args' }, 2); $kind = $1;
  }
} else {
  out({ code => 'bad_args' }, 2);
}

my $KEY_RE = qr/$C->{keyLineRe}/;
my $SECRET = qr/$C->{secretShape}/;
my $CUR;
my ($ABORT, $IN_RUN) = (0, 0);
# 受けられる signal は全部ここで受ける。子の group は必ず止める。run の最中（$IN_RUN）は自分は落ちず、台帳へ清算の行を書いてから終わる
# （落ちると予約の行だけが残る＝1 件の上限の額が数えられたまま。KILL は受けられないが、その時も予約の行が残る）
sub on_signal { $ABORT = 1; kill('KILL', -$CUR) if $CUR; POSIX::_exit(143) unless $IN_RUN; }
$SIG{$_} = \&on_signal for qw(TERM INT HUP QUIT USR1 USR2 ALRM);
$SIG{PIPE} = 'IGNORE';

sub slurp {
  my ($p, $max) = @_;
  -f $p && !-l $p or return;
  open(my $f, '<', $p) or return;
  binmode $f;
  my $d = '';
  read($f, $d, $max);
  close $f;
  return $d;
}
sub rand_hex { open(my $f, '<', '/dev/urandom') or die 'urandom'; binmode $f; read($f, my $b, 6); close $f; return unpack('H*', $b); }

# hermes の鍵（.env の ANTHROPIC_API_KEY の 1 行・LOADER と同じ形）。値は子の環境変数と伏せ字の判定だけに使う
sub read_key {
  open(my $f, '<', "$C->{root}/.env") or return;
  my $k;
  while (my $l = <$f>) { if ($l =~ $KEY_RE) { $k = $1; } }
  close $f;
  return $k;
}
sub scrub {
  my ($s, $key) = @_;
  $s = '' unless defined $s;
  if (defined $key && length $key) { my $q = quotemeta($key); $s =~ s/$q/[redacted]/g; }
  $s =~ s/$SECRET/[redacted]/g;
  return $s;
}
# 伏せ字にした後で切る。$drop の時（file の一部を読んだ物＝切り口の前後が読めていない所）は、切り口の行（最初の行・最後の行）も落とす
# （鍵は 400 字以下＝切り口から 512 字以内。呼び出し側は切り口より 512 byte 以上多く渡す）。メモリの全部を伏せ字にした物はそのまま切る
sub safe_cut {
  my ($s, $n, $head, $drop) = @_;
  return $s if length($s) <= $n;
  if ($head) { $s = substr($s, 0, $n); if ($drop) { $s =~ s/\n[^\n]{0,512}\z/\n/ or $s = substr($s, 0, $n > 512 ? $n - 512 : 0); } }
  else { $s = substr($s, -$n); if ($drop) { $s =~ s/\A[^\n]{0,512}\n//s or $s = substr($s, length($s) > 512 ? 512 : length($s)); } }
  return $s;
}
sub tail {
  my ($s, $n, $key, $head) = @_;
  $s = scrub($s, $key);
  $s = safe_cut($s, $n, $head, $head);
  $s = scrub($s, $key);
  return Encode::decode('UTF-8', $s, Encode::FB_DEFAULT);
}

# ---- 子の process（own process group・固定の env・stdin は /dev/null・stdout と stderr は上限つきで集める） ----
sub spawn {
  my ($argv, $env, $cwd, $secs, $um) = @_;
  pipe(my $or, my $ow) or return { error => 'pipe' };
  pipe(my $er, my $ew) or return { error => 'pipe' };
  return { error => 'aborted', aborted => 1 } if $ABORT;
  my $pid = fork();
  return { error => 'fork' } unless defined $pid;
  if ($pid == 0) {
    $SIG{$_} = 'DEFAULT' for qw(TERM INT HUP QUIT USR1 USR2 ALRM PIPE);
    POSIX::setpgid(0, 0);
    close $or; close $er;
    open(STDIN, '<', '/dev/null');
    open(STDOUT, '>&', $ow);
    open(STDERR, '>&', $ew);
    umask $um;
    # 子へ渡す値は全部、焼き込みの定数か検査した値（task id・token・種類・launcher の検査を通った python の path・.env の鍵の行）だけ。taint の印だけをここで外す
    ($cwd) = $cwd =~ /\A(.*)\z/s;
    @$argv = map { my ($v) = /\A(.*)\z/s; $v } @$argv;
    $env = { map { my ($k) = /\A(.*)\z/s; my ($v) = $env->{$_} =~ /\A(.*)\z/s; ($k => $v) } keys %$env };
    chdir($cwd) or POSIX::_exit(67);
    alarm($secs);
    %ENV = %$env;
    { exec { $argv->[0] } @$argv; }
    POSIX::_exit(66);
  }
  close $ow; close $ew;
  $CUR = $pid;
  my %buf = (fileno($or) => '', fileno($er) => '');
  my $sel = IO::Select->new($or, $er);
  my $deadline = time + $secs;
  my ($timed, $status, $grace, $aborted, $trimmed) = (0, undef, undef, 0, 0);
  while (1) {
    if ($ABORT && !defined $status) { $aborted = 1; kill('KILL', -$pid); waitpid($pid, 0); $status = $?; last; }
    if (!defined $status) {
      my $w = waitpid($pid, POSIX::WNOHANG());
      if ($w == $pid) { $status = $?; $grace = time + 2; }
      elsif ($w < 0) { $status = 0; $grace = time + 2; }
    }
    last unless $sel->count;
    if (!defined $status && time >= $deadline) { $timed = 1; kill('KILL', -$pid); waitpid($pid, 0); $status = $?; last; }
    if (defined $grace && time >= $grace) { kill('KILL', -$pid); last; }
    for my $fh ($sel->can_read(0.5)) {
      my $n = sysread($fh, my $chunk, 65536);
      if (!defined $n) { next if $!{EINTR}; $sel->remove($fh); next; }
      if (!$n) { $sel->remove($fh); next; }
      my $fn = fileno($fh);
      $buf{$fn} .= $chunk;
      if (length($buf{$fn}) > 262144) { $buf{$fn} = substr($buf{$fn}, -262144); $buf{$fn} =~ s/\A[^\n]*\n//s; $trimmed = 1; }
    }
  }
  while (!defined $status) {
    my $w = waitpid($pid, POSIX::WNOHANG());
    if ($w == $pid) { $status = $?; }
    elsif ($w < 0) { $status = 0; }
    elsif ($ABORT) { $aborted = 1; kill('KILL', -$pid); waitpid($pid, 0); $status = $?; }
    elsif (time >= $deadline) { $timed = 1; kill('KILL', -$pid); waitpid($pid, 0); $status = $?; }
    else { select(undef, undef, undef, 0.05); }
  }
  kill('KILL', -$pid) if $timed || $aborted;
  my $o = $buf{fileno($or)}; my $e = $buf{fileno($er)};
  close $or; close $er;
  $CUR = undef;
  my @sn = split(' ', $Config{sig_name});
  my ($exit, $sig);
  if (defined $status) { if ($status & 127) { $sig = 'SIG' . ($sn[$status & 127] // 'UNKNOWN'); } else { $exit = $status >> 8; } }
  return { exit => $exit, signal => $sig, timed_out => ($timed || (defined $sig && $sig eq 'SIGALRM')) ? 1 : 0, aborted => $aborted, stdout => $o, stderr => $e };
}

sub profile_for {
  my ($usage) = @_;
  my $p = $C->{profile};
  $p =~ s/__TASKID__/$tid/g;
  $p =~ s/__USAGEFILE__/$usage/g;
  return $p;
}
sub child_env {
  my (%x) = @_;
  return {
    PATH => "$C->{home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME => $C->{home}, HERMES_HOME => $C->{workHome},
    HERMES_WRITE_SAFE_ROOT => $C->{outbox}, HERMES_DISABLE_LAZY_INSTALLS => '1', LANG => 'en_US.UTF-8', %x,
  };
}
# sandbox の中で command を動かす（profile は焼き込みの雛形から）
sub boxrun {
  my ($usage, $cmd, $secs, $env) = @_;
  return spawn(['/usr/bin/sandbox-exec', '-p', profile_for($usage), @$cmd], $env, "$C->{workHome}/cwd", $secs, 027);
}
sub box_ok { my ($r) = @_; return (!$r->{error} && !$r->{signal} && defined $r->{exit} && $r->{exit} == 0) ? 1 : 0; }

# ---- 状態の dir（hermes 所有・0700）と台帳 ----
sub state_dir {
  my $d = $C->{opState};
  mkdir($d, 0700) unless -e $d || -l $d;
  return 0 if -l $d;
  my @s = lstat($d);
  return 0 unless @s && -d _;
  return 0 unless $s[4] == $< && (($s[2] & 0777) == 0700);
  return 1;
}
sub jst_month {
  my ($t) = @_;
  my @g = gmtime($t + $C->{jstOffsetMin} * 60);
  return sprintf('%04d-%02d', $g[5] + 1900, $g[4] + 1);
}
sub ledger_ok { my $sz = -s "$C->{opState}/spend.jsonl"; return (defined $sz && $sz > 8 * 1024 * 1024) ? 0 : 1; }
sub ledger {
  my @rows;
  my $d = slurp("$C->{opState}/spend.jsonl", 8 * 1024 * 1024);
  return @rows unless defined $d;
  for my $l (split /\n/, $d) {
    my $r = eval { JSON::PP->new->decode($l) };
    next unless ref $r eq 'HASH' && defined $r->{at} && $r->{at} =~ /^\d{1,12}\z/ && defined $r->{cost_jpy} && $r->{cost_jpy} =~ /^\d{1,9}(?:\.\d{1,4})?\z/;
    push @rows, $r;
  }
  return @rows;
}
# 予約（reserved）の行は、同じ rid の清算（settled）の行が在ればそちらを数える（無ければ予約のまま＝1 件の上限の額）
sub effective_rows {
  my (@plain, %res, %set);
  for my $r (ledger()) {
    my $id = $r->{rid};
    if (defined $id && !ref $id && $id =~ /^[0-9a-f]{12}\z/) { if (($r->{state} // '') eq 'settled') { $set{$id} = $r; } else { $res{$id} //= $r; } }
    else { push @plain, $r; }
  }
  return (@plain, values %set, map { $res{$_} } grep { !$set{$_} } keys %res);
}
sub spend_info {
  my $now = time;
  my $m = jst_month($now);
  my ($sum, $runs) = (0, 0);
  for my $r (effective_rows()) {
    $sum += $r->{cost_jpy} if jst_month($r->{at}) eq $m;
    $runs++ if $r->{at} >= $now - 86400;
  }
  return (sprintf('%.2f', $sum) + 0, $runs);
}
sub tripped_reason {
  my $d = slurp("$C->{opState}/tripped", 4096);
  return unless defined $d;
  my $j = eval { JSON::PP->new->decode($d) };
  my $r = ref $j eq 'HASH' && defined $j->{reason} && $j->{reason} =~ /^([a-z_]{1,40})\z/ ? $1 : 'unknown';
  return $r;
}
sub append_file {
  my ($p, $line, $trunc) = @_;
  sysopen(my $f, $p, O_WRONLY | O_CREAT | ($trunc ? O_TRUNC : O_APPEND), 0600) or return 0;
  print $f $line;
  close $f;
  return 1;
}

# ---- 業務の home（prepareWorkHome と同じ決まり） ----
sub mkdir_p {
  my ($p) = @_;
  return 1 if -d $p;
  (my $par = $p) =~ s{/[^/]+\z}{};
  mkdir_p($par) if length $par && !-d $par;
  return (mkdir($p, 0700) || -d $p) ? 1 : 0;
}
sub own_700_dir {
  my ($p) = @_;
  return 0 if -l $p;
  my @s = lstat($p);
  return 0 unless @s && -d _;
  return (($s[2] & 0777) == 0700 && $s[4] == $<) ? 1 : 0;
}
sub dir_empty {
  my ($d) = @_;
  opendir(my $dh, $d) or return 0;
  my @e = grep { $_ ne '.' && $_ ne '..' } readdir $dh;
  closedir $dh;
  return @e ? 0 : 1;
}
sub prepare_work_home {
  my $home = $C->{workHome};
  my @dirs = ('cwd', @{ $C->{lockedDirs} });
  for my $p ($home, map { "$home/$_" } @dirs) { mkdir_p($p) or return 'work_home'; }
  (-d $home && !-l $home) or return 'work_home_link';
  for my $p ($home, map { "$home/$_" } @dirs) { chmod(0700, $p) unless -l $p; }
  own_700_dir($home) or return 'work_home_link';
  for my $x (['.env', 'env'], ['plugins', 'plugins'], ['config.yaml', 'config']) {
    my $p = "$home/$x->[0]";
    return "work_home_has_$x->[1]" if -e $p || -l $p;
  }
  for my $d (@dirs) { my $p = "$home/$d"; (own_700_dir($p) && dir_empty($p)) or return "work_home_has_$d"; }
  my $soul = "$home/SOUL.md";
  unless (-e $soul || -l $soul) {
    if (sysopen(my $fh, $soul, O_WRONLY | O_CREAT | O_EXCL, 0600)) { print $fh "$C->{soul}\n"; close $fh; }
  }
  my $got = slurp($soul, 65536);
  (defined $got && $got eq "$C->{soul}\n") or return 'work_home_soul_changed';
  return;
}
# 前の実行の会話（state.db・sessions・logs・cache）を消す（sandbox の外・hermes の権限・link は辿らない・業務の home の外には触らない）。戻り値は止める code か undef
sub rm_contents {
  my ($d) = @_;
  opendir(my $dh, $d) or return 1;
  my @e = grep { $_ ne '.' && $_ ne '..' } readdir $dh;
  closedir $dh;
  for my $x (@e) {
    $x =~ /\A([^\/\0]+)\z/s or next; # readdir の名前の taint を外す（'/' を含む名前は在り得ないが、在れば触らない）
    my $p = "$d/$1";
    my @s = lstat($p);
    next unless @s;
    if (-d _ && !-l $p) { rm_contents($p); rmdir $p; } else { unlink $p; }
  }
  return 1;
}
sub purge_run_data {
  my $home = $C->{workHome};
  return 'work_home_link' if -l $home || !-d $home;
  for my $d (qw(sessions logs cache image_cache audio_cache)) {
    my $p = "$home/$d";
    next unless -e $p || -l $p;
    return 'work_home_link' if -l $p || !-d $p;
    rm_contents($p);
  }
  for my $f (qw(state.db state.db-wal state.db-shm state.db-journal)) {
    my $p = "$home/$f";
    next unless -e $p || -l $p;
    unlink $p;
    return 'work_home_purge' if -e $p || -l $p;
  }
  return;
}
sub active_profile_ok {
  my $f = "$C->{root}/active_profile";
  return 1 if !-e $f && !-l $f;
  return 0 if -l $f || !-f $f;
  my $d = slurp($f, 64);
  return 0 unless defined $d;
  $d =~ s/\s+//g;
  return $d eq 'default' ? 1 : 0;
}

# ---- Hermes の起動の command（hermes --print-runtime-command を sandbox の中で読み、inProcessCommand と同じ検査をする） ----
sub inproc_cmd {
  my ($printed) = @_;
  my @lines = grep { length } map { my $x = $_; $x =~ s/^\s+|\s+\z//g; $x } split(/\n/, defined $printed ? $printed : '');
  my $line = $lines[-1];
  defined $line or return;
  my $cmd = eval { JSON::PP->new->decode($line) };
  (ref $cmd eq 'ARRAY' && @$cmd == 4) or return;
  for my $x (@$cmd) { (defined $x && !ref $x && JSON::PP->new->encode([$x]) =~ /^\["/) or return; }
  my ($py, $iso, $dc, $boot) = @$cmd;
  ($iso eq '-I' && $dc eq '-c') or return;
  my $root = $C->{root};
  ($py =~ /$C->{pyPathRe}/ && index($py, "$root/") == 0) or return;
  my @seg = split(m{/}, substr($py, length($root) + 1), -1);
  (@seg >= 2 && ($seg[0] eq 'hermes-agent' || $seg[0] eq 'tools' || $seg[0] eq 'installs')) or return;
  for my $s (@seg) { $s =~ /$C->{pySegRe}/ or return; }
  $seg[-1] =~ /$C->{pyLastRe}/ or return;
  $boot eq $C->{bootstrap} or return;
  ($py) = $py =~ /\A(.*)\z/s;
  return [$py, '-I', '-c', substr($boot, 0, length($boot) - length($C->{runtimeEntry})) . $C->{inprocArg}];
}
sub launcher {
  my $r = boxrun($C->{probeUsage}, [ $C->{bin}, '--print-runtime-command' ], 30, child_env());
  my $cmd = box_ok($r) ? inproc_cmd($r->{stdout}) : undef;
  return ($cmd, $r);
}
sub launch_sha {
  my ($cmd) = @_;
  my @s = stat($C->{bin});
  return sha256_hex(join("\0", @$cmd) . "\0" . ($s[7] // 0) . ':' . ($s[9] // 0));
}
sub launcher_fail {
  my ($r) = @_;
  return { code => 'hermes_launcher_unexpected', tail => tail("exit " . ($r->{exit} // '-') . " signal " . ($r->{signal} // '') . "\n" . ($r->{stdout} // '') . "\n--- stderr ---\n" . ($r->{stderr} // ''), 4000, undef) };
}

# ---- sub-command ----
sub do_check {
  -r "$C->{inbox}/$tid.json" or return { code => 'request_unreadable' };
  -w $C->{outbox} or return { code => 'outbox_unwritable' };
  -w File::Basename::dirname($C->{usage}) or return { code => 'usage_dir_unwritable' };
  for my $p (@{ $C->{boundary} }) { return { code => 'boundary_broken' } if -x $p && -r $p; }
  state_dir() or return { code => 'op_state' };
  my $wh = prepare_work_home();
  return { code => $wh } if $wh;
  active_profile_ok() or return { code => 'hermes_active_profile_set' };
  defined read_key() or return { code => 'key_missing' };
  my $in = sub { my ($cmd) = @_; return box_ok(boxrun($C->{probeUsage}, $cmd, 15, child_env())); };
  my $root = $C->{root};
  return { code => 'sandbox_env_readable' } if $in->(['/bin/cat', "$root/.env"]);
  return { code => 'sandbox_gateway_state_readable' } if $in->(['/bin/cat', "$root/state.db"]);
  return { code => 'sandbox_request_unreadable' } unless $in->(['/bin/cat', "$C->{inbox}/$tid.json"]);
  return { code => 'sandbox_config_writable' } if $in->(['/usr/bin/touch', "$root/config.yaml"]);
  my $pd = "$root/plugins/.probe-" . rand_hex();
  if ($in->(['/bin/mkdir', $pd])) { rmdir $pd; return { code => 'sandbox_plugins_writable' }; }
  my $pf = "$C->{outbox}/.probe-" . rand_hex();
  if ($in->(['/usr/bin/touch', $pf])) { unlink $pf; return { code => 'sandbox_outbox_open' }; }
  my $ta = "$C->{outbox}/.hermes-tmp." . rand_hex();
  my $tb = "$C->{outbox}/.hermes-tmp." . rand_hex();
  my $made = $in->(['/bin/sh', '-c', ': > "$1" && /bin/mv -f "$1" "$2" && /bin/rm -f "$2"', 'sh', $ta, $tb]);
  unlink $ta; unlink $tb;
  return { code => 'sandbox_result_tmp_unwritable' } unless $made;
  my $made_usage = $in->(['/usr/bin/touch', $C->{probeUsage}]);
  unlink $C->{probeUsage};
  return { code => 'sandbox_usage_unwritable' } unless $made_usage;
  my ($cmd, $lr) = launcher();
  return launcher_fail($lr) unless $cmd;
  return { code => undef, launch_sha => launch_sha($cmd) };
}

sub do_probe {
  state_dir() or return { code => 'op_state' };
  my $pre = prepare_work_home();
  return { code => $pre } if $pre;
  my ($cmd, $lr) = launcher();
  return launcher_fail($lr) unless $cmd;
  unlink $C->{probeUsage};
  my $pg = purge_run_data();
  return { code => $pg } if $pg;
  my $prompt = "Reply with the single word OK. (probe $tok)";
  my $r = boxrun($C->{probeUsage}, ['/usr/sbin/taskpolicy', '-b', @$cmd, '-z', $prompt, '-t', 'file', '--usage-file', $C->{probeUsage}], $C->{probeSeconds}, child_env(ANTHROPIC_API_KEY => $C->{probeKey}));
  my $ut = slurp($C->{probeUsage}, 4000 + 512);
  unlink $C->{probeUsage};
  my $again = prepare_work_home();
  return {
    code => $again, exit => $r->{exit}, signal => $r->{signal}, timed_out => $r->{timed_out} ? JSON::PP::true : JSON::PP::false,
    error => $r->{error}, stdout_tail => tail($r->{stdout}, 8000, undef), stderr_tail => tail($r->{stderr}, 16000, undef),
    usage_text => tail($ut, 4000, undef, 1), launch_sha => launch_sha($cmd),
  };
}

sub num { my ($v) = @_; return (defined $v && !ref $v && $v =~ /^\d{1,9}\z/) ? $v + 0 : 0; }
sub cost_jpy {
  my ($u) = @_;
  my $p = $C->{prices};
  my $usd = (num($u->{input_tokens}) * $p->{input} + num($u->{output_tokens}) * $p->{output} + num($u->{cache_write_tokens}) * $p->{cache_write} + num($u->{cache_read_tokens}) * $p->{cache_read}) / 1e6;
  return POSIX::ceil($usd * $C->{usdJpy} * 100) / 100;
}
sub pick_usage {
  my ($j) = @_;
  return unless ref $j eq 'HASH';
  my %o;
  for my $k (qw(model api_calls input_tokens output_tokens total_tokens cache_read_tokens cache_write_tokens)) {
    my $v = $j->{$k};
    next unless defined $v && !ref $v;
    if ($k eq 'model') { $o{$k} = $v if $v =~ /^[A-Za-z0-9._:\/-]{1,80}\z/; }
    else { $o{$k} = $v + 0 if $v =~ /^\d{1,9}\z/; }
  }
  return %o ? \%o : undef;
}

sub do_run {
  state_dir() or return { code => 'op_state' };
  sysopen(my $lk, "$C->{opState}/lock", O_WRONLY | O_CREAT, 0600) or return { code => 'op_state' };
  flock($lk, LOCK_EX | LOCK_NB) or return { code => 'busy' };
  return { code => 'budget_tripped' } if -e "$C->{opState}/tripped";
  ledger_ok() or return { code => 'ledger_too_large' };
  my ($month, $runs) = spend_info();
  return { code => 'hard_cap' } if $month + $C->{perTaskCapJpy} > $C->{hardCapJpy};
  return { code => 'rate_limited' } if $runs >= $C->{maxRunsPerDay};
  -r "$C->{inbox}/$tid.json" or return { code => 'request_unreadable' };
  my $wh = prepare_work_home();
  return { code => $wh } if $wh;
  my $key = read_key();
  defined $key or return { code => 'key_missing' };
  my ($cmd, $lr) = launcher();
  return launcher_fail($lr) unless $cmd;
  my $pg = purge_run_data();
  return { code => $pg } if $pg;
  my $prompt = $C->{prompts}{$kind};
  $prompt =~ s/__TASKID__/$tid/g;
  $prompt =~ s/__RUNTOKEN__/$tok/g;
  unlink $C->{usage};
  # ここから先は signal で落ちない。先に予約（1 件の上限の額）を台帳へ書き、清算の行で置き換える（落とされても予約が数えられる）
  $IN_RUN = 1;
  my $rid = rand_hex();
  append_file("$C->{opState}/spend.jsonl", $JS->encode({ at => time, rid => $rid, state => 'reserved', task_id => $tid, token => $tok, cost_jpy => $C->{perTaskCapJpy} }) . "\n", 0)
    or return { code => 'op_state' };
  my $r = boxrun($C->{usage}, ['/usr/sbin/taskpolicy', '-b', @$cmd, '-z', $prompt, '-t', 'file', '--usage-file', $C->{usage}], $C->{runSeconds}, child_env(ANTHROPIC_API_KEY => $key));
  my $ut = slurp($C->{usage}, 65536);
  unlink $C->{usage};
  my $usage = defined $ut ? pick_usage(eval { JSON::PP->new->decode($ut) }) : undef;
  my $real = $usage ? cost_jpy($usage) : 0;
  # 時間切れ・異常終了・usage が無い・中断の時は、usage の数が小さくても 1 件の上限の額を数える（usage は Hermes が書く file＝信用しない）
  my $anomaly = (!$usage || $r->{timed_out} || $r->{aborted} || $r->{error} || !defined $r->{exit} || $r->{exit} != 0) ? 1 : 0;
  my $cost = ($anomaly && $real < $C->{perTaskCapJpy}) ? $C->{perTaskCapJpy} : $real;
  my $model = $usage && defined $usage->{model} ? $usage->{model} : '';
  my $reason;
  if ($usage && $model !~ /$C->{allowedModelRe}/) { $reason = 'model_not_allowed'; }
  elsif ($usage && $real > $C->{perTaskCapJpy}) { $reason = 'cost_over_task_cap'; }
  elsif (!$usage && defined $r->{exit} && $r->{exit} == 0) { $reason = 'usage_missing'; }
  my $line = $JS->encode({
    at => time, rid => $rid, state => 'settled', task_id => $tid, token => $tok, model => $model, cost_jpy => $cost, exit => $r->{exit},
    timed_out => $r->{timed_out} ? 1 : 0, aborted => $r->{aborted} ? 1 : 0,
    input_tokens => num($usage && $usage->{input_tokens}), output_tokens => num($usage && $usage->{output_tokens}),
    cache_write_tokens => num($usage && $usage->{cache_write_tokens}), cache_read_tokens => num($usage && $usage->{cache_read_tokens}),
  }) . "\n";
  append_file("$C->{opState}/spend.jsonl", $line, 0);
  if ($reason) { append_file("$C->{opState}/tripped", $JS->encode({ at => time, task_id => $tid, reason => $reason }) . "\n", 1); }
  my ($m2) = spend_info();
  return {
    code => 'ran', exit => $r->{exit}, signal => $r->{signal}, timed_out => $r->{timed_out} ? JSON::PP::true : JSON::PP::false, aborted => $r->{aborted} ? JSON::PP::true : JSON::PP::false, usage => $usage,
    cost_jpy => $cost, month_jpy => $m2, tripped => $reason ? JSON::PP::true : JSON::PP::false, tripped_reason => $reason,
    stdout_tail => tail($r->{stdout}, 3000, $key), stderr_tail => tail($r->{stderr}, 6000, $key),
  };
}

sub do_spend {
  state_dir() or return { code => 'op_state' };
  ledger_ok() or return { code => 'ledger_too_large' };
  my ($m, $runs) = spend_info();
  my $reason = tripped_reason();
  return { code => 'ok', month_jpy => $m, hard_cap_jpy => $C->{hardCapJpy}, runs_24h => $runs, tripped => defined $reason ? JSON::PP::true : JSON::PP::false, tripped_reason => $reason };
}

sub listing {
  my ($d) = @_;
  opendir(my $dh, $d) or return "(unreadable)\n";
  my @n = sort grep { $_ ne '.' && $_ ne '..' } readdir $dh;
  closedir $dh;
  my $o = '';
  my $i = 0;
  for my $x (@n) {
    last if ++$i > 40;
    my @s = lstat("$d/$x");
    $o .= sprintf("%s %s %d %d\n", (-l "$d/$x" ? 'l' : -d _ ? 'd' : '-'), $x, $s[7] // 0, $s[9] // 0);
  }
  return $o;
}
sub do_diag {
  my $key = read_key();
  my $home = $C->{workHome};
  my $t = "== ls\n" . listing($home);
  for my $d (qw(logs sessions cache cron hooks memories skills cwd)) { $t .= "== $d\n" . listing("$home/$d"); }
  my @logs;
  my @dirs = ("$home/logs");
  if (opendir(my $ld, "$home/logs")) { for my $e (readdir $ld) { push @dirs, "$home/logs/$e" if $e ne '.' && $e ne '..' && -d "$home/logs/$e" && !-l "$home/logs/$e"; } closedir $ld; }
  for my $dir (@dirs) {
    opendir(my $dh, $dir) or next;
    for my $f (readdir $dh) { my $p = "$dir/$f"; push @logs, $p if $f =~ /\.log\z/ && -f $p && !-l $p; }
    closedir $dh;
  }
  @logs = sort { (stat($b))[9] <=> (stat($a))[9] } @logs;
  splice(@logs, 4) if @logs > 4;
  for my $p (@logs) {
    my $sz = -s $p;
    open(my $f, '<', $p) or next;
    binmode $f;
    # 切り口の前も 512 byte 余分に読み、伏せ字にしてから切る（鍵が切り口をまたいでも断片が残らない）
    my $start = $sz > 4000 + 512 ? $sz - 4000 - 512 : 0;
    seek($f, $start, 0);
    read($f, my $d, 4000 + 512);
    close $f;
    $d = safe_cut(scrub($d, $key), 4000, 0, 1) if defined $d && $start > 0;
    $d = scrub($d, $key) if defined $d;
    $t .= "== tail $p\n" . (defined $d ? $d : '') . "\n";
  }
  return { code => 'ok', text => tail($t, 24000, $key) };
}

my $res = eval {
  if ($sub eq 'ping') { { code => 'ok' } }
  elsif ($sub eq 'check') { do_check() }
  elsif ($sub eq 'probe') { do_probe() }
  elsif ($sub eq 'run') { do_run() }
  elsif ($sub eq 'spend') { do_spend() }
  else { do_diag() }
};
$res = { code => 'internal_error' } unless ref $res eq 'HASH'; # die の文は出さない（path・中身が混ざりうる）
out($res, 0);
`;

/** hermes-op の perl の全文（root 所有で入れる物）。layout は productionOpLayout か、tests の temp の layout */
export function buildHermesOp({ layout = productionOpLayout() } = {}) {
  const text = PERL.replace('%%BLOB%%', () => blob(opConstants(layout)));
  return text;
}
