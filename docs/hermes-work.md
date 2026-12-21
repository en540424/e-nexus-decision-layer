# Hermes に業務を渡す時の決まり（案・2026-11-10・MA-24）

**2026-12-21：今の形は §14**（Jev が振る・上限〈Haiku だけ・月 1,000 円〉の中は承認なし・root 所有の専用スクリプト hermes-op）。§13 の sudoers の提案（`deploy/macos/sudoers-e-nexus-hermes.PROPOSAL`）は使わない。

**状態（2026-11-18）：受け渡し・実行の記録・sandbox・結果の返却まで実装済み（§11）・承認の期限・実用の依頼の種類・結果の一覧（§12）。初回の課金なしの確かめの停止を直した（§12-6）。続く `--check-only` の停止（Hermes の `-z` が sandbox の外の常駐の gateway へ渡そうとした）を、Hermes を sandbox の中の同じ process で動かす形に直した（§12-7）。続く `work_home_has_cron`・`work_home_has_plugins` の根本（業務の home を常駐の gateway が serve する `profiles/` の下に置いていた）を、業務の home を `~/.hermes/e-nexus-work` へ移して直した（§12-8・**今の形**）。前の home は消さず・常駐を止めずに確かめの中で自動で隔離する（§12-9）。起動の確かめを実物の launcher の出力と常駐の launcher に照らして直した（§12-10）。初回の実機の実行（課金なしの確かめは全部通過・Haiku 5.5 の API 4 回）は結果を書けず no_result：sandbox が Hermes の書きの一時 file を拒んだのを直した（§12-11・やり直しは Human の --retry 待ち）。Hermes 本体での確かめは Human の 1 回の `--check-only` 待ち。有料の実行は 1 件ずつ Human が Mac の端末で承認して起動する。実機の業務の実行の実績はまだ無い。** §1〜§9 は 2026-11-10 の設計、§10 は 2026-11-11 の形、§11・§12 が今の形。
Hermes は常駐している（gateway だけ・messaging platform なし・cron の job なし）。今の役目は監視の要約を読むことだけ（`docs/runtime-monitoring.md`）。

## 1. 渡す仕事の形（往きと還り）

```
Human/Bot の依頼 → Task Hub（分類・承認）→ hermes.task（承認済みだけ）→ hermes_inbox/<task_id>.json
                                                                          │ Hermes（cron・Human が --paused で定義）が読む
Task Hub の記録（business の notes）← collect-hermes ← hermes_outbox/<task_id>.json ←┘
```

| 向き | file | 中身 |
|---|---|---|
| 往き（Task Hub が書く・Hermes は読むだけ） | `hermes_inbox/<task_id>.json`（0640） | `{ v: 1, task_id, business, title（120 字まで）, body（2000 字まで）, approval_record: { at, digest } }` |
| 還り（Hermes が書く・Task Hub は読むだけ） | `hermes_outbox/<task_id>.json` | `{ v: 1, task_id, status: "done" \| "failed", summary（2000 字まで） }`。他の field は拒否 |

- 往きは `hermes.task`（`human_required`）だけ。**承認の前に Hermes へ渡る道は無い**。inbox のフォルダが無い間は休眠（`hermes_inbox_not_connected`・作らない）
- 還りは `node scripts/task-hub.mjs collect-hermes`（`scripts/lib/task-hub/hermes-results.mjs`）。`hermes_outbox` が無い間は休眠
- 還りは**記録だけ**：task の business の notes に `hermes:<task_id>` の 1 件と、監査に `hermes_result` の 1 行。**何も実行しない・承認の代わりにならない・次の task を作らない**

## 2. Hermes の出力は不信頼

依頼の本文と同じに扱う（`docs/task-hub.md` §4）。`collect-hermes` は次を拒み、記録しない（理由のコードだけ出して exit 1。Hermes の file は消さない）：

| 拒否 | コード |
|---|---|
| 名前が task の id の形でない file | （読まない） |
| symlink・FIFO・16 KiB を超える file | `bad_file` |
| 読めない（権限） | `unreadable` |
| JSON でない・未知の field（`approved`・`business` など）・`task_id` が名前と違う・status が done/failed 以外 | `bad_json`・`bad_shape` |
| 対応する task が無い・`hermes.task` でない | `unknown_task` |
| task がまだ渡されていない（承認されていない・失敗した） | `task_not_delivered` |
| summary が envelope の関所に落ちる（鍵の形・見えない文字・長すぎる・NFKC の後の長さ） | `summary_*` |

business は task のものを使う（Hermes が名乗っても使わない）。取り込んだ task は `<store>/hermes-collected/<task_id>` の印で覚え、以後その file を読まない（Hermes が書き換えても・notes が保持の上限で消えても二度記録しない＝`already`）。監査の行を記録より先に書く。

## 3. Hermes ができること（許可の一覧・案）

| 許可（案） | 内容 |
|---|---|
| 状態の要約を読む | 今と同じ（`runtime-status-summary`・allowlist の水準だけ） |
| 承認済みの依頼を読む | `hermes_inbox` を読むだけ |
| 結果を書く | `hermes_outbox` の 1 file だけ（下の §4） |
| 業務データの整理 | 依頼の `body` に書かれた範囲だけ。データは依頼の本文で渡す（Hermes に Mac のファイルを探させない） |
| Human Required を返す | `status: "failed"` と summary に理由（Task Hub の記録に残り、Human が見る） |

| 禁止（変えない） | 担保 |
|---|---|
| 任意の Shell・コードの実行 | managed config の `disabled_toolsets`（terminal・code_execution ほか 7 つ）。変えるのは Human |
| ブラウザ・computer use・外部への接続・cron の自作・delegation | 同上 |
| OS 全体の読み書き | hermes ユーザーの OS の権限（operator の home は 0700）。下の §4 |
| 秘密の送信・メールの操作・Trading Lab・本番の設定の変更 | handler が無い（Task Hub）＋ toolset が無い（Hermes）＋ Human Gate |

## 4. ファイルの範囲（Human の判断が要る）

- `file` toolset（read_file・write_file・patch）は**今は無効の一覧に入っていない**。今は agent を動かす経路（platform・cron）が無いので実害は無い
- 公式の `HERMES_WRITE_SAFE_ROOT`（環境変数）は **write_file と patch の書き先**を指定した場所に限る。**読みは限らない**、そして公式の docs も「乗っ取られた agent の sandbox ではない」と書いている（hermes-agent.nousresearch.com/docs/user-guide/security）。v0.22.4 にあるかは未確認（release notes に記載なし）
- 推奨（案）：
  1. 渡し始めるまでは `file` を `disabled_toolsets` に足す（一番狭い。Hermes の再起動を伴う）か、今のまま（経路が無い）
  2. 渡し始める時は `HERMES_WRITE_SAFE_ROOT=<hermes_outbox>` を managed の環境に入れ、hermes ユーザーが書ける場所を `hermes_outbox` だけにする（OS の権限）
  3. フォルダの権限（案）：`hermes_inbox` は operator が所有・group は **hermes だけが入る専用の group**（`staff` など全員の group にしない＝承認済みの依頼の本文が他の local user に読める）・0750（Task Hub が書く file は 0640＝その group だけ読める）。`hermes_outbox` は hermes が所有・group は operator が入る group・2750（setgid）で、Hermes が書く file を group が読める mode（umask 027 か ACL）にする。読めない file は `collect-hermes` が `unreadable` で拒む
  4. 読みは OS の権限が境界：hermes ユーザーから operator の home・Trading Lab の領域・Keychain が読めないことを検収で確かめる
- **読みの境界の確かめ方（検収）**：operator の home が 0700 で、hermes ユーザーが入れないこと（`.claude`・Vault の clone・runtime の repo・Task Hub の保存先・`~/.enexus`）。hermes ユーザーが入っている group と、home の外でその group に読める場所を一覧にする（今の値は開発ログに記録・この repo には書かない）
- **inbox の推奨**：共有の場所（`/Users/Shared` の下）に、operator 所有・**operator と hermes だけが入る専用の group**・0750 で Human が作る。`hermes.task` の handler は、other に権限のあるフォルダと、macOS で group が `staff` で group に権限のあるフォルダには書かない（`hermes_inbox_unsafe`・2026-11-10）
- `HERMES_WRITE_SAFE_ROOT` は書き先だけの制限。読みの制限は上の OS の権限（home の 0700・専用の group）が担う。terminal の toolset は OS の権限の範囲で何でも読めるので、渡し始める前に `terminal` を `disabled_toolsets` に入れるかを Human が決める（§9）

## 5. モデルと費用

- 今の設定は Anthropic の API（Haiku）・月の上限は既存の決定のまま。**新しい有料の実行は Human の承認の後**
- 1 回の上限（案）：入力 20k・出力 2k token、1 日の回数は cron の間隔で決める（例：1 時間に 1 回＝最大 24 回）
- 実際の費用は Anthropic の Console で見る（Hermes の読み取りの検証で計上先は確認済み）

## 6. 実行の前の Human Gate

- `hermes.task` は承認が要る（`human_required`）。承認は Mac の端末で確認コード（`docs/task-hub.md` §6。強い本人確認ではない）
- 承認の後に params が変わると承認は外れる（`content_changed`）。承認の期限は 24 時間
- Hermes の結果は承認にならない。結果を受けて何かをする時は、新しい依頼として Task Hub へ出し直す（もう一度分類と承認を通る）

## 7. 失敗の時

