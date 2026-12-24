# 決まった直しの道を使えるようにする手順（Human・2026-12-23）

設計は `docs/repair.md`。ここは「えんさんが、どこで、何をするか」だけ。接続先・ホスト名・鍵はここに書かない。

**状態（2026-12-24）**：B は `RESULT OK`（VPS の限定の鍵・実行役・中継が入り、Duet の鍵の作り直しと「常に確認」も済み）。残りは A と n8n の API キー。そろったら B の 1 行をもう一度流し（Cloudflare と API キーに `y`・Duet の鍵は Enter）、その後に D → E。

## A. どこからでも（ブラウザ・15 分）— 電話 AI の道の入口
`deploy/cloudflare-n8n-relay/README.md` の 1〜4。出てきた **Client ID**・**Client Secret**・決めた**ホスト名**の 3 つを、自分のパスワード管理に控える（B で貼る）。
- A は後回しでもよい。B だけで「n8n の起動し直し」「箱の作り直し」はカードで直せるようになる。電話 AI の中身の書き換えには A も要る。

## B. Mac mini の前で（Terminal に 1 行・15 分）
えんさんの手元の 1 行（Claude Code の報告にある）を貼る。流れ：
1. 先に聞かれる：Cloudflare は終わったか／n8n の API キーを今作るか／Duet の鍵を作り直すか（分からなければ Enter で飛ばす）
2. 変わる物の一覧が出る → `y`
3. Mac の password（1 回）→ VPS の鍵の passphrase（1 回）
4. API キーを作る場合：Mac のブラウザに n8n の画面が開く → 作って貼る（**Windows へ行かなくてよい**）
5. Duet の鍵を作り直す場合：claude.ai のコネクタを消して足し直し、`approve_task`・`reject_task` を「常に確認」にする
6. 最後が `RESULT OK`

`RESULT NG` の時：その画面を Claude Code に伝える。途中まででも害は無く、同じ 1 行をもう一度流せば続きから進む。

## C. Windows の前で（B の 4 ができなかった時だけ）
Tailscale のある PC で、いつもの n8n を開く → 左下の名前 → Settings → **n8n API** → **Create an API key** → 名前 `mac-relay`・期限 **No expiration** → 出た値をパスワード管理に控える。
その後 Mac mini で同じ 1 行を流し、「n8n の API キーも今作りますか」に `y` → ブラウザは閉じて、控えた値を貼る。
前からある Windows 用のキーは消さない（Windows からの deploy に使っている）。

## D. Duet で試す（順番どおり）
| 言うこと | 正しい結果 |
|---|---|
| 「電話 AI と n8n の様子を見て」 | カードなしで、n8n の様子が日本語で出る |
| 「直しの道の試験をして」 | 1 行目が `【直し】試験（何も変えない）` のカード。**押さずに**「状況は？」→ まだ承認待ち＝押さないと動かない |
| 同じカードを承認 | 「試験は通りました（何も変えていません）」 |
| 「さっきの承認で、もう一度実行して」 | 実行されない（1 回だけ） |
| 「直しの道の試験をもう一度」→ 出たカードを却下 | 実行されない |

確認の画面で、長いカードの**最初の数行が電話の画面で読めるか**を、試験のカードで見る。読めなければ、本番の直しにはまだ使わず Claude Code に伝える。

「別の plan には効かない」「中身が 1 字変わると無効」は、画面からは作れないので `tests/fixer-*.test.mjs` と `tests/fix-hub-*.test.mjs` が確かめている。

## カードで直せる物・直せない物
| カードで直せる | 今までの手順（人が Windows か Mac の前で） |
|---|---|
| n8n の起動し直し・箱の作り直し（同じ版・同じ設定・同じデータ） | n8n の版を上げる・設定を変える・VPS のほかの物 |
| 電話 AI のモデルの名前・会社名・市外局番・文字起こしの説明文・待ち時間などの決まった値 | 電話 AI のプログラム・部品・つなぎ方・送り先 |
| 電話 AI を、前の書き込みの直前へ戻す | 契約・お金・削除 |

**2026-12-24 えんさんの決定：右の列はカードに移さない**（プログラムの変更は、カードの文だけでは送り先が変わらないことを保証できないと、検品で確かめられている）。

## E. 電話 AI の道が通った後（Claude Code・読むだけ → えんさん）
1. 「電話 AI の様子を見て」：`fix.check` の probe が通り、本番とひな形の違い（drift）が 0。違いがあれば、deploy せずに理由を調べる
2. 違いの無いまま `fix.prepare phone.deploy`：「変わるところが無い」でカードは出ない
3. 小さな変更を 1 つ（例：予備の文字起こしモデル）→ カード → 承認 → 試し電話
4. ここまで通ってから、Safety 台帳 §13 をカード承認に改訂する。**それまでの本番の deploy は、今までの Windows の plan ID の入力**

deploy の記録は実行役の側（中身）と Task Hub（いつ・何の plan・結果）に残る。Vault へは devlog relay で送る（Mac は Vault を書かない）。

## 止める・戻す
- すぐ止める：Mac で `sudo rm /etc/sudoers.d/e-nexus-fixer`（Task Hub が実行役を呼べなくなる）
- 承認だけ止める：VPS で `touch /etc/e-nexus/task-intake.approvals-paused`
- 外す：B と同じスクリプトに `--uninstall`。VPS の側は `deploy/vps-fix/install.sh --uninstall`・`deploy/vps-n8n-relay/install.sh --uninstall`
