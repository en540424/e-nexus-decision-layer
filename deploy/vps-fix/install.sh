#!/bin/bash
# 決まった直しの鍵の VPS 側を入れる（docs/repair.md §6・2026-12-23）。**root で実行**（親のスクリプトが呼ぶ・Human が始める）。AI は実行しない。
#   bash install.sh --pubkey <Mac の実行役の公開鍵の file> [--bind <n8n が待つ IPv4>] [--container <名前>] [--port <番号>]
#   bash install.sh --uninstall
# --bind を省くと、前の設定 → container の PortBindings の順で決める（どちらも無ければ何も変えずに NG）。
# 作る物：user e-nexus-fix（password は '*'・home と authorized_keys は root 所有）・/usr/local/libexec/e-nexus-fix/{gate,fix}・/etc/e-nexus/fix.json・
#   unit e-nexus-fix-recover.service（起動の時に 1 回）・/etc/sudoers.d/e-nexus-fix・/var/lib/e-nexus-fix（仕事の記録）・/var/lib/e-nexus-maint（控えと lock・手の保守と共用）
# 変えないもの：sshd の設定・Docker・n8n・既存の service（PID を前後で比べる）。何度流しても同じ。
# 出力：途中は「OK …」「WARN …」「HOSTKEY <型> <鍵>」。最後の 1 行は必ず
#   RESULT OK action=installed|uninstalled …      / RESULT NG reason=<code>
set -uo pipefail
export LC_ALL=C.UTF-8
umask 022

HERE="$(cd "$(dirname "$0")" && pwd)"
R="${FIX_ROOT:-}"   # 試験だけ：file の置き場の頭（root が自分の環境に入れた時だけ効く）
USER_NAME=e-nexus-fix
LIBEXEC=/usr/local/libexec/e-nexus-fix
HOME_DIR=/var/lib/e-nexus-fix-home
STATE_DIR=/var/lib/e-nexus-fix
MAINT=/var/lib/e-nexus-maint
CONF=/etc/e-nexus/fix.json
SUDOERS=/etc/sudoers.d/e-nexus-fix
RECOVER=e-nexus-fix-recover.service   # 起動の時に、途中で切れた仕事が止めたままの n8n を起こす
UNITS=/etc/systemd/system
WATCHED="en-product-hub audio-processor cloudflared tailscaled docker e-nexus-task-intake e-nexus-heartbeat n8n-loopback-proxy"
PYTHON=/usr/bin/python3

RESULT=
result() { RESULT=1; echo "RESULT $*"; }
ng() { echo "NG $2" >&2; result "NG reason=$1"; exit 1; }
trap '[ -n "$RESULT" ] || echo "RESULT NG reason=unexpected"' EXIT
pids() { for s in $WATCHED; do printf '%s=%s ' "$s" "$(systemctl show -p MainPID --value "$s" 2>/dev/null || echo none)"; done; }

pubkey_file=; bind=; container=; port=; uninstall=0
while [ $# -gt 0 ]; do
  case "$1" in
    --pubkey) pubkey_file="${2:-}"; shift 2 ;;
    --bind) bind="${2:-}"; shift 2 ;;
    --container) container="${2:-}"; shift 2 ;;
    --port) port="${2:-}"; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    *) ng usage "知らない引数" ;;
  esac
done
[ "$(id -u)" = 0 ] || ng not_root "root で実行してください"
BEFORE="$(pids)"

if [ "$uninstall" = 1 ]; then
  if [ -n "$(systemctl list-units --no-legend --plain 'e-nexus-fix-job-*' 2>/dev/null)" ]; then ng job_running "直しの仕事が動いています（終わってから）"; fi
  rm -f "$R$SUDOERS" || ng remove_failed "sudoers を消せない"
  [ ! -x "$R$LIBEXEC/fix" ] || "$R$LIBEXEC/fix" _recover >/dev/null 2>&1 || true  # 記録を消す前に、止めたままの物があれば起こす
  systemctl disable "$RECOVER" >/dev/null 2>&1 || true
  rm -f "$R$UNITS/$RECOVER"
  systemctl daemon-reload || true
  if id "$USER_NAME" >/dev/null 2>&1; then userdel "$USER_NAME" || ng userdel_failed "user を消せない（接続が残っていないか）"; fi
  rm -rf "$R$HOME_DIR" "$R$LIBEXEC" "$R$STATE_DIR"
  rm -f "$R$CONF"
  [ "$BEFORE" = "$(pids)" ] || ng pids_changed "既存の service の PID が変わりました"
  echo "OK 外しました（控え $MAINT/e-nexus-fix は残しています）"
  result "OK action=uninstalled"
  exit 0
fi

