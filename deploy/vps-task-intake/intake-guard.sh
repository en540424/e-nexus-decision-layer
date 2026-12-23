#!/bin/bash
# Task Intake（受け口）の更新の前の退避と、失敗した時の自動の戻し（2026-12-07）。vps-apply.sh が source して使う。
#
# 退避するもの（$1/intake/ へ cp -p・持ち主と mode もそのまま）：
#   受け口の本体 /opt/e-nexus-task-intake/deploy/vps-task-intake/intake.mjs と scripts/lib/task-hub/wire.mjs
#   許可の設定 /etc/e-nexus/task-intake-sources.json（bot の鍵の sha256 と intents・businesses。鍵の値は入っていない）
#   unit /etc/systemd/system/e-nexus-task-intake.service
# 退避しないもの（戻すと壊れる・秘密を写さない）：
#   預かった依頼・結果の板・既読の nonce（/var/lib/e-nexus-task-intake＝更新の間に来た依頼を消さない）、
#   channel の鍵の入った env（/etc/e-nexus/task-intake.env＝install.sh は既にあれば変えない）、handoff の鍵、Mac の Keychain、監査の記録（Mac 側）
#
# 確かめ（ig_verify）：unit が active・数秒後も同じ PID・鍵なしの POST /mcp が 401・GET / が 404（待ち受けるまで最大 IG_WAIT_TRIES 回）。
#   再起動したはずの回（IG_EXPECT_RESTART=1）は、更新の前の PID と違うことも確かめる（古い process に対して通ってしまわない）。
# 戻し（ig_rollback）：unit を止める → 退避した 4 つを戻す（更新で新しくできた file は消す）→ 外した bot（IG_KEEP_REMOVED）は戻した許可の設定からも外す
#   （失敗した外しで漏れた鍵を生き返らせない）→ daemon-reload → start → もう一度確かめる。
#   全部を戻せて動けば「前の版は動いています」、戻せない file があれば「一部を戻せませんでした」、動かなければ「戻しましたが動いていません」。どれも更新は失敗。
#
# 独立監査（2026-12-07）の指摘 1〜8 を反映：一部の戻しを成功と言わない・外した鍵を生き返らせない・中断の trap（vps-apply）・symlink は始める前に止める・
#   chown の失敗も戻す（vps-apply）・古い process に対して通らない・何も変えなかった回は戻さない（vps-apply）・同時の実行の lock（vps-apply）。
# test は IG_* の環境変数で場所・時間を差し替える（本番は既定のまま）。
IG_APP="${IG_APP:-/opt/e-nexus-task-intake}"
IG_SOURCES="${IG_SOURCES:-/etc/e-nexus/task-intake-sources.json}"
IG_UNIT_FILE="${IG_UNIT_FILE:-/etc/systemd/system/e-nexus-task-intake.service}"
IG_ENV="${IG_ENV:-/etc/e-nexus/task-intake.env}"
IG_NODE="${IG_NODE:-/usr/bin/node}"
IG_UNIT=e-nexus-task-intake.service
IG_WAIT_TRIES="${IG_WAIT_TRIES:-20}"
IG_STABLE_SEC="${IG_STABLE_SEC:-5}"
IG_DROPIN="${IG_DROPIN:-$IG_UNIT_FILE.d/20-approval-key.conf}"  # 承認の署名の鍵を渡す drop-in（鍵と一緒の時だけ入る・2026-12-23）
IG_DIR=
IG_HAD_PREV=0
IG_PREV_PID=
IG_EXPECT_RESTART=0
IG_KEEP_REMOVED=
IG_RESTORE_OK=0

# 退避の対象（受け口の中の path・退避の file 名）
ig_files() {
  printf '%s\t%s\n' "$IG_APP/deploy/vps-task-intake/intake.mjs" intake.mjs
  printf '%s\t%s\n' "$IG_APP/scripts/lib/task-hub/wire.mjs" wire.mjs
  printf '%s\t%s\n' "$IG_SOURCES" sources.json
  printf '%s\t%s\n' "$IG_UNIT_FILE" unit.service
  printf '%s\t%s\n' "$IG_DROPIN" approval-key.conf
}

# $1=保守のフォルダ（/var/lib/e-nexus-maint/<時刻>）。受け口がまだ入っていなければ退避しない（初めての install は戻す先が無い）。
# どれかが symlink なら始めない（戻す時に link を消してしまう・監査 4）＝何も変えていない状態で 1 を返す
ig_backup() {
  IG_DIR="$1/intake"
  local src name
  while IFS=$'\t' read -r src name; do
    [ ! -L "$src" ] || { echo "NG intake の退避：${src} が symlink（何も変えていません。Claude Code に伝えてください）" >&2; return 1; }
  done < <(ig_files)
  if [ ! -f "$IG_APP/deploy/vps-task-intake/intake.mjs" ]; then
    IG_HAD_PREV=0
    echo "OK intake の退避：受け口はまだ入っていない（初めての install・戻す先は無い）"
    return 0
  fi
  install -d -m 0700 "$IG_DIR" || return 1
  : > "$IG_DIR/manifest" || return 1
  while IFS=$'\t' read -r src name; do
    if [ -f "$src" ]; then
      cp -p "$src" "$IG_DIR/$name" || return 1
      printf 'present\t%s\n' "$name" >> "$IG_DIR/manifest" || return 1
    else
      printf 'absent\t%s\n' "$name" >> "$IG_DIR/manifest" || return 1
    fi
  done < <(ig_files)
  chmod 0600 "$IG_DIR/manifest" || return 1
  IG_PREV_PID="$(systemctl show -p MainPID --value "$IG_UNIT" 2>/dev/null || true)"
  IG_HAD_PREV=1
  echo "OK intake の退避：${IG_DIR}（本体・許可の設定・unit。預かった依頼と鍵は写していない）"
}

