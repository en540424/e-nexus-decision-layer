# 電話 AI の中継の入口（Cloudflare）— Human の手順（2026-12-23）

`docs/repair.md` §7 の「案 A」。**AI は Cloudflare を変えない。** ブラウザだけでできるので、場所はどこでもよい（15 分くらい）。
足すのは 1 つのホスト名だけ。既存の Public Hostname・Access・WAF の行には触らない。

```
Mac の実行役 ─https─▶ Cloudflare（WAF → Access：サービストークンだけ）─Tunnel─▶ 127.0.0.1:8798 中継 ─▶ n8n
```

順番が大事：**Access を先、ホスト名を後**。逆にすると、その間は中継の鍵だけが守りになる（鍵が無ければ通らないので事故にはならないが、避ける）。

## 決めておく名前
- `<HOST>`：使っているドメインの下の、今まで使っていない名前。中身を言い当てられない名前がよい（例の形：`r-` ＋ 意味の無い英数字）。
- 名前は会話・repo・Vault に書かない。準備のスクリプトが聞いた時に、画面へ貼る。

## 1. サービストークンを作る
Zero Trust → Access controls → Service credentials → Service Tokens → **Create Service Token**
- 名前：`mac-fixer`／期間：1 年（切れる 1 週間前に知らせる設定は 5）
- 出てきた **Client ID** と **Client Secret** を、自分のパスワード管理に控える。**Secret は 1 回しか出ない。** 会話やメモには貼らない。

## 2. Access のアプリを作る
Zero Trust → Access controls → Applications → **Create new application** → **Self-hosted and private** → Add public hostname
- Subdomain と Domain：`<HOST>`（Path は空）
- Policy を 1 つだけ：Action＝**Service Auth**／Include＝**Service Token** → `mac-fixer`
  - Allow や Bypass の Policy は付けない。`Any Access Service Token` も選ばない（ほかのトークンでも入れてしまう）
- Additional settings の **401 Response for Service Auth policies** を入れる（無ければそのままでよい）

## 3. WAF の 1 行（決めた形のほかを、いちばん手前で止める）
対象のドメイン → Security → Security rules → Create rule → **Custom rules**。式は `waf-custom-rule.txt`（`<HOST>` と `<CLIENT_ID>` を置き換えて Expression の欄に貼る）。Action は **Block**。
- Free の plan は 1 つのドメインに 5 つまで。いっぱいの時は、今ある Block の行の式の最後に `or (…この式…)` を足す。それも避けたい時は飛ばしてよい（Access と中継の鍵が残る）。

## 4. Tunnel にホスト名を足す
Networking → Tunnels → 今の Tunnel → Routes → **Add route** → **Published application**
- Subdomain と Domain：`<HOST>`／Service URL：`http://localhost:8798`
- 足した行の Edit → Additional application settings → Access → **Protect with Access** を入れる（Access の設定が消えた時も、Tunnel の側で止まる）

## 5. 任意：期限の知らせ
Notifications → Add → **Expiring Access Service Token**（切れる 1 週間前にメール）

## 確かめ方（読むだけ・どこからでも）
トークンを付けずに開くと断られること：
```
curl -s -o /dev/null -w '%{http_code}\n' https://<HOST>/api/v1/workflows
```
`401` か `403` なら合格（`302` は Access のログイン画面へ送られている＝守られてはいる。2 の 401 の設定が無い時の形）。
`200`・`404`・`502` は不合格：Access が効いていない。4 の行を消してから、2 を見直す。

トークンを付けた確かめは、準備のスクリプトの最後と、Duet の「電話 AI の状態を見て」（`fix.check`）がする。

## 戻す
4 の行を消す（入口が無くなる）→ 3 → 2 → 1 の順に消す。

画面の名前は 2026-12 の公式 docs による（画面で確かめた物ではない）。
