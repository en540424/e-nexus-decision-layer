#!/bin/bash
# Claude Code の待ち受け（`claude remote-control`）を 1 つ動かす（2026-12-18・Human 決定「Duet から Mac mini の機能を全部使う」）。
# launchd（com.e-nexus.claude-remote-control・KeepAlive）が呼ぶ。止まれば launchd が立ち上げ直す。手で動かしてもよい。
#   作業フォルダ：~/e-nexus-runtime（信頼済みのフォルダ。初回の信頼は端末の `claude` で済ませる＝端末が無いと聞けずに止まる）
#   新しいセッションの権限：default（道具ごとに Human が claude.ai／Duet の画面で許可する。bypass は使わない）
#   鍵：claude.ai の login（Keychain）だけを使う。ANTHROPIC_API_KEY 等の従量課金の鍵は渡さない（あると remote-control と衝突する・従量課金を使わない）
# 変えないもの：ネットワーク・Tailscale・Trading Lab・enexus-runner。
set -u
WORKDIR="${EDL_CLAUDE_RC_DIR:-$HOME/e-nexus-runtime}"
CLAUDE="${EDL_CLAUDE_BIN:-$HOME/.local/bin/claude}"
# 権限は default に固定（環境変数では変えない＝Task Hub の保存先もこの作業フォルダの下にあるので、道具ごとに Human の許可を通す・2026-12-18 独立検品 M4）
MODE=default
[ -x "$CLAUDE" ] || { echo "NG claude が無い：$CLAUDE" >&2; exit 1; }
cd "$WORKDIR" || { echo "NG 作業フォルダが無い" >&2; exit 1; }
# 従量課金・他の経路の鍵と、remote-control を使えなくする設定を外す（公式の docs：これらがあると remote-control は動かない）
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC CLAUDE_CODE_DISABLE_FEATURE_FLAGS CLAUDECODE CLAUDE_CODE_ENTRYPOINT
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
echo "start $(date -u +%Y-%m-%dT%H:%M:%SZ) mode=$MODE"
# 端末が無いので標準入力は /dev/null。server のまま常駐し、ネットワークが約 10 分切れると自分で終わる（launchd が戻す）
exec "$CLAUDE" remote-control --remote-control-session-name-prefix "mac-mini" --spawn same-dir --permission-mode "$MODE" </dev/null
