# Duet 司令塔・継続開発（2026-12-07 午後・Human 離席中の自律作業）

正本の順：コード・試験 → Vault → この記録。前の段は `docs/duet-integration-2026-12-07.md`・`docs/claude-duet.md` §9。

## 0. 始めた時の状態

- VPS の受け口は b7dc079（13:10 JST に Human が更新・RESULT OK）。Duet の鍵は 12 intent
- Duet の画面からの依頼 4 件（vault.recent 1・vault.search 3）は **全部 succeeded**（Mac が取り込んでから 1〜5 秒）。
  「処理の前に答えが終わった」ように見えたのは、Mac の取り込みが 5 分ごとで、Duet の 1 回の返答の間に結果が届かなかったため（失敗ではない）

## 1. P1 依頼と結果の受け渡しの速さと確かさ

| 項目 | 内容 | 状態 |
|---|---|---|
| quick 回 | `task-hub-cycle.mjs --quick`：pull → intake → **承認の要らない短い task だけ**（auto・candidate の ai_check・timeout 60 秒以下・Hermes 以外）を最大 3 件 → 結果を返す。Hermes の結果・業務の週 1 回・写しは 5 分の回のまま | 実装・試験済み。**LaunchAgent の登録は Human**（§5-1） |
| 回の排他 | store の `cycle.lock`（pid・開始時刻）。quick 回は別の回の最中なら何もしない（busy）。5 分の回は quick 回の終わりを最大 90 秒待ち、取れなければ `problem`（cycle_lock）。死んだ持ち主・15 分より古い lock は取り直す | 実装・試験済み（Mac の 5 分の回は working tree から動くので、反映した時点で本番） |
| 待てる get_task_status | `wait_seconds`（1〜20）：終わるか承認待ちになるまで、または時間まで待って返す。同時に待たせる数は source ごと 3・全体 10（越えたら待たずに今の状態） | 実装・試験済み。**VPS の更新が要る**（§5-2） |
| まだ取りに来ていない依頼 | `received` に `picked_up`、`last_pickup_at`（Mac が最後に取りに来た時刻・署名済みの値）と `next`（待つ・出し直さない。15 分以上来ていなければ「止まって見える」） | 同上 |
| Duet への説明文 | submit の後は `get_task_status` を `wait_seconds 20` で数回、まだなら task_ref を添えて「処理中」と伝える。**state が succeeded になる前に結果や完了を言わない**。同じ依頼を別の key で出し直さない | 同上 |
| 重複の防止 | 今まで通り idempotency_key（= task_ref）で VPS・Mac とも 1 件 | 変更なし |

**体験と実装の区別**：Duet は 1 回の返答の中で道具を何度か呼べるが、返答が終わった後に自分から続きを取りには来ない（公式の docs に push・webhook が無い）。
quick 回（最長で約 1 分＋処理）と wait_seconds 20 を 3 回で、読み取りの多くは 1 回の返答の中に収まる見込み。**Duet の画面で確かめるまでは見込み**。それより遅い時は task_ref を伝え、Human が次の質問で聞く形になる。

## 2. P2・P3・P6（Mac の folder・PDF・AI 作業領域）

`docs/local-files.md`。`file.search`・`file.read`（auto）・`draft.write`（ai_check）。PDF は PDFKit＋Vision OCR（`dropbox.read` も PDF 可）。
有効にした範囲は **AI 作業領域（`~/e-nexus-runtime/ai-work/<business>/`）だけ**。Human の書類の folder は入れていない。

## 3. P4 Google Drive（作っていない・Human の判断待ち）

- Mac には Drive の資格情報も接続も無い（rclone・Drive for desktop なし。台帳 `gdrive-mac-route`）。新しい OAuth の project・同意の画面は Human の操作で、指示（認証方式を勝手に作らない）にも当たるので作っていない
- Duet（claude.ai）には Human のアカウントの **Google Drive connector** がある（この session の connector の一覧にもある）。Duet はそれで Drive を直接探して読める見込み。ただし connector は**書き込み・ゴミ箱への移動の道具も持つ**ので、Drive は Duet に「読むだけ」と指示するか、Mac 経由の読むだけの経路（台帳の案 B）を作るかは Human の判断

## 4. P5・P7（Hermes・定期の報告）

- Hermes：`hermes.task` は今まで通り human_required（Mac で承認・有料）。今回は経路のコードを変えていない。Hermes の試験（無料・作り物）は全体の試験に含まれて通る。Duet → Hermes の実の往復は有料＝ Human の判断（台帳 `hermes-duet-roundtrip`）
- 定期の報告：Duet の routine の設定は Claude の側にあり、この Mac から読めない・変えていない。勧める形：
  1. `get_status_snapshot`（e-nexus と e-step）を 1 回ずつ＝待たない。Mac mini の計測・Task Hub の失敗と承認待ち・Hermes の結果・Vault の鮮度（commit と fetched_at）が入る。`freshness` が fresh でなければ「Mac が止まっている・遅れている」と書く
  2. Vault の新しい決定：`vault.recent` を submit → `get_task_status` を wait_seconds 20
  3. 定期の依頼の idempotency_key は `routine-<YYYYMMDD>-<内容>` の形にする（手動の依頼と記録で区別できる。同じ日の重複も防げる）
  - 新しい定期の通知・有料の処理は有効にしていない

## 5. Human の操作（帰ってきたら・2 つ）

### 5-1. quick 回を有効にする（Mac の Terminal・LaunchAgent を 1 つ足す）

```
cd ~/e-nexus-runtime/e-nexus-decision-layer && bash deploy/macos/connect-task-hub.sh --quick --apply
```

止める：`bash deploy/macos/connect-task-hub.sh --quick --remove`（5 分の回はそのまま残る）。VPS への pull は 1 時間 12 回 → 約 72 回（VPS の pull には回数の上限が無い・1 回数 KB）。

### 5-2. VPS の受け口を更新し、Duet の鍵に file.search・file.read・draft.write を足す（Mac の Terminal・鍵の passphrase 1 回）

5 分の区切りの 1〜3 分後・:20／:35／:50 を避ける。失敗したら自動で前の版へ戻る（intake-guard.sh）。

```
cd ~/e-nexus-runtime/e-nexus-decision-layer && bash deploy/vps-task-intake/connect-from-mac.sh --ssh root@<いつもの VPS> --identity <いつもの鍵の file> --intake --source duet-commander --intents status.query,task.status,report.morning,note.record,hermes.task,dropbox.list,dropbox.search,schedule.read,dropbox.read,vault.search,vault.read,vault.recent,file.search,file.read,draft.write --businesses e-nexus,e-step
```

その後、claude.ai の設定で connector「E-nexus MCP」を**再接続**（道具の一覧と説明文を読み直させる）。Claude Code が edge-check と connector からの検収をする。

### 5-3. Duet の画面での確認（Human）

1. 「Vault で ○○ を探して読んで」→ 1 回の返答の中で結果まで出るか（出なければ task_ref と「処理中」と言うか）
2. 「Dropbox の ○○.pdf を読んで」→ page 番号つき
3. 「今日の作業の下書きを作って」→ draft.write → 「さっきの下書きを読んで」→ file.read（area ai-work）
