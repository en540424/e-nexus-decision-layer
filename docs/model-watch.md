# モデルの終了の見張り（2026-12-23）

使っている AI のモデルが終わる前に気づくための仕組み。2026-12-11 に gpt-5-mini が終了し、電話 AI の要約が 12 日間黙って失敗したことから。

## すること・しないこと

- 公式の公開ページ（OpenAI・Anthropic の終了予定と料金表、ElevenLabs のモデル一覧）を読み、使っているモデルの終了日が決まっていれば、残りの日数・後継の候補・料金の倍率を出す。
- 切り替えはしない。承認の後で頼むのは「準備」だけで、本番への反映は別の承認。
- API キーは使わない。送るのは公開ページへの GET だけ。

## 動かし方

```sh
node scripts/model-watch.mjs run              # 読んで <state>/model-watch/status.json を書く
node scripts/model-watch.mjs run --if-due     # 前の成功から 20 時間（失敗は 2 時間）過ぎた時だけ
node scripts/model-watch.mjs run --dry-run    # 書かずに結果を出す
node scripts/model-watch.mjs show
```

`--state` の既定は `~/e-nexus-runtime/mac-runtime-state`。

Mac mini では Task Hub の 5 分ごとの回（`scripts/task-hub-cycle.mjs`）が、1 日 1 回だけ動かす。新しい定期の job は足していない。有効にするのは Task Hub の config：

```json
"models": { "state": "<mac-runtime-state の絶対 path>", "card": { "source": "duet-commander", "business": "e-nexus" } }
```

- `state` だけ：Duet の「状況は？」に `models.attention` が出る（`scripts/lib/model-watch/view.mjs`）。
- `card` もある時：終了の 90 日前から、切り替えの**準備**の承認カードを作る（`scripts/lib/model-watch/cards.mjs`・intent は `claude.session.start`）。押すと Mac の Claude Code が、比べて・直して・反映の plan を作る。本番へ反映するのは別の承認。押さなければ 7 日で消え、30 日ごと（残り 30 日からは 7 日ごと）に出し直す。一度承認した物は出し直さない。

## モデルを足す・替える

`policies/models/in-use.json` に、API に送る正確な名前・provider・使い道・主か予備かを書く。公式ページだけでは候補が出ない物は `policies/models/successors.json` に、調べた日と出典を付けて書く（先頭がいちばん勧める案）。

## 限界

- 一覧に書いていないモデルは見張れない。コードから自動では探さない。
- 終了予定の公式の一覧が無い provider（今は TypeSafe の Jev）は `unwatched` に出る。Jev は版を固定しない別名を使っているので、中身が黙って替わることは、この仕組みでは分からない。
- 「非推奨だが終了日は未定」と「〜より早くは終わらない」は知らせない。
- ページの形が変わると読めなくなる。その時は problem として残し、3 回続けば Duet に出る。前に分かった終了予定は消さない。
- Google（Gemini）の読み取りは無い。一覧に Google のモデルを足すと `unwatched` になる。
- 料金は公式の料金表の標準の値。長い入力の高い段・割引・為替は入らない。
