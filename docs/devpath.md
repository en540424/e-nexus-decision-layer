# 開発用の道（ノート PC → VPS → Mac mini）

2026-12-21 えんさん決定。ノート PC の Claude Code が、コード以外の開発の物（スクショ・操作動画・書き出し）と、ノート PC の AI 関係の夜中のバックアップを、
**Dropbox を通さずに Mac mini の T7（`/Volumes/T7`）へ直接置く**ための道。ほかに、決まった少数の操作（許可した repo の `git pull --ff-only` など）だけ頼める。
コードは今までどおり GitHub。Tailscale・新しい公開 service・Cloudflare の hostname は使わない。向きは基本ノート PC → Mac の一方通行。

## しくみ（1 分で）

```
ノート PC ──ssh -J──▶ VPS（loopback の 22022 だけ）◀──ssh -R（Mac から外へ出る接続）── Mac mini
                                                        └▶ Mac 専用の sshd（127.0.0.1:22022）→ 受け口 scripts/devpath-receive.mjs
```

- Mac mini が **外向きに** VPS へつなぎっぱなし（専用の鍵・VPS の loopback だけ待ち受け）。VPS の外から見える port は増えない。
- Mac の中に **専用の sshd**（macOS の「リモートログイン」とは別。sudo 不要・`~/.enexus/devpath/` に設定と鍵）。パスワード無し・shell 無し・転送無し。
  どの鍵でも入ると受け口が動くだけ（`restrict,command="…devpath-receive.mjs --pc <PC の名前>"`）。
- 受け口ができること：`put`（ファイルを T7 の決まった場所へ。**上書きしない**）・`putv`（put ＋ 大きさと sha256 が合う時だけ）・`git-pull`（許可した 5 つの repo だけ）・`ping`。それ以外は断る。
- Mac 専用 sshd は非 root で動くことを、この Mac（Darwin 27）で確かめ済み（試験の結果は下の「確かめた物」）。

置き場（`policies/storage/t7-layout.json`）：`dev-e-step`＝`01_E-STEP/01_開発`、`dev-e-nexus`＝`02_E-NEXUS/01_開発`、`dev-ai`＝`03_AI基盤/01_開発`
（どれも下に **アプリ名 / YYYY-MM / ファイル**）、`laptop-backup`＝`03_AI基盤/02_ノートPCの控え/<PC の名前>/…`（PC の名前は Mac で登録した名前で決まり、ノート PC 側は選べない）。

## 最初の 1 回（この順）

1. **ノート PC**：Claude Code に `docs/devpath-laptop-memo.md` を渡す。専用の鍵（ed25519）を作り、公開鍵の 1 行を出してもらう。
2. **Mac mini の Terminal**（repo の中で）：
   ```
   bash deploy/macos/connect-devpath.sh --apply --vps-host <VPS の host>
   bash deploy/macos/connect-devpath.sh --enroll <pc の名前> '<ノート PC の公開鍵 1 行>'
   ```
   名前は小文字・数字・`-` の 30 字まで（例 `laptop-main`）。内容を見せて y を聞く。LaunchAgent はまだ動かない。
3. **Mac mini の Terminal**（VPS へ入れる。今までの VPS への ssh と同じ接続先・鍵）：
   ```
   bash deploy/vps-devpath/setup.sh --ssh <user@VPS> --identity <VPS の鍵の file>
   ```
   VPS を読み（OpenSSH 7.8 以上か・sshd の設定が合うか）、入れる内容を見せ、y で反映。VPS の host 鍵の指紋が出て、Mac の known_hosts へ入る。
   合わないところがあれば VPS は変えずに止まる（sshd_config は自動で変えない。下の TODO）。
4. **Mac mini の Terminal**：`bash deploy/macos/connect-devpath.sh --start`（LaunchAgent 2 つ。ログイン中は落ちても 30 秒〜で自動で起き直る）。`--status` で確かめる。
5. **ノート PC**：Mac の `~/.enexus/devpath/known_hosts` と `host_ed25519.pub` の中身を Claude Code に渡し、ssh の設定（下）と `ping` の確認までやってもらう。

## ノート PC からの使い方

`~/.ssh/config`（PC の鍵は `devpath_ed25519`・Mac のユーザー名は `<macuser>`）：

```
Host devpath-vps
  HostName <VPS の host>
  User devpath
  IdentityFile ~/.ssh/devpath_ed25519
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/devpath_known_hosts
  StrictHostKeyChecking yes

Host mac-devpath
  HostName 127.0.0.1
  Port 22022
  User <macuser>
  ProxyJump devpath-vps
  IdentityFile ~/.ssh/devpath_ed25519
  IdentitiesOnly yes
  HostKeyAlias mac-devpath
  UserKnownHostsFile ~/.ssh/devpath_known_hosts
  StrictHostKeyChecking yes
```

`devpath_known_hosts` には 2 行：`<VPS の host> ssh-ed25519 AAAA…`（Mac の `~/.enexus/devpath/known_hosts` の行）と、`mac-devpath ssh-ed25519 AAAA…`（Mac の `host_ed25519.pub` の頭 2 つ）。

