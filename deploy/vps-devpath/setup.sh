#!/bin/bash
# 開発用の道の VPS 側（2026-12-21・docs/devpath.md）。**実行は Human**（Mac mini の Terminal）。Human の今までの VPS への ssh を使う
# （deploy/vps-task-intake/apply-from-laptop.sh と同じ：--ssh <user@host>・--identity <鍵>・macOS は 1 本の接続にまとめる）。
#
#   bash deploy/vps-devpath/setup.sh --ssh <user@host> [--identity <鍵の file>]            VPS を読んで、変える内容を見せ、y で反映
#   bash deploy/vps-devpath/setup.sh --ssh <user@host> [--identity <鍵>] --remove          devpath の鍵を全部外す（user は残す）
#
# VPS ですること（sudo が要るのは Human の password。root で入るなら無し）：
#   1. OpenSSH が 7.8 以上か（permitlisten が要る）・有効な sshd の設定が道に合うか（forwarding が許される・GatewayPorts が all でない・
#      AllowUsers／AllowGroups が devpath を締め出さない）を **読むだけで**確かめる。合わなければここで止まり、直し方を見せる（sshd_config は自動では変えない）
#   2. shell の無い user「devpath」を作る（無ければ。password 無し・shell は nologin・home は /home/devpath）
#   3. ~/.ssh/authorized_keys を、この Mac の鍵から作り直す（この file は setup.sh だけが持つ）：
#        Mac の tunnel 鍵 ＝ restrict,port-forwarding,permitlisten="127.0.0.1:22022",permitopen="127.0.0.1:1",command="/bin/false"
#        登録済みの各ノート PC の鍵 ＝ restrict,port-forwarding,permitopen="127.0.0.1:22022",permitlisten="127.0.0.1:1",command="/bin/false"
#      （shell・pty・agent・X11 は無し。tunnel 鍵は VPS の loopback の 22022 を待ち受けるだけ、ノート PC の鍵はそこへ繋ぐだけ）
#   4. VPS の host 鍵（ed25519）の指紋を出し、Mac の ~/.enexus/devpath/known_hosts へ入れる（connect-devpath.sh --pin-host-key）
# 変えないもの：sshd_config・firewall・既存の user・既存の service・port の開放（22022 は VPS の loopback だけ。外から見えない）。
set -euo pipefail
cd "$(dirname "$0")/../.."
PORT=22022
DIR="${HOME}/.enexus/devpath"

target=; identity=; remove=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ssh) target="${2:-}"; shift 2 ;;
    --identity) identity="${2:-}"; shift 2 ;;
    --remove) remove=1; shift ;;
    *) echo "知らない引数：$1" >&2; exit 2 ;;
  esac
done
[[ "${target}" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.:-]*$ ]] || { echo "--ssh <user@host> が要ります" >&2; exit 2; }
[ -z "${identity}" ] || [ -f "${identity}" ] || { echo "--identity の file が無い" >&2; exit 2; }
[ "$(uname -s)" = Darwin ] || { echo "Mac mini の Terminal で実行してください" >&2; exit 2; }
[ -t 0 ] || { echo "Terminal で直接実行してください（y の確認・sudo の password があります）" >&2; exit 2; }
vps_host="${target#*@}"
# tunnel が使う host（connect-devpath.sh --apply の vps.conf）と --ssh の host が違えば、known_hosts は tunnel の host で書く必要がある → 食い違いは止める
conf_host="$(/usr/bin/sed -n 's/^VPS_HOST=//p' "${DIR}/vps.conf" 2>/dev/null | head -1 || true)"
if [ -n "${conf_host}" ] && [ "${conf_host}" != "${vps_host}" ]; then
  echo "NG tunnel の接続先（${conf_host}・connect-devpath.sh --apply の --vps-host）と --ssh の host（${vps_host}）が違います。同じ VPS なら --vps-host を合わせて --apply をやり直してください" >&2; exit 1
fi

