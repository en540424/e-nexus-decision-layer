#!/bin/bash
# 決まった直しの道を、Mac mini と VPS に 1 回で入れる（docs/repair.md・2026-12-23）。
# **Human が Mac mini の Terminal で実行する**（sudo と、何でもできる VPS の鍵を使うため）。AI は実行しない。何度流しても同じ。
#   bash setup.sh --ssh root@<VPS> --identity <鍵の file> --kit <電話 AI kit の clone> --config <Task Hub の config.json> \
#        --source <bot> --businesses <VPS で bot に許す business> --fix-business <直しに使う business> --state <記録の folder> \
#        --hub <本番の Task Hub が動いている checkout>（この repo と同じ所か、同じ commit で scripts/・policies/ がきれいな所）
#   bash setup.sh --uninstall --config <…> --source <bot> --state <…>     Mac の側を外す（VPS の側は README）
# 聞くこと：最初に全部（Cloudflare の値・Duet の鍵の作り直し）→ 変わる物の一覧 → y → Mac の password 1 回 → VPS の鍵の passphrase 1 回。
# VPS への接続は 1 本だけ。使い回しの socket は作らず、agent も使わない（docs/repair.md §8-3）。
# 秘密の値は、画面・log・引数・Git に出さない。最後の行は RESULT OK か RESULT NG <理由>。
set -u
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=en_US.UTF-8 GIT_TERMINAL_PROMPT=0   # git が裏で名前や password を聞いて止まらないように
unset CDPATH GIT_DIR GIT_WORK_TREE NODE_OPTIONS SSH_AUTH_SOCK

REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
NODE=/usr/local/bin/node
FIX_USER=enexus-fixer
FIX_HOME=/var/e-nexus-fixer
BASE=/usr/local/libexec/e-nexus-fixer
SUDOERS=/etc/sudoers.d/e-nexus-fixer
LINE="enexus ALL=(${FIX_USER}) NOPASSWD: ${BASE}/fix-op \"\""
MANAGED_DIR="/Library/Application Support/ClaudeCode"
MANAGED="${MANAGED_DIR}/managed-settings.json"
WORKFLOWS="phone-ai-reception phone-ai-recording discord-phonebook-interactions"   # AI の直せる kit からは読まない
LOCAL_SCREEN=15678
CONNECTOR_NAME="E-nexus MCP"   # 名前を変えると Claude Code の側の禁止（deny）が外れる

SSH_TARGET=; IDENTITY=; KIT=; CONFIG=; SOURCE=; BUSINESSES=; FIX_BUSINESS=; STATE=; HUB=; MODE=install
usage() { echo "貼った 1 行が途中で切れているか、形が違います（まだ何も変えていません）"; echo "RESULT NG usage"; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --ssh) SSH_TARGET="${2:-}"; shift 2 || usage ;;
    --identity) IDENTITY="${2:-}"; shift 2 || usage ;;
    --kit) KIT="${2:-}"; shift 2 || usage ;;
    --config) CONFIG="${2:-}"; shift 2 || usage ;;
    --source) SOURCE="${2:-}"; shift 2 || usage ;;
    --businesses) BUSINESSES="${2:-}"; shift 2 || usage ;;
    --fix-business) FIX_BUSINESS="${2:-}"; shift 2 || usage ;;
    --state) STATE="${2:-}"; shift 2 || usage ;;
    --hub) HUB="${2:-}"; shift 2 || usage ;;
    --uninstall) MODE=uninstall; shift ;;
    *) echo "知らない引数：$1" >&2; usage ;;
  esac
done

