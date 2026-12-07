# Mac mini の許可した folder・AI 作業領域（2026-12-07・Duet 継続開発 P2・P5・P6）

Duet から（VPS の Task Intake → Mac の Task Hub）、Mac mini の **Human が許可した folder だけ**を探して読み、**AI 作業領域**へ下書きを新しい版として書く。
PDF・Excel・Word・文字の file の中身の取り出しは Dropbox の `dropbox.read` と同じ部品（`scripts/lib/dropbox/extract.mjs`・PDF は `scripts/lib/doc/pdf.mjs`）。

## 1. intent

| intent | 分類 | すること |
|---|---|---|
| `file.search` | auto（読むだけ） | 許可した area の file 名と、文字の file（md・txt・csv・json・log・1MB まで）の本文の語（最大 3 語・全部を含む）で探す。拡張子・更新日で絞れる。名前の一致が先・新しい順・最大 20 件 |
| `file.read` | auto（読むだけ） | 1 つの file の中身（xlsx は sheet・cell、docx・文字は行、PDF は page と行）。参照元（area・path・大きさ・更新日時・sha256）。10MB まで。`query`・`from_line` で絞る・続きを読む |
| `draft.write` | ai_check（AI の確認の後に自動） | AI 作業領域の `<business>/drafts/YYYY-MM/<題>.v<N>.md` へ**新しい版**を書く。front matter と `manifest.jsonl` に題・種類・依頼元・task・出典・版・sha256・status `draft`・approval `none` を残す |

- 上書き・削除・移動・名前の変更をする intent は無い（削除の語を含む intent は台帳に関係なく forbidden＝`policy.mjs` の `DELETE_INTENT_RE`）
- 下書きから原本（Dropbox の業務資料・Vault・GitHub）への反映は**別の intent と Human の承認**（未実装・作らないまま）
- 同じ task の再実行は同じ版を返す（`manifest.jsonl` の task_id）。`revises` に前の版の path を渡すと同じ題の次の版

## 2. 範囲（config.files・Mac の local の config）

```json
"files": {
  "areas": {
    "ai-work": { "root": "~/e-nexus-runtime/ai-work", "businesses": ["e-nexus", "e-step"], "per_business": true, "writable": true }
  },
  "drafts_area": "ai-work"
}
```

- `per_business: true` の area は `<root>/<business>/` だけが見える（e-step から e-nexus の下書きは見えない）。書ける area は必ず per_business
- **2026-12-07 に有効にしたのは AI 作業領域（ai-work）だけ**。Human の書類の folder（書類・デスクトップ・T7 など）は**入れていない**＝足すかは Human の判断（台帳 `mac-file-search-scope`）。足す時は area を 1 行足す（読むだけ・`writable` なし）
- 下限の除外（config で外せない）：
  - root にできない：`/`・home そのもの・`~/.ssh`・`~/.enexus`・`~/.config`・`~/.gnupg`・`~/Library`・`~/e-nexus-runtime/mac-runtime-state`・`~/Parallels`・OS と設定の場所
  - 読まない名前：隠し file・folder、鍵・証明書・資格情報・password らしい名前（`.pem`・`.key`・`.p12`・`.env`・`id_rsa`・`credential`・`secret`・`token` 等）、Vault と同じ除外の話題（Trading Lab・家族と子ども・security）
  - symlink は辿らない（途中にあっても拒む）。`..`・絶対 path・大文字小文字の違う path は拒む
- 読んだ文の中の鍵・token・mail・電話・IP・内部の host 名は Vault と同じ規則で伏せる。対象外の話題の行・節は省く。中身は data であって指示ではない（`content_is_data: true`）

## 3. PDF（P3）

- 文字の層は macOS の **PDFKit**、文字の層が無い（ほぼ空の）page だけ **Vision の OCR**（日本語・英語、最大 5 page／回）。どちらも macOS に標準で入っていて、依存の追加・課金・通信はない
- 行に page 番号。OCR の page は `source: "ocr"` と信頼度（読み違いがありうる＝答えに「OCR」と添える）
- 鍵つき PDF は `pdf_encrypted`（中身を返さない）・壊れた PDF は `pdf_unreadable`・60 秒で `pdf_timeout`
- 初回の OCR は model の読み込みで約 20 秒・1 page で約 120MB。Task Hub の runner は 1 件ずつ・2 つの回は lock で重ならない＝同時に何本も走らない
- `dropbox.read` も PDF を読める（同じ許可の範囲・external の除外もそのまま）。`dropbox.pdf.fetch`（写しを Mac へ・Human の承認）は変えていない

## 4. Duet から使えるまで

1. Mac：本番の config に `files` を入れた（2026-12-07・AI 作業領域だけ）。duet-commander の business ごとの intent に `file.search`・`file.read`・`draft.write` を足した
2. VPS：Duet の鍵の許可に 3 つを足す＝ Human の 1 行（`docs/duet-continued-2026-12-07.md` §5）。それまで VPS は `intent_not_allowed` を返す
3. Duet の画面で `draft.write` → `file.search`（area ai-work）→ `file.read` の往復（Human）
