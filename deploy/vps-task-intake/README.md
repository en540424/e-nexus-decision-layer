# Task Hub の VPS 受け口（MCP で依頼を預かる）

2026-11-09 作成（MA-24）。Grok Bot のようにクラウドで動く agent は、公式 API がなく、URL で指定した MCP サーバーだけを呼べる。Mac は inbound の口を持たない。
そこで VPS に「預かるだけ」の受け口を置き、Mac が outbound で取りに行く。**VPS への導入・Cloudflare の公開経路・Bot への登録は全部 Human**（AI は SSH しない・route を足さない）。新しい契約・課金なし。

```
Grok Bot ──MCP(HTTPS・Bearer)──▶ Cloudflare Tunnel ──▶ 127.0.0.1:8796 intake ──封をして queue──┐
                                                                                              │ Mac が outbound で GET /pull（HMAC）
Grok Bot ◀─get_task_status─ 板（結果）◀── POST /status（Mac が署名）◀── Mac（検証・承認・処理）◀─┘
```

| 項目 | 内容 |
|---|---|
| 公開される口 | `POST /mcp` だけ（Bearer 必須）。`/pull`・`/ack`・`/status` は channel の鍵の HMAC が合う時だけ。他は全部 404 |
| MCP の tool | `submit_task`（依頼は提案）・`get_task_status`（自分の依頼だけ）・`list_capabilities` |
| VPS が持つもの | 封をした依頼（最大 7 日）・結果の板（14 日）・最後に受け付けた Mac の時刻。bot 鍵は sha256 だけ |
| 上限 | 1 bot あたり submit 60 件／時・tool 呼び出し 600 回／時・queue 100 件／bot・500 件／全体 |
| 既存への影響 | 新しい user・unit だけ。memory 256 MB・CPU 20%・同時接続 64。既存の service・firewall は変えない |

## 脅威モデル

- **Bot 鍵は Bearer の秘密**。漏れるとその bot として依頼を置ける・その bot の結果を読める。VPS には sha256 しか置かない（`intake.mjs --add-source` が鍵を画面に 1 回だけ出す）。bot ごとに別の鍵にして、疑ったらその source を外す
- **Grok Bot の中身は信用しない**。params・summary は VPS が解釈も実行もしない。封の `source` は「どの鍵で認証できたか」から VPS が決める（引数で名乗っても無視）。Mac は封の署名と policy を通し、破壊的な操作は自動実行せず Human の承認を求める
- **channel の鍵**（VPS と Mac だけが持つ 32 byte 以上）が封・結果・Mac の要求の署名に使われる。VPS が破られるとこの鍵も読まれる（その場合は依頼の偽造ができる）ので、Mac は封の署名の後も policy と承認を最後の関門にする
- **VPS は何も実行しない**。Mac へ入ってくる口はない。VPS が止まると依頼も結果も届かないだけ
- 記録は journal にコードだけ（鍵・Bearer・本文・params・summary・送信元 IP は残さない）
- 限界：Grok Bot が Authorization header を付けられるかは未確認（下の「Bot 側の確認」）。Cloudflare の WAF で `POST /mcp` と Mac からの 3 つの path だけに絞るのを推奨

## 導入（Human）

1. clone から VPS へ写す（`wire.mjs` を一緒に）：
   ```
   COPYFILE_DISABLE=1 tar czf - deploy/vps-task-intake scripts/lib/task-hub/wire.mjs | ssh <VPS> 'mkdir -p task-intake-src && tar xzf - -C task-intake-src'
   ssh -t <VPS> sudo bash task-intake-src/deploy/vps-task-intake/install.sh
   ```
   最後に **channel の鍵**が画面に 1 回だけ出る。port は既定 8796（`TASK_INTAKE_PORT` で変えられる。8795 は heartbeat）。既存の service の PID を前後で比べ、変われば NG と言う
2. bot 鍵を作る（bot ごとに 1 回）：
   ```
   ssh -t <VPS> sudo bash task-intake-src/deploy/vps-task-intake/install.sh add-source bot-front 'report.*,note.add'
   ```
   `bot-front` は bot の id（小文字・数字・`-`）。最後の引数は許可する intent（省略＝全部。Mac 側の policy が最終の関門）。鍵は画面に 1 回だけ出る。service は再起動される（保存済みの依頼は残る）
