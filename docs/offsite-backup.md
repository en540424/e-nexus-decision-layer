# 家の外の控え（T7 → 会社の Dropbox）— 2026-12-23

2026-12-22 の Human 決定。控えは 3 つ：① T7（元）② 外付けハードディスク（全部・`docs/t7-mirror-guide.md`）③ **家の外＝会社の Dropbox（大事な物だけ）**。火事や盗難で家の中の 2 つが同時に無くなった時のため。

## 1. 何が入るか（正本は `policies/storage/offsite-backup.json`）

置き場所：Dropbox の `アプリ/EN-AI-Output/Mac mini控え/` の下の `E-STEP` と `E-NEXUS`。業務フォルダには触れない。

| T7 の場所 | Dropbox の場所 |
|---|---|
| 01_E-STEP の 01_開発・04_書類・05_受付から来た物・06_メモ | E-STEP の同じ名前 |
| 02_E-NEXUS の 01_開発・04_書類・05_受付から来た物・06_メモ | E-NEXUS の同じ名前 |
| 03_AI基盤 の 01_開発・02_ノートPCの控え | E-NEXUS/03_AI基盤 |
| 00_はじめに読む | E-NEXUS/00_はじめに読む |

**入れない物**：動画素材・画像素材・試験・AI-Media-Backup（T7 とハードディスクで持つ）、動画の file、1 つ 100MB を超える物、policy の `kinds` に無い種類、
**鍵・パスワードの入った物**、中を確かめられない物（パスワードつきの PDF・zip の中の zip や PDF・**マクロつきの Excel（xlsm）**・壊れた Office・拡張子と中身が違う物など）。
「パスワード」という列や「PW：〇〇」のある書類は、本物の鍵でなくても入らない（安全な側に倒す）。写真や図面の「絵の中の字」は読めないので、鍵を撮った写真は受付に入れないこと。
入れなかった物の名前と理由は、この Mac だけの一覧（`node scripts/t7-offsite.mjs excluded`）。Duet には数だけが出る。

## 2. 決まり（code で守る）

- **一方通行**：T7 で消しても控えは消えない。消す・動かす・共有する呼び出しは client に無い。中身が変わった物は新しい版にする（前の版は Dropbox の履歴に 30 日・それより前はハードディスクの「以前の版」）
- 一度に多くの file が書き換わった時（控えにある数の 20% 以上かつ 50 個以上）は、書き換えだけ止めて知らせる（暗号化する悪いプログラムの時に、控えまで壊さない）。確かめた後：`node scripts/t7-offsite.mjs nightly --accept-changes`
- **Mac 本体に残さない**：メモリの上で読んで確かめ、そのまま Dropbox の API へ送る（Dropbox アプリの同期は使わない）。Mac に残るのは記録（`mac-runtime-state/offsite/`）だけ
- 上げる速さは 1MB/秒まで（MT5 の通信に響かせない）。毎晩 2:30 から最大 1 時間。残りは次の夜
- 合計の上限 200GB。80% で Duet の状況のまとめに出る。上限を超える物は上げない。アカウントの空きが 100GB を切る時も止める（空きを見る許可が Dropbox の app に無い時は、この項目だけ見ない＝`account_free_gib: null`）
- 鍵は受付と同じ「書く app」（App folder だけに届く）。新しいログインは無い

## 3. 動かし方

launchd の新しい登録は無い。毎晩 2:30 の `com.e-nexus.t7-mirror` が、先にこれを別の process で動かし、終わってから（失敗でも時間切れでも）ハードディスクの控えに進む。

```
node scripts/t7-offsite.mjs status     最後の回の結果（数だけ）
node scripts/t7-offsite.mjs excluded   入れなかった物と理由
```

状況のまとめ：Task Hub の config の `backups: { "state": "<mac-runtime-state の絶対 path>" }` があると、`status.query`（detail）・`work.request` の status・状態の写しに `backups` が入る。`attention` は、えんさんに伝える事だけ。

## 4. 戻す時

Dropbox の「Mac mini控え」から、要る物をダウンロードするだけ（元と同じ並び・同じ名前）。
