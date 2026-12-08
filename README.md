# 設備仕様書 生成ツール

PLC プログラム・タッチパネル・ロボットから抽出した Markdown / CSV を統合し、
**図表入りの設備仕様書（HTML・PDF）** を自動生成します。

```mermaid
flowchart LR
  A["src/ に原本を格納<br>(.md / .csv)"] --> B["npm run build"]
  B --> C["dist/設備仕様書.html<br>(目次・検索・図の拡大)"]
  B --> D["dist/設備仕様書.pdf<br>(A4・しおり・ページ番号)"]
```

## 使い方

1. 原本を `src/` に格納（ファイル名は `spec.config.json` の `files` と一致させる）
   - `11_現行設備機能仕様書.md` / `12a_IO割付表.csv` / `12b_内部デバイス用途一覧.csv` / `12c_タイマ・カウンタ一覧.csv` / `12d_ロボット信号・レジスタ一覧.csv` / `13_技術課題・改善指針.md` / `14_異常要因・復旧手順書.md` / `15_社内確認事項リスト.md`
2. ビルド
   ```bash
   npm install
   npm run build
   ```
3. `dist/` に HTML と PDF が出力されます（未格納のファイルは該当章に「未格納」と表示）。

サンプルデータでの動作確認: `npm run sample`（`dist-sample/` に出力）

## 変換内容

| 入力 | 仕様書での表現 |
|---|---|
| Markdown の ```` ```mermaid ```` ブロック | SVG の図（図番号付き・クリックで拡大） |
| Markdown の見出し | 章・節番号（1.1, 1.1.1 …）付き、目次に自動掲載 |
| CSV | 表（絞り込み検索付き）＋ 区分列・デバイス種別ごとの点数を円グラフで自動集計 |
| 本文中のデバイス番号（X10, M100, DO[1] 等） | CSV 一覧へのリンク＋コメントのツールチップ |
| Markdown 内の画像（相対パス） | HTML に埋め込み |

- CSV の文字コードは UTF-8 / Shift_JIS を自動判別。区切りはカンマ・タブを自動判別。
- Mermaid の記法エラーは図の位置に赤枠で表示し、ビルドは止めません。
- 章立て・表紙情報（設備名・文書番号・版数・改訂履歴）は `spec.config.json` で編集します。

## 必要環境

- Node.js 18 以上
- 図の SVG 化と PDF 出力に Playwright（Chromium）を使用します。手元の PC では:
  ```bash
  npm install -D playwright && npx playwright install chromium
  ```
  Playwright が無い場合は HTML のみ出力され、図は閲覧時にブラウザで描画されます。
