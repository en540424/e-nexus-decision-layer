#!/bin/bash
# 開発用の道の見張り役（2026-12-21・docs/devpath.md）。1 つのコマンドを動かし続け、終わったら間を空けて起こし直す。
#   bash deploy/macos/devpath-supervise.sh <名前> <コマンド> [引数…]
# LaunchAgent（KeepAlive）がこの script を動かす。launchd 抜きでも「落ちたら起き直す」を試せるように、起こし直しはここに持つ。
# 間の空け方：5 秒から始め、すぐ（60 秒未満で）終わる度に次の間を 2 倍（上限 120 秒）。60 秒以上動いていたら 5 秒に戻す。
# 環境変数（試験用）：DEVPATH_BACKOFF_BASE（5）／DEVPATH_BACKOFF_MAX（120）／DEVPATH_OK_SECONDS（60）
# macOS 標準の bash 3.2 で動く。TERM／INT を受けたら子を止めて終わる（launchctl bootout で止まる）。
set -u
name="${1:-}"; shift || true
[ -n "${name}" ] && [ $# -ge 1 ] || { echo "使い方：devpath-supervise.sh <名前> <コマンド> [引数…]" >&2; exit 2; }
base="${DEVPATH_BACKOFF_BASE:-5}"; max="${DEVPATH_BACKOFF_MAX:-120}"; ok_after="${DEVPATH_OK_SECONDS:-60}"
child=0; stopping=0
on_term() { stopping=1; [ "${child}" -gt 0 ] && kill "${child}" 2>/dev/null; }
trap on_term TERM INT
delay="${base}"
while [ "${stopping}" = 0 ]; do
  started="${SECONDS}"
  "$@" &
  child=$!
  echo "$(date '+%Y-%m-%dT%H:%M:%S') [${name}] 起動 pid=${child}"
  wait "${child}"; rc=$?
  child=0
  [ "${stopping}" = 0 ] || break
  ran=$((SECONDS - started))
  [ "${ran}" -lt "${ok_after}" ] || delay="${base}"
  echo "$(date '+%Y-%m-%dT%H:%M:%S') [${name}] 終了 rc=${rc}（${ran} 秒）→ ${delay} 秒後に起こし直す"
  sleep "${delay}" &
  child=$!
  wait "${child}"
  child=0
  delay=$((delay * 2)); [ "${delay}" -le "${max}" ] || delay="${max}"
done
echo "$(date '+%Y-%m-%dT%H:%M:%S') [${name}] 止めた"
exit 0