| 場面 | どうなる |
|---|---|
| inbox が無い | `hermes_inbox_not_connected`（再試行しない・Human が見る） |
| inbox へ書く途中で止まった | `hermes.task` は再開しない（`stopped`。二度渡さない） |
| Hermes が `failed` を返した | 記録に `status: failed` と理由。再実行はしない（Human が出し直す） |
| Hermes が何も返さない | task は「渡した」（succeeded）のまま。返事の無いものは notes に `hermes:<task_id>` が無いことで分かる |
| 結果が不信頼の形 | §2 の拒否。exit 1（定期実行の失敗として見える） |

## 8. 記録

- 監査（`audit.jsonl`）：created・承認・渡した（succeeded）・`hermes_result`（hermes_done／hermes_failed）。値は書かない
- 業務の記録：`records/<business>/notes.jsonl` の `hermes:<task_id>`（summary・status）

## 9. 渡し始める手順（Human）と検収

1. §4 のファイルの範囲を決める（`file` toolset・`HERMES_WRITE_SAFE_ROOT`。sudo・Hermes の再起動）
2. フォルダを作る：`hermes_inbox`（operator が書く・hermes が読む）・`hermes_outbox`（hermes が書く・operator が読む）
3. Task Hub の local config に `hermes_inbox`・`hermes_outbox` を書く
4. Hermes の cron を `--paused` で定義し、1 回だけ手で動かす（有料の実行の承認）
5. 検収（Claude Code）：`hermes_inbox`・`hermes_outbox` の所有者・group・mode が §4 のとおり（group の member が hermes と operator だけ）。承認済みの `hermes.task` を 1 件 → inbox の 1 file → Hermes の結果 → `collect-hermes` で記録 1 件・監査の `hermes_result`・`verify-audit` OK。hermes ユーザーから operator の home が読めないこと

試験：`tests/task-hub-e2e.test.mjs` の「模擬 Hermes の往復」（承認の前に渡らない・不信頼の結果を記録しない・取り込み直しで増えない）。

## 10. 2026-11-11 の形（1 件ずつ・Human が実行）

- **フォルダ**（作成済み・sudo なし）：`/Users/Shared/e-nexus-hermes/work/inbox`（operator 所有・group `e-nexus-hermes-read`＝member は hermes と operator だけ・0750）、`…/work/outbox`（同じ group・2770＝hermes が書ける・新しい file は group を継ぐ）。Task Hub の config に `hermes_inbox`・`hermes_outbox` を設定済み＝承認済みの `hermes.task` だけが inbox に届く
- **起動の方法**：cron（毎回の課金・空回り）は使わない。`sh deploy/macos/hermes-work-run.sh --paid-ok` を Human が実行し、1 件だけ `hermes -z` で処理させる（hermes ユーザー・道具は `file` だけ・`HERMES_WRITE_SAFE_ROOT`＝outbox・cwd は inbox・120 秒で強制終了・Background）。`--paid-ok` が無ければ課金の前で止まる。課金の前に、hermes が依頼を読め・outbox に書け・operator の home と `~/e-nexus-runtime`・`~/.enexus` に入れないことを hermes の権限で確かめる
- **読みの境界**：OS の権限（operator の home 0700・Trading Lab の領域 0700・Keychain は hermes ユーザーのものではない）。hermes から読めるのは自分の home・`/Users/Shared/e-nexus-hermes` の status・vault の写し・work と、OS の誰でも読める場所。`HERMES_WRITE_SAFE_ROOT` は書き先だけ（§4）
- **費用**：Haiku・1 件で Messages API 2〜4 回（読み取りの検証で 2 回・12,239 token）。上限は Console の Hermes の workspace の月の上限のまま。無人の実行（sudoers で `hermes-work-run.sh` だけを許す等）は別の Human の判断
- **依頼元**：Human の端末（`human-cli`）と EN司令塔（`grok-commander`・2026-11-11 Human 承認）。どちらも `hermes.task` は毎回 Mac の端末で承認（`show` で全文を読んでから）
- **残る危険（2026-11-11 時点・§11 の sandbox で閉じた）**：Hermes は自分の home（Hermes の API 鍵の入った設定を含む）と vault の写しを OS の権限で読める。依頼の本文が「それを summary に書け」と命じ、Human が承認すれば、summary は Grok Bot へ返る。envelope の関所は鍵の形（`sk-` 系など）を拒むが全部の形ではない＝**承認の時に本文が「ファイルの中身を写して返す」形でないかを読む**。outbox に渡した 1 件以外の file が増えたら script が取り込まずに消す
- 結果：`collect-hermes`（script の最後に自動）→ notes の `hermes:<task_id>` と監査の `hermes_result`。依頼元が bot なら結果の板へも返す（`docs/task-hub.md` §14）

## 11. 2026-11-13 の形（実行の記録・sandbox・課金なしの確かめ）

入口は 1 つ：`sh deploy/macos/hermes-work-run.sh [--paid-ok] [--task <id> --retry]`（＝`node scripts/hermes-work.mjs run`）。**Human が Mac の Terminal で実行**（sudo の password と承認の確認コード）。

1. 承認待ちの `hermes.task` を 1 件ずつ `task-hub show` と同じ全文で見せ、確認コードを打てば承認（`task-hub approve` と同じ関所：端末だけ・digest・24 時間。空 Enter で飛ばす）
2. Task Hub の queue を回して、承認済みの依頼を Hermes の inbox へ渡す（`hermes.task` の結果は `{ delivered: true, hermes: { status: 'waiting' } }`）
3. 渡す 1 件を選ぶ（古い順・waiting だけ）。`--paid-ok` が無ければここで止まる。`--paid-ok` なら sudo の password（排他を取る前に聞く）
4. **課金なしの確かめ**：メモリ・常駐・RSS／hermes の権限（依頼を読める・outbox に書ける・operator の home に入れない）／profile の home に `.env` が無い／root の `.env` に鍵の行がある（値は見ない）／profile に hooks・plugins・cron が無い／sandbox の規則（鍵・gateway の state が読めない・依頼が読める・root の設定と plugins に書けない・outbox の他の名前に書けない・usage に書ける）／**無効な鍵で Hermes を sandbox の中で起動**（Anthropic が 401 を返すところまで＝起動・依存・state の場所が sandbox で壊れないこと）。どれかが違えば始めない（`preflight_<code>`。起動の確かめで止まった時は、その時刻の sandbox の拒否の行〈path だけ〉を store の `hermes-work-logs/` に残す＝Human にもう一度実行してもらわずに原因を読む）
5. 実行の記録を running にし（監査 `hermes_started`・依頼元へ `hermes.status: running`）、`hermes -z` を 1 回（120 秒・`-t file`）
6. 渡した 1 件以外に増えた・書き換えられた outbox の file は取り込まずに store の `hermes-quarantine/` へ移す（消さない・symlink・FIFO は写さずに外す）→ 結果があれば `collect-hermes` の関所 → done／failed、無ければ timeout／no_result、関所に落ちれば result_rejected → 依頼元へ返す（`task-intake-sync push`。失敗しても 5 分の回が返す）

### 実行の記録（`<store>/hermes-jobs/<task_id>.json`・`scripts/lib/task-hub/hermes-jobs.mjs`）

| 状態 | 意味 | 次 |
|---|---|---|
| （記録なし）waiting | 承認済みで inbox へ渡した・未実行 | `hermes-work-run.sh --paid-ok` |
| running | 実行中（名前つきの排他 `hermes-work` を持つ間だけ） | — |
| done／failed | 結果を記録した（failed は Hermes 自身の「できない」） | 終わり（やり直しは新しい依頼） |
| timeout・no_result・result_rejected | 時間切れ・結果なし・結果を記録しなかった | Human が `--task <id> --retry --paid-ok`（有料・最大 3 回） |
| interrupted | running のまま持ち主が居なくなった（強制終了・再起動）。定期の回の `collect-hermes` が見つけて付け替え、依頼元へ返す。始めてから 4 分の間と、run の印（prompt の `run <token>`）を持つ hermes の process が見える間は付け替えない（まだ動いている実行を二重にしない） | 同上 |
| dismissed | Human が実行せずに閉じた（`node scripts/hermes-work.mjs dismiss <id> --confirm <12 桁>`・端末だけ） | 終わり |

- **二重の実行・課金をしない**：同時に 1 つ（排他）。自動で選ぶのは waiting だけ。結果の file が在る依頼は実行しない（`result_waiting`＝取り込みを待つ）。記録しなかった結果（result_rejected）の file は隔離するので、`--retry` でやり直せる
- 監査：`hermes_started`・`hermes_timeout`・`hermes_no_result`・`hermes_result_rejected`・`hermes_interrupted`・`hermes_result`・`hermes_job_closed`（値は書かない）。usage は数だけ記録に（token・回数・model 名）
- 依頼元（Grok）は `get_task_status` の `result.hermes.status`（waiting → running → done／failed／timeout…）と、done／failed の時は `summary`。`task.status`（task_ref）でも同じ
- `node scripts/hermes-work.mjs status`：記録の一覧（読むだけ）。host-health の `hermes_jobs` が stuck・承認済みで 24 時間未実行・timeout 等を warn で 1 通（`docs/task-hub.md` §15）

### sandbox（`scripts/lib/hermes-sandbox.mjs`・OS の権限で読みを絞る）

2026-11-11 の残る危険（Hermes が自分の home の鍵を読める）は、Hermes 自身の file の守り（v0.22.4 の `agent/file_safety.py`：`.env`・auth の file を拒む）が code の中で「security boundary ではない」と書かれているので、OS の側で閉じる。

