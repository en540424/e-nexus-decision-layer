# T7 の地図（どこに何を置くか）

自動で作った一覧です（元：decision-layer の policies/storage/t7-layout.json・2026-12-21）。T7 は Mac mini に挿しっぱなしの作業場所（/Volumes/T7）。
控えは夜中に外付けハードディスクへ写ります（ハードディスクをつないだ後）。

| フォルダ | 置く物 |
|---|---|
| 00_はじめに読む | この T7 の地図と使い方（地図・受付のつかい方・控えのつかい方）。えんさんと Duet が最初に見る所 |
| 01_E-STEP | E-STEP の物だけ |
| 　└ 01_E-STEP/01_開発 | E-STEP のアプリの開発で出た、コード以外の物（スクショ・操作動画・書き出し）。下にアプリの名前のフォルダ、その下に YYYY-MM |
| 　└ 01_E-STEP/02_動画素材 | E-STEP の動画の素材（重い物はここ） |
| 　└ 01_E-STEP/03_画像素材 | E-STEP の画像の素材 |
| 　└ 01_E-STEP/04_書類 | E-STEP の書類の写し（正本は今までどおり Dropbox の業務フォルダ） |
| 　└ 01_E-STEP/05_受付から来た物 | Dropbox の「Mac mini受付/E-STEP」から自動で来た物。下に YYYY-MM（来た月） |
| 　└ 01_E-STEP/06_メモ | Duet で「Mac mini にメモしておいて」と置いたメモ。下に YYYY-MM |
| 02_E-NEXUS | E-NEXUS の物だけ |
| 　└ 02_E-NEXUS/01_開発 | E-NEXUS のアプリの開発で出た、コード以外の物（スクショ・操作動画・書き出し）。下にアプリの名前のフォルダ、その下に YYYY-MM |
| 　└ 02_E-NEXUS/02_動画素材 | E-NEXUS の動画の素材（重い物はここ） |
| 　└ 02_E-NEXUS/03_画像素材 | E-NEXUS の画像の素材 |
| 　└ 02_E-NEXUS/04_書類 | E-NEXUS の書類の写し |
| 　└ 02_E-NEXUS/05_受付から来た物 | Dropbox の「Mac mini受付/E-NEXUS」から自動で来た物。下に YYYY-MM（来た月） |
| 　└ 02_E-NEXUS/06_メモ | Duet で「Mac mini にメモしておいて」と置いたメモ。下に YYYY-MM |
| 03_AI基盤 | E-STEP と E-NEXUS の両方で使う AI の仕組み（Decision Layer・Task Hub・Hermes など） |
| 　└ 03_AI基盤/01_開発 | 両方で使う仕組みの開発で出た、コード以外の物。下にアプリの名前のフォルダ、その下に YYYY-MM |
| 　└ 03_AI基盤/02_ノートPCの控え | ノートPCの AI 関係の控え（夜中に開発用の道で届く）。下に PC の名前 |
| 09_試験 | 試験の物（名前の頭に【試験】）。消してよいかは、えんさんが決める |

## 前からある物（動かさない・消さない）

- AI-Media-Backup：AI 素材の控え（Google ドライブの AI-Media-Assets と同じ並び・2026-12-04 から）
- Magician Launcher.app など Samsung の file：中に古い PC から退避したデータがある。Finder でダブルクリックしない

## 名前の決まり

- 最初にブランド（E-STEP／E-NEXUS／両方で使う AI 基盤）、その下を物の種類
- 並びが大事な所は頭に番号（例：01_開発）。月ごとのフォルダは YYYY-MM（例：2026-12）
- 同じ名前の物は上書きしない（受付では「受付できなかった」に回る）
- プログラムだけが使う場所は .enexus-t7（隠しフォルダ・開かなくてよい）

## 探し方

- Duet に「T7 の〇〇を探して」「Mac mini の〇〇を探して」と頼む（Mac mini が T7 と Dropbox を一緒に探す）
- Finder なら Mac mini の「T7」を開く
