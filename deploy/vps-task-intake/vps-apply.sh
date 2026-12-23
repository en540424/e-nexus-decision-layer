#!/bin/bash
# VPS の 1 回の保守（2026-11-11・MA-24）。**Mac の connect-from-mac.sh が ssh で呼ぶ**（root。Human が ssh を始める）。単独でも動く。
#   bash vps-apply.sh [--heartbeat] [--intake] [--source <id> --intents <a.b,c.d> [--businesses <b1,b2>]] [--remove-source <id>] [--handoff-dir <dir>] [--handoff-owner <user>]
#   --remove-source  使わなくなった bot の source を外す（2026-12-04・Grok Bot の解約）。鍵の hash を sources から消して受け口を再起動＝その鍵は 401。
#                無ければ何もしない。--source と同じ id は不可（足して外すことはしない）
#   --approval-key  承認の署名の鍵を VPS で作って受け口に渡す（2026-12-23・--intake と一緒に。1 回だけ作る）。公開鍵は「APPROVAL_PUBLIC_KEY <base64>」の行で出る。
#                Mac の Task Hub を先に新しい版にする。失敗の時は drop-in ごと前の版へ戻る（作った鍵の file は残る・使われない）
#   --businesses その bot が出せる business（2026-11-13・Mac の config と 2 重）。登録済みの bot は intents・businesses だけ替える（鍵は作り直さない）。
#                省くと今の businesses のまま（制限を黙って外さない）。外す時だけ --businesses all
#
#   --heartbeat  生存信号の受け側（/opt/e-nexus-heartbeat/receiver.mjs）を同梱の版へ入れ替える。同じなら何もしない。
#                前の版と state を /var/lib/e-nexus-maint/<時刻>/ へ写し、再起動の後に active・listening でなければ自動で前の版へ戻す。
#   --intake     Task Hub の受け口を入れる（install.sh。何度流しても同じ）。新しい channel の鍵は handoff の file へ（画面に出さない）
#                2026-12-07：受け口を触る回（--intake・--source・--remove-source）は、変える前に本体・許可の設定・unit を /var/lib/e-nexus-maint/<時刻>/intake/ へ写し、
#                失敗（install・set-scope・add-source・remove-source・最後の確かめ）なら自動で前の版へ戻す（intake-guard.sh）。預かった依頼・結果・鍵は戻さない（変えない）
#   --source     bot の Bearer 鍵を作る（既にあれば作り直さない＝Mac の Keychain の鍵がそのまま使える）。鍵は handoff の file へ
#   --handoff-dir  鍵を書くフォルダ（既定：ssh した user の home の .e-nexus-handoff）。0700・owner は --handoff-owner。Mac が取って消す
#
# 変えないもの：既存の service（n8n・Twilio 系・cloudflared・tailscaled・docker・Product Hub）・cloudflared の設定・firewall・package。
# 既存の service の PID を前後で比べ、変わっていれば NG と言う。一括の再起動はしない（再起動するのは e-nexus-heartbeat と e-nexus-task-intake だけ）。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$HERE/../.." && pwd)"
[ "$(id -u)" = 0 ] || { echo "NG root で実行してください" >&2; exit 2; }

do_hb=0; do_intake=0; approval_key=; source_id=; intents=; businesses=; remove_id=; handoff_dir=; handoff_owner="${SUDO_USER:-root}"
while [ $# -gt 0 ]; do
  case "$1" in
    --heartbeat) do_hb=1; shift ;;
    --intake) do_intake=1; shift ;;
    --approval-key) approval_key=1; shift ;;
    --source) source_id="${2:-}"; shift 2 ;;
    --intents) intents="${2:-}"; shift 2 ;;
    --businesses) businesses="${2:-}"; shift 2 ;;
    --remove-source) remove_id="${2:-}"; shift 2 ;;
    --handoff-dir) handoff_dir="${2:-}"; shift 2 ;;
    --handoff-owner) handoff_owner="${2:-}"; shift 2 ;;
    *) echo "NG 知らない引数：$1" >&2; exit 2 ;;
  esac