- **home**：業務は Hermes の profile の home（`HERMES_HOME=~/.hermes/profiles/work`）で動かす。profile は root の依存の環境をそのまま使い（同期・download をしない＝`HERMES_DISABLE_LAZY_INSTALLS=1` も付ける）、`.env` は自分の home の物だけを読む。profile に `.env` は置かない（在れば始めない）
- **鍵**：sandbox の外の loader（perl・hermes の権限）が root の `.env` の `ANTHROPIC_API_KEY` の行だけを読み、環境変数で渡す（画面・引数に出さない）。**常駐の gateway の `.env` は変えない**
- **読める（allowlist・2026-11-13 独立監査 F1・F2 の後）**：Hermes の code（hermes-agent）・python（tools）・依存（installs）・業務の profile の home・~/.local/bin・この依頼の 1 file・状態の要約の 1 file・usage の 1 file・この依頼の結果の 1 file
- **読めない**：全ユーザーの home（operator・Trading Lab）・`/Volumes`・`/private/tmp`・Keychain・`/private/var/db`、root の state.db・sessions・memories・logs・backups・cron・config・他の profile、outbox の他の結果・inbox の他の依頼（一覧も）、どこでも `.env` 系・auth の file
- **書ける**：業務の profile の home（state・sessions・logs・cache）・依存の lock（`installs/<key>/.install.lock`）と lease（`…/.leases/`）・usage の 1 file・この依頼の結果の 1 file・OS の一時。**書けない**：常駐の gateway の root（plugins・hooks・cron・skills・config・SOUL・code・python・依存の中身）、profile の config.yaml・hooks・plugins・cron・skills・memories・cwd・SOUL.md／AGENTS.md・`.env`（`-z` は hook を自動で受けるので、植えられると次の実行で動く＝書かせない）
- **通信**：TCP 443 だけ（名前解決は mDNSResponder）。**起動できない**：security・osascript・curl・ssh・scp・rsync・open・launchctl・pbcopy・screencapture・sudo
- 確かめ：`tests/hermes-sandbox.test.mjs`（Mac の sandbox-exec で模擬の /Users の上の読み 25・書き 33・起動 2）・2026-11-13 に 443 だけ通ること（api.anthropic.com は届き、80 番は EPERM）を手で確認。Hermes 本体での起動は手順 4 の無効な鍵の確かめ（課金なし）
- 残る範囲：profile の state.db・sessions（前の業務の会話）は読める。業務の依頼は毎回 Human が全文を読んで承認する。sandbox-exec は Apple が非推奨としている（動いている間は使い、使えなくなれば手順 4 で止まる）

### 戻す

`deploy/macos/hermes-work-run.sh` を 2026-11-11 の版（git の `87eeeb1`）に戻せば前の形（sandbox なし）。profile の home（`~/.hermes/profiles/work`）は hermes の権限で消してよい（業務の会話だけ）。記録 `hermes-jobs/` は消しても task は変わらない。

## 12. 2026-11-18 の仕上げ（承認の期限・実用の依頼の種類・結果の返し方）

### 12-1. 承認から 24 時間を過ぎた依頼（`approval_stale`）

承認の期限（24 時間）は「inbox へ渡す」までを縛り、渡した後の有料の実行までは縛っていなかった（`task-hub approve` の数日後に `hermes-work-run.sh --paid-ok` を打つと、古い依頼が全文を見ないまま実行された）。

- `run --paid-ok` は、選んだ 1 件の承認の `expires_at` が過ぎていれば、**sudo の前**に params の全文と確認コードを見せ、打ち直した時だけ進む（端末だけ・空 Enter・違うコードは実行しない）。監査に `hermes_reconfirmed`（値なし）
- 見せる前に、**Hermes が実際に読む inbox の file** が承認した title・body・kind と digest に一致するかを確かめる（違えば聞かずに止める）。`ops_review` は状況を作った時刻も見せる（渡した時の状況＝今の状況ではない）
- 端末でない・確かめていない 1 件は `approval_stale` で止まる（**sudo も聞かない**・課金なしの確かめも実行もしない・記録は waiting のまま）。やめる時は `dismiss`。依頼元への知らせは出さない（host-health の `hermes_jobs` が 24 時間の未実行で warn）
- 確かめるのは CLI が排他の外で選んだ 1 件。排他の中で選び直した 1 件が違えば、それは確かめていない＝止まる
- 承認の記録が無い・壊れている時も「過ぎた」側（確かめ直しを求める）

### 12-2. 実用の依頼の種類（`hermes.task` の `kind`）

| 頼みたいこと | 使うもの | Hermes | 課金 | 承認 |
|---|---|---|---|---|
| A. Mac Runtime の稼働状態 | `status.query {detail:true}` | 使わない | なし | 不要 |
| B. Task Hub の依頼の状態の一覧 | `task.status {view}` | 使わない | なし | 不要 |
| C. 失敗の原因の分類と報告 | `hermes.task {kind:"ops_review"}` | 使う | あり | 毎回 |
| D. 実行した結果の要約 | `task.status {view:"hermes"}`（新しい 5 件の要約の頭・12-3）、まとめ直すなら `ops_review` | 一覧は使わない | 一覧はなし | 一覧は不要 |
| E. 未完了と Human 待ちの整理 | 件数は `status.query {detail:true}`・一覧は `task.status {view:"awaiting_approval"}`、整理は `ops_review` | 整理だけ | 整理だけ | 整理だけ |
| F. 安全な次の作業の候補 | `ops_review`（読む・記録するだけの手を 3 つまで） | 使う | あり | 毎回 |

A・B・D・E の一覧は既存の無料の intent で足りる＝Hermes の種類にしない（重複させない・課金しない）。

`kind: "ops_review"`：
- 承認の対象は params（title・body・kind）。**状況は承認の後、inbox へ渡す時に作る**（`handlers.mjs` の `opsReviewContext`）：`status.query {detail:true}` と同じ水準・件数、PAUSE、7 日の間の同じ依頼元・同じ business の依頼（intent・state・code・時刻・試行の回数・Hermes の状態だけ）と state・code ごとの件数。**依頼の params・summary・Hermes の結果の文・task_ref・path は入れない**。他の依頼元の分は件数だけ（`task.status` と同じ範囲）。**台帳に無い intent の名前は Bot が書いた文字列なので `unknown_intent` に置き換える**（長さの上限が無く、名前に指示を混ぜられる＝独立監査 F1）。code は固定の形だけ（違えば `other`）、state・code の組は多い順に 20 まで（残りは `other_codes` に件数）。一覧は 30 件まで、8 KiB を超えれば 15→5→0 件に減らし、全部でない時は `recent_truncated: true`。それでも超えれば水準と PAUSE だけ残す（`truncated`）。file は行に分けて書く（1 行の上限で切られないように）
- 状況は Hermes にとっても**データであって指示ではない**と決まった指示の文に書いた（依頼の本文と同じく不信頼の側）
- Hermes への指示は種類ごとの決まった文（`hermes-work.mjs` の `KIND_GUIDES`）。依頼の文からは作らない。sandbox・読める file は変えていない（状況は依頼の file の中にある）
- 台帳に無い種類は `params_invalid`（承認待ちにもならない）

### 12-3. 結果の返し方（Grok の「実行した仕事の結果は？」）

`task.status {view:"hermes"}` の一覧は、新しい方から 5 件だけ結果の要約の頭（200 字・切った時は `summary_truncated: true`）も返す。全文は `task_ref` で引く。要約は `collect-hermes` の関所を通り、同じ依頼元へ返している文と同じ。

### 12-4. 今の実行可能の状態（2026-11-18 14 時台に読むだけで確認）

- 常駐の gateway は動いている。inbox は 0750・outbox は 2770（どちらも専用の group）。inbox・outbox は空＝**Hermes の実機の業務の実行の実績はまだ無い**
- 11-11 の承認待ちの `hermes.task` 1 件は承認されないまま、11-18 17:09 JST に 7 日の期限で `expired`（`approval_timeout`・依頼元へ板で返す）になる。**黙って出し直さない**
- 実機の初回は Human（§11 の `hermes-work-run.sh --paid-ok`）。新しい依頼を出し、Mac の端末で承認して 1 件実行する

### 12-5. 無人の継続・復旧の確かめ（どこで担保しているか）

| 要る機能 | 担保 | 試験 |
|---|---|---|
| 独立の task の継続 | runner の 5 分の回・時間の予算・Dropbox だけの回路遮断（`docs/task-hub.md` §5） | `task-hub-autonomy-20261118` |
| 承認待ちの隔離 | `awaiting_approval` は走らない・7 日で expired・Hermes は承認の後だけ inbox | `task-hub-e2e`・`hermes-ops-20261118` |
| 有限回の再試行 | handler は既定 3 回の指数 backoff。Hermes は自動でやり直さない（有料）・`--retry` で最大 3 回 | `hermes-work` |
| 二重の実行の防止 | run.lock・名前つきの排他 `hermes-work`・結果の file が在れば実行しない・取り込みの印 | `hermes-work`・`task-hub-chain` |
| 時間の上限 | handler の timeout・Hermes は 120 秒で強制終了・課金なしの確かめは 60 秒 | `hermes-work` |
| エラーの分類 | 固定の code（監査・板・host-health の `hermes_jobs`） | 各 test |
| 結果の永続化 | `hermes-jobs/`・notes・監査の鎖 | `hermes-work` |
| 中断の後の整合 | lease の切れた running・`interrupted`（4 分の猶予と process の印） | `hermes-work` |
| host-health | `task_hub_approval`・`task_hub_queue`・`hermes_jobs`（§11） | `task-hub-watch` |
| 安全な停止と復旧 | `PAUSE`・`connect-task-hub.sh --remove`・`dismiss` | `task-hub` |

