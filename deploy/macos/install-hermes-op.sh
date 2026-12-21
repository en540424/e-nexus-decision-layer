#!/bin/bash
# hermes-op（root 所有の専用 perl）と、それだけを許す sudoers の drop-in を入れる（2026-12-21・Human 決定。案 B）。
# **Human が Mac の Terminal で 1 回だけ貼る**（AI は sudo を使わない・/etc と /usr/local に触らない）：
#   bash ~/e-nexus-runtime/e-nexus-decision-layer/deploy/macos/install-hermes-op.sh
#   bash ~/e-nexus-runtime/e-nexus-decision-layer/deploy/macos/install-hermes-op.sh --uninstall   （2 つとも消す）
#
# 何を入れるか
#   1. /usr/local/libexec/e-nexus-hermes/hermes-op（root:wheel 0755）。scripts/lib/hermes-op-build.mjs が生成する perl 1 つ（hermes として動く・固定の sub-command だけ）
#   2. /etc/sudoers.d/e-nexus-hermes-op（root:wheel 0440）。1 行：enexus が hermes として、上の 1 つの絶対 path だけを password なしで（root にはならない）
# 入れた後に、`sudo -n -u hermes <path> ping` が ok で、`sudo -n -u hermes /bin/cat <hermes の鍵の file>` が拒まれることを確かめる（中身は出さない）。
# 最後の行は RESULT OK / RESULT NG <理由>。log は ~/e-nexus-runtime/hermes-op-install.log（鍵・password は書かない）。
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OP_DIR=/usr/local/libexec/e-nexus-hermes
OP_PATH="$OP_DIR/hermes-op"
SUDOERS=/etc/sudoers.d/e-nexus-hermes-op
KEYFILE=/Users/hermes/.hermes/.env
LOG="$HOME/e-nexus-runtime/hermes-op-install.log"
CONFIG="$HOME/e-nexus-runtime/mac-runtime-state/task-hub/config.json"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/hermes-op-install.XXXXXX")"
trap 'sudo -k >/dev/null 2>&1; rm -rf "$TMP"' EXIT

log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >>"$LOG" 2>/dev/null; }
say() { printf '%s\n' "$*"; }
ng() { log "NG $1"; say "RESULT NG $1"; exit 1; }
# 入れた後の失敗：入れた 2 つを両方消してから NG（半端な状態を残さない）
rollback() { sudo rm -f "$SUDOERS" "$SUDOERS.new" "$OP_PATH" >/dev/null 2>&1; log "rollback: removed sudoers and op"; }
ng_rb() { rollback; ng "$1"; }
mkdir -p "$(dirname "$LOG")" 2>/dev/null

[ "$(uname -s)" = Darwin ] || ng not_darwin
[ "$(id -un)" = enexus ] || ng not_enexus_user
[ -t 0 ] && [ -t 1 ] || ng no_tty
id hermes >/dev/null 2>&1 || ng no_hermes_user
command -v node >/dev/null 2>&1 || ng no_node
[ -x /usr/bin/perl ] || ng no_perl
log "start $*"

confirm() { local a; read -r -p "$1 [y/N] " a; [ "$a" = y ] || [ "$a" = Y ]; }

# /usr, /usr/local, /usr/local/libexec が root 所有で group・other が書けないこと（ある物だけ。無ければ作る側が root）
check_chain() {
  local d own mode
  for d in /usr /usr/local /usr/local/libexec; do
    [ -e "$d" ] || continue
    [ -L "$d" ] && ng "chain_symlink:$d"
    own="$(stat -f %u "$d")"; mode="$(stat -f %Lp "$d")"
    [ "$own" = 0 ] || ng "chain_not_root:$d"
    case "$mode" in *[2367][0-7]|*[0-7][2367]) ng "chain_writable:$d" ;; esac
  done
}

if [ "${1:-}" = "--uninstall" ]; then
  say "削除する物："; say "  $OP_PATH"; say "  $SUDOERS"
  confirm "削除する？" || { log "uninstall cancelled"; say "RESULT NG cancelled"; exit 1; }
  sudo rm -f "$SUDOERS" "$OP_PATH" || ng uninstall_failed
  sudo rmdir "$OP_DIR" 2>/dev/null
  sudo -k
  [ ! -e "$OP_PATH" ] && [ ! -e "$SUDOERS" ] || ng uninstall_incomplete
  log "uninstalled"
  say "RESULT OK"
  exit 0
fi

