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
4. relay：`node ~/e-nexus-runtime/e-nexus-devlog-relay/kit/devlog-relay-sender.mjs status --fetch`（rejected・held が無いか）。**sent の封が Vault に入ったかは relay_id で Vault の origin/master を grep して確かめる**（§7-1：status の sent は「取り込み待ち」で、取り込み済みとは限らない）
5. T7：`node scripts/t7-backup.mjs inspect`（読むだけ・`docs/storage-operations.md` §7）。2026-12-04 夜に骨組みを作成済み＝ok・present・足りない 0 が正
6. §8 の表と Human 待ちを読んで続きから。**自動の再開は無い**（§8-3）：Human が `cd ~/e-nexus-runtime/e-nexus-decision-layer && claude --resume`（同じ会話）か、新しい session に上の引用を貼る

## 1. 2026-12-04 の Human 決定（発注）

- Grok Bot は解約済み・今後使わない。業務の受付・司令塔の中心は Claude Duet。Mac mini は 24 時間の Runtime Node
- Jev は既存の Decision Layer・Gateway・Knowledge Layer 経由だけ（Rules First・有料の Jev は許可と費用の条件が確かめられた時だけ）
- 保存先：Google Drive＝AI 素材・完成品・終了案件の主／Dropbox＝業務資料と AI 素材の独立した副保管／T7＝承認の後の追加バックアップ候補／GitHub＝コード／Vault＝仕様・判断・ログ／PC＝作業中だけ
- 3 台（自宅ノート・会社 PC・Mac mini）を固定しない。役割と実機を分け、交換・増設に同じ共通ルール

## 2. Phase の状態（2026-12-04 時点）

| Phase | 内容 | 状態 | 根拠・残り |
|---|---|---|---|
| 0 | 現状の監査 | **完了** | §3 の分類。Vault origin と一致（未取り込み 0）。decision-layer の test 基準 1104 件（pass 1099・skip 5・fail 0） |
| 1 | 全 PC 共通の容量管理・終了時の整理 | **Mac で実装・実機稼働**／会社 PC は実機で導入（手作業の start／finish・§9）・自宅ノートは未導入 | `scripts/storage-guard.mjs`・`policies/storage/storage-policy.json`・`docs/storage-operations.md`。Mac の decision-layer の Claude Code に SessionStart・UserPromptSubmit（heartbeat）・SessionEnd の hook（local 設定）。独立監査 2 回（1 回目で削除の範囲の外れ 10 件・2 回目で 1 件を再現 → 作り直し・全部を回帰の試験に）。模擬の試験 29 件。残り：Windows 2 台への導入（台帳 `storage-guard-windows`）・会社 PC の実測（`office-pc-storage-baseline`）・Project Guard からの呼び出し（Vault の判断） |
| 2 | PC の交換・新規導入 | **道具と手順を実装・Mac と会社 PC を登録**（§9）／自宅ノートは未登録 | `scripts/device-node.mjs`・`policies/storage/device-roles.json`・`docs/device-lifecycle.md`。Mac mini＝runtime-node（doctor FAIL 0・1 台だけの仕事 6 つが稼働）。4 台の模擬（自宅・会社・Mac・4 台目）と Mac の交換の模擬は試験で通過 |
| 3 | Claude Duet の受付 | **接続済み**（2026-12-04：connector「E-nexus MCP」・Claude のチャットと Duet の画面の往復は Human が確認、Mac の store で duet-commander の succeeded・監査の鎖・鍵の値なしを確認）。**1 回の質問で答える状態の写しを本番で有効にした**（2026-12-04 08:18Z・duet-commander の e-nexus／e-step・進捗なし。次の回から 5 分ごとに snapshot_pushed、Duet の鍵で get_task_status task_ref snapshot.e-nexus が 1 回で読める）、VPS の新しい道具 get_status_snapshot は未導入。Grok は並べて残す（段 3 は未実施）。詳細 `docs/claude-duet.md` §8 | 台帳 snapshot-enable・vps-intake-snapshot-deploy・snapshot-progress-projects・duet-instruction・task-done-notify・grok-intake-retire |
| 4 | Hermes・Claude Code の実行の統合 | **既存のまま維持と決定**（コードの変更なし） | §5。Hermes は `hermes.task`（毎回 Human の承認・有料）だけ、定型の見張りは host-health 等の決まった program、Claude Code を Duet から無人で起動する経路は作らない。executor-route の rules（Hermes を無人の推奨先にしない）は変えない |
| 5 | 3 台・クラウドの統合の検収 | **Mac と会社 PC が実機**（§9）・自宅ノートは模擬 | Mac：doctor・storage-guard の start／admit／dry-run finish・hook の見本の入力。自宅・会社 PC・Google Drive・Dropbox の実機の検収は Windows 側（Vault の 12-01〜02 の記録：Drive 93,833 file 照合済み・Dropbox 副保管 308／308・DR の onlineOnly 本番適用＝再実装しない） |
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

