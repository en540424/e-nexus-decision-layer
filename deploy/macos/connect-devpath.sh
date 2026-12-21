#!/bin/bash
# 開発用の道（ノート PC → VPS → Mac mini）の Mac 側をつなぐ（2026-12-21・docs/devpath.md）。**実行は Human**（Mac mini の Terminal）。
# 既定は「何が変わるかを見せるだけ」。実際に書く時は --apply（見せた後に y を聞く）。sudo は使わない。macOS の「リモートログイン」・システムの sshd は触らない。
#
#   bash deploy/macos/connect-devpath.sh                          何が変わるか（読むだけ）
#   bash deploy/macos/connect-devpath.sh --apply --vps-host <VPS の host>   鍵・設定・LaunchAgent の plist を作る（LaunchAgent はまだ動かさない）
#   bash deploy/macos/connect-devpath.sh --enroll <pc の名前> '<ssh-ed25519 …>'   ノート PC の公開鍵を登録（名前は [a-z0-9-]{1,30}・ed25519 だけ）
#   bash deploy/macos/connect-devpath.sh --unenroll <pc の名前>   登録を外す
#   bash deploy/macos/connect-devpath.sh --pin-host-key '<ssh-ed25519 …>'      VPS の host 鍵を known_hosts へ（deploy/vps-devpath/setup.sh が呼ぶ）
#   bash deploy/macos/connect-devpath.sh --start | --stop         LaunchAgent を動かす・止める（launchctl）
#   bash deploy/macos/connect-devpath.sh --status                 読むだけ：鍵・設定・LaunchAgent・待ち受け・登録済みの PC
#   bash deploy/macos/connect-devpath.sh --remove                 LaunchAgent を止めて消し、~/.enexus/devpath を消す（登録した鍵ごと）
# --yes：y の確認を省く（試験用）。置き場は $HOME の下だけ＝HOME を替えれば別の場所で試せる。
#
# 作る物：~/.enexus/devpath/（0700）… host 鍵・tunnel 鍵（専用・この道だけ）・sshd_config・authorized_keys・known_hosts・vps.conf
#         ~/Library/LaunchAgents/com.e-nexus.devpath-sshd.plist（専用 sshd：127.0.0.1:22022・Mac の sshd とは別）
#         ~/Library/LaunchAgents/com.e-nexus.devpath-tunnel.plist（VPS へ出る ssh -R：VPS の loopback だけ）
# 専用 sshd の sshd_config に ForceCommand は書かない（書くと authorized_keys の command=（PC ごとの --pc）が無視される）。
# 代わりに authorized_keys の全行が restrict,command="…devpath-receive.mjs --pc <名前>" で始まる（--enroll が必ずそう書く）。
set -euo pipefail

cd "$(dirname "$0")/../.."
REPO="$PWD"
DIR="${HOME}/.enexus/devpath"
PORT=22022
LA_DIR="${HOME}/Library/LaunchAgents"
LOGDIR="${HOME}/e-nexus-runtime/mac-runtime-state/devpath"
L_SSHD="com.e-nexus.devpath-sshd"
L_TUN="com.e-nexus.devpath-tunnel"
ME="$(id -un)"
NODE="$(command -v node || true)"; [ -n "${NODE}" ] || NODE=/opt/homebrew/bin/node
LCTL="${DEVPATH_LAUNCHCTL:-/bin/launchctl}"   # 試験は /usr/bin/true を渡す（本物の LaunchAgent に触らない）
SUP="${REPO}/deploy/macos/devpath-supervise.sh"
RECV="${REPO}/scripts/devpath-receive.mjs"

mode=plan; vps_host=; yes=0; pcname=; keyline=
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) mode=apply; shift ;;
    --remove) mode=remove; shift ;;
    --status) mode=status; shift ;;
    --start) mode=start; shift ;;
    --stop) mode=stop; shift ;;
    --vps-host) vps_host="${2:-}"; shift 2 ;;
    --enroll) mode=enroll; pcname="${2:-}"; keyline="${3:-}"; shift 3 || { echo "--enroll <名前> '<鍵>'" >&2; exit 2; } ;;
    --unenroll) mode=unenroll; pcname="${2:-}"; shift 2 || exit 2 ;;
    --pin-host-key) mode=pin; keyline="${2:-}"; shift 2 || exit 2 ;;
    --yes) yes=1; shift ;;
    *) echo "知らない引数：$1" >&2; exit 2 ;;
  esac
done

