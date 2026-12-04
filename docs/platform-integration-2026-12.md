# E-NEXUS 共通基盤の統合（2026-12）— 進捗の記録と再開の入口

**この文書が進捗の正式な記録（Git の中・decision-layer）。** 続きのセッションは、会話の全文ではなくこの文書・Git・Human の台帳から現在地を復元する。
Vault の正本・開発ログへの反映は Mac から書けないので devlog relay（Windows が取り込む）。Human の承認待ちは Mac の台帳（`~/e-nexus-runtime/mac-runtime-state/human-required.json`・`node scripts/runtime-ops.mjs human`）。
公開 repo なので、ホスト名・ユーザー名・口座・Trading Lab の詳細は書かない。

## 0. 再開の指示（そのまま次のセッションへ渡す）

> E-NEXUS共通基盤統合の続き。最新の正本・進捗記録・Git状態を読み、完了済み工程を再実行せず、未完了の最優先Phaseから作業を再開する。Human承認待ちに依存しない安全な作業は継続し、テスト・記録・Git保全まで行う。
> 進捗記録：Mac Runtime の `~/e-nexus-runtime/e-nexus-decision-layer/docs/platform-integration-2026-12.md`（§2 の表と §4 の次の順）。Human 待ち：`node scripts/runtime-ops.mjs human`。

再開の時に必ず確かめること（順に）：
1. `git -C ~/e-nexus-runtime/e-nexus-decision-layer fetch && git status -sb && git log --oneline -5`（他の session の commit・未 push）
2. この文書 §2 の「状態」と実物の一致：`node scripts/device-node.mjs doctor`・`node scripts/storage-guard.mjs status`・`node --test tests/storage-guard-20261204.test.mjs tests/claude-duet-intake-20261204.test.mjs`
3. `node scripts/runtime-ops.mjs human`（duet-intake-connect・duet-intake-roundtrip・storage-guard-windows・office-pc-storage-baseline・t7-scope が済んだか）
4. relay：`node ~/e-nexus-runtime/e-nexus-devlog-relay/kit/devlog-relay-sender.mjs status --fetch`（rejected・held が無いか）

## 1. 2026-12-04 の Human 決定（発注）

- Grok Bot は解約済み・今後使わない。業務の受付・司令塔の中心は Claude Duet。Mac mini は 24 時間の Runtime Node
- Jev は既存の Decision Layer・Gateway・Knowledge Layer 経由だけ（Rules First・有料の Jev は許可と費用の条件が確かめられた時だけ）
- 保存先：Google Drive＝AI 素材・完成品・終了案件の主／Dropbox＝業務資料と AI 素材の独立した副保管／T7＝承認の後の追加バックアップ候補／GitHub＝コード／Vault＝仕様・判断・ログ／PC＝作業中だけ
- 3 台（自宅ノート・会社 PC・Mac mini）を固定しない。役割と実機を分け、交換・増設に同じ共通ルール

## 2. Phase の状態（2026-12-04 時点）

| Phase | 内容 | 状態 | 根拠・残り |
|---|---|---|---|
| 0 | 現状の監査 | **完了** | §3 の分類。Vault origin と一致（未取り込み 0）。decision-layer の test 基準 1104 件（pass 1099・skip 5・fail 0） |
| 1 | 全 PC 共通の容量管理・終了時の整理 | **Mac で実装・実機稼働**／Windows は未導入 | `scripts/storage-guard.mjs`・`policies/storage/storage-policy.json`・`docs/storage-operations.md`。Mac の decision-layer の Claude Code に SessionStart・UserPromptSubmit（heartbeat）・SessionEnd の hook（local 設定）。独立監査 2 回（1 回目で削除の範囲の外れ 10 件・2 回目で 1 件を再現 → 作り直し・全部を回帰の試験に）。模擬の試験 29 件。残り：Windows 2 台への導入（台帳 `storage-guard-windows`）・会社 PC の実測（`office-pc-storage-baseline`）・Project Guard からの呼び出し（Vault の判断） |
| 2 | PC の交換・新規導入 | **道具と手順を実装・Mac を登録**／Windows は未登録 | `scripts/device-node.mjs`・`policies/storage/device-roles.json`・`docs/device-lifecycle.md`。Mac mini＝runtime-node（doctor FAIL 0・1 台だけの仕事 6 つが稼働）。4 台の模擬（自宅・会社・Mac・4 台目）と Mac の交換の模擬は試験で通過 |
| 3 | Claude Duet の受付 | **接続済み**（2026-12-04：connector「E-nexus MCP」・Claude のチャットと Duet の画面の往復は Human が確認、Mac の store で duet-commander の succeeded・監査の鎖・鍵の値なしを確認）。**1 回の質問で答える状態の写しを本番で有効にした**（2026-12-04 08:18Z・duet-commander の e-nexus／e-step・進捗なし。次の回から 5 分ごとに snapshot_pushed、Duet の鍵で get_task_status task_ref snapshot.e-nexus が 1 回で読める）、VPS の新しい道具 get_status_snapshot は未導入。Grok は並べて残す（段 3 は未実施）。詳細 `docs/claude-duet.md` §8 | 台帳 snapshot-enable・vps-intake-snapshot-deploy・snapshot-progress-projects・duet-instruction・task-done-notify・grok-intake-retire |
| 4 | Hermes・Claude Code の実行の統合 | **既存のまま維持と決定**（コードの変更なし） | §5。Hermes は `hermes.task`（毎回 Human の承認・有料）だけ、定型の見張りは host-health 等の決まった program、Claude Code を Duet から無人で起動する経路は作らない。executor-route の rules（Hermes を無人の推奨先にしない）は変えない |
| 5 | 3 台・クラウドの統合の検収 | **Mac だけ実機**・ほかは模擬 | Mac：doctor・storage-guard の start／admit／dry-run finish・hook の見本の入力。自宅・会社 PC・Google Drive・Dropbox の実機の検収は Windows 側（Vault の 12-01〜02 の記録：Drive 93,833 file 照合済み・Dropbox 副保管 308／308・DR の onlineOnly 本番適用＝再実装しない） |
| 6 | 正本・運用への統合 | **relay で提案**（Vault は Windows が反映） | relay の封に、Vault 正本への追記の案（作業ファイル保存・終了時整理 §5-2 に storage-guard、移行キット §8 に device-node、Task Hub 系に Duet・Grok 退役）を入れる |

