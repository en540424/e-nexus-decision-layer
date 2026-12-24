# 決まった直しを、Duet のカードで Mac mini に実行させる（設計・2026-12-23）

Human 決定（2026-12-23）：「中央基盤に情報を集めても、不具合を外から直せないなら意味がない」。直す道具と鍵を Mac mini に集め、えんさんが Duet のカードを押した時だけ Mac mini が直す。読むだけの調べはカードなし。何でもできる VPS の鍵は今までどおり Human だけ。契約・お金・削除は Human の手に残す。

この文書は公開の repo に置く。接続先（IP・ホスト名・鍵の場所）は書かない。

実装前の独立検品（2026-12-23・Fable）：判定は「直してから作る」。高 3・中 7・低 9 の指摘を下の本文に反映した（§11 に対応の一覧）。

## 1. 全体の形

```
Duet ── submit fix.check ───────────────▶ Mac の Task Hub ─▶ 実行役（別ユーザー）─▶ VPS（決まった読み取り）／n8n 中継（読むだけ）
Duet ── submit fix.prepare ─────────────▶ Mac の Task Hub ─▶ 実行役：plan を作って自分の所に保存
                                           └▶ Task Hub が承認待ちの fix.run を自分で作る（中身は実行役が書いた文）
Duet ◀─ get_task_status（カードの全文）
えんさん ─ 承認 ─▶ Duet approve_task ─▶ VPS の受け口：カードの全文を Ed25519 で署名した「承認の封」
                                        ─▶ Mac の Task Hub（今までの検査）─▶ 実行役（署名・全文・期限・1 回だけを自分で検査）─▶ 実行
```

## 2. 誰を信じて、誰を信じないか

| 物 | 扱い |
|---|---|
| `enexus` ユーザーで動く物（Claude Code・Task Hub・Hermes への受け渡し） | **信じない**。Task Hub の task の file・channel の HMAC 鍵・config を書き換えられる前提 |
| 実行役 `enexus-fixer`（別の macOS ユーザー・標準・隠し・ログイン不可） | 鍵を持つ。動く code は root 所有で、Human が sudo で入れた時だけ変わる |
| VPS の受け口（`edl-task-intake`） | 承認の署名の鍵を持つただ 1 つの場所。Bot の鍵で認証できた `approve_task` だけに署名する |
| claude.ai の「常に確認」と、Claude Code の側の deny（approve_task・reject_task） | Human が押したことの元。外さない。deny は root 所有の managed settings にも入れる（§8） |

実行役の返事も `enexus`（とその先の Duet・LLM）に渡る物として扱う：今の workflow の中身・ひな形の文は返さない（§7）。

承認の確かめを実行役が自分で行うので、`enexus` の AI が Task Hub の記録を書き換えても、押していない直しは動かない。

## 3. 承認の署名（VPS → 実行役）

- VPS の受け口に Ed25519 の秘密鍵を 1 本置く（root 0600 の file → systemd の `LoadCredential` で受け口の service だけに渡す。env・log・板に出さない）。公開鍵だけを Mac の root 所有の場所へ置く。
- `approve()` が作る承認の封に `esig` を足す。

```
esig = base64( Ed25519( "edl-approval-ed25519-v1\n" + channel + "\n" + source + "\n" + received_at + "\n" + nonce + "\n" + sha256hex(body) ) )
body = {"v":1,"task_ref","decision","confirm_code","card"}   （card はカードの全文）
```

