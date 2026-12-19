# OpenMontage から使う（2026-09-26・MA-29 × MA-30）

OpenMontage（`<OpenMontage cloneのパス>`、MA-29 技術PoC成功・2026-09-18 に条件付き採用として記録・商品化判断は未決）の **有料生成の直前**で、
Common Decision Gateway の `paid-generation-gate` を呼ぶ thin consumer adapter。`application_id: openmontage`・PERSONAL / DEV のみ。

```
OpenMontage workflow（agent が有料 tool＝video_generation / image_generation 等の API tool を選びそうになった時点）
  → enexus_openmontage_decision.py（request を組む・Gateway を呼ぶ・typed result を返す）
  → Common Decision Gateway（local CLI `gateway decide --stdin`・environment=dev）→ Rules → Decision Engine → Human
  → route=local / remotion        ：OpenMontage の無料経路（手元素材・Remotion）で作る候補
    route=en-generate-hub         ：/en-generate（MA-17：見積 → Human-only 承認 → run-approved）へ引き継ぐ候補
    route=human-review / 取得失敗 ：Human が判断
```

## 使い方：Launcher から起動する（2026-09-26〜・推奨）

Human が覚える操作は **Launcher を起動する** だけ。Decision wrapper を手で呼ぶ必要はない。

```text
初回だけ：  launch-openmontage.cmd init --openmontage-root <OpenMontage cloneのパス>   （macOS / Linux は launch-openmontage.sh）
以後：      launch-openmontage.cmd        （エクスプローラーからダブルクリックでもよい）
状態：      launch-openmontage.cmd status
やり直し：  launch-openmontage.cmd retry <project_id>
監視だけ：  launch-openmontage.cmd watch   （agent を別に起動している時・常駐用）
```

```
Human -> Launcher（enexus_openmontage_launcher.py）
  -> OpenMontage agent（既定 claude・cwd = clone・Windows は別 console・有料 provider の鍵を env から外す）
  -> workflow -> checkpoint_proposal.json（awaiting_human）※proposal の無い pipeline は checkpoint_scene_plan.json
  -> Launcher が検知（polling 0.25s）-> preflight -> adapter -> Gateway（dev）-> Rules / Decision Engine
  -> 報告 <state>/reports/<project>__<stage>.json / .txt -> agent は gate の承認を求める前に報告を読む（session 限りの追記指示）
  -> free-path：無料経路で進める候補 / paid-handoff：該当生成を OpenMontage 内で実行せず /en-generate（MA-17 Human-only 承認）へ
```

- **上流は変えない**：OpenMontage の code を import しない・clone に書かない（`AGENT_GUIDE.md`・`CLAUDE.local.md` も作らない）。agent への伝達は
  起動引数（`--append-system-prompt` / `--add-dir`）だけ。state・報告・log はすべて `data/openmontage-launcher/`（git 管理外）
- **同一性**：checkpoint の bytes ではなく Engine へ送る asset request の集合（`plan_identity`）。Human 承認で `awaiting_human -> completed` に
  書き直されても再判定しない。計画が変わったら再判定し、変わっていない candidate の判定は再利用する（`correlation_id`）
- **restart recovery**：state は E-NEXUS 側。落ちた時に処理中だった gate は次の起動で再開、停止中に書かれた gate も起動時の走査で拾う。
  同じ state dir で 2 つ起動しない（lock）。Windows では Launcher が落ちると agent も終わる（Job Object・監視なしの agent を残さない）
- **並列**：project が違えば並列、Gateway 呼び出しは全体で同時 2。同じ gate は二重に処理しない（処理中の更新は終わってから読み直す）
- **retry**：Engine に届いていない失敗（`GATEWAY_BUSY`・起動失敗）は即時 2 回まで。timeout・`ENGINE_ERROR`・不正応答は pending にして
  30s / 120s / 600s 後に再試行（課金の二重化を避ける・`docs/gateway.md` §9-3 の 10）。尽きたら human-review。その間も有料生成へは進まない
- **環境**：DEV のみ。`EDL_ENVIRONMENT` が staging / production なら起動しない
- **観測**：`data/openmontage-launcher/launcher-events.jsonl`（検知・判定・route・confidence・latency・retry・重複スキップ・agent の起動/終了）。
  OpenMontage の `.env` に有料 provider の鍵が書かれていれば起動時に警告する（Launcher は .env を変えない）
