# Duet から Vault を読む（vault.search・vault.read・vault.recent）— 2026-12-07

2026-12-07 の Human 発注「Duet のメインチャットから自然文で最新の Vault の仕様・判断履歴・開発ログ・記事案・案件進捗を検索・取得できること」の実装。
新しい受け口・常駐・index は作らない。既存の経路（Duet → custom connector → VPS Task Intake → Mac の Task Hub の 5 分の回 → 結果の板 → `get_task_status`）に、読むだけの intent を 3 つ足した。

## 1. 何を読むか（鮮度を偽らない）

- 読むのは Mac の Vault の clone の **`origin/master`（fetch した追跡の ref）の git の object** だけ。作業の木・branch・index は読まない・変えない（Mac の clone は読むだけ・作業の木は古いことがある）。
- fetch は前の fetch・前の試みから `fetch_minutes`（既定 10 分）以上あいた時だけ（15 秒で切る・`--no-tags origin master` だけ）。失敗しても前の `origin/master` で答え、`freshness.fetch: "failed"` と古さを返す。
- どの結果にも `freshness`：`commit`・`commit_at`（Vault の最新の commit）・`fetched_at`・`fetched_age_min`・`fetch`（ok／skipped／failed）・`working_tree_behind`（作業の木の遅れ・参考）・注意書き（fetch の後に push された物と、Vault に未取り込みの開発ログは入っていない）。
- 状態の写し（`snapshot.e-nexus`）にも `vault`（同じ鮮度）が入る。

## 2. 範囲（2 重の守り）

| 層 | 中身 | 変え方 |
|---|---|---|
| local の config（`mac-runtime-state/task-hub/config.json` の `vault`・公開 repo に書かない） | `dir`・`fetch_minutes`・`areas`（path の頭 × business）・`deny`（path の部品・足すだけ） | Human の判断で Claude Code が直す（前の config を `config.before-*.json` に残す） |
| 下限（`scripts/lib/vault/reader.mjs` の `FLOOR_DENY`・config で外せない） | 隠しフォルダ（道具の設定）・Trading Lab 系の語・家族と子どもの領域の語・security／secret／credential／password／鍵／token・会話の書き出し、と Dropbox の名前の下限（給与・名簿・在留カード・口座・パスワード等）。拡張子は `.md`・`.txt` だけ | コードの変更＋試験 |
| 本文 | IP（v4・v6）・mail・MAC・電話・鍵と token の形（sk-・xai-・tskey-・AIza・JWT・webhook の URL・乱数らしい長い文字列）・長い hex・手元のホスト名・ホームの利用者名は伏せ字。Trading Lab・口座番号・家族と子ども・パスワード等の話題の行は「省略」、その語の見出しの節は節ごと、秘密鍵の塊も省略。検索の語・見出しの指定にこれらを使うと `vault_query_denied`。symlink・submodule は読まない。最近の更新は除く path も変えた変更の件名を出さない | 同上 |

2026-12-07 に有効にした area（business `e-nexus`）：プロジェクト（`01_Projects/`）・開発ログ（`02_Development-Logs/`）・note の記事（`04_Note/`）・AI 基盤の正本／台帳／Kit（`AI-Workflow-System/`）・E-STEP の見積／単価（`E-STEP/`・`e-step` にも）。
入れていない：Inbox・Outputs・Web-Clips・System・経営方針（`05_Business/`）・作業ログの旧い置き場。足すかは Human（台帳 `vault-read-scope`）。

**Vault 直下の決まりのファイル（2026-12-23）**：config の `vault.root_files`（`files`・`businesses`）で、直下の `CLAUDE.md`・`README.md`・`AGENTS.md` だけを読める（area は `root`）。
この 3 つより増やすことは config ではできない（`ROOT_FILES`）。3 つとも読んで、鍵・個人情報が無いことを確かめた。CLAUDE.md の PC の path のユーザー名は伏せ字にする。
直下の他の物（整理の記録・道具・設定）は読ませない。決まりではない業務の中身の領域を足すかは Human が決める。

