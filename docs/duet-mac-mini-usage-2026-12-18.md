# Duet から Mac mini を使う（短い使い方・2026-12-18／2026-12-21 改訂）

Human 決定（2026-12-18）：Duet を入口にして、Task Hub・Hermes・Mac mini の Claude Code に指示する。承認はえんさんだけ。
Human 決定（2026-12-21）：
- Duet には**普通の言葉で頼む**。Duet が自分で intent と中身を決めて依頼を作る。えんさんに task_ref・intent・確認コードを言わせない。
- **Hermes を使うか、Mac mini でそのまま返すかは Jev（Gateway）が決める**。Hermes を Gateway の「planned」から本番の振り分けに上げた。
- **Hermes の有料の実行は、上限の中なら承認なしで自動**。上限は「Haiku だけ・月 1,000 円」。上限を超えそうな時と、外への送信・削除・変更など取り返しのつかない作業の時だけ確認カード。
- Duet の返事は、**結果が出るまで待ってから 1 回でまとめて**返す。途中経過は、えんさんが聞いた時だけ。
- Hermes の返事を速くする（目安：簡単な依頼は 1〜2 分以内）。

2026-12-21 午後の直し（Duet 画面の試験から）：探す時は必ず `work.request` の find（Duet が `file.search` だけを呼び、AI 作業領域しか探さず「Dropbox は決まりどおり見ていない」と答えた）・会社の書類は Mac mini 経由で Dropbox 全体・Duet 自身の Dropbox／Drive の接続は使わない（使い方の文 9）／メモは T7 にも（10）／T7 の地図（11）／Claude Code の権限は auto。T7・受付・控えの全体は `docs/t7-inbox.md`。

詳しい作り：`docs/duet-approval-card.md`（承認カード）・`docs/hermes-work.md` §13〜§14（Hermes の無人の実行・上限・root 所有の専用スクリプト）・`docs/claude-code-remote.md`（Claude Code の待ち受け）。

## 1. Duet が毎回読む決まり（どこに書いてあるか）

E-nexus MCP（VPS の Task Intake）の**サーバーの説明文（initialize の instructions）**と `list_capabilities`・各道具の説明文に入れてある（`deploy/vps-task-intake/intake.mjs` の `USAGE_RULES`）。要点：

1. 普通の日本語の頼みから、Duet が intent・業務（E-STEP・見積・現場なら e-step、ほかは e-nexus）・中身を決める。task_ref・intent・確認コード・JSON をえんさんに聞かない。
2. 振り分けの目安：
   | えんさんの言葉（例） | Duet が出すもの | 誰が動くか（Jev が決める） | 承認 |
   |---|---|---|---|
   | 「Mac の状況は？」「承認待ちは？」 | `get_status_snapshot`（依頼を作らない・すぐ） | — | 要らない |
   | 「Task Hub の今の状況をまとめて」 | `work.request` kind `status` | Mac（Task Hub がその場で読む）→ Duet がまとめる | 要らない |
   | 「E-STEP の見積書式を探して」 | `work.request` kind `find`・query `見積` | Mac（その業務で許された検索を同時に） | 要らない |
   | 「ここ 1 週間の失敗の原因を調べてまとめて」 | `work.request` kind `analyze` | 上限の中：**Hermes**（Haiku）／上限を超えそう：カード／Hermes が使えない：Mac がデータを返し Duet がまとめる | 上限の中は要らない |
   | 「Mac mini の Claude Code で新しいセッションを始めて〇〇して」 | `work.request` kind `code` | Mac mini の Claude Code（Remote Control・権限は自動〈auto〉・2026-12-21） | 始めるのは要らない（1 日 10 回まで。approve_task・reject_task は deny と「常に確認」で止まる） |
   | 「さっきの Vault のメモを読んで」 | `vault.read` など読むだけの intent | Mac | 要らない |
   | 外へ送る・消す・本番を変える | （そういう handler は無い・禁止） | — | できない |
3. 結果は `get_task_status`（wait 20 秒）を**黙って繰り返し**、state が `succeeded` になってから日本語で 1 回だけ返す（最大 10 回 ≒ 3〜4 分。それでも終わらなければ 1 行だけ「Mac で続けている」と言い、聞かれたら見せる）。Hermes に渡した依頼は、Hermes の答えが戻るまで `running` に見える（途中の「渡した」を結果と読まない）。
4. 確認カードは `awaiting_approval` の時だけ。Duet がカードの中身を短く見せて「承認しますか？」と 1 回聞き、えんさんが「承認して」「OK」と言えば、Duet が自分で task_ref と確認コードを `get_task_status`（か snapshot の承認待ちの一覧）から取って `approve_task` を呼ぶ。claude.ai の確認カード（「常に確認」）をえんさんが押した時だけ届く。

## 2. Jev の振り分け（`policies/routing/rules/executor-route.json` の `work-*`）

