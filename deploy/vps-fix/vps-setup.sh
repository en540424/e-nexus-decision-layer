#!/bin/bash
# 決まった直しの道の VPS 側を、1 本の接続で全部入れる（docs/repair.md・2026-12-23）。
# **root で実行**。Mac の deploy/macos/fixer/setup.sh（Human が始める）が、この folder ごと写して 1 回だけ起こす。AI は実行しない。
#   bash vps-setup.sh --pubkey-data <ssh-ed25519 の本体> --relay-hash <64hex> --source <bot> --intents <a,b> --businesses <a,b> --workflow <名前> ×1〜3
# すること：① 受け口を同梱の版へ・承認の署名の鍵（vps-apply.sh）② 決まった直しの鍵（install.sh）③ n8n の中継（vps-n8n-relay/install.sh）。
#   どれも自分で前後を比べ、失敗すれば自分の分を戻す。途中で失敗したら、そこで止める（先に終わった物はそのままで害が無い・もう一度流せる）。
# その後は、標準入力の 1 行ずつの頼みに答える（決まった語だけ）：
#   APIKEY <n8n の API キー>  中継に渡す        SCREEN on|off  n8n の画面を loopback の 18797 で見せる（接続の間だけ）
#   NEWBOT                    承認を止めて bot の鍵を作り直す（鍵は「BOTKEY」の行で 1 回だけ返す）
#   RESUME                    承認の一時停止を解く       END  片づけて終わる
# 出力：「STEP …」「DONE …」「READY …」と、下の道具の行。最後の 1 行は RESULT OK か RESULT NG reason=<code>
set -uo pipefail
export LC_ALL=C.UTF-8
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$HERE/../.." && pwd)"
R="${FIX_ROOT:-}"   # 試験だけ
PAUSE="$R/etc/e-nexus/task-intake.approvals-paused"
SCREEN_PORT=18797
WAIT_SEC=3600
WORK="$(mktemp -d)"
screen_pid=
tool_pid=
RESULT=

screen_off() { [ -z "$screen_pid" ] || { kill "$screen_pid" 2>/dev/null; wait "$screen_pid" 2>/dev/null; screen_pid=; }; }
finish() {
  screen_off
  [ -z "$tool_pid" ] || wait "$tool_pid" 2>/dev/null   # 道具の途中で folder を消さない
  rm -rf "$WORK"
  case "$SRC" in /root/e-nexus-repair.*) rm -rf "$SRC" ;; esac   # Mac が写した folder だけ消す
  [ -n "$RESULT" ] || echo "RESULT NG reason=unexpected"
}
trap finish EXIT
trap 'exit 1' INT TERM
trap '' HUP PIPE   # 接続が切れても、始めた道具は最後まで進める（途中で死ぬと版が混ざる）
ng() { echo "NG $2"; RESULT=1; echo "RESULT NG reason=$1"; exit 1; }

pubkey=; hash=; source_id=; intents=; businesses=; wf=()
while [ $# -gt 0 ]; do
  case "$1" in
    --pubkey-data) pubkey="${2:-}"; shift 2 || ng usage "引数の値が無い" ;;
    --relay-hash) hash="${2:-}"; shift 2 || ng usage "引数の値が無い" ;;
    --source) source_id="${2:-}"; shift 2 || ng usage "引数の値が無い" ;;
    --intents) intents="${2:-}"; shift 2 || ng usage "引数の値が無い" ;;
    --businesses) businesses="${2:-}"; shift 2 || ng usage "引数の値が無い" ;;
    --workflow) wf+=(--workflow "${2:-}"); shift 2 || ng usage "引数の値が無い" ;;
    *) ng usage "知らない引数" ;;
  esac
done
[ "$(id -u)" = 0 ] || ng not_root "root で入ってください"
[[ "$pubkey" =~ ^AAAA[A-Za-z0-9+/]{60,80}=?=?$ ]] || ng bad_pubkey "公開鍵の形"
[[ "$hash" =~ ^[0-9a-f]{64}$ ]] || ng bad_hash "中継の鍵の hash の形"
[ -n "$source_id" ] && [ -n "$intents" ] && [ -n "$businesses" ] && [ "${#wf[@]}" -ge 2 ] || ng usage "引数が足りない"

# $1=名前（code になる）・残り＝命令。出力をそのまま流し、最後の RESULT の行だけ「STEP」に直す（この file の RESULT は 1 回だけ）
step() {
  local name="$1" out="$WORK/$1.out" rc last; shift
  echo "STEP $name start"
  "$@" </dev/null >"$out" 2>&1 &   # 出力は file へ（接続が切れても道具に響かない）。画面へは tail で写す
  tool_pid=$!
  if tail --version >/dev/null 2>&1; then
    tail -n +1 -f -s 0.2 --pid="$tool_pid" "$out" 2>/dev/null | grep --line-buffered -v '^RESULT '
    wait "$tool_pid"; rc=$?
  else
    wait "$tool_pid"; rc=$?
    grep -v '^RESULT ' "$out"
  fi
  tool_pid=
  last="$(grep '^RESULT ' "$out" | tail -1)"
  if [ "$rc" != 0 ] || [ "${last#RESULT OK}" = "$last" ]; then echo "STEP $name NG ${last#RESULT }"; ng "${name}_failed" "$name が失敗しました（上の行）"; fi
  echo "STEP $name ${last#RESULT }"
}