- **監視されない経路**：autostart（下の「常駐」節）を**登録していない時だけ**、Launcher を通さず clone で直接 agent を起動するとその間は監視されない（次に watcher / Launcher が起動した時の走査で拾う）。登録済みなら常駐 watcher が監視する

## 常駐：Windows ログオン時に watcher を自動起動する（2026-09-26〜・Launcher の起動を忘れても Decision が入る）

```text
launch-openmontage.cmd autostart install     # 登録して今すぐ起動（同じ内容で上書き＝何度実行してもよい・管理者不要）
launch-openmontage.cmd autostart status      # 登録状態・watcher の現在地（running / pid / 最後の検知・判定 / 保留 / 直近の要確認）
launch-openmontage.cmd autostart restart     # code を更新した時：常駐 watcher を止めて起動し直す
launch-openmontage.cmd autostart uninstall   # 登録を削除し、常駐 watcher も止める（解除はこれ 1 回）
```

- Task Scheduler の Task「E-NEXUS OpenMontage Watcher」（Current User・InteractiveToken・LeastPrivilege・Hidden）。action は
  `pythonw.exe enexus_openmontage_launcher.py watch --autostart --quiet --notify`（console を出さない・agent は起動しない）
- trigger：ログオン時（即時）＋登録時刻から 1 分ごとの繰り返し（watchdog）。`IgnoreNew` なので動いている間は何もせず、落ちた時だけ
  1 分以内に戻る（実測 50s）。LogonTrigger の繰り返しは次のログオンまで有効にならず、`RestartOnFailure` は kill で再起動しなかったため
- 72 時間の実行時間制限・電池で停止・idle 終了で停止の既定値は外している
- 二重起動しない：lock は OS の file lock（Windows `msvcrt`・POSIX `flock`）で、process が落ちれば OS が解放する（stale lock・pid 再利用が
  起きない）。常駐 watcher がいる時の `launch-openmontage.cmd` は **OpenMontage agent だけ**を起動し、監視は常駐側が行う。常駐がいない時は
  従来どおり Launcher 自身が監視し、Launcher が終われば次の繰り返しで常駐 watcher が引き継ぐ。`watch` を重ねて起動しても 0 で即終了する
- **Launcher を通さず clone で直接 OpenMontage / claude を起動しても**常駐 watcher が gate を検知して判定する。ただしその経路では agent の
  env から有料 provider の鍵を外せない（Launcher 経由だけの構造的な保護）。**2026-09-26 以降は鍵そのものが env に無い**：
  en-generate-hub の Paid Provider Secret Boundary（Vault MA-17 正本 §21・MA-30 正本 §18-13）で、有料 provider の鍵を Windows User
  環境変数から Windows 資格情報マネージャーへ移し、MA-17 承認済み実行だけが取得する（2026-09-26 に Human 移行とサインアウト後の最終確認まで完了＝有効）。Launcher の鍵除去は
  defense-in-depth として残す。確認は en-generate-hub `scripts/secret-boundary-probe.ps1`。以下の通知は引き続き有効：
  - 判定が Human の注意を要する時（有料候補・human-review・再試行中・取得失敗・Decision 無しで後段開始）に **Windows の通知**を出す
    （PowerShell の WinRT toast・追加依存なし。無料経路は通知しない）
  - OpenMontage の `events.jsonl` を追い、**OpenMontage 内で有料 tool が実行された（`cost_usd > 0`）／有料候補の tool が開始された**ことを
    検知して通知する（事後検知で、止めることはできない）
- sleep / resume：tick の間隔が 10 秒を超えたら全体を再走査する。停止中（ログオフ・再起動・watcher 停止）に書かれた gate は起動時の走査で拾い、
  処理済みは再判定しない
