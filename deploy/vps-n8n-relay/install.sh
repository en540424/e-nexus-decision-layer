#!/bin/bash
# n8n の中継を入れる（docs/repair.md §7・2026-12-23）。**root で実行**（親のスクリプトが呼ぶ・Human が始める）。AI は実行しない。
#   bash install.sh [--key-sha256 <中継の鍵の sha256 64 hex>] [--upstream http://<n8n>:<port>] [--workflow <名前> ×1〜3]
#   bash install.sh --api-key-stdin     n8n の API キーを標準入力の 1 行で受けて root 0600 で置く（他の引数と一緒でよい。引数・画面には出さない）
#   bash install.sh --uninstall
# 初めての時は --key-sha256・--workflow が要る。省いた物は前の設定のまま。--upstream は前の設定 → /etc/e-nexus/fix.json の bind・port の順で決める。
# 作る物：user e-nexus-relay・/opt/e-nexus-n8n-relay・/etc/e-nexus/n8n-relay.json・n8n-relay-api-key・unit e-nexus-n8n-relay（127.0.0.1:8798）
# 変えないもの：cloudflared・Access・WAF（公開の経路は Human が画面で足す）・n8n・Docker・既存の service（PID を前後で比べる）
# 出力の最後の 1 行は必ず  RESULT OK action=installed port=8798 api_key=present|missing n8n=ok|auth_failed|unreachable|not_checked workflows=<見つかった数>/<設定の数>
#   / RESULT OK action=uninstalled / RESULT NG reason=<code>
set -uo pipefail
export LC_ALL=C.UTF-8
umask 022

HERE="$(cd "$(dirname "$0")" && pwd)"
R="${FIX_ROOT:-}"   # 試験だけ：file の置き場の頭
NODE="${RELAY_NODE:-/usr/bin/node}"
USER_NAME=e-nexus-relay
APP=/opt/e-nexus-n8n-relay
CONF=/etc/e-nexus/n8n-relay.json
KEYFILE=/etc/e-nexus/n8n-relay-api-key
UNIT=e-nexus-n8n-relay.service
UNITS=/etc/systemd/system
PORT=8798
WATCHED="en-product-hub audio-processor cloudflared tailscaled docker e-nexus-task-intake e-nexus-heartbeat n8n-loopback-proxy"

RESULT=
result() { RESULT=1; echo "RESULT $*"; }
ng() { echo "NG $2" >&2; result "NG reason=$1"; exit 1; }
trap '[ -n "$RESULT" ] || echo "RESULT NG reason=unexpected"' EXIT
pids() { for s in $WATCHED; do printf '%s=%s ' "$s" "$(systemctl show -p MainPID --value "$s" 2>/dev/null || echo none)"; done; }

key_hash=; upstream=; workflows=(); api_stdin=0; uninstall=0
while [ $# -gt 0 ]; do
  case "$1" in
    --key-sha256) key_hash="${2:-}"; shift 2 ;;
    --upstream) upstream="${2:-}"; shift 2 ;;
    --workflow) workflows+=("${2:-}"); shift 2 ;;
    --api-key-stdin) api_stdin=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    *) ng usage "知らない引数" ;;
  esac
done
[ "$(id -u)" = 0 ] || ng not_root "root で実行してください"
command -v systemctl >/dev/null 2>&1 || ng missing_systemctl "systemd が要ります"
[ -x "$NODE" ] || ng missing_node "$NODE がありません"
BEFORE="$(pids)"

if [ "$uninstall" = 1 ]; then
  systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  rm -f "$R$UNITS/$UNIT" "$R$CONF" "$R$KEYFILE"
  rm -rf "$R$UNITS/$UNIT.d" "$R$APP"
  systemctl daemon-reload
  if id "$USER_NAME" >/dev/null 2>&1; then userdel "$USER_NAME" || ng userdel_failed "user を消せない"; fi
  [ "$BEFORE" = "$(pids)" ] || ng pids_changed "既存の service の PID が変わりました"
  result "OK action=uninstalled"
  exit 0
fi