- 今までの HMAC の `sig` は変えない。`openRecord` は `esig` を**あってもなくても**受ける（形：base64 88 字）。`esig` は承認の封だけ。通常の依頼の封にあれば `unknown_field`。順番は Mac が先（受けられるように）、VPS が後。
- Mac の Task Hub は、承認が通った時に封の原文（`channel, source, received_at, nonce, body, esig`）を `task.approval.proof` に残す。使うのは実行役だけ。
- VPS 側でも、`fix.run` のカードを他の依頼に紛れ込ませない：カードの 1 行目は必ず `【直し】` で始まり（本番を変える物は `【直し】本番を変える`、試験は `【直し】試験（何も変えない）`）、受け口の `approve()` は「1 行目が `【直し】` で始まる」と「task_ref が `^fix-[0-9a-f]{40}$`」が**両方そろうか、両方違うか**の時だけ署名する。Duet への使い方の文には「`fix-` のカードは最初の数行をそのまま読み上げる。まとめない」と書く。
- `esig` を出すかは VPS の設定 1 つで止められる（Mac を前の版へ戻した時に、今ある承認まで止めないため）。
- `esig` の無い承認で `fix.run` を実行しようとすると、実行役が `approval_not_signed` で断る（fail-closed）。`fix.run` 以外の intent の承認の扱いは変えない。

## 4. 実行役（Mac）

### 置き場
| 場所 | 持ち主・権限 | 中身 |
|---|---|---|
| `/usr/local/libexec/e-nexus-fixer/` | root:wheel 0755（file 0644／入口 0755） | 入口 `fix-op`・`app/`（固定した code の写し：fix-op.mjs・approval-card.mjs・approval.mjs・envelope.mjs・台帳・電話 AI kit の plan エンジン）・`MANIFEST.sha256` |
| `/usr/local/libexec/e-nexus-fixer/etc/` | root:wheel 0755 / 0644 | `approval-public.pem`・`policy.json`（受けてよい source・channel・business）・`vps.json`・`known_hosts`・`phone.json`（中継の URL・変えてよい 3 つの workflow の名前）。**秘密は無い** |
| `/var/e-nexus-fixer/`（実行役の home） | enexus-fixer 0700 | `secrets/`（0600：SSH の鍵・中継の鍵・Access の id と secret。**n8n の API キーは Mac に置かない**＝VPS の中継だけが持つ）・`plans/`・`used/`・`snapshots/`・`log/` |

`secrets/` を keychain の file にしない理由：無人で開くには開けるための言葉を同じ home に置くしかなく、守りは home の 0700 と同じになる（FileVault は Off）。守りは「別ユーザー＋0700」で、AI のユーザーからは読めない。

### 入口
sudoers は 1 行だけ：`enexus ALL=(enexus-fixer) NOPASSWD: /usr/local/libexec/e-nexus-fixer/fix-op ""`（引数なし）。入口は env を全部捨てて `/usr/local/bin/node`（root 所有）で `app/fix-op.mjs` を動かす。`cd /` してから動く。依頼は stdin の JSON（全体で 2 MiB まで・10 秒以内に読み終える・`plan` の phone 以外は 64 KiB まで）、返事は stdout の JSON 1 つ。変える物と plan は 1 つの lock で 1 つずつ。`plans/` は 24 時間と 30 個まで（古い物から捨てる＝鍵でも控えでもない、作り直せる物だけ）。

`run` の本体は切り離した子 process で動かし（親が止まっても続く）、親は 45 秒待って終わらなければ `running` を返す。結果は `last` で読む。

| op | 承認 | すること |
|---|---|---|
| `version` | なし | 入っている版（MANIFEST の hash）・使える道（vps・phone）の有無 |
| `check` | なし | VPS：`status`／`logs`／`failures`／`guard`。電話 AI：`probe`・`drift` |
| `plan` | なし | `action` の plan を作り、`plans/<id>.json` に保存して `{ params }`（承認待ちの task に入れる中身）を返す |
| `run` | **要る** | §5 の検査に全部通った時だけ、保存した plan を 1 回だけ実行 |
| `last` | なし | 最後の実行の結果（VPS の仕事の終わりも見に行く） |

`action` は決まった物だけ：`selftest`（何も変えない。承認の道の確かめ）・`n8n.restart`・`n8n.recreate`・`phone.deploy`・`phone.rollback`。