3. Cloudflare の Zero Trust → Networks → Tunnels → 既存の Tunnel → Public Hostname を**足す**（既存の行は変えない。**新しい公開 route なので Human のみ**）。Service は `http://127.0.0.1:8796`。既存の hostname とは別の名前にする。Security → WAF のカスタムルールで、`POST /mcp`・`GET /pull`・`POST /ack`・`POST /status` 以外を止める（無料の枠の範囲）
4. **Grok Bot への登録（Human）**：各 Bot の MCP 設定に、URL `https://<足した hostname>/mcp` と、手順 2 の鍵を `Authorization: Bearer <鍵>`（または Bot の UI の「API key／Bearer」欄）として入れる。Bot ごとに別の鍵。鍵を会話や repo に貼らない
5. **Mac 側を有効にする（Human）**：`bash deploy/macos/keychain-edl.sh set task-intake-vps-intake`・`… set task-intake-url` で次の 2 つの item を入れる（値は手順 1 の鍵と手順 3 の URL。マスクされた入力）。無ければ Mac 側は何もしない（休眠）
   - `E-NEXUS/edl/task-intake-vps-intake` ＝ channel の鍵（64 hex）
   - `E-NEXUS/edl/task-intake-url` ＝ `https://<足した hostname>`（path なし）

   動かす道具は `scripts/task-intake-sync.mjs`（`pull --inbox <dir>`・`push --outbox <dir> --sent <dir>`）。定期実行の登録は Task Hub の導入手順（別 doc）で Human が行う

## 確認

- `systemctl status e-nexus-task-intake`（loopback の待受・`MemoryMax`）
- 認証なしの確認：`curl -i -X POST https://<hostname>/mcp` が 401（`WWW-Authenticate: Bearer`）、`curl -i https://<hostname>/` が 404
- Bot から：`list_capabilities` → `submit_task`（`idempotency_key` は 8 文字以上）→ Mac で `task-intake-sync.mjs pull` → 結果を `push` → Bot の `get_task_status` で `succeeded` 等が見える
- 別の bot の鍵で同じ `task_ref` を引いて `unknown` になること（source ごとに分かれる）
- `journalctl -u e-nexus-task-intake`：`queue_expired`・`state_unwritable`・`state_entries_dropped` などコードだけ

## 更新の失敗と戻し（2026-12-07）

`vps-apply.sh`（Mac の `connect-from-mac.sh` から）が受け口を触る回（`--intake`・`--source`・`--remove-source`）は、`intake-guard.sh` で次を行う：

| 段 | 中身 |
|---|---|
| 変える前の退避 | `/var/lib/e-nexus-maint/<時刻>/intake/`（0700）へ `cp -p`：本体 `intake.mjs`・`wire.mjs`・許可の設定 `task-intake-sources.json`（鍵の sha256 と intents・businesses。鍵の値は無い）・unit。`manifest` に在った／無かったを記録。受け口がまだ無い（初めての install）時は退避しない |
| 始める前に止める | 4 つの file のどれかが symlink（戻す時に link を消してしまう）・別の保守が動いている（`flock`）。どちらも何も変えずに NG |
| 確かめ | unit が active・数秒後も同じ PID・再起動したはずなら更新の前と違う PID（古い process に対して通らない）・鍵なしの `POST /mcp` が 401・`GET /` が 404（待ち受けるまで最大 20 回） |
| 自動の戻し | install・set-scope・add-source・remove-source・鍵の file の持ち主の設定の失敗、最後の確かめの失敗、Ctrl-C（INT）・TERM → unit を止める → 退避した file を戻す（前に無かった file は消す）→ daemon-reload → start → もう一度確かめる。画面に「前の版は動いています」・「一部の file を戻せませんでした（版が混ざっています）」・「戻しましたが動いていません」のどれか。どれも `RESULT` は出ず exit 1 |
| 戻しの途中 | 中断できない（Ctrl-C・TERM・切断の信号は無視・子の cp・systemctl にも継ぐ）。出力は画面と `/var/lib/e-nexus-maint/<時刻>/apply.log` の両方 |
| 外す（remove-source）の失敗 | 戻した許可の設定からも、その bot は外したまま（失敗した外しで漏れた鍵を生き返らせない）。外す処理そのものが失敗した時は、受け口を**止めたまま**にして知らせる（閉じる側に倒す） |
| 足す（add-source）の失敗 | 許可の設定を戻せた時だけ、作った鍵の受け渡しの file を消す（戻せなかった時は残して知らせる） |
| 接続が切れた（HUP） | 止まらずに続ける（途中で止まると戻しも出来ない）。続きの出力は `/var/lib/e-nexus-maint/<時刻>/apply.log`。Mac の画面には結果が出ないので、もう一度 ssh して log を見る |
| 何も変えない回 | 登録されていない bot の remove だけ等は、確かめも戻しもしない（前からの不調を「新しい版の失敗」と言わない） |
| 戻さない物 | 預かった依頼・結果の板・既読の nonce（`/var/lib/e-nexus-task-intake`＝更新の間に来た依頼を消さない）・channel の鍵の env（install.sh は在れば変えない）・Mac の Keychain・Mac の監査の記録・heartbeat・他の service |

注意：`--remove-source` は再起動の時にその bot の未取得の依頼と板を捨てる。戻しても捨てた依頼は戻らない（漏れた鍵の依頼を渡さないための設計のまま）。退避のフォルダ（`/var/lib/e-nexus-maint/<時刻>/`）は自動では消さない（中は本体・許可の設定〔鍵の hash〕・unit だけ・数十 KB）。

