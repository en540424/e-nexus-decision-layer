# 実行役（fixer）を Mac に入れた時の配置

設計は `docs/repair.md`。入れる中身は `node scripts/fixer-build.mjs --kit <電話 AI kit の folder|none> --out <まだ無い folder>` が作る。入れる作業（sudo）は Human だけ。

## 置き場・持ち主・権限

| 場所 | 持ち主 | 権限 | 中身 |
|---|---|---|---|
| `/usr/local/libexec/e-nexus-fixer/` | root:wheel | 0755 | `fix-op`（0755）・`app/`・`MANIFEST.sha256`（0644） |
| `…/e-nexus-fixer/etc/` | root:wheel | 0755（file 0644） | 下の 5 つ。秘密は置かない |
| `/var/e-nexus-fixer/` | enexus-fixer | 0700 | 実行役の home。下の folder は初回に自分で作る（`plans` `used` `snapshots` `log` `jobs` `runs`）と `lock` |
| `/var/e-nexus-fixer/secrets/` | enexus-fixer | 0700（file 0600） | 鍵 |

user `enexus-fixer`：標準 user・隠し・ログイン不可・home は `/var/e-nexus-fixer`。`/usr/local/bin/node` は root 所有であること。`/usr/local/libexec` までの folder は root 以外が書けないこと。

## etc の file

- `approval-public.pem`：VPS の受け口の Ed25519 の公開鍵（SPKI の PEM）
- `policy.json`：`{"v":1,"sources":["…"],"channels":["…"],"businesses":["…"]}`（どれも 1 個以上）
- `vps.json`：`{"v":1,"host":"…","user":"e-nexus-fix","port":22}`
- `known_hosts`：上の host の行だけ（port が 22 でなければ `[host]:port` の形）
- `phone.json`：`{"v":1,"url":"https://…","workflow_names":["phone-ai-reception","phone-ai-recording","discord-phonebook-interactions"]}`（電話 AI を使わない間は無くてよい）

## secrets の file

- `id_ed25519`：VPS の「決まった直し」用の秘密鍵（passphrase なし。実行役の home で作り、公開鍵だけを VPS へ）
- `relay-key`・`cf-access-client-id`・`cf-access-client-secret`：n8n 中継の鍵と Access のサービストークン（1 行。8 字以上）

## sudoers（`/etc/sudoers.d/e-nexus-fixer`・root:wheel 0440・`visudo -cf` で確かめてから置く）

```
enexus ALL=(enexus-fixer) NOPASSWD: /usr/local/libexec/e-nexus-fixer/fix-op ""
```

## 入れた後の確かめ

- `echo '{"op":"version"}' | sudo -n -u enexus-fixer /usr/local/libexec/e-nexus-fixer/fix-op` が `ok`。`version` は build が表示した値と同じ
- `enexus` から `/var/e-nexus-fixer/secrets/` が読めない

## 消し方

sudoers の file → `/usr/local/libexec/e-nexus-fixer/` → user `enexus-fixer` と `/var/e-nexus-fixer/` の順に消す。VPS の側の公開鍵も消す。