# --- Mac 側の材料（公開鍵だけ。秘密鍵は読まない・VPS へ送らない）
[ -f "${DIR}/tunnel_ed25519.pub" ] || { echo "NG 先に bash deploy/macos/connect-devpath.sh --apply --vps-host ${vps_host} を実行してください" >&2; exit 1; }
KEYRE='^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48}$'
tunnel_key="$(/usr/bin/awk '{print $1" "$2}' "${DIR}/tunnel_ed25519.pub")"
[[ "${tunnel_key}" =~ ${KEYRE} ]] || { echo "NG tunnel 鍵の形が違う" >&2; exit 1; }
lap_keys=()
if [ "${remove}" = 0 ] && [ -f "${DIR}/authorized_keys" ]; then
  while IFS= read -r line; do
    name="$(printf '%s' "${line}" | /usr/bin/sed -n 's/^restrict,command="[^"]* --pc \([a-z0-9-]*\)" ssh-ed25519 .*/\1/p')"
    key="$(printf '%s' "${line}" | /usr/bin/sed -n 's/^restrict,command="[^"]*" \(ssh-ed25519 [A-Za-z0-9+\/]*\)$/\1/p')"
    [ -n "${name}" ] && [[ "${key}" =~ ${KEYRE} ]] || continue
    lap_keys+=("${name} ${key}")
  done <"${DIR}/authorized_keys"
fi
auth_file="$(/usr/bin/mktemp)"; CM_DIR="$(/usr/bin/mktemp -d /tmp/edl-dp.XXXXXX)"
trap '/usr/bin/ssh -o ControlPath="${CM_DIR}/cm" -O exit "${target}" >/dev/null 2>&1 || true; /bin/rm -rf "${CM_DIR}" "${auth_file}"' EXIT
if [ "${remove}" = 0 ]; then
  printf '# 開発用の道（deploy/vps-devpath/setup.sh が作る。手で直さない）\n' >"${auth_file}"
  printf 'restrict,port-forwarding,permitlisten="127.0.0.1:%s",permitopen="127.0.0.1:1",command="/bin/false" %s mac-tunnel\n' "${PORT}" "${tunnel_key}" >>"${auth_file}"
  for ((i = 0; i < ${#lap_keys[@]}; i++)); do
    nm="${lap_keys[$i]%% *}"; ky="${lap_keys[$i]#* }"
    printf 'restrict,port-forwarding,permitopen="127.0.0.1:%s",permitlisten="127.0.0.1:1",command="/bin/false" %s laptop-%s\n' "${PORT}" "${ky}" "${nm}" >>"${auth_file}"
  done
else
  printf '# 開発用の道は外してあります（setup.sh --remove）\n' >"${auth_file}"
fi

SSH=(/usr/bin/ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ControlMaster=auto -o ControlPath="${CM_DIR}/cm" -o ControlPersist=300)
[ -z "${identity}" ] || SSH+=(-i "${identity}" -o IdentitiesOnly=yes)

# --- VPS で動かす script（root か sudo）。引数 1 つ：check｜apply｜remove。authorized_keys の新しい中身は標準入力
read -r -d '' REMOTE <<'REMOTE_EOF' || true
set -u
MODE="$1"; PORT="$2"
NEW="$(printf '%s' "$3" | base64 -d)"
USERNAME=devpath
say() { printf '%s\n' "$*"; }
fail() { say "NG $*"; exit 1; }
ver="$(ssh -V 2>&1 | sed -n 's/^OpenSSH_\([0-9]*\)\.\([0-9]*\).*/\1 \2/p')"
set -- $ver
maj="${1:-0}"; min="${2:-0}"
say "VPS の OpenSSH：${maj}.${min}"
if [ "$maj" -lt 7 ] || { [ "$maj" -eq 7 ] && [ "$min" -lt 8 ]; }; then fail "OpenSSH が 7.8 未満（permitlisten が使えない）。ここで止めます（VPS は変えていません）"; fi
SSHD=$(command -v sshd || echo /usr/sbin/sshd)
cfg="$($SSHD -T -C user=$USERNAME,host=localhost,addr=127.0.0.1 2>/dev/null)" || fail "sshd -T が読めない（VPS は変えていません）"
get() { printf '%s\n' "$cfg" | sed -n "s/^$1 //p" | head -1; }
atf="$(get allowtcpforwarding)"; gwp="$(get gatewayports)"; pka="$(get pubkeyauthentication)"; au="$(get allowusers)"; ag="$(get allowgroups)"; du="$(get denyusers)"; akf="$(get authorizedkeysfile)"; akc="$(get authorizedkeyscommand)"
say "有効な sshd の設定：allowtcpforwarding=${atf} gatewayports=${gwp} pubkeyauthentication=${pka} authorizedkeysfile=${akf}"
bad=0
[ "$pka" = yes ] || { say "要対応：PubkeyAuthentication が yes でない"; bad=1; }
case "$atf" in yes|all) ;; *) say "要対応：AllowTcpForwarding が ${atf}（yes か all が要る。-R と -J の両方を使うため）"; bad=1 ;; esac
case "$gwp" in no) ;; *) say "要対応：GatewayPorts が ${gwp}（no が要る。yes・clientspecified だと -R の待ち受けが外へ開きうる）"; bad=1 ;; esac
if [ -n "$au" ]; then case " $au " in *" $USERNAME "*) ;; *) say "要対応：AllowUsers に devpath が無い（今：${au}）"; bad=1 ;; esac; fi
if [ -n "$ag" ]; then say "要対応：AllowGroups が設定されている（${ag}）。devpath をそのグループへ入れる決定が要る"; bad=1; fi
case " $du " in *" $USERNAME "*) say "要対応：DenyUsers に devpath がある"; bad=1 ;; esac
[ "$akf" = ".ssh/authorized_keys .ssh/authorized_keys2" ] || [ "$akf" = ".ssh/authorized_keys" ] || { say "要対応：AuthorizedKeysFile が標準でない（${akf}）"; bad=1; }
[ -z "$akc" ] || [ "$akc" = none ] || say "WARN AuthorizedKeysCommand がある（${akc}）。devpath には影響しない見込みだが確かめる"
if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -q "127.0.0.1:${PORT} "; then say "WARN VPS の 127.0.0.1:${PORT} は今すでに誰かが待ち受けている（tunnel が繋がっている間なら正常。そうでなければ別の service と衝突＝ port を替える決定が要る）"; fi
  if ss -ltn 2>/dev/null | grep -E "(0.0.0.0|\*|\[::\]):${PORT} " >/dev/null; then say "NG VPS の外向きに ${PORT} を待ち受けている物がある"; bad=1; fi
