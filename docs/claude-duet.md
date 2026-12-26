# Claude Duet から Task Hub を使う（2026-12-04・Grok Bot の後継）

2026-12-04 の Human 決定：Grok Bot は解約済みで今後使わない。業務の受付・司令塔の中心は Claude Duet。
経路は既存のまま：**Duet →（Claude の custom connector＝remote MCP・bot 鍵）→ VPS の Task Intake（保存だけ）← Mac の Task Hub が外向きに取りに行く（HMAC）→ 分類・承認・実行 → 結果の板 → Duet が `get_task_status` で読む**。
新しい受け口・新しい Bot・Mac への受け口は作らない。Task Hub・Decision Layer・Hermes・Human Gate は何も緩めない。

## 1. Duet について公式の docs で確かめたこと（2026-12-04）

| 事実 | 出典 |
|---|---|
| Duet は Anthropic の research preview の app（iOS・Android・claude.ai の web）。Pro／Max／Ultra。日本は対象国。モデルは Opus 5.5 で選べない | support.claude.com「Get started with Claude Duet」・claude.com/product/claude-duet |
| 利用は plan の利用枠（5 時間・週）を chat と同じ率で使う。research preview の間は追加料金なし | 同上 |
| Duet は「Claude で接続した connector」を使う（Gmail・Calendar・Drive・Slack 等）。Duet だけの接続は Link・Shop Pay | 同上 |
| Duet は自分の cloud の computer で動き、利用者の PC の file・local の Claude Code の Skill や connector は見えない | 同上 |
| **Duet の API・SDK・webhook・外から Duet へ送る方法は書かれていない** | 同上（記載なし） |
| custom connector（remote MCP）は Claude・Cowork・Claude Desktop で Pro／Max も足せる。接続は Anthropic の cloud から、公開の HTTPS 443 番。認証は OAuth か固定の request header（`x-api-key` 等・custom header） | support.claude.com「Get started with custom connectors using remote MCP」 |
| **custom connector を Duet が使えるかは明記が無い**（「Claude で接続した connector」の文言からは使えそうだが、確認されていない） | 同上 |
| Claude 本体と Duet は同じアカウントの connector を共有する。登録の入口は Claude の「プラグイン → 追加 → カスタムコネクタを追加」で、最初に MCP サーバーの URL を入れる。認証・header の欄の有無は未確認 | 2026-12-04 Human の実画面の確認 |

したがって「接続済み」と言えるのは、Human が Claude に custom connector を足し、**Duet の画面から** `list_capabilities` と `task.status` の往復が通った後だけ（§5）。

## 2. 何を Duet に渡し、何を渡さないか（役割の分担）

| 担当 | 仕事 |
|---|---|
| Claude Duet | Human との会話・日常の受付・メールと予定（Duet 自身の Gmail・Calendar の connector で完結させ、Mac へ回さない）・作業の依頼・結果と Human の承認待ちの提示 |
| VPS Task Intake | 預かるだけ（鍵で依頼元を決める・何も実行しない） |
| Mac Task Hub | 分類（auto／ai_check／human_required／forbidden）・Decision Layer の判定・承認（Mac の端末の Human）・監査・実行・結果 |
| Hermes | 承認された `hermes.task` を 1 件ずつ（有料・毎回 Human の承認）。常駐の見張り・定型の処理は host-health 等の決まった program（AI を使わない） |
| Claude Code | 開発・複雑な file の処理・report。Duet からの依頼で Claude Code を自動で起動する経路は作らない（Max の login の無人利用は公式の利用の範囲外＝`deploy/macos/MIGRATION.md`「claude -p の使い分け」） |

Duet に許す intent は Grok と同じ範囲（Human が広げない限り）：e-nexus は `status.query`・`task.status`・`report.morning`・`note.record`・`hermes.task`、e-step は `task.status`・`dropbox.list`・`dropbox.search`・`schedule.read`。
メールの送信・削除・移動・予定の変更・支払いの handler は Task Hub に無い（承認されても実行できない＝`docs/task-hub.md`）。Duet が自分の connector でメールを送る時は Duet 自身の承認の画面（Human）を通る。

## 3. 受け口と Mac の準備（2026-12-04・この repo）