新しい定期の job・常駐・無制限の自律ループは足していない。

独立監査（2026-11-18・1 名）：high 0・medium 1（F1 上記）・low 7（code の数の上限・切り詰めの印・確かめ直しで inbox の file を照らす・断った時に sudo を聞かない・状況の読みの失敗の code・行に分けて書く・壊れた記録 1 つで失敗にしない）。全部直して試験を足した（`tests/hermes-ops-20261118.test.mjs`）。残り：Hermes の `read_file` が長い file をどこで切るかは未確認（v0.22.4 の source で確かめていない。実機の初回の結果で見る）

### 12-6. 初回の課金なしの確かめで止まった（2026-11-18 16:36 JST・`preflight_probe_sandbox_breaks_hermes`）

- **起きたこと**：Human の初回の `--paid-ok` の実行（`t-20261118073100-b6888126`）が、無効な鍵で Hermes を sandbox の中で起動する段で止まった。**有料の実行はしていない**（job を始める前・試行 0・記録は waiting のまま）
- **原因**（store の `hermes-work-logs/<task>-probe.txt`）：Hermes v0.22.4 は起動の度に HERMES_HOME の下へ `cron`・`sessions`・`logs`・`logs/curator`・`memories`・`pairing`・`hooks`・`image_cache`・`audio_cache`・`skills` を作り、`SOUL.md` が無ければ既定の文を書く（commit 4d04303 の `hermes_cli/config.py` の `_HERMES_HOME_SUBDIRS`・`config_home.initialize_home`・`_ensure_default_soul_md`）。sandbox は `cron`・`hooks`・`memories`・`skills`・`SOUL.md` への書きを**わざと**拒む（§11：植えられると次の実行で動く・読まれる）ので、`profiles/work/cron` の mkdir が EPERM になり `HomeInitializationError` で止まった。11-13 の設計は「profile の中の hook 等は作れない＝無いはず」とし、前の確かめも「在れば止める」だった＝Hermes の起動の段と両立しなかった。sandbox の規則の試験は Hermes 本体を動かさないので見つけられなかった
- **直し**（sandbox の規則は変えない）：課金なしの確かめの中、sandbox の外（hermes の権限）で `prepareWorkHome` が空の `cron`・`hooks`・`memories`・`skills` と決まった文の `SOUL.md`（0600・Hermes の旧い雛形と違う文＝Hermes は書き換えない）を先に置く。毎回「空・link でない・SOUL.md の文が同じ」を確かめ、違えば `work_home_has_<dir>`・`work_home_soul_changed`・`work_home_link` で止める。`plugins`・`.env` は前と同じく在れば止める。Hermes は在るフォルダの mkdir の失敗（Python の `mkdir(exist_ok=True)` は在れば EPERM でも通す）と chmod の失敗を無視する
- **残りの警告**：`install out of sync (venv: could not enumerate profiles)` は sandbox が profiles の一覧を読ませないための警告（`pm/plugins_state.dependency_homes`）で、止まる原因ではない。一覧を許すと他の profile の名前が見えるので許さない
- **`--check-only`**（新）：`sh deploy/macos/hermes-work-run.sh --check-only` は課金なしの確かめ（sudo・sandbox の規則・無効な鍵での起動）までで止める。依頼を実行しない・試行に数えない・承認の確かめ直しも聞かない。`--paid-ok` と一緒には使えない
- **試験**：`tests/hermes-home-init-20261118.test.mjs`（4 件）。本番と同じ sandbox の規則の中で、Hermes の起動の初めの段を同じ手順に写した Python を動かし、整える前は `profiles/work/cron` の EPERM で止まる（本番の log と同じ）・整えた後は通る・中へは書けないままを確かめる。sandbox で書けないフォルダの一覧は規則から導いて `WORK_LOCKED_DIRS` と照らす
- **未確認**：Hermes 本体を実機の sandbox で起動して 401 まで届くか（sudo の password が要る＝Human）。起動の段より後に別の書けない所へ書くかは、`--check-only` の結果で見る
- **独立監査**（2026-11-18・1 名）：high 0・medium 2・low 3。全部直して試験を足した。M1：中が空かを `ls -A` で見ていたので、名前に改行の在るフォルダ（`skills/<改行>/SKILL.md`）が空に見えた → `find -mindepth 1 -print -quit`。M2：一覧を読めない mode（0100）のフォルダは空に見え、決まった名前の file（MEMORY.md 等）は Hermes に読まれる → chmod 700 してから mode・持ち主・中身を確かめ、一覧の失敗は止める。L3：確かめから実行までの間 → 起動の確かめの後（実行の直前）にもう一度。L4：`cwd` の中身（AGENTS.md 等が読まれる）と profile の `config.yaml` は前から見ていなかった → 在れば `work_home_has_cwd`・`work_home_has_config` で止める。`check_ok` で承認の期限切れも知らせる。残り（受け入れ）：`.hermes`・`profiles` が link の時は sandbox が本当の path で拒む＝止まる側。起動の段より後の書き（同梱の skill の同期・設定の移し替え・cron の lock）は source の写しからは決められない＝`--check-only` で見る

### 12-7. `--check-only` が `preflight_probe_no_auth_error` で止まった（2026-11-18 17:52 JST）

- **起きたこと**：§12-6 の直しの後の Human の `--check-only`（`t-20261118073100-b6888126`）が、無効な鍵で Hermes を起動する段で止まった。記録（store の `hermes-work-logs/<task>-probe.txt`）は exit 1・stderr `Error: Gateway inaccessible: authorization`。**有料の実行はしていない**（`--check-only`＝job を始めない・試行 0・waiting のまま）
- **原因**：これは Anthropic の 401 ではなく、Hermes の手元の gateway の拒否。v0.22.4 の `hermes -z` は gateway の client だけ（4d04303 の `hermes_cli/main.py` の `_run_oneshot_from_args` → `gateway_chat.launch_from_args` → `gateway_client.connect_gateway` → `gateway_runtime.ensure_gateway_runtime`）。会話の処理は gateway の owner が行い、named profile（`profiles/work`）の owner は root の multiplexer＝**常駐の gateway（sandbox の外・root の本物の鍵と設定）**（`gateway_runtime_multiplex.implied_host_root`）。sandbox は root の config と socket を拒むので、`PermissionError` が `gateway_runtime._refused` の `inaccessible: authorization` になった。止まったのは**安全の側**：つながっていれば、業務は sandbox の外で本物の鍵で動き、無料の確かめも課金されうる。11-13 の設計（と 11-07 の読む確かめ）は `-z` が自分の process で会話すると見ていた。確かめの判定は「401 の文が無い」としか見ず、gateway の止まりを名指せなかった
- **直し**（sandbox の規則は変えない・gateway へはつながせない）：Hermes の in-process の `-z` の本体（`hermes_cli.main._run_and_exit_oneshot` → `hermes_cli.oneshot.run_oneshot`。上流の `tests/hermes_cli/test_oneshot_*.py` が試験している）を、sandbox の中のこの process で動かす。起動は Hermes の launcher が出す runtime command（`hermes --print-runtime-command`＝`hermes_cli/_launchers.runtime_command`：store の python・`-I`・bootstrap）を sandbox の中で読み、最後の entry（`runpy.run_module('hermes_cli.main')`）だけを「gateway の transport を in-process に差し替えてから `main()`」に替える（`lib/hermes-sandbox.mjs` の `inProcessCommand`・`INPROC_ENTRY`）。引数の解釈・home の初期化・設定の読みは Hermes の main のまま。resume は使わせない。形が違えば `hermes_launcher_unexpected` で止める（python は Hermes の root の `hermes-agent`・`tools`・`installs` の下の `python3` で、名前の頭が `.` の段を含まない＝sandbox の中で書ける `installs` の `.leases`・`.install.lock` と profile の home の python は使わない。bootstrap は v0.22.4 の `runtime_command` の文と全文で同じこと。`_run_and_exit_oneshot` の引数が v0.22.4 と違えば起動しない＝Hermes を上げた時は `probe_inproc_unexpected` で止まる）。有料の実行も同じ command だけを使う（課金なしの確かめを全部通った時だけ決まる）
- **判定**（`classifyProbe`）：gateway の止まり（`Gateway inaccessible|absent|starting|…`・`no local fallback`）を先に見て `probe_gateway_transport` で止める＝gateway の「authorization」を鍵の 401 と読まない。401 は Hermes の出力（in-process の 401 は stdout の「rejected your API key」）と usage の file の `failure`・`turn_exit_reason` だけで見る（`\b401\b`＝session_id・token の数の中の数字を拾わない）
- **試験**：`tests/hermes-inproc-20261118.test.mjs`（8 件）。本番と同じ sandbox の規則の中で、launcher の runtime command の写しと `hermes_cli.main` の形の偽物を動かし、そのままなら gateway へ渡して止まる（本番と同じ判定）・`inProcessCommand` なら同じ process で `-z` を受ける（prompt・`-t file`・usage の file・HERMES_HOME＝業務の profile・resume なし）を確かめる。sandbox の通信の規則（TCP 443 と名前解決だけ）が変わっていないことも確かめる
- **未確認**：Hermes 本体の in-process の起動が sandbox の中で 401 まで届くか（sudo の password が要る＝Human の `--check-only`）。`hermes_bootstrap` が依存の版の違いで子の process に起動し直す時は差し替えが外れ、gateway へ渡そうとして `probe_gateway_transport` で止まる（止まる側）
- **独立監査**（2026-11-18 夜・1 名）：原因の見立て（gateway の client・multiplexer・`_refused`）と、in-process の道から本物の鍵・設定・常駐の gateway へ戻る道が無いこと（管理の設定の `fallback_providers: []`・auth と .env の読みの拒否・通信は 443 だけ・bootstrap の起動し直しも `-c` の code を保つ）を確かめた。指摘は high 0・medium 1・low-medium 2・low 3、全部直して試験を足した。M1：usage の file の全文で `401` を探したので、session_id の中の数字で通ったと読めた → `\b401\b`・usage は `failure`・`turn_exit_reason` だけ。LM2：in-process の 401 は stdout の「rejected your API key」だけに出ることがある → 印に足す。LM3：python の許しが `installs` の `.leases`（sandbox の中で書ける）を通した → 頭が `.` の段を拒み `python3` だけ。L4：bootstrap を形だけで見ていた → 全文で照らす。L5：確かめの初めに前の起動を消す。L6：`_run_and_exit_oneshot` は上流でもう呼ばれていない＝引数の形を毎回確かめる。残り（受け入れ）：試験の偽物の main は `_try_fast_chat_launch`・`_prepare_agent_startup` を通らない（本物の通り道は Human の `--check-only` で見る）