Duet は「言葉」と「種類（status・find・analyze・code）」だけを決める。誰が動くかは、Task Hub が計算した事実（Hermes を無人で動かせるか＝`hermes_ready`、今月の使用額と上限＝`paid_budget`）を添えて Decision Layer の executor-route が決める（`scripts/lib/task-hub/policy.mjs`・`work-route.mjs`）：

| rule | 条件 | 動く先 |
|---|---|---|
| Human-only（Secret・外部送信・Production・不可逆） | どれかの flag | human（カード・実行の handler は無い） |
| work-status／work-find | status／find | task-hub（読むだけ・課金なし） |
| work-analyze-hermes | analyze・Hermes が使える・上限の中 | **hermes**（承認なし） |
| work-analyze-over-budget | analyze・Hermes が使える・上限を超えそう | human（カード。押すとその 1 件だけ Hermes） |
| work-analyze-no-hermes | analyze・Hermes が使えない | task-hub（データを返す・Duet がまとめる） |
| work-code | code | claude-code（新しいセッション） |

その業務で許されていない intent の代わりには動かない（例：e-step は `hermes.task`・`claude.session.start` が許されていない＝analyze はデータだけ、code は断る）。

## 3. 上限（Haiku だけ・月 1,000 円）

`scripts/lib/task-hub/hermes-budget.mjs`。数え方は安全側（Haiku 5.5 の高い方の段の単価・cache の書きは 2 倍・1 ドル 160 円）。2026-11-18 の実機の 1 件は約 1.8 円。

- **普段の上限**（Task Hub）：今月の使用額 ＋ 1 件の上限（30 円）が 1,000 円を超えそうなら、Jev がカードにする。受け付けの後に上限に届いた依頼は実行せず `budget_hold`（Duet が伝える。もう一度頼めばカード）。
- **止める上限**（root 所有の専用スクリプト `hermes-op`・hermes ユーザーの台帳）：月 2,000 円。カードで押しても越えない。1 件が 30 円を超えた・model が Haiku でなかった時は以後の自動を止める（印・戻すのは Human）。1 日 60 件まで。
- 実際の請求は Anthropic の Console（Human）で見る。

## 4. 速さ（2026-12-21 に測った）

| 区間 | 直す前 | 直した後 |
|---|---|---|
| Duet の送信 → Mac の取り込み | 約 1 分おき（実測 51 秒） | 10 秒おき（quick 回が 1 回の起動で 14 分続き、その中で 10 秒ごとに取りに行く・`task-hub-cycle.mjs`。launchd は前の回の終わりから 60 秒で次を起こすので、空きは 14 分に 1 回） |
| 取り込み → 実行 → VPS へ返す | 約 1 秒 | 同じ |
| Hermes の実行の起動 | 5 分の回の中だけ（しかも無人の実行は無効＝端末の手作業） | 渡した直後に background の `hermes-auto` を起こす（回を止めない）・1 件ごとにすぐ VPS へ返す |
| Hermes の課金なしの確かめ（preflight） | 毎回（最悪 約 280 秒） | 起動の確かめ（無効な鍵の probe）は 6 時間に 1 回（launcher が同じ間） |
| Hermes の実行 | 実測 15 秒（2026-11-18） | 同じ |

読むだけの依頼の実測：直す前 約 55 秒 → 直した後（docs §5 と開発ログ）。

## 5. えんさんの作業（AI はしない）

1. VPS の更新（Duet の使い方の文・`work.request` を足す）：`bash ~/e-nexus-runtime/vps-update-20261221b.sh`（中身を先に見せ、y で進む）。
2. Hermes の専用スクリプトを入れる（sudo）：`bash ~/e-nexus-runtime/e-nexus-decision-layer/deploy/macos/install-hermes-op.sh`（中身を先に見せ、y で進む。入れた後に Task Hub の `hermes_unattended` を有効にする）。
3. Duet で試す（§6）。

`approve_task`・`reject_task` の claude.ai の「常に確認」と、Claude Code の側の deny（`~/.claude/settings.json`）は外さない。

## 6. Duet で試すこと

- 「Task Hub の今の状況をまとめて」→ 1 回でまとめが返る（途中の「まだです」が出ない）。
- 「E-STEP の見積書式を探して」→ Dropbox の見積書のフォルダ（2026-12-21 に MCP 経由で 30 件）を先に。「Dropbox は見ていない」と言わない。
- 「Mac mini にメモしておいて：〇〇」→ 記録した、と 1 回。T7 の `<ブランド>/06_メモ/` にも入る（node の T7 の許可の後）。
- 「T7 の地図を見せて」→ `00_はじめに読む/地図.md` の中身（node の T7 の許可の後）。
- 「Mac mini受付の状況は？」→ 受付に残っている物・受付できなかった物。
- 「ここ数日の Task Hub の失敗を調べて原因をまとめて」→ Hermes の答え（`route: hermes`）。カードは出ない。
- 「Mac mini の Claude Code で新しいセッションを始めて、decision-layer の試験の数を数えて」→ claude.ai/code の Remote Control に新しいセッションが出る。道具の許可はそこで。