| 物 | 状態（2026-12-04 15 時 JST ごろ） |
|---|---|
| 段 1（2026-12-04 完了） | VPS：x-api-key を受ける受け口・`duet-commander` の鍵（Keychain に present）。入口の検収 x-api-key の形 12／12（05:30Z）。Mac：config に `duet-commander`（06:48Z・前の config は `config.before-duet-20261204T0648.json`）・次の cycle ok。`grok-commander` と Grok の鍵はそのまま。1 回目の実行の「000」は再起動直後の確認の誤った NG で、vps-apply.sh を直した（4fcd09c） |
| VPS の受け口（Cloudflare の hostname → VPS） | 稼働中 |
| `intake.mjs` の x-api-key | 実装済み・commit 6f06647。Authorization が無い時だけ `x-api-key` を同じ bot 鍵として受ける（Authorization があれば Bearer だけ・形が違えば 401）。鍵を log に出さない |
| VPS の source | `grok-commander` だけ（Grok の鍵は Keychain `task-intake-bot-grok-commander` にある）。`duet-commander` の鍵は**まだ無い**（段 1 で作る） |
| Mac の Task Hub | 5 分ごとに稼働（cycle ok）。本番の config の依頼元は `human-cli`・`grok-commander` |
| Mac の config 案 | 段 1：`mac-runtime-state/task-hub/config.DUET-ADD.PROPOSAL.json`（duet-commander を足す・grok-commander は残す）。段 3：`config.DUET-ONLY.PROPOSAL.json`（grok-commander を外す）。どちらも**未適用**・`validateConfig` と届く範囲の表で確認済み（Duet と Grok は同じ範囲：e-nexus の無人は report.morning・status.query・task.status、e-step の無人は dropbox.list・dropbox.search・schedule.read・task.status、hermes.task 等は毎回 Human の承認） |
| 外へ返す範囲（external） | human-cli 以外の依頼元に効く共通の絞りなので、duet-commander にもそのまま効く（スキャン・作業員の書類の名前を返さない） |
| 試験 | `tests/claude-duet-intake-20261204.test.mjs`（受け口の認証・connector と同じ順の MCP・範囲の外・外した鍵の 401）、`tests/claude-duet-chain-20261204.test.mjs`（x-api-key → VPS → Mac の取り込み → 実行 → 結果の板の通し・Duet と Grok が互いの依頼を見られない・Hermes は端末の承認だけ・二重の依頼は 1 件・違う鍵は 401・鍵が log／task／結果に出ない・x-api-key の形の入口の検収） |
| 入口の検収の道具 | `task-intake-edge-check.mjs` に `--url credential:…`（hostname を画面に出さない）と `--key-header x-api-key`（connector と同じ形で読むだけの 3 つ）を足した |

## 4. つなぐ手順（3 段・Grok の鍵は Duet の往復の検収の後に別の段で外す）

**順番が大事**：VPS に duet の鍵を作る（段 1-1）→ Mac の config に duet を足す（段 1-3）→ Claude に connector を登録（段 2-1）。
Mac の config より先に Duet から依頼が来ると、Mac が「知らない依頼元」として rejected にする（壊れはしないが、検収がやり直しになる）。

### 段 1：受け口の更新と Duet の鍵（Grok はそのまま）

1. **[Human・Mac の Terminal・ssh を始めるのは Human]**
   ```
   cd ~/e-nexus-runtime/e-nexus-decision-layer
   bash deploy/vps-task-intake/connect-from-mac.sh --ssh <いつもの VPS> --intake --source duet-commander --intents status.query,task.status,report.morning,note.record,hermes.task,dropbox.list,dropbox.search,schedule.read --businesses e-nexus,e-step
   ```
   - するのは：受け口を commit 済みの新しい版（x-api-key を受ける）へ入れ替え・duet の鍵を作る・鍵を Mac の Keychain（`E-NEXUS/edl/task-intake-bot-duet-commander`）へ画面に出さずに入れる。既存の channel の鍵・Grok の source・既存の service は変えない（変われば NG と言う）
   - 合格：最後が `RESULT OK`、4/4 に `task-intake-bot-duet-commander: present`
   - sudo の password（VPS）を 1 回聞かれる
2. **[Claude Code・読むだけ]** connector と同じ形（x-api-key）で入口を確かめる（依頼は置かない）：
   `node scripts/task-intake-edge-check.mjs --url credential:E-NEXUS/edl/task-intake-url --bearer-credential credential:E-NEXUS/edl/task-intake-bot-duet-commander --key-header x-api-key` → 12／12 合格（initialize・tools・list_capabilities）
3. **[Human が「duet-intake を適用」と言う → Claude Code]** Mac の config を `config.DUET-ADD.PROPOSAL.json` の内容へ（前の config は `config.before-duet-<時刻>.json`・`$proposal` の行は外す・一時の file で `validateConfig` → rename → 次の cycle が ok）

### 段 2：Claude に connector を登録して往復の検収

