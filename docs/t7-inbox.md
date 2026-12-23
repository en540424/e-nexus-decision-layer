# Mac mini を中央にする：T7・Dropbox の受付・夜中の控え（2026-12-21・Human 決定）

えんさん向けの短い使い方：`docs/t7-inbox-guide.md`（受付）・`docs/t7-mirror-guide.md`（控え）・`docs/t7-map.md`（T7 の地図）。開発用の道（ノートPC → VPS → Mac mini）は `docs/devpath.md`。

## 1. 決まり（2026-12-21 Human 決定）

- 入口は物の種類ごとに 3 つ：① Dropbox の「Mac mini受付」（どの機器からでも入れるだけ）② Duet（メモ・短い文）③ 開発用の道（指定した PC だけ）
- 元のデータは Mac mini に集め、T7（挿しっぱなし）を作業場所にする。控えは外付けハードディスクへ夜中に自動（ハードディスクは年明けに買う予定）。2026-12-22 の決定で、控えの後はハードディスクを自動で取り外し、3 つ目の控え（大事な物だけ）を家の外＝会社の Dropbox に置く（`docs/offsite-backup.md`）
- 受付が空＝受け付け済み。残っていたら未受付。拾えなかった物は受付の中の「受付できなかった」へ・Duet で知らせる
- E-STEP と E-NEXUS は受付も T7 の置き場所も分ける
- 名前はえんさんが見て分かる日本語（並びが大事な所は頭に番号・日付は YYYY-MM）。プログラムだけの場所は英語で隠す
- 今ある Dropbox の業務フォルダ・T7 の今ある物・他のディスクは消さない・動かさない・上書きしない。消してよいのは、受付に入った物を T7 に入れて中身を確かめた後だけ
- 重いコピーと控えは MT5（Windows VM）に響かない夜中

前の決まり（`docs/storage-operations.md` §3「T7 はどの区分の保存先にもしない」）はこの決定で変わった。`AI-Media-Backup`（§7）はそのまま。

## 2. T7 の並び（`policies/storage/t7-layout.json`・`scripts/t7-layout.mjs`）

- `inspect`（読むだけ）→ `apply`（無いフォルダを mkdir だけ・前後で layout の外の直下の物が変わらないことを確かめる）→ `map`（地図を T7 の `00_はじめに読む/` と `docs/t7-map.md` へ）
- 2026-12-21 に 19 フォルダを作った（直下の前からの物 8 つは不変）
- T7 は **exFAT**：macOS は名前を **NFD** で返し、NFC で開いても同じ物に当たる。道具は比べる時に必ず NFC にそろえ、触る時は readdir の生の名前を使う（`scripts/lib/t7/t7.mjs`）。exFAT は書いた file ごとに AppleDouble（`._*`）ができる＝物として数えない
- 実の容量は **1TB**（931 GiB・空き 920 GiB。えんさんの話の「2TB」とは違う）

## 3. Dropbox の「Mac mini受付」（`scripts/t7-inbox.mjs`・`scripts/lib/inbox/dropbox-inbox.mjs`）

### 3-1. どのアカウントのどこか

- この Mac の Dropbox は API の 2 つの app だけ（Dropbox のデスクトップアプリは入っていない）。読む app（Full Dropbox・読むだけ）と書く app（App folder）は **同じ個人の Pro アカウント 1 つ**（チームなし。2026-12-21 に `users/get_current_account` で確かめた。mail 等は出していない）
- 受付は **書く app の App folder の中**：`/アプリ/EN-AI-Output/Mac mini受付/E-STEP/`・`/E-NEXUS/`・各 `受付できなかった/`・直下に `つかい方.txt`。理由：書く app は Dropbox が App folder の外を見せない＝受付の削除が業務フォルダに届きようがない。新しい app・ログインが要らない
- E-NEXUS に別の Dropbox アカウントがあるなら、そこに受付を作るには新しい app の許可（Human のログイン）が要る＝今は同じアカウントの中でフォルダを分けた（保留の選択肢として残す）
- 「オンラインのみ」：Mac mini には Dropbox のアプリが無いので Mac の容量を使わない。Dropbox のアプリが入った他の PC では受付を「オンラインのみ」にする（Human・各 PC）

### 3-2. 1 件の流れ

1. 受付の一覧（`受付できなかった` の外）。古い順
2. 先に断る物：機械のファイル（.DS_Store 等）・0 byte・20GiB 超 → 「受付できなかった」へ
3. T7 が無い・読めない → 何もしない（`waiting_t7`）。300MiB 超で昼 → 何もしない（`waiting_night`・夜 1〜5 時 JST に取る）。T7 の空きが 20GiB を割る → 待つ
4. 置き場所 `<ブランド>/05_受付から来た物/<来た月>/<受付の中のフォルダ>/<名前>`。名前は exFAT で使えない字を全角の字に・見えない字を消す。同じ名前（NFC）が在れば上書きせず「受付できなかった」（中身も同じなら「もう受け付け済み」と書く）
5. T7 の作業場所（`.enexus-t7/inbox-staging`）へ **流しながら** 取り、sha256 と Dropbox の content_hash を計算。大きさと content_hash が list の版と違えば消さずに次の回で取り直す（3 回で「受付できなかった」）
6. 中身の頭が拡張子と合うか（pdf・png・jpg・gif・zip 系・mp4／mov／heic）。合わない＝「壊れている」
7. 置く（同じ volume の rename・置く前にもう一度同じ名前が無いか）→ fsync → **T7 から読み直して** 大きさ・content_hash・sha256 を照合
8. 記録（Mac の `mac-runtime-state/inbox/received.jsonl` と T7 の `.enexus-t7/records/inbox-received.jsonl`。名前・大きさ・hash・rev だけ）
9. **その版（parent_rev）だけ** 受付から消す。消せない時は今の版を見直し：もう無い＝よい／版が変わった（受付の間に入れ直された）＝新しい版は消さずに「受付できなかった」へ（T7 に入った版は残る）
10. この回で受け付けて空になったフォルダだけ消す（消す直前にもう一度一覧を取り、file が 1 つも無い時だけ。人が作ったばかりの空のフォルダは消さない）