### plan
```
plan = { v:1, action, made_at, target（VPS の指紋、または電話 AI の、書き込む中身そのもの）, say:[人が読む行], nonce }
id   = "fx-" + sha256(canonical(plan)) の先頭 40 桁
params = { action, plan: id, say }      ← 承認待ちの fix.run の params。カードに全文が出る
```
`say` は実行役だけが作る。ひな形から来た文（新しい部品の名前など）は引用しない＝AI が「変更なし」という名前の部品を作ってカードをだます道を塞ぐ。NFKC で変わらない文字だけ・1 行 200 字・全体 2500 字まで。入りきらない時は plan を作らない（`plan_too_large`）。

承認待ちの `fix.run` の task_ref は `fix-<plan の 40 桁>`。

## 5. 実行の前の検査（実行役が自分で行う。順番どおり・1 つでも外れたら断る）

1. `task`（source・business・intent・params）と `proof` の形。余計な項目は断る。intent は `fix.run` だけ。`proof.source` と `task.source` が同じ・source／channel／business が root 所有の `policy.json` にある・署名された `body.task_ref` が `fix-<plan の 40 桁>`
2. `esig` を root 所有の公開鍵で検査
3. 封の時刻：未来 5 分まで・承認から **2 時間**以内（台帳の `approval_ttl_minutes: 120`。カードの「期限」の行にも同じ数が出る）
4. `body` の `decision` が `approve`
5. root 所有の台帳と同じ関数で、task から content_digest・確認コード・**カードの全文を作り直し、署名された全文と一字違わず同じ**
6. `plans/<id>.json` があり、中身から作り直した id・`action`・`say` が params と同じ。作ってから 24 時間以内
7. 対象が plan を作った時と同じ（VPS は指紋・電話 AI は今の workflow の版）。違えば `state_changed`。直そうとした不具合がもう直っていれば `already_ok`（どちらも承認を使わずに断る）
8. まだ使っていない：`used/<封の nonce>` と `used/<plan の id>` を `O_EXCL` で作る（fsync の後で実行へ。実行に失敗しても戻さない＝同じ承認で 2 回動かない）。VPS の側も 7 をもう一度見る

断った時は理由の code だけを返す。やり直しは、もう一度 `fix.prepare` → 新しいカード。

## 6. VPS の「決まった直しだけ」の鍵

- 専用のユーザー `e-nexus-fix`（password なし・sudo は 1 行だけ・login shell は `/bin/sh`＝sshd が forced command をそれで動かすため。自由な shell を塞ぐのは `restrict` と `gate`）。home も `authorized_keys` も root 所有で本人は書けない。 `restrict,command="/usr/local/libexec/e-nexus-fix/gate" ssh-ed25519 …`。鍵は Mac の実行役の home で作り、公開鍵だけを VPS へ。
- `gate` は `SSH_ORIGINAL_COMMAND` を**完全一致の一覧**と比べ、当たった物だけ `sudo -n /usr/local/libexec/e-nexus-fix/fix <verb> …` にする。shell に渡さない。引数は `plan` の action（2 つ）と `run` の action＋指紋＋id（hex）と `job` の id（hex）だけ。

| verb | すること | 変えるか |
|---|---|---|
| `status` | 箱の状態・口・箱の中と VPS からの応答・外へ出られるか・再起動の対策・メモリ・disk | いいえ |
| `logs` | n8n の起動の後のログの最後（伏せ字・60 行まで） | いいえ |
| `failures` | 直近 24 時間に失敗した実行の、工程と理由（伏せ字。電話番号・文字起こし・要約・録音は出さない） | いいえ |
| `plan <action>` | 今の状態の指紋と、人が読む数行 | いいえ |
| `run <action> <指紋> <id>` | 指紋が今と同じ時だけ、n8n の起動し直し／同じ版・同じ設定・同じデータで箱の作り直し | **はい** |
| `job <id>` | その仕事の結果 | いいえ |