# ── 変える前の確かめ ──
for c in sudo visudo sshd systemctl systemd-run docker useradd usermod ssh-keygen curl; do command -v "$c" >/dev/null 2>&1 || ng "missing_$(printf '%s' "$c" | tr - _)" "$c がありません"; done
[ -x "$R$PYTHON" ] || [ -x "$PYTHON" ] || ng missing_python3 "python3 がありません"
for f in gate fix; do [ -f "$HERE/$f" ] || ng missing_file "$f が同じ folder にありません"; done
[ -f "$pubkey_file" ] || ng no_pubkey "--pubkey の file がありません"
[ "$(grep -c . "$pubkey_file")" = 1 ] || ng bad_pubkey "公開鍵は 1 行だけ"
read -r ktype kdata _ < "$pubkey_file" || true
[ "${ktype:-}" = ssh-ed25519 ] && [[ "${kdata:-}" =~ ^AAAA[A-Za-z0-9+/]{60,80}=?=?$ ]] || ng bad_pubkey "ssh-ed25519 の公開鍵ではありません"
ssh-keygen -l -f "$pubkey_file" >/dev/null 2>&1 || ng bad_pubkey "公開鍵を読めません"

# この user で ssh を断る設定がないか（sshd の設定は変えない）
EFF="$(sshd -T -C "user=$USER_NAME,host=localhost,addr=127.0.0.1" 2>/dev/null)" || EFF="$(sshd -T 2>/dev/null)" || ng sshd_unreadable "sshd -T が読めません"
[ -n "$EFF" ] || ng sshd_unreadable "sshd -T が空です"
values() { awk -v k="$1" '$1 == k { $1 = ""; print }' <<<"$EFF" | tr '\n' ' '; }
listed() { # $1=名前 $2…=pattern。user@host の形は user の部分だけ見る
  local name="$1" p; shift
  for p in "$@"; do [[ "$name" == ${p%%@*} ]] && return 0; done
  return 1
}
set -f
refuse() { ng "sshd_refuses_$1" "sshd の設定でこの user の接続が断られます（$2）。sshd の設定は変えていません・何も変えていません"; }
[ "$(values pubkeyauthentication | tr -d ' ')" = yes ] || refuse pubkey "PubkeyAuthentication が yes でない"
v="$(values allowusers)"; [ -z "${v// /}" ] || listed "$USER_NAME" $v || refuse allowusers "AllowUsers に ${USER_NAME} が無い"
v="$(values allowgroups)"; [ -z "${v// /}" ] || listed "$USER_NAME" $v || refuse allowgroups "AllowGroups に ${USER_NAME} が無い"
v="$(values denyusers)"; [ -z "${v// /}" ] || ! listed "$USER_NAME" $v || refuse denyusers "DenyUsers に当たる"
v="$(values denygroups)"; [ -z "${v// /}" ] || ! listed "$USER_NAME" $v || refuse denygroups "DenyGroups に当たる"
ok=0; for p in $(values authorizedkeysfile); do case "$p" in .ssh/authorized_keys|%h/.ssh/authorized_keys) ok=1 ;; esac; done
[ "$ok" = 1 ] || refuse authorizedkeys "AuthorizedKeysFile が .ssh/authorized_keys を読まない"
[ "$(values forcecommand | tr -d ' ')" = none ] || [ -z "$(values forcecommand | tr -d ' ')" ] || refuse forcecommand "ForceCommand がある"
set +f
case "$EFF" in *$'\n'"authenticationmethods any"*|"authenticationmethods any"*) ;; *authenticationmethods*) echo "WARN AuthenticationMethods が any でない（鍵だけで入れるかは Mac から確かめる）" ;; esac

