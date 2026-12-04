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

## 3. 受け口の変更（2026-12-04・この repo）

- `deploy/vps-task-intake/intake.mjs`：`Authorization: Bearer <鍵>` に加えて、**Authorization が無い時だけ** `x-api-key: <鍵>` を同じ鍵として受ける（custom connector の固定 header の標準の名前）。鍵・hash・比べ方は同じで、Authorization の形が違えば x-api-key へ落ちない。鍵を log に出さない
- `vps-apply.sh`・`connect-from-mac.sh`：`--remove-source <id>`（使わなくなった bot を外す）
- 試験：`tests/claude-duet-intake-20261204.test.mjs`（connector と同じ順の initialize → tools/list → list_capabilities → submit → status、範囲の外の拒否、Mac の pull で source が `duet-commander` の封になる、外した Grok の鍵が 401）
- Mac の Task Hub の config 案：`mac-runtime-state/task-hub/config.DUET.PROPOSAL.json`（grok-commander を外し、同じ範囲の duet-commander を足す。**未適用**。`node scripts/task-hub-exposure.mjs --config <案> --source duet-commander` で範囲を確かめ済み）

## 4. つなぐ手順（Human・承認の後）

1. （Claude Code）この変更を commit・push（connect-from-mac.sh は commit 済みの版だけを VPS へ写す）
2. **[Human・Mac の Terminal]** VPS の受け口を新しい版へ・duet の鍵を作る・grok を外す（1 本）：
   `bash deploy/vps-task-intake/connect-from-mac.sh --ssh <いつもの VPS> --intake --source duet-commander --intents status.query,task.status,report.morning,note.record,hermes.task,dropbox.list,dropbox.search,schedule.read --businesses e-nexus,e-step --remove-source grok-commander`
   → `RESULT OK`。最後に出る 1 行で旧 Grok の鍵を Mac の Keychain から消す（`keychain-edl.sh delete task-intake-bot-grok-commander`）
3. **[Human が「duet-intake を適用」と言う → Claude Code]** Mac の config を案へ差し替え（前の config は `config.before-duet-<時刻>.json` に残す・`validateConfig` と cycle の 1 回分を確かめる）
4. **[Human・claude.ai の設定 → Connectors → custom connector を追加]**
   - URL：`https://<task-intake の hostname>/mcp`（Keychain の `task-intake-url` と同じ hostname）
   - Sign in：**No sign in**（OAuth は使わない）
   - Request headers：`x-api-key` ＝ duet の鍵（`/usr/bin/security find-generic-password -s E-NEXUS/edl/task-intake-bot-duet-commander -a e-nexus -w | pbcopy` で貼り、貼った後に別の文字を copy して clipboard を上書き）
   - 道具の許可：`submit_task` は「毎回確認」、`get_task_status`・`list_capabilities` は「常に許可」でよい
5. **[Human・検収 1：Claude の普通の chat]** 「E-NEXUS の task intake の list_capabilities を呼んで」→ 許可された intent の一覧が出る。「status.query を e-nexus で submit して、5 分後に get_task_status」→ succeeded
6. **[Human・検収 2：Duet の画面]** 同じ 2 つを Duet に頼む。通れば「Duet 接続済み」（ledger `duet-intake-roundtrip` を閉じる）。Duet が connector を使えない時は §6

戻し方：claude.ai で connector を外す → `connect-from-mac.sh … --remove-source duet-commander` → config を `config.before-duet-*.json` へ戻す。Grok を戻す作業はしない（解約済み）。

## 5. まだ確かめていないこと（推測で「接続済み」と言わない）

- Duet が custom connector を使えるか（§1）。使えても「Slack 等は制限付き」と同じように、道具の呼び出しに制限があるかもしれない
- custom connector の request header に `x-api-key` を入れた時に、そのまま送られるか（Authorization を入れる形も受けるが、`Bearer ` を付けること）
- Anthropic の cloud からの request が Cloudflare の WAF（path と method だけを見る）・rate limit（IP ごと 10 秒 20 回）で止まらないか（IP の allowlist はしていないので届くはず）
- Duet の定期の確認（朝のまとめ等）が `report.morning` を自分で呼ぶか（Duet の内部の動きで、こちらからは決められない）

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
| C Grok 専用・移行の後に止める | VPS の `grok-commander` の source と鍵、Mac の Keychain `task-intake-bot-grok-commander`、Mac の config の `grok-commander`、EN司令塔の指示文（`docs/grok-bot.md` §3）、Windows ノート PC の Grok Bot の app、ledger の grok-* の行 | §4 の 2・3 で外す（Human）。app の削除は Windows で Human。`docs/grok-bot.md` は記録として残す（頭に「退役」） |

Grok 専用の定期実行・webhook は無かった（Grok からの依頼は VPS に置かれるだけで、Mac の cycle は source を問わない）。