- 指紋に入れるのは「何を直すか」だけ：compose.yaml の hash・image の id・container の名前・データの場所。起動の時刻・再起動の回数・応答は入れない（n8n が落ち続けている時に指紋が変わり続けて、必要な時に直せなくなるため）。それらはカードの `say` に出す。
- `fix` は引数を自分でももう一度調べる（sudo の 1 行は引数を縛らないため）。
- `run` は systemd の一時の unit で動かす（SSH が切れても途中で止まらない）。40 秒待って終われば結果を、終わらなければ `running` を返す。続きは `last` で読む。
- 前後で既存の service の PID を比べる。直す前に compose.yaml・container の設定・データを控える。控えはこの道具が作った専用の folder の中だけを新しい 5 個まで残し、Human の控えには触らない。空きがデータの 2 倍より少なければ何もせず断る。同時に 1 つだけ（既存の保守と同じ lock）。1 時間に 4 回・1 日に 10 回まで。
- 直しの途中で止まった仕事（VPS の再起動・強制終了）は、起動の時の `e-nexus-fix-recover.service` と、次の `status`・`plan`・`run`・`job` が見つけて、**この道具が止めた n8n だけ**を起こす。だから「調べるだけ」の `status` も、この場合だけは n8n を起動する。Human が手で n8n を止めておきたい時は、直しの仕事が残っていないことを `last` で見てからにする（残っていれば起こされる）。
- VPS の側では承認の署名をもう一度は見ない。理由：署名の鍵も VPS にあり、この鍵でできることは「n8n を起動し直す」までに限ってある。鍵が盗まれた時の最悪は、起動し直しの回数の上限まで。

## 7. 電話 AI の道（案 A：n8n 中継）

### 中継（VPS）
- loopback だけで待つ小さな service `e-nexus-n8n-relay`（専用ユーザー・systemd で締める・MemoryMax）。外からは既存の Cloudflare Tunnel に足した専用のホスト名 → Access（サービストークンだけ）＋WAF → 中継 → n8n。
- 中継の鍵 `x-relay-key` が必ず要る（VPS には hash だけ）。Access の設定を間違えても、鍵が無ければ通らない。
- **n8n の API キーは中継が持つ**（`LoadCredential`）。Mac に置くと、漏れた時に実行の記録・削除まで n8n の全部が使えてしまうため。Mac にあるのは「中継の決めた道だけを通れる鍵」。
- 通すのは決めた物だけ：`GET /api/v1/workflows`・`/workflows/{id}`・`/credentials`・`/data-tables`・`/data-tables/{id}/columns`、`PUT /workflows/{id}`、`POST /workflows/{id}/activate|deactivate`、`GET /rest/settings`（**版だけに削って返す**）。書き込みは決めた 3 つの workflow の id だけ。
- 比べるのは送られてきたままの path。`%`・`..`・`//`・`;` があれば断る。query は `limit`・`cursor` だけで、workflow の読みには必ず `excludePinnedData=true` を足す（留めたデータに電話の内容が入りうる）。
- n8n へ送る要求は新しく組み立てる（header は `X-N8N-API-KEY`・`Content-Type`・`Accept` だけ。送り先は固定）。`Content-Length` が要る・chunked は断る。転送は追わない。
- 通さない物：DELETE 全部・実行の一覧と中身・Data Table の行・Credential の作成と変更・workflow の新規作成・列の追加・webhook・画面・`/rest/` の他の全部。
- 書き込みは 4 MiB まで・1 時間に 60 回まで（1 回の deploy は 10 回以内。失敗した時に戻す分を残す）。log は method・path の形・status だけ。

### カードで出せる変更・出せない変更
電話 AI のカードを押すことは「**この AI の変更を信じる**」という意味になる。カードの文は変更の中身の保証ではない。だから、外へ送り出せるようになりうる変更は、カードでは出さない。
実装後の検品（2026-12-23）で、プログラムの変更を許すと「送り先の変わらない、おとなしいカード」のまま送り先を変えられることが実際に確かめられたので、**プログラムの変更は全部カードの外**にした（**2026-12-24 Human 決定：この形のまま**。広げる時は Human が決め直す）。

| カードで出せる | 出せない（`plan_needs_human`＝今までの Windows の手順で、Human が plan ID を打つ） |
|---|---|
| モデルの名前・文言・回数などの決まった値 | Code の変更（1 字でも） |
| 有効／無効 | 部品を足す・消す・種類や版を変える、つなぎ方を変える |
| 前の状態へ戻す（`phone.rollback`） | 式（`=`・`{{`）の追加・変更、送り先になりうる値（URL・channel・表の id・認証・webhook） |
| | 再生用の鍵の扱い・新しい workflow・Data Table の表と列 |

