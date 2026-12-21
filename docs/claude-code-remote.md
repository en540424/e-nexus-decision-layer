# Mac mini の Claude Code を Duet・claude.ai/code から使う（2026-12-18）

Human 決定（2026-12-18）：「Mac に行かずに、Duet から Mac mini の機能を全部使いたい」。経路は 2 つ。

1. **Remote Control の待ち受け（常駐）**：Mac mini の `claude remote-control` が常に待っていて、claude.ai/code（スマホ・ブラウザ）と Duet から**新しい session を開ける**。
2. **`claude.session.start`（Task Hub の intent）**：Duet → MCP（VPS）→ Task Hub → 承認（Duet のカード）→ Mac mini が Claude Code の session を background で始める。

どちらも権限は **auto**（2026-12-21 Human 決定・えんさんは普段から自動モード。前は default）。自動の判定が道具ごとに見て、`~/.claude/settings.json` の deny（E-nexus MCP の `approve_task`・`reject_task`）と Hook の拒否は auto でも効く（公式の docs と 2026-12-21 の実機：auto で deny した `touch` は拒否・deny した Write は道具ごと消えた）。claude.ai 側の `approve_task`・`reject_task` の「常に確認」もそのまま。bypassPermissions・dontAsk・`--dangerously-skip-permissions` はどこにも使わない。鍵は claude.ai の login（Keychain・Max の定額）だけ。ANTHROPIC_API_KEY 等の従量課金の鍵は子 process に渡さない。

## 1. 待ち受け（LaunchAgent）

- `deploy/macos/claude-remote-control.sh`：`claude remote-control --remote-control-session-name-prefix mac-mini --spawn same-dir --permission-mode auto`。作業フォルダは `~/e-nexus-runtime`。permission mode は script の中で `MODE=auto` に固定（環境変数での上書きは無い・bypass 等は選べない）。従量課金・他経路の鍵と `CLAUDECODE` 等は `unset` してから起動
- `deploy/macos/connect-claude-remote.sh`：`com.e-nexus.claude-remote-control` の LaunchAgent を作る（`--apply`・`--remove`・`--status`・引数なしは dry-run）。**登録は Human**（user の domain・sudo なし）。KeepAlive・RunAtLoad・ThrottleInterval 30 秒。ログは `~/e-nexus-runtime/mac-runtime-state/claude-remote/`
- 2 つの script の中身は変えていない（読んで確かめた。明らかな不具合は見つからなかった）。気づいた点（挙動は変えていない）：`--spawn same-dir` は新しい session が待ち受けと同じ作業フォルダ（`~/e-nexus-runtime`）で動く＝decision-layer の repo で動かしたい時は Remote Control の session ではなく `claude.session.start` の `folder: e-nexus-decision-layer` を使う

## 2. Duet・claude.ai/code から見える所

- claude.ai/code（または Claude のアプリ）の Remote Control の一覧に Mac mini（名前の頭は `mac-mini`）が出る。新しい session を選べば、Mac mini の `~/e-nexus-runtime` で Claude Code が動く
- `claude.session.start` で始めた session も Remote Control つきなので、同じ一覧と Duet に出る
- 道具の許可は、その session の画面（claude.ai/code・Duet）で聞かれる。許可しなければ何も動かない

## 3. `claude.session.start`

- 台帳：`policies/task-hub/intents.json`（class `human_required`・timeout 30 秒）。承認（Duet のカードか Mac の端末）が無ければ handler は走らない（`tests/claude-session-start-20261218.test.mjs` が固定）
- params：`{ "prompt": "<1〜2000 字>", "name": "<任意・英数・空白・. _ -・60 字まで・既定 duet-<task の末尾 8 桁>>", "folder": "<任意・e-nexus-runtime（既定）｜e-nexus-decision-layer>" }`。他の key は断る
- 実行：`~/.local/bin/claude --bg --remote-control <name> --permission-mode auto -- <prompt>`（cwd は `~/e-nexus-runtime` か `~/e-nexus-runtime/e-nexus-decision-layer`）。`--bg` は background の session を始めてすぐ戻る。prompt は argv の 1 要素（shell を通さない・`--` の後ろ＝先頭が `-` でも option と読まれない）。env は HOME・PATH・USER・LANG・TMPDIR だけを新しく作る（ANTHROPIC_*・CLAUDE_CODE_*・CLAUDECODE・VSCODE_*・CURSOR_* は渡さない）
- 結果：`{ started: true, session: { id?, name, folder, permission_mode: "auto" }, open: "claude.ai/code の Remote Control（Mac mini）か Duet" }`。id は stdout から形が合う時（`backgrounded · <id>`・`claude attach <id>`・uuid・英数 8〜12 桁）だけ。追い方は `follow`（`claude attach <id>`／`claude logs <id>`・claude.ai/code）。出力の文は返さない
- 失敗の code：`claude_missing`（`~/.local/bin/claude` が無い）・`claude_spawn_failed`（起動できない・exit が 0 でない）・`claude_timeout`（25 秒）・`folder_missing`・`params_invalid`。どれも自動では再試行しない（もう始まっているかもしれない＝Human が一覧で見る）
- 注意：`claude --help`（2.1.352）の `--permission-mode` の choices は acceptEdits・auto・bypassPermissions・manual・dontAsk・plan。2026-12-21 から auto。Duet の画面のカードに出ていた「自動」は claude.ai 側の既定で、待ち受けの default と食い違っていた＝ここで auto にそろえた。待ち受けの変更は待ち受けの起動し直しで効く（`launchctl kickstart -k gui/$(id -u)/com.e-nexus.claude-remote-control`・その時に開いている Remote Control の session は切れて、環境は残る）。実機の確かめ（本物の session の起動と、stdout の session id の形）は Human・親の作業の後

## 4. 限界

- **Mac mini に user（enexus）が login している間だけ**動く（Keychain の claude.ai の login を使うため。この Mac は自動 login・sleep 0 の運用）。GUI の session が無い・Keychain が開けない時は待ち受けは起動に失敗する
- ネットワークが約 10 分切れると、待ち受けは自分で終わる。launchd が 30 秒後に立ち上げ直す（その間は Remote Control の一覧に出ない）
- **フォルダの信頼は初回だけ端末で**：`~/e-nexus-runtime`（と `e-nexus-decision-layer`）で `claude` を 1 回起動して信頼を済ませておく。端末が無いと聞けずに止まる（待ち受けも `claude.session.start` の session も、信頼済みでないフォルダでは始まらない）
- 1 回の承認で始まるのは session 1 つ。session の中で何をするかは、自動モードの判定（auto）と deny・Claude Code 側の規則（Human-only：deploy・SSH・Secret・課金・本番DB・force push）が決める。この intent は承認の代わりにならない
- Max の定額の枠を使う（従量課金なし）。枠が尽きたら session は止まる