手で前の版へ戻す時（自動の戻しの後も動かない・前の版に戻したい）：Mac で `git worktree add /tmp/edl-prev <前の commit>` → `cd /tmp/edl-prev && bash deploy/vps-task-intake/connect-from-mac.sh --ssh <VPS> --intake --source <id> --intents <前の intents> --businesses <前の businesses>`（その版の受け口が入り、鍵は作り直さない）→ 終わったら `git worktree remove /tmp/edl-prev`。VPS の上なら退避のフォルダから `cp -p` で 4 つを戻して `systemctl daemon-reload && systemctl restart e-nexus-task-intake`

## 戻し方（全部を外す）

```
sudo systemctl disable --now e-nexus-task-intake
sudo rm -f /etc/systemd/system/e-nexus-task-intake.service /etc/e-nexus/task-intake.env /etc/e-nexus/task-intake-sources.json && sudo systemctl daemon-reload
sudo rm -rf /opt/e-nexus-task-intake /var/lib/e-nexus-task-intake && sudo userdel edl-task-intake
```

- Cloudflare の Public Hostname を消す（これで公開の入口が消える）
- Grok Bot の MCP 設定から該当の URL・鍵を外す
- Mac の Keychain：`keychain-edl.sh delete task-intake-vps-intake`・`task-intake-url`（無ければ Mac は何もしない）
- 1 つの bot だけ止める：`install.sh remove-source <id>`（鍵の失効＝以後 401。その bot の取りに来ていない依頼と板の状態も再起動の時に捨てる＝漏れた鍵で積まれた依頼を Mac へ渡さない）。鍵を替える時は remove → add

## 承認の署名の鍵と一時停止（2026-12-23・docs/repair.md §3）

- 鍵を作る：`vps-apply.sh --intake --approval-key …`（`apply-from-laptop.sh`・`connect-from-mac.sh` も `--approval-key` を受ける）。**Mac の Task Hub が `esig` を受ける版になってから**。公開鍵は `APPROVAL_PUBLIC_KEY <base64（SPKI）>` の行
- 署名を止める：`/etc/e-nexus/task-intake.env` に `TASK_INTAKE_ESIG=off` を足して `systemctl restart e-nexus-task-intake`（Mac を前の版へ戻す時）
- 承認を止める：`touch /etc/e-nexus/task-intake.approvals-paused`（`approve_task` は `approvals_paused`・再起動は要らない）。戻す：その file を消す
- 外す時は `/etc/systemd/system/e-nexus-task-intake.service.d/`・`/etc/e-nexus/task-intake-approval.key`・`.pub` も消す
- 鍵を作り直す：`.key`・`.pub` を消して `--approval-key` をもう一度（Mac の公開鍵も入れ直す）

## 費用

VPS の既存の契約の範囲（追加なし）。AI の呼び出しなし。メモリ上限 256 MB・保存は数 MB。

## Bot 側の確認（公式の docs で分かったこと・2026-11-10）

docs.x.ai/grok-bot（computer-and-apps・approvals-security-and-privacy・security）を読んだ結果：

| 項目 | 公式の docs | この受け口 |
|---|---|---|
| 認証 | Remote HTTPS の MCP は「Server URL と、任意の **HTTP headers**、OAuth の Client ID」 | `Authorization: Bearer <鍵>` を HTTP headers に入れる想定。**その形がそのまま通るかは記載なし＝導入の時に検収で確かめる**。OAuth は持たない |
| 通信の方式 | 記載なし（Streamable HTTP か SSE か） | POST（JSON 応答）だけ。GET /mcp（SSE）は 405（WAF でも GET /mcp は通して 405 を返させる）。SSE 必須なら繋がらない＝導入の時に確かめる |
| 承認 | Auto Review が行動の前に確かめる・「Ask first」の規則に合う行動は必ず承認カード。private network の MCP は追加の時に承認 | 公開の hostname なので private network の扱いではない。Bot の Ask first に submit_task を足すのを推奨 |
| 送信元 | 共有の固定の egress IP・範囲は公開されず account team から。remote MCP へは Bot の基盤側の server から繋ぐ | IP の allowlist は使えない。Bearer・path・method・rate で絞る（`docs/vps-maintenance.md`） |

- 付けられない場合は、Bot が付けられる形（独自 header 名など）に合わせる見直しが要る（URL に鍵を含める形は log に残りやすいので推奨しない）
- initialize の protocolVersion は `2025-11-25`・`2025-06-18`・`2025-03-26`・`2024-11-05` を受ける
- 結果の `result` はそのまま Bot に返る。Mac が書く内容に秘密を入れない

## 限界

- 取りに来る Mac が止まっている間、依頼は 7 日で捨てる（置き直せる）。結果の板は最後の push から 14 日
- rate の数えはメモリ上（service を再起動すると数え直し）
- Bot 鍵は sources ファイルの変更後に再起動して反映する（`install.sh add-source`／`remove-source` が行う）