- 実行役が `plan` の時に、書き込む中身そのものを自分の所に保存する。`run` は `enexus` から中身を受け取らない。
- 途中で失敗したら、同じ承認の中で、直前の控えから自動で元に戻す（カードにもそう書く）。
- `enexus` へ返すのは、部品の種類・今ある部品の名前・場所・個数だけ。値・電話番号・文言は返さない（モデルの名前だけ例外）。全部の差分は実行役の `log/` に残す。
- 再生用の鍵（PLAYER_KEY）は、実行役が今の workflow から取り出して使う（人が写さない）。設定も live から復元し、drift 0 で合っていることを確かめる。
- ひな形は専用の private repo に置き、AI が直してよい。実行役はそれを「データ」として受け、固定した code で plan を作る。ひな形の code が実行役の上で動くことは無い。

## 8. 残る危険と、受け入れる理由

1. **Bot の鍵**：Mac の login Keychain に bot の鍵があり、`enexus` の AI が VPS の `approve_task` を直接呼べる状態だった。準備のスクリプトは、これが残っている間は実行役を有効にしない。消しても前の写しは無効にならないので、**作り直し**（VPS で新しい鍵 → connector を消して足し直す → 「常に確認」を入れ直す）も同じスクリプトで勧める。作り直しの間、VPS の受け口は承認を受け付けない（「常に確認」を入れ直したと Human が答えるまで）。**2026-12-24 に Human が作り直し、「常に確認」も入れ直して確かめた。**
2. **claude.ai の login の悪用（実装後の検品で「高」・2026-12-24 Human 決定：6 桁は今は足さない）**：`enexus` で動く悪意のあるプログラムが Claude の login を使って connector を直接呼ぶ道は、この設計では閉じられない。つまり「AI が書けない所で確かめる」は、署名・カード・plan の照合については満たすが、**「押したのが人だ」という一点は claude.ai の画面に頼っている**。準備のスクリプトは、これを平易な文で見せ、Human が分かった上で y を押した時だけ入れる。できる事は決まった直しだけに限ってある。塞ぐ案：(a) 承認の時に電話の認証アプリの 6 桁を VPS が確かめる、(b) 承認専用の別の Claude のアカウントを Mac に login しない形で使う。どちらも手間が増えるので選ぶのは Human。Claude Code の側の deny（user の設定＋root の managed settings。道具の名前で効くので、connector の名前を変えたら見直す）と「常に確認」が守り。
3. **Human が、AI の書いたスクリプトを、何でもできる VPS の鍵で動かす**：準備のスクリプトの中身は commit 済みの物だけにし、変わる中身を先に出す。接続は 1 本だけで、使い回しの socket を作らず、agent も使わない（鍵で開いた接続を後から使い回されないように）。**ただし、この準備の間に `enexus` で悪いプログラムがもう動いていれば、写す物・返ってきた公開鍵・一時の file をすり替えられる**（同じユーザーなので塞げない）。Duet の鍵の作り直しも、前に写された鍵には効くが、その時に動いているプログラムには効かない。準備のスクリプトはこのことを y の前に出す。
4. **VPS が乗っ取られた時**：署名の鍵も n8n も VPS にある。この設計の外。
5. **Human がカードを読まずに押す・Duet がまとめて伝える**：1 行目を決まった形にし、VPS が task_ref との組を見る（§3）。確認の画面で長い文がどう見えるかは、試験のカード（`selftest`）で Human が確かめてから本番の直しに使う。

## 9. intent（Task Hub）

| intent | class | どこから | quick 回 |
|---|---|---|---|
| `fix.check` `{what?: all\|vps\|logs\|failures\|phone\|last}` | auto | Duet | はい |
| `fix.prepare` `{action}` | auto（plan を作るだけ） | Duet | はい |
| `fix.run` `{action, plan, say}` | human_required・カード可・`hub_only`・再試行なし・承認の期限 2 時間・承認待ちは 24 時間で消える（plan と同じ） | **Task Hub の中だけ**（外から来たら `hub_only` で拒否） | 承認の後だけ |