## 7. 残タスクの総点検（2026-12-04 夕〜夜・Human の発注「残タスク総点検・実装・検証・正式運用仕上げ」）

### 7-1. 照合で分かった事実（実機・読むだけ）

| 項目 | 事実 | 扱い |
|---|---|---|
| 試験の基準 | `npm test` 1,156 件（pass 1,151・skip 5・fail 0）＋今回の T7 の 12 件 | 基準を更新 |
| 端末 | `device-node doctor` FAIL 0（runtime-node・1 台だけの仕事 6 つ稼働・空き 301.9 GiB） | 変更なし |
| 状態の写し（試験 A・実機） | claude.ai の connector（Duet と同じ鍵）で `get_task_status` `snapshot.e-nexus` を 1 回：built_at 08:57:30Z・監視の要約 08:50Z（7 分前）・github だけ warn | 稼働を確認 |
| 依頼の往復（試験 B・実機） | 同じ connector で `status.query`（`cc-20261204-audit-status-01`）accepted → 同じ key の再送は `duplicate: true`（二重受付なし）→ business `personal` は `business_not_allowed`（VPS で拒否） | 結果は §7-4 |
| VPS の版 | connector の道具は `submit_task`・`get_task_status`・`list_capabilities` の 3 つ＝**旧い版のまま**（`get_status_snapshot` は未導入）。旧い版でも `snapshot.*` の key の submit は Mac が `reserved_key` で拒み板に書かないので、写しは上書きされない | 下の 7-3 |
| GitHub の warn | `github:en-generate-hub = differs_from_mac`：Mac の clone が GitHub より 7 commit 遅れ（2026-11-25 の承認の束縛の修正）・7 日以上。Mac の手元の変更 0・先行 0・CI の失敗 0 | Claude Code の ff は作業ログ Hook（relay mode）が merge／pull を拒む＝**Human が Terminal で 1 行**（台帳 `github-warn-ff-sync`） |
| **relay の未取り込み（訂正）** | Phase 0 の「未取り込み 0」は誤り。**2026-11-13〜12-04 の 52 封（新規 14・追記 38）が sent のまま Vault に無い**（relay_id で Vault の origin/master を照合：取り込み済みの封は id が見つかる＝方法は正しい）。outbox の push 待ち 0・rejected／held 0・重複 0（どれも未取り込みのため） | **Windows の Claude Code が Project Guard の relay 取り込みで 52 封を取り込む**（台帳 `relay-ingest-backlog`） |
| T7 | Mac に接続済み（exFAT・931.5 GiB・空き 920.7 GiB）。旧 PC の退避データは `Magician Launcher.app` の中（約 10.2 GiB・6,722 file・個人情報を含む） | `docs/storage-operations.md` §7。骨組みの道具を実装（承認待ち） |

### 7-2. 残タスクの分類