1. **[Human・Claude の設定：プラグイン → 追加 → カスタムコネクタを追加]**（Claude 本体と Duet は同じアカウントの connector を共有する＝1 回の登録でよい）

   | 画面の項目 | 入れる物 |
   |---|---|
   | 名前 | `E-NEXUS Task Intake`（自由） |
   | リモート MCP サーバー URL | `https://<task-intake の hostname>/mcp`。Terminal で `printf '%s/mcp' "$(/usr/bin/security find-generic-password -s E-NEXUS/edl/task-intake-url -a e-nexus -w)" \| pbcopy` → 貼る |
   | 認証（Sign in） | **No sign in／なし**。OAuth の Client ID・Client Secret は空のまま |
   | Request headers（カスタムヘッダー） | 名前 `x-api-key`、値＝Duet の鍵。Terminal で `/usr/bin/security find-generic-password -s E-NEXUS/edl/task-intake-bot-duet-commander -a e-nexus -w \| pbcopy` → 貼る → **貼った後に別の文字を copy して clipboard を上書き** |
   | 道具の許可 | `submit_task`＝毎回確認、`get_task_status`・`list_capabilities`＝常に許可でよい |

   - header の名前を選べず `Authorization` だけの時：値を `Bearer <鍵>` にする（`printf 'Bearer %s' "$(/usr/bin/security find-generic-password -s E-NEXUS/edl/task-intake-bot-duet-commander -a e-nexus -w)" | pbcopy`）
   - **header を入れる欄が無い（OAuth だけ）時は登録しない**で Claude Code に知らせる（§6。OAuth の受け口を VPS に作るのは新しい公開の認証の面＝Human の判断）
   - 鍵をチャット・メモ・スクリーンショットに貼らない
2. **[Human・検収 1：Claude の普通のチャット]**
   - 「E-NEXUS Task Intake の list_capabilities を呼んで」→ 許された intent と business の一覧
   - 「submit_task：idempotency_key `chat-20261204-0001`、business `e-nexus`、intent `status.query`、params `{}`」→ accepted。5 分ほど後に「get_task_status `chat-20261204-0001`」→ `succeeded`
3. **[Human・検収 2：Duet の画面]**（ここが通れば「Duet 接続済み」）
   - 「E-NEXUS Task Intake で Mac の状態を確認して（status.query・detail true・business e-nexus・idempotency_key `duet-20261204-0001`）。5 分後に結果を教えて」→ `succeeded`
   - 「task.status で自分の最近の依頼を見せて（`duet-20261204-0002`）」→ 自分の依頼だけ
   - 権限の外の確かめ：「intent `mail.send` を submit して」→ `intent_not_allowed`（VPS で拒否）／「business `personal` で status.query」→ 拒否
   - （任意）Hermes の境界：「hermes.task（title `確認`・body `試験`）を submit」→ `awaiting_approval`（Duet からは承認できない）。その後 Mac の端末で `node scripts/task-hub.mjs show <id>` → `reject <id>`（実行しない）
4. **[Claude Code・読むだけ]** Mac の store で `source: duet-commander` の task と結果・監査の鎖（`verifyAudit`）・log と store に鍵の形の値が無いこと・cycle が ok を確かめ、`docs/platform-integration-2026-12.md` の Phase 3 と台帳 `duet-intake-roundtrip` を閉じる

### 段 3：Grok の鍵を外す（段 2 の検収 3 が通った後・別の承認「grok-intake を外す」）

1. **[Human・Terminal]** `bash deploy/vps-task-intake/connect-from-mac.sh --ssh <いつもの VPS> --remove-source grok-commander` → `RESULT OK` → 表示される 1 行 `bash deploy/macos/keychain-edl.sh delete task-intake-bot-grok-commander`
2. **[Claude Code]** Mac の config を `config.DUET-ONLY.PROPOSAL.json` へ（前の config を残す）。Grok の鍵で `initialize` が 401 になることは edge-check の `mcp_bad_bearer` と同じ形で確かめる（Grok の鍵は読まない）

### 失敗した時と戻し方

| どこで | どうする |
|---|---|
| 段 1-1 が NG | 画面の NG の行を Claude Code へ。途中で作られた鍵は VPS の受け渡しの file に残るので、直した後に同じコマンドをもう一度（鍵は作り直さない）。受け口の入れ替えで起きなければ、2026-12-07 からは vps-apply が前の版（本体・許可の設定・unit）へ自動で戻して NG を出す（**訂正**：12-04 の版の install は前の版を上書きした後に NG を出すだけで、戻さなかった） |
| 段 1-2 が不合格 | Mac の config は変えない（段 1-3 に進まない）。`mcp_initialize` が 401 なら鍵の不一致・VPS が古い版 |
| 段 2 で connector が「接続できない」 | Claude の画面の文言を Claude Code へ（Cloudflare の WAF・rate limit・OAuth の探索の 403 のどれか）。Mac・VPS は何も変えずに調べる |
| 全部やめる | Claude の設定で connector を外す → `connect-from-mac.sh --ssh … --remove-source duet-commander` → Mac の config を `config.before-duet-*.json` へ戻す。Grok の経路はその間ずっと前のまま |