- `fix.prepare` は、同じ source・business で `fix.run` を作り（key は `fix-<planの40桁>`）、`{ task_ref, next }` を返す。Duet は `get_task_status` でカードを見せる。
- 実行役に入っている code と台帳は、入れた時の版で固まっている。実行役は自分の code で作ったカードの sha256 を返し、`fix.prepare` は Task Hub のカードと違えば `fixer_outdated`（もう一度入れる必要がある）で止める。カードの文に出ない版の違いは止めない（実行役の版は `version` で読める）。
- 実行役がまだ入っていない時は、3 つとも `fixer_not_installed` と、何が要るかの短い文を返す。

## 10. 試験

偽の VPS（gate・fix を手元で動かし docker・systemctl を差し替え）・偽の n8n（中継と実行役を通す）・一時の鍵。最低限：押していない／却下／期限切れ／別の plan／params の 1 字違い／カードの 1 字違い／別の鍵の署名／HMAC だけの偽造／使い回し／plan の後に状態が変わった／`SSH_ORIGINAL_COMMAND` への細工／中継の一覧の外／鍵なし。

## 11. 実装前の検品（2026-12-23）への対応

| 指摘 | 対応 |
|---|---|
| H1 電話 AI の deploy は AI が書いたプログラムの承認になる | §7：中身を実行役に保存・ひな形の文を引用しない・外へ送れる変更はカードで出さない |
| H2 承認の画面の前後を AI が差し替えられる | §3：1 行目の決まった形と task_ref の組を VPS が見る・使い方の文・試験のカード |
| H3 drift・plan から中身が漏れる | §7：値を返さない |
| M1 bot の鍵・root の鍵の使い方 | §8-1・§8-3 |
| M2 指紋が変わり続ける | §6：指紋は「何を直すか」だけ・承認を使う前に確かめる |
| M3 途中で失敗した deploy | §4・§7：切り離して動かす・自動で戻す・書き込みの枠 |
| M4 控えの削除 | §6：自分の folder だけ・空きの確認 |
| M5 誰の承認かの照合 | §5-1 |
| M6 n8n の API キーを Mac に置く | §7：中継だけが持つ |
| M7 中継の決まり | §7 |
| L1〜L9 | §4・§6・§8・§9 と試験 |

## 12. 部品の間の約束（実装の境目）

### 共通（`scripts/lib/task-hub/wire.mjs`）
`FIX_CARD_HEAD`（`【直し】`）・`FIX_REF_RE`・`approvalEsigInput(r)`・`signApproval(privateKey, r)`・`verifyApprovalEsig(publicKey, r)`。VPS・Hub・実行役が同じ関数を使う。

### Hub → 実行役（`fix-op`・stdin と stdout の JSON 1 つ）
```
{op:"version"}                                        → {ok,code,version,vps,phone}
{op:"check",what:"vps|logs|failures|guard|phone|drift", templates?}  → {ok,code,result}
{op:"plan",action,source,business,templates?}         → {ok,code,params:{action,plan,say},card_sha256} か {ok:false,code,say?}
{op:"run",task:{source,business,intent,params},proof:{channel,source,received_at,nonce,body,esig}} → {ok,code:"done|running|<理由>",result}
{op:"last"}                                           → {ok,code,result:{plan,action,state:"running|done|failed",started_at,finished_at,lines}}
templates = {manifest,templates,overrides}（電話 AI のひな形。Hub が kit の clone から読む）
```
- `card_sha256`＝実行役が自分の台帳と関数で作ったカードの全文の sha256。Hub が作るカードと違えば、承認待ちを作らずに `fixer_outdated`（版のずれを、押す前に見つける）。
- `code` は `^[a-z0-9_]{1,40}$`。知らない失敗は `failed`。

