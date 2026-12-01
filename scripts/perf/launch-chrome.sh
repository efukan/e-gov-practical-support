#!/bin/bash
# 計測用の Chrome を、CDP（--remote-debugging-port）付き・使い捨てのプロファイルで起動する。
#
# 使い方: scripts/perf/launch-chrome.sh [--port=9333] [--headless] [--ax] [--profile=DIR]
#   --port      CDP のポート（既定 9333）。2 つ並べて比べるときは 9333 と 9334 など
#   --headless  画面を出さない（拡張の読み込みと、アクセシビリティの影響は実機と違う）
#   --ax        アクセシビリティを有効にした状態を再現する（macOS で支援アプリが動いているときと同じく、
#               要素の追加・削除が重くなる。実機の重さを見るときに使う）
#   --profile   プロファイルのフォルダ（既定は一時フォルダの egov-perf-chrome-<port>。起動のたびに作り直す）
#
# 拡張は scripts/perf/ の各スクリプトが Extensions.loadUnpacked で読み込む（--enable-unsafe-extension-debugging）。
# 止めるときは、表示されたプロセス番号を kill する。

set -euo pipefail

PORT=9333
HEADLESS=0
AX=0
PROFILE=""
for arg in "$@"; do
  case "$arg" in
    --port=*) PORT="${arg#--port=}" ;;
    --headless) HEADLESS=1 ;;
    --ax) AX=1 ;;
    --profile=*) PROFILE="${arg#--profile=}" ;;
    *) echo "不明な引数: $arg" >&2; exit 1 ;;
  esac
done

CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
if [ ! -x "$CHROME" ]; then
  echo "Chrome が見つかりません。CHROME=<実行ファイル> で指定してください" >&2
  exit 1
fi

if [ -z "$PROFILE" ]; then
  PROFILE="${TMPDIR:-/tmp}"; PROFILE="${PROFILE%/}/egov-perf-chrome-$PORT"
  rm -rf "$PROFILE"
fi
mkdir -p "$PROFILE"

ARGS=(
  "--remote-debugging-port=$PORT"
  "--user-data-dir=$PROFILE"
  "--no-first-run"
  "--no-default-browser-check"
  "--enable-unsafe-extension-debugging"
  "--disable-backgrounding-occluded-windows"
  "--disable-renderer-backgrounding"
  "--window-size=1400,900"
)
[ "$HEADLESS" = 1 ] && ARGS+=("--headless=new")
[ "$AX" = 1 ] && ARGS+=("--force-renderer-accessibility=basic")

"$CHROME" "${ARGS[@]}" about:blank >/dev/null 2>&1 &
PID=$!

for _ in $(seq 1 50); do
  if curl -s "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
    echo "Chrome を起動しました（port $PORT, pid $PID, profile $PROFILE）"
    exit 0
  fi
  sleep 0.2
done
echo "Chrome の CDP に接続できません（port $PORT）" >&2
exit 1
