#!/bin/bash
# Task Hub の回（scripts/task-hub-cycle.mjs）を 5 分ごとに動かす LaunchAgent（2026-11-11・MA-24）。**新しい LaunchAgent＝Human の承認の後だけ**。
#   bash deploy/macos/connect-task-hub.sh            何を書くかを表示（dry-run）
#   bash deploy/macos/connect-task-hub.sh --apply    ~/Library/LaunchAgents/com.e-nexus.task-hub.plist を書いて登録（user の domain・sudo なし）
#   bash deploy/macos/connect-task-hub.sh --remove   登録を外して plist を消す（Task Hub の保存物は残る）
# 常駐しない（1 回 1〜数十秒で終わる）。Background・LowPriorityIO・nice。AI／課金なし。
# 休眠の条件：Task Hub の config.json が無い・Keychain に VPS の URL／鍵が無い時は通信しない（task-intake-sync が not_configured）。
# 止める：--remove、または Task Hub の保存先に PAUSE を置く（run が止まる）。host-health は最後の回の結果を読み、続けて問題か 30 分止まれば知らせる。
#
# quick 回（2026-12-07・P1・**Human の承認の後だけ**）：先頭に --quick を付けると、1 分ごとに読み取り等の承認の要らない短い依頼だけを
# 取って返す別の LaunchAgent（com.e-nexus.task-hub-quick）を扱う。5 分の回はそのまま。2 つの回は store の cycle.lock で重ならない。
#   bash deploy/macos/connect-task-hub.sh --quick [--apply|--remove]
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="$(pwd)"
LABEL=com.e-nexus.task-hub
INTERVAL=300
EXTRA_ARG=
LOGNAME_=task-hub-cycle
if [ "${1:-}" = --quick ]; then
  shift
  LABEL=com.e-nexus.task-hub-quick
  INTERVAL=60
  EXTRA_ARG=--quick
  LOGNAME_=task-hub-quick
fi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE=/opt/homebrew/bin/node
[ -x "$NODE" ] || NODE="$(command -v node)"
mode="${1:-dry-run}"

plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$LABEL</string>
	<key>LowPriorityIO</key>
	<true/>
	<key>Nice</key>
	<integer>10</integer>
	<key>ProcessType</key>
	<string>Background</string>
	<key>ProgramArguments</key>
	<array>
		<string>$NODE</string>
		<string>scripts/task-hub-cycle.mjs</string>
$( [ -n "$EXTRA_ARG" ] && printf '\t\t<string>%s</string>\n' "$EXTRA_ARG" )
	</array>
	<key>RunAtLoad</key>
	<false/>
	<key>StartInterval</key>
	<integer>$INTERVAL</integer>
	<key>StandardErrorPath</key>
	<string>$REPO/data/${LOGNAME_}.err.log</string>
	<key>StandardOutPath</key>
	<string>$REPO/data/${LOGNAME_}.out.log</string>
	<key>WorkingDirectory</key>
	<string>$REPO</string>
</dict>
</plist>
EOF
}

case "$mode" in
  dry-run)
    echo "would write $PLIST and run: launchctl bootstrap gui/$(id -u) $PLIST"
    plist
    ;;
  --apply)
    [ -f "$HOME/e-nexus-runtime/mac-runtime-state/task-hub/config.json" ] || { echo "NG Task Hub の config.json が無い（先に作る）" >&2; exit 1; }
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then launchctl bootout "gui/$(id -u)/$LABEL" || true; fi
    tmp="$PLIST.tmp-$$"
    plist > "$tmp"
    plutil -lint "$tmp" >/dev/null
    chmod 0644 "$tmp"
    mv "$tmp" "$PLIST"
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    launchctl print "gui/$(id -u)/$LABEL" | grep -E '^\s*(state|run interval) =' || true
    echo "OK $LABEL を登録しました（${INTERVAL} 秒ごと。最初の回は ${INTERVAL} 秒後）"
    ;;
  --remove)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "OK $LABEL を外しました"
    ;;
  *) echo "usage: connect-task-hub.sh [--quick] [--apply|--remove]" >&2; exit 2 ;;
esac
