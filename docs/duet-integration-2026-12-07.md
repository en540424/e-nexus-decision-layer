# Duet 司令塔の実働統合（2026-12-07）— 進捗の記録

`docs/platform-integration-2026-12.md`（12-04 の統合の記録）の続き。そちらの §9 は会社 PC の導入（Windows の Claude Code）なので、2026-12-07 の Duet の統合はこの文書に分けた。公開 repo なので、ホスト名・ユーザー名・口座・Trading Lab の詳細・非公開の project の名前は書かない。

詳細：Vault の読み取りは `docs/vault-read.md`、Duet の検収と Human の操作は `docs/claude-duet.md` §9。

## 1. 機能ごとの段（1 実装・設定／2 呼べる／3 正しい結果／4 Duet から使える／5 結果が Duet に返る／6 権限外・エラーで安全に拒否）

| 機能 | 1 | 2 | 3 | 4 | 5 | 6 | 段の名前 |
|---|---|---|---|---|---|---|---|
| 状態の写し（Task Hub・Hermes の件数・監視の水準） | ✓ | ✓ | ✓ | ✓ connector | ✓ connector | ✓（他の依頼元・business を返さない） | 本番運用中（Duet の画面は 12-04 に Human 確認） |
| Mac mini 本体の計測（写しの host） | ✓ | ✓ | ✓ | ✓ connector | ✓ connector | ✓（数値だけ・VM に触らない） | 実機で接続済み・Duet の画面は未検収 |
| 出せる intent と動き方（写しの capabilities） | ✓ | ✓ | ✓ | ✓ connector | ✓ connector | — | 実機で接続済み |
| `status.query` の往復 | ✓ | ✓ | ✓ | ✓ connector | ✓（00:27→00:30Z） | ✓ | 本番運用中 |
| Vault の search／read／recent | ✓ | ✓ human-cli | ✓ | ✗ VPS の範囲の外 | — | ✓（範囲の外・家族の領域・別 business は拒否） | ローカルの本番で稼働・Duet は Human の 1 行待ち |
| VPS の説明文の直し・get_status_snapshot | ✓ commit | — | 試験だけ | ✗ 未反映 | — | ✓ 試験 | コード実装済み・ローカル試験済み |
| Dropbox の読み（e-step：list／search／schedule.read） | ✓ | ✓ | ✓（11-24） | Duet の鍵に在る | 未検収（Duet から） | ✓（名前の下限・許可フォルダ） | 実機で接続済み・Duet の E2E は未検収 |
| Dropbox の AI 専用の領域（App folder の書き込み） | ✓ | — | 模擬だけ | — | — | ✓ 模擬 | コード実装済み・最初の書き込みの検収は Human（台帳 `dropbox-first-write-acceptance`） |
| Google Drive（Mac の管理経路） | ✗ | — | — | — | — | — | 未実装（Mac に Drive の資格情報なし。Duet の自分の Drive connector は Human の範囲。台帳 `gdrive-mac-route`） |
| `hermes.task`（承認つき・有料） | ✓ | ✓ | 11-18 に 1 回（Human の依頼） | 鍵に在る | 未検収（Duet から・有料） | ✓（承認なしでは走らない・12-04 Human 確認） | 実機で接続済み・Duet からの結果返却は未検収 |
| Decision Layer（executor-route・rules だけ） | ✓ | ✓ | ✓ | 間接（全 task の分類） | — | ✓ | 本番運用中（Task Hub の分類） |
| Jev（`src/adapters/jev`） | ✓ | ✗（network 既定で無効） | 試験だけ | — | — | ✓ | コード実装済み・ローカル試験済み（呼ばれていない・Rules First の決定どおり） |
| REA 6.7.0 | install 済み | Claude Code の local 範囲の 1 project | — | — | — | — | 置いてある（業務の経路には無い） |
| Claude Code（Remote Control） | 既存 | Human が直接 | — | — | — | — | Duet からの無人の起動は作らない（規則） |
| devlog relay | ✓ | ✓ | ✓ | — | — | — | 本番運用中（84 封すべて ingested・2026-12-07 照合） |

