# Duet の確認カードでの承認（2026-12-18・Human 決定）

Task Hub の承認待ちの task を、Mac の端末に打つ代わりに Claude Duet（claude.ai）の**確認カードを押して**承認・却下できるようにした。
関連：`docs/task-hub.md` §6（端末の承認・今のまま使える）、`docs/claude-duet.md`。

## 1. 何ができるか
1. Duet が `submit_task` で依頼を出す。承認の要る依頼は Mac で `awaiting_approval` になる。
2. `get_task_status` の `result.approval = { confirm_code, card, how }` に、Mac が作った**確認カードの文**が入る（何を・どこで・何が変わるか・業務・中身〔params〕・確認コード・期限）。
3. Human が「これを承認して」と言った時だけ、Duet が `approve_task`（または `reject_task`）を `task_ref`・`confirm_code`・`card`（返った文そのまま）で呼ぶ。
4. claude.ai がその呼び出しの**確認カード**を Human に見せる（ツールを「常に確認」にしてある＝2026-12-21 設定済み）。Human が押すと呼び出しが VPS へ届く。
5. VPS は承認の封（`kind: 'approval'`・承認専用の署名）を queue に置く。Mac が pull して全部を検査し、通れば承認を記録する（`approval.via = 'duet_card'`・24 時間・digest つき）。
6. 通らなければ task は承認待ちのまま。`get_task_status` の `result.approval_error` に理由のコードが出る。

## 2. 守りの作り（AI だけでは承認できない）
- **署名の domain を分けた**（`wire.mjs`）：承認の封は `edl-task-approval-v1` で署名する。通常の依頼の封（`edl-task-v1`）の署名では承認の封にならず、承認の署名で通常の依頼にもならない。今 deploy してある VPS は承認の署名を作る code を持たない＝VPS を更新するまで、`submit_task` を含め何をしても承認は作れない。新しい鍵は要らない（同じ channel の鍵・domain の語だけ違う）。
- **`submit_task` で承認は作れない**：本文が承認を名乗っても、通常の封は task にしかならない。`task.approve`／`task.reject`（とその下）は VPS が拒否し（`intent_not_allowed`）、Mac でも台帳に関係なく forbidden。
- **中身に結ぶ**：承認は確認コード（`content_digest` の先頭 12 桁）とカードの文の一致で結ぶ。Mac は今の task から文を作り直して**一字違わず**比べる。params が disk で書き換わっていれば `digest_tampered`。承認の後に書き換えても runner が実行の直前に digest を見て承認待ちへ戻す（今までと同じ）。24 時間を過ぎても戻る。
- **Mac の config の関所**：`card_approval: { "enabled": true, "sources": ["duet-commander"] }`。無い・`enabled: false` なら全部 `card_approval_disabled`。**既定は無効**（有効にするのは Human）。台帳の intent に `card_approval: false` を書くと、その intent だけカードで承認できない（`not_card_approvable`）。
- 禁止（`forbidden`）・`blocked` の task は承認できない。Human-only の操作は handler が無い・forbidden のままで、承認しても実行できない。
- **古い承認の封は受けない**：押した時刻（VPS の時計＝封の received_at）から 24 時間を過ぎた封は `approval_too_old`。承認の期限も押した時刻 + 24 時間（Mac の取り込みの遅れで延びない）。
- **承認 → 却下の順**：承認の封は通常の封の後に received_at の順で処理する。承認の後でまだ `queued` の task への却下は `rejected`（via duet_card）に取り消す。走り出した後は取り消せない。
- 監査：結果（成功も各エラーコードも）は Task Hub の監査 log に残る（params・カードの文・鍵は書かない）。nonce は通常の封と同じく replay を拒む。