| 区分 | 物 |
|---|---|
| 完了済み（再実装しない） | Duet の接続・往復・x-api-key・権限の分離と Hermes の承認の試験（Human 確認）・状態の写しの本番（Mac）・storage-guard／device-node（Mac）・Task Hub・Hermes の常駐と承認境界（Phase 4 は既存のまま維持と決定済み）・Grok の撤去の手順（`docs/claude-duet.md` §4 段 3・config 案 `config.DUET-ONLY.PROPOSAL.json`） |
| 今回 Mac で実施 | 総点検・試験 A／B（実機）・GitHub の warn の原因の特定・relay の 52 封の照合・T7 の実機調査と骨組みの道具（`scripts/t7-backup.mjs`・試験 12 件・独立監査 2 回〔1 回目：symlink で領域の外へ書ける 2 件・名前の変更や直下の新しい物を見逃す・NFD・空の manifest 等 9 件 → 作り直し・全部を回帰の試験に。2 回目：前の再現は全部直った・低 3 件〈失敗の時の比べ・md5 の無い行・残る競合の注記〉を直した〕）・VPS の新しい版の採否の判断（7-3） |
| Windows 実機が必要 | relay の 52 封の取り込み・`device-node init`／`doctor`／`storage-guard status`（2 台）・会社 PC の容量の実測・Project Guard からの storage-guard の呼び出し（Vault の判断）・Grok Bot の app の削除・T7 へ写す場合の (a) 案（`t7_backup.py`） |
| Human 承認が必要 | T7 の骨組みの作成（確認コード）・T7 へ写す PC と方式・T7 の Spotlight・退避データの別の写し・VPS の新しい版（`vps-intake-snapshot-deploy`）・Grok の段 3・進捗を写しに出す project（`snapshot-progress-projects`）・完了の知らせ（`task-done-notify`）・en-generate-hub の ff（Terminal 1 行） |
| 方針未確定 | 開発進捗を Duet で答える範囲（Vault の件名が VPS と Anthropic へ渡る）・T7 の他 PC からの共有（Tailscale＋SMB 案）・Jev の追加（Duet の運用の実測が溜まってから） |
| 今回の対象外 | LRP-01・Trading Lab・各アプリの機能開発・ドコモメール・Nod・1Password・見積 PDF（台帳の既存の行のまま） |

### 7-3. VPS の `get_status_snapshot`（新しい版）の採否

- 既に `get_task_status task_ref snapshot.e-nexus` で 1 回で読め、Duet は自然文 1 回で答えた（Human 確認）＝**データの経路は増えない**。新しい版の実益は ① 鮮度を VPS の時計で付ける（Duet の時刻の計算に頼らない）② Mac が止まった時に missing／very_stale と「submit_task で聞く」案内を返す（古い写しを今の状態と言わせない）③ 道具の名前で Duet が見つけやすい、の 3 つ。重複ではなく旧い経路の強化（新しい版でも `get_task_status` の `snapshot.*` は同じ扱いで残る）
- 判断：**採用を推奨・優先度は低**（今の経路で困っていない）。反映は Human の Terminal（`connect-from-mac.sh --ssh … --intake`）。影響：VPS の受け口の再起動 1 回（数秒・その間の submit は Duet 側で失敗＝再送）。戻し方：**（2026-12-07 訂正）この時点の `vps-apply.sh` が退避・自動で戻すのは heartbeat だけで、受け口（intake）は退避なしで上書きしていた**。2026-12-07 に受け口も退避（本体・許可の設定・unit を `/var/lib/e-nexus-maint/<時刻>/intake/`）と、失敗した時の自動の戻しを足した（`deploy/vps-task-intake/intake-guard.sh`・`deploy/vps-task-intake/README.md`「更新の失敗と戻し」）。預かった依頼・結果・鍵は戻さない（変えない）
- 開発進捗：経路（`config.snapshot.progress`）は実装済み・既定は無効。**外部への転送（VPS・Duet）は有効にしていない**。Claude Code の session の実時間の状態は取れない（Remote Control は Human が直接見る用）。案は §8-5 の 3 のまま（台帳 `snapshot-progress-projects`）

### 7-4. 試験 B の結果

- **合格（実機）**：09:02Z の回で取り込み → `succeeded`（Mac の task `t-20261204090736-71b37556`・source `duet-commander`・承認なし〈auto〉）→ connector の `get_task_status` で結果（監視の要約・Task Hub・Hermes の件数）を読めた。Mac の `task-hub verify-audit` OK 171 行。依頼の中身・結果に鍵の値なし
- 試験 C（Hermes の承認境界）は 2026-12-04 に Human が Duet から確かめ済み（`awaiting_approval`）＝有料の `hermes.task` を今回は出していない。境界の模擬は `tests/claude-duet-chain-20261204.test.mjs`（全体の試験で pass）

### 7-5. 端末ごとの残りの手順（Windows は実機の未試験＝模擬の試験だけ）