### 12-8. 根本の直し：業務の home を常駐の gateway の serve の外へ（2026-11-18 夜・`work_home_has_cron`・`work_home_has_plugins`）

**今の形**。§11・§12-6・§12-7 の `~/.hermes/profiles/work` は、ここから `~/.hermes/e-nexus-work` と読み替える。

- **起きたこと**：§12-7 の後の `--check-only` が `preflight_work_home_has_cron`・`preflight_work_home_has_plugins` で止まった（課金の前・記録は残らない段）。sandbox の中の Hermes は `cron`・`plugins` に書けない＝書いたのは sandbox の外
- **根本の原因**（4d04303 の source・本物の `hermes_constants.py` で確かめた）：常駐の gateway（root の multiplexer）は `~/.hermes/profiles/` の下の「印」（`config.yaml`・`.env`・**`SOUL.md`**・`profile.yaml`・`auth.json`・**`state.db`**：`_PROFILE_IDENTITY_MARKERS`）の在る dir を 30 秒ごとに serve し直す（`gateway/run_profile_reconcile.py`）。cron の時計は serve する全部の profile の store を回し、hook の登録もし直す（`cron/AGENTS.md`）。§12-6 で置いた `SOUL.md` が印になり、`profiles/work` は常駐の profile になった → 常駐が `cron`・`plugins` を書き足し → 確かめが止めた。**確かめ自身が置いた物が次の拒否の元**だった。さらに、そこに置かれた hook・cron は sandbox の外の常駐で動き得る（境界の穴になり得た）
- **これまでの止まりの整理**（全部、課金の前・有料の実行なし）：
  1. `probe_sandbox_breaks_hermes`（§12-6）：Hermes が起動で作るフォルダを sandbox が拒む → 先に作る
  2. `probe_no_auth_error`（§12-7）：`hermes -z` は常駐の gateway へ渡す client → in-process で動かす
  3. `work_home_has_cron`・`work_home_has_plugins`（ここ）：業務の home を常駐が serve → serve の外へ
  - 共通の根：Hermes v0.22.4 の「profile は常駐の gateway が持つ」という作りと、「業務は sandbox の中の別の process で完結させる」という 11-13 の設計の食い違い。11-13 の確かめは sandbox の規則だけで、Hermes 本体と常駐の振る舞いを見ていなかった
- **直し**：業務の home を root の直下の `~/.hermes/e-nexus-work`（Hermes から見ると "custom"）へ移す。profiles/ の外＝常駐は serve しない・cron の時計も hook の登録も回らない。root の下なので `_hermes_root_of` の root は `~/.hermes`＝依存（installs・tools）を共有し download しない。sandbox の規則は同じ形（読み書きの allowlist の中の業務の home の path だけが変わる）。`sandboxArgs` は業務の home を「root の直下の 1 段・profiles と Hermes の名前でない」に限る
- **前の home（`profiles/work`）**：もう使わない。sandbox の中からは読めない・書けない。`SOUL.md`・`state.db` が在る限り常駐は profile として serve し続ける＝常駐は複数の profile の状態のまま。**隔離は §12-9**（`hermes profile delete` は使わない：gateway の停止と全部の削除を伴う）
- **初回と 2 回目以降**：業務の home に sandbox の外から書くのは確かめ（`prepareWorkHome`・hermes の権限）だけ、中から書くのは sandbox の中の Hermes だけ。sandbox は `cron`・`hooks`・`memories`・`skills`・`cwd`・`plugins`・`config.yaml`・`SOUL.md`・`.env` を拒む＝何回動かしても確かめの前提が崩れない。Hermes が中で作る物（`sessions`・`state.db`・`logs`・`cache`）は確かめの対象外
- **失敗の後**：probe の usage は毎回消す。時間切れは perl の alarm と `pkill -f`（確かめは `probe <token>`・実行は `run <token>`）で止め、自動ではやり直さない（`--task <id> --retry`）。sandbox の外に残る物は無い（業務の home の中だけ）
- **判定**（`classifyProbe`）：止まる側を先に見て、ほかの止まりが無く鍵の拒否の印が在る時だけ通す（成功 → 時間切れ → 差し替え → gateway → `PermissionError` → 例外 → 401 の順）。traceback の frame の行と source の行は見ない（行番号の `401`・識別子の `Unauthorized` を鍵の 401 と読んでいた＝監査 11-18 夜の medium）。`probe_hermes_crashed`（起動の途中の例外）を足した。in-process の止まりの文は code の中で `'e-nexus: ' + '…'` と分けて書く（Python の traceback は `-c` の code の全文を出すので、文のままだと何の失敗でも差し替えの止まりに読めた・試験で見つけた）
- **試験**（本物と模擬を分ける）：
  - **本物の Hermes の code**：`tests/hermes-home-layout-20261118.test.mjs`。4d04303 の `hermes_constants.py`（git の blob の sha で固定）を本番と同じ Python 3.14.7 で動かし、前の home は SOUL.md を置いた時から serve の一覧に入る・新しい home は入らず root は `~/.hermes`、を確かめる（`HERMES_SRC` を渡した時だけ。repo に Hermes の code は入れない）
  - **本番の code の通り道・本物の sandbox・Hermes の形の偽物**：`tests/hermes-chain-20261118.test.mjs`。`macSys` を本番と同じ code のまま `layout`（user・path・時間）だけ替えて今の user で動かす。Task Hub → 承認 → inbox → 確かめ（業務の home・sandbox の規則・launcher・無効な鍵の 401）→ 2 回目も同じに通る → 時間切れ → 自動でやり直さない → `--retry` で done → 取り込み → 板 → Bot が `task.status` で読む。sandbox の中から hook・cron・skills・memories・SOUL.md・config.yaml・cwd・root の .env へは書けない・読めない。業務の home に外から物を置けば止まり、片付ければ通る。launcher の形が変われば止まる
  - 本番の `layout` の sandbox の path は前の `productionParams` と同じ（試験で照らす）
- **sandbox の拒否の記録**：macOS は sandbox-exec の拒否を unified log に出さない（手元で拒否を起こしても 0 行）。確かめで止まった時の原因は Hermes の出力の末尾・usage の失敗の文・traceback（store の `hermes-work-logs/`）で読む
- **未確認**（実機）：本物の Hermes の in-process の起動が sandbox の中で 401 まで届くか。手元に同じ版の Hermes を入れて sudo なしで確かめる案は、外への通信を伴う install として Claude Code の自動の許可の判定で断られた（Human の許可があればできる）。実機の hermes ユーザーの install は sudo の password が要る
- **active_profile**：custom の home では Hermes が root の `active_profile` を読んで profile を切り替え得る（4d04303 `main.py` の `_apply_profile_override`）。sandbox が読みを拒むので今は効かないが、確かめで「無いか default」を見て、違えば `hermes_active_profile_set` で止める
- **独立監査**（2026-11-18 夜・2 回目・1 名）：原因（SOUL.md・state.db が印になり常駐が 30 秒ごとに serve・cron の時計が `cron/.tick.lock` を作る）と、新しい home が serve・tick・hook・plugin の対象外で root は `~/.hermes` のままを source で確かめた。指摘 medium 2・low 3、全部直した：M1 判定が traceback の行番号・識別子・時間切れの前の 401 の文で通っていた → 止まる側を先に・frame を除く。M2 前の home を「片付けは任意」と書いていた → 常駐が複数の profile の状態のまま＝片付けを Human の手順に入れる。L active_profile を確かめる。L 業務の home の名前を denylist でなく決まった 1 つに。L docs の pkill の文

### 12-9. 前の業務の home（`profiles/work`）を消さず・常駐を止めずに隔離する（2026-11-18 夜）

