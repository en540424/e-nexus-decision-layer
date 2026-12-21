# 全 PC 共通の容量管理と作業終了時の整理（2026-12-04）

上位の正本は Vault『作業ファイル保存・終了時整理_正本』（§5-2・共通ルール 5〜7・Google Drive 運用の節）と『バックアップ・復旧設計_正本』。
この文書は、正本のルールを**どの PC でも同じ道具で守る**ための使い方。正本と食い違ったら正本を正とする。

道具：`scripts/storage-guard.mjs`（作業の台帳・大きな作業の受け付け・終了時の片づけ）、`scripts/device-node.mjs`（端末の登録・診断。`docs/device-lifecycle.md`）。
規則：`policies/storage/storage-policy.json`（基準値・保存先・片づけてよい種類・触らない場所）。端末の実機の値は `~/.enexus/node.json`（Git の外）。
依存ゼロの Node（20 以上）で、Windows・macOS で同じコード。重い全ディスクの走査はしない（見るのは自分の scratch と登録した path だけ）。

## 1. 何を自動で片づけ、何を残すか

自動で消すのは、次を全部満たす物だけ（正本 共通ルール 5・6）。

1. その session が作った（自分の scratch `<scratch_root>/<sid>/` の中か、自分が登録した物）
2. 種類が `auto_kinds`（scratch・test-output・build-output・render-intermediate・download-cache・log-tmp）で、scratch 以外は作り直し方（`--regenerate`）が書いてある
3. 他の session の scratch・登録・使用中の印（`use`）と重ならない
4. 保全の予定（`preserve add`）が未確認でない。`local-copy` は保全の確認（`preserve confirm`）の後だけ。`--local-required` は確認の後も残す
5. 端末の守る場所（`protected_roots`・クラウドの local の場所）と policy の触らない場所（`.git`・`node_modules`・`.venv`・`AI-Media-Assets`・`OpenMontage`・`E-NEXUS-DR`・`.dropbox.cache`・`DriveFS`・`CloudStorage`・`Parallels`・`Library`・`AppData`・ページファイル・swap・hibernation・system の folder）に当たらない
6. 作業の範囲（その repo・端末の `work_roots`・scratch_root）の中

それ以外（`dependency-install`・`git-worktree`・`virtualenv`・`app-data`・`original`・`adopted-asset`・範囲の外・保全の未確認）は**消さずに「Human の判断」へ並べる**。古い・大きい・Git の管理外というだけでは消さない。

消す時の守り（2026-12-04 の独立監査で範囲の外れを 10 件再現 → 作り直し、回帰の試験つき）：
- 登録の時と消す時で実の path（realpath）が違う物（途中の folder が後から symlink になった等）は消さない。scratch が symlink・file なら session を始めない
- repo（全部の session の repo）・作業の範囲の根・scratch_root・state_root・home と同じか、それを含む物は登録も削除もしない。直下に `.git` がある folder（repo・worktree・submodule）は中へ降りて分けず丸ごと残す
- folder の中に触らない物（`.git`・`node_modules`・設定 file 等）・守る物・最近の物があれば、丸ごと消さずに中へ降りて分ける
- 自分の never_auto・未確認の local-copy・使用中の印、他の session（終わった session が残した物を含む）の物は守る
- path の比較は macOS・Windows では大文字小文字を区別しない。`..cache` のような名前を外と取り違えない
- 計画は lock の外で作り、1 件ずつ lock の中で守る物を読み直し・実の path と種類が計画の時と同じかを確かめ、同じ folder の中で名前を替えて（`.sg-trash-<sid>-…`）から消す。途中で落ちても次の `finish` が trash を片づける
- 名前を替えた後に中身をもう一度見て、計画の後に書かれた守る物・新しい物があれば元へ戻す。別の volume の入口（mount point）は消さない
- symlink は link だけを消し、先の実体は触らない
- `--dry-run` は消す直前の確かめをしないので、実際より多く「消す予定」と出ることがある（実際の回は確かめて残す）
- 残る限界：台帳の session は消さずに溜まる（終わった session の残した物を守り続けるため）。数が増えて finish が遅くなったら、古い finished の記録の整理を足す。Windows の junction（link だけを消し先は無傷）・ハードリンク・開いたままの file（EPERM で finishing → 2 回目で片づく）は会社 PC の実機で確認済み（2026-12-04・`docs/platform-integration-2026-12.md` §9）。FAT／exFAT（ino が不安定）・Windows の symlink は実機で未試験

