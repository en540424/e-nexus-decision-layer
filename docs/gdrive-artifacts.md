# Google Drive の成果物の受け渡し（2026-12-12）

Human の方針（2026-12-09）：業務情報は広く読み取り、原本を保護し、コピーを加工して成果物を返す。

Duet から「この資料を修正して PDF にして」と頼むと、次の順に進む。
1. Duet が原本を読む（`gdrive.read`・`dropbox.read`）。
2. Duet が修正した本文を作る。
3. Mac mini が、Google Drive の成果物の folder に新しい PDF を作る（`gdrive.artifact.save`）。
4. 返ってきたリンクを Duet が返す。Human が iPhone・PC でそのリンクを開く。

## 1. intents（Task Hub の分類）

| intent | class | すること |
|---|---|---|
| `gdrive.list`・`gdrive.search`・`gdrive.read` | auto | 読むだけ（`docs/gdrive-read.md`） |
| `gdrive.work.copy` | ai_check | 原本（Google Drive・Dropbox）を、成果物の folder の「作業コピー」へ写す。原本は読むだけ |
| `gdrive.artifact.save` | ai_check | 新しい成果物（v1）を作る。本文は `body` か `drafts` で渡す（`drafts` は `draft.write` の下書き。最大 10 個をつないで 1 つにする） |
| `gdrive.artifact.revise` | ai_check | 改訂版（v2・v3…）を同じ folder に作る。前の版は残す |
| `gdrive.artifact.link` | auto | 成果物のリンク・版・出典・共有の有無を返す |
| `gdrive.share`・`gdrive.permission.set`・`gdrive.publish` | human_required | 外部共有・権限の変更・原本への正式な反映。handler は作っていない |
| `gdrive.delete`・`gdrive.trash`・`gdrive.move`・`gdrive.update` | forbidden | 削除・ゴミ箱・移動・上書き |

- ai_check の 3 つは、危険の印（flags）がすべて false。そのため Gateway が自動の候補（candidate）にし、Human の承認待ちにならない。`draft.write` と同じ扱い。
- quick の回（約 60 秒ごと・2026-12-12 Human 指示）：`gdrive.list`・`gdrive.search`・`gdrive.read`・`gdrive.artifact.link`（読むだけ）。書く 3 つ（`gdrive.work.copy`・`gdrive.artifact.save`・`gdrive.artifact.revise`）は 5 分ごとの回のまま（`draft.write` と同じ）。
  - `gdrive.read` も quick に入れた：取り出しは quick に入っている `dropbox.read` と同じ（10 MiB まで・OCR は 5 page まで）で、timeout は 45 秒（quick の上限 60 秒の内）。quick の回の時間の予算（75 秒）に入らない 2 件目は始めず次の回へ。時間切れの再試行は 5 分の回だけ。
  - 5 分の回との重なりは、回どうしの lock（`cycle.lock`）・run の lock・実行の直前の状態の読み直し（queued のままの task だけ）で防ぐ。intent に依らない仕組みで、Drive でも同じ。
- 呼び方（2026-12-12・Claude Chat の MCP 経由の確認の後）：7 つすべてに台帳の `usage`（params の例つきの 1 行）がある。snapshot の capabilities に出て、params の形の誤りでは `result.hint` で返る。
- 成果物の指定：`gdrive.artifact.link`・`gdrive.artifact.revise` は `artifact_id` か `path` のどちらか 1 つ（両方・どちらも無い時は `params_artifact_id_or_path`）。`gdrive.search` は id を返さないので、Duet は返った path をそのまま渡せる。
  - path は自分のブランドの `/<BRAND>_AI成果物/…` の下だけ。外は名前を引かずに `gdrive_artifact_not_found`。
  - 名前から id へは `gdrive.read` と同じ解決（除外・機微・同じ名前が 2 つなら断る）。最後に id と同じ確かめ（この道具が作った物・自分のブランドの root の印）。Human が作った同じ名前の folder の物はここで落ちる。
- `gdrive.list` は path を省くと一番上（`{"path":"/"}` と同じ）。`gdrive.work.copy` の `from` は省くと `gdrive`。

形式（`format`）は次の 6 つ。
- `pdf`：編集用の Google ドキュメントを作り、それを PDF に書き出して保存する。編集用も残す。
- `docx`：同じく Google ドキュメントを経由して書き出す。
- `gdoc`：Google ドキュメントとして保存する。
- `md`・`txt`・`csv`：そのまま保存する。

本文の Markdown は、Google の取り込み（Markdown → Google ドキュメント）で整形される。

## 2. 守り（文ではなく、code と Google の権限で強制）

1. **資格情報を 2 つに分ける。**
   - 読み取り：`drive.readonly`。原本を読むだけ。
   - 保存：`drive.file`。Google の公式の説明では non-sensitive で、触れるのは「この app が作った物」と「ユーザーが picker で開いた物」だけ。
   - → 保存の資格情報では、Human が置いた原本を読むことも変えることもできない（Google 側の守り）。
   - token の scope が求めた 1 つだけでなければ、その token は使わない。
2. **作る場所は Mac 側で限る。** 作るのは成果物の folder の中だけ。
   - `<BUSINESS>_AI成果物/<年-月>`（例：`E-STEP_AI成果物/2026-12`）
   - `<BUSINESS>_AI成果物/作業コピー`
   - ブランドごとに別の folder（E-STEP と E-NEXUS は別ブランド・2026-12-12 Human 決定）。My Drive の直下に、この道具が作る。E-NEXUS の folder は、e-nexus で `artifacts` を有効にして最初に保存した時にできる。
   - root の folder の印は business ごと（appProperties の `enexus_area`＝`root:<business>`）。別のブランドの root を使い回さない。
   - 改訂とリンクで扱うのは、その business の folder の中にある、この道具が作った物だけ。それ以外は `gdrive_artifact_not_found`。