# 後で cd / するので、相対の path は今の folder からの絶対の path にする
for v in IDENTITY KIT CONFIG STATE HUB; do [ -z "${!v}" ] || case "${!v}" in /*) ;; *) printf -v "$v" '%s' "${PWD}/${!v}" ;; esac; done

TMP="$(mktemp -d "${TMPDIR:-/tmp}/fixer-setup.XXXXXX")" || exit 1
KEEP_PID=; SSH_PID=; FILTER_PID=; CHANGED=0; DONE_=0; CLIP=0; ENABLING=0
# 承認の窓口が止まっている（かもしれない）時は 1。印は記録の folder に残し、次の回が読む（秘密は入れない）
MAYBE_PAUSED=0; [ -z "${STATE}" ] || [ ! -e "${STATE}/approvals-stopped" ] || MAYBE_PAUSED=1
stopped() { MAYBE_PAUSED="$1"; if [ "$1" = 1 ]; then : >"${STATE}/approvals-stopped"; else rm -f "${STATE}/approvals-stopped"; fi; }
say_stopped() { [ "${MAYBE_PAUSED}" = 0 ] || echo "承認は止めたままです。同じ 1 行をもう一度流すと、ここから続けられます"; }
TTY_STATE=; [ ! -t 0 ] || TTY_STATE="$(stty -g 2>/dev/null)"
LOG="${STATE:-$TMP}/setup.log"
cleanup() {
  exec 4>&- 2>/dev/null
  [ -z "${SSH_PID}" ] || kill "${SSH_PID}" 2>/dev/null
  [ -z "${KEEP_PID}" ] || kill "${KEEP_PID}" 2>/dev/null
  [ -z "${FILTER_PID}" ] || kill "${FILTER_PID}" 2>/dev/null
  [ "${CLIP}" = 0 ] || printf '' | pbcopy 2>/dev/null   # 鍵を copy したまま終わらない
  [ -z "${TTY_STATE}" ] || stty "${TTY_STATE}" 2>/dev/null   # 見えない入力の途中で止めても、画面の文字が消えたままにならない
  if [ "${ENABLING}" = 1 ] && [ -e "${SUDOERS}" ]; then echo "WARN 確かめの途中で止まりました。次の 1 行を実行してください：sudo rm ${SUDOERS}"; fi
  sudo -k 2>/dev/null
  rm -rf "${TMP}"
  [ "${DONE_}" = 1 ] || { say_stopped; echo "RESULT NG unexpected"; }
}
trap cleanup EXIT
trap 'log "NG interrupted"; record ng interrupted; DONE_=1; echo; say_stopped; echo "RESULT NG interrupted"; exit 1' INT TERM HUP
trap '' PIPE
say() { printf '%s\n' "$*"; }
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >>"${LOG}" 2>/dev/null; }
record() { # Claude Code が後で読む結果（秘密なし）
  [ -n "${STATE}" ] && printf '{"v":1,"at":"%s","result":"%s","reason":"%s","version":"%s","vps":"%s","phone":"%s","paused":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "${VERSION:-}" "${VPS_STATE:-}" "${PHONE_STATE:-}" "${MAYBE_PAUSED}" 2>/dev/null >"${STATE}/last.json"
}
ng() {
  log "NG $1"; record ng "$1"
  say ""
  [ -z "${2:-}" ] || say "$2"
  if [ "${CHANGED}" = 0 ]; then say "（まだ何も変えていません）"; else say "（途中まで入っています。害はありません。直してから、同じ 1 行をもう一度流せば続きから進みます）"; fi
  say_stopped
  DONE_=1
  say "RESULT NG $1"
  exit 1
}
ask() { local a; read -r -p "$1 [y/N] " a; case "$a" in y|Y|yes|ｙ|Ｙ) return 0 ;; *) return 1 ;; esac; }   # 日本語入力のままの全角も y
# macOS の正規表現は回数の指定が 255 まで（{8,1000} は何にも当たらない）。字の種類と長さは分けて見る
secret() { # $1=変数の名前 $2=聞く文 $3=使える字（ERE） $4=最短 $5=最長
  local v
  while :; do
    read -r -s -p "$2：" v; echo
    v="${v//[[:space:]]/}"
    [ -n "$v" ] || return 1
    if [[ "$v" =~ $3 ]] && [ "${#v}" -ge "$4" ] && [ "${#v}" -le "$5" ]; then printf -v "$1" '%s' "$v"; return 0; fi
    say "  形が違います（値は出しません）。もう一度貼るか、そのまま Enter で飛ばします"
  done
}

[ "$(uname -s)" = Darwin ] || ng not_darwin "Mac mini の Terminal で実行してください"
[ "$(id -un)" = enexus ] || ng not_enexus_user "ふだんのユーザー（enexus）で実行してください"
[ -t 0 ] && [ -t 1 ] || ng no_tty "Terminal で直接実行してください"
[ -x "${NODE}" ] || ng no_node "${NODE} がありません"
[ -n "${STATE}" ] && [ -d "$(dirname "${STATE}")" ] || ng no_state "--state がありません"
[ -f "${CONFIG}" ] || ng no_config "Task Hub の設定がありません"
[[ "${SOURCE}" =~ ^[a-z0-9][a-z0-9-]{0,47}$ ]] || ng bad_source "--source の形"
mkdir -p "${STATE}" || ng no_state "記録の folder を作れません"
log "start ${MODE}"

# Task Hub の設定を 1 か所だけ変える。$1=add|remove。控えを取り、検査を通る形だけ書く
edit_config() {
  local backup
  backup="$(dirname "${CONFIG}")/config.before-fixer-$1-$(date -u +%Y%m%dT%H%M%S).json"
  cp -p "${CONFIG}" "${backup}" || return 1
  MODE_="$1" CONFIG="${CONFIG}" REPO="${REPO}" SOURCE="${SOURCE}" BUSINESS="${FIX_BUSINESS}" KIT="${KIT}" "${NODE}" --input-type=module -e '
import { readFileSync, renameSync, writeFileSync } from "node:fs";
const { loadLocalConfig, validateConfig } = await import(process.env.REPO + "/scripts/lib/task-hub/policy.mjs");
const { MODE_: mode, CONFIG: f, SOURCE: source, BUSINESS: business, KIT: kit } = process.env;
const c = JSON.parse(readFileSync(f, "utf8"));
const s = c.sources[source], names = ["fix.check", "fix.prepare"];
const lists = [[s, "intents"], ...Object.keys(s.business_intents ?? {}).map((b) => [s.business_intents, b])];
for (const [o, k] of lists) {
  if (!Array.isArray(o[k])) continue;
  o[k] = o[k].filter((x) => !names.includes(x));
  if (mode === "add" && (o === s || k === business)) o[k].push(...names);
}
if (mode === "add") c.fix = { kit_dir: kit }; else delete c.fix;
validateConfig(c);
writeFileSync(f + ".tmp", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
renameSync(f + ".tmp", f);
loadLocalConfig(f);
' || return 1
  say "OK Task Hub の設定（控え：$(basename "${backup}")）"
}

if [ "${MODE}" = uninstall ]; then
  say "Mac の側を外します："
  say "  ${SUDOERS}（Task Hub が実行役を呼べなくなる＝直しの道が閉じる）"
  say "  ${BASE}"
  say "  Task Hub の設定の fix.check・fix.prepare"
  say "残す物：user ${FIX_USER} と ${FIX_HOME}（鍵・前の状態の控え）。消し方は deploy/macos/fixer/README.md"
  ask "外しますか？" || ng cancelled "止めました"
  sudo -v || ng sudo_failed "sudo が通りません"
  CHANGED=1
  sudo rm -f "${SUDOERS}" "${SUDOERS}.new" || ng uninstall_sudoers "sudoers を消せません"
  sudo rm -rf "${BASE}" "${BASE}.new" "${BASE}.prev" || ng uninstall_files "実行役を消せません"
  edit_config remove || ng config_failed "Task Hub の設定を変えられません"
  log "uninstalled"; record ok uninstalled
  DONE_=1
  say "RESULT OK"
  exit 0
fi

# ── 1. 変える前の確かめ ──────────────────────────────
[[ "${SSH_TARGET}" =~ ^root@([A-Za-z0-9][A-Za-z0-9.:-]*)$ ]] || ng bad_ssh "--ssh root@<VPS> の形"
VPS_HOST="${BASH_REMATCH[1]}"
[ -f "${IDENTITY}" ] || ng no_identity "VPS の鍵の file がありません"
[ -d "${KIT}" ] || ng no_kit "電話 AI の kit がありません"
[[ "${BUSINESSES}" =~ ^[a-z0-9,-]+$ ]] && [[ "${FIX_BUSINESS}" =~ ^[a-z0-9-]+$ ]] || ng bad_business "--businesses・--fix-business の形"

GIT_PATHS="scripts deploy policies/task-hub policies/safety"
# shellcheck disable=SC2086
[ -z "$(git -C "${REPO}" status --porcelain -- ${GIT_PATHS})" ] || ng uncommitted_changes "入れる物に commit していない変更があります"
HEAD_SHA="$(git -C "${REPO}" rev-parse HEAD)" || ng not_git "repo を読めません"
[ -z "$(git -C "${KIT}" status --porcelain)" ] || ng kit_uncommitted "電話 AI の kit に commit していない変更があります"
KIT_SHA="$(git -C "${KIT}" rev-parse HEAD)" || ng not_git "kit を読めません"
same_as_github() { # $1=folder $2=branch
  git -C "$1" fetch --quiet origin "$2" >/dev/null 2>&1 || { say "WARN GitHub に繋がらないので、最新かの確かめを飛ばします"; return 0; }
  [ "$(git -C "$1" rev-parse HEAD)" = "$(git -C "$1" rev-parse "origin/$2")" ]
}
same_as_github "${REPO}" master || ng repo_not_latest "作業フォルダが GitHub の最新と違います"
same_as_github "${KIT}" main || ng kit_not_latest "電話 AI の kit が GitHub の最新と違います"
# 本番の Task Hub が、署名つきの承認を受けられる版で動いていること（VPS が署名を始める前に）
hub_same() {
  local hub repo st
  hub="$(cd "${HUB:-/nonexistent}" 2>/dev/null && pwd -P)" || return 1
  repo="$(cd "${REPO}" && pwd -P)"
  [ "${hub}" != "${repo}" ] || return 0
  [ "$(git -C "${hub}" rev-parse HEAD 2>/dev/null)" = "${HEAD_SHA}" ] || return 1
  st="$(git -C "${hub}" status --porcelain -- scripts policies 2>/dev/null)" && [ -z "${st}" ]
}
hub_same || ng hub_not_same "本番の Task Hub が動いているフォルダ（--hub）が、この版と同じではありません。Claude Code に伝えてください"

# root が使う物までの道を、root 以外が書けないこと
for d in /usr /usr/local /usr/local/bin /usr/local/libexec /private/var "${NODE}"; do
  [ "$d" != /usr/local/libexec ] || [ -e "$d" ] || [ -L "$d" ] || continue   # 無ければ後で root が作る
  [ -L "$d" ] && ng "chain_symlink" "$d が link です"
  [ "$(stat -f %u "$d")" = 0 ] || ng chain_not_root "$d の持ち主が root ではありません"
  case "$(stat -f %Lp "$d")" in *[2367][0-7]|*[0-7][2367]) ng chain_writable "$d を root 以外が書けます" ;; esac
done

"${NODE}" "${REPO}/scripts/fixer-build.mjs" --kit "${KIT}" --out "${TMP}/build" >"${TMP}/build.out" 2>&1 || { sed 's/^/  /' "${TMP}/build.out"; ng build_failed "実行役を組み立てられません"; }
VERSION="$(sed -n 's/^version //p' "${TMP}/build.out")"
[[ "${VERSION}" =~ ^[0-9a-f]{64}$ ]] || ng build_failed "実行役の版が分かりません"

read_config() { SOURCE="${SOURCE}" "${NODE}" -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=c.sources[process.env.SOURCE];const v={intents:[...new Set([...s.intents,"fix.check","fix.prepare"])].join(","),channels:JSON.stringify(s.channels),card:String(c.card_approval?.enabled===true&&c.card_approval.sources.includes(process.env.SOURCE))};process.stdout.write(v[process.argv[2]])' "${CONFIG}" "$1"; }
INTENTS="$(read_config intents)" && CHANNELS="$(read_config channels)" || ng bad_config "Task Hub の設定を読めません"
[[ "${INTENTS}" =~ ^[a-z0-9.*,-]+$ ]] || ng bad_config "intents の形"
[ "$(printf '%s' "${INTENTS}" | tr ',' '\n' | grep -c .)" -le 31 ] || ng too_many_intents "Duet に許している intent が多すぎて、VPS の側が受け付けません（31 個まで）。Claude Code に伝えてください"
[ "$(read_config card)" = true ] || ng card_approval_off "Task Hub の確認カードでの承認が有効ではありません"

bot_key_present() { security find-generic-password -s "E-NEXUS/edl/task-intake-bot-${SOURCE}" -a e-nexus >/dev/null 2>&1; }
managed_ok() { [ -f "${MANAGED}" ] && "${NODE}" -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).permissions?.deny??[];const p=JSON.parse(require("fs").readFileSync(process.argv[2],"utf8")).permissions.deny;process.exit(p.every((x)=>d.includes(x))?0:1)' "${MANAGED}" "${REPO}/deploy/macos/claude-managed-settings.PROPOSAL.json" 2>/dev/null; }

# ── 2. 聞くこと（変える前に全部） ─────────────────────
say "決まった直しの道を入れます。先に 2 つ聞きます（分からなければ、そのまま Enter で飛ばせます。後から同じ 1 行で足せます）。"
say ""
say "［1］電話 AI の道（Cloudflare）"
CF_HOST=; CF_ID=; CF_SECRET=
if ask "  Cloudflare の手順（トークン・Access・WAF・ホスト名）は終わっていますか？"; then
  read -r -p "  足したホスト名（例の形：xxxx.example.com。分からなければ Enter で飛ばします）：" CF_HOST
  CF_HOST="$(printf '%s' "${CF_HOST}" | tr -d '[:space:]' | sed -e 's#^https://##' -e 's#/*$##' | tr 'A-Z' 'a-z')"
  if [ -n "${CF_HOST}" ]; then
    [[ "${CF_HOST}" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || ng bad_host "ホスト名の形が違います"
    secret CF_ID "  Client ID を貼る（画面には出ません）" '^[A-Za-z0-9._-]+$' 8 200 && secret CF_SECRET "  Client Secret を貼る（画面には出ません）" '^[!-~]+$' 8 1000 || { say "  値が無いので、電話 AI の道は今回は飛ばします"; CF_HOST=; }
  else say "  飛ばします"; fi
fi
WANT_API=0
if ask "  n8n の API キーも今作りますか？（Mac のブラウザで n8n にログインします。Windows は要りません）"; then WANT_API=1; fi
say ""
say "［2］Duet の鍵の作り直し（勧めます・ブラウザで 5 分）"
say "  今の Duet の鍵は、この Mac の Keychain にあり、AI のプログラムからも読めました。読めると、AI が自分で承認の窓口を呼べます。"
say "  下の一覧のとおり Keychain からは消しますが、前に写されていた時のために、鍵そのものを新しくします。"
say "  作り直すと、claude.ai のコネクタ「${CONNECTOR_NAME}」を消して足し直し、「常に確認」を入れ直す作業が要ります。その間、承認は止まります。"
if [ -e "${STATE}/rotation-unfinished" ]; then
  say "  前の回の作り直しが途中で終わっていて、新しい鍵はもう取り出せません。もう一度作り直してください（コネクタを新しい鍵で足し直せている時だけ N）。"
else
  say "  前の回で鍵は作り直していて「常に確認」だけが残っている時は、N（後で聞きます）。"
fi
ROTATE=0; URL=
if ask "  今、作り直しますか？"; then
  ROTATE=1
  URL="$(security find-generic-password -s E-NEXUS/edl/task-intake-url -a e-nexus -w 2>/dev/null)"
  [ -n "${URL}" ] || ng no_intake_url "受け口の URL が Keychain に無いので、作り直せません。Claude Code に伝えてください"
fi

# ── 3. 変わる物の一覧 ─────────────────────────────
say ""
say "── これから変わる物 ──────────────────"
say "版：decision-layer ${HEAD_SHA:0:12}／電話 AI の kit ${KIT_SHA:0:12}／実行役 ${VERSION:0:16}"
say "Mac mini"
if id "${FIX_USER}" >/dev/null 2>&1; then say "  ・user ${FIX_USER}：もうある"; else say "  ・新しい user ${FIX_USER}（ログインできない・隠し・管理者ではない）"; fi
say "  ・${FIX_HOME}：実行役だけが読める場所。直し専用の VPS の鍵と、中継の鍵をここで作る"
say "  ・${BASE}：実行役のプログラムと設定（root の持ち物＝AI は書けない）"
say "  ・${SUDOERS}：次の 1 行だけ（root にはならない・引数も許さない）"
say "      ${LINE}"
if managed_ok; then say "  ・Claude Code の禁止（承認の道具 2 つ）：もう入っている"; elif [ -f "${MANAGED}" ]; then say "  ・WARN ${MANAGED} がもうある。承認の道具の禁止が入っていないので、後で Claude Code と直す（今回は触らない）"; else say "  ・${MANAGED}：Claude Code が承認・却下の道具を呼べない決まり（2 行）"; fi
if bot_key_present; then say "  ・Keychain から Duet の鍵（task-intake-bot-${SOURCE}）を消す（Duet の側の鍵はそのまま動く）"; else say "  ・Keychain の Duet の鍵：もう無い"; fi
say "  ・Task Hub の設定：Duet から fix.check（調べる）・fix.prepare（準備）を使えるように（控えを残す）"
say "VPS（接続は 1 回だけ）"
say "  ・受け口：新しい版へ。承認の署名の鍵を VPS の中で作る。Duet の使い方の文に、直しとモデルの終了の決まりを足す"
say "  ・決まった直しの鍵：user e-nexus-fix。n8n の様子・起動し直し・箱の作り直しだけ。ほかの命令は動かない"
say "  ・n8n の中継：127.0.0.1:8798。決めた API だけを通す"
[ "${WANT_API}" = 0 ] || say "  ・n8n の API キーを、VPS の中継に渡す（Mac には保存しない。作る間だけ Mac を通る）"
[ "${ROTATE}" = 0 ] || say "  ・Duet の鍵を新しくする（途中でブラウザの作業を案内する）"
say "変わらない物：n8n の中身・電話 AI の動き・Mac と VPS のネットワークと Tailscale・FX の Windows・ほかの service"
say "───────────────────────────────"
say ""
say "知っておいてほしい危険（これは仕組みでは塞げません）"
say "  この Mac には、あなたの Claude のログインがあります。悪いプログラムがこの Mac で動くと、そのログインで、あなたが押さなくても承認の窓口を呼べる可能性があります（準備の plan も自分で作れます）。"
say "  できてしまうこと：n8n の起動し直しと箱の作り直し（1 時間に 4 回・1 日に 10 回まで。その間、電話の受付が数分ずつ止まる）・電話 AI の会社名やモデルなど決めた値の書き換え・前の状態へ戻すこと。前からある承認カード（Claude Code の開始など）も同じです。サーバーを自由に操作することはできません。"
say "  悪いプログラムにも効く守り：決めた操作だけ・回数の上限・結果の記録。Claude の中の AI にだけ効く守り：Claude Code の禁止・コネクタの「常に確認」。"
say "  この準備の間は、もし悪いプログラムがもう動いていると、入れる物をすり替えられる可能性があります。"
say "  もっと固くする方法（電話の認証アプリの 6 桁を足す など）は、後から選べます。"
say ""
ask "この危険も分かった上で、この内容で進めますか？（このあと Mac の password と、VPS の鍵の passphrase を 1 回ずつ聞きます）" || ng cancelled "止めました"

# ── 4. Mac：user・鍵 ─────────────────────────────
cd / || ng cd_failed ""
sudo -v || ng sudo_failed "sudo が通りません"
# 1 秒ごとに眠る（長い sleep は、止めた後も裏に残る）
( n=0; while kill -0 $$ 2>/dev/null; do [ $((n % 50)) != 0 ] || sudo -n -v 2>/dev/null; n=$((n + 1)); sleep 1; done ) & KEEP_PID=$!
CHANGED=1
if ! id "${FIX_USER}" >/dev/null 2>&1; then
  used=" $(dscl . -list /Users UniqueID | awk '{print $2}' | tr '\n' ' ') "
  uid=
  for u in $(seq 540 599); do case "${used}" in *" $u "*) ;; *) uid=$u; break ;; esac; done
  [ -n "${uid}" ] || ng no_uid "空いている番号がありません"
  sudo dscl . -create "/Users/${FIX_USER}" || ng user_failed "user を作れません。「Terminal がコンピュータを管理することを求めています」と出たら許可してから、もう一度流してください"
  for kv in "UserShell /usr/bin/false" "UniqueID ${uid}" "PrimaryGroupID 20" "NFSHomeDirectory ${FIX_HOME}" "IsHidden 1" "Password *"; do
    set -f; sudo dscl . -create "/Users/${FIX_USER}" ${kv} || { set +f; sudo dscl . -delete "/Users/${FIX_USER}" 2>/dev/null; ng user_failed "user の設定（${kv%% *}）が断られました。「Terminal がコンピュータを管理することを求めています」と出たら許可してから、もう一度流してください"; }; set +f
  done
  sudo dscl . -create "/Users/${FIX_USER}" RealName "E-NEXUS fixer"
  dscacheutil -flushcache 2>/dev/null
fi
id "${FIX_USER}" >/dev/null 2>&1 || ng user_failed "user が見えません"
if dseditgroup -o checkmember -m "${FIX_USER}" admin >/dev/null 2>&1; then ng user_is_admin "${FIX_USER} が管理者になっています"; fi
sudo install -d -m 0700 -o "${FIX_USER}" -g staff "${FIX_HOME}" "${FIX_HOME}/secrets" || ng home_failed "実行役の場所を作れません"
fixer_sh() { sudo -u "${FIX_USER}" /usr/bin/env -i HOME="${FIX_HOME}" PATH=/usr/bin:/bin /bin/sh -c "umask 077; cd /; $1"; }
fixer_sh "[ -s ${FIX_HOME}/secrets/id_ed25519 ] || /usr/bin/ssh-keygen -q -t ed25519 -N '' -C e-nexus-fixer -f ${FIX_HOME}/secrets/id_ed25519" || ng key_failed "直しの鍵を作れません"
fixer_sh "[ -s ${FIX_HOME}/secrets/relay-key ] || /usr/bin/openssl rand -hex 32 > ${FIX_HOME}/secrets/relay-key" || ng key_failed "中継の鍵を作れません"
PUB="$(sudo cat "${FIX_HOME}/secrets/id_ed25519.pub" | awk '$1=="ssh-ed25519"{print $2}')"
[[ "${PUB}" =~ ^AAAA[A-Za-z0-9+/]{60,80}=?=?$ ]] || ng key_failed "直しの鍵の公開の側を読めません"
RELAY_HASH="$(sudo cat "${FIX_HOME}/secrets/relay-key" | tr -d '\n' | shasum -a 256 | cut -d' ' -f1)"
[[ "${RELAY_HASH}" =~ ^[0-9a-f]{64}$ ]] || ng key_failed "中継の鍵を読めません"
say "OK Mac：user と鍵"

# ── 5. VPS（1 本の接続） ───────────────────────────
git -C "${REPO}" archive --format=tar.gz "${HEAD_SHA}" deploy/vps-task-intake deploy/vps-heartbeat deploy/vps-fix deploy/vps-n8n-relay scripts/lib/task-hub/wire.mjs >"${TMP}/src.tgz" || ng archive_failed "写す物を作れません"
SIZE="$(stat -f %z "${TMP}/src.tgz")"
wfargs=; for w in ${WORKFLOWS}; do wfargs="${wfargs} --workflow ${w}"; done
REMOTE="umask 077; d=\$(mktemp -d /root/e-nexus-repair.XXXXXX) && { head -c ${SIZE} | tar xzf - -C \"\$d\" || { rm -rf \"\$d\"; echo 'RESULT NG reason=copy_failed'; exit 1; }; } && exec bash \"\$d/deploy/vps-fix/vps-setup.sh\" --pubkey-data '${PUB}' --relay-hash ${RELAY_HASH} --source ${SOURCE} --intents '${INTENTS}' --businesses '${BUSINESSES}'${wfargs}"
mkfifo "${TMP}/in" "${TMP}/raw" "${TMP}/key" || ng fifo_failed ""
: >"${TMP}/out"
# Duet の新しい鍵の行（BOTKEY）は file に書かない：ふるいの process が pipe（fd 5）へ渡し、この shell が 1 回だけ読む
exec 5<>"${TMP}/key"
( export LC_ALL=C; while IFS= read -r l || [ -n "$l" ]; do case "$l" in 'BOTKEY '*) printf '%s\n' "${l#BOTKEY }" >&5 ;; *) printf '%s\n' "$l" ;; esac; done ) <"${TMP}/raw" >>"${TMP}/out" 4>&- & FILTER_PID=$!
say "VPS へつなぎます（鍵の passphrase を聞かれたら入れてください）"
ssh -T -F /dev/null -o ControlMaster=no -o ControlPath=none -o IdentityAgent=none -o IdentitiesOnly=yes -o AddKeysToAgent=no -o ForwardAgent=no \
  -o PreferredAuthentications=publickey -o ConnectTimeout=20 -o ServerAliveInterval=15 -o StrictHostKeyChecking=yes -L "127.0.0.1:${LOCAL_SCREEN}:127.0.0.1:18797" \
  -i "${IDENTITY}" "${SSH_TARGET}" "${REMOTE}" <"${TMP}/in" >"${TMP}/raw" 2>"${TMP}/err" 5>&- &
SSH_PID=$!
exec 4>"${TMP}/in"
cat "${TMP}/src.tgz" >&4 2>/dev/null

SHOWN=0
# 画面には、道具どうしの合図の行を出さないか日本語にする（log には全部残す）
plain() {
  sed -E -e '/^(READY|DONE|RESULT|APPROVAL_PUBLIC_KEY|HOSTKEY)( |$)/d' \
    -e 's/^STEP intake /承認の受け口：/' -e 's/^STEP fix /決まった直しの鍵：/' -e 's/^STEP relay /n8n の中継：/' \
    -e 's/：start$/：始めます/' -e 's/：OK( .*)?$/：できました/' -e 's/：NG( .*)?$/：できませんでした/'
}
show_new() { # まだ見せていない行を見せる
  local total; total="$(grep -c '' "${TMP}/out")"
  [ "${total}" -gt "${SHOWN}" ] || return 0
  sed -n "$((SHOWN + 1)),${total}p" "${TMP}/out" | tee -a "${LOG}" | plain | sed 's/^/  VPS | /'
  SHOWN="${total}"
}
drain() { local i; for i in $(seq 1 30); do kill -0 "${FILTER_PID}" 2>/dev/null || return 0; sleep 0.1; done; }   # ssh が終わった後、残りが file に入るまで
wait_line() { # $1=待つ行の頭（ERE） $2=秒。見つけた最後の行を LINE_ に
  local until=$((SECONDS + $2))
  while :; do
    LINE_="$(grep -E "$1" "${TMP}/out" | tail -1)"
    if [ -n "${LINE_}" ]; then show_new; return 0; fi
    show_new
    if ! kill -0 "${SSH_PID}" 2>/dev/null; then drain; LINE_="$(grep -E "$1" "${TMP}/out" | tail -1)"; show_new; [ -n "${LINE_}" ]; return; fi
    [ "${SECONDS}" -lt "${until}" ] || return 1
    sleep 0.5
  done
}
# 必ず別の process で書く：bash 3.2 は、切れた接続への書き込みに失敗すると中身を抱えたままになり、次の出力（画面や file）に混ぜて出す（API キーが画面に出る）
to_vps() { ( printf '%s\n' "$1" >&4 ) >/dev/null 2>&1; }   # この process の標準出力も捨てる：抱えた中身は終わる時にそこへ出る
vps_ask() { # $1=頼み（画面・log に出さない） $2=返事の名前 $3=秒
  local before; before="$(grep -c "^DONE $2 " "${TMP}/out")"
  to_vps "$1" || return 1
  local until=$((SECONDS + $3))
  while [ "$(grep -c "^DONE $2 " "${TMP}/out")" -le "${before}" ]; do
    if ! kill -0 "${SSH_PID}" 2>/dev/null; then drain; [ "$(grep -c "^DONE $2 " "${TMP}/out")" -gt "${before}" ] && break; show_new; return 1; fi
    [ "${SECONDS}" -lt "${until}" ] || { show_new; return 1; }
    sleep 0.3
  done
  show_new
  LINE_="$(grep "^DONE $2 " "${TMP}/out" | tail -1)"
  case "${LINE_}" in "DONE $2 OK"*) return 0 ;; *) return 1 ;; esac
}
if ! wait_line '^(READY|RESULT NG) ' 600; then
  grep -v '^Warning' "${TMP}/err" | tail -3 | sed 's/^/  ssh | /'
  ng vps_failed "VPS の作業が終わりませんでした（つながらない・passphrase 違い・途中の失敗）"
fi
case "${LINE_}" in RESULT\ NG*) ng vps_failed "VPS の側で止まりました（上の NG の行）" ;; esac
VPS_STATE=installed
APPROVAL_PUB="$(sed -n 's/^APPROVAL_PUBLIC_KEY //p' "${TMP}/out" | tail -1)"
HOSTKEY="$(sed -n 's/^HOSTKEY ssh-ed25519 //p' "${TMP}/out" | tail -1)"
[[ "${APPROVAL_PUB}" =~ ^[A-Za-z0-9+/]{40,100}={0,2}$ ]] || ng bad_public_key "承認の署名の公開鍵が読めません"
[[ "${HOSTKEY}" =~ ^AAAA[A-Za-z0-9+/]{60,80}=?=?$ ]] || ng bad_hostkey "VPS の host の鍵が読めません"
case "${LINE_}" in *paused=yes*) PAUSED=1; stopped 1 ;; *) PAUSED=0; stopped 0; rm -f "${STATE}/rotation-unfinished" ;; esac
case "${LINE_}" in *api_key=present*) HAVE_API=1 ;; *) HAVE_API=0 ;; esac
say "OK VPS：受け口・決まった直しの鍵・中継"

# n8n の API キー（VPS の中継にだけ置く）
if [ "${WANT_API}" = 1 ]; then
  if grep -qE 'Address already in use|Could not request local forwarding' "${TMP}/err"; then
    say "WARN この Mac の ${LOCAL_SCREEN} 番を別の物が使っているので、n8n の画面は開きません（API キーは後で同じ 1 行から作れます）"
  elif vps_ask "SCREEN on" screen 20; then
    say ""
    say "n8n の画面をブラウザで開きます：http://localhost:${LOCAL_SCREEN}"
    say "  （「secure cookie」という英語の画面が出たら、同じ URL を Chrome で開く）"
    say "  1. いつもの n8n のアカウントでログイン"
    say "  2. 左下の自分の名前 → Settings → n8n API → Create an API key"
    say "  3. 名前は mac-relay、期限は No expiration（期限を付けると、その日に直しの道が止まる）→ 出た値を copy（1 回しか出ない）"
    open "http://localhost:${LOCAL_SCREEN}" 2>/dev/null
    API=
    if secret API "  ここへ貼る（画面には出ません。飛ばす時は Enter）" '^[A-Za-z0-9._~+/=-]+$' 16 1024; then
      if vps_ask "APIKEY ${API}" apikey 90; then
        HAVE_API=1
        case "${LINE_}" in
          *n8n=ok*) say "OK n8n の API キーが通りました" ;;
          *n8n=auth_failed*) say "WARN API キーは置きましたが、n8n がこのキーを断りました。作り直して、同じ 1 行をもう一度流してください" ;;
          *) say "WARN API キーは置きましたが、n8n に届かず確かめられませんでした。Claude Code に伝えてください" ;;
        esac
      else say "WARN API キーを渡せませんでした（後で同じ 1 行からやり直せます）"; fi
      API=
      printf '' | pbcopy 2>/dev/null
    else say "  飛ばしました"; fi
    say "  開いた n8n の画面でサインアウトします：左下の名前 → Sign out。その後、画面を閉じてください。"
    read -r -p "  サインアウトして閉じたら Enter：" _
    vps_ask "SCREEN off" screen 20 || true
  else
    say "WARN n8n の画面を開けませんでした（Windows での作り方は docs/repair-setup.md）"
  fi
fi

# ── 6. Mac：実行役を入れる ──────────────────────────
printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$(printf '%s' "${APPROVAL_PUB}" | fold -w 64)" >"${TMP}/pub.pem"
"${NODE}" -e 'const k=require("crypto").createPublicKey(require("fs").readFileSync(process.argv[1]));process.exit(k.asymmetricKeyType==="ed25519"?0:1)' "${TMP}/pub.pem" 2>/dev/null || ng bad_public_key "承認の署名の公開鍵の形"
NEW="${BASE}.new"
{ [ -d /usr/local/libexec ] || sudo install -d -m 0755 -o root -g wheel /usr/local/libexec; } && sudo rm -rf "${NEW}" && sudo install -d -m 0755 -o root -g wheel "${NEW}" || ng install_failed "置き場を作れません"
( cd "${TMP}/build" && COPYFILE_DISABLE=1 tar -cf - . ) | sudo tar -xf - -C "${NEW}" --no-same-owner --no-same-permissions || ng install_failed "写せません"
sudo chown -R root:wheel "${NEW}" && sudo chmod -RN "${NEW}" && sudo find "${NEW}" -type d -exec chmod 0755 {} + && sudo find "${NEW}" -type f -exec chmod 0644 {} + && sudo chmod 0755 "${NEW}/fix-op" || ng install_failed "権限を直せません"
# 確かめるのは root の持ち物になった後の写し（写す前の folder は AI のユーザーも書けるため）
[ "$(shasum -a 256 "${NEW}/MANIFEST.sha256" | cut -d' ' -f1)" = "${VERSION}" ] || ng manifest_mismatch "入れた物の一覧が、組み立てた物と違います"
( cd "${NEW}" && shasum -a 256 -c MANIFEST.sha256 >/dev/null 2>&1 ) || ng manifest_mismatch "入れた物の中身が一覧と違います"
[ -z "$(find "${NEW}" ! -type f ! -type d)" ] && [ "$(find "${NEW}" -type f | wc -l | tr -d ' ')" = "$(($(wc -l <"${NEW}/MANIFEST.sha256") + 1))" ] || ng manifest_mismatch "一覧に無い物があります"
sudo install -d -m 0755 -o root -g wheel "${NEW}/etc" || ng install_failed etc
root_write() { sudo tee "$1" >/dev/null && sudo chown root:wheel "$1" && sudo chmod 0644 "$1"; }   # 中身は標準入力（shell の変数から＝一時 file を通さない）
printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$(printf '%s' "${APPROVAL_PUB}" | fold -w 64)" | root_write "${NEW}/etc/approval-public.pem" || ng install_failed etc
printf '{"v":1,"sources":["%s"],"channels":%s,"businesses":["%s"]}\n' "${SOURCE}" "${CHANNELS}" "${FIX_BUSINESS}" | root_write "${NEW}/etc/policy.json" || ng install_failed etc
printf '{"v":1,"host":"%s","user":"e-nexus-fix","port":22}\n' "${VPS_HOST}" | root_write "${NEW}/etc/vps.json" || ng install_failed etc
printf '%s ssh-ed25519 %s\n' "${VPS_HOST}" "${HOSTKEY}" | root_write "${NEW}/etc/known_hosts" || ng install_failed etc
if [ -n "${CF_HOST}" ]; then
  wfjson="$(printf '"%s",' ${WORKFLOWS})"
  printf '{"v":1,"url":"https://%s","workflow_names":[%s]}\n' "${CF_HOST}" "${wfjson%,}" | root_write "${NEW}/etc/phone.json" || ng install_failed etc
  put_secret() { fixer_sh "cat > ${FIX_HOME}/secrets/$1.tmp && mv -f ${FIX_HOME}/secrets/$1.tmp ${FIX_HOME}/secrets/$1"; }
  printf '%s\n' "${CF_ID}" | put_secret cf-access-client-id && printf '%s\n' "${CF_SECRET}" | put_secret cf-access-client-secret || ng secret_failed "Access の値を置けません"
  CF_ID=; CF_SECRET=
elif [ -f "${BASE}/etc/phone.json" ]; then
  sudo cp "${BASE}/etc/phone.json" "${NEW}/etc/phone.json" && sudo chown root:wheel "${NEW}/etc/phone.json" && sudo chmod 0644 "${NEW}/etc/phone.json" || ng install_failed etc
fi
sudo rm -rf "${BASE}.prev"
if [ -e "${BASE}" ]; then sudo mv "${BASE}" "${BASE}.prev" || ng install_failed swap; fi
sudo mv "${NEW}" "${BASE}" || { [ ! -e "${BASE}.prev" ] || sudo mv "${BASE}.prev" "${BASE}"; ng install_failed swap; }
say "OK Mac：実行役のプログラム"

if [ ! -f "${MANAGED}" ]; then
  sudo install -d -m 0755 -o root -g wheel "${MANAGED_DIR}" && sudo install -m 0644 -o root -g wheel "${REPO}/deploy/macos/claude-managed-settings.PROPOSAL.json" "${MANAGED}" && managed_ok || ng managed_failed "Claude Code の禁止を置けません"
  say "OK Claude Code の禁止（承認・却下の道具）"
fi

# Duet の鍵が AI の読める所に残っている間は、実行役を有効にしない（docs/repair.md §8-1）
if bot_key_present; then security delete-generic-password -s "E-NEXUS/edl/task-intake-bot-${SOURCE}" -a e-nexus >/dev/null 2>&1; fi
bot_key_present && { sudo rm -f "${SUDOERS}"; ng bot_key_left "Keychain の Duet の鍵を消せませんでした。実行役は有効にしていません"; }
say "OK Keychain に Duet の鍵は無い"

# ── Duet の鍵の作り直し（実行役を有効にする前に：前に写された鍵が、有効な実行役に届かないように） ──
resume_after_connector() {
  say ""
  say "  確かめてください：コネクタ「${CONNECTOR_NAME}」の approve_task と reject_task が「常に確認（Always ask）」。"
  say "  「常に許可」だと、AI が自分で承認できてしまいます。"
  if ask "  2 つとも「常に確認」になっていますか？"; then
    vps_ask RESUME resume 30 && { say "OK 承認の窓口を開けました"; PAUSED=0; stopped 0; rm -f "${STATE}/rotation-unfinished"; return 0; }
  fi
  PAUSED=1
  if kill -0 "${SSH_PID}" 2>/dev/null; then say "WARN 承認は止めたままです。直してから、同じ 1 行をもう一度流すと、ここから聞きます"
  else say "WARN VPS との接続が切れたので、承認は止めたままです。同じ 1 行をもう一度流すと、ここから聞きます"; fi
}
if [ "${ROTATE}" = 1 ]; then
  sudo rm -f "${SUDOERS}" || ng sudoers_failed "前の回の実行役を一度止められません"   # 作り直せるまで閉じる（下でもう一度開ける）
  : >"${STATE}/rotation-unfinished"; stopped 1; PAUSED=1
  vps_ask NEWBOT newbot 180 || ng rotate_failed "Duet の鍵を作り直せませんでした。実行役は有効にしていません。Duet が使えないかもしれません。もう一度流して「今、作り直しますか？」に y。それでも同じなら Claude Code に伝えてください"
  BOTKEY=; IFS= read -r -t 5 BOTKEY <&5
  [ -n "${BOTKEY}" ] || ng rotate_failed "Duet の新しい鍵を受け取れませんでした。もう一度流して「今、作り直しますか？」に y"
  say ""
  say "Duet の鍵を新しくしました。今のコネクタはもう通りません。ブラウザで次をしてください："
  say "  1. claude.ai → 設定 → コネクタ →「${CONNECTOR_NAME}」を削除"
  say "  2. カスタムコネクタを追加。名前は必ず ${CONNECTOR_NAME}（同じ名前。変えると守りが外れる）"
  open "https://claude.ai/settings/connectors" 2>/dev/null
  CLIP=1
  printf '%s/mcp' "${URL%/}" | pbcopy; read -r -p "  3. URL を copy しました。URL の欄に貼ったら Enter：" _
  printf '%s' "${BOTKEY}" | pbcopy; BOTKEY=
  say "  4. 認証は「なし」。Request headers に名前 x-api-key、値は今 copy した鍵"
  read -r -p "     値を貼ったら Enter（copy した鍵を消します）：" _
  printf '' | pbcopy
  say "  5. 追加した後、道具の許可で approve_task と reject_task を「常に確認」にする"
  rm -f "${STATE}/rotation-unfinished"   # 新しい鍵はコネクタに入った
  resume_after_connector
elif [ "${PAUSED}" = 1 ]; then
  say ""; say "前の回から、承認の窓口が止まっています。"
  resume_after_connector
fi
# sudoers：root しか書けない folder の「読まれない名前」へ書き、確かめてから付け替える
STAGE="${SUDOERS}.new"
enable_failed() {
  sudo rm -f "${STAGE}" "${SUDOERS}"; ENABLING=0
  [ ! -e "${SUDOERS}" ] || ng "$1" "実行役を外せませんでした。次の 1 行を実行してください：sudo rm ${SUDOERS}"
  ng "$1" "実行役は有効にしていません"
}
ENABLING=1
printf '%s\n' "${LINE}" | sudo tee "${STAGE}" >/dev/null && sudo chown root:wheel "${STAGE}" && sudo chmod 0440 "${STAGE}" || enable_failed sudoers_failed
[ "$(sudo cat "${STAGE}")" = "${LINE}" ] && sudo visudo -cf "${STAGE}" >/dev/null 2>&1 || enable_failed sudoers_failed
sudo mv -f "${STAGE}" "${SUDOERS}" || enable_failed sudoers_failed
[ "$(sudo cat "${SUDOERS}")" = "${LINE}" ] && sudo visudo -c >/dev/null 2>&1 || enable_failed sudoers_failed

# ── 7. 確かめ（管理者の sudo を捨ててから・読むだけ） ─────────────
kill "${KEEP_PID}" 2>/dev/null; wait "${KEEP_PID}" 2>/dev/null; KEEP_PID=
sudo -k
sudo_again() { say "確かめに通らないので、実行役を外します（もう一度 Mac の password を聞きます）"; sudo -v; }
call() { printf '%s' "$1" | sudo -n -u "${FIX_USER}" "${BASE}/fix-op" 2>/dev/null; }
field() { "${NODE}" -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{let v=JSON.parse(s);for(const k of process.argv[1].split("."))v=v?.[k];process.stdout.write(String(v??""))}catch{}})' "$1"; }
OUT="$(call '{"op":"version"}')"
[ "$(printf '%s' "${OUT}" | field ok)" = true ] && [ "$(printf '%s' "${OUT}" | field version)" = "${VERSION}" ] || { sudo_again; enable_failed fixer_not_answering; }
if sudo -n -u "${FIX_USER}" /bin/cat "${FIX_HOME}/secrets/relay-key" >/dev/null 2>&1 || sudo -n -u "${FIX_USER}" /bin/sh -c true >/dev/null 2>&1 || sudo -n -u "${FIX_USER}" "${BASE}/fix-op" x >/dev/null 2>&1 || ls "${FIX_HOME}/secrets" >/dev/null 2>&1; then sudo_again; enable_failed too_much_allowed; fi
ENABLING=0
say "OK 実行役が答え、決めた入口のほかは断られた"
OUT="$(call '{"op":"check","what":"vps"}')"
ja() { # 結果の記号を日本語に
  case "$1" in
    healthy) echo "正常" ;;
    unbound) echo "動いているが、外からつながる口が開いていない" ;;
    blocked) echo "動いているが、通信がさえぎられている" ;;
    notready) echo "起動しているが、まだ応答できない" ;;
    missing) echo "入れ物(箱)が見つからない" ;;
    n8n_unreachable) echo "n8n に届かない" ;;
    relay_refused) echo "中継が断った" ;;
    auth) echo "鍵が通らない" ;;
    phone_not_configured) echo "設定がまだそろっていない" ;;
    *) echo "失敗。記号 $1" ;;
  esac
}
VPS_LEFT=
if [ "$(printf '%s' "${OUT}" | field ok)" = true ]; then VPS_STATE="$(printf '%s' "${OUT}" | field result.verdict)"; say "OK 直しの鍵で VPS の様子が読めた（n8n：$(ja "${VPS_STATE}")）"
  [ "${VPS_STATE}" = healthy ] || VPS_LEFT="n8n の様子が正常ではありません（$(ja "${VPS_STATE}")）。Claude Code に伝えてください"
else VPS_STATE="check_$(printf '%s' "${OUT}" | field code)"; say "WARN 直しの鍵で VPS の様子が読めませんでした（$(ja "${VPS_STATE#check_}")）。Claude Code に伝えてください"
  VPS_LEFT="直しの鍵で VPS の様子が読めていません。Claude Code に伝えてください"; fi
PHONE_STATE=not_configured
if [ -f "${BASE}/etc/phone.json" ]; then
  OUT="$(call '{"op":"check","what":"phone"}')"
  if [ "$(printf '%s' "${OUT}" | field ok)" = true ]; then PHONE_STATE=ok; say "OK 電話 AI の道が通った（読むだけ）"
  else PHONE_STATE="$(printf '%s' "${OUT}" | field code)"; say "WARN 電話 AI の道はまだ通りません（$(ja "${PHONE_STATE}")）。$([ "${HAVE_API}" = 1 ] || printf 'n8n の API キーがまだです。')Claude Code に伝えてください"; fi
fi
edit_config add || ng config_failed "Task Hub の設定を変えられません（実行役は入っています）"

to_vps END; exec 4>&-
# ブラウザが転送をつないだままだと ssh が終わらないので、長くは待たない
for _ in $(seq 1 100); do kill -0 "${SSH_PID}" 2>/dev/null || break; sleep 0.2; done
kill "${SSH_PID}" 2>/dev/null; wait "${SSH_PID}" 2>/dev/null; SSH_PID=
drain; FILTER_PID=
show_new

log "OK version=${VERSION} vps=${VPS_STATE} phone=${PHONE_STATE} paused=${PAUSED}"
record ok "paused=${PAUSED}"
say ""
say "次：Duet で「直しの道の試験をして」と言う（何も変えない試験のカードが出ます。押して「試験は通りました」と出れば完成）"
LEFT=()
[ "${PHONE_STATE}" = ok ] || LEFT+=("電話 AI の道（Cloudflare の手順と n8n の API キー）。そろったら、同じ 1 行をもう一度流してください")
[ "${PAUSED}" = 0 ] || LEFT+=("承認の窓口が止まっています。コネクタを直してから、同じ 1 行をもう一度流してください")
[ -z "${VPS_LEFT}" ] || LEFT+=("${VPS_LEFT}")
managed_ok || LEFT+=("Claude Code の禁止（承認の道具）が入っていません。Claude Code に伝えてください")
if [ "${#LEFT[@]}" -gt 0 ]; then
  say ""
  say "まだ残っていること"
  for l in "${LEFT[@]}"; do say "残り：${l}"; done
fi
DONE_=1
say "RESULT OK"
