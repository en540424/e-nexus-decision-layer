# Duet から Mac mini を使う（短い使い方・2026-12-18）

Human 決定（2026-12-18）：Duet を入口にして、Task Hub・Hermes・Mac mini の Claude Code に指示する。振り分けは Task Hub の台帳と Gateway（executor-route）。承認はえんさんだけ。
詳しい作りは `docs/duet-approval-card.md`（承認カード）・`docs/hermes-work.md` §13（Hermes の無人実行）・`docs/claude-code-remote.md`（Claude Code の待ち受け）。

## 1. どう頼めば何が動くか

| Duet への頼み方（例） | 動くもの | 承認 |
|---|---|---|
| 「Mac の状況は？」「承認待ちは？」 | `get_status_snapshot`・`task.status`（読むだけ） | 要らない |
| 「Vault で〇〇を探して」「Dropbox の〇〇を読んで」「Drive の〇〇」 | Task Hub の読む依頼（`vault.*`・`dropbox.*`・`gdrive.*`・`file.*`） | 要らない（読むだけ） |
| 「メモに残して」「下書きを作って」 | `note.record`・`draft.write`（Gateway が無人でよいと読んだ時だけ無人） | 普段は要らない |
| 「Hermes に〇〇を調べてまとめさせて」 | `hermes.task` → 承認 → Hermes（有料・Haiku・少額） | **要る**（カード） |
| 「Mac mini の Claude Code で〇〇をやって」 | `claude.session.start` → 承認 → Mac の Claude Code の新しいセッション（Remote Control つき） | **要る**（カード）。始まった後も道具ごとに画面で許可 |
| Duet の Claude Code の機能で直接（Remote Control の「Mac mini」を選ぶ） | Mac の待ち受け（`com.e-nexus.claude-remote-control`）に新しいセッション | Duet 自身のカード（「Allow once」） |

## 2. 承認カードの見え方（VPS の更新と claude.ai の設定の後）

1. 承認の要る依頼を出すと、Duet が `get_task_status` で次のような文（Mac が作る）を受け取って見せる：
   ```
   何を：Hermes（Mac mini の常駐 Agent）に、この依頼文の仕事を 1 件させる
   どこで：Mac mini・Hermes（sandbox の中・hermes ユーザー）
   何が変わるか：Anthropic API を少額使う（Haiku・1 件 数円〜数十円）。…
   業務：e-nexus
   中身：{"body":"…","title":"…"}（全文）
   指紋：<64 桁>
   確認コード：<12 桁>
   期限：承認から 24 時間
   ```
2. えんさんが「承認して」と言うと、Duet が `approve_task` を呼ぶ。**claude.ai の確認カード**（道具の名前と、上の文を含む引数）が出る。押した時だけ届く。
3. Mac が 1〜5 分で取り込み、文・確認コード・指紋が今の依頼と一字違わず同じ時だけ承認する。違えば承認待ちのまま `approval_error` が返る。
4. 断る時は「却下して」→ `reject_task`（同じくカード）。

AI だけでは承認できない：承認は `approve_task` からしか作れず（専用の署名）、その道具は claude.ai で「承認が必要」にしておく。Claude Code の側は deny にしてある。

## 3. まだ動かない所（えんさんの作業待ち）

- VPS の更新まで `approve_task`・`reject_task` は存在しない（承認は今までどおり Mac の端末）。
- Mac の `card_approval` は**無効のまま**にしてある。claude.ai で 2 つの道具を「承認が必要」にした後で有効にする（Mac の前に行かなくてよい：claude.ai/code か Duet で Mac mini の Claude Code に「card_approval を duet-commander で有効にして」と頼めば、そのセッションが Task Hub の config を書き換える。書き換えも画面で許可する）。
- Hermes の有料の実行は、無人の実行（`hermes_unattended`）が有効で sudo の設定が入るまで、Mac の Terminal（`sh deploy/macos/hermes-work-run.sh --paid-ok`）。sudo の設定は、Hermes の鍵を読めてしまう広さのため保留（`docs/hermes-work.md` §13）。承認だけはカードでできる。
- 2026-12-18 に MCP から出した確かめの依頼 `hermes-check-20261218-01`（Hermes に Task Hub の状況を 3 行でまとめさせる）が承認待ちで残っている。カードの初回の確かめに使える（承認しても有料の実行は上の条件まで待つ）。7 日で期限切れ。