## 2-2. 決まった直し（`fix.run`・2026-12-23・`docs/repair.md`）のカードで違う所
- **期限は intent ごと**：台帳の `approval_ttl_minutes`（`fix.run` は 120＝「期限：承認から 2 時間」）。封の古さ・承認の期限の両方がこの長さになる。指定の無い intent は今までどおり 24 時間（カードの文も同じ）。承認待ちは `awaiting_ttl_minutes`（`fix.run` は 24 時間・指定が無ければ 7 日）で消える。
- **1 行目が決まった形**：`【直し】本番を変える` か `【直し】試験（何も変えない）`。続けて実行役の書いた文を「・」で 1 行ずつ出す（中身の JSON には繰り返さない）。他の intent のカードは必ず「何を：」で始まる。依頼元は最初の行をまとめずにそのまま読み上げる。
- **承認の封の原文を残す（proof）**：VPS の Ed25519 の署名 `esig` がある時だけ承認を受け、`task.approval.proof`（channel・source・received_at・nonce・body・esig）に残して実行役に渡す。`esig` が無ければ `approval_not_signed`（承認待ちのまま）。**端末（`approve`）では承認できない**（`fix_run_card_only`・却下はできる）。
- `fix.run` は外から出せない（`hub_only`）。`fix.prepare` が Task Hub の中で作る。

## 3. 限界（正直に）
- **確認コードはもう秘密ではない**（以前は outbox に出さなかった）。承認の根拠は、承認専用の署名と、Human が claude.ai で確認カードを押したこと。
- **VPS が乗っ取られると承認の封を偽造できる**（VPS は channel の鍵を持つ）。以前は承認が Mac の端末だけで、VPS の侵害では承認できなかった。Mac は config・digest・カードの文を見るが、「Human が押した」ことは Mac から確かめられない。VPS の守りが承認の守りに加わった。有効にする時はこれを受け入れる判断。
- **bot 鍵を持つ人は claude.ai の外から `approve_task` を呼べる**。確認カードは claude.ai の画面の仕組みで、鍵を持つ人（または鍵が漏れた時の相手）には働かない。鍵の保管・rotate は今までどおり。
- **claude.ai のツールごとの「常に確認」が、モデルから守る唯一の線**。`approve_task`／`reject_task` を claude.ai で **「常に確認」** にする（Human が設定する。2026-12-21 設定済み。「承認が必要」は自動モードだと確認なしで通る場合があると claude.ai の画面に書いてあるため、それより強い「常に確認」にした）。「常に許可」にすると、モデルが自分で承認できてしまう。
- **Claude Code のセッションは claude.ai のツール別の設定を使わない**。Claude Code から同じ connector が見える環境では、permission の deny を入れる：`mcp__claude_ai_E-nexus_MCP__approve_task`・`mcp__claude_ai_E-nexus_MCP__reject_task`（実際のツール名は接続名で変わる。`/mcp` で確かめる）。
- カードの文を Duet が 1 字でも変えると `card_mismatch` で断られる（安全側）。カードは params の**全文**を見せ、content_digest の全部（64 桁）も載せる（カードが同じなら中身も同じ）。全文が 4500 字（UTF-8 12 KB）に入らない依頼は切らずに `not_card_approvable_too_long`＝Mac の端末の `show` で承認する。
- VPS の queue／板が止まる・Mac が pull しない間は届かない（今までと同じ）。

## 4. Human が行うこと（AI はしない・この順で）
1. **VPS の更新**（`deploy/vps-task-intake`・Human-only）。それまでは `approve_task` は存在しない。
2. **claude.ai の connector で `approve_task`・`reject_task` を「常に確認」にする。**（2026-12-21 済み。外さない）
3. **Claude Code の deny**：`~/.claude/settings.json` に 2026-12-18 に入れ済み（この Mac）。Mac 全体に効かせる managed-settings の案は `deploy/macos/claude-managed-settings.PROPOSAL.json`。
4. **ここまで済んでから**、Mac の config に `card_approval` を足して有効にする（既定は無効・source は承認を受けてよい依頼元だけ）。
5. 見た目・動きの確認（実際にカードが出るか）は Human。

正直な注意：bot 鍵と channel の鍵はログイン Keychain に在り、**同じ enexus ユーザーのどの process からも読める**。鍵を読めれば claude.ai の外から `approve_task` を呼べる（確認カードは claude.ai の画面の仕組み）。この機能は、モデルが自分で承認できないことを守るもので、同じユーザーで動く悪意のある process を守るものではない。

## 5. 試験
`tests/task-hub-card-approval-20261218.test.mjs`（署名 domain の両向き・AI だけの道・カードの形・承認／却下・各拒否・params の書き換え・24 時間・config の形・VPS の検査・実 VPS 受け口を通る E2E）。