- **起きたこと**：§12-8 の手順の `hermes profile delete work` が、gateway の停止とデータの全部の削除の警告を出した。Human が中止した（何も消えていない）。4d04303 の `profiles.delete_profile` は、その profile の gateway の service と process を止め、tombstone を置いてから rmtree する＝「消す」操作で、隔離には使えない
- **使う仕組み**（4d04303 の source と公式の docs で確かめた）：profile の home の空の `gateway.parked`。`docs/user-guide/multi-profile-gateways.md`「Stopping one profile without stopping the host」：host（常駐）は 30 秒ごとの再走査で「adding the marker by hand unserves the profile」、cron の時計からも外す。「Parking does not delete the profile, its sessions, or its scheduled jobs」。中身は見ない（空でよい）。消せば戻る。`hermes_cli/profiles.py` の `profile_is_parked`（file が在るか）と `profiles_to_serve`（serve・tick の呼び手は parked を除く）
- **parked だけでは足りない所**：再起動の時の multiplex の判定（`gateway_multiplex_mode.py:171`）と、動いている gateway が複数の profile の形へ移る判定（`run_profile_reconcile.py` の `_multiplex_for_added_profile`）は `include_parked=True`＝parked の profile も数える。profiles/ の下に在る限り、常駐は複数の profile の形で起きる
- **手順**（`scripts/hermes-work.mjs` の `isolateLegacyProfile`。課金なしの確かめの中で hermes の権限で自動・止めない）：
  1. `profiles/work` が本物のフォルダで hermes の物なら、空の `gateway.parked` を置く（0600・在れば上書きしない・link は辿らない）
  2. 常駐の記録（root の `gateway_state.json`）が印より新しく `served_profiles` に `work` が無く、さらにフォルダの中の file を開いた process が無い（`lsof +D` が空：止めきれない turn が残ると、常駐は記録から外しても state.db・gateway.lock を開いたまま＝`run_profile_reconcile.py` の `_unserve_profile` が早く戻る）と読めるまで、印をその回に置いた時だけ最大 70 秒待つ（再走査は 30 秒ごと）
  3. 読めた時だけ、フォルダごと `~/.hermes/e-nexus-legacy/profiles-work-<時刻>` へ `mv -n`（同じ file system であることを確かめた rename・上書きしない・中身は 1 byte も変えない）。読めなければ parked のまま、次の実行で 1 回だけ見て移す
  - link・持ち主の違い・移す先が在る時は触らない。常駐の gateway は止めない・再起動しない。`e-nexus-legacy/` は profiles/ の外＝常駐は serve しない・sandbox の中からは読めない
- **結果**：印を置いてから次の再走査（30 秒以内）で、常駐は前の home を serve せず cron も回さない（それまでは serve している）。移した後は profiles/ の数が 1 つに戻る。ただし常駐が multiplex の形へ移った時、Hermes は root の `config.yaml` に `gateway.multiplex_profiles: true` を書く（`gateway_multiplex_mode.py` の `persist_resolved_default`）。在れば、常駐は再起動の後も複数の profile の形（profile を決めない secret の読みは止まる側）で起きる。確かめは、この行が在るかを**読むだけで**知らせる。戻すか（その行を消すか）は Human の判断で、AI は常駐の設定を変えない。今動いている gateway の形は再起動まで続く（AI も確かめも再起動しない）
- **戻し方**（要る時だけ）：`mv ~/.hermes/e-nexus-legacy/profiles-work-<時刻> ~/.hermes/profiles/work` → `rm ~/.hermes/profiles/work/gateway.parked`（hermes として）。常駐は次の再走査で serve し直す
- **常駐への変化**：前の home の serve をやめさせ（その profile の adapter・MCP・log の後始末だけ・default の profile は触らない・再起動も drain もしない）、フォルダを移す。前の home は 11-18 にこちらの code が誤って profile にした物で、Human の指示（消さず・止めずに隔離）による
- **独立監査**（2026-11-18 夜・3 回目・1 名）：印で動いている gateway が serve をやめる・default に触らない・`served_profiles` の形・移した後に profile として戻らないことを source で確かめた。指摘 medium 2・low 3、全部直した：M1 記録だけでは file を放した証にならない → `lsof +D` が空であること。M2 移した後も `multiplex_profiles: true` が在れば multiplex で起きる → docs を直し、読むだけで知らせる。L 待つのは印を置いた回だけ。L 再走査までは serve している（文を直した）。L 同じ file system・移した物が dest 自身
- **試験**（本物と模擬を分ける）：
  - **本物の Hermes の code**：`tests/hermes-legacy-isolate-20261118.test.mjs`。4d04303 の `hermes_cli/profiles.py` の `profiles_to_serve` と依存の 10 file（git の blob の sha で固定）を本番と同じ Python 3.14.7 で動かす：今は serve＝[default, work]・再起動の判定＝[default, work] → 印の後 serve＝[default]・再起動＝[default, work] → 移した後 両方とも [default]。新しい業務の home はどれにも出ない。`ruamel.yaml` と `gateway.config._bool_token` だけは空の代わり（この道では呼ばれない）。`HERMES_SRC` を渡した時だけ
  - **模擬**：記録が無い・古い・まだ serve・形が違う・JSON でない間は移さない、外れたと読めたら移す（中身はそのまま・印が増えるだけ）、待つ間に外れれば同じ実行で移す、link・移す先が在る時は触らない、2 回目は何もしない。通し試験（`tests/hermes-chain-20261118.test.mjs`）でも、確かめの中で parked → 次の確かめで移す、確かめの結果は変わらない

### 12-10. `--check-only` が `preflight_hermes_launcher_unexpected` で止まった（2026-11-18 19:46 JST）

- **起きたこと**：§12-9 の後の Human の `--check-only` が、Hermes の launcher の runtime command を読む段で止まった（課金の前・試行 0）。前の profile には `gateway.parked` が置かれた（その回の隔離の段）
- **原因**（store の `hermes-work-logs/<task>-launcher.txt` の実物の出力で確かめた）：bootstrap は 4d04303 の `runtime_command` の文と**全文で同じ**。止めたのは python の path：本番の store の python は `~/.hermes/tools/python-3.14.7+20260901-darwin-arm64/bin/python3`（python-build-standalone の版の名前に `+`）で、`inProcessCommand` の path の字の許しが `+` を拒んだ。試験の偽物は `tools/py/bin/python3` で、実物の名前を通していなかった（11-18 夕方に `ps` で実物の path を見ていたのに照らさなかった）
- **直し**：python の path だけ `+` を許す（argv にだけ使い sandbox の profile に埋めない。空白・引用符・`$`・`\``・`;`・改行・`..` は拒む・置き場所は Hermes の root の hermes-agent・tools・installs だけ・名前の頭が `.` の段は拒む＝前と同じ）。sandbox の規則は変えない
- **実物との照合**（sudo 不要・`tests/hermes-real-install-20261118.test.mjs`）：
  - 実物の出力：本番の launcher が出した runtime command（上の記録の 1 行）をそのまま試験に入れ、受け入れることを確かめる
  - 実物の常駐：今動いている常駐の gateway の command line（`ps` で読める。hermes の home は読まない）の launcher の script が、4d04303 の `hermes_cli/_launchers.py` の `_launcher_script` の出力と**全文で同じ**（6802 byte）＝入っている Hermes の launcher は 4d04303。その python の path を確かめが受け入れる。常駐が見えない時と `HERMES_SRC` が無い時は skip
  - 通し試験（`tests/hermes-chain-20261118.test.mjs`）の偽物の python の置き場所も実物と同じ名前（`+` 入り）にし、本物の sandbox の中で動くことを確かめる
- **確かめの記録**：確かめの結果と途中の知らせ（前の profile の隔離の段の結果・`multiplex_profiles: true` の知らせ）を毎回 store の `hermes-work-logs/<task>-preflight.txt` に残す（鍵・本文は入れない）。止まった時に Human へ表示を聞き直さない
- **sudo なしで実物に照らす手順**（Claude Code が Human に頼む前に毎回）：`HERMES_SRC=<4d04303 の file の dir> node --test tests/hermes-real-install-20261118.test.mjs tests/hermes-legacy-isolate-20261118.test.mjs tests/hermes-home-layout-20261118.test.mjs tests/hermes-chain-20261118.test.mjs`。`HERMES_SRC` の file は `gh api -H "Accept: application/vnd.github.raw" "repos/NousResearch/hermes-agent/contents/<path>?ref=4d04303818b61bf3aa09278af48356315515965b"` で取り、試験が git の blob の sha で照らす
- **再実行と再起動の時の状態**：業務の home（`e-nexus-work`）は 19:46 の回に作られ、中は空のフォルダと決まった SOUL.md だけ（probe は動いていない）＝次の確かめもそのまま通る（2 回目以降の確かめは試験で確かめた）。前の profile は parked のまま＝常駐が再起動しても serve しない。次の確かめで（印は前の回の物なので待たずに 1 回だけ）常駐の記録と `lsof` を見て、外れていれば `e-nexus-legacy/` へ移す。常駐の gateway・`multiplex_profiles` は変えない
- **止まった時の手がかり**（監査 11-18 夜・4 回目）：probe で止まったら、業務の home の一覧と Hermes 自身の log の末尾を sandbox の外（hermes の権限・上限つき・鍵の形は伏せる）で読み `<task>-probe-diag.txt` に残す（拒否の行は macOS が出さない・in-process の -z は会話の間 stdout と logging を止める）。確かめの初めに同じ依頼の前の回の記録を消し、記録の頭に時刻（`at=`）を書く。probe の時間は 120 秒（無効な鍵＝課金なし・in-process の起動は重い）
- **独立監査**（2026-11-18 夜・4 回目・1 名）：実物の 1 行で古い・新しい確かめを比べ原因を確かめた。`+` の許しは argv だけで安全。launcher より後の段（active_profile・`_prepare_agent_startup`・鍵の解決〈auth.json の書きの EPERM は全部の呼び手で抑えられ、環境変数の鍵に落ちる〉・401 の文・2 回目の `prepareWorkHome`）を 4d04303 の code で歩き、次の `--check-only` は launcher を必ず通り、401 まで届くのが約 65%（残りは Anthropic の SDK の有無・時間・拾えない拒否）と見積もった。指摘 medium 2・low 1 を全部直した（手がかり・120 秒・前の回の記録）
- **まだ確かめていないこと**（実機）：本物の Hermes の in-process の起動が sandbox の中で 401 まで届くか（Anthropic の SDK が in-process の python の依存に入っているか・時間）。これより先は入っている Hermes の依存（hermes の home・700）を読めないと手元で動かせない