ig_port() { sed -n 's/^TASK_INTAKE_PORT=//p' "$IG_ENV" 2>/dev/null; }

# 動いているか：active・待ち受け（401／404）・IG_STABLE_SEC 秒後も同じ PID で active・（再起動したはずなら）前の PID と違う
ig_verify() {
  local port c1= c2= pid _
  port="$(ig_port)"
  [ -n "$port" ] || { echo "check intake：port が分からない（${IG_ENV}）"; return 1; }
  for _ in $(seq 1 "$IG_WAIT_TRIES"); do
    c1="$(curl -s -o /dev/null -m 3 -w '%{http_code}' -X POST "http://127.0.0.1:$port/mcp" || true)"
    c2="$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$port/" || true)"
    [ "$c1" = 000 ] || [ "$c2" = 000 ] || break
    sleep 1
  done
  echo "check intake：鍵なし POST /mcp=${c1}（401 が正）・GET /=${c2}（404 が正）・port=${port}"
  [ "$c1" = 401 ] && [ "$c2" = 404 ] || return 1
  systemctl is-active --quiet "$IG_UNIT" || { echo "check intake：unit が active でない"; return 1; }
  pid="$(systemctl show -p MainPID --value "$IG_UNIT")"
  if [ "$IG_EXPECT_RESTART" = 1 ] && [ -n "$IG_PREV_PID" ] && [ "$IG_PREV_PID" != 0 ] && [ "$pid" = "$IG_PREV_PID" ]; then
    echo "check intake：再起動したはずが前と同じ PID（新しい版で動いていない）"; return 1
  fi
  sleep "$IG_STABLE_SEC"
  systemctl is-active --quiet "$IG_UNIT" || { echo "check intake：unit が止まった"; return 1; }
  [ "$(systemctl show -p MainPID --value "$IG_UNIT")" = "$pid" ] || { echo "check intake：unit が起動し直している（PID が変わった）"; return 1; }
  return 0
}

# 戻した許可の設定から、この回で外そうとした bot を外す（mode・持ち主はそのまま＝同じ file に書く）
ig_drop_removed() {
  [ -n "$IG_KEEP_REMOVED" ] || return 0
  "$IG_NODE" -e 'const fs=require("fs");const[f,id]=process.argv.slice(1);const j=JSON.parse(fs.readFileSync(f,"utf8"));if(Object.hasOwn(j,id)){delete j[id];fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n");}' "$IG_SOURCES" "$IG_KEEP_REMOVED"
}

# 退避した版へ戻す。IG_RESTORE_OK=1 は「全部戻せた」。動いたかどうかに関わらず 1 を返す（更新は失敗）
ig_rollback() {
  IG_RESTORE_OK=0
  if [ "$IG_HAD_PREV" != 1 ] || [ ! -f "$IG_DIR/manifest" ]; then
    echo "NG intake：戻す先が無い（初めての install）。journalctl -u $IG_UNIT を Claude Code に伝えてください" >&2
    return 1
  fi
  echo "WARN intake：新しい版が確かめに通らなかったので、前の版へ戻します（${IG_DIR}）" >&2
  systemctl stop "$IG_UNIT" || true
  local state name src bad=0
  while IFS=$'\t' read -r state name; do
    src="$(ig_files | awk -F'\t' -v n="$name" '$2 == n { print $1 }')"
    [ -n "$src" ] || { bad=1; continue; }
    if [ "$state" = present ]; then
      cp -p "$IG_DIR/$name" "$src" || { echo "NG intake：${name} を戻せませんでした" >&2; bad=1; }
    else
      rm -f "$src" || { echo "NG intake：前は無かった ${name} を消せませんでした" >&2; bad=1; }
    fi
  done < "$IG_DIR/manifest"
  if [ -n "$IG_KEEP_REMOVED" ] && ! ig_drop_removed; then
    # 外す（鍵の失効）は閉じる側に倒す：外せないまま起こすと漏れた鍵が生き返る＝受け口を止めたままにする（再監査 N2）
    echo "NG intake：外す bot（${IG_KEEP_REMOVED}）を戻した許可の設定から外せませんでした。鍵を生き返らせないよう、受け口は止めたままです（${IG_SOURCES} から ${IG_KEEP_REMOVED} を外してから受け口を起動）" >&2
    systemctl daemon-reload || true
    return 1
  fi
  systemctl daemon-reload || bad=1
  systemctl start "$IG_UNIT" || true
  [ "$bad" = 0 ] && IG_RESTORE_OK=1
  local saved="$IG_EXPECT_RESTART"
  IG_EXPECT_RESTART=0
  if ig_verify; then
    if [ "$bad" = 0 ]; then
      echo "NG intake：新しい版は動かなかった。前の版（本体・許可の設定・unit）へ戻し、前の版は動いています${IG_KEEP_REMOVED:+（外す bot ${IG_KEEP_REMOVED} は外したまま）}。預かった依頼・結果・鍵は変えていません" >&2
    else
      echo "NG intake：前の版へ戻す途中で一部の file を戻せませんでした（受け口は動いていますが、版が混ざっています）。上の NG の行と ${IG_DIR} を Claude Code に伝えてください" >&2
    fi
  else
    echo "NG intake：前の版へ戻しましたが動いていません（systemctl status $IG_UNIT と journalctl -u $IG_UNIT を Claude Code に伝えてください）" >&2
  fi
  IG_EXPECT_RESTART="$saved"
  return 1
}