## 3. 現状の分類（Phase 0）

| 区分 | 物 |
|---|---|
| 実装済み・稼働を確認（2026-12-04） | Task Hub の 5 分の cycle・VPS の受け口（Grok の source で稼働してきた）・host-health・watchdog・runtime のバックアップ・Hermes の常駐（launchd で確認）・devlog relay・Dropbox の読むだけの層（11-24 の検収）・storage-guard と device-node（今回・Mac） |
| 実装済み・止めた／休眠 | Grok Bot の経路（解約。VPS の source と鍵が残っている＝台帳 `duet-intake-connect` で外す）・Dropbox の書き込み（最初の書き込みの検収の前）・1Password の入口（設定 file が無い間は無効） |
| 過去に動いた・今は未検証 | Grok からの task.status の往復（11-16）＝後継の Duet では未検証 |
| 設計だけ | Duet の代わりの経路（`docs/claude-duet.md` §6）・Project Guard から storage-guard を呼ぶ案・T7 への独立バックアップ（Vault 台帳 §7） |
| 未実装 | 保存先の decision_type（作らないと判断＝`docs/storage-operations.md` §3）・Windows の node.json |
| Human 承認待ち | 台帳の duet-intake-connect・duet-intake-roundtrip・storage-guard-windows・office-pc-storage-baseline・t7-scope・grok-retire-windows-app（ほか既存の行） |

## 4. 次の順（依存の順）

1. （Human）段 1 は完了（2026-12-04）。次は `duet-intake-roundtrip`（段 2：`docs/claude-duet.md` §4 段 2 の画面の表のとおり connector を登録 → Claude のチャット → Duet の画面）→ 通ったら Claude Code が Mac の store で確かめて Phase 3 を「接続済み」に → 別の承認で `grok-intake-retire`（段 3）
2. （Windows の Claude Code）relay の提案を Vault へ。各 PC で `device-node init` → `doctor` → `storage-guard status` の結果を relay で返す（Phase 1・2・5 の Windows の分）
3. （Claude Code・Mac）Windows の結果で会社 PC の基準を決める（`storage-policy.json` の provisional を外す）
4. （Human）T7 の位置づけ（`t7-scope`）→ 決まったら T7 の手順（容量・file system・既存のデータ・運用中の job を読むだけで確かめてから）
5. Duet の運用の実測（依頼の種類・曖昧な振り分けの件数）が溜まったら、Jev を足すかを判断（Rules First・有料は許可の後）

## 5. 判断の記録（この統合で決めたこと）

- 保存先・容量の規則は Decision Layer の新しい decision_type にしない：区分が決まれば保存先は固定の表で決まり、曖昧なのは「何の物か」で、それは Human が見る。曖昧な物が実測で多ければ Gateway 経由で足す（Jev を直接呼ぶ経路は作らない）
- Duet の受付は新しい部品を作らず、既存の VPS 受け口の source を差し替える。認証は bot 鍵のまま（x-api-key は同じ鍵の別の header）
- 片づけは「その session が作り、事前に分類した物」だけ。途中で終わった session は消さずに印を付け、次の session か Human が recover（最後の heartbeat の後に変わった物は残す）
- 端末の device_id は乱数（ホスト名・ユーザー名を記録に出さない）。DR の machineId とは別で、読まない・書かない
- Mac の hook は decision-layer の local の設定だけ（user 範囲は Trading Lab の Claude Code にも届くので使わない）

## 6. 再実行してよい・いけない

| 再実行してよい（冪等） | 再実行しない |
|---|---|
| `storage-guard start`（同じ sid は再開）・`finish`（終わった物は前の報告を返す・失敗は続きから）・`device-node doctor`・`handover-plan`・`retire-plan`・試験・`task-hub-exposure`・`runtime-ops human` | `device-node init`（既にあれば拒否するが、別の file を指して 2 つ目の device_id を作らない）・config 案の適用（Human の言葉の後に 1 回）・VPS の connect（Human）・relay の send 済みの封の直し（追記の封を足す） |