- Dropbox に触る path は必ず `/Mac mini受付/` の下（`assertInboxPath`・client の全部の呼び出しで）。`受付できなかった`・ブランドのフォルダ・受付そのものは消さない
- 控えのハードディスクが来るまでは「T7 に入ったことを確かめたら受付から消す」。Dropbox の「削除したファイル」が一時的な保険（プランにより 30 日以上）
- 1 つだけ動く（pid の lock）。状況：`mac-runtime-state/inbox/status.json` → Task Hub の status（`work.request` status・`status.query` の詳細・状態の写し）の `inbox`：その業務の受付は「受付できなかった」物の名前まで、他の業務は数だけ

### 3-3. 実機の試験（2026-12-21・本物の受付と T7）

E-STEP に `【試験】E-STEP受付テスト.pdf`・`【試験】壊れたファイル.pdf`、E-NEXUS に `【試験】E-NEXUS受付テスト.png`・`【試験】フォルダごと/【試験】中の画像.png` → 1 回目：3 件が T7 の正しい場所に入り（読み直しの hash 一致）、壊れた物は「受付できなかった」＋理由、受付は空・フォルダも消えた。2 回目：同じ名前・同じ中身 → 「もう受け付け済み」、同じ名前・違う中身 → 「同じ名前」で「受付できなかった」。試験の物は最後に T7 の `09_試験/` へまとめた。

## 4. Duet から

- 探す：`work.request` find が Dropbox（Mac mini 経由で全体）・T7・Google ドライブ・Vault を同時に探す。T7 は file.search の area（`t7-estep`・`t7-enexus`・`t7-ai`・`t7-guide`・`t7-test`・`t7-media`）。名前の決まりは Dropbox の read_all と同じ（秘密・鍵の名前は誰にも出さない、機微〈個人・人事・お金〉の名前は owner の依頼元〈human-cli・duet-commander〉だけ）。T7 が無い・読めない時は `unavailable_areas` で知らせる
- メモ：`note.record` のメモは今までどおり Task Hub の記録に入り、T7 の `<ブランド>/06_メモ/<YYYY-MM>/<日付_時刻_task>.md` にも写す（`config.t7_memo.enabled`）
- 使い方の文（VPS の `USAGE_RULES` 9〜11）：探す時は必ず work.request の find・会社の書類に Duet 自身の Dropbox／Drive の接続を使わない・メモと受付・T7 の地図

## 5. えんさんの作業（順番）

1. **node に T7 を読む許可**（いちばん先）：システム設定 → プライバシーとセキュリティ → ファイルとフォルダ → **node** → **リムーバブルボリューム** を ON。
   一覧に node が無い時は、画面に「node がリムーバブルボリューム上のファイルにアクセスしようとしています」が出ていれば「許可」。どちらも無い時は「フルディスクアクセス」に `/opt/homebrew/Cellar/node/26.10.0_1/bin/node` を足す（node を Homebrew で上げると path が変わり、許可をやり直す）。
   理由（2026-12-21 に実機で分かった）：launchd から動く node は T7 の中を開いた所で許可のダイアログ待ちになる。Task Hub の 1 回分が 120 秒止まった（その場で T7 の検索を外して直し、今は先に別の process で 5 秒だけ試して「読めない」として進む＝止まらない）。許可するまで、Duet の探すは T7 を飛ばし（`unavailable_areas`）、メモは T7 に写らず、受付は物を受付に残したまま待つ
2. LaunchAgent の登録：`bash ~/e-nexus-runtime/e-nexus-decision-layer/deploy/macos/connect-t7.sh --apply`（中身を見せて y。最後に受付を 1 回回して状況を出す。`t7_mounted: true` なら動いている）
3. スマホで受付に 1 つ入れて、数分で空になるのを見る（`docs/t7-inbox-guide.md`）
4. ハードディスクが来たら `docs/t7-mirror-guide.md` の 1 行

## 6. 限界

- 受付の空のフォルダを消す直前の一覧と削除の間（1 秒未満）に、そのフォルダへ入れた物は Dropbox の「削除したファイル」に入る（戻せる）
- 取り出し：T7 の物は場所で返す（共有のリンクは作らない）。Dropbox 経由で渡すリンクが要るなら、App folder への写しと Duet の Dropbox の接続でリンク、という形が次の候補（未実装）
- 壊れているかの判定は頭の数 byte だけ（中まで開けるかは見ない）