# 0) 入れる code は commit 済みの物だけ（確認した commit と同じ物か Human が比べられるようにする）
GIT_PATHS="scripts/lib/hermes-op-build.mjs scripts/lib/hermes-sandbox.mjs scripts/lib/task-hub/hermes-budget.mjs scripts/lib/task-hub/hermes-work.mjs deploy/macos/install-hermes-op.sh"
if command -v git >/dev/null 2>&1 && git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  DIRTY="$(git -C "$REPO" status --porcelain -- $GIT_PATHS)"
  [ -z "$DIRTY" ] || { say "commit していない変更がある："; say "$DIRTY"; ng uncommitted_changes; }
  HEAD_SHA="$(git -C "$REPO" rev-parse HEAD)"
  say "HEAD      : $HEAD_SHA"
  if git -C "$REPO" fetch --quiet origin master >/dev/null 2>&1; then
    ORIGIN_SHA="$(git -C "$REPO" rev-parse origin/master 2>/dev/null)"
    if [ "$HEAD_SHA" = "$ORIGIN_SHA" ]; then say "origin/master と同じ commit"; else say "WARN: HEAD は origin/master（${ORIGIN_SHA}）と違う。確認した commit か比べる"; fi
  else
    say "WARN: git fetch に失敗（origin/master と比べられない）。確認した commit か比べる"
  fi
  log "head=$HEAD_SHA"
else
  ng not_a_git_checkout
fi

# 1) 生成（repo の JS から。定数は全部焼き込む）
OP_NEW="$TMP/hermes-op"
node --input-type=module -e "import('$REPO/scripts/lib/hermes-op-build.mjs').then((m) => { process.stdout.write(m.buildHermesOp({ layout: m.productionOpLayout() })); })" >"$OP_NEW" || ng generate_failed
[ -s "$OP_NEW" ] || ng generate_empty
/usr/bin/perl -Tc "$OP_NEW" >/dev/null 2>&1 || ng perl_syntax
LINE="$(node --input-type=module -e "import('$REPO/scripts/lib/hermes-op-build.mjs').then((m) => { process.stdout.write(m.sudoersLine('enexus')); })")" || ng sudoers_line_failed
[ -n "$LINE" ] || ng sudoers_line_empty
printf '%s\n' "$LINE" >"$TMP/sudoers"
# 生成した物の path と許す command が想定のとおりか（1 つの絶対 path だけ）
[ "$LINE" = "enexus ALL=(hermes) NOPASSWD: $OP_PATH" ] || ng sudoers_line_unexpected
# 確認の前に sha と 1 行を変数に取る（確認の後に enexus が書ける一時 file が差し替えられても、入れた物を下で比べて外す）
OP_SHA="$(shasum -a 256 "$OP_NEW" | cut -d' ' -f1)"
[ -n "$OP_SHA" ] || ng sha_failed

say "── 入れる物 ──"
say "hermes-op : $OP_PATH"
say "  sha256  : $OP_SHA"
say "  size    : $(wc -c <"$OP_NEW" | tr -d ' ') bytes"
if [ -e "$OP_PATH" ]; then
  say "  installed copy: あり（下は diff。空なら同じ）"
  diff "$OP_PATH" "$OP_NEW" | head -80
  [ "${PIPESTATUS[0]}" = 0 ] && say "  （同じ内容）"
else
  say "  installed copy: なし（新規）"
fi
say "sudoers  : ${SUDOERS}（root:wheel 0440）。中身は次の 1 行だけ："
say "  $LINE"
say "（hermes として・password なし・この 1 つの path だけ。root にはならない。/bin/sh も env も許さない）"
say "Task Hub の設定：$CONFIG の hermes_unattended を {\"enabled\": true} にする（前の設定は同じ folder に控えを残す）"
say "  ＝Jev が Hermes を選んだ依頼（上限：Haiku だけ・月 1,000 円の中）が承認なしで動き始める。止めるには hermes_unattended を消すか --uninstall"
say ""
confirm "この内容で入れる？ sudo の password を聞かれる。" || { log "cancelled"; say "RESULT NG cancelled"; exit 1; }

