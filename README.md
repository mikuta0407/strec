# Strec - HLS Stream Recorder for Firefox

ページで再生されている HLS (m3u8) ストリームを検出して MP4 で保存する Firefox 拡張機能です。
HLS 以外の動画は、`<video>` を実時間でキャプチャして WebM で保存できます。

Chrome 拡張「ストリームレコーダー」に相当する機能を、Firefox (Manifest V3) 向けに一から実装したものです。

## 機能

### HLS 録画
- `.m3u8` のリクエスト (URL または `Content-Type: *mpegurl*`) を検出し、ツールバーのバッジに件数を表示
- マスタープレイリストなら画質・音声トラックを選択
- 対応形式
  - MPEG-TS セグメント → mux.js で fMP4 に変換
  - fMP4 セグメント (`EXT-X-MAP`)
  - 映像と音声が別レンディション (`EXT-X-MEDIA TYPE=AUDIO`) → 1 本の MP4 に結合
  - AES-128 暗号化 (`EXT-X-KEY METHOD=AES-128`)
  - `EXT-X-BYTERANGE`
  - 先頭に偽の画像ヘッダが付いた TS
- VOD は並列ダウンロード、ライブは新しいセグメントを追いかけて録画 (`EXT-X-ENDLIST` で自動終了)
- ライブ録画中に「ここまで保存」が可能
- 録画タブからのリクエストには、元ページの `Referer` / `Origin` を付け直す

### キャプチャ
- ポップアップからページ内 (iframe を含む) の `<video>` を選んで MediaRecorder で録画
- 録画中はページ右上にインジケータを表示し、停止すると WebM で保存
- 動画の再生が終わると自動で停止

### 大容量ファイル
録画データはメモリではなく、拡張機能専用のディスク領域 (OPFS) に書き出します。

- 取り込み時: セグメントを `moof` (数 KB) と `mdat` (本体) に分け、`mdat` だけを OPFS に追記する。メモリに残るのは `moof` と位置情報だけ
- 保存時: `moof` を書き換え (track_ID / tfdt / シーケンス番号)、`mdat` と並べて 1 つの OPFS ファイルに順に書き出してからダウンロードする。
  パーツ数の多い Blob を直接ダウンロードすると、Firefox が内容をメモリに展開してしまうため
- 最終保存後は元のチャンクを削除し、ディスク使用量が倍のまま残らないようにする
- VOD の並列ダウンロードは先読み数に上限を設けている
- キャプチャも 1 秒ごとのチャンクを録画タブが受け取って OPFS に書き出すので、ページ側のメモリには溜まらない
- `navigator.storage.persist()` で永続化し、容量の上限を「ディスク空き容量の半分程度」まで広げる (`unlimitedStorage` 権限があるので確認は出ない)
- 一時ファイルは録画タブを閉じると削除する。異常終了で残った分は、次回起動時に削除する (Web Locks で使用中かどうかを判定)

1.5 GB の HLS を録画したとき、Firefox 全体のメモリ増加のピークは約 +600 MB で、保存中は増えない (`LARGE=1500 npm run test:e2e`)。

### 対応しないもの
- DRM (Widevine / PlayReady / FairPlay)、`SAMPLE-AES`
- MPEG-DASH (`.mpd`) の直接ダウンロード (キャプチャモードなら録画できる場合があります)

## 必要環境
- Firefox 140 以降
- 開発: Node.js, (テストに) ffmpeg / ffprobe

## 開発

```sh
npm install
npm start       # mux.js を src/lib/vendor にコピーし、web-ext で Firefox を起動
npm test        # ffmpeg でテスト用 HLS を作って録画処理を検証
npm run test:e2e              # Firefox (ヘッドレス) に拡張を入れて検出・録画・キャプチャを検証
LARGE=1500 npm run test:e2e   # 上に加えて 1.5 GB の HLS を録画し、メモリ使用量を確認
npm run lint
npm run build   # dist/ に zip を作成
```

自分でビルドした Firefox (`mach build`) で動かす場合は、そのバイナリを指定します。

```sh
WEB_EXT_FIREFOX=~/project/firefox/firefox/obj-aarch64-apple-darwin27.3.0/dist/Nightly.app/Contents/MacOS/firefox npm start
```

ローカルビルドは署名必須ではないビルドなので、`about:config` で `xpinstall.signatures.required` を `false` にすると、`npm run build` で作った zip を常駐インストールできます
(`./mach run --setpref xpinstall.signatures.required=false` でも可)。

一時的に読み込む場合は、`npm run vendor` の後に `about:debugging#/runtime/this-firefox` →
「一時的なアドオンを読み込む」で `src/manifest.json` を選択してください。

## 配布 (GitHub)

通常版の Firefox は署名のないアドオンをインストールできないため、AMO の **unlisted** (非公開) 署名を使います。

1. https://addons.mozilla.org/developers/addon/api/key/ で API キーを発行
2. 署名

   ```sh
   WEB_EXT_API_KEY=... WEB_EXT_API_SECRET=... npm run sign
   ```
3. `dist/` にできた `.xpi` を GitHub Releases に添付

`browser_specific_settings.gecko.id` (`strec@mikuta0407`) は署名後に変更できないので、必要なら最初の署名前に変更してください。

## 構成

```
src/
  manifest.json
  background/background.js   m3u8 検出・バッジ・Referer 付け直し・キャプチャの保存
  popup/                     検出一覧とキャプチャ操作
  recorder/                  録画タブ (画質選択・進捗・保存)
  content/capture.js         キャプチャモード (MediaRecorder)
  lib/m3u8.js                プレイリストのパーサー
  lib/hls.js                 セグメントの取得・復号・TS→fMP4 変換
  lib/fmp4.js                fMP4 の結合 (track_ID の振り直し・tfdt の再基準化・elst の換算)
  lib/session.js             映像と音声のレンディションをまとめて管理
  lib/store.js               一時データの置き場所 (OPFS / メモリ)
  lib/webm.js                キャプチャした WebM に Duration を書き込む
  lib/vendor/                npm run vendor でコピーされる mux.js (git 管理外)
test/*.test.mjs              ユニットテスト (npm test)
test/e2e/firefox.mjs         Firefox 実機での E2E テスト (WebDriver BiDi)
```

## 既知の制限
- 保存時に、一時領域へ完成ファイルを書き出してからダウンロードするため、録画サイズの約 2 倍の空き容量が一時的に必要です (ダウンロード先の分は別)
- 別音声レンディションのストリームで `EXT-X-DISCONTINUITY` (広告の挿入など) があると、音ズレすることがあります
- キャプチャは実時間で録画するため、再生速度や画質はページ側の再生に依存します。別オリジンの動画で CORS が設定されていない場合はキャプチャできません

## ライセンス
- mux.js: Apache License 2.0 (`src/lib/vendor/mux.js.LICENSE`)