fi
say "devpath の user：$(id -u $USERNAME >/dev/null 2>&1 && echo "あり（$(getent passwd $USERNAME | cut -d: -f7)）" || echo 無し→作る)"
HOME_DIR="$(getent passwd $USERNAME | cut -d: -f6)"; HOME_DIR="${HOME_DIR:-/home/$USERNAME}"
OLD="$(cat "$HOME_DIR/.ssh/authorized_keys" 2>/dev/null || true)"
if [ "$OLD" = "$NEW" ]; then say "authorized_keys：変更なし"; else say "authorized_keys の差（- 今 / + 新）："; diff <(printf '%s\n' "$OLD") <(printf '%s\n' "$NEW") | sed -n 's/^\([<>]\) \(.*\)$/\1 \2/p' | sed 's/^</  -/; s/^>/  +/' | cut -c1-200; fi
hk=/etc/ssh/ssh_host_ed25519_key.pub
[ -f "$hk" ] || { say "NG VPS に ed25519 の host 鍵が無い（${hk}）"; bad=1; }
[ "$bad" = 0 ] || fail "上の要対応を直す決定が要ります（sshd_config は自動では変えません。VPS は変えていません）"
if [ "$MODE" = check ]; then
  say "HOSTKEY $(awk '{print $1" "$2}' $hk)"
  say "FINGERPRINT $(ssh-keygen -lf $hk | awk '{print $2}')"
  say "CHECK_OK"; exit 0
fi
# --- ここから書く（apply／remove）
if [ "$MODE" = remove ]; then
  [ -d "$HOME_DIR/.ssh" ] && printf '%s\n' "$NEW" >"$HOME_DIR/.ssh/authorized_keys"
  say "RESULT OK devpath の鍵を外しました（user は残してあります）"; exit 0
fi
if ! id -u $USERNAME >/dev/null 2>&1; then
  NOLOGIN=$(command -v nologin || echo /usr/sbin/nologin)
  useradd -m -s "$NOLOGIN" -c "e-nexus devpath (forward only)" $USERNAME || fail "useradd に失敗"
  usermod -p '*' $USERNAME || fail "usermod に失敗"
  HOME_DIR="$(getent passwd $USERNAME | cut -d: -f6)"