```
ssh mac-devpath ping
ssh mac-devpath "put dev-e-nexus <app>/2026-12/<file>" < <file>
ssh mac-devpath "putv dev-e-nexus <size> <sha256> <app>/2026-12/<file>" < <file>   # 途中で切れても置かれない
ssh mac-devpath "git-pull e-nexus-decision-layer"
```
（1 本の ssh で渡す命令は、上のように **引用符で 1 つの文字列**。パスにスペースがあってもそのまま書ける。）
返事は JSON 1 行：`{ok, code, path, size, sha256}`。`code`：`stored`／`exists`（同じ名前が既にある＝置かない）／`bad_path`／`bad_area`／`too_large`／`no_space`／`t7_missing`／`size_mismatch`／`hash_mismatch`／`not_allowed`／`pulled`／`up_to_date`／`git_failed`。

## 限界・決まり

- 上書き・削除・移動はできない（同じ名前は `exists`）。直す時は名前を変えて置く。
- 相対パスは 4 段まで・1 段 120 字まで・先頭が `.` の名前や `.` `..`・制御／ゼロ幅／bidi の文字・`" * / : < > ? \ |` は不可（T7 は exFAT）。
- 1 ファイル 20 GiB まで。置くと T7 の空きが 20 GiB を切る時は断る。T7 が付いていなければ `t7_missing`。
- VPS の鍵の制限：tunnel 鍵は `permitlisten="127.0.0.1:22022"` ＋ 行き止まりの `permitopen="127.0.0.1:1"`、ノート PC の鍵は `permitopen="127.0.0.1:22022"` ＋ 行き止まりの `permitlisten="127.0.0.1:1"`（特権 port なので待ち受けられない）。`restrict,port-forwarding` は両方向を許すので、逆向きをこの行き止まりで塞いでいる。setup.sh は `GatewayPorts no` でない VPS では止まる。
- macOS の許可：受け口は launchd 起動の sshd の下で動くので、`docs/t7-inbox.md` §5 の node と同じ「取り外し可能なボリューム」の許可が要る。許可が無いと T7 の読み取りで固まるため、受け口は 5 秒で見切って `t7_unreadable` を返す（`ping` も同じ）。node に許可を出しても `t7_unreadable` のままなら、「システム設定 → プライバシーとセキュリティ → ファイルとフォルダ（フルディスクアクセス）」に bash・sshd が並んでいるか確かめる。
- 受け口が使う鍵は 1 つの PC につき 1 つ。なくした・盗まれた時：`connect-devpath.sh --unenroll <名前>` ＋ `setup.sh`（VPS の鍵も更新）。
- Mac mini がログアウト・停止・ネットが切れている間は繋がらない（LaunchAgent は **ログイン中の Mac** で動く）。
- 監査：`~/e-nexus-runtime/mac-runtime-state/devpath/audit.jsonl`（時刻・PC・動詞・area・大きさ・結果。中身と path は書かない）。
- 外す時：`bash deploy/macos/connect-devpath.sh --remove`（Mac）と `bash deploy/vps-devpath/setup.sh --ssh <user@VPS> --remove`（VPS の鍵を外す。user は残す）。

## 確かめた物（2026-12-21・Mac mini で loopback だけ）

- 専用 sshd は **非 root・sudo なしで動く**（`/usr/sbin/sshd -D -f <自分の設定>`・`UsePAM no`）。未登録の鍵は拒否・登録した鍵は受け口へ。shell・pty・scp/sftp・port 転送はどれも通らない。
- 受け口は偽の T7 の外へ書かず、他の PC の置き場・`..`・symlink・未知の動詞を断る。見張り役は sshd を kill すると 1 秒後（試験設定）に起こし直す。
- 注意：`StrictModes yes`（本番の設定）は、鍵の file が `/tmp`（world-writable）にあると拒否される。本番は `~/.enexus/devpath/`（0700）なので問題ない。

## 未決・えんさんの判断が要るかもしれない所（TODO）

- **VPS の鍵の制限を sshd_config に移すか**：今は `authorized_keys` の行ごとに行き止まりの `permitopen`／`permitlisten` を付けている。より分かりやすいのは `sshd_config` に `Match User devpath`（`AllowTcpForwarding yes`／`PermitOpen 127.0.0.1:22022`／`PermitListen 127.0.0.1:22022`／`GatewayPorts no`／`X11Forwarding no`／`PermitTTY no`／`ForceCommand /bin/false`）を書く方法。ただし VPS の `sshd_config` を変えるので Human の判断（setup.sh は自動では変えない）。

- **VPS の sshd_config が合わない場合**（`AllowUsers`／`AllowGroups` が devpath を除外・`AllowTcpForwarding no`・`GatewayPorts yes`）：setup.sh は止まって内容を見せる。直すか（`Match User devpath` の追記など）の判断は Human。
- **VPS 側の 22022**：別の service が使っていたら port を替える決定が要る（Mac・VPS で同じ番号を使う。`connect-devpath.sh` の `PORT` と `setup.sh` の `PORT`）。
- **tunnel 鍵に passphrase が無い**：無人で動かすため。VPS では port-forward だけ（shell なし・loopback の 22022 だけ）に制限してある。Keychain に入れる等の強化をするかは別の決定。
- 最後の見た目・運用の OK（夜中のバックアップの対象・頻度）はノート PC 側の Claude Code と Human で決める。
