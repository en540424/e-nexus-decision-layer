# ノート PC の Claude Code への作業メモ（開発用の道）

えんさんの Mac mini の T7 へ、ノート PC から直接ファイルを置く道ができる（`docs/devpath.md`）。このメモは **ノート PC の Claude Code** に渡す。
ノート PC が Windows か macOS かは分からない。下は考え方と手順の型なので、**自分の OS に合わせて直して**進める（Windows なら PowerShell／OpenSSH クライアント、macOS なら zsh）。
**Secret（トークン・API キー・秘密鍵・パスワード・.env）は、どこへも出さない・送らない・commit しない。** 不安な物は除外する。

## 1. 鍵を作る（1 回）

専用の ed25519 の鍵（この道だけ用。passphrase は夜中の自動実行のために無しか、OS の鍵管理へ）：
`ssh-keygen -t ed25519 -N "" -C devpath-<PC の名前> -f ~/.ssh/devpath_ed25519`（Windows は `$env:USERPROFILE\.ssh\`）。
**公開鍵（`.pub` の 1 行）だけ**を、えんさんに見せる（えんさんが Mac で登録し、PC の名前を決める）。秘密鍵は見せない。

## 2. ssh の設定

えんさんから、VPS の host・Mac のユーザー名・`devpath_known_hosts` の 2 行をもらい、`docs/devpath.md` の「ノート PC からの使い方」の `~/.ssh/config`（`Host devpath-vps` と `Host mac-devpath`）を作る。
Windows の OpenSSH も ProxyJump は同じ。確かめ：`ssh mac-devpath ping` が `{"ok":true,…"t7":true…}` を返す。

## 3. 開発の物を T7 へ置く小さな script

置き場は **ブランド／アプリ／YYYY-MM**：area は `dev-e-step`・`dev-e-nexus`・`dev-ai`（E-STEP／E-NEXUS／両方で使う AI 基盤）、相対パスは `<アプリ名>/<YYYY-MM>/<ファイル名>`。
`devpath-put <area> <app> <file>` のような名前で作る（置き場所は PATH の通った所）。やること：

1. ファイルの大きさと sha256 を出す。
2. 相対パスを `<app>/<今の YYYY-MM>/<ファイル名>` にする。ファイル名の `" * / : < > ? \ |` と制御文字は `_` に替える。先頭の `.` は消す。1 段 120 字以内・全体で 4 段以内。
3. `ssh mac-devpath "putv <area> <size> <sha256> <相対パス>" < <file>`（macOS／Git Bash）。PowerShell は標準入力へ生のバイトを渡すのが難しいので、`cmd /c "ssh mac-devpath \"putv … \" < file"` か、Git Bash／WSL の ssh を使う。
4. 返事の JSON が `ok:true`・`code:"stored"` で、`sha256`・`size` が手元と同じことを確かめる。`exists` は「同じ名前が既にある」＝上書きされない。名前に連番か時刻を付けて 1 度だけやり直す。失敗した時はそのまま報告する（何度も再試行しない）。

用途：スクショ・操作動画・書き出し（コードは GitHub へ。ここへは置かない）。大きい動画は 20 GiB まで。

## 4. 夜中の控え（AI 関係のバックアップ）

毎晩 1 回、ノート PC の **AI 関係の設定・記憶**を 1 つの tar.gz（Windows は zip でもよい）にして、`laptop-backup` へ置く。名前は **日付入り**（例 `ai-backup-2026-12-21.tgz`）。同じ名前は置けない（上書きしない）ので、日付が違えば別の物になる。

- 何を入れるかは **ノート PC の Claude Code が決める**（例：Claude Code の設定・メモリ・commands・skills・agents・`CLAUDE.md`、各プロジェクトの `.claude/` のうち設定と記憶、プロンプトや運用メモ）。
- **必ず除外**：`.credentials.json`・token／key／secret／password を名前に含む物・`.env*`・秘密鍵（`*.pem`・`id_*`・`devpath_ed25519` など）・ブラウザの Cookie・各種の認証情報・大きなキャッシュ・会話の生ログに Secret が入りうる物は **入れる前に grep で確認**して、疑わしければ除外。**除外した物の一覧をメモ**（中身は書かない）してえんさんへ報告する。
- 作ったら大きさと sha256 を出し、`putv laptop-backup <size> <sha256> ai-backup-YYYY-MM-DD.tgz` で置く（相対パスは 1 段でよい。PC の名前のフォルダは Mac 側が付ける）。成功したら手元の一時 file を消す。
- 実行の登録：macOS は LaunchAgent か cron（夜 2 時など）、Windows はタスク スケジューラ。**登録する前に、内容と除外の一覧をえんさんに見せて OK をもらう**。失敗しても何度も叩かない（その晩は諦めて、翌晩の実行で出す）。
- Mac が落ちている夜は届かない。その晩は何もしないで次の晩に回す。

## 5. Claude Code の設定を GitHub の private repo に自動で控える（ノート PC 側）

- えんさんが用意した **private** の repo（名前はえんさんに聞く。無ければ作ってよいか聞く）に、Claude Code の設定・メモリ・skills・commands・agents など「再現に要る物」だけを定期的に commit・push する。
- **除外（.gitignore と、add 前の検査の両方）**：token・認証情報・`.env*`・秘密鍵・`.credentials.json`・Cookie・history／会話ログ・キャッシュ。`git add` の前に `git diff --cached` を grep（`sk-`・`ghp_`・`BEGIN .*PRIVATE KEY`・`token`・`secret`・`password` など）して、当たれば commit しない。
- repo は **private のまま**（public にしない・えんさんが決める）。push 先は えんさんが決めた 1 つだけ。force push・履歴の書き換えはしない。
- 実行は 1 日 1 回程度（OS のスケジューラ）。変更が無ければ何もしない。失敗は黙って続けず、次の起動時に 1 行で報告する。

## 6. してはいけないこと

- 秘密鍵・token を Mac／VPS／チャット・ログへ出さない。`devpath_ed25519`（秘密鍵）は PC から出さない。
- `ssh mac-devpath` で shell は取れない（取ろうとしない）。受け口の動詞は `put`／`putv`／`git-pull`／`ping` だけ。
- `git-pull` は Mac 側の許可した repo だけ（e-nexus-decision-layer・en-generate-hub・en-product-hub・en-sns-hub・e-nexus-crm-core）。コードの受け渡しは GitHub が正で、この道では使わない（Mac で最新にしたい時の 1 コマンドだけ）。