| 端末 | 誰が | 手順 | 目的 |
|---|---|---|---|
| 自宅ノート（dev-primary） | Windows の Claude Code | ① relay の 52 封の取り込み（台帳 `relay-ingest-backlog`）② decision-layer を `git pull` → `node scripts/device-node.mjs init --role dev-primary --protected-root C:\AI-Media-Assets --protected-root <Dropbox の folder> --gdrive stream --dropbox online-only` → `doctor` → `node scripts/storage-guard.mjs status` → 結果を relay で返す（`docs/device-lifecycle.md` §2）③ Project Guard の session-start から storage-guard を呼ぶかを Vault で決める ④（任意・Human の判断）T7 を差し替えて `t7_backup.py`（`t7-copy-method`） | 容量管理・端末の登録・記録の同期 |
| 自宅ノート | Human | Grok Bot の app（1.3.0）の削除（`grok-retire-windows-app`・段 3 の後でよい） | Grok の撤去 |
| 会社 PC（dev-standby） | Windows の Claude Code | `device-node init --role dev-standby …` → `doctor` → `storage-guard status`（**空き容量の実測**）→ relay で返す（台帳 `office-pc-storage-baseline`）→ Mac の Claude Code が `storage-policy.json` の provisional を外す | 会社 PC の基準 |
| Mac mini（runtime-node） | Human（Terminal） | `bash ~/e-nexus-runtime/tools/ff-sync-2026-11-11.sh`（GitHub の warn）・T7 の承認（確認コード）・VPS の新しい版（任意）・Grok の段 3（`docs/claude-duet.md` §4 段 3） | warn の解消・T7・Duet の仕上げ |

Grok の撤去の順（`docs/claude-duet.md` §4 段 3 と §7 の C 区分。Duet の検収 A・B は今回も実機で合格＝前提は満たした）：
1. Human「grok-intake を外す」→ Terminal で `connect-from-mac.sh --ssh <VPS> --remove-source grok-commander`（2026-12-07 から：vps-apply が受け口の本体・許可の設定・unit を退避し、失敗なら自動で前の版へ戻す。この記録を書いた 12-04 の版では受け口は退避されていなかった）→ 表示される 1 行で Keychain の Grok の鍵を削除
2. Claude Code が Mac の config を `config.DUET-ONLY.PROPOSAL.json` へ（前の config を残す・次の回 ok・Grok の鍵で 401）
3. `docs/grok-bot.md` の頭に「退役」・台帳の grok-* を閉じる・Windows の app は Human
戻し方：段 1 と同じコマンドで `--source grok-commander` を足し直す（鍵は新しく作られる）・Mac の config を前の file へ。Duet・共通の受け口（`intake.mjs`・Task Hub・Cloudflare）はどの段でも変えない

## 8. 連続実行（2026-12-04 夜・Human 外出中の発注「残タスク連続実行・T7 骨組み作成承認」）

### 8-1. 結果