**家族の話題の例外（2026-12-24・Human 決定）**：家族・子どもの記録は対象外のまま、家族の話題を扱うアプリの**開発資料だけ**を file 単位で読めるようにする。
config の `vault.family_files`（`files`＝path の全体・1〜10、`businesses`）に書いた file にだけ、家族の語の除外（下限・config の `deny`・話題の行の省略）を当てない。
- フォルダ・`*`・area の外・ほかの下限（鍵・Trading Lab・隠しフォルダ等）に当たる path は書けない。伏せ字と、ほかの話題（Trading Lab・パスワード等）の省略はこの file にも効く。
- 家族の語を含む検索は、この file だけを探す。1 つも当たらなければ今までどおり `vault_query_denied`（ほかの家族の記録の有無も分からない）。ほかの file の家族の行は省略のまま。
- 最近の更新は、この file を変えた commit を「件名は省略・この file の path だけ」で返す。
- 足す時は、Human が決めた file の中身（名前・生年月日・住所・園や学校・健康の情報・鍵）を先に確かめる。後から書き足された中身は自動では確かめない。新しい開発ログは自動では開かない。
- **元に戻す**：config の `vault.family_files` を消す（code はそのままでよい・次の回から前と同じ拒否に戻る）。path の一覧は local の config だけに置く（公開 repo に書かない）。

## 3. intent

| intent | params | 返す物 |
|---|---|---|
| `vault.search` | `query`（1〜100 字・3 語まで・全部を含む file だけ）・`area`（任意）・`limit`（1〜20・既定 8） | path・area・題・点数・一致の行（3 つまで・伏せ字後）・`last_commit`・`freshness`。並べ方は path の一致 +6・見出し +3・本文の行 +1、同点は path の逆順（日付で始まる名前は新しい順）。受け口が NFKC に揃えた語でも全角の本文に当たる |
| `vault.read` | `path`（search の path）・`heading`（任意・見出しの語）・`from_line`（任意） | 本文（10,000 bytes まで）・`start_line`／`end_line`／`next_from_line`・見出しの一覧（行番号つき）・`last_commit`・`freshness`。受け口が NFKC に揃えた path（全角の括弧・空白）は、読める file の中から揃えた形が同じ 1 つへ戻す |
| `vault.recent` | `days`（1〜60・既定 7）・`area`・`limit`（1〜30） | 読める file を変えた commit の件名・日時・file（対象外の話題・伏せ字の要る件名は出さず `withheld` の件数） |

どれも class `auto`（Mac の次の回で無人で実行・最大約 5 分）。handler の group は `vault`（git の障害が続いても Vault の機能だけを止め、Task Hub 全体を PAUSE にしない）。
範囲の外・形の誤りは想定内の失敗（`vault_path_not_allowed`・`vault_area_not_allowed`・`vault_business_not_enabled`・`vault_query_denied`・`vault_heading_not_found`・`vault_path_not_found`）。

## 4. 書かない

Vault の正本・Dropbox・どこにも書かない（Mac の store に fetch の試みの印を置くだけ）。要約・提案は Duet の側で作る。正本への反映は既存の Claude Code の管理経路（Windows の Vault 正本 PC・relay）。`vault.write` は台帳の forbidden の頭のまま。

## 5. 依頼の例（Duet の自然文 → 実際の呼び出し）

- 「Vault で Duet の接続の判断を探して」→ `submit_task` `vault.search` `{"query":"Duet 接続"}` → 5〜10 分後に `get_task_status`
- 「その開発ログの『次回』の節を読んで」→ `vault.read` `{"path":"<search の path>","heading":"次回"}`
- 「この 3 日の Vault の更新は？」→ `vault.recent` `{"days":3}`
- 「E-STEP の足場の単価の記録は？」→ `vault.search` `{"query":"足場 単価","area":"estep"}`

## 6. 検収（2026-12-07）

| 段 | 結果 |
|---|---|
| 実装・設定 | `scripts/lib/vault/reader.mjs`・`scripts/lib/task-hub/vault-handlers.mjs`・台帳 3 行・config の `vault`（Mac の本番に適用・前の config は `config.before-vault-20261207T003343.json`） |
| 呼べる・正しい結果（Mac の本番の store・human-cli） | search／read／recent が `succeeded`（実の Vault の 12-07 の commit・`fetched_at` つき）。家族の領域の path → `vault_path_not_allowed`・business `personal` → `vault_business_not_enabled` |
| Duet の key の範囲 | Mac の config の `duet-commander` の e-nexus に 3 つを追加済み。**VPS の鍵の intents に未追加**＝今 connector から出すと `intent_not_allowed`（VPS で拒否・確かめ済み）。Human の Terminal の 1 行（`docs/claude-duet.md` §9-3）の後に使える |
| Duet の画面からの往復 | **未検収**（VPS の範囲の更新の後に Human が Duet の画面で §5 の例を 1 つ） |
| 試験 | `tests/vault-read-20261207.test.mjs`（作り物の repo：範囲・下限・伏せ字・NFKC の path・続き・fetch の間隔と引数・config の検査・状態の写しの capabilities と vault・本体の計測） |