## 2. 2026-12-07 に分かった事実・直した物

- Mac の Vault の clone：作業の木は origin より 37 commit 遅れ（12-04 相当）・手元の変更なし（印の無い小さな file 1 つだけ）。fetch で origin は 12-07 09:19 JST まで取得。**作業の木の ff は作業ログ Hook が merge を拒む＝Human の Terminal 1 行**（台帳 `vault-working-tree-ff`）。Vault の読み取りは origin/master の object を読むので、ff を待たずに最新を返す
- relay：12-04 に Windows が 54 封を取り込み（Vault 7af657f6）、`status --fetch` で 84 封すべて ingested・outbox 0 ＝台帳 `relay-ingest-backlog` を閉じた
- GitHub の warn（en-generate-hub の遅れ）：今は origin と一致・写しの github も ok ＝台帳 `github-warn-ff-sync` を閉じた
- Duet が「全部が提案だけ」と思い込む原因（VPS の説明文）：VPS の文を直した（反映は Human）＋ Mac の写しに capabilities を足した（反映済み）
- 試験：`npm test` 1,184 件（pass 1,179・skip 5・fail 0）

## 3. Grok の残り（Human の決定待ち・変えていない）

VPS の `grok-commander` の source と鍵・Mac の Keychain の Grok の鍵・Mac の config の `grok-commander`・Windows の app。手順は `docs/platform-integration-2026-12.md` §7-5 の Grok の撤去の順（`connect-from-mac.sh --remove-source grok-commander`）。Mac の config 案 `config.DUET-ONLY.PROPOSAL.json` は今日の config（vault・host_metrics）の前の物＝**適用の直前に今の config から作り直す**（12-04 の教訓）。

## 4. 第 2 便（2026-12-07「Duet 司令塔・統合運用方針」）で足した物

| 機能 | 段 |
|---|---|
| `dropbox.read`（Dropbox の Excel・Word・文字の file の中身・auto・参照元つき・PDF は扱わない） | 実装・試験・Mac の本番の config（duet-commander の e-step）に適用。実の Dropbox で human-cli の検収（xlsx 1 つ：auto・succeeded・15 行・参照元つき／読ませない名前の path は拒否）。Duet は VPS の範囲の更新待ち |
| 削除の forbidden（intent の名前の削除の語） | 実装・試験・本番で稼働（`mail.delete`・`calendar.event.delete` も forbidden） |
| Vault の読み取りの独立監査の 14 点 | 全部を直して回帰の試験に（`docs/vault-read.md` §2） |
| Mac のファイル（Dropbox の外）の横断検索・`file.*` | **未実装**：どのフォルダを読ませるかの Human の決定が先（業務の原本は Dropbox の API で読む今の形が安全）。Spotlight の索引の利用は Trading Lab の host の負荷と範囲の決定の後 |
| PDF の中身の取り出し | **未実装**（依存ゼロでは日本語の PDF の文字を正しく取れない。LibreOffice 等の install は既存の台帳の行と同じ Human の判断） |
| Google Drive・取り込みの周期・Hermes の Duet からの通し | Human の判断待ち（台帳 `gdrive-mac-route`・`task-hub-poll-interval`・`hermes-duet-roundtrip`） |

## 5. Git の並び（2026-12-07）

Mac の decision-layer の今日の記録（a23bbb3）は、会社 PC（Windows）が 12-04 夜に push した ace02cc（storage-guard の修正）の前から作ったので、origin と分かれた。触った file は重ならない（12-04 の記録の文書に両方が §9 を足していたので、今日の分はこの文書へ移した）。作業ログ Hook が Claude Code の merge・pull を拒むので、**Human の Terminal の 1 行で合わせて push**：
```
cd ~/e-nexus-runtime/e-nexus-decision-layer && git merge --no-edit origin/master && git push origin master
```
合わせた後、`docs/platform-integration-2026-12.md` の末尾にこの文書への 1 行の案内を足す（次の session）。