for f in relay.mjs e-nexus-n8n-relay.service; do [ -f "$HERE/$f" ] || ng missing_file "$f がありません"; done
[ -z "$key_hash" ] || [[ "$key_hash" =~ ^[0-9a-f]{64}$ ]] || ng bad_key_hash "--key-sha256 の形"
api_key=
if [ "$api_stdin" = 1 ]; then
  IFS= read -r api_key || true
  [ "${#api_key}" -ge 16 ] && [ "${#api_key}" -le 1024 ] && [[ "$api_key" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || ng bad_api_key "API キーの形（値は出しません）"
fi
ss_out="$(ss -lnt 2>/dev/null || true)"
if ! systemctl is-active --quiet "$UNIT" && awk '{print $4}' <<<"$ss_out" | grep -E "[:.]$PORT\$" >/dev/null; then ng port_in_use "port $PORT は使われています（何も変えていません）"; fi

# 設定を作る（前の値を引き継ぐ）。確かめに通ってから置く
new_conf="$(mktemp)" || ng install_failed mktemp
"$NODE" -e '
const fs=require("fs");const[out,old,fix,hash,up,port,...wf]=process.argv.slice(1);
const read=(f)=>{try{return JSON.parse(fs.readFileSync(f,"utf8"))}catch{return {}}};
const o=read(old),x=read(fix);
const c={upstream:up||o.upstream||(x.bind?`http://${x.bind}:${x.port||5678}`:""),port:Number(port),key_sha256:hash||o.key_sha256||"",workflows:wf.length?wf:o.workflows||[]};
fs.writeFileSync(out,JSON.stringify(c,null,2)+"\n")' "$new_conf" "$R$CONF" "$R/etc/e-nexus/fix.json" "$key_hash" "$upstream" "$PORT" ${workflows[@]+"${workflows[@]}"} || ng bad_config "設定を作れない"
N8N_RELAY_CONFIG="$new_conf" "$NODE" "$HERE/relay.mjs" --check >/dev/null 2>&1 || { rm -f "$new_conf"; ng bad_config "設定が足りないか形が違う（--key-sha256・--workflow・--upstream。何も変えていません）"; }

id "$USER_NAME" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$USER_NAME" || ng useradd_failed "user を作れない"
install -d -m 0755 "$R$APP" "$R/etc/e-nexus" "$R$UNITS" || ng install_failed folder
# 前の版の控え（起きなければ戻す）
prev="$(mktemp -d)" || ng install_failed mktemp
for f in "$APP/relay.mjs" "$CONF" "$UNITS/$UNIT"; do [ ! -f "$R$f" ] || cp -p "$R$f" "$prev/$(basename "$f")"; done

install -m 0644 "$HERE/relay.mjs" "$R$APP/relay.mjs" || ng install_failed relay
install -m 0640 "$new_conf" "$R$CONF" && chgrp "$USER_NAME" "$R$CONF" || ng install_failed config
rm -f "$new_conf"
install -m 0644 "$HERE/$UNIT" "$R$UNITS/$UNIT" || ng install_failed unit
if [ -n "$api_key" ]; then
  ( umask 077; printf '%s\n' "$api_key" > "$R$KEYFILE.tmp" ) && chmod 0600 "$R$KEYFILE.tmp" && mv "$R$KEYFILE.tmp" "$R$KEYFILE" || ng install_failed api_key
  api_key=
fi
# drop-in は鍵の file がある時だけ（LoadCredential の file が無いと service が起きない）
if [ -f "$R$KEYFILE" ]; then
  install -d -m 0755 "$R$UNITS/$UNIT.d" || ng install_failed dropin
  printf '[Service]\nLoadCredential=n8n-api-key:%s\n' "$KEYFILE" > "$R$UNITS/$UNIT.d/20-api-key.conf" || ng install_failed dropin
  chmod 0644 "$R$UNITS/$UNIT.d/20-api-key.conf"
  have_key=present
else
  rm -f "$R$UNITS/$UNIT.d/20-api-key.conf"
  have_key=missing
fi

healthy() {
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(curl -s -m 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null)" = ok ] && break
    sleep 1
  done
  [ "$(curl -s -m 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null)" = ok ] || return 1
  [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$PORT/api/v1/workflows" 2>/dev/null)" = 401 ] || return 1
  systemctl is-active --quiet "$UNIT"
}
systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
systemctl restart "$UNIT"
if ! healthy; then
  if [ -f "$prev/relay.mjs" ]; then
    for f in "$APP/relay.mjs" "$CONF" "$UNITS/$UNIT"; do [ ! -f "$prev/$(basename "$f")" ] || cp -p "$prev/$(basename "$f")" "$R$f"; done
    systemctl daemon-reload; systemctl restart "$UNIT"
    echo "WARN 前の版へ戻しました" >&2
  else
    systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  fi
  rm -rf "$prev"
  ng not_healthy "中継が起きません（journalctl -u ${UNIT}）"
fi
rm -rf "$prev"
[ "$BEFORE" = "$(pids)" ] || ng pids_changed "既存の service の PID が変わりました"

# n8n に鍵が通るか（読むだけ。値は出さない）
n8n=not_checked; found="0/0"
if [ "$have_key" = present ]; then
  read -r n8n found < <("$NODE" -e '
const fs=require("fs");const[cf,kf]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(cf,"utf8"));
fetch(c.upstream.replace(/\/+$/,"")+"/api/v1/workflows?limit=100&excludePinnedData=true",{headers:{"x-n8n-api-key":fs.readFileSync(kf,"utf8").trim()},redirect:"manual",signal:AbortSignal.timeout(10000)})
.then(async r=>{if(r.status!==200){console.log((r.status===401||r.status===403?"auth_failed":"unreachable")+" 0/"+c.workflows.length);return}
const d=(await r.json()).data||[];console.log("ok "+c.workflows.filter(n=>d.filter(w=>w.name===n&&!w.isArchived).length===1).length+"/"+c.workflows.length)})
.catch(()=>console.log("unreachable 0/"+c.workflows.length))' "$R$CONF" "$R$KEYFILE")
fi
echo "OK 127.0.0.1:$PORT で動いています。公開の経路（Tunnel・Access・WAF）は Human が足す"
result "OK action=installed port=$PORT api_key=$have_key n8n=${n8n:-not_checked} workflows=${found:-0/0}"