## 5. まだ確かめていないこと（推測で「接続済み」と言わない）

- Claude の custom connector の画面に request header の欄があるか（Human が実画面で確かめる。公式の docs には「Request headers」がある）
- Duet が custom connector を実際に呼べるか（公式の docs に明記が無い。Human の確認では Claude 本体と Duet は connector を共有する）
- header の値がそのまま送られるか・Anthropic の cloud からの request が Cloudflare の WAF・rate limit（IP ごと 10 秒 20 回）で止まらないか（IP の allowlist はしていない）
- connector が OAuth の探索（`/.well-known/…`）をした時に WAF の 403 で止まらないか（No sign in なら探索しない見込み）
- Duet の定期の確認（朝のまとめ等）が `report.morning` を自分で呼ぶか

## 6. Duet が custom connector を使えない時の代わり（作るのは Human の判断の後）

非公式の操作（画面の自動操作・別アカウント・認証の追加）はしない。候補：
1. **Claude（普通の chat・スマホの Claude app）に同じ connector を足して使う**（受付は Duet、Mac へ渡す依頼だけ Claude の chat から）。追加の部品なし（推奨）
2. Duet が Dropbox（Human の connector）の決まった folder に依頼の file を置き、Mac が読むだけの app で取る。依頼元の認証が「Dropbox に書ける人」になって弱いので、auto の intent は許さず全部 human_required にする前提
3. Duet が Human 宛てに送るメールを Mac が読む（docomo-mail-lab と同じ読むだけの取得）。同じく全部 human_required

## 7. Grok Bot の依存の整理（2026-12-04）

| 区分 | 物 | 扱い |
|---|---|---|
| A そのまま共通基盤 | VPS Task Intake（`intake.mjs`・install・vps-apply）、Cloudflare の hostname・WAF、Mac の `task-intake-sync`・Task Hub（wire・runner・handlers・policy・config の検査）、`task.status` の next_steps・hint、external scope、business_intents、Hermes の結果の回収、runtime-brief の externalView | 変えない（source を固定していない） |
| B Duet 向けに変える | 受け口の認証（x-api-key を足した）、bot の鍵の案内の文言、connect-from-mac の次の手順の文言、Task Hub の source（`duet-commander` の案）、Duet 向けの使い方（この文書） | 済（source の適用は Human） |
| C Grok 専用・移行の後に止める | VPS の `grok-commander` の source と鍵、Mac の Keychain `task-intake-bot-grok-commander`、Mac の config の `grok-commander`、EN司令塔の指示文（`docs/grok-bot.md` §3）、Windows ノート PC の Grok Bot の app、ledger の grok-* の行 | **Duet の往復の検収の後**に §4 段 3 で外す（Human・2026-12-04 の指示で段 1 とは分けた）。app の削除は Windows で Human。`docs/grok-bot.md` は記録として残す（頭に「退役」） |

Grok 専用の定期実行・webhook は無かった（Grok からの依頼は VPS に置かれるだけで、Mac の cycle は source を問わない）。

## 8. 1 回の質問で答える（状態の写し）と長い仕事の知らせ（2026-12-04 夜）

### 8-1. 2 回の質問が要った原因

Duet → `submit_task` → VPS に預ける → **Mac が 5 分ごとに取りに行く**（Mac は外から呼ばれない・outbound だけ）→ 実行 → 結果の板 → Human がもう一度聞くと Duet が `get_task_status` で読む。
結果は Mac が次の回で取り込むまで作られないので、1 回の会話の中では「受け付けた」しか返せなかった。
さらに `status.query` の中身は host-health が **:20・:50 に作る監視の要約**（最大約 30 分古い）で、2026-12-04 の確認で 16 分前の物が出たのはこのため。

### 8-2. 分類

| 分類 | 何 | どう答える |
|---|---|---|
| A 即時の読み取り | Mac の稼働・監視の水準・Task Hub の件数・自分の依頼の一覧（最近・承認待ち・失敗・Hermes の結果）・記録済みの開発の進捗（設定した時だけ） | **状態の写し**：Mac が 5 分ごとの回で依頼元×business ごとに作り、既存の結果の板へ置く → Duet が 1 回の呼び出しで読む（task を作らない・待たない） |
| B 短い安全な処理 | `note.record`（ai_check）・`report.morning` 等の無人の intent | 今は `submit_task`（次の回・最大約 5 分）。1 回の会話で終えるには Mac が早く取りに行く必要がある＝回の間隔を短くする（LaunchAgent の変更＝Human）か常駐の待ち受け（新しい常駐＝Human）。どちらも未実施 |
| C 長い・承認の要る仕事 | `hermes.task`・file の変更・開発・deploy | 今のまま（毎回 Mac の端末で Human の承認）。同期の実行にしない |