fi
install -d -m 700 -o $USERNAME -g "$(id -gn $USERNAME)" "$HOME_DIR/.ssh"
chmod go-w "$HOME_DIR"
t="$(mktemp)"; printf '%s\n' "$NEW" >"$t"
install -m 600 -o $USERNAME -g "$(id -gn $USERNAME)" "$t" "$HOME_DIR/.ssh/authorized_keys"; rm -f "$t"
say "HOSTKEY $(awk '{print $1" "$2}' $hk)"
say "FINGERPRINT $(ssh-keygen -lf $hk | awk '{print $2}')"
say "RESULT OK"
REMOTE_EOF

# script を VPS の home へ置き（書くのはこの 1 file だけ）、root か sudo で動かす。authorized_keys の新しい中身は base64 の引数で渡す
printf '%s\n' "${REMOTE}" | "${SSH[@]}" "${target}" 'mkdir -p "$HOME/devpath-setup-src" && cat > "$HOME/devpath-setup-src/remote.sh"'
auth_b64="$(/usr/bin/base64 <"${auth_file}" | /usr/bin/tr -d '\n')"
run_remote() { # $1=mode（check｜apply｜remove）
  local q; q="$(printf '%q ' "$1" "${PORT}" "${auth_b64}")"
  "${SSH[@]}" -t "${target}" "if [ \"\$(id -u)\" = 0 ]; then bash \"\$HOME/devpath-setup-src/remote.sh\" ${q}; else sudo bash \"\$HOME/devpath-setup-src/remote.sh\" ${q}; fi" | /usr/bin/tr -d '\r'
}

if [ "${remove}" = 1 ]; then mode_apply=remove; else mode_apply=apply; fi
echo "=== 1/3 VPS を読む（VPS の home に確認用の script を 1 つ置くだけ。設定は変えません）。sudo の password を聞かれたら VPS の password"
echo "    ※ sudo が端末を要求する VPS の場合は root で入る（--ssh root@…）。"
out="$(run_remote check)" || { printf '%s\n' "${out}"; echo "NG VPS の確認で止まりました。上の NG・要対応の行を Claude Code に伝えてください（VPS は変えていません）" >&2; exit 1; }
printf '%s\n' "${out}" | /usr/bin/grep -v -E '^(HOSTKEY|FINGERPRINT|CHECK_OK)'
hostkey="$(printf '%s\n' "${out}" | /usr/bin/sed -n 's/^HOSTKEY //p' | head -1)"
fp="$(printf '%s\n' "${out}" | /usr/bin/sed -n 's/^FINGERPRINT //p' | head -1)"
[[ "${hostkey}" =~ ${KEYRE} ]] || { echo "NG VPS の host 鍵が読めない" >&2; exit 1; }
echo
if [ "${remove}" = 0 ]; then
  echo "=== 2/3 入れる内容：user devpath の authorized_keys ＝ Mac の tunnel 鍵 1 つ ＋ ノート PC ${#lap_keys[@]} 台"
  /usr/bin/sed 's/\(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\)[A-Za-z0-9+\/]*/\1…/' "${auth_file}" | /usr/bin/sed 's/^/    /'
  echo "    VPS の host 鍵の指紋（Mac の known_hosts へ入れる）：${fp}"
  echo "    （この指紋は今の ssh 接続の向こうの VPS から読みました。Human が普段 VPS で見る指紋と同じことを、可能なら見比べてください）"
else
  echo "=== 2/3 外す内容：devpath の authorized_keys を空にする（user は残す）"
fi
printf '反映しますか？ [y/N] '; read -r ans || ans=
[ "${ans}" = y ] || [ "${ans}" = Y ] || { echo "止めました（VPS は変えていません）"; exit 0; }
echo "=== 3/3 反映"
out2="$(run_remote "${mode_apply}")" || { printf '%s\n' "${out2}"; echo "NG 反映に失敗しました（上の行を Claude Code に伝えてください）" >&2; exit 1; }
printf '%s\n' "${out2}" | /usr/bin/grep -v -E '^(HOSTKEY|FINGERPRINT)'
if [ "${remove}" = 0 ]; then
  hostkey2="$(printf '%s\n' "${out2}" | /usr/bin/sed -n 's/^HOSTKEY //p' | head -1)"
  [ "${hostkey2}" = "${hostkey}" ] || { echo "NG 1 回目と 2 回目で VPS の host 鍵が違う。known_hosts は書きません" >&2; exit 1; }
  bash deploy/macos/connect-devpath.sh --pin-host-key "${hostkey}" --vps-host "${vps_host}" --yes
  echo "次：bash deploy/macos/connect-devpath.sh --start"
fi