## 2. 作業の流れ（Claude Code・手作業とも）

| いつ | どうする |
|---|---|
| 開始 | Claude Code の SessionStart hook が `start` を呼ぶ（その端末で有効にした repo だけ・§5）。手作業なら `node scripts/storage-guard.mjs start --label <作業名>` |
| 一時出力 | 表示された scratch に置く。repo の中に出す物は `register --kind test-output --regenerate "npm test"` 等で分類を先に登録 |
| 他の作業の物を読む | `use --path <abs>`（印の間、他の session はそこを片づけない） |
| 大きな作業の前 | `admit --gib <見込み>`：空き − 並列の予約 − 今回 − 余裕 5 GiB が block（35／runtime-node は 50）を下回るなら始めない（exit 1） |
| 成果物 | `preserve add --dest <区分>` → 保存・照合の後 `preserve confirm --method <rclone-check|git-pushed|relay-sent|size-hash-match|cloud-client-synced|manual-human> --evidence "<短い根拠>"` |
| 終了 | `finish --session <sid> --as <sid>`（先に `--dry-run` で計画を見てよい）。報告に空きの前後・消した物・残した理由・Human の判断・保全・git の未 commit／未 push が出る |
| 途中で終わった（PC の停止・ログアウト） | SessionEnd は「終わった印」だけで何も消さない（空の session だけは空の scratch を消して終了）。SessionEnd が来ないまま 24 時間 heartbeat が無い session が stale（作業中は UserPromptSubmit の hook が heartbeat を進める）。次の session の開始時に件数が出る。`finish --session <sid> --recover --dry-run` → `--recover`。最後の heartbeat の後・最近 3 時間に変わった物は残す |
| 終了処理の失敗 | 消せなかった物は `finishing` のまま残り、同じ `finish` をもう一度呼ぶと、最初の回の条件（recover か・名乗り）のまま続きから（消した物は absent になる＝冪等）。finishing の sid では start・登録はできない |

## 3. 保存先の固定ルール（`classify --kind <区分>`）

| 区分 | 正式 | 副保管 |
|---|---|---|
| ai-image・ai-video・ai-audio・ai-3d・purchased-asset・finished-deliverable・closed-project-archive | Google Drive（ストリーミング） | Dropbox（独立した副保管） |
| business-document | Dropbox（Google Drive へ一括で移さない） | — |
| code | GitHub | — |
| spec-decision-devlog | EN-Knowledge-Vault（Mac は devlog relay） | — |
| work-in-progress | PC ローカル（終わったら上の区分へ） | — |

固定ルールに無い・混ざった物は `classify` が決めない（exit 1）。Decision Layer に保存先の decision_type は**作っていない**：区分が決まれば保存先は表で決まり、決まらないのは「何の物か」が曖昧な時で、それは Human が見る（executor-route の Rules First と同じ考え）。Jev を足すのは、実測で曖昧な物が多いと分かってからにする（`docs/platform-integration-2026-12.md` の残り）。
T7 は 2026-12-21 の Human 決定で Mac mini の作業場所になった（ブランド→物の種類の並び・受付・夜中の控え：`docs/t7-inbox.md`）。上の表の正式の保存先は変えていない（T7 は作業場所で、控えは外付けハードディスク）。同期（Drive・Dropbox）はバックアップではない（正本 §3）。