- 常駐負荷（実測・project 1 件）：CPU 1 コアの 0.5%（全体 0.025%）・working set 27MB・disk 書き込みは heartbeat だけ（1 分 4 回・3KB）・読み込み 0
- macOS（Mac mini 移行用）：同じ `autostart install` が LaunchAgent（RunAtLoad・KeepAlive・ThrottleInterval 60）を書く。**実機未検証**。2026-09-29 補強：plist に node・python の場所を含む `PATH`（launchd の最小 PATH では Gateway CLI の node が見つからず判定が human に倒れていた）と stdout／stderr の出力先（`<state_dir>/autostart/launchd.*.log`）を入れ、install 後と `autostart status` は `launchctl print` で読み込み・state・pid・last exit code を確かめる（fake runner の test あり）。Secret は plist に入れない（Mac mini 上の Jev 鍵の置き場は Human が決める＝未設定なら rules→human）。headless（capture）で起動した agent は POSIX では新しい session にし、停止は process group ごと

## 置き場所の理由

- consumer adapter は本来 consumer 側に置くが、OpenMontage の clone は上流 `calesthio/OpenMontage`（AGPL-3.0）そのもので
  push 先が無く、E-NEXUS 固有のコードを上流へ混ぜない（Vault の管理台帳では class B・配布なし・上流の agent 契約を上書きしない扱い）。
  そのため Gateway repo の `integrations/`（claude-code / cursor / hermes と同列）に置く
- **OpenMontage のコードを import しない**（process 境界の外で動く独立 adapter。AGPL の範囲を E-NEXUS 側へ広げない。
  入力は caller が渡す構造情報だけ）。OpenMontage の tracked files（`AGENT_GUIDE.md` 等）も編集しない
- stdlib のみ（Python 3.10+）。Gateway 呼び出しには `node` が要る

## preflight wrapper を手で使う（再実行・調査用）

OpenMontage では有料 tool の実行は assets 段階で起き、assets は proposal 段階（pipeline manifest で `human_approval_default: true`）の
Human gate の後にしか進めない。proposal 段階は `<OPENMONTAGE_PROJECTS_DIR>/<project_id>/checkpoint_proposal.json` を
`awaiting_human` で書き、`proposal_packet.production_plan.stages[].tools[]` に使う tool・provider・見積が入る。
**この checkpoint が `awaiting_human` の間に** preflight を実行する（どの有料 tool もまだ実行されていない）。

```
OpenMontage workflow（proposal 段階 → checkpoint_proposal.json・awaiting_human）
  → enexus_openmontage_preflight.py（checkpoint を JSON で読むだけ・生成系 tool ごとに adapter を呼ぶ・上限 6 回）
  → enexus_openmontage_decision.py → Common Decision Gateway（dev）→ Rules → Decision Engine → Human
  → overall: free-path / paid-handoff / human-review / no-decision-point
```

```bash
python <e-nexus-decision-layerのパス>/integrations/openmontage/enexus_openmontage_preflight.py --project-dir <OpenMontageのprojects>/<project_id> --text
python .../enexus_openmontage_preflight.py --checkpoint <checkpoint_proposal.json> --out <report.json>   # JSON 報告を保存
```

- `paid-handoff`：`handoff_to_en_generate` の tool を OpenMontage 内で実行せず、/en-generate（MA-17）で見積→Human-only 承認へ
- `human-review`：判定不能・呼び出し上限超過・proposal より後（sample / assets / compose）の checkpoint が既にある（手遅れの可能性）
- 報告は OpenMontage の proposal gate の承認ではない。checkpoint・`decision_log.json`・`project.json`・`human_approved` には書かない
  （`--out` にこれらの名前は指定できない）
- Decision Point とみなす tool は生成系だけ（`video_selector`・`image_selector`・`tts_selector`・`music_gen`・`subtitle_gen`・3D・avatar 等）。
  合成・編集・解析（`video_compose`・`audio_mixer`・`color_grade`・`transcriber` 等）は呼ばない。route は Gateway が決める
- Engine へ送る `purpose` は tool の `role`（adapter が 200 字・パス伏せ・PII/key 風なら送らない）。**role に人物名・顧客名を書かない**
- 通常は Launcher が自動で呼ぶ（上流の `AGENT_GUIDE.md` 等への追記は不要になった）。手で呼ぶのは再実行・調査の時だけ
- proposal を持たない pipeline（talking-head / hybrid 等 13 中 9）は `checkpoint_scene_plan.json` の `required_assets[]`（`source: generate`）を
  capability ごとにまとめて判定する（`--project-dir` は proposal が無ければ scene_plan を選ぶ）

## adapter を直接使う

```bash
python <e-nexus-decision-layerのパス>/integrations/openmontage/enexus_openmontage_decision.py --text < asset-request.json
```