3. **道を作らない。** 保存の client にあるのは「作る（folder・file）」「見る」「書き出す」だけ。更新・削除・ゴミ箱・移動・共有・権限の関数は無い。公開リンクも共有も作らない。
   - 返すリンクは Drive の `webViewLink`。この道具は共有の設定を変えない。
   - **ただし Google 側は、drive.file の app が作った物への削除・更新・共有を止めない**（Fable 監査）。止めているのは Mac 側の code だけ。
   - Human が成果物の folder を共有すると、中に作る物が共有を継承する。そのため、作る前に root から葉までの folder のどれかが共有されていれば断る（`gdrive_artifact_area_shared`）。作った物の `shared` は、結果と記録に入れる。
   - **Human へ**：成果物の folder を共有しない・共有された folder へ移さない・名前を変えない。
4. **依頼元を限る。** 使えるのは owner_sources の依頼元（Duet・Claude Chat・Mac の端末）だけで、Grok などは Google に問い合わせる前に断る。成果物の保存は、business の `gdrive.businesses.<b>.artifacts: true` の時だけ。
5. **原本を守る。** 原本は読みの資格情報で読むだけ。作業コピー・成果物はどれも新しい file。上書きの道は無い。
   - 機微の原本の作業コピーは、既定では断る（`gdrive_copy_sensitive_not_allowed`）。写しは成果物の folder に入り、機微の印を失う（Dropbox から Google へ移ることにもなる）ため。Human が `gdrive.businesses.<b>.copy_sensitive: true` にした時だけ写す。
   - 本文に外の画像の参照（`![](https://…)`・`<img`・`src=`）があれば断る（`gdrive_artifact_remote_image`）。Google の取り込みが画像を取りに行けば、URL に中身を載せて外へ出せるため。HTML の下書きは受けない。ふつうのリンクは残る。
6. **記録を残す。**
   - Task Hub の store の `gdrive-artifacts.jsonl` に、次を残す（本文は残さない）：いつ・intent・task・依頼元・business・作った id と名前・版・形式・folder・出典・前の版。
   - Drive の file の説明欄にも、出典・依頼元・task・作成日時・「原本ではありません」を書く。
7. **同じ依頼は二重に作らない。** 同じ task をもう一度動かしても二重に作らない（appProperties の `enexus_task` で探す）。

## 3. Duet へファイル本体を返せるか（検証の結果）

- Task Hub の結果は 16 KiB の JSON（VPS の受け口の上限）。ファイル本体（PDF のバイナリ）は返せない。
- 返せるようにするには、VPS の受け口と MCP の道具を変える必要がある（VPS の本番の更新は Human）。今回は作っていない。
- そのため、優先順位の 3（Google Drive の成果物の folder に保存し、クリックできるリンクを返す）で実装した。

## 4. 本番で使うまでの手順（Human の操作が要る所）

1. **Google の認証（Human）**：`docs/gdrive-read.md` §3 の手順。クライアントは読み取り用と保存用の 2 つを勧める（同じだと許可の範囲が合わさって返る恐れがあり、取り消しも両方まとめてになる）。
   - データアクセスで `drive.readonly` と `drive.file` の 2 つに印を付ける。
   - `node scripts/gdrive-auth.mjs` を 1 回実行すると、ブラウザの許可が 2 回出る（読み取り → 保存）。
2. **Mac の config**（Claude Code が案を作り、Human の GO の後に入れる）。
   - `gdrive.businesses.<b>`：除外・機微・`owner_sources`・`artifacts: true`。
   - `sources.duet-commander.intents`・`business_intents` に `gdrive.*` を足す。
3. **VPS の受け口（Human が Mac の Terminal で）**：Duet の鍵に許す intent に `gdrive.*` を足す（`connect-from-mac.sh --intake --source duet-commander --intents …`）。その後、claude.ai の connector「E-nexus MCP」を再接続する。
4. Claude Chat から MCP で確かめる。Human は返ってきたリンクを iPhone・PC で開いて確かめる。

## 5. 未完成の所

- Excel・Word の原本を、表や書式を保ったまま直す加工は未実装。今は、Duet が中身を読んで直した本文を新しい文書（PDF・docx・Google ドキュメント）として作る。
- 画像の加工は未実装。作業コピーとして写すことはできる。
- ファイル本体を Duet へ直接返すこと（§3）。
- 1 回の依頼の大きさは 14,000 bytes まで（受け口の上限。schema の `maxLength` 20000 字より先にこちらで止まる。日本語でおよそ 4,600 字）。長い文書は `draft.write` で分けて書き、`drafts` でつなぐ（合計 512 KiB まで）。
- 片づけ：削除の道は作らないので、成果物（PDF は編集用と対）・作業コピー（1 件 16 MiB まで）・`gdrive-artifacts.jsonl` は増え続ける。整理は Human が Drive の画面で行い、容量は定期的に見る。

## 6. 試験

`tests/gdrive-artifacts-20261212.test.mjs`（模擬の Google は `tests/gdrive-mock.mjs`。drive.file の「この app が作った物だけ」を真似る）で、次を確かめる。
- PDF の保存と編集用の Google ドキュメント
- 改訂版と前の版が残ること
- 作業コピー（Google Drive・Dropbox）
- 下書きをつなぐこと
- リンク
- 同じ依頼を二重に作らないこと
- Grok・有効でない business・広い scope・削除と共有の intent を断ること
- 書く client の関数の一覧
- intents の分類
- 認証の役
- Mac 側の守り（folder の外・他の business）

守りを外すと試験が落ちることも確かめた（依頼元・business・scope・解決の途中の除外）。