## 4. 端末ごとの基準（`policies/storage/storage-policy.json` thresholds）

| 役割 | warn（原因を調べる） | block（大きな作業を始めない） | 根拠 |
|---|---|---|---|
| dev-primary（自宅ノート） | 50 GiB | 35 GiB | 正本 §5-2 |
| dev-standby（会社 PC） | 50 | 35 | **仮**（実測の前。会社 PC で `device-node doctor` と `storage-guard status` を回してから決める） |
| dev-additional（増やした PC） | 50 | 35 | 仮 |
| runtime-node（Mac mini） | 80 | 50 | Trading Lab LIVE の VM が同じ disk。host-health が 50 GiB で warn するので、新しい大きな作業はその手前で止める |

Windows の Project Guard の SessionStart の 1 行（20／10 GB）は「今すぐ危ない」の目安で、この表は「作業を始めてよいか」の基準（役割が違うので両方残す）。
Google Drive のストリーミングのキャッシュ（Windows は DriveFS）は `protected_roots` か policy の `DriveFS` で守り、消さない。容量に入れて見るのは Project Guard／既存の調査の道具（正本 §5-2）。

## 5. Claude Code への組み込み

- **Mac（runtime-node）**：decision-layer の `.claude/settings.local.json`（Git の外）に SessionStart（startup・resume・clear・compact）・UserPromptSubmit（heartbeat）・SessionEnd の hook を入れた（2026-12-04）。`hook` は設定（node.json）が無い端末では何もせず、何があっても exit 0。user 範囲（`~/.claude`）には入れない（Trading Lab の Claude Code が同じ OS ユーザー）。
- **Windows**：正式の SessionStart は Vault の Project Guard（`enexus-project-guard.mjs session-start`）。そこから `node <decision-layer>/scripts/storage-guard.mjs hook session-start` を 1 行呼ぶ案を relay で送る（Vault の変更は Windows の Claude Code）。採用までは各 PC で `device-node init` → 手作業の `start`／`finish` で同じ規則が使える。
- **Windows で Claude Code の hook として直接入れる場合の見本**（Project Guard の判断が出るまでの代わり・入れるかは各 PC の Claude Code が Vault の規則で決める。user 範囲ではなく decision-layer の `.claude\settings.local.json`）。JSON の中の `\` は `\\` と書くか `/` を使う。`node` は PATH の物：

```json
{ "hooks": {
  "SessionStart":     [{ "matcher": "startup|resume|clear|compact", "hooks": [{ "type": "command", "command": "node \"C:/Users/<you>/e-nexus-runtime/e-nexus-decision-layer/scripts/storage-guard.mjs\" hook session-start" }] }],
  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node \"C:/Users/<you>/e-nexus-runtime/e-nexus-decision-layer/scripts/storage-guard.mjs\" hook heartbeat" }] }],
  "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node \"C:/Users/<you>/e-nexus-runtime/e-nexus-decision-layer/scripts/storage-guard.mjs\" hook session-end" }] }]
} }
```

  `<you>` と repo の場所は各 PC の実物に置き換える。hook は node.json が無い端末では何もせず、何があっても exit 0（Claude Code を止めない）。入れた後は新しい session の始めに storage-guard の 1 行が出ることを確かめる

## 6. しないこと

- 実機での危険な削除の試験（試験は `tests/storage-guard-20261204.test.mjs` の模擬データだけ）
- DR（`dr.config.json`・machineId・onlineOnly・`/FFT`）・Project Guard・Map の変更（Windows の正本の道具）
- `C:\AI-Media-Assets`・OpenMontage の資産・課金台帳・既存の絶対パスの移動や削除
- ページファイル・macOS の仮想メモリ・system のキャッシュ・アプリの内部 DB・作業中の file の削除

## 7. Samsung T7（独立バックアップ・2026-12-04 Mac mini に接続）

上位の正本：Vault `05_video/GoogleDrive素材ライブラリ台帳.md` §7（置き場所 `<T7>/AI-Media-Backup/`＝Drive の `AI-Media-Assets/` と同じ構成・課金台帳は `_extra/en-generate-hub-data`・Windows の `t7_backup.py`）。
道具：`scripts/t7-backup.mjs`（依存ゼロ）・骨組み `policies/storage/t7-backup-layout.json`・試験 `tests/t7-backup-20261204.test.mjs`。

### 7-1. 実機の確かめ（2026-12-04・読むだけ）

| 項目 | 値 |
|---|---|
| 接続 | Mac mini・USB・`/Volumes/T7`・SMART Verified・SSD |
| 形式・容量 | exFAT（journal なし）・931.5 GiB・空き 920.7 GiB（使用 約 11 GB）。読み書きできる・所有者の概念なし（この OS ユーザーだけが読める 700） |
| 既存の物 | 直下に 3 つ（`.app` の folder 1・Samsung の Windows 用 launcher と証明書の file 2）＋OS の管理 folder（`.Spotlight-V100`・`.fseventsd`・`System Volume Information`・`$RECYCLE.BIN`） |
| 旧 PC の退避データ | **Samsung の `Magician Launcher.app` の中**（`Contents` 以外に旧 PC の Desktop・Downloads・Documents・scan・会社の folder・メールの保存 file 1 つ〔約 4.1 GB〕・PDF 等）。6,722 file・約 10.2 GiB・更新 2011〜2026-01。作業員の名簿・雇用の書類など**個人情報を含む**。Desktop の中と会社の folder の中の同名の業務 folder 2 つは file 数がほぼ同じ（約 2,630・path と大きさの差 7 行）＝ほぼ重複 |
| バックアップ領域 | 2026-12-04 18:33 JST に作成（§7-3 の 4） |

### 7-2. 既存の退避データを守るための注意（Human）

- **Finder でその `.app` をダブルクリックしない**（中に本物の Samsung の app〈`Contents/MacOS`〉があり、アプリとして起動する）。中を見る時は右クリック「パッケージの内容を表示」か Terminal。
- **Samsung Magician（Windows・Mac）で T7 を更新しない**：launcher の更新が `.app` を置き換えると中のデータを失うおそれ（未確認だが、置き場所がアプリの中である限り危険）。
- exFAT は journal が無い：外す時は必ず取り出し（Finder の ⏏）。
- Spotlight が中を索引している（接続時に `.Spotlight-V100` ができた）＝この Mac の検索に業務・個人の書類の名前が出る。止める（`mdutil -i off /Volumes/T7`）かは Human（T7 の設定の変更）。
- この退避データの写しが他（Dropbox の業務の木など）にあるかは未確認。T7 だけなら唯一の写し＝Human が「別の場所へ写して照合するか」を決める。AI は移動・改名・削除・アプリの外への移設をしない。

### 7-3. 骨組みの作成（Human の承認の後・Claude Code が自動）

1. `node scripts/t7-backup.mjs inspect`（読むだけ）→ `plan`（読むだけ・作るフォルダと確認コード）
2. Human が「T7 の骨組みを作る（確認コード <12hex>）」と言う → `node scripts/t7-backup.mjs apply --confirm <12hex>`
   - 1 段ずつ lstat で解き、symlink・フォルダでない物・NFC と NFD で同じ名前が 2 つある場所は拒否（領域の外へ書かない）。作るのは `AI-Media-Backup/` と Drive で確かめた区分（直下 12・`07_案件別` の下 4・`_extra/en-generate-hub-data`・`_records`）と `_records/area.json` だけ。mkdir だけ・上書きなし
   - 前後で領域の外の全部の指紋（相対 path・大きさ・更新時刻の並びの hash）と直下の一覧を比べ、変われば NG。volume・形式・既存の物の指紋・作る物が plan と違えば確認コードが合わず止まる
3. 2026-12-04 の plan：作る物 21（フォルダ 20＋`_records/area.json`）・確認コード `7b2450c1230d`（volume を差し直す・既存の物が変わる・構成が変わると変わる。実行前に plan をもう一度）
4. **2026-12-04 18:33 JST 実施（Human 承認・確認コード `7b2450c1230d`）**：実行の直前の plan で同じコード・作る物 21 を確かめてから apply。21 個（フォルダ 20＋`_records/area.json`）を作成。
   - apply は `legacy_changed_during_apply` を返したが誤報：macOS が exFAT で新しいフォルダの拡張属性（`com.apple.provenance`）を置くため、直下に AppleDouble の付属 file `._AI-Media-Backup` を自動で作り、それを「直下の新しい物」と数えた。領域の中にも各フォルダの `._*` ができる（領域の中なので無害）
   - 旧データは不変：今の旧データ 3 件だけの指紋（全 file の相対 path・大きさ・更新時刻）で確認コードを計算し直すと `7b2450c1230d` に一致＝計画の時と 1 file も違わない。直下の 3 件（.app の中 6,722 file・10.2 GiB）はそのまま
   - 道具の修正：`._<area>` だけを領域の付属として比べる対象から外した（旧データ側の `._*`・他の新しい直下の物は今までどおり NG）。試験に回帰の 1 件（計 13 件）。直した後の `inspect` は ok・領域 present・足りないフォルダ 0、`plan` は「作る物は無い」
   - Human 決定（同日）：旧データは古い PC からの移行用（最新版は会社 PC と Dropbox）。内容の一致は未検証なので、削除・移動・改名・整理・上書きはしない。置き換え・削除は T7 の容量不足の時か、会社 PC の最新版の正式バックアップを作る段で別に検討。約 102 GiB の写しは保存元・転送方式・照合・復元の手順を確かめた後の別承認

### 7-4. 写しと照合（骨組みの後・別の承認）

- 何を写すか（Vault 台帳 §7 の 219 件・約 102 GiB：Visual Park → ライブラリ 208 単位 → 課金台帳）と、**どの PC で写すか**は Human：
  - (a) T7 を Windows の自宅 PC へ一時的に差し替え、既存の `t7_backup.py`（`check` → `step` → `restore 12`）。置き場所は同じ `AI-Media-Backup`。exFAT なので両方で読める
  - (b) Mac で写す：Mac には Drive の local の場所が無い（`google_drive=none`）。Drive for desktop か rclone の導入と Google の許可（Human）が要る。Drive の一時保存で Mac の空き（runtime-node の block 50 GiB）を割らない 1 単位ずつ
- 照合：`node scripts/t7-backup.mjs verify --manifest <jsonl>`（1 行 `{rel, size, md5}`・Windows の `md5cache` から書き出す・読むだけ・`--sample N` で読み戻しの抜き取り。md5 の無い行・symlink・領域の外の path は合格にしない）
- 注意：apply の間に Finder が旧 PC の folder へ `.DS_Store` を書くと NG（誤報・安全側）になる＝apply の間は T7 を Finder で開かない。解いた後に別の process が親を symlink に替える隙は Node では閉じきれない（直前に解き直して最小化）＝apply の間に T7 へ書く他の処理を動かさない
- 規則：Drive とは同期しない（削除の連動なし）・写した後も Drive・Dropbox・会社 PC の原本を消さない・旧 PC の退避データと混ぜない（`AI-Media-Backup` の外は触らない）

### 7-5. 他の PC から T7 を使う（案・未実施）

Mac の外への新しい公開・port は作らない。案：Tailscale（2026-10-22 承認済み・未導入）の上で macOS のファイル共有（SMB）を tailnet の中だけに許す。T7 の退避データは個人情報を含むので、共有するなら `AI-Media-Backup` だけを共有の点にする。導入・共有の設定は Human（保守の窓）。
