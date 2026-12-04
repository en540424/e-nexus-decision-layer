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
| 段 1-1 が NG | 画面の NG の行を Claude Code へ。途中で作られた鍵は VPS の受け渡しの file に残るので、直した後に同じコマンドをもう一度（鍵は作り直さない）。受け口の入れ替えで起きなければ install が前の状態のまま NG を出す |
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