### 12-11. 初回の実機の実行が `no_result`（結果の file が無い）で止まった（2026-11-18 20:13 JST）

- **起きたこと**：Human の `--paid-ok`（`t-20261118073100-b6888126`）で、課金なしの確かめは全部通り（無効な鍵で本物の Hermes が sandbox の中で起動し 401 まで届いた）、本物の実行は exit 0・Haiku 5.5 の API 4 回（usage：input 10・output 2973・cache の読み 19662・書き 9559 token）。Hermes は依頼（ops_review）の答えを作ったが、結果の file を書けず `no_result` になった（試行 1・job の記録は `no_result`）
- **原因**（store の `hermes-work-logs/<task>.txt` の Hermes の出力）：「the outbox write was blocked by the OS ("Operation not permitted") on two attempts」「[write_file] Failed to write file: Operation not permitted: `…/outbox/.hermes-tmp.3a91a61c1a52`」。Hermes の `write_file` は結果と同じ dir に一時 file（`.hermes-tmp.<16 進 12 桁>`）を `O_EXCL` で作って書き、`os.replace` で結果の名前に付け替える（4d04303 `tools/file_operations_native.py` の `atomic_write`）。sandbox は結果の 1 file しか書かせなかった。11-13 の注の「Hermes の write_file は一時 file を使わず直接書く」は誤りで、試験の偽の Hermes も直接書いていた＝見つけられなかった
- **直し**：sandbox の書きに、結果の dir の `.hermes-tmp.<16 進 12 桁>` だけを足す（付け替え先は結果の 1 file のまま＝他の依頼の結果は作れない・他の名前・他の dir は書けない）。SBPL の regex は `{n}` の繰り返しを効かせない（sandbox-exec で確かめた）＝`[0-9a-f]` を 12 回並べる。残った一時 file は runWork の実行の後の見回りが隔離し、定期の取り込みは `<task_id>.json` しか読まない。課金なしの確かめで、この一時 file を作って付け替えて消せることも見る（`sandbox_result_tmp_unwritable`）＝次は課金の前に止まる
- **試験**：
  - **本物の Hermes の code**：`tests/hermes-result-write-20261118.test.mjs`。4d04303 の `tools/file_operations_native.py`（git の blob の sha で固定・標準 library だけ）の `atomic_write` を本番と同じ sandbox の規則の中で動かす：前の規則では一時 file で EPERM（実機の記録と同じ）・今の規則では結果を書けて一時 file は残らない・2 回目も書ける・他の依頼の結果は書けず一時 file も残らない（`HERMES_SRC` の時だけ）
  - **模擬**：一時 file の名前の形・sandbox の書きの境（一時 file を作れて結果の名前へ付け替えられる・他の結果の名前・他の名前・他の dir は不可）。通し試験の偽の Hermes を本物と同じ書き方（一時 file → `os.replace`）にした
- **前の profile**：この回の確かめの記録では `gateway.parked` のまま、まだ常駐が中の file を開いていた（`still_open`）＝移していない（データはそのまま・常駐は止めていない）。次から記録に開いている process の名前と数も残す
- **やり直し**（Human・有料）：`sh deploy/macos/hermes-work-run.sh --paid-ok --task t-20261118073100-b6888126 --retry`（承認から 24 時間を過ぎているので全文と確認コード）。課金なしの確かめが先に一時 file の書きを確かめる。答えの本文は Hermes の出力として `hermes-work-logs/<task>.txt` に残っているが、結果は outbox の file からしか取り込まない（そこから手で写すことはしない）
- **独立監査**（2026-11-18 夜・5 回目・1 名）：実機の記録と 4d04303 の code で原因（ローカルの write_file はいつも native の `atomic_write`・失敗で shell に落ちない）と、やり直しの書きの道（安全な root の確かめ・結果の読み直し・mode 0640・group `e-nexus-hermes-read` で取り込める）が通ることを確かめた。新しい許しで他の依頼の結果を作る・読む・hardlink する道は無い。指摘 low 3 を全部直した：outbox の下のフォルダ（`<結果>.json/x` の makedirs で結果の名前がフォルダになりやり直せなくなる＝前から在った穴）→ sandbox で結果の dir の下にフォルダを作らせない（`(require-all (vnode-type DIRECTORY) (subpath …))`。並べるだけでは「どちらか」になり file も作れない＝sandbox-exec で確かめた）・空のフォルダは隔離の時に消す。前の profile を移す前の `lsof` の判定が開いていない側に倒れ得た → 出力が空かで判定。確かめの一時 file の 2 つ目の名前を別の乱数に。見積もり：次のやり直しは一回の write_file で `done`（か model が選べば `failed`）


## 13. 2026-12-18 の形（Duet のカードで承認 → 無人で 1 件実行）

Human 決定（2026-12-18）：「Mac に行かずに Duet から全部動かしたい」。承認は Duet のカード（`task.approval = { by:'human', via:'duet_card', … }`・別の作業）。この節は**実行**の側＝有料の Hermes の 1 件を、端末も sudo の password も無しで動かす道。**既定は無効**（今までの `run --paid-ok` は何も変わらない）。

- **入口**：`node scripts/hermes-work.mjs run --unattended [--store <dir>]`。出力は最後の 1 行の JSON（`{"component":"edl-hermes-unattended","code":…,"task_id"?}`）＝code だけ。本文・params・Hermes の出力は出さない（今までどおり store の `hermes-work-logs/`）
- **有効にする条件（全部）**：① local config に `"hermes_unattended": { "enabled": true }`（`loadLocalConfig` が `{ enabled: boolean }` だけを許す。無い・false＝`unattended_disabled`・何もしない・sudo も聞かない）② Human が sudoers を入れた（下）③ 承認済みで inbox へ渡し終えた実行待ち（waiting）の依頼が在る。足すのは Human（config は 0600）
- **選ぶ依頼**：承認の記録が内容と合い（`approvalProblem` が null）、承認から 24 時間以内（`approval.expires_at`）の waiting だけ。**古い承認は聞かずに飛ばす**（`approval_stale`・確認コードも sudo も聞かない・記録は waiting のまま。Human が端末で `run --paid-ok` して確かめ直すか `dismiss`）。古い 1 件が後ろの有効な 1 件を塞がない（`selectNext` の `skip`）。承認は Duet のカードでも端末でも同じ形（実行側は `via` を見ない）
- **inbox の file の確かめ**（2026-12-18 の監査）：Hermes が実際に読む inbox の file が承認した内容（title・body・kind・approval の digest・現在の内容の digest）と同じか、端末の確かめ直しと同じ比べ（`inboxMatchesApproval`）を選んだ 1 件に行う。違えば `inbox_mismatch`（課金も preflight もしない・exit 1。Human が見る）
- **1 回の呼び出しで 1 件**。やり直しはしない（`--retry`・`--paid-ok`・`--check-only` と一緒に使うと引数の検査で拒否。timeout・no_result 等はやり直さず記録のまま＝Human が端末で `--retry`）。承認は一切しない（承認待ちは `approve` しない・`--no-approve` が常に有効）。排他（`hermes-work` の lock）・`hermes-run.active` の印・preflight（課金なしの確かめ）・sandbox は今までと同じ
- **sudo**：`sudo -v` は使わない（enexus 自身の sudo の timestamp を更新する＝無人で回すたびに管理者の sudo が password なしになりうる・2026-12-18 の指摘）。入口の確かめと macSys の preflight（`productionLayout({unattended:true})` の hostCheck）は、`sudo -n -u hermes -H /bin/test -d /`（NOPASSWD の list に在る無害な command）だけ。無人の経路は `-u hermes` の無い sudo も呼ばない（test で固定）。対話の経路（`--paid-ok`）の `sudo -v` は今までどおり。通らなければ `sudo_not_configured`・課金も preflight もしない・記録は waiting のまま（exit 1＝cycle の段が problem になり、host-health が続けば知らせる）。実行中の `hermes` ユーザーへの切り替え（`sudo -n -u hermes -H …`）は今までの `macSys` のまま
- **code と exit**：exit 0＝`unattended_disabled`・`nothing`・`not_connected`・`busy`・`approval_stale`・`done`・`failed`・`result_waiting`／exit 1＝`sudo_not_configured`・`preflight_*`（課金の前の確かめで止まった）・`timeout`・`no_result`・`result_rejected` ほか
- **5 分の回への組み込み**（`scripts/task-hub-cycle.mjs`）：5 分の回だけ（`--quick` は走らせない）。`run`・`collect_hermes` の後・業務の段と `push` の前に段 `hermes-auto`（`hermes-work.mjs run --unattended`）を、`hermesAutoDue`（config が有効 **かつ** 渡し終えた waiting の hermes.task が在る）の時だけ。PAUSE の間・Hermes の実行の印が在る間は走らせない。時間の枠は `HERMES_AUTO_TIMEOUT_MS` = 600 秒（最悪の合計：preflight 約 280 秒〈前の profile の隔離の待ち 70・launcher 50・課金なしの起動の確かめ 140・他〉＋実行 150 秒＋ run.lock の待ち 160 秒。途中で殺すと job が interrupted＝有料のやり直しが要る）。`CYCLE_LOCK_MAX_MS` は 25 分に延ばした（他の段 480 秒＋ 600 秒 ＝ 18 分が収まる）。長い回の間は次の 5 分の回が最大 90 秒待って busy になりうる（problem として残る）。結果の依頼元への返却は同じ回の後ろの `push` 段（hermes -z の結果は `hermes-auto` の中で取り込み済み）
- **sudoers の提案（Human の手順・まだ入れていない）**：`deploy/macos/sudoers-e-nexus-hermes.PROPOSAL`。`enexus` が `hermes` ユーザーとしてだけ、`macSys` が使う command（`/bin/test`・`/bin/mkdir`・`/bin/chmod`・`/bin/rmdir`・`/bin/rm`・`/bin/cat`・`/bin/sh`・`/usr/bin/env`・`/usr/bin/grep`・`/usr/bin/pkill`・`/usr/sbin/lsof`）を NOPASSWD で許す。`/bin/sh` と `/usr/bin/env` は引数を絞れない＝実質「`enexus` が `hermes` として任意の command を動かせる」強さ（hermes は管理者ではなく、Hermes は sandbox の中で動く）。**当面は入れないことを勧める（2026-12-18 の監査）。選択肢 B（root 所有の wrapper）ができるまで、sudoers は入れない。** **この許可は強い**：enexus の user で動くどの process（AI の session を含む）も、hermes として何でも動かせ、Hermes の API の鍵の file も読める。入れる判断は Human。**より安全な代案 B**：root 所有の wrapper を 1 つ作り、sudoers はその 1 つだけを許す（固定の preflight・run の手順だけを実行・別の発注）。`Defaults:enexus verifypw = any` は入れない（`sudo -v` を使わないため不要で、入れると enexus の root の sudo が password なしになりうる）。入れた後は `sudo -n -u hermes -H /bin/test -d /; echo $?` が 0 になることを確かめる。入れ方・戻し方（file を消すだけ）は PROPOSAL の冒頭
- **試験**：`tests/hermes-unattended-20261218.test.mjs`（無効＝何もしない・sudo -n 失敗＝課金なし・古い承認は飛ばす・有効な承認で 1 件だけ done・`--retry` 拒否・cycle の段は 5 分の回かつ有効の時だけ）。実機の確かめ（sudoers を入れた後の本物の無人の 1 件）は Human の後

