#!/bin/bash
# T7 の受付と夜中の控えの LaunchAgent（2026-12-21・Human 決定・docs/t7-inbox.md・docs/t7-mirror-guide.md）。**登録は Human**（user の domain・sudo なし）。
#
#   bash deploy/macos/connect-t7.sh            何もしない：作る plist の中身を見せるだけ
#   bash deploy/macos/connect-t7.sh --apply    中身を見せて y で登録（無ければ作る・あれば入れ直す）
#   bash deploy/macos/connect-t7.sh --status   登録の状態と最後の結果
#   bash deploy/macos/connect-t7.sh --remove   2 つを外す（T7 の物・受付の物は消さない）
#
# 作る物：
#   com.e-nexus.t7-inbox   5 分ごと：Dropbox の「Mac mini受付」→ T7（scripts/t7-inbox.mjs cycle）。300MB より大きい物は夜中 1〜5 時だけ取る
#   com.e-nexus.t7-mirror  毎晩 2:30：T7 → 印のある外付けハードディスク（scripts/t7-mirror.mjs nightly --until 05:30）。ディスクが無ければ何もしない。
#                          先に家の外の控え（T7 の大事な物 → Dropbox の「Mac mini控え」・docs/offsite-backup.md）、写した後はディスクを取り外す
# どちらも ProcessType Background・LowPriorityIO・Nice 10（Mac mini の Windows と MT5 に響かせない）。
# 先にやること：node に T7（リムーバブルボリューム）を読む許可（docs/t7-inbox.md §5）。無いと受付は「T7 待ち」のまま何も消さない。
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="$(pwd)"
NODE=/opt/homebrew/bin/node
[ -x "${NODE}" ] || NODE="$(command -v node)"
AGENTS="$HOME/Library/LaunchAgents"
LOGDIR="$HOME/e-nexus-runtime/mac-runtime-state/t7-logs"
UID_N="$(id -u)"
MODE="${1:-}"
# plist（XML）に入れる path は安全な字だけ（独立検品の nit）
case "${REPO}${NODE}${HOME}" in *[\<\>\&\"\']*) echo "NG path に plist に入れられない字がある" >&2; exit 1 ;; esac

plist_inbox() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.e-nexus.t7-inbox</string>
  <key>ProgramArguments</key><array><string>${NODE}</string><string>scripts/t7-inbox.mjs</string><string>cycle</string></array>
  <key>WorkingDirectory</key><string>${REPO}</string>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${LOGDIR}/t7-inbox.out.log</string>
  <key>StandardErrorPath</key><string>${LOGDIR}/t7-inbox.err.log</string>
</dict></plist>
EOF
}
plist_mirror() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.e-nexus.t7-mirror</string>
  <key>ProgramArguments</key><array><string>${NODE}</string><string>scripts/t7-mirror.mjs</string><string>nightly</string><string>--until</string><string>05:30</string></array>
  <key>WorkingDirectory</key><string>${REPO}</string>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>2</integer><key>Minute</key><integer>30</integer></dict>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${LOGDIR}/t7-mirror.out.log</string>
  <key>StandardErrorPath</key><string>${LOGDIR}/t7-mirror.err.log</string>
</dict></plist>
EOF
}

status() {
  for L in com.e-nexus.t7-inbox com.e-nexus.t7-mirror; do
    if launchctl print "gui/${UID_N}/${L}" >/dev/null 2>&1; then echo "${L}：登録あり"; else echo "${L}：登録なし"; fi
  done
  echo "--- 受付の状況"; "${NODE}" scripts/t7-inbox.mjs status | head -30
  echo "--- 控えの最後の回"; "${NODE}" scripts/t7-mirror.mjs status
}

case "${MODE}" in
  --status) status; exit 0 ;;
  --remove)
    for L in com.e-nexus.t7-inbox com.e-nexus.t7-mirror; do
      launchctl bootout "gui/${UID_N}/${L}" 2>/dev/null || true
      rm -f "${AGENTS}/${L}.plist"
      echo "外した：${L}"
    done
    exit 0 ;;
  ""|--apply) ;;
  *) echo "使い方：bash deploy/macos/connect-t7.sh [--apply|--status|--remove]" >&2; exit 2 ;;
esac

echo "=== 作る：${AGENTS}/com.e-nexus.t7-inbox.plist"; plist_inbox
echo "=== 作る：${AGENTS}/com.e-nexus.t7-mirror.plist"; plist_mirror
if [ "${MODE}" != "--apply" ]; then echo "（見せただけ。登録は --apply）"; exit 0; fi
[ -t 0 ] || { echo "Mac の Terminal で実行してください（y の確認があります）" >&2; exit 2; }
printf '登録しますか？ [y/N] '
read -r ans || ans=
[ "${ans}" = y ] || [ "${ans}" = Y ] || { echo "止めました"; exit 1; }
mkdir -p "${AGENTS}" "${LOGDIR}"
chmod 700 "${LOGDIR}"
for L in com.e-nexus.t7-inbox com.e-nexus.t7-mirror; do
  launchctl bootout "gui/${UID_N}/${L}" 2>/dev/null || true
done
plist_inbox > "${AGENTS}/com.e-nexus.t7-inbox.plist"
plist_mirror > "${AGENTS}/com.e-nexus.t7-mirror.plist"
plutil -lint "${AGENTS}/com.e-nexus.t7-inbox.plist" "${AGENTS}/com.e-nexus.t7-mirror.plist" >/dev/null
launchctl bootstrap "gui/${UID_N}" "${AGENTS}/com.e-nexus.t7-inbox.plist"
launchctl bootstrap "gui/${UID_N}" "${AGENTS}/com.e-nexus.t7-mirror.plist"
# 受付は今すぐ 1 回（T7 の許可の確かめを兼ねる）
launchctl kickstart "gui/${UID_N}/com.e-nexus.t7-inbox" || true
sleep 20
status
echo "完了：上の「受付の状況」で t7_mounted が true なら受付は動いています。false なら node の T7 の許可（docs/t7-inbox.md §5）を見直してください。Claude Code に「終わった」と伝えてください"
