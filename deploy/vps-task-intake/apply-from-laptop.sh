#!/bin/bash
# ノートPC（Git Bash・WSL・macOS の bash）から VPS の受け口のコードだけを入れ替える（2026-12-18・Human が実行）。
# 2026-12-21：VPS の鍵はこの Mac mini にだけある＝実際に使うのは Mac mini の Terminal。macOS では ssh を 1 本の接続にまとめる（鍵の passphrase は 1 回）。
# connect-from-mac.sh の 1・2 だけ（写す → VPS で vps-apply.sh）。**鍵は作らない・動かさない**（Mac の Keychain の作業が無い）。
#
#   bash deploy/vps-task-intake/apply-from-laptop.sh --ssh <user@host> [--identity <鍵の file>] \
#        --source duet-commander --intents <a,b,...> --businesses e-nexus,e-step [--approval-key]
#   --approval-key：承認の署名の鍵を VPS で作る（docs/repair.md §3・Mac を先に新しい版にする）。公開鍵は「APPROVAL_PUBLIC_KEY」の行で出る
#
# 使う場面：受け口のコード（intake.mjs・wire.mjs）を変えた時と、登録済みの bot（duet-commander）の intents を替える時。
#   - 新しい bot の登録・新しい channel の鍵が要る作業は使わない（鍵の受け渡しがあるので Mac の connect-from-mac.sh）。
#   - 受け渡しの file（~/.e-nexus-handoff）が VPS に残ったら NG を出す（作られるはずが無い＝何かが違う）。
# 写すのは commit 済みの版だけ（未 commit の変更があれば止まる）。最初に git pull で GitHub の最新にしておく。
# 変えないもの：VPS の既存の service・cloudflared・firewall・鍵。失敗した時は vps-apply.sh（intake-guard.sh）が前の版へ自動で戻す。
set -euo pipefail
cd "$(dirname "$0")/../.."
target=; identity=; source_id=; intents=; businesses=; extra=()
while [ $# -gt 0 ]; do
  case "$1" in
    --ssh) target="${2:-}"; shift 2 ;;
    --identity) identity="${2:-}"; shift 2 ;;
    --source) source_id="${2:-}"; shift 2 ;;
    --intents) intents="${2:-}"; shift 2 ;;
    --businesses) businesses="${2:-}"; shift 2 ;;
    --approval-key) extra=(--approval-key); shift ;;
    *) echo "知らない引数：$1" >&2; exit 2 ;;
  esac
done
[[ "$target" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.:-]*$|^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "--ssh <user@host> が要ります" >&2; exit 2; }
[ -z "$identity" ] || [ -f "$identity" ] || { echo "--identity の file が無い" >&2; exit 2; }
[[ "$source_id" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { echo "--source が要ります（登録済みの bot・例 duet-commander）" >&2; exit 2; }
[[ "$intents" =~ ^[a-z0-9][a-z0-9.*-]*(,[a-z0-9][a-z0-9.*-]*){0,40}$ ]] || { echo "--intents の形" >&2; exit 2; }
[[ "$businesses" =~ ^[a-z0-9][a-z0-9-]{0,62}(,[a-z0-9][a-z0-9-]{0,62}){0,19}$ ]] || { echo "--businesses の形（今の範囲を必ず書く）" >&2; exit 2; }
if [ -n "$(git status --porcelain -- deploy/vps-task-intake deploy/vps-heartbeat scripts/lib/task-hub/wire.mjs)" ]; then
  echo "NG 写す file に commit していない変更があります" >&2; exit 1
fi
SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15)
if [ "$(uname -s)" = Darwin ]; then
  # macOS：3 回の ssh を 1 本の接続で（connect-from-mac.sh と同じ。Windows の ssh は ControlMaster が無いので Mac だけ）
  CM_DIR="$(mktemp -d /tmp/edl-cm.XXXXXX)"
  trap 'ssh -o ControlPath="$CM_DIR/cm" -O exit "$target" >/dev/null 2>&1 || true; rm -rf "$CM_DIR"' EXIT
  SSH+=(-o ControlMaster=auto -o ControlPath="$CM_DIR/cm" -o ControlPersist=300)
fi
[ -z "$identity" ] || SSH+=(-i "$identity" -o IdentitiesOnly=yes)

echo "1/3 VPS へ写す（$(git log -1 --format=%h) の版）"
# 写すのは HEAD の commit の中身だけ（git archive＝作業フォルダの無視された file・未 commit の物を入れない）
git archive --format=tar.gz HEAD deploy/vps-task-intake deploy/vps-heartbeat scripts/lib/task-hub/wire.mjs \
  | "${SSH[@]}" "$target" 'rm -rf task-intake-src && mkdir -p task-intake-src && tar xzf - -C task-intake-src'

echo "2/3 VPS で入れ替え（sudo の password を聞かれたら VPS の password）"
q="$(printf '%q ' --intake ${extra[@]+"${extra[@]}"} --source "$source_id" --intents "$intents" --businesses "$businesses")"
"${SSH[@]}" -t "$target" "if [ \"\$(id -u)\" = 0 ]; then bash task-intake-src/deploy/vps-task-intake/vps-apply.sh $q; else sudo bash task-intake-src/deploy/vps-task-intake/vps-apply.sh --handoff-owner \"\$(id -un)\" $q; fi" \
  || { echo "NG VPS の入れ替えが失敗しました（上の NG・WARN の行を Claude Code に伝えてください）。受け口の更新の失敗は VPS が前の版へ自動で戻しています" >&2; exit 1; }

echo "3/3 鍵の受け渡しの file が作られていないことを確かめる"
n="$("${SSH[@]}" "$target" 'ls -A "$HOME/.e-nexus-handoff" 2>/dev/null | wc -l' | tr -d ' \r')"
if [ "${n:-0}" != 0 ]; then
  echo "NG VPS の ~/.e-nexus-handoff に file がある（新しい鍵が作られた）。消さずに、Mac の connect-from-mac.sh で Keychain へ入れる（Claude Code に伝える）" >&2; exit 1
fi
echo "RESULT OK（このあと claude.ai の設定でコネクタ「E-nexus MCP」を再接続し、approve_task・reject_task が「常に確認」のままか見る。「常に許可」にはしない＝AI が自分で承認できてしまう。「承認が必要」だと自動モードで確認が出ない）"
