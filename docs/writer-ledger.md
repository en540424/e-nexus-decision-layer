# Vault の書き込みの担当の台帳（Task Hub）— 2026-12-23

2026-12-18 の Human 決定：担当の台帳は Task Hub に寄せる。PC ごとに鍵は分けない（ノートPC・会社PC・Mac mini の Claude Code と Duet が同じ E-nexus MCP の鍵）。Product Hub は進み具合の画面のまま。

**使う時（Vault の CLAUDE.md・2026-12-19 決定）**：共有の正本（CLAUDE.md・台帳の同じ行など）を直す時に担当を 1 つに決める。自分の開発ログ・自分の案件の行だけを書く時は要らない。

## 1. 使い方（どの PC の Claude Code からも同じ。business は `e-nexus`）

| すること | 呼び方 |
|---|---|
| 読む | `task.status` `{"view":"writers"}` |
| 担当する | `note.record` `{"kind":"writer","action":"start","work":"claude-md-git","pc":"laptop","scope":["CLAUDE.md"],"text":"Git 運用の節を直す"}` |
| 進み具合 | 同じ `work`・`pc` で `"action":"progress"`（`scope` は変わった時だけ） |
| 外す | 同じ `work`・`pc` で `"action":"release"` |

`pc`：`laptop`（ノートPC）・`work-pc`（会社PC）・`mac-mini`・`other`。鍵が同じなので、どの PC かは記録の中に書く。`work`：小文字の英数字と `-`（3〜61 字）。`scope`：Vault の中の file かフォルダ（20 個まで）。

**順番**：読む → 担当する → **もう一度読む**（同時に始めた PC に気づくため）→ 自分の記録が在り、重なり（`overlaps_with`）が無ければ書き始める → 約 5 分後にもう一度読む（`pending` が取れたか。消えていたら `not_recorded` の理由を見て、直して出し直す）→ 節目に進み具合 → 終わったら外す。

- 記録した担当は、約 10 秒で他の PC から見える（`pending: true`＝Mac が受け取った。処理の完了〈最大 5 分〉を待たなくてよい）
- 最後の記録から 6 時間で `stale: true`（古い）。自動では外さない。外すのは同じ PC か、えんさんが頼んだ時だけ
- **必ずコネクタ（E-nexus MCP）から、business `e-nexus` で記録する**。Mac の端末の CLI や他の business で記録した物は、他の PC からは見えない
- 範囲は Vault の中の path で書く。`*`・「Vault 全体」も使える（分からない書き方は、重なる側に倒す）
- 技術的な lock ではない。書く直前に Git（`git fetch`・`git status`）も見る＝Vault の CLAUDE.md のとおり
- Hook からコネクタは呼べないので、始め・終わりの記録は Claude Code が手順として呼ぶ

## 2. しくみ

`note.record` と `task.status` は前からある intent なので、VPS の鍵の範囲は変わらない。台帳は別の file を持たず、同じ依頼元・同じ business の依頼そのものから毎回組み立てる（`scripts/lib/task-hub/writer-ledger.mjs`）。担当の記録は業務のメモ・朝のまとめ・T7 のメモには入れない。
状態の写し（`get_status_snapshot`）の `writers` と `work.request` の status にも入る。

書き違いは断って理由を返す：`params_writer_fields`（action・work・pc が無い）・`params_writer_scope`（start に scope が無い）・`params_writer_not_active`（外す担当が無い＝work か pc の書き違い）・`params_writer_only`（担当の項目を普通のメモに付けた）。

## 3. 前の書き方の記録

改修までの間の書き方（`idempotency_key` が `vault-writer-<作業>-start／-progress／-release` の `note.record`）も同じ台帳に出る（PC は「不明」）。2026-12-18 以降にこの形の記録は無かった（12-17 の試しの 3 件だけ・外し済み）。

## 4. Vault の側で直す文（Vault を書ける PC の作業・Mac からは書かない）

1. CLAUDE.md「共通AI運用とVaultの書き込み担当」の「既存Task Hubの受付で担当と変更範囲を記録・照合し」と、そこから指している `Claude-Code_Codex_双方向移管_正本` §3・§4-3：読む所を `task.status` の `view: "writers"`、記録を `note.record` の `kind: "writer"`（§1 の表）にする。「note.record の本文は読み返せない」「改修までの間は note.record に `vault-writer-…` の名前で記録」の文を外す
2. 順番に「担当を記録した後、もう一度読む」を足す
3. 6 時間で「古い」と出ること、他の PC の担当はえんさんが頼んだ時だけ外すことを足す
4. AGENTS.md・README.md に同じ手順の写しがあれば、CLAUDE.md を指す 1 行にする