| # | 仕事 | 状態 | 根拠 |
|---|---|---|---|
| 1 | T7 の骨組み | **実機で完了** | 18:33 JST・確認コード `7b2450c1230d`（直前の plan で一致）。フォルダ 20＋`_records/area.json`。apply の NG は macOS の AppleDouble（`._AI-Media-Backup`）の誤報＝旧データだけの指紋で確認コードを計算し直して一致（1 file も不変）。道具を直し回帰の試験（`docs/storage-operations.md` §7-3 の 4） |
| 2 | 開発進捗の参照 | **道具を実装・実データで dry-run**／有効化は Human | `task-intake-sync snapshot --dry-run yes [--progress-file <abs>]`（送らない・Keychain／本番の config／Vault の fetch に触らない）。件名の二重の守り `SUBJECT_DENY`（NFKC と幅の無い文字の除去の後に Trading Lab・LRP・カナの語・口座・IPv4／IPv6・MAC・mail・鍵の形・Secret の語・`.local`／`.lan`／`.ts.net`）＝当たれば件名を出さず `withheld` の件数。案 `mac-runtime-state/proposals/snapshot-progress-2026-12-04.json` で旅レートカメラ 5・祭礼運営 5・withheld 0。人の名前は正規表現で捕まえられない＝件名の頭で絞る project の選び方で守る |
| 3 | Windows のキット | **模擬で仕上げ**／実機は未試験 | 監査で 7 点 → 直した：lock を壊せない時の無限の回り（修正前の code で試験が時間切れになることを確かめた）・置き換えの rename の win32 のやり直し・G:\ の数え・手順書（`--gdrive-root "G:\"`・PowerShell の書き方・AppData の下に scratch を置かない・hook の settings の見本）。残る未試験：junction・FAT・G:\ での statfs／ino・ACL（各 PC の doctor の結果で見る） |
| 4 | GitHub の warn | 原因は確定・**Human の 1 行** | en-generate-hub の Mac の clone が 7 commit 遅れ・手元の変更 0。warn は設計どおり（7 日以上の差）。Claude Code の ff は Hook が拒む＝コードは変えない |
| 5 | relay の未取り込み | **取り込みの順の一覧を用意** | 18:40 再照合（Vault origin e094be47）：53 封（新規 15・追記 38）。追記はどれも親の後ろ・親の欠け 0＝relay_id の順にそのまま取り込める。一覧 `mac-runtime-state/relay-ingest-manifest-2026-12-04.txt`（今日の封の本文にも） |
| 6 | 統合の検証（実機・読むだけ） | 稼働 | doctor 正常終了・検収 H2〜H8 PASS・`task-hub verify-audit` OK 171 行・要確認は GitHub の 1 件だけ。Duet の写しは 5 分ごと（§7）。Jev の有料の呼び出し・hermes.task は出していない（承認の境界は変えていない） |
| 7 | Grok の撤去の準備 | **案を作り直した** | 前の `config.DUET-ONLY.PROPOSAL.json` は写しの有効化の前の物＝当てると Duet の写しが止まった。今の config から grok-commander だけを外した案に（検証 OK・Duet と写しは今と同じ・前の案は `.superseded-20261204`・本番の config は不変） |
| 8 | 回帰・監査 | 完了 | `npm test` 1,176 件（pass 1,171・skip 5・fail 0）・独立監査 1 回（8-2） |

### 8-2. 独立監査（1 回・別の model の読み手）

指摘 5 件 → 全部直して回帰の試験に：H1 `--dry-run` だけ（`--progress-file` なし）だと本番の config の `fetch_minutes` で Vault を fetch しえた → dry-run は常に fetch しない／M2 件名の守りの漏れ（全角・幅の無い文字・カナ・IPv6・`.lan`／`.ts.net`・`sk-ant-…`）→ 塞いだ／L3 誤って落とす件名（`secret-scan`・`証券コード` 等）は安全側として受け入れ（件数で分かる）／L4 T7 の `._<area>` を無条件に外していた → 普通の file・64 KiB 以下の時だけ／L5 lock の別の経路も期限を守る。T7 の領域の外へ書けない・dry-run が鍵を読まない・循環の import が無いことは監査で確認済み。

### 8-3. 自動の再開

既存の仕組み（`claude --bg`・dev-session・reboot-check・Task Hub・Hermes・storage-guard の hook・LaunchAgent）に、Claude Code の作業を無人で再開する物は無い。作ることも規則が禁じる（`docs/dev-session.md`「再起動の後の自動の再開は…作らない」・`docs/claude-duet.md`「Duet から Claude Code を自動で起動する経路は作らない」）。**再開は Human の 1 行**：`claude --resume`（同じ会話）・`claude agents` → `claude attach <id>`（`--bg` の失敗）・新しい session に §0 の引用。再起動の後は `node scripts/reboot-check.mjs`。利用の上限・context の上限の特別な扱いは無い（再開の地点はこの §8 と台帳）。


## 9. 会社 PC（Windows 11・dev-standby）の実機導入（2026-12-04 夜・Windows の Claude Code）

公開 repo なので、端末の名前・ユーザー名・device_id は書かない（device_id は会社 PC の `~/.enexus/node.json` だけ）。Vault 側の記録は Vault の開発ログ（2026-12-04 の会社 PC の導入のログ）。

### 9-1. 結果