# ── 設定の値 ──
old() { [ -f "$R$CONF" ] && "$PYTHON" -I -c 'import json,sys;v=json.load(open(sys.argv[1])).get(sys.argv[2]);print("" if v is None else v)' "$R$CONF" "$1" 2>/dev/null; }
container="${container:-$(old container)}"; container="${container:-n8n-compose-n8n-1}"
port="${port:-$(old port)}"; port="${port:-5678}"
[[ "$container" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || ng bad_container "--container の形"
[[ "$port" =~ ^[0-9]{1,5}$ ]] || ng bad_port "--port の形"
bind="${bind:-$(old bind)}"
if [ -z "$bind" ]; then
  bind="$(docker inspect -f '{{range $p,$b := .HostConfig.PortBindings}}{{range $b}}{{.HostIp}} {{end}}{{end}}' "$container" 2>/dev/null | awk '{print $1}')"
fi
"$PYTHON" -I -c 'import ipaddress,sys;a=ipaddress.IPv4Address(sys.argv[1]);sys.exit(1 if a.is_unspecified else 0)' "$bind" 2>/dev/null || ng no_bind "n8n が待つ IPv4 が分かりません（--bind で指定）"

# ── 入れる ──
if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir "$HOME_DIR" --shell /bin/sh "$USER_NAME" || ng useradd_failed "user を作れない"
fi
usermod --home "$HOME_DIR" --shell /bin/sh -p '*' "$USER_NAME" || ng usermod_failed "user を直せない"
install -d -m 0755 -o root -g root "$R$HOME_DIR" "$R$HOME_DIR/.ssh" "$R$LIBEXEC" || ng install_failed "folder"
install -d -m 0755 "$R/etc/e-nexus" || ng install_failed "/etc/e-nexus"
install -d -m 0700 -o root -g root "$R$STATE_DIR" "$R$MAINT" || ng install_failed "state"
install -m 0755 -o root -g root "$HERE/gate" "$R$LIBEXEC/gate" || ng install_failed gate
install -m 0755 -o root -g root "$HERE/fix" "$R$LIBEXEC/fix" || ng install_failed fix

tmp="$R$CONF.tmp"
( umask 077; "$PYTHON" -I -c 'import json,sys;f,c,b,p,w=sys.argv[1:];json.dump({"container":c,"bind":b,"port":int(p),"watched":w.split()},open(f,"w"),indent=2)' "$tmp" "$container" "$bind" "$port" "$WATCHED" ) || ng install_failed config
chmod 0600 "$tmp" && mv "$tmp" "$R$CONF" || ng install_failed config

# sudoers：確かめてから置く（"." を含む名前は sudo が読まない＝途中の file は効かない）
tmp="$R$SUDOERS.tmp"
( umask 077; printf 'Defaults:%s env_reset\n%s ALL=(root) NOPASSWD: %s/fix\n' "$USER_NAME" "$USER_NAME" "$LIBEXEC" > "$tmp" ) || ng install_failed sudoers
chmod 0440 "$tmp"
visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; ng sudoers_invalid "sudoers の確かめに通らない"; }
mv "$tmp" "$R$SUDOERS" || ng install_failed sudoers

tmp="$R$HOME_DIR/.ssh/authorized_keys.tmp"
printf 'restrict,command="%s/gate" ssh-ed25519 %s e-nexus-fixer\n' "$LIBEXEC" "$kdata" > "$tmp" || ng install_failed authorized_keys
chown root:root "$tmp" && chmod 0644 "$tmp" && mv "$tmp" "$R$HOME_DIR/.ssh/authorized_keys" || ng install_failed authorized_keys

# 起動の時の片付け（再起動では一時の unit の ExecStopPost が動かない・docker stop した箱は自分では起きない）
install -d -m 0755 "$R$UNITS" || ng install_failed units
tmp="$R$UNITS/$RECOVER.tmp"
cat > "$tmp" <<UNIT || ng install_failed recover_unit
[Unit]
Description=E-NEXUS fix: restart n8n only if a cut-off fix job left it stopped
After=docker.service tailscaled.service
Wants=docker.service

[Service]
Type=oneshot
ExecStartPre=-/usr/local/sbin/wait-tailscale-ip
ExecStart=$PYTHON -I $LIBEXEC/fix _recover
TimeoutStartSec=600

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$tmp" && mv "$tmp" "$R$UNITS/$RECOVER" || ng install_failed recover_unit
systemctl daemon-reload || ng install_failed daemon_reload
systemctl enable "$RECOVER" >/dev/null 2>&1 || ng install_failed recover_enable

# ── 確かめ：その user で gate を通して status（変えない） ──
gate_ok=skipped; verdict=unknown
if command -v runuser >/dev/null 2>&1; then
  out="$(runuser -u "$USER_NAME" -- env SSH_ORIGINAL_COMMAND=status "$R$LIBEXEC/gate" 2>/dev/null)"
  case "$out" in '{"ok":true'*) gate_ok=ok ;; *) ng gate_failed "gate を通した status が返りません" ;; esac
  verdict="$(printf '%s' "$out" | "$PYTHON" -I -c 'import json,sys,re;v=json.load(sys.stdin).get("verdict","");print(v if re.match(r"[a-z]+\Z",v) else "unknown")' 2>/dev/null || echo unknown)"
fi
[ "$BEFORE" = "$(pids)" ] || ng pids_changed "既存の service の PID が変わりました"
if [ -r "$R/etc/ssh/ssh_host_ed25519_key.pub" ]; then awk '{print "HOSTKEY " $1 " " $2}' "$R/etc/ssh/ssh_host_ed25519_key.pub"; fi
echo "OK 入れました。既存の service は変わっていません"
result "OK action=installed user=$USER_NAME gate=$gate_ok verdict=$verdict"