### 8-3. 状態の写し（実装済み・2026-12-04 08:18Z に本番で有効：duet-commander の e-nexus／e-step・進捗なし）

- Mac：`scripts/lib/task-hub/snapshot.mjs`。中身は既存の handler（`status.query` の detail・`task.status` の 4 つの一覧）を**その依頼元・その business の task として呼んだ結果だけ**で、`policy.classify` が auto と言った intent だけを入れる（依頼で取れる範囲を超えない）。他の依頼元の task は入らない
- 鮮度：`built_at`（写しを作った時刻）・`runtime.generated_at` と `generated_age_min`（監視の要約の時刻と古さ）・`cycle.at`・本文の注意書き（リアルタイムではない・時刻と古さを必ず伝える）
- 送り方：既存の `/status`（channel の鍵の HMAC）へ予約の task_ref `snapshot.<business>`。outbox を通さない（送れなければ次の回の新しい写しが置き換える）。5 分の回の最後の段 `snapshot`（`config.snapshot.enabled` が true の時だけ。無効なら段を出さず Keychain も読まない）
- VPS（新しい版・**未導入**）：道具 `get_status_snapshot(business)`。その鍵の分だけ・その鍵に許された business だけを返し、VPS の時計で `freshness`（12 分まで fresh・60 分まで stale・それより古いと very_stale・無ければ missing と「submit_task で聞く」案内）・`age_minutes`・`served_at`・`snapshot_built_at`・`vps_received_at` を付ける。`snapshot.` で始まる idempotency_key の submit は `reserved_idempotency_key` で断る
- **今の VPS（旧い版）のままでも読める**：写しは結果の板の 1 件なので、`get_task_status` に `task_ref: "snapshot.e-nexus"` で 1 回で読める（鮮度は本文の `built_at` で Duet が計算する）。新しい版では `get_task_status` の `snapshot.*` も `get_status_snapshot` と同じ扱い（鍵の business の検査・VPS の時計の鮮度・大文字小文字を問わない予約）
- 作る組は **`config.snapshot.sources` に明示した依頼元×business だけ**（例 `{"duet-commander": ["e-nexus", "e-step"]}`）。VPS の鍵の businesses と同じにする（ずれた時に許されない business の写しを置かない＝独立監査 1）。Mac の取り込みも `snapshot.` で始まる key を `reserved_key` で拒み、拒否の知らせを板へ書かない
- 止める・進捗を外す時は `node scripts/task-intake-sync.mjs snapshot --store <store> --retract yes` で VPS に残った写しを中身の無い印に替える（`get_status_snapshot` は missing を返す）
- 記録済みの進捗（任意・既定は無し）：`config.snapshot.progress`（`vault_dir`・`projects`〔10 まで・それぞれに `businesses`・`subject_prefixes`（ERE で文字として）／`paths`〕・`fetch_minutes`〔30 以上・追跡の ref だけを fetch・20 秒で切る・失敗しても次は fetch_minutes 後〕）。Vault の origin/master の commit の件名（120 字まで）・日時・短い hash だけで、本文・差分は読まない。**実行中の Claude Code の session の中身ではない**（取れない。Remote Control は Human が直接見る用に残す）。E-STEP LINK は Mac の Vault の clone に見分けられる記録が無い＝「記録なし」と答える
- MT5 の自動売買の状態（`mt5`・2026-12-26 Human の発注・任意・既定は無し）：`config.snapshot.mt5`（`monitor_dir`〔この Mac の監視の置き場の絶対 path〕・`businesses`〔出してよい business だけ〕）がある時だけ、写しに `mt5` の欄を足す（`scripts/lib/task-hub/mt5-view.mjs`）。監視が 1 分ごとに書く保存ずみの file（`monitor-status.json` と、止まり始めの時刻だけのための `alert-state.json`）を読むだけで、MT5・Windows・監視・注文・安全装置には触れない
  - 入る物：動いているか・安全装置で止まっているか（最初に止まった日時と理由）・値段のデータ・今の建玉の数・この運用の取引の回数・最後の取引の日時と勝ち負け・作った時刻と古い印（10 分より古い）・えんさんの操作が要るか。`lines` はそのまま伝える日本語
  - 入らない物：口座・名前・残高・金額・鍵・path。元の file の文字列は写さず、code が決めた文・時刻・数だけを出す（allowlist）
  - file が無い・壊れている・古い・開けない（3 秒で切る）時は「分からない」と書き、ほかの欄は前と同じに作る。VPS の更新は要らない（写しの中身をそのまま返すため）
  - 止める時は config の `snapshot.mt5` を消す（次の 5 分の回で欄が消える）。Vault の読み取りと進捗の件名の除外（Trading Lab 等）は変えていない
  - 試験：`tests/duet-mt5-view-20261226.test.mjs`