die() { echo "NG $*" >&2; exit 1; }
confirm() {
  [ "${yes}" = 1 ] && return 0
  [ -t 0 ] || die "Terminal で直接実行してください（y の確認があります）"
  printf '%s [y/N] ' "$1"; local a=; read -r a || a=
  [ "${a}" = y ] || [ "${a}" = Y ] || { echo "止めました（何も変えていません）"; exit 0; }
}
# 安全な文字だけ（plist・command="…" に入れる path）
safe_path() { case "$1" in *[!A-Za-z0-9_./-]*) die "path に使えない文字がある：$1" ;; esac; }
safe_path "${REPO}"; safe_path "${NODE}"; safe_path "${HOME}"
[[ "${PORT}" =~ ^[0-9]+$ ]]
[ "$(uname -s)" = Darwin ] || die "Mac mini で実行してください"

DRY=1
# 内容（標準入力）を file へ。DRY の時は差分だけ見せる。mode は 3 桁
emit() {
  local f="$1" m="$2" tmp; tmp="$(/usr/bin/mktemp)"; cat >"${tmp}"
  if [ -f "${f}" ] && /usr/bin/cmp -s "${tmp}" "${f}"; then echo "  同じ　　${f}"; /bin/rm -f "${tmp}"; return 0; fi
  if [ "${DRY}" = 1 ]; then
    if [ -f "${f}" ]; then echo "  変える　${f}"; /usr/bin/diff -u "${f}" "${tmp}" | /usr/bin/sed 's/^/      /' || true; else echo "  作る　　${f}"; /usr/bin/sed 's/^/      /' "${tmp}"; fi
    /bin/rm -f "${tmp}"; return 0
  fi
  /bin/chmod "${m}" "${tmp}"; /bin/mv "${tmp}" "${f}"; echo "  書いた　${f}"
}

gen_sshd_config() {
  cat <<CFG
# 開発用の道の専用 sshd（macOS のリモートログインとは別。Human が connect-devpath.sh --apply で作る。手で直さない）
ListenAddress 127.0.0.1
Port ${PORT}
HostKey ${DIR}/host_ed25519
PidFile ${DIR}/sshd.pid
AuthorizedKeysFile ${DIR}/authorized_keys
AuthorizedKeysCommand none
StrictModes yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PubkeyAcceptedAlgorithms ssh-ed25519
HostbasedAuthentication no
PermitRootLogin no
PermitEmptyPasswords no
UsePAM no
AllowUsers ${ME}
PermitTTY no
AllowTcpForwarding no
AllowStreamLocalForwarding no
GatewayPorts no
X11Forwarding no
AllowAgentForwarding no
PermitTunnel no
PermitUserEnvironment no
PermitUserRC no
MaxAuthTries 3
LoginGraceTime 20
MaxSessions 4
MaxStartups 5:50:10
ClientAliveInterval 60
ClientAliveCountMax 3
PrintMotd no
LogLevel VERBOSE
CFG
}