done
[ -z "$source_id" ] || [[ "$source_id" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { echo "NG --source の形" >&2; exit 2; }
[ -z "$source_id" ] || [ -n "$intents" ] || { echo "NG --source には --intents が要ります（無いと VPS 側で全部の intent を通す）" >&2; exit 2; }
[ -z "$remove_id" ] || [[ "$remove_id" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { echo "NG --remove-source の形" >&2; exit 2; }
[ -z "$remove_id" ] || [ "$remove_id" != "$source_id" ] || { echo "NG --source と --remove-source が同じ" >&2; exit 2; }
[ -z "$intents" ] || [[ "$intents" =~ ^[a-z0-9][a-z0-9.*-]*(,[a-z0-9][a-z0-9.*-]*){0,30}$ ]] || { echo "NG --intents の形" >&2; exit 2; }
[ -z "$businesses" ] || [ "$businesses" = all ] || [[ "$businesses" =~ ^[a-z0-9][a-z0-9-]{0,62}(,[a-z0-9][a-z0-9-]{0,62}){0,19}$ ]] || { echo "NG --businesses の形" >&2; exit 2; }
[ -z "$approval_key" ] || [ "$do_intake" = 1 ] || { echo "NG --approval-key は --intake と一緒に" >&2; exit 2; }
id "$handoff_owner" >/dev/null 2>&1 || { echo "NG --handoff-owner の user が無い" >&2; exit 2; }
owner_home="$(getent passwd "$handoff_owner" | cut -d: -f6)"
handoff_dir="${handoff_dir:-$owner_home/.e-nexus-handoff}"

WATCHED="en-product-hub audio-processor cloudflared tailscaled docker"
pids() { for s in $WATCHED; do printf '%s=%s ' "$s" "$(systemctl show -p MainPID --value "$s" 2>/dev/null || echo none)"; done; }
# 動いている container の名前と起動時刻（n8n など。再起動すれば StartedAt が変わる）
containers() { if command -v docker >/dev/null; then ids="$(docker ps -q 2>/dev/null || true)"; [ -z "$ids" ] || docker inspect -f '{{.Name}}={{.State.StartedAt}}' $ids 2>/dev/null | sort | tr '\n' ' '; fi; true; }
BEFORE="$(pids)"; BEFORE_C="$(containers)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
MAINT_ROOT="${IG_MAINT_ROOT:-/var/lib/e-nexus-maint}"
MAINT="$MAINT_ROOT/$STAMP"
# 受け口の退避と自動の戻し（2026-12-07・intake-guard.sh）：受け口を触る回は、変える前に本体・許可の設定・unit を $MAINT/intake へ写し、
# install・set-scope・add-source・remove-source・鍵の file の持ち主の設定か最後の確かめが失敗・中断（Ctrl-C）したら前の版へ戻す（預かった依頼・結果・鍵は戻さない＝変えない）
. "$HERE/intake-guard.sh"
# 同時に 2 つの保守を動かさない（2026-12-07 監査 8）
install -d -m 0700 "$MAINT_ROOT"
exec 9>"$MAINT_ROOT/.lock"
if command -v flock >/dev/null; then flock -n 9 || { echo "NG 別の保守が動いています（終わってからもう一度）" >&2; exit 1; }; else echo "WARN flock が無い（同時の実行の確かめなし）"; fi
new_bot=
IG_CHANGED=0
IG_LOGGED=0
IG_TEED=0
intake_fail() { # $1=何で失敗したか
  # 戻しの途中は中断させない（2 度目の Ctrl-C・切断で cp や systemctl が途中で死ぬと版が混ざったまま止まる・再監査 N1・N3）：
  # 信号は無視（子の cp・systemctl・curl にも継ぐ）・途中の失敗で抜けない（最後に必ず exit 1）・出力は画面と $MAINT/apply.log の両方へ（切断の後も残る）
  # PIPE も無視（ssh の -t が無く読み手が消えても echo で死なない・再監査 R4）。既に切断で log へ出している時は tee しない（2 重の行・R1）
  set +e
  trap '' INT TERM HUP PIPE
  local tee_opt=
  tee --version >/dev/null 2>&1 && tee_opt=--output-error=warn # GNU（VPS）：画面へ書けなくても log へは書き続ける
  if [ -d "$MAINT" ] && [ "$IG_LOGGED" != 1 ]; then exec > >(tee -a $tee_opt "$MAINT/apply.log") 2>&1; IG_TEED=1; fi
  echo "NG intake：$1（前の版へ戻します。戻しの途中は中断できません）" >&2
  if [ "$IG_CHANGED" = 1 ]; then ig_rollback || true; else echo "NG intake：受け口はまだ変えていない（戻す物なし）" >&2; fi
  if [ -n "$new_bot" ]; then
    # この回で作った bot の鍵：許可の設定を戻せた時だけ無効＝消す。戻せなかった時は鍵が生きているかもしれないので残して知らせる
    if [ "$IG_RESTORE_OK" = 1 ]; then rm -f "$new_bot"; else echo "WARN intake：作った bot の鍵の受け渡しの file を残しています（${new_bot}・許可の設定を戻せなかった）" >&2; fi
  fi
  # tee に最後の行まで書かせてから終わる（画面に最後の行が出ないまま ssh が閉じない・再監査 R3）
  if [ "$IG_TEED" = 1 ]; then exec >&- 2>&-; wait 2>/dev/null; fi
  exit 1
}

if [ "$do_intake" = 1 ] || [ -n "$source_id" ]; then
  # 受け渡しの場所（symlink はたどらない・root が他人の場所へ書かない）
  [ ! -L "$handoff_dir" ] || { echo "NG $handoff_dir が symlink" >&2; exit 1; }
  install -d -m 0700 -o "$handoff_owner" "$handoff_dir"
  [ "$(stat -c %U "$handoff_dir")" = "$handoff_owner" ] && [ ! -L "$handoff_dir" ] || { echo "NG $handoff_dir の持ち主" >&2; exit 1; }
fi

# ── A. heartbeat ─────────────────────────────────────────────
if [ "$do_hb" = 1 ]; then
  HB_UNIT=e-nexus-heartbeat
  NEW="$SRC/deploy/vps-heartbeat/receiver.mjs"
  CUR=/opt/e-nexus-heartbeat/receiver.mjs
  [ -f "$CUR" ] || { echo "NG heartbeat：$CUR が無い（入っていない VPS。何も変えていません）" >&2; exit 1; }
  if cmp -s "$NEW" "$CUR"; then
    echo "OK heartbeat：同じ版（入れ替えなし）"
  else
    install -d -m 0700 "$MAINT"
    cp -p "$CUR" "$MAINT/receiver.prev.mjs"
    [ -f /var/lib/e-nexus-heartbeat/state.json ] && cp -p /var/lib/e-nexus-heartbeat/state.json "$MAINT/state.prev.json"
    /usr/bin/node --check "$NEW" || { echo "NG heartbeat：新しい版の構文（何も変えていません）" >&2; exit 1; }
    # 起きたか：active で、再起動の後の journal に listening が出て、8 秒後も同じ pid で active（すぐ落ちる版を通さない）
    started_ok() { # $1=journal の起点
      local log pid
      sleep 3
      systemctl is-active --quiet "$HB_UNIT" || return 1
      pid="$(systemctl show -p MainPID --value "$HB_UNIT")"
      sleep 5
      systemctl is-active --quiet "$HB_UNIT" || return 1
      [ "$(systemctl show -p MainPID --value "$HB_UNIT")" = "$pid" ] || return 1
      log="$(journalctl -u "$HB_UNIT" --since "$1" --no-pager -o cat 2>/dev/null || true)"  # pipe の途中で grep が抜けて SIGPIPE にならないよう先に取る
      case "$log" in *listening*) return 0 ;; *) return 1 ;; esac
    }
    since="@$(date +%s)"
    install -m 0644 "$NEW" "$CUR"
    systemctl restart "$HB_UNIT"
    if started_ok "$since"; then
      echo "OK heartbeat：入れ替えて動いています（前の版：${MAINT}）"
    else
      systemctl stop "$HB_UNIT" || true
      install -m 0644 "$MAINT/receiver.prev.mjs" "$CUR"
      [ ! -f "$MAINT/state.prev.json" ] || cp -p "$MAINT/state.prev.json" /var/lib/e-nexus-heartbeat/state.json  # cp -p で持ち主・mode も前のまま
      since="@$(date +%s)"
      systemctl start "$HB_UNIT"
      if started_ok "$since"; then
        echo "NG heartbeat：新しい版が起きなかったので前の版と state へ戻しました（前の版は動いています）" >&2
      else
        echo "NG heartbeat：前の版へ戻しましたが動いていません（systemctl status $HB_UNIT を Claude Code に伝えてください）" >&2
      fi
      exit 1
    fi
  fi
fi

# ── B. task intake ───────────────────────────────────────────
if [ "$do_intake" = 1 ] || [ -n "$source_id" ] || [ -n "$remove_id" ]; then
  install -d -m 0700 "$MAINT"
  ig_backup "$MAINT" || { echo "NG intake の退避ができませんでした（受け口は何も変えていません）" >&2; exit 1; }
  # 中断：接続が切れても（HUP）続ける（出力は $MAINT/apply.log へ）・Ctrl-C（INT）・TERM は前の版へ戻して止める（2026-12-07 監査 3）
  trap 'exec >>"$MAINT/apply.log" 2>&1; IG_LOGGED=1; echo "WARN 接続が切れたので、続きの出力は $MAINT/apply.log へ"' HUP
  trap 'intake_fail "中断されました"' INT TERM
fi
if [ "$do_intake" = 1 ]; then
  ch_out="$handoff_dir/channel.key"
  # 受け口がまだ無い時だけ前の受け渡しの file を消す（前の回が途中で止まり、Mac がまだ取っていない鍵を消さない）
  [ -f "$IG_ENV" ] || rm -f "$ch_out"
  IG_CHANGED=1; IG_EXPECT_RESTART=1
  TASK_INTAKE_APPROVAL_KEY="$approval_key" TASK_INTAKE_KEY_OUT="$ch_out" bash "$SRC/deploy/vps-task-intake/install.sh" || intake_fail "install.sh が失敗しました"
  if [ -f "$ch_out" ]; then { chown "$handoff_owner" "$ch_out" && chmod 0600 "$ch_out"; } || intake_fail "channel の鍵の file の持ち主・mode を設定できませんでした"; fi
  if [ -f "$ch_out" ]; then echo "OK intake：channel の鍵は受け渡しの file にある（Mac が取る）"; else echo "OK intake：channel の鍵は前からある（新しく作っていない＝Mac の Keychain の鍵をそのまま使う）"; fi
fi
if [ -n "$source_id" ]; then
  [ -f "$IG_SOURCES" ] || { echo "NG source：受け口が入っていない（--intake を先に）" >&2; exit 1; }
  # 入っている受け口が同梱の版と同じ時だけ（古い版は TASK_INTAKE_KEY_OUT を知らず、鍵を画面に出す）
  cmp -s "$SRC/deploy/vps-task-intake/intake.mjs" "$IG_APP/deploy/vps-task-intake/intake.mjs" || { [ "$IG_CHANGED" = 1 ] && intake_fail "入れた受け口が同梱の版と違います"; echo "NG source：入っている受け口が古い版（--intake も付けて入れ直す。鍵は作っていません）" >&2; exit 1; }
  if "$IG_NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Object.hasOwn(j,process.argv[2])?0:1)' "$IG_SOURCES" "$source_id"; then
    echo "OK source：$source_id は登録済み（鍵は作り直さない。前の回の受け渡しの file があれば Mac が取る。替える時は install.sh remove-source $source_id の後にもう一度）"
    # intents・businesses は今の指定に揃える（鍵は変えない・2026-11-13）
    IG_CHANGED=1; IG_EXPECT_RESTART=1
    { bash "$SRC/deploy/vps-task-intake/install.sh" set-scope "$source_id" "$intents" "${businesses:-keep}" | sed 's/^/OK source：/'; } || intake_fail "set-scope が失敗しました"
  else
    bot_out="$handoff_dir/bot-$source_id.key"
    rm -f "$bot_out"  # source が無い＝この file は無効（前の回の残り）
    new_bot="$bot_out"
    IG_CHANGED=1; IG_EXPECT_RESTART=1
    TASK_INTAKE_KEY_OUT="$bot_out" bash "$SRC/deploy/vps-task-intake/install.sh" add-source "$source_id" "$intents" "${businesses:-keep}" || intake_fail "add-source が失敗しました"
    { chown "$handoff_owner" "$bot_out" && chmod 0600 "$bot_out"; } || intake_fail "bot の鍵の file の持ち主・mode を設定できませんでした"
  fi
fi

if [ -n "$remove_id" ]; then
  [ -f "$IG_SOURCES" ] || { echo "NG remove-source：受け口が入っていない" >&2; exit 1; }
  if "$IG_NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Object.hasOwn(j,process.argv[2])?0:1)' "$IG_SOURCES" "$remove_id"; then
    # 失敗して戻す時も、この bot は戻した許可の設定から外したままにする（漏れた鍵を生き返らせない・2026-12-07 監査 2）
    IG_KEEP_REMOVED="$remove_id"
    IG_CHANGED=1; IG_EXPECT_RESTART=1
    { bash "$SRC/deploy/vps-task-intake/install.sh" remove-source "$remove_id" | sed 's/^/OK remove-source：/'; } || intake_fail "remove-source が失敗しました"
  else
    echo "OK remove-source：$remove_id は登録されていない（何もしていない）"
  fi
fi

# 受け口の最後の確かめ（active・同じ PID・再起動したなら前と違う PID・鍵なしの 401／404）。通らなければ前の版へ戻す（既存の service の比べより先に＝壊れた受け口を残さない）
# add-source・set-scope・remove-source は再起動の直後に戻る（起動を待たない）ので、待ち受けるまで最大 20 回待つ（2026-12-04：000 の誤った NG）
# 何も変えなかった回（登録されていない bot の remove だけ等）は確かめも戻しもしない（前からの不調を「新しい版の失敗」と言わない・監査 7）
if [ "$IG_CHANGED" = 1 ]; then
  ig_verify || intake_fail "更新の後の確かめに通りませんでした"
  if [ "$IG_HAD_PREV" = 1 ]; then echo "OK intake：新しい版が動いています（前の版の退避：${IG_DIR}）"; else echo "OK intake：動いています（初めての install・退避なし）"; fi
fi
trap - INT TERM
AFTER="$(pids)"; AFTER_C="$(containers)"
[ "$BEFORE" = "$AFTER" ] || { echo "NG 既存の service の PID が変わりました：$BEFORE → $AFTER" >&2; exit 1; }
[ "$BEFORE_C" = "$AFTER_C" ] || { echo "NG container の一覧が変わりました" >&2; exit 1; }
echo "OK 既存の service と container は変わっていません"
echo "RESULT OK"