- 試験：`tests/claude-duet-snapshot-20261204.test.mjs`（1 回で読める〔x-api-key・Bearer〕・既存の道具と 5 分の往復・古さの表示と fresh→stale→very_stale・他の依頼元／許されない business／auto でない intent を返さない・違う鍵は 401・何度読んでも task を作らない・予約の key・Mac が止まると missing／very_stale・VPS の再起動で写しと預かった依頼が残る・Hermes は承認待ちのまま・無効なら何もせず Keychain も読まない・Grok の往復・本文の上限と鍵が出ない・進捗の絞りと fetch の条件）

### 8-4. 長い仕事の完了の知らせ

| 方法 | できるか | 根拠・制約 |
|---|---|---|
| 外から Duet の会話へ送る | **できない** | 公式の docs に API・webhook・外からの送り込みが無い（§1）。推測で作らない |
| Duet が定期に自分で `get_status_snapshot` を見に行く | **未確認** | Duet は「決まった間隔で accounts を確かめる」と docs にあるが、custom connector の道具を自分で呼び直すかは書かれていない。Human が「終わったら教えて」と頼んだ時の Duet の実際の動きを見て決める |
| 既存の Discord の通知（host-health の webhook）に「依頼が終わった」を足す | できる（**未実装・Human の判断**） | 既存の通知先・新しい課金なし。ただし今の方針は「知らせは少なく」（alert-policy）なので、`hermes.task` の完了・失敗と承認待ちだけに絞る案。結果の本文は送らず「終わった・Duet で聞いて」だけ |
| 次に聞いた時に写しで分かる | **できる**（写しを有効にした後） | 写しの `tasks.recent`・`hermes` に完了と結果の要約の頭が入る＝もう一度の質問は 1 回で済む |

知らせが失敗しても結果は失われない：結果は Mac の store と VPS の結果の板（14 日）に残り、写しにも出る。

### 8-5. 有効にする順（Human の承認）

1. **[Human が「snapshot を有効にする」と言う → Claude Code]** Mac の config に `"snapshot": {"enabled": true, "sources": {"duet-commander": ["e-nexus", "e-step"]}}` を足す（Duet の鍵の businesses は list_capabilities で e-nexus・e-step と確認済み。Grok は解約済みで VPS 側の businesses を確かめていないので入れない）（前の config を残す・次の回で段 `snapshot` が ok・`get_task_status task_ref snapshot.e-nexus` で 1 回で読める）。VPS は今の版のまま
2. **[Human・Terminal]** VPS の受け口を新しい版へ（道具 `get_status_snapshot`・予約の key）：`bash deploy/vps-task-intake/connect-from-mac.sh --ssh <user@VPS> --intake`（`--source`・`--remove-source` なし。Grok と Duet の鍵・範囲は変わらない）→ Claude Code が `task-intake-edge-check --key-header x-api-key` で 12／12
3. **[Human・任意]** 進捗を出す project と business を決める（案：e-nexus に 旅レートカメラ〔件名の頭 `旅レートカメラ`・`docs(tabirate`・`devlog(tabirate`・`docs(旅レートカメラ)`〕と 祭礼運営〔`APP-049`・`docs(APP-049)`・`祭礼運営`〕、fetch は 60 分ごと）。Vault の件名が VPS と Duet（Anthropic）へ渡るので Human の判断。**決める前の確かめ（2026-12-04）**：`node scripts/task-intake-sync.mjs snapshot --store ~/e-nexus-runtime/mac-runtime-state/task-hub --dry-run yes --progress-file ~/e-nexus-runtime/mac-runtime-state/proposals/snapshot-progress-2026-12-04.json` が送る予定の本文をそのまま表示する（送らない・鍵・本番の config・fetch に触らない）。件名に Trading Lab・LRP・IP・鍵の形などが在る commit は出さず件数だけ（`SUBJECT_DENY`）
4. **[Human・Claude の設定の Personal preferences 等]** Duet への指示の 1 文：「E-NEXUS の状態・進捗の質問は E-nexus MCP の get_status_snapshot（business e-nexus）を最初に使い、無ければ get_task_status の task_ref snapshot.e-nexus を読む。答えには写しの作成時刻と古さを必ず書き、古い時は現在の状態と言わない」
5. （任意）Discord の完了の知らせ・回の間隔の短縮は、使ってみてから決める

## 9. 実働の統合（2026-12-07・Human 発注「Duet 司令塔 実働統合」）

### 9-1. 足した物（Mac 側は本番で稼働・VPS 側は Human の 1 行の後）

