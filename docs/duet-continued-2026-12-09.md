# Duet 連携の続き（2026-12-09・本番有効化の準備）

状態の区別：**実装済み／Mac 試験済み**・**Mac 実機（LaunchAgent・live config）**・**VPS 反映**・**Duet 実機**は別。この回は最初の 2 つまで。

## 1. quick 回を「読み取り専用」に限定（実装・試験済み）

- 12-07 の `quickEligible` は auto／candidate の ai_check を全部通していた＝`note.record`・`draft.write`・`karte.create/append`・`schedule.backup/restore`・`*.digest.ingest` も 1 分の回に入りえた
- `scripts/lib/task-hub/runner.mjs` に許可リスト `QUICK_INTENTS` を足した：`status.query`・`task.status`・`vault.search/read/recent`・`dropbox.search/list/read/pdf.search`・`file.search/read`。それ以外は 5 分の回のまま（Hermes・human_required・forbidden は従来どおり対象外）
- 試験：`tests/task-hub-quick-20261207.test.mjs` に「書き込み系 8 intent は quick に入らない」を追加
- 2 つの回の競合は `cycle.lock`（12-07 実装済み・試験済み）。LaunchAgent は未登録（新しい LaunchAgent は Human の承認の後だけ）

## 2. Mac の live の確認（読んだだけ）

- config の `files`＝ai-work だけ。`duet-commander` だけが file.search・file.read・draft.write を持つ（grok-commander・human-cli は持たない）。`ai-work/<business>/drafts/YYYY-MM/` と `manifest.jsonl` の形が下書きの保存先・版の履歴
- 5 分の回の直近は ok（06:13Z）

## 3. Human の操作（未実施）

- quick：`cd ~/e-nexus-runtime/e-nexus-decision-layer && bash deploy/macos/connect-task-hub.sh --quick --apply`（止める＝`--quick --remove`）
- VPS：`docs/duet-continued-2026-12-07.md` §5-2 の 1 行（接続先 `--ssh` と鍵 `--identity` は記録に無いので Human がいつものものを入れる）。変える前に本体・許可の設定・unit を退避し、失敗したら自動で戻す（intake-guard.sh・実装済み・試験済み。VPS 上での実動作は 12-07 の更新が OK だった実績のみ）

## 4. VPS 更新の後の MCP 検査

1. `list_capabilities` に file.search・file.read・draft.write が出る（既存の 12 intent は残る）
2. `get_status_snapshot`・`submit_task`（status.query）で従来どおり返る（回帰）
3. `draft.write` → 完了後 `file.search`（area ai-work）→ `file.read`（draft の path）の往復
4. quick 有効後：`vault.search` が 1〜2 分で返る・`note.record` は 5 分の回まで待つ（quick に入らない印）
5. 範囲外：ai-work の外の path・`..`・絶対 path が拒まれる。VPS の鍵の許可外 intent は `intent_not_allowed`