| # | 仕事 | 状態 | 根拠 |
|---|---|---|---|
| 1 | relay の未取り込み（台帳 `relay-ingest-backlog`） | **取り込み済み** | 会社 PC＝Vault 正本 PC（relay の README・`.vault-authority.json`・これまでの ack の push 元）。54 封（新規 15・追記 39＝§8-1 の 53 封＋18:46 の追記 1 封）を Vault へ（commit `7af657f6`・origin/master）→ ack を push。`devlog status --fetch`：未取り込み 0・取り込み済み 84。追記への追記（`relay:<追記の id>`）12 封は受信側が new しか解決せず held だった＝送り手の手順書（「`relay:<前の relay_id>`」）と食い違う受信側の不具合。Vault の受信側を直し（追記の鎖をたどる・試験つき）取り込んだ。**送り手（Mac）の変更は不要** |
| 2 | 端末の登録（`device-node init`） | **登録済み**（dev-standby） | Google Drive は無い（`--gdrive none`・G: も client も無い）、Dropbox は online-only（folder の属性が unpinned）。守る場所：Dropbox・`C:\AI-Media-Assets`（無い）・OneDrive・Trading Lab の 2 repo。`doctor`：FAIL 0・WARN 0。2 回目の `init` は exit 1 で node.json は不変。DR の machineId・role（standby）は不変 |
| 3 | 会社 PC の容量（台帳 `office-pc-storage-baseline`） | **実測** | C: 475.5 GiB・使用 144.4 GiB・空き 331.1 GiB（32%）。ほかの固定 disk は無い。基準（warn 50・block 35）を大きく上回る＝**仮の基準のままで困らない。provisional を外すのは Mac の Claude Code**（§4 の 3） |
| 4 | storage-guard の実機 | **稼働**（手作業の start／finish。hook は未導入） | 試験の session で：admit 10 GiB → ok・300 GiB → block（exit 1）／scratch の中の junction は link だけを消し、外の sentinel は無傷／ハードリンクの先の file も無傷／開いたままの file（FileShare None）は EPERM で `finishing` に残り、閉じた後の 2 回目の finish で片づく／trash の残り 0 |
| 5 | Windows で見つけて直した物 | **修正・回帰の試験** | (a) 新しい端末は最初の `start` の前に scratch・state が無く `status` の空きが「?」→ scratch_root のいちばん近い既存の親で測る（同じ volume） (b) PowerShell のパイプは stdin の頭に BOM を付け、hook が JSON を読めず黙って何もしない → BOM を外す（Claude Code の hook は BOM を付けないので本番の害は無いが、手で試すと動いていないように見える） (c) SessionEnd で空のまま終わった session の `finish` が「空き undefined」「git：repo なし」→ 表示 (d) CLI の試験が Windows の一時 folder（AppData の下＝policy の触らない場所）で doctor の FAIL → 試験だけ別の場所 (e) Windows では skip だった lock の試験の実機版（中の file を開いて rename を EPERM にする）。独立監査 2 回（Vault の開発ログ）で relay の受信側の修正の穴（却下の封筒を経由して範囲の外へ書ける）を見つけて直した |
| 6 | 試験 | storage 系 33 件：pass 28・fail 0・skip 5（symlink・chmod の 5 件は Windows で作れない） | 全体の試験（最終のコード・1,178 件）を Windows で回すと pass 1,003・fail 138・skip 37。**fail は全部 Mac の runtime の道具の 31 file**（backup・Dropbox・Task Hub・Hermes・VPS の受け口・T7・host-health 等。symlink の EPERM・既存の file への rename の EPERM・POSIX の path の前提）＝Windows では動かさない物。Dropbox の 4 file は Windows で止まったまま終わらない（手で止めた）。共通の道具（storage-guard・device-node・Gateway の中心）の fail は 0 |
| 7 | hook | **見本のまま・入れていない** | `.claude/settings*` の変更は Vault の規則で Human。Project Guard から呼ぶ案（Vault の開発ログの P3）も Human の判断。それまでは手作業の `start`／`finish` |

### 9-2. 未試験のまま（会社 PC では確かめられない）

- symlink（Developer Mode・管理者でない既定の OS ユーザーでは作れない＝作れない物は scratch にも置かれない）
- FAT／exFAT の volume（会社 PC には無い。D: は CD）・Google Drive の stream（G: が無い）
- Project Guard の SessionStart からの呼び出し（未採用）

### 9-3. Mac へ返すこと

- `storage-policy.json` の dev-standby の provisional を外すかの判断（実測：空き 331.1 GiB）
- 全体の `npm test` を Windows で回す時の範囲（Mac の runtime の 31 file を platform で skip するか、Windows 用の test の script を分けるか）。Dropbox の 4 file が Windows で終わらない原因
- relay の送り手の変更は不要（受信側で直した）
