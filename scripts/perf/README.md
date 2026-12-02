# 計測用スクリプト（scripts/perf）

e-Gov の大きな法令（既定は地方税法の第三百八十二条）で、各機能が効き始めるまでの時間・操作の反応・加工の結果を、
Chrome DevTools Protocol（CDP）で測る道具。Node 22 以降（組み込みの WebSocket / fetch）で動き、追加のパッケージは要らない
（frames.py だけ Pillow が要る）。

## 準備

```bash
scripts/perf/launch-chrome.sh --port=9333
```

- 使い捨てのプロファイルで起動し、拡張は各スクリプトが開発用の仕組み（Extensions.loadUnpacked）で読み込む。
- `--ax` を付けると、アクセシビリティが有効な状態（macOS で支援アプリが動いているとき）を再現する。
  要素の追加・削除が重くなり、読み込み後に e-Gov 自体が 10〜40 秒固まるので、実機の重さを見るときに使う。
- `--headless` は画面を出さない。拡張を使うスクリプトは、画面を出した Chrome の方が確実。
- 読み込んだ拡張は、Chrome を閉じるまで残る。別の版（`--ref` や `--ext`）を試すときは、版ごとに別のポートで Chrome を起動する。
  同じページで別の版も動いていると、各スクリプトが「注意」を出す（値が混ざる）。

拡張を使うスクリプトは共通して次を受け付ける。

| 引数 | 意味 |
| --- | --- |
| `--port=9333` | Chrome の CDP のポート |
| `--ext=<フォルダ>` | そのフォルダの拡張を読み込む |
| `--ref=<コミット>` | そのコミットの版を読み込む（変更前と比べるとき） |
| （どちらも無し） | 作業中のファイル（配布用 zip と同じもの）を読み込む |
| `--law=<法令 ID>` `--article=<条の id>` | 開く法令と、見る条 |
| `--reuse` | 拡張の読み込みと開き直しをせず、いま開いている e-Gov のタブを使う（ext-toggle / ext-popups / scroll-perf） |

## 道具

| スクリプト | 測るもの |
| --- | --- |
| `inject-bench.js` | 拡張を読み込まずに content script 一式を注入し、各機能・分割処理の開始と終了の時刻、長いタスク、フレームの空き、毎秒の style/layout/script の時間を出す。手元のファイルをすぐ試せる（`--settings='{"fastrender":false}'` `--target=<条の id>` `--screencast=<フォルダ>`） |
| `ext-timeline.js` | 同じ法令を何度か開き、本文が入ってから条に色・定義語の印が付くまでの時間と、フレームの長い空き（`--visits=3`、`--fresh` で定義語の抽出結果の保存分を消してから、`--settings` で設定を変えて） |
| `ext-collect.js` + `compare-results.js` | 法令ごとの加工の結果（定義語・括弧・接続詞を文書順に並べた文字列など）を集めて、変更の前後で比べる |
| `ext-toggle.js` | 右上の切り替えボタンを押してから処理が終わるまでの時間と、フレームの最大の空き |
| `ext-popups.js` | 定義語のマウスオーバー・選択・「定義へ」、参照リンクのポップアップを実際の操作で確かめる |
| `scroll-perf.js` | ホイールで一定の速さにスクロールしたときのフレームの間隔（`--screencast` で画面も撮る） |
| `frames.py` | コマ撮りの解析（色が出そろった時刻 `analyze`、時刻ごとの切り出しを並べる `strip`） |

## 例

```bash
# 初回と 2 回目以降の、色・定義語が付くまでの時間
node scripts/perf/ext-timeline.js --fresh --visits=3

# 変更前（1 つ前のコミット）と今の加工の結果を比べる（Chrome を 2 つ起動して並べる）
scripts/perf/launch-chrome.sh --port=9333
scripts/perf/launch-chrome.sh --port=9334
node scripts/perf/ext-collect.js --port=9333 --ref=HEAD~1 --out=/tmp/before.json 321CONSTITUTION 417AC0000000086 325AC0000000201
node scripts/perf/ext-collect.js --port=9334 --out=/tmp/after.json 321CONSTITUTION 417AC0000000086 325AC0000000201
node scripts/perf/compare-results.js /tmp/before.json /tmp/after.json

# 切り替えとスクロール（開いたタブを使い回す）
node scripts/perf/ext-toggle.js dim conjunction
node scripts/perf/scroll-perf.js --reuse

# 読み込みの経過を撮って、色が出そろった時刻を見る
node scripts/perf/inject-bench.js --target=Mp-Ch_3-Se_2-Ss_4-At_382 --screencast=/tmp/frames
python3 scripts/perf/frames.py analyze /tmp/frames <inject-bench が出した timeOrigin>
```

## 構成

- `lib/cdp.js` — 接続、ページ / 拡張の世界での評価、拡張に関係するエラーの収集、拡張の読み込み、処理が落ち着くまでの待機、設定の書き換え
- `lib/extension.js` — 拡張のフォルダの用意（作業中のファイル / 指定のコミット）と読み込み
- `lib/session.js` — 拡張を読み込んで法令を開き、落ち着くまで待ったページを用意する
- `lib/defaults.js` — 既定のポート・法令・条
