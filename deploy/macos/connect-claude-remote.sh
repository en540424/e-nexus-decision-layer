#!/bin/bash
# Claude Code の待ち受け（claude remote-control）を常に動かす LaunchAgent（2026-12-18・Human 決定：Duet から Mac mini の Claude Code を使う）。
#   bash deploy/macos/connect-claude-remote.sh            何を書くかを表示（dry-run）
#   bash deploy/macos/connect-claude-remote.sh --apply    ~/Library/LaunchAgents/com.e-nexus.claude-remote-control.plist を書いて登録（user の domain・sudo なし）
#   bash deploy/macos/connect-claude-remote.sh --remove   登録を外して plist を消す
#   bash deploy/macos/connect-claude-remote.sh --status   launchd の状態（pid・最後の終了コード）だけ
# KeepAlive（止まれば 30 秒後に立ち上げ直す：手で kill・claude の更新・ネットワーク切れで自分で終わった時も）・RunAtLoad（login で起動）。
# 管理者のユーザー（このユーザー）の gui の domain に入れる。enexus-runner には入れない。Trading Lab の launchd には触らない。
# 動くのは user が login している間（Keychain の claude.ai の login を使うため）。この Mac は自動 login・sleep 0 の運用。
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="$(pwd)"
LABEL=com.e-nexus.claude-remote-control
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/e-nexus-runtime/mac-runtime-state/claude-remote"
mode="${1:-dry-run}"
[ "$(id -un)" != "enexus-runner" ] || { echo "NG enexus-runner には入れない" >&2; exit 2; }

plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>$REPO/deploy/macos/claude-remote-control.sh</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>30</integer>
	<key>ProcessType</key>
	<string>Standard</string>
	<key>StandardErrorPath</key>
	<string>$LOGDIR/remote-control.err.log</string>
	<key>StandardOutPath</key>
	<string>$LOGDIR/remote-control.out.log</string>
	<key>WorkingDirectory</key>
	<string>$HOME/e-nexus-runtime</string>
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
    mkdir -p "$LOGDIR"; chmod 0700 "$LOGDIR"
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
      launchctl bootout "gui/$(id -u)/$LABEL" || true
      for _ in $(seq 1 30); do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 1; done  # bootout は非同期（直後の bootstrap は error 5）
    fi
    tmp="$PLIST.tmp-$$"
    plist > "$tmp"
    plutil -lint "$tmp" >/dev/null
    chmod 0644 "$tmp"
    mv "$tmp" "$PLIST"
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "OK 登録した：${LABEL}（ログ：${LOGDIR}）"
    ;;
  --remove)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then launchctl bootout "gui/$(id -u)/$LABEL" || true; fi
    rm -f "$PLIST"
    echo "OK 外した：${LABEL}"
    ;;
  --status)
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E '^\s+(state|pid|last exit code|runs) =' || echo "未登録"
    ;;
  *) echo "usage: $0 [--apply|--remove|--status]" >&2; exit 2 ;;
esac
