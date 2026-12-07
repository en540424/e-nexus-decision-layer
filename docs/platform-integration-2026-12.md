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
- 判断：**採用を推奨・優先度は低**（今の経路で困っていない）。反映は Human の Terminal（`connect-from-mac.sh --ssh … --intake`）。影響：VPS の受け口の再起動 1 回（数秒・その間の submit は Duet 側で失敗＝再送）。戻し方：`vps-apply.sh` が前の版と state を `/var/lib/e-nexus-maint/<時刻>/` へ写し、再起動の後に待ち受けなければ自動で前の版へ戻す。手で戻す時は同じ場所から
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
1. Human「grok-intake を外す」→ Terminal で `connect-from-mac.sh --ssh <VPS> --remove-source grok-commander`（vps-apply が前の版を保存・失敗なら自動で戻す）→ 表示される 1 行で Keychain の Grok の鍵を削除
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


## 9. Duet 司令塔の実働統合（2026-12-07・Human 発注）

詳細：Vault の読み取りは `docs/vault-read.md`、Duet の検収と Human の操作は `docs/claude-duet.md` §9。

### 9-1. 機能ごとの段（1 実装・設定／2 呼べる／3 正しい結果／4 Duet から使える／5 結果が Duet に返る／6 権限外・エラーで安全に拒否）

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

### 9-2. 2026-12-07 に分かった事実・直した物

- Mac の Vault の clone：作業の木は origin より 37 commit 遅れ（12-04 相当）・手元の変更なし（印の無い小さな file 1 つだけ）。fetch で origin は 12-07 09:19 JST まで取得。**作業の木の ff は作業ログ Hook が merge を拒む＝Human の Terminal 1 行**（台帳 `vault-working-tree-ff`）。Vault の読み取りは origin/master の object を読むので、ff を待たずに最新を返す
- relay：12-04 に Windows が 54 封を取り込み（Vault 7af657f6）、`status --fetch` で 84 封すべて ingested・outbox 0 ＝台帳 `relay-ingest-backlog` を閉じた
- GitHub の warn（en-generate-hub の遅れ）：今は origin と一致・写しの github も ok ＝台帳 `github-warn-ff-sync` を閉じた
- Duet が「全部が提案だけ」と思い込む原因（VPS の説明文）：VPS の文を直した（反映は Human）＋ Mac の写しに capabilities を足した（反映済み）
- 試験：`npm test` 1,184 件（pass 1,179・skip 5・fail 0）

### 9-3. Grok の残り（Human の決定待ち・変えていない）

VPS の `grok-commander` の source と鍵・Mac の Keychain の Grok の鍵・Mac の config の `grok-commander`・Windows の app。手順は §7-5 の Grok の撤去の順（`connect-from-mac.sh --remove-source grok-commander`）。Mac の config 案 `config.DUET-ONLY.PROPOSAL.json` は今日の config（vault・host_metrics）の前の物＝**適用の直前に今の config から作り直す**（12-04 の教訓）。

### 9-4. 第 2 便（2026-12-07「Duet 司令塔・統合運用方針」）で足した物

| 機能 | 段 |
|---|---|
| `dropbox.read`（Dropbox の Excel・Word・文字の file の中身・auto・参照元つき・PDF は扱わない） | 実装・試験・Mac の本番の config（duet-commander の e-step）に適用。実の Dropbox で human-cli の検収（§9-5）。Duet は VPS の範囲の更新待ち |
| 削除の forbidden（intent の名前の削除の語） | 実装・試験・本番で稼働（`mail.delete`・`calendar.event.delete` も forbidden） |
| Vault の読み取りの独立監査の 14 点 | 全部を直して回帰の試験に（`docs/vault-read.md` §2） |
| Mac のファイル（Dropbox の外）の横断検索・`file.*` | **未実装**：どのフォルダを読ませるかの Human の決定が先（業務の原本は Dropbox の API で読む今の形が安全）。Spotlight の索引の利用は Trading Lab の host の負荷と範囲の決定の後 |
| PDF の中身の取り出し | **未実装**（依存ゼロでは日本語の PDF の文字を正しく取れない。LibreOffice 等の install は既存の台帳の行と同じ Human の判断） |
| Google Drive・取り込みの周期・Hermes の Duet からの通し | Human の判断待ち（台帳 `gdrive-mac-route`・`task-hub-poll-interval`・`hermes-duet-roundtrip`） |