step intake bash "$SRC/deploy/vps-task-intake/vps-apply.sh" --intake --approval-key --source "$source_id" --intents "$intents" --businesses "$businesses" --handoff-dir "$WORK/handoff"
grep -q '^APPROVAL_PUBLIC_KEY ' "$WORK/intake.out" || ng no_public_key "承認の署名の公開鍵が出ませんでした"
[ -z "$(ls -A "$WORK/handoff" 2>/dev/null)" ] || ng unexpected_key "Duet の鍵が VPS に無かったので登録し直しました。もう一度流して「今、作り直しますか？」に y"
printf 'ssh-ed25519 %s\n' "$pubkey" > "$WORK/fixer.pub"
step fix bash "$HERE/install.sh" --pubkey "$WORK/fixer.pub"
step relay bash "$SRC/deploy/vps-n8n-relay/install.sh" --key-sha256 "$hash" "${wf[@]}"

echo "READY paused=$([ -e "$PAUSE" ] && echo yes || echo no) api_key=$([ -f "$R/etc/e-nexus/n8n-relay-api-key" ] && echo present || echo missing)"

screen_on() {
  screen_off
  # n8n は Tailscale の IP で待つので、loopback から写す（この接続の -L の先。受けるのは 127.0.0.1 だけ・接続が切れたら終わる）
  /usr/bin/python3 -I - "$R/etc/e-nexus/fix.json" "$SCREEN_PORT" >/dev/null 2>&1 <<'PY' &
import asyncio, json, os, sys
c = json.load(open(sys.argv[1]))
parent = os.getppid()
async def pump(r, w):
    try:
        while (d := await r.read(65536)):
            w.write(d); await w.drain()
    except Exception: pass
    finally:
        try: w.close()
        except Exception: pass
async def handle(r, w):
    try: r2, w2 = await asyncio.open_connection(c["bind"], c["port"])
    except Exception: w.close(); return
    await asyncio.gather(pump(r, w2), pump(r2, w))
async def main():
    s = await asyncio.start_server(handle, "127.0.0.1", int(sys.argv[2]))
    async with s:
        while os.getppid() == parent: await asyncio.sleep(2)
asyncio.run(main())
PY
  screen_pid=$!
  sleep 1
  kill -0 "$screen_pid" 2>/dev/null
}

new_bot() {
  local h="$WORK/newbot" apply="$SRC/deploy/vps-task-intake/vps-apply.sh" key
  : > "$PAUSE" && chmod 0644 "$PAUSE" || return 1
  echo "承認を止めました（「常に確認」を入れ直すまで）"
  bash "$apply" --remove-source "$source_id" </dev/null >"$WORK/rm.out" 2>&1 && grep -q '^RESULT OK' "$WORK/rm.out" || { grep -E '^(NG|WARN)' "$WORK/rm.out"; return 1; }
  bash "$apply" --source "$source_id" --intents "$intents" --businesses "$businesses" --handoff-dir "$h" </dev/null >"$WORK/add.out" 2>&1 && grep -q '^RESULT OK' "$WORK/add.out" || { grep -E '^(NG|WARN)' "$WORK/add.out"; return 1; }
  key="$(cat "$h/bot-$source_id.key" 2>/dev/null)"
  rm -rf "$h"
  # 回数の指定は使わない（macOS の bash は 255 まで）
  [[ "$key" =~ ^[A-Za-z0-9._~+/=-]+$ ]] && [ "${#key}" -ge 20 ] && [ "${#key}" -le 256 ] || return 1
  printf 'BOTKEY %s\n' "$key"
}

while IFS= read -r -t "$WAIT_SEC" line; do
  case "$line" in
    "APIKEY "*)
      printf '%s\n' "${line#APIKEY }" | bash "$SRC/deploy/vps-n8n-relay/install.sh" --api-key-stdin >"$WORK/api.out" 2>&1
      grep -E '^(NG|WARN)' "$WORK/api.out"
      echo "DONE apikey $(grep '^RESULT ' "$WORK/api.out" | tail -1 | sed 's/^RESULT //')" ;;
    "SCREEN on") if screen_on; then echo "DONE screen OK"; else echo "DONE screen NG"; fi ;;
    "SCREEN off") screen_off; echo "DONE screen OK" ;;
    NEWBOT) if new_bot; then echo "DONE newbot OK"; else echo "DONE newbot NG"; fi ;;
    RESUME) if rm -f "$PAUSE"; then echo "DONE resume OK"; else echo "DONE resume NG"; fi ;;
    END) RESULT=1; echo "RESULT OK paused=$([ -e "$PAUSE" ] && echo yes || echo no)"; exit 0 ;;
    *) echo "DONE unknown NG" ;;
  esac
done
ng no_end "Mac との接続が途中で切れました（入れた物はそのまま。もう一度流せます）"