# plist：label と、ProgramArguments の並び（引数 2 つ目以降）
plist() {
  local label="$1"; shift
  cat <<HEAD
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${SUP}</string>
HEAD
  local a; for a in "$@"; do printf '    <string>%s</string>\n' "${a}"; done
  cat <<TAIL
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>ProcessType</key><string>Background</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${LOGDIR}/${label##*.}.out.log</string>
  <key>StandardErrorPath</key><string>${LOGDIR}/${label##*.}.err.log</string>
</dict>
</plist>
TAIL
}

read_vps_host() { [ -f "${DIR}/vps.conf" ] && /usr/bin/sed -n 's/^VPS_HOST=//p' "${DIR}/vps.conf" | head -1 || true; }

gen_tunnel_args() {
  local h="$1"
  printf '%s\n' /usr/bin/ssh -N -F /dev/null -i "${DIR}/tunnel_ed25519" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${DIR}/known_hosts" -o GlobalKnownHostsFile=/dev/null \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o ConnectTimeout=20 \
    -o ClearAllForwardings=no -R "127.0.0.1:${PORT}:127.0.0.1:${PORT}" "devpath@${h}"
}

authorized_names() { [ -f "${DIR}/authorized_keys" ] && /usr/bin/sed -n 's/^restrict,command="[^"]* --pc \([a-z0-9-]*\)" .*/\1/p' "${DIR}/authorized_keys" || true; }

do_files() { # DRY を見て 全部の file を作る・見せる
  local h; h="${vps_host:-$(read_vps_host)}"
  [ -n "${h}" ] || die "--vps-host <VPS の host> が要ります（初回）"
  [[ "${h}" =~ ^[A-Za-z0-9][A-Za-z0-9.-]{0,100}$ ]] || die "--vps-host の形"
  echo "[1] フォルダ・鍵"
  if [ ! -d "${DIR}" ]; then echo "  作る　　${DIR}（0700）"; fi
  for k in host_ed25519 tunnel_ed25519; do
    if [ -f "${DIR}/${k}" ]; then echo "  あり　　${DIR}/${k}（作り直さない）"; else echo "  作る　　${DIR}/${k}（ed25519・passphrase なし＝無人で動かすため。この道の専用・VPS では port-forward だけに制限）"; fi
  done
  echo "[2] 設定"
  printf 'VPS_HOST=%s\nPORT=%s\n' "${h}" "${PORT}" | emit "${DIR}/vps.conf" 600
  gen_sshd_config | emit "${DIR}/sshd_config" 600
  echo "[3] LaunchAgent の plist（まだ動かさない）"
  plist "${L_SSHD}" /usr/sbin/sshd -D -e -f "${DIR}/sshd_config" | emit "${LA_DIR}/${L_SSHD}.plist" 644
  # shellcheck disable=SC2046
  plist "${L_TUN}" $(gen_tunnel_args "${h}") | emit "${LA_DIR}/${L_TUN}.plist" 644
  [ -f "${DIR}/known_hosts" ] || echo "  注意　　known_hosts がまだ無い（deploy/vps-devpath/setup.sh が VPS の host 鍵を入れる。それまで --start は止まる）"
  [ -f "${DIR}/authorized_keys" ] || echo "  作る　　${DIR}/authorized_keys（空・--enroll で足す）"
  VPS_HOST_NOW="${h}"
}

case "${mode}" in
  plan)
    echo "=== 何が変わるか（読むだけ。書く時は --apply --vps-host <host>）"
    do_files ;;
  apply)
    echo "=== 変える内容"; DRY=1; do_files
    echo; echo "専用 sshd は 127.0.0.1:${PORT} だけ・パスワード無し・shell 無し・転送無し。macOS のリモートログイン・system の sshd・~/.ssh は変えません。"
    confirm "書きますか？"
    DRY=0
    /bin/mkdir -p "${DIR}" "${LOGDIR}" "${LA_DIR}"; /bin/chmod 700 "${DIR}" "${LOGDIR}"
    for k in host_ed25519 tunnel_ed25519; do
      [ -f "${DIR}/${k}" ] || /usr/bin/ssh-keygen -q -t ed25519 -N '' -C "devpath-${k%%_*}-${ME}" -f "${DIR}/${k}"
    done
    [ -f "${DIR}/authorized_keys" ] || { : >"${DIR}/authorized_keys"; /bin/chmod 600 "${DIR}/authorized_keys"; }
    do_files >/dev/null
    /usr/sbin/sshd -t -f "${DIR}/sshd_config" || die "sshd_config の検査に失敗（上の内容を Claude Code に伝える）"
    /usr/bin/plutil -lint "${LA_DIR}/${L_SSHD}.plist" "${LA_DIR}/${L_TUN}.plist" >/dev/null || die "plist の検査に失敗"
    echo "OK 作りました（LaunchAgent はまだ動いていません）。次：tunnel 鍵の公開鍵 ${DIR}/tunnel_ed25519.pub を deploy/vps-devpath/setup.sh が VPS へ入れます" ;;
  enroll)
    [[ "${pcname}" =~ ^[a-z0-9-]{1,30}$ ]] || die "名前は [a-z0-9-]{1,30}"
    # ed25519 の 1 行だけ（先頭は鍵の種類＝options を紛れ込ませない）。comment は英数と @._+- だけ
    [[ "${keyline}" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48}(\ [A-Za-z0-9@._+-]{1,60})?$ ]] || die "鍵は 'ssh-ed25519 AAAA… [comment]' の 1 行（ed25519 だけ・options 無し）"
    [ -f "${DIR}/authorized_keys" ] || die "先に --apply してください"
    blob="$(printf '%s' "${keyline}" | /usr/bin/awk '{print $2}')"
    /usr/bin/grep -q -F " ${blob}" "${DIR}/authorized_keys" && die "この鍵は登録済みです"
    authorized_names | /usr/bin/grep -qx "${pcname}" && die "名前 ${pcname} は登録済みです（替える時は先に --unenroll）"
    echo "登録する：名前 ${pcname}／鍵 ${blob:0:16}…／できること＝受け口（devpath-receive.mjs）の put・git-pull・ping だけ"
    confirm "登録しますか？"
    printf 'restrict,command="%s %s --pc %s" ssh-ed25519 %s\n' "${NODE}" "${RECV}" "${pcname}" "${blob}" >>"${DIR}/authorized_keys"
    echo "OK 登録しました：${pcname}（VPS 側へも入れる：bash deploy/vps-devpath/setup.sh を実行）" ;;
  unenroll)
    [[ "${pcname}" =~ ^[a-z0-9-]{1,30}$ ]] || die "名前は [a-z0-9-]{1,30}"
    [ -f "${DIR}/authorized_keys" ] || die "authorized_keys が無い"
    authorized_names | /usr/bin/grep -qx "${pcname}" || die "${pcname} は登録されていません"
    confirm "${pcname} の登録を外しますか？（VPS 側は setup.sh をもう一度）"
    # node・repo の場所が変わっていても外せるよう、authorized_names と同じ形（--pc <名前>" で終わる command）で消す
    /usr/bin/sed "/^restrict,command=\"[^\"]* --pc ${pcname}\" /d" "${DIR}/authorized_keys" >"${DIR}/authorized_keys.new"
    /bin/chmod 600 "${DIR}/authorized_keys.new"; /bin/mv "${DIR}/authorized_keys.new" "${DIR}/authorized_keys"
    ! authorized_names | /usr/bin/grep -qx "${pcname}" || die "${pcname} を外せませんでした（authorized_keys を確かめる）"
    echo "OK 外しました：${pcname}" ;;
  pin)
    [[ "${keyline}" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48}$ ]] || die "VPS の host 鍵は 'ssh-ed25519 AAAA…'（comment 無し）"
    h="${vps_host:-$(read_vps_host)}"; [ -n "${h}" ] || die "先に --apply --vps-host（または --vps-host <host> を付ける）"
    [ -d "${DIR}" ] || die "先に --apply してください"
    echo "known_hosts に入れる：${h} ${keyline:0:24}…（VPS で確かめた host 鍵。これだけを信用する）"
    fp="$(printf '%s\n' "${keyline}" | /usr/bin/ssh-keygen -lf - 2>/dev/null || true)"; echo "指紋：${fp}"
    confirm "入れますか？"
    printf '%s %s\n' "${h}" "${keyline}" >"${DIR}/known_hosts"; /bin/chmod 600 "${DIR}/known_hosts"
    echo "OK known_hosts を書きました" ;;
  start)
    for f in vps.conf known_hosts host_ed25519 tunnel_ed25519 sshd_config; do [ -f "${DIR}/${f}" ] || die "${DIR}/${f} が無い（--apply と setup.sh を先に）"; done
    [ -s "${DIR}/authorized_keys" ] || echo "WARN 登録済みの PC がまだ無い（--enroll）"
    confirm "LaunchAgent 2 つを動かしますか？（専用 sshd と VPS への tunnel）"
    for l in "${L_SSHD}" "${L_TUN}"; do
      "${LCTL}" bootout "gui/$(id -u)/${l}" 2>/dev/null || true
      "${LCTL}" bootstrap "gui/$(id -u)" "${LA_DIR}/${l}.plist"
    done
    echo "OK 動かしました。確かめ：bash deploy/macos/connect-devpath.sh --status" ;;
  stop)
    confirm "LaunchAgent 2 つを止めますか？"
    for l in "${L_TUN}" "${L_SSHD}"; do "${LCTL}" bootout "gui/$(id -u)/${l}" 2>/dev/null || true; done
    echo "OK 止めました" ;;
  remove)
    [ "${DIR}" = "${HOME}/.enexus/devpath" ] || die "path が違う"
    echo "消す：LaunchAgent 2 つ（止めてから plist）と ${DIR}（鍵・登録した PC の鍵を含む。ログは残す）"
    confirm "消しますか？"
    for l in "${L_TUN}" "${L_SSHD}"; do "${LCTL}" bootout "gui/$(id -u)/${l}" 2>/dev/null || true; /bin/rm -f "${LA_DIR}/${l}.plist"; done
    /bin/rm -rf "${DIR}"
    echo "OK 消しました（VPS 側の devpath は setup.sh --remove）" ;;
  status)
    echo "=== 開発用の道 Mac 側（読むだけ）"
    for f in host_ed25519 tunnel_ed25519 sshd_config authorized_keys known_hosts vps.conf; do
      if [ -f "${DIR}/${f}" ]; then echo "  あり　${f}"; else echo "  無し　${f}"; fi
    done
    [ -f "${DIR}/tunnel_ed25519.pub" ] && echo "  tunnel 鍵の指紋：$(/usr/bin/ssh-keygen -lf "${DIR}/tunnel_ed25519.pub" | /usr/bin/awk '{print $2}')"
    echo "  登録済みの PC：$(authorized_names | /usr/bin/tr '\n' ' ')"
    echo "  VPS：$(read_vps_host)"
    for l in "${L_SSHD}" "${L_TUN}"; do
      if "${LCTL}" print "gui/$(id -u)/${l}" >/dev/null 2>&1; then echo "  LaunchAgent ${l}：読み込み済み（$("${LCTL}" print "gui/$(id -u)/${l}" | /usr/bin/sed -n 's/^[[:space:]]*state = //p' | head -1)）"; else echo "  LaunchAgent ${l}：未読み込み"; fi
    done
    if /usr/sbin/lsof -nP -iTCP:${PORT} -sTCP:LISTEN 2>/dev/null | /usr/bin/grep -q 127.0.0.1; then echo "  127.0.0.1:${PORT} を待ち受け中"; else echo "  127.0.0.1:${PORT} は待ち受けていない"; fi ;;
esac