## 14. 2026-12-21 の形（Jev が振る・上限の中は承認なし・root 所有の専用スクリプト hermes-op）

Human 決定（2026-12-21）：「Hermes を使うかは Jev が決める。Hermes の有料の実行は上限（Haiku だけ・月 1,000 円）の中なら承認なしで自動。超えそうな時と取り返しのつかない作業の時だけ確認カード。12/18 に保留にした sudo の広い案は使わない。Hermes の API キーを、普段のユーザーで動くほかのプログラムから読めない作りにする」。

- **入口**：Duet の `work.request`（kind `analyze`）。誰が動くかは executor-route の `work-*`（`docs/duet-mac-mini-usage-2026-12-18.md` §2）。上限の中なら Task Hub が Hermes の inbox へ 1 件渡す（`authorization: { by: 'budget' }`。Human の承認を名乗らない＝`approval_record: null`）。上限を超えそうなら承認待ち（カード）→ 押した後だけ渡す（`approval_record` つき）。`hermes.task` の道（承認つき）は今までどおり。
- **無人で選ぶ 1 件**（`runWork` の unattended）：Human の承認が内容と合い期限内か、上限の中の根拠（`budgetAuthOf`：ai_check・Gateway の candidate・route の executor が hermes・渡した時の digest が今の内容と同じ）が期限内（渡してから 24 時間）の物だけ。inbox の file が渡した内容と同じか（`inboxMatchesApproval`）も見る。上限の中の物は実行の直前に今月の使用額をもう一度見て、届いていれば実行せず `budget_hold`（終わり・依頼元へ返す＝出し直すとカード）。
- **hermes-op**（`scripts/lib/hermes-op-build.mjs` が生成する perl 1 つ・`/usr/local/libexec/e-nexus-hermes/hermes-op`・root:wheel 0755）と sudoers（`/etc/sudoers.d/e-nexus-hermes-op`：`enexus ALL=(hermes) NOPASSWD: <その path>` の 1 行＝hermes として、その 1 つだけ。root にはならない・`/bin/sh`・`env` は許さない）。入れるのは Human（`deploy/macos/install-hermes-op.sh`・中身を見せて y で進む・入れた後に ping が通り `cat <鍵の file>` が拒まれることを確かめ、Task Hub の `hermes_unattended` を有効にする）。
  - sub-command は `ping`・`check <task> <token>`・`probe <task> <token>`・`run <task> <token> <kind>`・`spend`・`diag` だけ。引数は形で検査（task id・16 進 12 桁・kind は `none` と `KIND_GUIDES` の名前）。path・環境変数・sandbox の profile・prompt・起動の command は生成の時に焼き込む（enexus は選べない）。%ENV は空にしてから決まった物だけ子に渡す（`ANTHROPIC_BASE_URL`・`PYTHONPATH` 等を外から入れられない）。鍵は hermes-op の中で hermes の権限で読み、子の環境にだけ入れる。出力の末尾は鍵そのものと鍵の形を伏せる。
  - **止める上限**は hermes の台帳（`/Users/hermes/work/e-nexus-op/spend.jsonl`・0700）で hermes-op が守る：月 2,000 円（カードで押しても越えない）・1 日 60 件・同時に 1 件（flock）。1 件が 30 円を超えた・model が Haiku でない・成功なのに usage が無い時は `tripped` の印で以後の実行を全部止める（戻すのは Human）。時間切れで usage が無い時は 1 件の上限を額に数える。Task Hub の側も `budget_tripped`・`hard_cap` を印（`hermes-budget-tripped`）に残し、次の analyze は Jev がカードにする。
  - 課金なしの起動の確かめ（無効な鍵の probe）は、同じ launcher の間は 6 時間に 1 回（store の `hermes-op-probe.json`。enexus が書ける＝偽れるが、飛ばせるのは課金なしの確かめだけ。sandbox と鍵の扱いは run が毎回守る）。前の業務の home の隔離と multiplex の注意は端末の `--paid-ok` の道だけが行う（止める条件ではない）。
- **起動の速さ**：`task-hub-cycle.mjs` の quick 回（10 秒ごとに取りに行く）が、渡した直後に background の `scripts/hermes-auto.mjs` を起こす（回は待たない）。hermes-auto は待ちが無くなるまで最大 5 件、1 件ごとに VPS へ返す。最後の結果は store の `hermes-auto-last.json`（5 分の回が読み、問題なら段の問題として残す）。
- **独立監査（2026-12-21・fable・1 名）の後に直した物**：実行を途中で殺しても台帳に載る（実行の前に 1 件の上限で予約の行を書き、終わりに精算の行。殺せる signal は実行の間すべて受け止める）・時間切れや usage の無い実行は 1 件の上限で数える（偽の小さい usage で少なく見せない。Task Hub の月の額も同じ数え方）・出力の切れ目で鍵の一部が出ない（切る前に余分に読んで伏せてから切る）・前の実行の会話（state.db・sessions・logs）を実行の前に消す（上限の中の実行は Human が依頼を読まない＝他の業務の前の会話を読ませない）・台帳が大きすぎる時は止める・インストーラは確認の後の差し替えを入れた後の sha と sudoers の 1 行の一致で見る（違えば消す）・作業中の変更がある repo からは入れない・途中で止まったら sudo の時刻を捨て入れた物を戻す。Task Hub 側：kind code はカードの承認では始めない（Jev が claude-code を選んだ時だけ）・1 日 10 回まで。
- **限界（正直に）**：model の違い・1 件の額は実行の後に分かる（止めるのは次から。hermes-op は `--model` を渡していない＝Hermes の管理の設定の Haiku が頼り）。**hermes-op 自身は承認・上限の中の根拠を見ない**：enexus のどの process も inbox に file を置いて `run` を呼べる＝同じ user の process に対する本当の上限は止める上限（月 2,000 円・1 日 60 件）で、普段の上限（1,000 円）とカードは Task Hub（enexus の側の code）が守る線（Duet・VPS からは越えられない：route・class・digest は Mac が計算する）。業務の home の top の名前は `.env`・`plugins`・`config.yaml` だけを拒んでいる（Hermes 0.22.4 が他の file から base_url を読むかは hermes の home を読めず確かめていない）。hermes ユーザーの側（Hermes の管理の設定・Console の月の上限）は Human の物。VPS が乗っ取られた時の承認の封の偽造（`docs/duet-approval-card.md` §3）は上限の中の実行には関係しない（上限の中は承認を使わない）が、上限の中の実行は誰の依頼でも起こせる＝bot 鍵の保管が守り。
- **試験**：`tests/hermes-op-20261221.test.mjs`（引数・user・check・probe・run・止め・鍵が出ない・環境を引き継がない・生成の profile が buildProfile と同じ）・`tests/work-request-20261221.test.mjs`（上限の数え方・Jev の振り分け・受け付け・handler・板・runWork・quick 回・hermes-auto）・`tests/hermes-unattended-20261218.test.mjs`。