# 2) 入れる（sudo）
sudo -v || ng sudo_failed
check_chain
sudo mkdir -p /usr/local/libexec || ng mkdir_libexec
check_chain
sudo install -d -m 0755 -o root -g wheel "$OP_DIR" || ng mkdir_opdir
[ "$(stat -f '%u %Lp' "$OP_DIR")" = "0 755" ] || ng opdir_not_root_755
sudo install -m 0755 -o root -g wheel "$OP_NEW" "$OP_PATH" || ng_rb install_op
[ "$(stat -f '%u %Lp' "$OP_PATH")" = "0 755" ] || ng_rb op_not_root_755
[ "$(shasum -a 256 "$OP_PATH" | cut -d' ' -f1)" = "$OP_SHA" ] || ng_rb op_sha_mismatch_after_install
log "installed op sha256=$OP_SHA"

# sudoers：確認した 1 行（$LINE・確認の前に shell の変数に取った物）を、root しか書けない /etc/sudoers.d の中の「読まれない名前」
# （. を含む名前は sudo が読まない）へ直接書き、そこで中身・形・visudo を確かめてから付け替える（mv は同じ folder の rename）。
# enexus の書ける一時 file を経由しない＝確かめた物と入る物の間に差し替えの隙が無い（監査 2026-12-21 H2）
STAGE="$SUDOERS.new"
printf '%s\n' "$LINE" | sudo tee "$STAGE" >/dev/null || ng_rb sudoers_stage_failed
sudo chown root:wheel "$STAGE" && sudo chmod 0440 "$STAGE" || { sudo rm -f "$STAGE"; ng_rb sudoers_stage_mode; }
[ "$(sudo cat "$STAGE" 2>/dev/null)" = "$LINE" ] || { sudo rm -f "$STAGE"; ng_rb sudoers_stage_mismatch; }
[ "$(sudo cat "$STAGE" 2>/dev/null | wc -l | tr -d ' ')" = 1 ] || { sudo rm -f "$STAGE"; ng_rb sudoers_stage_not_single_line; }
sudo visudo -cf "$STAGE" >/dev/null 2>&1 || { sudo rm -f "$STAGE"; ng_rb visudo_check_failed; }
sudo mv -f "$STAGE" "$SUDOERS" || { sudo rm -f "$STAGE"; ng_rb install_sudoers; }
sudo visudo -cf "$SUDOERS" >/dev/null 2>&1 || ng_rb visudo_check_after_install
GOT="$(sudo cat "$SUDOERS" 2>/dev/null)"
[ "$GOT" = "$LINE" ] || ng_rb sudoers_content_mismatch
[ "$(sudo stat -f '%u %Lp' "$SUDOERS")" = "0 440" ] || ng_rb sudoers_not_root_440
log "installed sudoers"

# 3) 確かめ：sudo の timestamp を捨ててから（管理者の sudo の cache で通ったように見えないように）
sudo -k
OUT="$(sudo -n -u hermes "$OP_PATH" ping 2>/dev/null)"
case "$OUT" in *'"code":"ok"'*) log "ping ok"; say "ping       : ok" ;; *) ng_rb "ping_failed" ;; esac
if sudo -n -u hermes /bin/cat "$KEYFILE" >/dev/null 2>&1; then
  ng_rb key_readable_through_sudo_ROLLED_BACK
fi
log "cat of key file denied"
say "鍵の file を cat : 拒まれた（想定どおり）"
sudo -n -u hermes /bin/sh -c true >/dev/null 2>&1 && ng_rb sh_allowed_ROLLED_BACK
say "sh を hermes で : 拒まれた（想定どおり）"

# 4) Task Hub の設定（2026-12-21 Human 決定：上限の中の Hermes は承認なし）。控えを取り、検査を通る形だけ書く（0600）
[ -f "$CONFIG" ] || ng no_task_hub_config
BACKUP="$(dirname "$CONFIG")/config.before-hermes-unattended-$(date -u +%Y%m%dT%H%M%S).json"
cp -p "$CONFIG" "$BACKUP" || ng config_backup_failed
CONFIG="$CONFIG" REPO="$REPO" node --input-type=module -e '
import { readFileSync, renameSync, writeFileSync } from "node:fs";
const { loadLocalConfig, validateConfig } = await import(process.env.REPO + "/scripts/lib/task-hub/policy.mjs");
const f = process.env.CONFIG;
const c = JSON.parse(readFileSync(f, "utf8"));
c.hermes_unattended = { enabled: true };
validateConfig(c);
writeFileSync(f + ".tmp", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
renameSync(f + ".tmp", f);
loadLocalConfig(f);
' || ng config_enable_failed
log "config hermes_unattended enabled (backup $(basename "$BACKUP"))"
say "Task Hub の設定 : hermes_unattended を有効にした（控え：$(basename "$BACKUP")）"

say ""
log "OK"
say "RESULT OK"