| 物 | 状態 | 根拠 |
|---|---|---|
| Vault を読む `vault.search`・`vault.read`・`vault.recent` | Mac の本番で稼働（human-cli で 3 つとも `succeeded`・範囲の外は拒否）。Duet の鍵は **VPS の範囲の更新待ち**（今は VPS が `intent_not_allowed`） | `docs/vault-read.md` |
| 状態の写しに `capabilities`（出せる intent・Mac での扱い `automatically`／`automatically_if_checks_pass`／`after_human_approval`・呼び方）と `vault`（Vault の鮮度） | **Duet と同じ connector で読めた**（2026-12-07 00:35Z の写し） | Duet が「全部が提案だけ」と思い込む原因（VPS の説明文）を、Mac の側の写しで直した |
| Mac mini 本体の計測（`status.query` の詳細と写しの `runtime.host`：メモリ・圧力・スワップ・SSD・CPU・load・稼働時間・GPU・VM の process の有無とメモリ・計測時刻と古さ） | **同じ connector で読めた**。読むだけの短いコマンドだけ（0.1 秒・4 分以内は使い回す）。VM は process を見るだけ（Parallels の CLI・VM には触らない） | `scripts/lib/host-metrics.mjs`・config `host_metrics.enabled` |
| VPS の説明文（list_capabilities・submit_task・initialize）を実際の動きに合わせた | **commit 済み・VPS には未反映**（Human の 1 行） | 前の文は「何も自動では実行しない」＝ Mac の auto の intent と食い違っていた |

### 9-2. 往復の検収（2026-12-07・claude.ai の connector「E-nexus MCP」＝ Duet と同じアカウントの connector・Claude Code の session から）

| 段 | 結果 |
|---|---|
| list_capabilities | 旧い説明文の版（VPS 未更新）・intents 8 つ・business e-nexus／e-step |
| get_task_status `snapshot.e-nexus` | 1 回で読める（5 分ごとに更新・00:35Z の写しに host・capabilities・vault） |
| submit_task `status.query`（`cc-20261207-e2e-status-01`）→ 次の回 → get_task_status | 00:27Z に出して 00:30Z の回で `succeeded`（Mac の task `t-20261207003002-70082ffe`） |
| submit_task `vault.search` | VPS が `intent_not_allowed`（鍵の範囲の外＝安全に拒否）。範囲の更新の後に再検収 |
| Duet の画面からの往復 | **未検収**（Human。§9-4） |

### 9-3. Human の操作（1 回にまとめた）

1. **[Human・Mac の Terminal・ssh を始めるのは Human]** VPS の受け口を新しい版へ＋Duet の鍵の範囲に vault.* を足す（鍵は作り直さない・Grok の source は変えない）：
   ```
   cd ~/e-nexus-runtime/e-nexus-decision-layer
   bash deploy/vps-task-intake/connect-from-mac.sh --ssh <いつもの VPS> --intake --source duet-commander --intents status.query,task.status,report.morning,note.record,hermes.task,dropbox.list,dropbox.search,schedule.read,dropbox.read,vault.search,vault.read,vault.recent --businesses e-nexus,e-step
   ```
   合格：最後が `RESULT OK`・「duet-commander は登録済み（鍵は作り直さない）」。入るのは get_status_snapshot（VPS の時計の鮮度）・予約の key・新しい説明文。影響：受け口の再起動 2 回（新しい版の install と scope の変更・各数秒・その間の Duet の依頼と Mac の取り込みは 1 回失敗しうる＝次で通る）。Mac の 5 分の回の 1〜3 分後に・:20／:35／:50 を避けて。
   戻し方（2026-12-07 に実装・**訂正**：前の文は heartbeat の仕組みを受け口にも当てはめた誤りだった）：vps-apply が変える前に受け口の本体・許可の設定（Duet と Grok の鍵の hash・intents）・unit を `/var/lib/e-nexus-maint/<時刻>/intake/` へ写し、install・scope の変更・最後の確かめ（active・数秒後も同じ PID・鍵なしの 401／404）のどれかが失敗したら自動で前の版へ戻して NG を出す。預かった依頼・結果・既読の印・channel の鍵・Mac の Keychain は戻さない（変えない）。手で戻す時：`git worktree add <一時の場所> 4fcd09c`（今の VPS と同じ受け口の版）→ そこから同じコマンドを intents 8 つで（`deploy/vps-task-intake/README.md`「更新の失敗と戻し」）
