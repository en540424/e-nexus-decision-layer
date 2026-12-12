# Google Drive の読み取り（2026-12-12・Human 決定）

Dropbox の read_all（`docs/dropbox-business.md` §10）と同じ方式で、Google Drive を **読むだけ** で扱う。

- 本人の依頼元（`owner_sources`）は My Drive 全体を一覧・検索・読み取りできる。
- 除外は誰にも返さない。機微は本人にだけ返す。
- それ以外の依頼元（Grok など）には何も返さない。Google にも問い合わせない。
- 資格情報は `drive.readonly` だけ。書き込み用の資格情報は作らない。
- 削除・移動・上書き・共有・ゴミ箱の道は作らない（client には GET しか無い）。

## 1. 作り

| ファイル | 役目 |
|---|---|
| `scripts/gdrive-auth.mjs` | Human が Mac の Terminal で 1 回だけ実行する。Keychain に資格情報を入れる。`--status` を付けると、項目が在るかだけを出す |
| `scripts/lib/gdrive/client.mjs` | Drive API v3 の GET と token の更新。token の scope が `drive.readonly` だけでなければ使わない（`gdrive_scope_too_broad`） |
| `scripts/lib/gdrive/keychain.mjs` | Keychain から読む。service は `E-NEXUS/edl/gdrive-read-client-id`・`-client-secret`・`-refresh-token`、account は `e-nexus` |
| `scripts/lib/gdrive/scope.mjs` | config の `gdrive.businesses.<b>` を読む。判定は Dropbox の `hiddenFor`・`visibleFor`・`queryHiddenFor` を使う |
| `scripts/lib/task-hub/gdrive-handlers.mjs` | `gdrive.list`・`gdrive.search`・`gdrive.read` の3つ。どれも class は auto。2026-12-12 から quick の回の対象（`docs/gdrive-artifacts.md`） |

path は My Drive の root からの名前の並びで、Drive の id ではない。扱わないもの：
- 名前に「/」を含む項目
- My Drive の外にある物（共有アイテム・共有ドライブ）
- ゴミ箱の中の物

Google の文書は、読み取り用の形式に書き出してから読む。
- Google ドキュメント・スライド：文字にする
- Google スプレッドシート：xlsx にして、表として読む
- そのほかの Google の形式：扱わない

## 2. config（接続ができた後に、Human の GO を取ってから入れる）

```
"gdrive": { "businesses": { "<business>": {
  "deny_roots": ["/<除外の場所>"], "deny_names": ["<除外の名前>"],
  "sensitive_roots": ["/<機微の場所>"], "sensitive_names": ["<機微の名前>"],
  "owner_sources": ["human-cli", "duet-commander"]
} } }
```

- `sources.<source>.intents`（と `business_intents`）に `gdrive.*` を足すのも Human の GO の後。今はどの依頼元にも許していない。
- 名前の規則はコードに固定してある（Dropbox と同じ）。秘密・鍵は除外、人事・労務などは機微。

## 3. Human の操作（Google Cloud・1 回だけ）

Google の公式の説明（2026-12-12 に読んだもの）：
- User type が「外部」で、公開ステータスが「テスト中」のとき、`drive.readonly` の refresh token は **7 日で切れる**。名前・メール・プロフィールだけを求める場合は例外だが、今回は当たらない（developers.google.com/identity/protocols/oauth2#expiration）。
- `drive.readonly` は restricted scope。
- 「本番環境」にして審査を受けない場合：
  - 「このアプリは Google で確認されていません」の画面が出る。
  - 使えるのは、プロジェクトの全期間で新しいユーザー 100 人まで。
  - 自分だけで使う場合（personal use）は、審査が要らない例として挙げられている（support.google.com/cloud/answer/7454865・restricted-scope-verification）。
  - 「本番環境なら 7 日の期限が無くなる」とは、公式には明記されていない。→ 本番環境にした場合は、8 日目に `--status` と一覧で確かめる。
- Desktop app のクライアントは、127.0.0.1 への戻りと PKCE を使う。client secret は任意（native-app）。この道具は受け取ったときだけ使う。

手順は §3 の 1〜8 を、Human の Google アカウントで行う。画面の名前は日本語の表示。英語の表示では Branding・Audience・Clients・Data Access。

