# 端末の登録・交換・増設・退役（2026-12-04）

上位の正本：Vault『PC共通環境移行キット_正本』（Windows の手順・§8-1 役割・§9 DR）と MA-22 ランブック（Mac mini）。
この文書は、**端末の「論理的な役割」と「今の実機」を分け**、PC が増えても替わっても同じ共通コードで動かすための道具（`scripts/device-node.mjs`）の使い方。
新しい Bootstrap は作らない：repo の取得・Skill・Hook・Secret は既存の道具（Windows は `pc-env-kit.ps1`、Mac は `deploy/macos/bootstrap.sh`・`doctor.sh`・`MIGRATION.md`）のまま。

## 1. 役割と実機

| 置き場 | 何を持つ |
|---|---|
| `policies/storage/device-roles.json`（Git・共通） | 役割（dev-primary・dev-standby・dev-additional・runtime-node）、OS、DR の役割との対応、**1 台だけが持つ仕事**（exclusive duties）と、その止め方・始め方・確かめ方・二重に動いた時の害 |
| `~/.enexus/node.json`（端末・Git の外・600） | 乱数の `device_id`（ホスト名・ユーザー名を使わない）、役割、OS、scratch・state の置き場、作業の範囲、守る場所、クラウドの接続の形（Drive：stream／api-only／none、Dropbox：online-only／api-only／none）、交換元（`replaces`）、役割の履歴、退役の印 |
| `~/.enexus/dr.config.json`（Windows の 2 台だけ） | DR の machineId・primary／standby。**この道具は読まない・書かない**（バックアップの対応関係を壊さない） |
| Keychain・資格情報マネージャー | Secret。共通の Git にも node.json にも書かない |

2026-12-04 の実機：Mac mini を `runtime-node` で登録済み（doctor：FAIL 0・1 台だけの仕事 6 つが動いている）。会社 PC を `dev-standby` で登録済み（同日夜・doctor：FAIL 0・WARN 0・`docs/platform-integration-2026-12.md` §9）。自宅ノート PC は未登録（Windows で `init` する＝§2）。

## 2. 新しい PC（増設・交換とも）

1. 既存の移行キットで repo・Skill・Hook を入れる（Windows：キット正本 §4-2・§4-2-1、Mac：`deploy/macos/MIGRATION.md`）
2. `node scripts/device-node.mjs init --role <役割> [--replaces <旧の device_id>] --gdrive <形> --dropbox <形> [--work-root <abs>]… [--protected-root <abs>]…`
   - Windows の例：`--protected-root C:\AI-Media-Assets --protected-root <Dropbox の folder>`（DR ミラー・素材・課金台帳の置き場を守る場所に入れる）
   - Windows の完全な例（2026-12-04 Windows 監査）：`node scripts/device-node.mjs init --role dev-primary --gdrive stream --gdrive-root "G:\" --dropbox online-only --dropbox-root "$env:USERPROFILE\Dropbox" --protected-root C:\AI-Media-Assets`（PowerShell の書き方。cmd なら `%USERPROFILE%`。会社 PC は `--role dev-standby`）。`--gdrive-root` は **`G:\` と末尾の `\` まで**書く（`G:` だけは「G ドライブの今の場所」の意味になる）。Drive の文字・Dropbox の場所が違う PC はエクスプローラーで見た実の場所を書く。書かないと doctor は Drive の場所と作業の場所の重なりを確かめられない
   - 作業の一時の場所（scratch）を `%LOCALAPPDATA%`・`%TEMP%`（`AppData` の下）に置かない：policy が `AppData` を「決して触らない」にしているので doctor が `scratch_policy` で FAIL する。既定（`%USERPROFILE%\enexus-work\scratch`）のままにする
   - Windows の実機は未試験：模擬は `tests/storage-windows-20261204.test.mjs`（lock を壊せない時の期限・置き換えの rename のやり直し）。junction・FAT・G:\ の stream での `statfs`・ino は実機で doctor の結果を見て確かめる
   - 既に node.json があれば作らない（device_id を替えない）。旧端末の node.json は写さない
3. `node scripts/device-node.mjs doctor`：FAIL 0。WARN（クラウドの形が未記入・仮の基準・役割に無い常駐）は理由を読んで直す
4. DR に入れるかは Human（入れるなら machineId は新しく付ける＝キット正本 §9-2）。会社 PC の cross-machine の実証はキット正本 §9-14 の残り
5. `node scripts/storage-guard.mjs status` が動く → 以後は `docs/storage-operations.md` の流れ

4 台目以降も同じ（`dev-additional`。Mac でも Windows でもよい）。試験：`tests/storage-guard-20261204.test.mjs`「PC 交換・4 台目」。

## 3. 役割の引き継ぎ（特に Mac mini＝runtime-node の交換）

`node scripts/device-node.mjs handover-plan --role runtime-node --from <旧> --to <新>` が順番を出す（実行はしない）。要点：

- **旧の仕事を全部止めてから、新で 1 つずつ始める**（二重の取り込み・二重の Hermes・二重の通知・2 つのバックアップを作らない）
- 1 台だけの仕事：Task Hub の cycle・VPS の取り込み（channel 鍵）・Hermes の常駐・host-health・watchdog・runtime のバックアップ・devlog relay の送り手
- 旧で `doctor` が「動いている仕事」を 1 つも出さないことを確かめてから、新を始める
- Hermes の再構築は `scripts/hermes-service.mjs` の生成物（専用ユーザー・固定設定・版の固定）で、sudo は Human
- Trading Lab LIVE が同じ Mac にある間は、共有資源（電源・回線・更新・再起動）の変更は Trading Lab の保守窓と Human

開発 PC（dev-*）には 1 台だけの仕事は無い（並べて使ってよい）。DR の primary／standby の入れ替えは DR の正本の手順。

## 4. 退役

`node scripts/device-node.mjs retire-plan` の順（session の片づけ → 未 push・relay の未送信 0 → 仕事の引き継ぎの確認 → Secret・ログインを外す（Human）→ `mark-retired --confirm <device_id>` → `doctor` に役割の仕事の WARN が無い → 消去・処分（Human））。
退役の印のある端末で役割の仕事が動いていれば `doctor` が WARN（二重に動く恐れ）。

## 5. 模擬の検収（2026-12-04）

`tests/storage-guard-20261204.test.mjs`：自宅・会社（win32）・Mac（darwin）・4 台目（darwin）の 4 台の設定を作り、device_id が全部違う・上書きしない・役割と OS の組み合わせ・Mac の交換（replaces）・新しい端末でも同じ規則で片づく・端末の台帳は混ざらない・doctor の二重の常駐の検出・handover の順番、を確かめた。実機は Mac mini 1 台だけ（Windows 2 台は未実施＝Windows 側の作業）。