### 実行役 → VPS（SSH の 1 行・返事は JSON 1 行）
```
status | logs | failures | guard | plan <n8n.restart|n8n.recreate> | run <action> <指紋 40 hex> <plan 40 hex> [was=down|up] | job <plan 40 hex>
status → {ok,verdict:"healthy|unbound|blocked|notready|missing",container:{status,started_at,restarts},reach:{inside,host},bound,outside:{openai,discord,twilio},guard,mem_free_mb,disk_free_gb}
plan   → {ok,action,fingerprint,status}
run    → {ok,code:"done|running|state_changed|already_ok|busy|rate_limited|low_disk|failed",…}
job    → {ok,state:"running|done|failed",code,lines}
```
人が読む文（`say`）は実行役が上の項目から作る。VPS の文をそのままカードに入れない。

## 13. 実装後の検品（2026-12-23・Fable・実装と別の Agent）への対応

判定は「直してから」。攻撃のプログラムを偽の環境で動かして確かめた物。

| 指摘 | 対応 |
|---|---|
| H1 プログラムの変更で、おとなしいカードのまま送り先を変えられる | §7：Code・部品の追加・つなぎ方・式の変更はカードで出さない |
| H2 押したのが人かどうかは、この Mac の Claude の login に頼る | §8-2：コードでは塞げない。準備のスクリプトで Human が分かった上で受け入れる・塞ぐ案を残す |
| M1 結果が分からない時に、前の直しの「終わりました」を今回の物と読める | 直しの番号と始めた時刻を必ず出す・番号が違えば「今回は動いていない」 |
| M2 n8n を止めている間に VPS が落ちると、戻らない | 起動の時と次に聞かれた時に、途中の仕事を見て n8n を起こす |
| M3 「約 1 分」が本当とは限らない | 控えを取る時間を含めて数分・データの大きさを出す |
| L1〜L5 | 直した（箱が無い時の案内・差分の表示・ログの伏せ字・lock の受け渡し・データの場所の比べ方） |
| L6 今ある部品の名前がカードに出る | 受け入れる（部品の追加はカードで出せないので、新しい名前は Human の手順でしか入らない） |

2 回目（直した後・準備のスクリプトも含めて）：1 回目の H1・M1〜M3・L1〜L5 は塞がったと確かめられた。新しい指摘への対応：

| 指摘 | 対応 |
|---|---|
| N1 起動に失敗すると n8n が止まったまま「起動した」と言う | 止める前に、待ち受ける番号（Tailscale）がサーバーにあるかを見て、無ければ断る。起動できなければ「止まったまま」と言い、後で起こす |
| S1 n8n の login が Mac のブラウザに残る | Sign out を案内・「保存しない（作る間だけ通る）」と正しく言う |
| S2 途中で止めると、承認が止まったまま知らせない | 止まっていることを画面と記録に出し、次の回で続ける |
| S3 Task Hub が新しい版でないまま VPS が署名を始めうる | Task Hub の動いている場所の版を確かめてから |
| S4 準備の間のすり替え | 塞げない。§8-3 と y の前の文に正直に書く |
| 有効にする順番 | Duet の鍵の作り直しを、実行役を有効にする前にする |

3 回目（最後の確認）：高・中の指摘は無し。「master へ入れてよい」「準備のスクリプトを流してよい」。受け入れた低い指摘：

- 起動の失敗の後に自動の起こし直しが成功しても、`last` は元の「止まったまま」の記録を見せる。今の状態は `fix.check` の状態で見る
- `systemctl` がずっとエラーを返すと、途中の仕事が「動いている」のままになり、新しい直しは `busy` で断られる（安全側）
- 自動の起こし直し（5 回まで・24 時間以内）は、人がわざと止めたままにしている n8n を起こすことがある。止めておきたい時は、先に `last` を見る
- Duet の鍵の作り直しが途中で切れた後、作り直さずに承認だけ再開すると、Duet は 401 で断られる（準備のスクリプトが注意を出す）
- 通しの試験（`tests/repair-e2e-20261223.test.mjs`）が示すのは「承認の窓口が呼ばれなければ何も動かない・1 回だけ」まで。押したのが人かどうかは §8-2