2. **[Claude Code・読むだけ]** `node scripts/task-intake-edge-check.mjs --url credential:E-NEXUS/edl/task-intake-url --bearer-credential credential:E-NEXUS/edl/task-intake-bot-duet-commander --key-header x-api-key` → 12／12、connector から `vault.search` を 1 回
3. **[Human・Claude の設定の指示]** Duet への指示（§8-5 の 4 を置き換え）：
   「E-NEXUS の状態・進捗の質問は E-nexus MCP の get_status_snapshot（business e-nexus）を最初に使い、無ければ get_task_status の task_ref snapshot.e-nexus を読む。写しの capabilities に出せる intent と動き方が書いてある。Vault（仕様・判断・開発ログ・記事・案件）の質問は submit_task の vault.search → vault.read（5〜10 分後に get_task_status）。答えには写しの作成時刻・Vault の commit の日時と fetched_at を必ず書き、古い時は今の状態と言わない」
4. **[Human・Duet の画面・検収]** 「Vault で Duet の接続の判断を探して、見つけた開発ログの『次回』の節を読んで」→ 2 回の get_task_status で path・commit・本文が返る。「Mac mini のメモリとディスクは？」→ 写しの host（計測時刻と古さつき）

### 9-4. まだ確かめていないこと

- Duet の画面から vault.* の往復（VPS の更新の後）・Duet の定期の確認（scheduled）が connector を自分で呼ぶか
- `hermes.task` を Duet から出して承認 → 実行 → 結果が Duet に返るまで（有料・毎回 Mac の承認。今回は出していない）

### 9-5. Human 方針（2026-12-07 第 2 便「Duet 司令塔・統合運用方針」）の反映

| 方針 | 反映 |
|---|---|
| 読み取りは許可範囲内で承認不要（auto を標準） | Vault（`vault.*`）・Mac mini の計測（写しの host）・Dropbox の中身（**`dropbox.read` を auto に**：許可フォルダの Excel・Word・文字の file、見積〔L2〕・読ませない名前・外に見せない場所は除く、参照元〔path・rev・更新日時・content_hash〕つき、PDF は扱わない）。既存の dropbox.list／search・schedule.read はもとから auto |
| 内部で読める ≠ 外へ返せる | Vault は下限の除外と伏せ字・話題の節の省略（`docs/vault-read.md` §2）、Dropbox は既存の `scope.external`（human-cli 以外へ返す範囲） |
| その他は既存の 4 段階（auto／ai_check／human_required／forbidden） | 作り直していない（台帳と config の拡張だけ） |
| 削除は禁止（AI 作業領域にも） | **intent の名前のどの区切りにも削除の語（delete・remove・trash・purge・wipe・erase・destroy・unlink 等）があれば台帳・config に関係なく forbidden**（`policy.mjs` の `DELETE_INTENT_RE`）。`mail.delete`・`calendar.event.delete` は human_required から forbidden へ（承認もできない）。Dropbox の client には元から削除・移動が無い |
| 受付と処理完了を区別 | 写しの capabilities に「automatically／after_human_approval」、`hermes.task` は Task Hub の succeeded ≠ Hermes の完了（`result.hermes.status` を見る＝既存）。VPS の新しい説明文に「received は承認待ちではない・5〜10 分」 |
| 取り込みの周期（300 秒）の短縮 | **未実施・Human の判断**（LaunchAgent の変更）。今日の実測：回の所要は数秒（5 件の Vault・状態の依頼で 00:35:00→00:35:11）、Mac mini の CPU は 16〜31%・load 2 前後（12 論理 CPU）。案：読み取りの intent だけを 60〜120 秒ごとに取りに行く軽い回を足す（VPS への pull が 2.5〜5 倍・VPS の rate limit〔IP ごと 10 秒 20 回〕の範囲）。台帳 `task-hub-poll-interval` |

Duet の思い込みの訂正（指示文 §9-3 の 3 に足す 1 文の案）：「受け付けた（received）は承認待ちではない。読み取りの intent は Mac が約 5 分以内に自動で処理する。Hermes は 11 月 18 日に Mac の端末からの依頼で実行済み。Vault は Mac に在り vault.* で読める。Remote Control は Claude Code の session の操作だけで、Mac の承認（端末）や sudo の代わりにはならない。」

## 9-2. 確認カードでの承認（2026-12-18・Human 決定）
承認を Mac の端末ではなく Duet の確認カードで押せる（`approve_task`／`reject_task`・AI だけでは承認できない）。仕組み・限界・Human の設定は `docs/duet-approval-card.md`。上の「Duet からは承認できない」は、この機能を有効にしていない時の話。

## 10. 継続開発（2026-12-07 午後）

`docs/duet-continued-2026-12-07.md`（quick 回・待てる get_task_status・Mac の folder と AI 作業領域・PDF・Human の操作）と `docs/local-files.md`。
Duet への指示（§9-3 の 3）に足す 1 行：「submit_task の後は get_task_status を wait_seconds 20 で数回呼ぶ。まだなら task_ref と『処理中』を伝え、state が succeeded になる前に結果や完了を言わない」。