1. Google Cloud Console（console.cloud.google.com）を開く。上のプロジェクトの選択 →「新しいプロジェクト」→ 名前 `enexus-drive-read` →「作成」。
2. 左のメニュー「API とサービス」→「ライブラリ」→ `Google Drive API` を検索して開く →「有効にする」。
3. 「Google Auth Platform」を開く。初めてなら「開始」を押して、次のとおり入れ、同意 →「作成」。
   - アプリ名：`E-NEXUS Drive Read`
   - ユーザー サポートメール：自分
   - 対象：「外部」
   - 連絡先：自分
4. 「データアクセス」→「スコープを追加または削除」で、次の 2 つにだけ印を付ける →「更新」→「保存」。
   - 絞り込みに `drive.readonly` →「…/auth/drive.readonly」
   - 絞り込みに `drive.file` →「…/auth/drive.file」（成果物の保存用・`docs/gdrive-artifacts.md`）
5. 「対象」で、次のどちらかを選ぶ。
   - 7 日で切れないようにする：「アプリを公開」→「本番環境」にする。
   - テスト中のまま使う：「テストユーザー」→「Add users」で自分のアドレスを足す。この場合、7 日ごとに手順 7 をやり直す。
6. 「クライアント」→「クライアントを作成」→ アプリケーションの種類「デスクトップ アプリ」→ 名前 `mac-mini-read` →「作成」。もう 1 回、同じ手順で名前 `mac-mini-write` も作る（成果物の保存用。分けておくと、片方だけ取り消せる）。表示されたクライアント ID とクライアント シークレットは、Claude（チャット・Claude Code）に貼らない。
7. Mac の Terminal で `node ~/e-nexus-runtime/e-nexus-decision-layer/scripts/gdrive-auth.mjs` を実行する。
   - `mac-mini-read` のクライアント ID とシークレット、続けて `mac-mini-write` の ID とシークレットを貼る（画面には出ない。同じクライアントで済ませる時は、保存用の ID の所で何も入れずに Enter）。ブラウザの許可は 2 回出る（【1】読み取り → 【2】成果物の保存）。
   - ブラウザでアカウントを選ぶ。
   - 「このアプリは Google で確認されていません」が出たら「詳細」→「E-NEXUS Drive Read（安全ではないページ）に移動」。
   - 【1】ではドライブのファイルの表示とダウンロード（読み取り）だけ、【2】ではこのアプリで使うファイルだけ（drive.file）を求める説明が出ていることを確かめて「続行」。画面の文言は Google が決める（未確認）。
   - drive.file の Google の説明に「削除」が含まれていても、それは範囲の説明。この道具には削除の関数が無い。
   - Terminal の最後に「結果：read＝保存した・write＝保存した」と出れば終わり。
   - 貼らずに済ませる方法（2026-12-12 実施）：Google Cloud で落としたデスクトップ アプリの JSON を 2 つ渡す。`node …/gdrive-auth.mjs --client-json-read <mac-mini-read の JSON> --client-json-write <mac-mini-write の JSON>`。Claude Code が実行でき、Human はブラウザの「許可」を押すだけ。JSON の中身は画面に出さない。読み取り用と保存用が同じクライアントなら断る。Keychain に入ったら（`--status`）、JSON は Human の確認の後に消す。
8. `node ~/e-nexus-runtime/e-nexus-decision-layer/scripts/gdrive-auth.mjs --status` で、read と write の 3 項目ずつ（計 6 項目）が「あり」になっていることを確かめる。

戻し方：
- Google の「アカウント → セキュリティ → サードパーティのアプリとサービス」で、アクセスを外す。
- Keychain の 3 項目を消す（`security delete-generic-password -s E-NEXUS/edl/gdrive-read-… -a e-nexus`）。

## 4. 接続の後（次の回）

1. Claude Code が、My Drive の一番上のフォルダを一覧にし、除外の候補と機微の候補に分けた案を出す。除外の候補は、家族・子育て、Trading Lab、私的な領域、認証情報を含みそうな場所。
2. Human の GO の後に、config の `gdrive` と、依頼元の `gdrive.*` の intents を入れる。
3. Claude Chat が MCP で確かめる。

## 5. 試験

`tests/gdrive-read-20261212.test.mjs`（模擬の Google は `tests/gdrive-mock.mjs`・loopback だけ）で、次を確かめる。
- 一覧・除外・機微・Grok を断ること（Google に問い合わせないことも含む）
- Google の文書の書き出し
- 空白を詰めた path の解決
- 検索（My Drive の外を返さない・式の escape）
- 広い scope を拒むこと、GET 以外を出さないこと
- intents の形と、quick の回の対象であること（2026-12-12 から）
- 認証の URL
- 在る無しを、エラーの違いで当てさせないこと