asset request（OpenMontage workflow が組む構造情報。`tool.estimate_cost()` / `dry_run()` の値を使ってよい）：

```json
{
  "capability": "video_generation",
  "purpose": "製品紹介の導入カット（5秒・動きのある実写風）",
  "style": "photoreal",
  "duration_sec": 5,
  "has_reference_media": false,
  "has_local_assets": false,
  "estimated_cost_usd": 0.35,
  "language": "ja",
  "tool": "kling_video", "provider": "fal", "pipeline_stage": "assets"
}
```

- Decision Engine へ送るのは `input`（asset_kind・purpose・style・duration・参照/手元素材の有無・見積 micros・language）だけ。
  `tool` / `provider` / `model` / `pipeline_stage` は `context`（Engine へ送られない）
- `purpose` は 200 字で切り、ローカルパスを伏せ、メール・電話番号・key 風の文字列があれば 1 文字も送らない。
  **人物名・顧客名・prompt 全文は caller が入れない**（adapter は人物名を検出できない）
- 出力の `route` / `next_step` / `tier` / `human_check` / `confidence` / `external_engine_reached` / `request_id` / `environment` を読む。
  `proceed_automatically` は常に `false`、`openmontage_builtin_paid_tools` は常に `forbidden`

## 演出の推薦を受ける：editorial-choice（2026-12-18・MA-29 Gate 10）

`enexus_openmontage_editorial.py` は、OpenMontage が手元で絞った最大3つの演出候補（`id` は手元の ID、`kind` は固定の種類）とショットの条件を受け、
候補を `option_a`〜`option_c` の slot に置いて `editorial-choice` を呼ぶ。Gateway へ送るのは、ショットの条件（求める役割と雰囲気・背景の明るさなど）と、候補の種類・状態・合う背景・使う条件・役割・雰囲気・色・動きの強さだけで、どれも固定の値。自由文・手元 ID・素材名・ファイル名・パスは送らない（2026-12-19 に欄を追加）。背景の明るさが分からないショットは Human へ上がる。「条件付き」なのに条件が無い候補や、知らない条件の名前は、呼ぶ前に止める。
戻った slot を同じ候補集合の手元 ID へ戻し（`candidate_id`）、集合の指紋 `candidate_set_sha256` を添える（受け手は照合しない。推薦を当てはめる側が、当てはめる候補集合の指紋と比べる）。`candidates` が無い・リストでないときは止める（候補が無いなら `[]` を明示する）。渡していない slot・`review`・確信が低い判定・取得できない判定は `action: human-review`。
どの結果も編集・公開・ネットワーク・支出の許可ではない（`grants: none`）。

```text
python enexus_openmontage_editorial.py < shot.json   # shot = {shot_role, viewer_effect, wanted_role, wanted_mood, background_brightness, source_quality, readability, rights, candidate_credit_state, candidates:[{id, kind, state, background, conditions, roles, moods, colours, motion}]}
```

## 守ること

- **どの結果（tier=auto・route=en-generate-hub を含む）も承認ではない。** 有料生成は /en-generate の MA-17 Human-only 承認だけが許可する
- OpenMontage 内蔵の有料 tool（fal / kling / runway / veo 等の API tool）を直接実行しない（MA-29 Human判断 2026-09-17）
- local CLI transport は `dev` のみ。一般販売・外部ユーザー向けの経路にしない（`docs/gateway.md` §12）

## テスト

```bash
cd integrations/openmontage   # repo ルートから
python -m unittest discover -s . -p "test_*.py"
```

Launcher の test（`test_enexus_openmontage_launcher.py`）は fake decide と consumer-kit の fake Gateway だけを使い、実 Decision Engine・本物の
usage.jsonl には触れない（module の終了時に本物の usage.jsonl の行数が変わっていないことを検査する）。

preflight の test（`test_enexus_openmontage_preflight.py`）は `fixtures/` の合成 checkpoint（E-NEXUS 作成・OpenMontage の
schema やコードは同梱しない）を使い、OpenMontage の clone が無くても通る。

transport は `consumer-kit/conformance/transport-cases.json`（Node reference と同じ cases）を fake Gateway 相手に全件通す。
実 Decision Engine は呼ばない（実 Gateway 往復はネットワーク無し・usage は tmp）。
